#!/usr/bin/env node
/**
 * flop-kit — Zero-dependency, bilingual (EN/TR) interactive CLI cockpit,
 * live activation watcher, and local Mission Control dashboard for FLOP Network.
 */
import { c, drawBox } from '../src/ansi.js';
import { BRANDING } from '../src/branding.js';
import { detectDefaultLang } from '../src/i18n.js';
import { runAgentHub } from '../src/modules/agent.js';
import { runAutopilot } from '../src/modules/autopilot.js';
import { runCalculator } from '../src/modules/calculator.js';
import { runClaimModule } from '../src/modules/claim.js';
import { runDashboard } from '../src/modules/dashboard.js';
import { runDidModule } from '../src/modules/did.js';
import { runDoctor } from '../src/modules/doctor.js';
import { runMinerModule } from '../src/modules/miner.js';
import { runRefundModule } from '../src/modules/refund.js';
import { runReportModule } from '../src/modules/report.js';
import { runStatus } from '../src/modules/status.js';
import { runTechnoCoreModule } from '../src/modules/technocore.js';
import { runValidatorModule } from '../src/modules/validator.js';
import { runVerifyModule } from '../src/modules/verify.js';
import { runWatch } from '../src/modules/watch.js';
import { runWatcher } from '../src/modules/watcher.js';
import { renderStaticPreview, runInteractiveTui } from '../src/tui.js';

export function parseArgs(argv) {
  const args = argv.slice(2);
  const flags = {
    lang: null,
    json: false,
    help: false,
    version: false,
    once: false,
    check: false,
    newNonce: false,
    create: false,
    force: false,
    autoSpend: false,
    autoUpgradeCli: false,
    autoPullRepo: false,
    write: false,
    gitPush: false,
    fromJournal: false,
    syncPins: false,
    since: null,
    execute: false,
    minNetFlop: 0.01,
    address: null,
    interval: 15,
    port: 4141,
    host: '127.0.0.1',
    authEnv: null,
    role: null,
    amount: null,
    keystore: null,
    passwordEnv: null,
    nonce: null,
    envFile: null,
    repoDir: null,
    spendMaxFlop: 0.01,
    spendIntervalHours: 6,
    minBalanceFlop: 0.25,
    maxFeeFlop: 0.25,
    turns: 1,
    parallel: 1,
    room: null,
    name: null,
    mailbox: null,
    channel: null,
    topic: null,
    note: null,
    limit: null,
  };
  const positional = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--help' || a === '-h') flags.help = true;
    else if (a === '--version' || a === '-v') flags.version = true;
    else if (a === '--json') flags.json = true;
    else if (a === '--once') flags.once = true;
    else if (a === '--check') flags.check = true;
    else if (a === '--new-nonce') flags.newNonce = true;
    else if (a === '--create') flags.create = true;
    else if (a === '--force') flags.force = true;
    else if (a === '--auto-spend') flags.autoSpend = true;
    else if (a === '--auto-upgrade-cli') flags.autoUpgradeCli = true;
    else if (a === '--auto-pull-repo') flags.autoPullRepo = true;
    else if (a === '--write') flags.write = true;
    else if (a === '--git-push') flags.gitPush = true;
    else if (a === '--from-journal') flags.fromJournal = true;
    else if (a === '--sync-pins') flags.syncPins = true;
    else if (a === '--since') flags.since = args[++i];
    else if (a === '--execute') flags.execute = true;
    else if (a === '--address') flags.address = args[++i];
    else if (a === '--min-net-flop') {
      const v = Number(args[++i]);
      if (Number.isFinite(v) && v >= 0) flags.minNetFlop = v;
    }
    else if (a === '--lang' || a === '-l') flags.lang = args[++i];
    else if (a.startsWith('--lang=')) flags.lang = a.split('=')[1];
    else if (a === '--interval') flags.interval = Number(args[++i]) || 15;
    else if (a === '--port') flags.port = Number(args[++i]) || 4141;
    else if (a === '--host') flags.host = args[++i] || '127.0.0.1';
    else if (a === '--auth-env') flags.authEnv = args[++i];
    else if (a === '--role') flags.role = args[++i];
    else if (a === '--amount') flags.amount = Number(args[++i]);
    else if (a === '--keystore') flags.keystore = args[++i];
    else if (a === '--password-env') flags.passwordEnv = args[++i];
    else if (a === '--nonce') flags.nonce = args[++i];
    else if (a === '--env-file') flags.envFile = args[++i];
    else if (a === '--repo-dir') flags.repoDir = args[++i];
    else if (a === '--spend-max-flop') flags.spendMaxFlop = Number(args[++i]) || 0.01;
    else if (a === '--spend-interval-hours') flags.spendIntervalHours = Number(args[++i]) || 6;
    else if (a === '--min-balance-flop') {
      const v = Number(args[++i]);
      if (Number.isFinite(v) && v >= 0) flags.minBalanceFlop = v;
    } else if (a === '--max-fee-flop') {
      const v = Number(args[++i]);
      if (Number.isFinite(v) && v >= 0) flags.maxFeeFlop = v;
    } else if (a === '--turns') {
      const v = Math.floor(Number(args[++i]));
      if (Number.isFinite(v) && v >= 1) flags.turns = Math.min(32, v);
    } else if (a === '--parallel') {
      const v = Math.floor(Number(args[++i]));
      if (Number.isFinite(v) && v >= 1) flags.parallel = Math.min(3, v);
    } else if (a === '--room') flags.room = args[++i];
    else if (a === '--name') flags.name = args[++i];
    else if (a === '--mailbox') flags.mailbox = args[++i];
    else if (a === '--channel') flags.channel = args[++i];
    else if (a === '--topic') flags.topic = args[++i];
    else if (a === '--note') flags.note = args[++i];
    else if (a === '--limit') flags.limit = Number(args[++i]) || 15;
    else positional.push(a);
  }

  return {
    command: (positional[0] || '').toLowerCase(),
    rest: positional.slice(1),
    flags,
  };
}

function printHelp(lang) {
  const isTr = lang === 'tr';
  const lines = [
    `${c.bold(BRANDING.toolName)} v${BRANDING.version} — ${isTr ? BRANDING.taglineTr : BRANDING.taglineEn}`,
    `${c.gray('GitHub:')} ${BRANDING.repoUrl}  |  ${c.gray('X:')} ${BRANDING.xHandle}`,
    '',
    c.bold(isTr ? 'Kullanım:' : 'Usage:'),
    '  node bin/flop-kit.js [command] [options]',
    '',
    c.bold(isTr ? 'Komutlar:' : 'Commands:'),
    `  ${c.cyan('(no args)')}     ${isTr ? 'Etkileşimli Terminal Kokpitini aç (↑/↓ + EN/TR)' : 'Launch Interactive Terminal Cockpit (↑/↓ + EN/TR)'}`,
    `  ${c.cyan('status')}        ${isTr ? 'Canlı Testnet/Devnet blok, genesis ve faucet kontrolü' : 'Live Testnet/Devnet block, genesis, and faucet check'}`,
    `  ${c.cyan('claim')}         ${isTr ? 'İmzalı Testnet 10 $FLOP Agent faucet talebi (--check | --keystore)' : 'Signed Testnet 10 $FLOP Agent faucet claim (--check | --keystore)'}`,
    `  ${c.cyan('did')}           ${isTr ? 'Şifreli Ed25519 did:key kimliği oluştur / incele (--create | --json)' : 'Create / inspect encrypted Ed25519 did:key identity (--create | --json)'}`,
    `  ${c.cyan('technocore')}    ${isTr ? 'TechnoCore Chat imzalı DID istemcisi (status | publish | claim-room | say | read | heartbeat)' : 'TechnoCore Chat signed DID client (status | publish | claim-room | say | read | heartbeat)'}`,
    `  ${c.cyan('report')}        ${isTr ? 'Haftalık herkese açık Testnet telemetri raporu (--write | --from-journal | --sync-pins | --git-push)' : 'Weekly public Testnet telemetry report (--write | --from-journal | --sync-pins | --git-push)'}`,
    `  ${c.cyan('refund')}        ${isTr ? 'Süresi dolmuş compute kanallarından kârlı $FLOP escrow iadesi (--execute | --max-fee-flop)' : 'Scan & profitably refund expired computeChannel escrows (--execute | --max-fee-flop)'}`,
    `  ${c.cyan('watch')}         ${isTr ? 'Aktivasyon takipçisi (runtime yükseltme & faucet alarmı)' : 'Activation sniper (watch runtime upgrade & faucet switch)'}`,
    `  ${c.cyan('autopilot')}     ${isTr ? '7/24 VPS servisi: günlük 10 $FLOP claim + otomatik voucher harcaması' : '24/7 VPS daemon: daily 10 $FLOP claim + continuous voucher auto-spend'}`,
    `  ${c.cyan('watcher')}       ${isTr ? '7/24 VPS bekçisi: yeni CLI/SDK, runtime & bakiye takibi + oto-güncelleme' : '24/7 VPS watcher: npm CLI/SDK, runtime & balance tracker + auto-upgrade'}`,
    `  ${c.cyan('doctor')}        ${isTr ? 'Sistem, Node, Docker, GPU ve rol uygunluk analizi' : 'System, Node, Docker, GPU & role eligibility audit'}`,
    `  ${c.cyan('agent')}         ${isTr ? '$0 Agent merkezi (resmi session run, keystore, Hermes)' : '$0 Agent hub (official session run, keystore, Hermes)'}`,
    `  ${c.cyan('validator')}     ${isTr ? 'Validator hazırlık & GitHub gözlem kanıtı şablonu' : 'Validator prep & GitHub observation receipt generator'}`,
    `  ${c.cyan('miner')}         ${isTr ? 'Miner NVIDIA 16GB+ VRAM & Docker kontrolü' : 'Miner NVIDIA 16GB+ VRAM & Docker readiness check'}`,
    `  ${c.cyan('calc')}          ${isTr ? 'Airdrop & kilit açılım hesaplayıcı (--role agent|miner|validator --amount N)' : 'Airdrop & unlock math simulator (--role agent|miner|validator --amount N)'}`,
    `  ${c.cyan('verify [url]')}  ${isTr ? 'Resmi domain & phishing/sahte kanal doğrulayıcı' : 'Official domain & anti-phishing URL verifier'}`,
    `  ${c.cyan('dashboard')}     ${isTr ? 'Yerel Mission Control Web Panelini başlat (127.0.0.1:4141)' : 'Start Local Mission Control Web Dashboard (127.0.0.1:4141)'}`,
    '',
    c.bold(isTr ? 'Seçenekler:' : 'Options:'),
    '  --lang en|tr              Set display language (English or Turkish)',
    '  --json                    Output machine-readable JSON (status, doctor, miner, calc, verify)',
    '  --interval <sec>          Poll interval for watch/autopilot (default: 15 / 600)',
    '  --auto-spend              Arm bounded Testnet inference auto-spend when public lane opens',
    '  --spend-max-flop <N>      Max $FLOP per autopilot inference tx (default: 0.01)',
    '  --spend-interval-hours <N> Min hours between autopilot spend txs (default: 6)',
    '  --min-balance-flop <N>    Minimum free $FLOP gas reserve kept by autopilot (default: 0.25)',
    '  --max-fee-flop <N>        Skip spend if live Testnet gas fee exceeds N $FLOP (default: 0.25)',
    '  --turns <N>               Turns per bare channel (default: 1; use 12+ for v2 high-G_n multi-turn)',
    '  --parallel <N>            Concurrent multi-turn sessions in one shared process (1..3, default: 1)',
    '  --auto-upgrade-cli        Allow watcher to smoke-test and upgrade @flop-labs/cli pin',
    '  --auto-pull-repo          Allow watcher to fast-forward clean git main and verify tests',
    '  --env-file <path>         EnvironmentFile written by watcher for FLOP_CLI_PACKAGE',
    '  --port <port>             Port for Mission Control dashboard (default: 4141)',
    '  --host <ip>               Bind host for dashboard (default: 127.0.0.1; use 0.0.0.0 on VPS)',
    '  --auth-env <VAR>          Optional env var with user:pass for HTTP Basic Auth on dashboard',
    '  --version, -v             Print version',
    '  --help, -h                Show this help',
  ];
  console.log(drawBox(`${BRANDING.toolName} CLI`, lines, { borderColor: c.cyan }));
}

async function main() {
  const { command, rest, flags } = parseArgs(process.argv);
  const lang = flags.lang === 'tr' || flags.lang === 'en' ? flags.lang : detectDefaultLang();

  if (flags.version) {
    console.log(`${BRANDING.toolName} v${BRANDING.version}`);
    return;
  }

  if (flags.help || command === 'help') {
    printHelp(lang);
    return;
  }

  if (!command) {
    await runInteractiveTui(lang);
    return;
  }

  if (command === 'status') {
    await runStatus(lang, { json: flags.json });
  } else if (command === 'claim') {
    await runClaimModule(lang, {
      keystore: flags.keystore,
      passwordEnv: flags.passwordEnv,
      nonce: flags.nonce,
      newNonce: flags.newNonce,
      check: flags.check,
      json: flags.json,
    });
  } else if (command === 'did') {
    await runDidModule(lang, {
      create: flags.create,
      force: flags.force,
      passwordEnv: flags.passwordEnv,
      json: flags.json,
    });
  } else if (command === 'technocore' || command === 'tc') {
    await runTechnoCoreModule(lang, {
      action: rest[0] || 'status',
      target: rest[1] || null,
      text: rest.slice(2).join(' '),
      room: flags.room,
      name: flags.name,
      mailbox: flags.mailbox,
      channel: flags.channel,
      topic: flags.topic,
      note: flags.note,
      limit: flags.limit,
      passwordEnv: flags.passwordEnv,
      json: flags.json,
    });
  } else if (command === 'refund') {
    await runRefundModule(lang, {
      keystore: flags.keystore,
      passwordEnv: flags.passwordEnv,
      address: flags.address,
      channel: flags.channel || rest[0] || null,
      execute: flags.execute,
      maxFeeFlop: flags.maxFeeFlop === 0.25 ? 0.1 : flags.maxFeeFlop,
      minNetFlop: flags.minNetFlop,
      json: flags.json,
    });
  } else if (command === 'report') {
    await runReportModule(lang, {
      repoDir: flags.repoDir,
      write: flags.write,
      gitPush: flags.gitPush,
      fromJournal: flags.fromJournal,
      syncPins: flags.syncPins,
      since: flags.since,
      json: flags.json,
    });
  } else if (command === 'watch') {
    await runWatch(lang, { interval: flags.interval, once: flags.once });
  } else if (command === 'autopilot') {
    await runAutopilot(lang, {
      interval: flags.interval === 15 ? 600 : flags.interval,
      once: flags.once,
      keystore: flags.keystore,
      passwordEnv: flags.passwordEnv,
      autoSpend: flags.autoSpend,
      spendMaxFlop: flags.spendMaxFlop,
      spendIntervalHours: flags.spendIntervalHours,
      minBalanceFlop: flags.minBalanceFlop,
      maxFeeFlop: flags.maxFeeFlop,
      turns: flags.turns,
      parallel: flags.parallel,
    });
  } else if (command === 'watcher') {
    await runWatcher(lang, {
      interval: flags.interval === 15 ? 900 : flags.interval,
      once: flags.once,
      keystore: flags.keystore,
      envFile: flags.envFile,
      autoUpgradeCli: flags.autoUpgradeCli,
      autoPullRepo: flags.autoPullRepo,
      repoDir: flags.repoDir,
    });
  } else if (command === 'doctor') {
    runDoctor(lang, { json: flags.json });
  } else if (command === 'agent') {
    await runAgentHub(lang, { nonInteractive: !process.stdin.isTTY });
  } else if (command === 'validator') {
    await runValidatorModule(lang, { nonInteractive: !process.stdin.isTTY });
  } else if (command === 'miner') {
    runMinerModule(lang, { json: flags.json });
  } else if (command === 'calc') {
    await runCalculator(lang, {
      role: flags.role || rest[0],
      amount: flags.amount ?? (rest[1] ? Number(rest[1]) : undefined),
      json: flags.json,
    });
  } else if (command === 'verify') {
    await runVerifyModule(lang, { url: rest[0] || '', json: flags.json });
  } else if (command === 'dashboard' || command === 'ui') {
    await runDashboard(lang, {
      port: flags.port,
      host: flags.host,
      authEnv: flags.authEnv,
    });
  } else if (command === 'preview') {
    await renderStaticPreview(lang);
  } else {
    console.error(c.red(`Unknown command: ${command}\n`));
    printHelp(lang);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(c.red(`Fatal error: ${err?.message || err}`));
  process.exitCode = 1;
});
