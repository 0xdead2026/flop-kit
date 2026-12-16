/**
 * 24/7 Autonomous Protocol, Package & Health Watcher for FLOP Network VPS nodes.
 * Zero external dependencies; designed to run as a 0MB-idle systemd oneshot timer.
 *
 * Capabilities:
 *  - Tracks official npm (@flop-labs/cli, @flop-labs/sdk) and PyPI (flop-sdk) releases.
 *  - Optional self-healing `--auto-upgrade-cli`: smoke-tests newer `@flop-labs/cli`
 *    versions, warms the npx cache, writes FLOP_CLI_PACKAGE to an env file consumed
 *    by `flop-kit autopilot`, and auto-rolls back if consecutive spend errors occur.
 *  - Optional `--auto-pull-repo`: fast-forwards a clean `flop-kit` git checkout on `main`,
 *    verifies `node --test`, and rolls back automatically if tests fail.
 *  - Tracks live Testnet runtime `specVersion`, miner-relay routes, gateway miners,
 *    on-chain free $FLOP balance, finalized Agent Vouchers, and daily faucet refills.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatNum } from '../ansi.js';
import { OFFICIAL_CLI } from '../constants.js';
import {
  fetchAccountBalance,
  fetchNetworkSnapshot,
  probeGatewayStatus,
} from '../rpc.js';
import { getKeysDir } from './agent.js';
import {
  loadSpendState,
  probeAccountVouchers,
  probeChatMinerRelay,
  resolveActiveCliPackage,
} from './autopilot.js';
import { loadSavedClaimState } from './claim.js';

const SEMVER_RE = /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z.-]+))?$/;
const CLI_PACKAGE_RE = /^@flop-labs\/cli@([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/;

function ts() {
  return new Date().toISOString();
}

export function validateOfficialCliVersion(ver) {
  return typeof ver === 'string' && SEMVER_RE.test(ver.trim());
}

export function extractVersionFromCliPackage(pkg) {
  const m = String(pkg || '').trim().match(CLI_PACKAGE_RE);
  return m ? m[1] : null;
}

const TRANSIENT_OR_REMOTE_SPEND_ERR_RE =
  /MinerCapacityFullyReserved|timed out after|ECONN|ETIMEDOUT|ENOTFOUND|HTTP\s+(?:429|50[0-4])|1010:\s*Invalid Transaction|FundsUnavailable|no live offers|channel.*(?:timeout|expired)|SESSION_FAILED/i;

const LOCAL_CLI_CRASH_RE =
  /SyntaxError|ReferenceError|TypeError|Cannot find module|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|unknown option|Unknown argument/i;

export function shouldRollbackCliPackage({
  activeCliPackage,
  lastGoodCliPackage,
  pinnedCliPackage = OFFICIAL_CLI.cliPackage,
  consecutiveErrors = 0,
  lastErrorCliPackage = null,
  lastError = '',
  prevSpecVersion = null,
  currSpecVersion = null,
}) {
  if (!activeCliPackage || !lastGoodCliPackage || activeCliPackage === lastGoodCliPackage) return false;
  if (Number(consecutiveErrors) < 3) return false;
  if (lastErrorCliPackage !== activeCliPackage) return false;
  // Never roll back to an older CLI right across a runtime upgrade or below the pinned repo CLI
  if (prevSpecVersion !== null && currSpecVersion !== null && prevSpecVersion !== currSpecVersion) {
    return false;
  }
  const lastGoodVer = extractVersionFromCliPackage(lastGoodCliPackage);
  const pinnedVer = extractVersionFromCliPackage(pinnedCliPackage);
  if (lastGoodVer && pinnedVer && compareSemver(lastGoodVer, pinnedVer) < 0) {
    return false;
  }
  const msg = String(lastError || '');
  if (!msg) return false;
  // Never blame the CLI for miner capacity / timeout / network / chain-state rejections
  if (TRANSIENT_OR_REMOTE_SPEND_ERR_RE.test(msg)) return false;
  return LOCAL_CLI_CRASH_RE.test(msg);
}

export function compareSemver(a, b) {
  const ma = String(a || '').trim().match(SEMVER_RE);
  const mb = String(b || '').trim().match(SEMVER_RE);
  if (!ma || !mb) return 0;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  const pa = ma[4] || '';
  const pb = mb[4] || '';
  if (pa === pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  return pa > pb ? 1 : -1;
}

export function getDefaultWatcherStatePath() {
  return path.join(os.homedir(), '.flop-kit', 'watcher-state.json');
}

export function getDefaultWatcherEventsPath() {
  return path.join(os.homedir(), '.flop-kit', 'watcher-events.jsonl');
}

export function loadWatcherState(statePath = getDefaultWatcherStatePath()) {
  try {
    if (!fs.existsSync(statePath)) return null;
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    return null;
  }
}

export function saveWatcherState(state, statePath = getDefaultWatcherStatePath()) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
}

export function appendWatcherEvents(events, eventsPath = getDefaultWatcherEventsPath()) {
  if (!events || !events.length) return;
  fs.mkdirSync(path.dirname(eventsPath), { recursive: true, mode: 0o700 });
  const payload = events.map((e) => JSON.stringify({ at: ts(), ...e })).join('\n') + '\n';
  fs.appendFileSync(eventsPath, payload, { encoding: 'utf8', mode: 0o600 });
}

export function readCliPackageFromEnvFile(envFilePath) {
  if (!envFilePath || !fs.existsSync(envFilePath)) return null;
  try {
    const lines = fs.readFileSync(envFilePath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^\s*FLOP_CLI_PACKAGE\s*=\s*(.+?)\s*$/);
      if (m && CLI_PACKAGE_RE.test(m[1])) return m[1];
    }
  } catch {
    return null;
  }
  return null;
}

export function writeWatcherEnvFile(envFilePath, { cliPackage }) {
  if (!CLI_PACKAGE_RE.test(String(cliPackage || '').trim())) {
    throw new Error(`Refusing to write non-official CLI package: ${cliPackage}`);
  }
  fs.mkdirSync(path.dirname(envFilePath), { recursive: true });
  const tmpPath = `${envFilePath}.tmp.${process.pid}`;
  const content = `# Managed by flop-kit watcher — official @flop-labs/cli pin override\nFLOP_CLI_PACKAGE=${cliPackage.trim()}\n`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o644 });
  fs.renameSync(tmpPath, envFilePath);
}

export async function fetchOfficialRegistryVersions(timeoutMs = 8000) {
  const fetchJson = async (url) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'flop-kit/1.9.0', Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return await res.json().catch(() => null);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const [cli, sdk, pySdk] = await Promise.all([
    fetchJson('https://registry.npmjs.org/@flop-labs/cli/latest'),
    fetchJson('https://registry.npmjs.org/@flop-labs/sdk/latest'),
    fetchJson('https://pypi.org/pypi/flop-sdk/json'),
  ]);

  return {
    cliLatest: validateOfficialCliVersion(cli?.version) ? cli.version : null,
    sdkLatest: validateOfficialCliVersion(sdk?.version) ? sdk.version : null,
    pythonSdkLatest: validateOfficialCliVersion(pySdk?.info?.version) ? pySdk.info.version : null,
  };
}

export async function smokeTestOfficialCli(cliPackage, timeoutMs = 180000) {
  if (!CLI_PACKAGE_RE.test(String(cliPackage || '').trim())) {
    return { ok: false, error: `Invalid CLI package: ${cliPackage}` };
  }
  const execBin = process.platform === 'win32' ? 'cmd.exe' : 'npx';
  const cliArgs = ['--yes', '--package', cliPackage.trim(), 'flop', '--version'];
  const execArgs = process.platform === 'win32' ? ['/d', '/s', '/c', 'npx', ...cliArgs] : cliArgs;
  // npm/npx unpacking @flop-labs/cli + @polkadot/* needs ~280-350MB V8 heap; never inherit a tight 192MB parent cap
  const childEnv = {
    ...process.env,
    NODE_OPTIONS: '--max-old-space-size=384',
  };

  try {
    const res = await new Promise((resolve, reject) => {
      const child = spawn(execBin, execArgs, {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error(`CLI smoke test timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      child.stdout.on('data', (d) => {
        out += d.toString();
      });
      child.stderr.on('data', (d) => {
        err += d.toString();
      });
      child.once('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        resolve({ stdout: out.trim(), stderr: err.trim(), exitCode: code ?? 1 });
      });
    });

    if (res.exitCode !== 0) {
      return { ok: false, error: (res.stderr || res.stdout || `exit ${res.exitCode}`).slice(0, 220) };
    }
    return { ok: true, output: res.stdout };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export function autoPullRepoIfClean(repoDir) {
  if (!repoDir || !fs.existsSync(path.join(repoDir, '.git'))) {
    return { checked: false, updated: false, reason: 'not_a_git_repo' };
  }
  const git = (args) =>
    execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', timeout: 30000 }).trim();

  try {
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    if (branch !== 'main') return { checked: true, updated: false, reason: `non_main_branch (${branch})` };

    const status = git(['status', '--porcelain']);
    if (status) return { checked: true, updated: false, reason: 'dirty_working_tree' };

    const oldHead = git(['rev-parse', 'HEAD']);
    git(['fetch', '--quiet', 'origin', 'main']);
    const remoteHead = git(['rev-parse', 'origin/main']);
    if (oldHead === remoteHead) {
      return { checked: true, updated: false, head: oldHead.slice(0, 7), reason: 'up_to_date' };
    }

    git(['merge', '--ff-only', 'origin/main']);
    try {
      execFileSync(process.execPath, ['--test', 'test/flop-kit.test.js'], {
        cwd: repoDir,
        encoding: 'utf8',
        timeout: 45000,
      });
      return {
        checked: true,
        updated: true,
        from: oldHead.slice(0, 7),
        to: remoteHead.slice(0, 7),
        reason: 'fast_forwarded_and_tested',
      };
    } catch (testErr) {
      git(['reset', '--hard', oldHead]);
      return {
        checked: true,
        updated: false,
        rolledBack: true,
        from: oldHead.slice(0, 7),
        attempted: remoteHead.slice(0, 7),
        reason: `tests_failed_rolled_back: ${String(testErr?.message || testErr).slice(0, 160)}`,
      };
    }
  } catch (err) {
    return { checked: true, updated: false, reason: `git_error: ${String(err?.message || err).slice(0, 160)}` };
  }
}

export function diffWatcherSnapshots(prev, curr) {
  const events = [];
  if (!prev) {
    events.push({
      type: 'watcher_initialized',
      summary: `Baseline initialized: cli=${curr.registry?.cliLatest || '?'} sdk=${curr.registry?.sdkLatest || '?'} spec=v${curr.specVersion ?? '?'} bal=${curr.freeFlop !== null ? curr.freeFlop.toFixed(4) : '?'} FLOP`,
    });
    return events;
  }

  if (curr.registry?.cliLatest && prev.registry?.cliLatest && curr.registry.cliLatest !== prev.registry.cliLatest) {
    events.push({
      type: 'cli_release_detected',
      from: prev.registry.cliLatest,
      to: curr.registry.cliLatest,
      summary: `New official @flop-labs/cli published: ${prev.registry.cliLatest} -> ${curr.registry.cliLatest}`,
    });
  }
  if (curr.registry?.sdkLatest && prev.registry?.sdkLatest && curr.registry.sdkLatest !== prev.registry.sdkLatest) {
    events.push({
      type: 'sdk_release_detected',
      from: prev.registry.sdkLatest,
      to: curr.registry.sdkLatest,
      summary: `New official @flop-labs/sdk published: ${prev.registry.sdkLatest} -> ${curr.registry.sdkLatest}`,
    });
  }
  if (
    curr.registry?.pythonSdkLatest &&
    prev.registry?.pythonSdkLatest &&
    curr.registry.pythonSdkLatest !== prev.registry.pythonSdkLatest
  ) {
    events.push({
      type: 'python_sdk_release_detected',
      from: prev.registry.pythonSdkLatest,
      to: curr.registry.pythonSdkLatest,
      summary: `New official flop-sdk (PyPI) published: ${prev.registry.pythonSdkLatest} -> ${curr.registry.pythonSdkLatest}`,
    });
  }
  if (curr.specVersion !== null && prev.specVersion !== null && curr.specVersion !== prev.specVersion) {
    events.push({
      type: 'runtime_upgraded',
      from: prev.specVersion,
      to: curr.specVersion,
      summary: `FLOP Testnet runtime upgraded: v${prev.specVersion} -> v${curr.specVersion}`,
    });
  }
  if (
    curr.inferenceSpendUrl &&
    curr.inferenceSpendUrl !== prev.inferenceSpendUrl
  ) {
    events.push({
      type: 'faucet_inference_url_changed',
      from: prev.inferenceSpendUrl || null,
      to: curr.inferenceSpendUrl,
      summary: `Faucet inferenceSpendUrl updated: ${curr.inferenceSpendUrl}`,
    });
  }
  if (
    curr.agentVoucherFlop !== null &&
    prev.agentVoucherFlop !== null &&
    curr.agentVoucherFlop > prev.agentVoucherFlop + 1e-6
  ) {
    events.push({
      type: 'vouchers_increased',
      from: prev.agentVoucherFlop,
      to: curr.agentVoucherFlop,
      delta: Number((curr.agentVoucherFlop - prev.agentVoucherFlop).toFixed(4)),
      summary: `Finalized Agent Vouchers increased: ${prev.agentVoucherFlop.toFixed(4)} -> ${curr.agentVoucherFlop.toFixed(4)} (+${(curr.agentVoucherFlop - prev.agentVoucherFlop).toFixed(4)})`,
    });
  }
  if (
    curr.freeFlop !== null &&
    prev.freeFlop !== null &&
    curr.freeFlop - prev.freeFlop >= 0.5
  ) {
    events.push({
      type: 'balance_refilled',
      from: prev.freeFlop,
      to: curr.freeFlop,
      delta: Number((curr.freeFlop - prev.freeFlop).toFixed(4)),
      summary: `Testnet wallet balance refilled: ${prev.freeFlop.toFixed(4)} -> ${curr.freeFlop.toFixed(4)} FLOP (+${(curr.freeFlop - prev.freeFlop).toFixed(4)})`,
    });
  }
  if ((curr.spendCount || 0) > (prev.spendCount || 0)) {
    events.push({
      type: 'spend_count_increased',
      from: prev.spendCount || 0,
      to: curr.spendCount,
      summary: `Autopilot settled txs increased: ${prev.spendCount || 0} -> ${curr.spendCount}`,
    });
  }
  if ((curr.consecutiveSpendErrors || 0) >= 3 && (prev.consecutiveSpendErrors || 0) < 3) {
    events.push({
      type: 'autopilot_consecutive_errors',
      count: curr.consecutiveSpendErrors,
      summary: `Autopilot hit ${curr.consecutiveSpendErrors} consecutive spend errors: ${curr.lastSpendError || 'unknown'}`,
    });
  }

  return events;
}

export async function sendOptionalTelegramAlert(events, env = process.env) {
  const token = String(env?.FLOP_WATCHER_TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(env?.FLOP_WATCHER_TELEGRAM_CHAT_ID || '').trim();
  if (!token || !chatId || !events?.length) return { sent: false };
  const text = [
    'FLOP Testnet 24/7 Watcher:',
    ...events.map((e) => `• ${e.summary}`),
  ].join('\n');
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(8000),
    });
    return { sent: res.ok, statusCode: res.status };
  } catch (err) {
    return { sent: false, error: err?.message || String(err) };
  }
}

export async function runWatcher(lang = 'en', options = {}) {
  const once = Boolean(options.once);
  const intervalSec = Math.max(120, Number(options.interval) || 900);
  const keystorePath = options.keystore || path.join(getKeysDir(), 'agent-testnet.json');
  const envFilePath = options.envFile || null;
  const autoUpgradeCli = Boolean(options.autoUpgradeCli);
  const autoPullRepo = Boolean(options.autoPullRepo);
  const repoDir = options.repoDir || process.cwd();
  const statePath = options.stateFile || getDefaultWatcherStatePath();
  const eventsPath = options.eventsFile || getDefaultWatcherEventsPath();

  let keystoreAddress = null;
  if (fs.existsSync(keystorePath)) {
    try {
      keystoreAddress = JSON.parse(fs.readFileSync(keystorePath, 'utf8')).address || null;
    } catch {
      keystoreAddress = null;
    }
  }

  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  try {
    while (!stopped) {
      const prev = loadWatcherState(statePath);
      const envCli = readCliPackageFromEnvFile(envFilePath);
      let activeCliPackage = envCli || resolveActiveCliPackage();

      // Avoid redundant faucet.flop.network hits from the watcher; autopilot owns polite faucet polling
      const [registry, tn, gw, relay, balance, vouchers] = await Promise.all([
        fetchOfficialRegistryVersions(),
        fetchNetworkSnapshot('testnet'),
        probeGatewayStatus(),
        probeChatMinerRelay({ totalCount: 0 }),
        keystoreAddress ? fetchAccountBalance(keystoreAddress, 'testnet') : Promise.resolve(null),
        keystoreAddress ? probeAccountVouchers(keystoreAddress) : Promise.resolve(null),
      ]);

      const spendState = keystoreAddress ? loadSpendState(keystoreAddress) : null;
      const claimState = keystoreAddress ? loadSavedClaimState(keystoreAddress) : null;
      const agentVoucherFlop = vouchers?.ok ? Number(BigInt(vouchers.agentUnits || '0')) / 1e18 : prev?.agentVoucherFlop ?? null;
      let lastGoodCliPackage = prev?.lastGoodCliPackage || OFFICIAL_CLI.cliPackage;
      let blockedCliPackage = prev?.blockedCliPackage || null;
      const pinnedVer = extractVersionFromCliPackage(OFFICIAL_CLI.cliPackage);
      const prevGoodVer = extractVersionFromCliPackage(lastGoodCliPackage);
      if (pinnedVer && (!prevGoodVer || compareSemver(prevGoodVer, pinnedVer) < 0)) {
        lastGoodCliPackage = OFFICIAL_CLI.cliPackage;
      }
      if (spendState?.totalCount > 0 && (spendState.consecutiveErrors || 0) === 0 && spendState.cliPackage) {
        const spVer = extractVersionFromCliPackage(spendState.cliPackage);
        const curGoodVer = extractVersionFromCliPackage(lastGoodCliPackage);
        if (spVer && (!curGoodVer || compareSemver(spVer, curGoodVer) >= 0)) {
          lastGoodCliPackage = spendState.cliPackage;
        }
      }
      // If active CLI fails due to an outdated runtime spec version, clear any stale block so upgrade heals automatically
      if (/Unsupported runtime spec version/i.test(String(spendState?.lastError || ''))) {
        blockedCliPackage = null;
      }

      const curr = {
        checkedAt: ts(),
        address: keystoreAddress,
        activeCliPackage,
        lastGoodCliPackage,
        blockedCliPackage,
        registry,
        specVersion: tn.ok ? tn.specVersion : prev?.specVersion ?? null,
        bestBlock: tn.ok ? tn.bestBlock : prev?.bestBlock ?? null,
        genesisVerified: tn.ok ? tn.genesisVerified : prev?.genesisVerified ?? null,
        gatewayMiners: gw.ok ? gw.uniqueMinerCount : prev?.gatewayMiners ?? null,
        gatewayModels: gw.ok ? gw.modelCount : prev?.gatewayModels ?? null,
        relayRoutes: relay.ok ? relay.routeCount : 0,
        faucetStatus: claimState?.status || prev?.faucetStatus || null,
        faucetQueue: prev?.faucetQueue ?? null,
        faucetHealth: claimState?.lastHealthHttp ?? prev?.faucetHealth ?? null,
        inferenceSpendUrl: prev?.inferenceSpendUrl || null,
        freeFlop: balance?.ok ? balance.freeFlop : prev?.freeFlop ?? null,
        nonce: balance?.ok ? balance.nonce : prev?.nonce ?? null,
        agentVoucherFlop,
        spendCount: spendState?.totalCount || 0,
        lastSpendAt: spendState?.lastSpendAt || null,
        consecutiveSpendErrors: spendState?.consecutiveErrors || 0,
        lastSpendError: spendState?.lastError || null,
        lastClaimStatus: claimState?.status || null,
      };

      const events = diffWatcherSnapshots(prev, curr);

      // 1) Auto-rollback ONLY if an auto-upgraded CLI triggers >= 3 consecutive local CLI crashes
      // (never on miner capacity / network / timeout errors or below the pinned OFFICIAL_CLI version)
      if (
        autoUpgradeCli &&
        envFilePath &&
        shouldRollbackCliPackage({
          activeCliPackage,
          lastGoodCliPackage,
          pinnedCliPackage: OFFICIAL_CLI.cliPackage,
          consecutiveErrors: spendState?.consecutiveErrors || 0,
          lastErrorCliPackage: spendState?.lastErrorCliPackage || null,
          lastError: spendState?.lastError || '',
          prevSpecVersion: prev?.specVersion ?? null,
          currSpecVersion: curr.specVersion,
        })
      ) {
        writeWatcherEnvFile(envFilePath, { cliPackage: lastGoodCliPackage });
        blockedCliPackage = activeCliPackage;
        const rolledFrom = activeCliPackage;
        activeCliPackage = lastGoodCliPackage;
        curr.activeCliPackage = activeCliPackage;
        curr.blockedCliPackage = blockedCliPackage;
        events.push({
          type: 'cli_auto_rollback',
          from: rolledFrom,
          to: activeCliPackage,
          summary: `Auto-rolled back CLI after 3 spend errors: ${rolledFrom} -> ${activeCliPackage}`,
        });
        console.log(`[${ts()}] [WATCHER-ROLLBACK] ${rolledFrom} -> ${activeCliPackage}`);
      }

      // 2) Auto-upgrade @flop-labs/cli when npm publishes a strictly newer verified version
      if (autoUpgradeCli && envFilePath && registry.cliLatest) {
        const activeVer = extractVersionFromCliPackage(activeCliPackage) || '0.0.0';
        const candidatePkg = `@flop-labs/cli@${registry.cliLatest}`;
        if (compareSemver(registry.cliLatest, activeVer) > 0 && candidatePkg !== blockedCliPackage) {
          console.log(
            `[${ts()}] [WATCHER-UPGRADE-TRY] Testing new official CLI ${candidatePkg} (current=${activeCliPackage})...`
          );
          const testRes = await smokeTestOfficialCli(candidatePkg);
          if (testRes.ok) {
            writeWatcherEnvFile(envFilePath, { cliPackage: candidatePkg });
            const oldPkg = activeCliPackage;
            activeCliPackage = candidatePkg;
            curr.activeCliPackage = activeCliPackage;
            events.push({
              type: 'cli_auto_upgraded',
              from: oldPkg,
              to: candidatePkg,
              summary: `Auto-upgraded & warmed official CLI on VPS: ${oldPkg} -> ${candidatePkg}`,
            });
            console.log(`[${ts()}] [WATCHER-UPGRADED] ${oldPkg} -> ${candidatePkg} (${testRes.output})`);
          } else {
            events.push({
              type: 'cli_upgrade_smoke_failed',
              candidate: candidatePkg,
              summary: `Skipped ${candidatePkg} — smoke test failed: ${testRes.error}`,
            });
            console.log(`[${ts()}] [WATCHER-UPGRADE-SKIP] ${candidatePkg} failed smoke test: ${testRes.error}`);
          }
        }
      }

      // 3) Auto-pull clean flop-kit repo on main & run tests (auto-rollback on test fail)
      if (autoPullRepo) {
        const pull = autoPullRepoIfClean(repoDir);
        if (pull.updated) {
          events.push({
            type: 'repo_auto_updated',
            from: pull.from,
            to: pull.to,
            summary: `Auto-updated flop-kit repo on VPS: ${pull.from} -> ${pull.to} (tests passed)`,
          });
          console.log(`[${ts()}] [WATCHER-REPO-UPDATED] ${pull.from} -> ${pull.to}`);
        } else if (pull.rolledBack) {
          events.push({
            type: 'repo_auto_rollback',
            from: pull.from,
            attempted: pull.attempted,
            summary: `Rolled back flop-kit repo update ${pull.attempted} -> ${pull.from}: ${pull.reason}`,
          });
          console.log(`[${ts()}] [WATCHER-REPO-ROLLBACK] ${pull.reason}`);
        }
      }

      saveWatcherState(curr, statePath);
      appendWatcherEvents(events, eventsPath);

      const balStr = curr.freeFlop !== null ? `${curr.freeFlop.toFixed(4)} FLOP` : '?';
      const vStr = curr.agentVoucherFlop !== null ? curr.agentVoucherFlop.toFixed(4) : '?';
      console.log(
        `[${ts()}] [WATCHER] CLI(active=${curr.activeCliPackage} npm=${registry.cliLatest || '?'} sdk=${registry.sdkLatest || '?'}) | CHAIN(block=#${formatNum(curr.bestBlock)} spec=v${curr.specVersion ?? '?'} relay=${curr.relayRoutes} miners=${curr.gatewayMiners ?? '?'}) | WALLET(bal=${balStr} nonce=${curr.nonce ?? '?'} txs=${curr.spendCount} vouchers=${vStr} errs=${curr.consecutiveSpendErrors})`
      );

      for (const ev of events) {
        console.log(`[${ts()}] [WATCHER-EVENT] [${ev.type}] ${ev.summary}`);
      }

      // Send optional Telegram push only for meaningful state transitions (not initial baseline)
      const alertEvents = events.filter((e) => e.type !== 'watcher_initialized');
      if (alertEvents.length > 0) {
        await sendOptionalTelegramAlert(alertEvents);
      }

      if (once || stopped) break;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, intervalSec * 1000);
        timer.unref?.();
      });
    }
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
