/**
 * Zero-dependency Weekly FLOP Testnet Telemetry Report generator & safe Git publisher.
 *
 * Publishes strictly protocol-level public metrics to `reports/weekly-YYYY-Www.md`
 * and `reports/latest.md` inside the `flop-kit` repository (never exposes wallet
 * addresses, private keys, passwords, .env files, or host IP addresses).
 *
 * Optionally (`--sync-pins`) syncs newer official npm/PyPI pins into `src/constants.js`
 * and (`--git-push`) verifies `node --test` + privacy audit before committing & pushing
 * via a scoped per-repo SSH deploy key.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { c, formatNum } from '../ansi.js';
import { BRANDING } from '../branding.js';
import { OFFICIAL_CLI, OFFICIAL_LINKS } from '../constants.js';
import {
  assertOfficialUrl,
  fetchFeeMultiplier,
  fetchNetworkSnapshot,
  probeFaucetIdentity,
  probeGatewayStatus,
} from '../rpc.js';
import {
  compareSemver,
  fetchOfficialRegistryVersions,
  validateOfficialCliVersion,
} from './watcher.js';

const SENSITIVE_PATTERNS = [
  /BEGIN (?:ENCRYPTED )?(?:RSA |EC |OPENSSH )?PRIVATE KEY/i,
  /FLOP_KEYSTORE_PASSWORD\s*=\s*\S+/i,
  /gh[pousr]_[A-Za-z0-9_]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b/, // Prevent leaking any IPv4 host address
  /\b5[1-9A-HJ-NP-Za-km-z]{47}\b/, // Prevent leaking any personal SS58 address into public reports
];

export function getIsoWeekLabel(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function computeGasStats(samples = []) {
  const nums = samples
    .map((x) => Number(x))
    .filter((x) => Number.isFinite(x) && x > 0)
    .sort((a, b) => a - b);
  if (!nums.length) {
    return {
      count: 0,
      min: null,
      p10: null,
      median: null,
      avg: null,
      p90: null,
      max: null,
      pctAtOrBelow10x: null,
      pctAtOrBelow50x: null,
    };
  }
  const pick = (q) => nums[Math.min(nums.length - 1, Math.floor((nums.length - 1) * q))];
  const sum = nums.reduce((a, b) => a + b, 0);
  const le10 = nums.filter((x) => x <= 10).length;
  const le50 = nums.filter((x) => x <= 50).length;
  return {
    count: nums.length,
    min: Number(nums[0].toFixed(1)),
    p10: Number(pick(0.1).toFixed(1)),
    median: Number(pick(0.5).toFixed(1)),
    avg: Number((sum / nums.length).toFixed(1)),
    p90: Number(pick(0.9).toFixed(1)),
    max: Number(nums[nums.length - 1].toFixed(1)),
    pctAtOrBelow10x: Number(((le10 / nums.length) * 100).toFixed(1)),
    pctAtOrBelow50x: Number(((le50 / nums.length) * 100).toFixed(1)),
  };
}

export function parseGasSamplesFromLogText(logText) {
  const matches = String(logText || '').matchAll(/mult=([0-9]+(?:\.[0-9]+)?)x/g);
  const out = [];
  for (const m of matches) {
    const v = Number(m[1]);
    if (Number.isFinite(v) && v > 0) out.push(v);
  }
  return out;
}

export function readJournalGasSamples(since = '7 days ago', unit = 'flop-kit-autopilot.service') {
  try {
    const raw = execFileSync(
      'journalctl',
      ['-u', unit, '--since', since, '--no-pager', '-o', 'cat'],
      { encoding: 'utf8', maxBuffer: 25 * 1024 * 1024, timeout: 15000 }
    );
    return parseGasSamplesFromLogText(raw);
  } catch {
    return [];
  }
}

export function assertNoSensitiveData(text) {
  const s = String(text || '');
  for (const re of SENSITIVE_PATTERNS) {
    if (re.test(s)) {
      throw new Error(`Privacy guard blocked report containing pattern: ${re}`);
    }
  }
  return true;
}

export function renderWeeklyReportMarkdown({
  weekLabel,
  generatedAt,
  testnet,
  gateway,
  feeInfo,
  gasStats,
  faucet,
  limits,
  packages,
}) {
  const lines = [
    `# FLOP Network Testnet — Weekly Telemetry Report (${weekLabel})`,
    '',
    `> Automated, zero-dependency public telemetry snapshot published by [\`${BRANDING.toolName}\` v${BRANDING.version}](${BRANDING.repoUrl}).`,
    `> Generated at \`${generatedAt}\` · Protocol metrics only (zero private keys, wallet addresses, or host identifiers).`,
    '',
    '## 1. Chain & Runtime Snapshot',
    '',
    '| Metric | Value |',
    '|---|---|',
    `| Network | ${testnet?.ok ? testnet.chainName : 'FLOP Public Testnet'} |`,
    `| Best / Finalized Block | ${testnet?.ok ? `\`#${formatNum(testnet.bestBlock)}\` / \`#${formatNum(testnet.finalizedBlock)}\`` : 'unavailable'} |`,
    `| Runtime Spec Version | ${testnet?.ok ? `\`v${testnet.specVersion}\`` : 'unavailable'} |`,
    `| Genesis Integrity | ${testnet?.ok ? (testnet.genesisVerified ? 'Verified (`OK`)' : 'MISMATCH') : 'unavailable'} |`,
    `| RPC Peers / Latency | ${testnet?.ok ? `${formatNum(testnet.peers)} / ${testnet.latencyMs} ms` : 'unavailable'} |`,
    `| Live \`NextFeeMultiplier\` | ${feeInfo?.ok ? `\`${feeInfo.multiplier.toFixed(2)}×\` (est. open-channel fee: \`${feeInfo.estimatedGasFlop.toFixed(4)} $FLOP\`)` : 'unavailable'} |`,
    '',
  ];

  if (gasStats && gasStats.count > 0) {
    lines.push(
      '## 2. 7-Day `TransactionPayment.NextFeeMultiplier` Distribution',
      '',
      `Observed across **${formatNum(gasStats.count)}** live RPC storage readings over the past 7 days:`,
      '',
      '| Stat | Multiplier |',
      '|---|---:|',
      `| Min | \`${gasStats.min}×\` |`,
      `| P10 | \`${gasStats.p10}×\` |`,
      `| Median (P50) | \`${gasStats.median}×\` |`,
      `| Mean | \`${gasStats.avg}×\` |`,
      `| P90 | \`${gasStats.p90}×\` |`,
      `| Max (Peak) | \`${gasStats.max}×\` |`,
      `| Share \`<= 10×\` | \`${gasStats.pctAtOrBelow10x}%\` |`,
      `| Share \`<= 50×\` | \`${gasStats.pctAtOrBelow50x}%\` |`,
      ''
    );
  } else {
    lines.push(
      '## 2. 7-Day `TransactionPayment.NextFeeMultiplier` Distribution',
      '',
      '_No local systemd journal history attached for this snapshot._',
      ''
    );
  }

  lines.push(
    '## 3. Inference Gateway & Serving Capacity',
    '',
    '| Metric | Value |',
    '|---|---|',
    `| Gateway Status | ${gateway?.ok ? `\`LIVE\` (${gateway.version || 'ok'})` : `\`${gateway?.status || 'unavailable'}\``} |`,
    `| Registered Serving Models | \`${gateway?.modelCount ?? 0}\` |`,
    `| Unique Active Miners | \`${formatNum(gateway?.uniqueMinerCount ?? 0)}\` |`,
    ''
  );

  if (Array.isArray(gateway?.models) && gateway.models.length > 0) {
    lines.push('| Model ID | Miners | Context |', '|---|---:|---:|');
    for (const m of gateway.models.slice(0, 15)) {
      lines.push(
        `| \`${m.id}\` | ${formatNum(m.minerCount)} | ${m.contextLength ? formatNum(m.contextLength) : '—'} |`
      );
    }
    lines.push('');
  }

  const ag = limits?.faucet?.agent;
  const sm = limits?.sponsor?.miner;
  const sv = limits?.sponsor?.validator;
  lines.push(
    '## 4. Faucet & Sponsorship Quotas',
    '',
    '| Pool / Role | Status / Snapshot |',
    '|---|---|',
    `| Testnet Faucet | \`${faucet?.faucetStatus || limits?.faucet?.status || 'unknown'}\` · pending queue: \`${formatNum(limits?.faucet?.pendingGrants ?? faucet?.pendingGrants ?? 0)}\` |`,
    `| Daily Cap Remaining | ${limits?.faucet?.dailyCap?.remainingFlop ? `\`${formatNum(Number(limits.faucet.dailyCap.remainingFlop))} $FLOP\`` : '—'} |`,
    `| Agent Starter / Daily Refill | ${ag ? `\`${ag.grantFlop} $FLOP\` starter · \`${ag.refillFlop} $FLOP\` / 24h refill (min spend \`${ag.minimumRefillSpendFlop} $FLOP\`)` : '—'} |`,
    `| Miner Stake Sponsorship | ${sm ? `\`${sm.status}\` · active \`${formatNum(sm.capacity?.active)}\` / \`${formatNum(sm.capacity?.max)}\` slots (daily \`${sm.dailyNewSponsorships?.used}/${sm.dailyNewSponsorships?.limit}\`)` : '—'} |`,
    `| Validator Stake Sponsorship | ${sv ? `\`${sv.status}\` · active \`${formatNum(sv.capacity?.active)}\` / \`${formatNum(sv.capacity?.max)}\` seats` : '—'} |`,
    '',
    '## 5. Official FLOP Labs Packages',
    '',
    '| Package | Registry Latest | `flop-kit` Default Pin |',
    '|---|---|---|',
    `| \`@flop-labs/cli\` (npm) | \`${packages?.cliLatest || 'unknown'}\` | \`${OFFICIAL_CLI.cliPackage}\` |`,
    `| \`@flop-labs/sdk\` (npm) | \`${packages?.sdkLatest || 'unknown'}\` | \`${OFFICIAL_CLI.sdkPackage}\` |`,
    `| \`flop-sdk\` (PyPI) | \`${packages?.pythonSdkLatest || 'unknown'}\` | \`${OFFICIAL_CLI.pythonSdkPackage}\` |`,
    '',
    '---',
    '',
    `Official links: [flop.finance](${OFFICIAL_LINKS.website}) · [docs.flop.network](${OFFICIAL_LINKS.docs}) · [testnet.flopscan.io](${OFFICIAL_LINKS.explorerTestnet}) · [technocore.chat](${OFFICIAL_LINKS.technocore}) · [@flop_labs](${OFFICIAL_LINKS.xOfficial})`,
    ''
  );

  const markdown = lines.join('\n');
  assertNoSensitiveData(markdown);
  return markdown;
}

export function syncOfficialPinsInConstants(constantsPath, packages) {
  if (!fs.existsSync(constantsPath) || !packages) return [];
  let content = fs.readFileSync(constantsPath, 'utf8');
  const changes = [];

  const maybeBump = (field, pkgPrefix, sep, latest) => {
    if (!latest || !validateOfficialCliVersion(latest)) return;
    const re = new RegExp(`(${field}:\\s*')${pkgPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${sep}([0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?)(')`);
    const m = content.match(re);
    if (m && compareSemver(latest, m[2]) > 0) {
      content = content.replace(re, `$1${pkgPrefix}${sep}${latest}$3`);
      changes.push(`${pkgPrefix}${sep}${m[2]} -> ${latest}`);
    }
  };

  maybeBump('cliPackage', '@flop-labs/cli', '@', packages.cliLatest);
  maybeBump('sdkPackage', '@flop-labs/sdk', '@', packages.sdkLatest);
  maybeBump('pythonSdkPackage', 'flop-sdk', '==', packages.pythonSdkLatest);

  if (changes.length > 0) {
    fs.writeFileSync(constantsPath, content, 'utf8');
  }
  return changes;
}

async function fetchFaucetLimitsSafe(timeoutMs = 10000) {
  try {
    const url = assertOfficialUrl(`${OFFICIAL_LINKS.faucet.replace(/\/+$/, '')}/limits`);
    const res = await fetch(url, {
      headers: { 'User-Agent': `${BRANDING.toolName}/${BRANDING.version}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function runReportModule(lang = 'en', options = {}) {
  const repoDir = path.resolve(options.repoDir || process.cwd());
  const weekLabel = getIsoWeekLabel(new Date());
  const generatedAt = new Date().toISOString();
  const reportsDir = path.join(repoDir, 'reports');
  const weekFile = path.join(reportsDir, `weekly-${weekLabel}.md`);
  const latestFile = path.join(reportsDir, 'latest.md');

  if (options.gitPush) {
    execFileSync('git', ['-C', repoDir, 'fetch', '--quiet', 'origin', 'main'], { timeout: 30000 });
    const dirty = execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
    if (dirty) {
      throw new Error(`Refusing --git-push on dirty working tree: ${dirty.slice(0, 160)}`);
    }
    execFileSync('git', ['-C', repoDir, 'merge', '--ff-only', 'origin/main'], { timeout: 20000 });
  }

  const [testnet, gateway, feeInfo, faucet, limits, packages] = await Promise.all([
    fetchNetworkSnapshot('testnet'),
    probeGatewayStatus(),
    fetchFeeMultiplier('testnet'),
    probeFaucetIdentity(),
    fetchFaucetLimitsSafe(),
    fetchOfficialRegistryVersions(),
  ]);

  let pinChanges = [];
  if (options.syncPins) {
    pinChanges = syncOfficialPinsInConstants(path.join(repoDir, 'src', 'constants.js'), packages);
  }

  const rawSamples = options.fromJournal
    ? readJournalGasSamples(options.since || '7 days ago')
    : Array.isArray(options.samples)
      ? options.samples
      : [];
  const gasStats = computeGasStats(rawSamples);

  const markdown = renderWeeklyReportMarkdown({
    weekLabel,
    generatedAt,
    testnet,
    gateway,
    feeInfo,
    gasStats,
    faucet,
    limits,
    packages,
  });

  if (options.write || options.gitPush) {
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(weekFile, markdown, 'utf8');
    fs.writeFileSync(latestFile, markdown, 'utf8');
  }

  let pushed = false;
  let commitSha = null;
  if (options.gitPush) {
    try {
      // Verify unit tests pass before ever committing/pushing
      execFileSync(process.execPath, ['--test', path.join(repoDir, 'test', 'flop-kit.test.js')], {
        cwd: repoDir,
        timeout: 45000,
      });

      const filesToStage = ['reports/latest.md', `reports/weekly-${weekLabel}.md`];
      if (pinChanges.length > 0) filesToStage.push('src/constants.js');
      execFileSync('git', ['-C', repoDir, 'add', ...filesToStage], { timeout: 15000 });

      const diffCached = execFileSync('git', ['-C', repoDir, 'diff', '--cached', '--name-only'], {
        encoding: 'utf8',
      }).trim();

      if (diffCached) {
        const msg =
          pinChanges.length > 0
            ? `chore(telemetry): weekly Testnet report ${weekLabel} + sync pins (${pinChanges.join(', ')})`
            : `chore(telemetry): publish weekly FLOP Testnet report (${weekLabel})`;
        execFileSync('git', ['-C', repoDir, 'commit', '-m', msg], { timeout: 15000 });
        execFileSync('git', ['-C', repoDir, 'push', 'origin', 'main'], { timeout: 45000 });
        commitSha = execFileSync('git', ['-C', repoDir, 'rev-parse', '--short', 'HEAD'], {
          encoding: 'utf8',
        }).trim();
        pushed = true;
      }
    } catch (err) {
      // Roll back uncommitted/failed local changes cleanly so watcher auto-pull never breaks
      try {
        execFileSync('git', ['-C', repoDir, 'reset', '--hard', 'origin/main'], { timeout: 15000 });
      } catch {}
      throw err;
    }
  }

  const result = {
    ok: true,
    weekLabel,
    generatedAt,
    weekFile: options.write || options.gitPush ? weekFile : null,
    gasSamples: gasStats.count,
    specVersion: testnet?.specVersion ?? null,
    bestBlock: testnet?.bestBlock ?? null,
    liveMultiplier: feeInfo?.multiplier ?? null,
    pinChanges,
    pushed,
    commitSha,
  };

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (!options.write && !options.gitPush) {
    console.log(markdown);
  } else {
    console.log(
      c.green(
        `[${generatedAt}] [WEEKLY-REPORT] week=${weekLabel} block=#${testnet?.bestBlock ?? '?'} spec=v${testnet?.specVersion ?? '?'} samples=${gasStats.count} pins=[${pinChanges.join(', ')}] pushed=${pushed}${commitSha ? ` sha=${commitSha}` : ''}`
      )
    );
  }
  return result;
}
