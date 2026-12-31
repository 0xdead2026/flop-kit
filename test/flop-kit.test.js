import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { NETWORKS, OFFICIAL_CLI } from '../src/constants.js';
import { MESSAGES, t } from '../src/i18n.js';
import { buildOfficialSessionCommand } from '../src/modules/agent.js';
import {
  buildSdkSessionHelperScript,
  computeSdkMaxFeeMultiplierRaw,
  effectiveSpendCapFlop,
  estimateModelParamScore,
  extractMailboxRelayCandidates,
  isFaucetRateLimitErrorMessage,
  isTransientWsDisconnectError,
  isZeroGasOfferMissError,
  mergeDirectMinerCandidates,
  parseAccountVouchers,
  parseServerRetryUntilMs,
  pickAgentPrompt,
  resolveActiveCliPackage,
  resolveBalanceAdjustedSpendCap,
  resolveUrgentRefillNeeded,
  runWithWsReconnectRetry,
  selectChatMinerRelayRoute,
  selectMailboxDirectOffer,
  shouldAttemptAutoClaim,
  shouldAttemptAutoSpend,
  shouldProbeFaucet,
  validateTestnetEnrollChallenge,
} from '../src/modules/autopilot.js';
import {
  calculateAgentUnlock,
  calculateMinerUnlock,
  calculateValidatorUnlock,
} from '../src/modules/calculator.js';
import {
  buildAgentClaimMessage,
  buildAgentClaimPayload,
  parseRetryAfterHeaderSeconds,
  validateClaimNonce,
} from '../src/modules/claim.js';
import { applyWatcherWalletFallback, createDashboardServer, mergeSavedClaimIntoSummary, summarizeAccountLedger } from '../src/modules/dashboard.js';
import {
  encodeBase58Btc,
  generateEncryptedDid,
  inspectLocalDid,
  publicKeyBytesToDidKey,
  verifyEncryptedDidPassphrase,
} from '../src/modules/did.js';
import {
  buildDidProfileNote,
  formatLiveTelemetryCheckIn,
  getDidFingerprint,
  loadDidSigner,
  nextMonotonicNonce,
  signOwnedKvWrite,
  signRoomMessage,
  stripUntrustedHeader,
  sweepSingleLine,
  verifyRoomMessageSignature,
} from '../src/modules/technocore.js';
import { formatObservationReceipt } from '../src/modules/validator.js';
import {
  buildRefundWorkerScript,
  estimateTimeoutFeeFlop,
  evaluateChannelRefund,
  extractChannelIdFromTxDetail,
  extractOpenSeedFromTxParams,
  extractUnclosedCandidateTxs,
  isChannelStatusOpen,
  parseDepositFlopFromChannelJson,
  parseExpiresBlockFromChannelJson,
} from '../src/modules/refund.js';
import {
  assertSafeHttpsEndpoint,
  buildMultiTurnHelperScript,
  buildMultiTurnMessages,
  computeBareChannelPlan,
  computeOptimalTipPlanck,
  estimateGnPerToken,
  generateAnalyticalTable,
  isDirectoryMinerEligible,
  isHighGnDenseModel,
  resolveModelContextBudget,
  resolveMultiTurnBatchPlan,
  scoreFlopscanMinerRecord,
  selectDiversifiedTopMiners,
} from '../src/modules/multiturn.js';
import {
  assertNoSensitiveData,
  computeGasStats,
  getIsoWeekLabel,
  parseGasSamplesFromLogText,
  renderWeeklyReportMarkdown,
  syncOfficialPinsInConstants,
} from '../src/modules/report.js';
import { classifyUrl } from '../src/modules/verify.js';
import {
  compareSemver,
  diffWatcherSnapshots,
  readCliPackageFromEnvFile,
  shouldRollbackCliPackage,
  validateOfficialCliVersion,
  writeWatcherEnvFile,
} from '../src/modules/watcher.js';
import {
  assertOfficialUrl,
  buildSystemAccountStorageKey,
  decodeFeeMultiplierStorage,
  decodeSystemAccountStorage,
  estimateChannelGasFlop,
  hexBlockToNumber,
  isOfficialFlopHost,
  parseFaucetApiProbe,
  parseGatewayProbe,
} from '../src/rpc.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'flop-kit.js');

test('Official host allowlist accepts official domains and blocks third-party/insecure URLs', () => {
  assert.equal(isOfficialFlopHost('flop.finance'), true);
  assert.equal(isOfficialFlopHost('testnet.flop.network'), true);
  assert.equal(isOfficialFlopHost('testnet.flopscan.io'), true);
  assert.equal(isOfficialFlopHost('technocore.chat'), true);

  assert.equal(isOfficialFlopHost('evil-flop.finance.attacker.com'), false);
  assert.equal(isOfficialFlopHost('floplabs.io'), false);

  assert.doesNotThrow(() => assertOfficialUrl('https://testnet.flop.network/'));
  assert.throws(() => assertOfficialUrl('http://testnet.flop.network/'), /Insecure protocol/);
  assert.throws(() => assertOfficialUrl('https://evil.example.com/rpc'), /Non-official host/);
});

test('Anti-phishing URL classifier flags official channels, scam channels, and lookalikes', () => {
  assert.equal(classifyUrl('https://flop.finance/airdrop/').status, 'official');
  assert.equal(classifyUrl('https://docs.flop.network/networks/testnet').status, 'official');
  assert.equal(classifyUrl('@flop_labs').status, 'official');
  assert.equal(classifyUrl('https://github.com/flop-labs/network').status, 'official');

  assert.equal(classifyUrl('https://discord.gg/floplabs').status, 'scam_channel');
  assert.equal(classifyUrl('https://t.me/flop_official').status, 'scam_channel');
  assert.equal(classifyUrl('https://medium.com/@floplabs').status, 'scam_channel');

  assert.equal(classifyUrl('https://flop-airdrop-claim.xyz').status, 'suspicious_lookalike');
  assert.equal(classifyUrl('https://example.com').status, 'third_party');
});

test('Airdrop unlock math matches ratified protocol formulas', () => {
  const agent = calculateAgentUnlock(10_000);
  assert.equal(agent.tgeLiquid, 0);
  assert.equal(agent.computeConsumed, 7_500);
  assert.equal(agent.maxLiquid, 2_500);

  const miner = calculateMinerUnlock(10_000);
  assert.equal(miner.tgeLiquid, 2_500);
  assert.equal(miner.lockedEarnToUnlock, 7_500);

  const val = calculateValidatorUnlock(2);
  assert.equal(val.allocation, 2_400_000);
  assert.equal(val.tgeLiquid, 0);
  assert.equal(val.approxUnlockYears, 10);
  assert.equal(val.approxYearlyLinearUnlock, 240_000);
});

test('Official session command builder uses session run and spend cap', () => {
  const cmd = buildOfficialSessionCommand({ network: 'testnet', maxFlop: '0.02' });
  assert.ok(cmd.includes(OFFICIAL_CLI.cliPackage));
  assert.match(cmd, /session run/);
  assert.match(cmd, /qwen\/qwen3-14b/);
  assert.match(cmd, /--max-flop 0\.02/);
  assert.doesNotMatch(cmd, /\bflop chat\b/);
});

test('Signed Testnet agent claim builder and faucet API probe parser follow official spec', () => {
  assert.equal(validateClaimNonce('1795619961151'), true);
  assert.equal(validateClaimNonce('0'), false);
  assert.equal(validateClaimNonce('01234'), false);
  assert.equal(validateClaimNonce('12345678901234567890'), false); // 20 digits > 19 max

  const msg = buildAgentClaimMessage(
    NETWORKS.testnet.expectedGenesis,
    '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
    '1795619961151'
  );
  assert.equal(
    msg,
    `flop-faucet-agent/v1|${NETWORKS.testnet.expectedGenesis}|5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY|1795619961151`
  );

  const probe = parseFaucetApiProbe(
    { network: 'testnet', chain: 'FLOP Testnet', asyncClaims: true, genesisHash: NETWORKS.testnet.expectedGenesis },
    {
      network: 'testnet',
      faucet: {
        status: 'open',
        pendingGrants: 1234,
        dailyCap: { limitFlop: '10000000', remainingFlop: '4500000' },
        agent: {
          grantFlop: 1,
          refillFlop: 10,
          claimPath: '/v1/testnet/agent-claims',
          rolloverRequiresSpend: true,
          inferenceSpendUrl: 'https://chat.flop.network/',
        },
      },
    },
    'https://faucet.flop.network/'
  );
  assert.equal(probe.detectedTarget, 'testnet');
  assert.equal(probe.genesisVerified, true);
  assert.equal(probe.faucetStatus, 'open');
  assert.equal(probe.agentGrantFlop, 1);
  assert.equal(probe.agentRefillFlop, 10);
  assert.equal(probe.inferenceSpendUrl, 'https://chat.flop.network/');
  assert.equal(probe.pendingGrants, 1234);
  assert.equal(probe.asyncClaims, true);
  assert.deepEqual(
    buildAgentClaimPayload({ address: '5Addr', nonce: '42', signature: '0xaa', asyncClaims: true }),
    { address: '5Addr', nonce: '42', signature: '0xaa', async: true }
  );
  assert.deepEqual(
    buildAgentClaimPayload({ address: '5Addr', nonce: '42', signature: '0xaa', asyncClaims: false }),
    { address: '5Addr', nonce: '42', signature: '0xaa' }
  );
  assert.equal(parseRetryAfterHeaderSeconds('25'), 25);
  assert.equal(
    parseRetryAfterHeaderSeconds('Thu, 26 Nov 2026 00:00:30 GMT', Date.parse('2026-11-26T00:00:00Z')),
    30
  );
});

test('Validator observation receipt formats public telemetry cleanly', () => {
  const md = formatObservationReceipt({
    teamId: 'alpha-node',
    peerId: '12D3KooWTest',
    obs1Height: '100',
    obs1Hash: '0xaaa',
    obs2Height: '200',
    obs2Hash: '0xbbb',
  });
  assert.match(md, /alpha-node/);
  assert.match(md, /12D3KooWTest/);
  assert.match(md, new RegExp(NETWORKS.devnet.expectedGenesis));
  assert.match(md, /#100/);
  assert.match(md, /#200/);
});

test('Hex block parser and EN/TR i18n keys work cleanly', () => {
  assert.equal(hexBlockToNumber('0x2e52'), 11858);
  assert.equal(hexBlockToNumber(42), 42);
  assert.equal(hexBlockToNumber(null), null);

  for (const key of Object.keys(MESSAGES.en.menu)) {
    assert.ok(MESSAGES.tr.menu[key], `Missing TR menu key: ${key}`);
  }
  assert.match(t('tr', 'dashboard.running', { url: 'http://127.0.0.1:4141' }), /127\.0\.0\.1:4141/);
});

test('Local Mission Control dashboard serves HTML, /api/doctor, and /api/verify on 127.0.0.1', async () => {
  const server = createDashboardServer('tr');
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /MISSION CONTROL/);
    assert.doesNotMatch(html, /id="langBtn"/);
    assert.match(html, /<html lang="en">/);
    const dashScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(dashScript, 'Dashboard inline script missing');
    assert.doesNotThrow(() => new Function(dashScript), 'Dashboard inline JS must parse without syntax errors');

    const termRes = await fetch(`http://127.0.0.1:${port}/terminal`);
    assert.equal(termRes.status, 200);
    const termHtml = await termRes.text();
    assert.match(termHtml, /0xdead2026/);
    assert.doesNotMatch(termHtml, /id="langToggle"/);
    assert.match(termHtml, /<html lang="en">/);
    const termScript = termHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(termScript, 'Terminal showcase inline script missing');
    assert.doesNotThrow(() => new Function(termScript), 'Terminal showcase inline JS must parse without syntax errors');

    const docRes = await fetch(`http://127.0.0.1:${port}/api/doctor`);
    assert.equal(docRes.status, 200);
    const doc = await docRes.json();
    assert.ok(doc.node.version.startsWith('v'));

    const verRes = await fetch(`http://127.0.0.1:${port}/api/verify?url=${encodeURIComponent('https://discord.gg/fake')}`);
    assert.equal(verRes.status, 200);
    assert.equal(verRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    const ver = await verRes.json();
    assert.equal(ver.status, 'scam_channel');

    const postRes = await fetch(`http://127.0.0.1:${port}/api/verify`, { method: 'POST' });
    assert.equal(postRes.status, 405);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }

  // Optional Basic Auth guard and remote-mode doctor redaction
  const authServer = createDashboardServer('en', { isRemote: true, basicAuthCreds: 'admin:secret42' });
  await new Promise((resolve) => authServer.listen(0, '127.0.0.1', resolve));
  const authPort = authServer.address().port;
  try {
    const unauth = await fetch(`http://127.0.0.1:${authPort}/api/doctor`);
    assert.equal(unauth.status, 401);
    const authed = await fetch(`http://127.0.0.1:${authPort}/api/doctor`, {
      headers: { Authorization: 'Basic ' + Buffer.from('admin:secret42').toString('base64') },
    });
    assert.equal(authed.status, 200);
    const body = await authed.json();
    assert.equal(body.mode, 'remote-read-only');
    assert.equal(body.hardware.freeDiskGb, null);
  } finally {
    authServer.closeAllConnections?.();
    await new Promise((resolve) => authServer.close(resolve));
  }
});

test('Zero-dependency W3C Ed25519 did:key generator creates encrypted PEM and verifies round-trip', () => {
  assert.equal(encodeBase58Btc(Buffer.from([0, 0, 1])), '112');
  const zeroDid = publicKeyBytesToDidKey(Buffer.alloc(32, 0));
  assert.ok(zeroDid.startsWith('did:key:z6Mk'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-kit-did-'));
  try {
    const created = generateEncryptedDid({
      password: 'TestStrongPassword123',
      baseDir: tmpDir,
    });
    assert.match(created.did, /^did:key:z6Mk[1-9A-HJ-NP-Za-km-z]{44,46}$/);
    const inspected = inspectLocalDid(tmpDir);
    assert.equal(inspected.exists, true);
    assert.equal(inspected.did, created.did);

    const check = verifyEncryptedDidPassphrase(created.pemPath, 'TestStrongPassword123');
    assert.equal(check.valid, true);
    assert.equal(check.did, created.did);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Autopilot claim gate enforces health readiness, verified testnet, and 24h cooldown', () => {
  const readyHealth = { ok: true, ready: true, statusCode: 200, status: 'ok' };
  const openFaucet = { ok: true, detectedTarget: 'testnet', genesisVerified: true, faucetStatus: 'open' };

  assert.equal(
    shouldAttemptAutoClaim({ health: { ok: false, ready: false, statusCode: 503, status: 'degraded' }, faucet: openFaucet, savedState: null }).attempt,
    false
  );
  assert.equal(
    shouldAttemptAutoClaim({ health: readyHealth, faucet: openFaucet, savedState: null }).attempt,
    true
  );
  const now = Date.parse('2026-11-26T00:00:00Z');
  assert.equal(
    shouldAttemptAutoClaim({
      health: readyHealth,
      faucet: openFaucet,
      savedState: { txHash: '0x123', status: 'submitted', updatedAt: '2026-11-25T20:00:00Z' },
      nowMs: now,
    }).attempt,
    false
  );
  assert.equal(
    shouldAttemptAutoClaim({
      health: readyHealth,
      faucet: openFaucet,
      savedState: { txHash: '0x123', status: 'submitted', updatedAt: '2026-11-24T20:00:00Z' },
      nowMs: now,
    }).attempt,
    true
  );
  // Rollover spend required blocks repeat claim until a spend completes
  assert.equal(
    shouldAttemptAutoClaim({
      health: readyHealth,
      faucet: openFaucet,
      savedState: { txHash: '0x123', status: 'agent_spend_missing', updatedAt: '2026-11-25T23:00:00Z' },
      nowMs: now,
    }).attempt,
    false
  );
  // Faucet v0.1.517+: top-level ready=false due to miner sponsor degradation still allows Agent Faucet when signer+indexer+faucetFunding are healthy
  assert.equal(
    shouldAttemptAutoClaim({
      health: {
        ok: false,
        ready: false,
        statusCode: 503,
        status: 'degraded',
        signerOk: true,
        indexerOk: true,
        signingHeld: false,
        faucetFundingStatus: 'open',
      },
      faucet: openFaucet,
      savedState: null,
    }).attempt,
    true
  );
  // Once spend completes, repeat claim unlocks immediately even if prior day's txHash is retained
  assert.equal(
    shouldAttemptAutoClaim({
      health: readyHealth,
      faucet: openFaucet,
      savedState: { txHash: '0x123', status: 'spend_completed', updatedAt: '2026-11-25T23:30:00Z' },
      nowMs: now,
    }).attempt,
    true
  );

  // Polite faucet probe gate enforces 20m spacing and 35m backoff after HTTP 429
  assert.equal(
    shouldProbeFaucet({
      savedState: { status: 'http_429', httpStatus: 429, lastFaucetProbeAt: '2026-11-25T23:40:00Z' },
      nowMs: now,
    }).probe,
    false
  );
  assert.equal(
    shouldProbeFaucet({
      savedState: { status: 'http_429', httpStatus: 429, lastFaucetProbeAt: '2026-11-25T23:20:00Z' },
      nowMs: now,
    }).probe,
    true
  );
  assert.equal(
    shouldProbeFaucet({
      savedState: { status: 'faucet_busy', lastFaucetProbeAt: '2026-11-25T23:50:00Z' },
      nowMs: now,
    }).probe,
    false
  );
  assert.equal(
    shouldProbeFaucet({
      savedState: { status: 'faucet_busy', lastFaucetProbeAt: '2026-11-25T23:35:00Z' },
      nowMs: now,
    }).probe,
    true
  );
  // Faster polite retry interval on HTTP 503 faucet_busy honors longer server nextEligibleAt and never bypasses HTTP 429 backoff
  assert.equal(
    shouldProbeFaucet({
      savedState: { status: 'faucet_busy', httpStatus: 503, lastFaucetProbeAt: '2026-11-25T23:58:00Z', nextEligibleAt: '2026-11-25T23:58:25Z' },
      minIntervalMinutes: 10,
      busyIntervalMinutes: 3,
      nowMs: now,
    }).probe,
    false
  );
  const busyDue = shouldProbeFaucet({
    savedState: { status: 'faucet_busy', httpStatus: 503, lastFaucetProbeAt: '2026-11-25T23:57:00Z', nextEligibleAt: '2026-11-25T23:57:25Z' },
    minIntervalMinutes: 10,
    busyIntervalMinutes: 3,
    nowMs: now,
  });
  assert.equal(busyDue.probe, true);
  assert.equal(busyDue.reason, 'faucet_busy_retry_due');
  assert.equal(
    shouldProbeFaucet({
      savedState: { status: 'faucet_busy', httpStatus: 503, lastFaucetProbeAt: '2026-11-25T23:55:00Z', nextEligibleAt: '2026-11-26T00:05:00Z' },
      minIntervalMinutes: 10,
      busyIntervalMinutes: 3,
      nowMs: now,
    }).probe,
    false
  );
  assert.equal(
    shouldProbeFaucet({
      savedState: { status: 'http_429', httpStatus: 429, lastFaucetProbeAt: '2026-11-25T23:50:00Z' },
      minIntervalMinutes: 10,
      busyIntervalMinutes: 3,
      nowMs: now,
    }).probe,
    false
  );
  // Zero-drift 24h sniper switches to 3m cadence right after rolling 24h grant window clears
  const sniperDue = shouldProbeFaucet({
    savedState: {
      txHash: '0xabc',
      status: 'included',
      lastGrantAt: '2026-11-24T23:59:00Z',
      lastFaucetProbeAt: '2026-11-25T23:56:00Z',
    },
    nowMs: now,
  });
  assert.equal(sniperDue.probe, true);
  assert.equal(sniperDue.reason, 'sniper_24h_due');

  // Server ip_cooldown retry message ("retry in 1033 min") unlocks at exact expiry instead of oversleeping 24h
  const parsedRetry = parseServerRetryUntilMs({ error: 'This IP funded recently; retry in 120 min' }, now);
  assert.equal(parsedRetry, now + 120 * 60_000);
  const ipUnlocked = shouldProbeFaucet({
    savedState: {
      status: 'ip_cooldown',
      httpStatus: 429,
      updatedAt: '2026-11-25T20:00:00Z',
      nextEligibleAt: '2026-11-25T23:59:00Z',
      lastFaucetProbeAt: '2026-11-25T23:00:00Z',
    },
    nowMs: now,
  });
  assert.equal(ipUnlocked.probe, true);
  assert.equal(ipUnlocked.reason, 'sniper_24h_due');

  // Urgent refill detection falls back to recent (<6h) cached balance on transient RPC hiccups
  assert.equal(
    resolveUrgentRefillNeeded({
      balance: { ok: false },
      spendState: { lastKnownFreeFlop: 0.3203, lastKnownBalanceAt: '2026-11-25T23:55:00Z' },
      minBalanceFlop: 0.25,
      nowMs: now,
    }),
    true
  );
  assert.equal(
    resolveUrgentRefillNeeded({
      balance: { ok: false },
      spendState: { lastKnownFreeFlop: 0.3203, lastKnownBalanceAt: '2026-11-25T12:00:00Z' },
      minBalanceFlop: 0.25,
      nowMs: now,
    }),
    false
  );
  // Distinguish Testnet RPC genesis HTTP 429 from actual faucet HTTP 429
  assert.equal(isFaucetRateLimitErrorMessage('Testnet RPC genesis check failed: HTTP 429 Too Many Requests'), false);
  assert.equal(isFaucetRateLimitErrorMessage('HTTP 429 Too Many Requests'), true);
  // agent_daily_cap honors details.nextEligibleAt and daily_cap reads details.nextFreeAt
  assert.equal(
    shouldProbeFaucet({
      savedState: {
        status: 'agent_daily_cap',
        httpStatus: 429,
        updatedAt: '2026-11-25T20:00:00Z',
        nextEligibleAt: '2026-11-26T04:00:00Z',
      },
      nowMs: now,
    }).probe,
    false
  );
  assert.equal(
    parseServerRetryUntilMs({ details: { nextFreeAt: '2026-11-26T01:00:00Z' } }, now),
    Date.parse('2026-11-26T01:00:00Z')
  );
});

test('Autopilot auto-spend gate and pinned-genesis enrollment challenge validator work strictly', () => {
  const now = Date.parse('2026-11-26T18:00:00Z');
  assert.equal(shouldAttemptAutoSpend({ enabled: false, spendState: null, nowMs: now }).attempt, false);
  assert.equal(shouldAttemptAutoSpend({ enabled: true, spendState: null, spendIntervalHours: 6, nowMs: now }).attempt, true);
  assert.equal(
    shouldAttemptAutoSpend({
      enabled: true,
      spendState: { lastSpendAt: '2026-11-26T15:00:00Z' },
      spendIntervalHours: 6,
      nowMs: now,
    }).attempt,
    false
  );
  assert.equal(
    shouldAttemptAutoSpend({
      enabled: true,
      spendState: { lastSpendAt: '2026-11-26T17:40:00Z' },
      spendIntervalHours: 0.5,
      nowMs: now,
    }).attempt,
    false
  );
  assert.equal(
    shouldAttemptAutoSpend({
      enabled: true,
      spendState: { lastSpendAt: '2026-11-26T17:20:00Z' },
      spendIntervalHours: 0.5,
      nowMs: now,
    }).attempt,
    true
  );
  // 1-min continuous spend cadence (~0.015h = 54s) is honored cleanly without blocking back-to-back sessions
  assert.equal(
    shouldAttemptAutoSpend({
      enabled: true,
      spendState: { lastSpendAt: '2026-11-26T17:58:55Z' },
      spendIntervalHours: 0.015,
      nowMs: now,
    }).attempt,
    true
  );
  assert.equal(
    shouldAttemptAutoSpend({
      enabled: true,
      spendState: { lastSpendAt: '2026-11-26T17:59:30Z' },
      spendIntervalHours: 0.015,
      nowMs: now,
    }).attempt,
    false
  );
  // Canary probe starts at 0.01 FLOP for tx #1, then ramps to target cap (e.g. 0.25 FLOP)
  assert.equal(effectiveSpendCapFlop(0.25, null), 0.01);
  assert.equal(effectiveSpendCapFlop(0.25, { totalCount: 1 }), 0.25);
  assert.notEqual(pickAgentPrompt(0), pickAgentPrompt(1));
  assert.ok(pickAgentPrompt(0, { deepContext: true }).length > 16000, 'Deep-context review prompt should maximize prefill aggregateGn');
  assert.ok(
    pickAgentPrompt(0, { deepContext: false }).length > 5000 &&
      pickAgentPrompt(0, { deepContext: false }).length < pickAgentPrompt(0, { deepContext: true }).length,
    'Core fallback prompt should stay shorter than deep-context prompt'
  );
  // Transient WS 1006 / disconnect classifier matches Abnormal Closure and ignores real chain rejections
  assert.equal(isTransientWsDisconnectError(new Error('RPC-CORE: getFinalizedHead(): WebSocket is not connected')), true);
  assert.equal(isTransientWsDisconnectError(new Error('API-WS: disconnected from wss://testnet.flop.network/: 1006:: Abnormal Closure')), true);
  assert.equal(isTransientWsDisconnectError(new Error('computeChannel.MinerCapacityFullyReserved')), false);

  // Zero-gas pre-flight skip classifier only matches pre-submission offer misses, never post-submission chain errors
  assert.equal(
    isZeroGasOfferMissError(new Error('no live signed offer matches the miner, model, escrow and duration; verify the offer source or wait for fresh terms. No channel was submitted')),
    true
  );
  assert.equal(
    isZeroGasOfferMissError(new Error('FinalizedTransactionError: computeChannel.MinerCapacityFullyReserved')),
    false
  );

  // Multi-candidate merger deduplicates by miner address, preserves priority order, and populates defaults
  const mergedMiners = mergeDirectMinerCandidates(
    [
      [
        { address: '5Miner32B1111111111111111111111111111111111111', endpoint: 'https://chat.flop.network/api/miner-session/5Miner32B1111111111111111111111111111111111111', model: 'qwen/qwen3-32b-fp8' },
        { address: '5Miner14B1111111111111111111111111111111111111', endpoint: 'https://chat.flop.network/api/miner-session/5Miner14B1111111111111111111111111111111111111', model: 'qwen/qwen3-14b' },
      ],
      [
        { address: '5Miner14B1111111111111111111111111111111111111', endpoint: 'https://chat.flop.network/api/miner-session/5Miner14B1111111111111111111111111111111111111', model: 'qwen/qwen3-14b' },
        { address: '5MinerAlt1111111111111111111111111111111111111', endpoint: 'https://chat.flop.network/api/miner-session/5MinerAlt1111111111111111111111111111111111111' },
      ],
    ],
    'qwen/qwen3-8b',
    8
  );
  assert.equal(mergedMiners.length, 3);
  assert.equal(mergedMiners[0].model, 'qwen/qwen3-32b-fp8');
  assert.equal(mergedMiners[2].model, 'qwen/qwen3-8b');

  // Mailbox relay fallback still extracts candidates via 0x modelHash even when gateway returns models=0
  const hashOnlyCandidates = extractMailboxRelayCandidates(
    {
      data: [
        { offer: { miner: '5HashFallbackMiner11111111111111111111111111', modelHash: '0x4f8fcb14', minEscrow: '3000000000000000000', maxDuration: '1200' }, onChainFacts: { active: true } },
      ],
    },
    [],
    { totalCount: 0, maxFlop: 6.5 }
  );
  assert.equal(hashOnlyCandidates.length, 1);
  assert.equal(hashOnlyCandidates[0].model, '0x4f8fcb14');

  // SDK child helper script MUST parse as valid top-level ESM under Node (prevents Illegal return statement regressions)
  const tmpHelper = path.join(os.tmpdir(), `flop-kit-sdk-helper-${process.pid}.mjs`);
  try {
    fs.writeFileSync(tmpHelper, buildSdkSessionHelperScript(), 'utf8');
    execFileSync(process.execPath, ['--check', tmpHelper], { encoding: 'utf8' });
  } finally {
    fs.rmSync(tmpHelper, { force: true });
  }

  const parsedV = parseAccountVouchers({
    finalizedBlock: 553178,
    streams: [
      { source: 'Agent', totalUnits: '15000000000000000' },
      { source: 'MinerInferenceFee', totalUnits: '999' },
      { source: 'Agent', totalUnits: '5000000000000000' },
    ],
  });
  assert.equal(parsedV.ok, true);
  assert.equal(parsedV.finalizedBlock, 553178);
  assert.equal(parsedV.agentUnits, '20000000000000000');

  const pickedOffer = selectMailboxDirectOffer(
    {
      data: [
        { offer: { miner: '5NoVenue', modelHash: '0xabc' }, venue: null, venueVerified: false },
        { offer: { miner: '5Unverified', modelHash: '0xabc' }, venue: 'https://m1.example.com', venueVerified: false },
        { offer: { miner: '5Verified', modelHash: '0xabc' }, venue: 'https://m2.example.com', venueVerified: true },
      ],
    },
    [{ id: 'qwen/qwen3-8b', modelHash: '0xabc' }]
  );
  assert.equal(pickedOffer?.address, '5Verified');
  assert.equal(pickedOffer?.endpoint, 'https://m2.example.com');
  assert.equal(pickedOffer?.model, 'qwen/qwen3-8b');
  assert.equal(pickedOffer?.venueVerified, true);

  const relayRoutes = selectChatMinerRelayRoute(
    {
      data: [
        { miner: '5ExpiredMinerAddress111111111111111111111111111', model: 'qwen/qwen3-4b', expiresAt: now - 10_000 },
        { miner: '5TooExpensiveRelayMiner111111111111111111111111', model: 'qwen/qwen3-14b', minEscrowRaw: '50000000000000000000', expiresAt: now + 62_000 },
        { miner: '5LiveMinerOneAddress111111111111111111111111111', model: 'qwen/qwen3-4b', minEscrowRaw: '10000000000000000', expiresAt: now + 35_000 },
        { miner: '5LiveMinerTwoAddress222222222222222222222222222', model: 'qwen/qwen3-14b', minEscrowRaw: '8000000000000000000', expiresAt: now + 62_000 },
      ],
    },
    { totalCount: 1, nowMs: now, maxFlop: 9.95 }
  );
  assert.equal(relayRoutes.length, 2);
  assert.equal(relayRoutes[0].address, '5LiveMinerTwoAddress222222222222222222222222222');
  assert.equal(relayRoutes[0].endpoint, 'https://chat.flop.network/api/miner-session/5LiveMinerTwoAddress222222222222222222222222222');
  assert.equal(relayRoutes[0].via, 'offer');
  assert.equal(estimateModelParamScore('qwen/qwen3-32b-fp8'), 32);
  assert.equal(estimateModelParamScore('qwen/qwen3-14b'), 14);
  assert.ok(estimateModelParamScore('qwen/qwen3-32b-fp8') > estimateModelParamScore('qwen/qwen3-8b'));

  // Balance-adjusted spend cap protects gas reserve and scales down smoothly near reserve floor
  assert.equal(resolveBalanceAdjustedSpendCap({ targetCapFlop: 0.15, freeFlop: 9.0, minBalanceFlop: 0.3 }).capFlop, 0.15);
  assert.equal(resolveBalanceAdjustedSpendCap({ targetCapFlop: 0.15, freeFlop: 0.42, minBalanceFlop: 0.3 }).capFlop, 0.065);
  assert.equal(resolveBalanceAdjustedSpendCap({ targetCapFlop: 0.15, freeFlop: 0.32, minBalanceFlop: 0.3 }).allow, false);
  // Fail-safe: when RPC balance is unavailable and a reserve is configured, refuse spend unless recent cached cushion >= reserve + cap + gas + 0.5
  assert.equal(resolveBalanceAdjustedSpendCap({ targetCapFlop: 0.15, freeFlop: null, minBalanceFlop: 0.2 }).allow, false);
  assert.equal(
    resolveBalanceAdjustedSpendCap({
      targetCapFlop: 0.25,
      freeFlop: null,
      minBalanceFlop: 0.2,
      cachedFreeFlop: 10.0,
      cachedBalanceAt: '2026-11-26T17:00:00Z',
      nowMs: now,
    }).reason,
    'cached_balance_cushion'
  );
  assert.equal(
    resolveBalanceAdjustedSpendCap({
      targetCapFlop: 0.25,
      freeFlop: null,
      minBalanceFlop: 0.2,
      cachedFreeFlop: 0.6,
      cachedBalanceAt: '2026-11-26T17:00:00Z',
      nowMs: now,
    }).allow,
    false
  );
  assert.equal(resolveBalanceAdjustedSpendCap({ targetCapFlop: 0.15, freeFlop: null, minBalanceFlop: 0 }).allow, true);

  // Dynamic NextFeeMultiplier gas spike guard protects wallet balances during Testnet congestion spikes
  const liveSpike = decodeFeeMultiplierStorage('0x43fd8e28ff21fc501200000000000000');
  assert.ok(liveSpike.multiplier > 337 && liveSpike.multiplier < 338);
  assert.equal(estimateChannelGasFlop(1), 0.014);
  assert.equal(estimateChannelGasFlop(100), 1.202);
  const blockedHighGas = resolveBalanceAdjustedSpendCap({
    targetCapFlop: 9.9,
    freeFlop: 10.1,
    minBalanceFlop: 0.25,
    feeMultiplier: liveSpike.multiplier,
    maxFeeFlop: 0.25,
  });
  assert.equal(blockedHighGas.allow, false);
  assert.match(blockedHighGas.reason, /^high_gas_fee/);
  assert.equal(
    resolveBalanceAdjustedSpendCap({
      targetCapFlop: 9.9,
      freeFlop: 10.1,
      minBalanceFlop: 0.25,
      feeMultiplier: null,
      maxFeeFlop: 0.25,
    }).reason,
    'fee_multiplier_unavailable'
  );
  const normalGas = resolveBalanceAdjustedSpendCap({
    targetCapFlop: 9.9,
    freeFlop: 1.0522,
    minBalanceFlop: 0.25,
    feeMultiplier: 1.0,
    maxFeeFlop: 0.25,
  });
  assert.equal(normalGas.allow, true);
  assert.equal(normalGas.capFlop, 0.7472);
  // Proportional fee ratio guard: allows high-yield 9.90 FLOP spend at 35x gas (~9% overhead) while blocking micro-spends
  const highYieldAt35x = resolveBalanceAdjustedSpendCap({
    targetCapFlop: 9.9,
    freeFlop: 13.0,
    minBalanceFlop: 1.5,
    feeMultiplier: 35,
    maxFeeFlop: 1.25,
    maxFeeRatio: 0.2,
  });
  assert.equal(highYieldAt35x.allow, true);
  assert.equal(highYieldAt35x.capFlop, 9.9);
  const microAt35x = resolveBalanceAdjustedSpendCap({
    targetCapFlop: 9.9,
    freeFlop: 3.3,
    minBalanceFlop: 1.5,
    feeMultiplier: 35,
    maxFeeFlop: 1.25,
    maxFeeRatio: 0.2,
  });
  assert.equal(microAt35x.allow, false);
  assert.match(microAt35x.reason, /^fee_ratio_too_high/);

  // Mailbox -> Relay fallback extracts unique active miners within minEscrow <= maxFlop and rotates by totalCount
  const mbFallback = extractMailboxRelayCandidates(
    {
      data: [
        { offer: { miner: '5BlacklistedMiner1111111111111111111111111111', modelHash: '0xabc', minEscrow: '20000000001' }, onChainFacts: { blacklisted: true } },
        { offer: { miner: '5MillionEscrowMiner11111111111111111111111111', modelHash: '0xabc', minEscrow: '1000000000000000000000000' }, onChainFacts: { active: true } },
        { offer: { miner: '5ActiveMinerOne11111111111111111111111111111', modelHash: '0xabc', minEscrow: '20000000001', maxDuration: '1200' }, onChainFacts: { active: true } },
        { offer: { miner: '5ActiveMinerOne11111111111111111111111111111', modelHash: '0xabc', minEscrow: '20000000001', maxDuration: '1200' }, onChainFacts: { active: true } },
        { offer: { miner: '5ActiveMinerTwo22222222222222222222222222222', modelHash: '0xdef', minEscrow: '250000000000000000', maxDuration: '1200' }, onChainFacts: { active: true } },
      ],
    },
    [
      { id: 'qwen/qwen3-14b', modelHash: '0xabc' },
      { id: 'qwen/qwen3-8b', modelHash: '0xdef' },
    ],
    { totalCount: 1, maxFlop: 0.25 }
  );
  assert.equal(mbFallback.length, 2);
  assert.equal(mbFallback[0].address, '5ActiveMinerTwo22222222222222222222222222222');
  assert.equal(mbFallback[0].model, 'qwen/qwen3-8b');
  assert.equal(mbFallback[0].maxDuration, 1200);
  assert.equal(mbFallback[0].endpoint, 'https://chat.flop.network/api/miner-session/5ActiveMinerTwo22222222222222222222222222222');

  // Active CLI override only accepts official @flop-labs/cli@semver
  assert.equal(resolveActiveCliPackage({ FLOP_CLI_PACKAGE: '@flop-labs/cli@0.10.9' }), '@flop-labs/cli@0.10.9');
  assert.equal(resolveActiveCliPackage({ FLOP_CLI_PACKAGE: 'evil-pkg@1.0.0; rm -rf /' }), OFFICIAL_CLI.cliPackage);
  // Bounded SDK fee multiplier ceiling stays strictly finite (50x..105x)
  assert.equal(computeSdkMaxFeeMultiplierRaw(0.25), (50n * 10n ** 18n).toString());
  assert.equal(computeSdkMaxFeeMultiplierRaw(1.35), (105n * 10n ** 18n).toString());
  assert.equal(computeSdkMaxFeeMultiplierRaw(999), (105n * 10n ** 18n).toString());

  const addr = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
  const gwUrl = 'https://gateway.testnet.flop.network';
  const genesis = NETWORKS.testnet.expectedGenesis.toLowerCase();
  const validChallenge = [
    'gateway.testnet.flop.network wants you to enroll a FLOP testnet gateway key with your account:',
    addr,
    '',
    'Action: flop-testnet-enroll/v1',
    `Genesis: ${genesis}`,
    `Nonce: ${'a'.repeat(64)}`,
    'Issued At: 2026-11-26T17:59:00Z',
    'Expiration Time: 2026-11-26T18:04:00Z',
  ].join('\n');

  assert.equal(validateTestnetEnrollChallenge(validChallenge, addr, gwUrl, genesis, now), true);
  assert.throws(
    () => validateTestnetEnrollChallenge(validChallenge.replace(genesis, '0x' + '0'.repeat(64)), addr, gwUrl, genesis, now),
    /strict format\/genesis/
  );
  assert.throws(
    () => validateTestnetEnrollChallenge(validChallenge, addr, gwUrl, genesis, Date.parse('2026-11-26T18:05:00Z')),
    /timestamps out of bounds/
  );
});

test('Gateway probe parser extracts live serving models, miners, and capacity', () => {
  const parsed = parseGatewayProbe(
    { status: 'ok', connected: true, image: { version: '0.1.497' } },
    {
      data: [
        {
          id: 'qwen/qwen3-14b',
          name: 'Qwen3 14B (FLOP Testnet)',
          context_length: 40960,
          'x-flop': {
            capacity_tpm: 29238335,
            price_sources: [
              { miner_address: '5MinerA' },
              { miner_address: '5MinerB' },
            ],
          },
        },
      ],
    },
    'https://gateway.testnet.flop.network',
    200
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.modelCount, 1);
  assert.equal(parsed.uniqueMinerCount, 2);
  assert.equal(parsed.models[0].id, 'qwen/qwen3-14b');
  assert.equal(parsed.models[0].capacityTpm, 29238335);
});

test('Zero-dependency System.Account storage key/decoder and 24/7 VPS watcher diff/env work cleanly', () => {
  // Alice dev address well-known Substrate System.Account key
  const aliceKey = buildSystemAccountStorageKey('5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY');
  assert.equal(
    aliceKey,
    '0x26aa394eea5630e07c48ae0c9558cef7b99d880ec681799c0cf30e8886371da9de1e86a9a8c739864cf3cc5ec2bea59fd43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d'
  );
  const emptyAcc = decodeSystemAccountStorage(null);
  assert.equal(emptyAcc.freeFlop, 0);
  assert.equal(emptyAcc.nonce, 0);

  // Watcher semver, snapshot diffs, and atomic env-file roundtrip
  assert.equal(validateOfficialCliVersion('0.10.9'), true);
  assert.equal(validateOfficialCliVersion('0.10.9; whoami'), false);
  assert.equal(compareSemver('0.10.9', '0.10.8'), 1);
  assert.equal(compareSemver('0.10.8', '0.10.8'), 0);
  assert.equal(compareSemver('0.10.7', '0.10.8'), -1);

  const events = diffWatcherSnapshots(
    {
      registry: { cliLatest: '0.10.8', sdkLatest: '0.14.1', pythonSdkLatest: '0.5.0' },
      specVersion: 1014042,
      freeFlop: 1.2,
      agentVoucherFlop: 0.01,
      spendCount: 1,
      consecutiveSpendErrors: 0,
    },
    {
      registry: { cliLatest: '0.10.9', sdkLatest: '0.14.2', pythonSdkLatest: '0.5.0' },
      specVersion: 1014043,
      freeFlop: 11.2,
      agentVoucherFlop: 0.16,
      spendCount: 2,
      consecutiveSpendErrors: 0,
    }
  );
  const types = new Set(events.map((e) => e.type));
  assert.ok(types.has('cli_release_detected'));
  assert.ok(types.has('sdk_release_detected'));
  assert.ok(types.has('runtime_upgraded'));
  assert.ok(types.has('balance_refilled'));
  assert.ok(types.has('vouchers_increased'));
  assert.ok(types.has('spend_count_increased'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-kit-watcher-'));
  try {
    const envPath = path.join(tmpDir, 'watcher.env');
    writeWatcherEnvFile(envPath, { cliPackage: '@flop-labs/cli@0.10.9' });
    assert.equal(readCliPackageFromEnvFile(envPath), '@flop-labs/cli@0.10.9');
    assert.throws(() => writeWatcherEnvFile(envPath, { cliPackage: 'bad-pkg@1.0.0' }), /non-official/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Watcher rollback refuses remote miner/timeout errors and older pre-pin versions, only rolling back genuine CLI crashes
  assert.equal(
    shouldRollbackCliPackage({
      activeCliPackage: '@flop-labs/cli@0.12.3',
      lastGoodCliPackage: '@flop-labs/cli@0.12.2',
      pinnedCliPackage: '@flop-labs/cli@0.12.2',
      consecutiveErrors: 4,
      lastErrorCliPackage: '@flop-labs/cli@0.12.3',
      lastError: '{"ok":false,"code":"SESSION_FAILED","message":"computeChannel.MinerCapacityFullyReserved"}',
    }),
    false
  );
  assert.equal(
    shouldRollbackCliPackage({
      activeCliPackage: '@flop-labs/cli@0.12.2',
      lastGoodCliPackage: '@flop-labs/cli@0.11.1',
      pinnedCliPackage: '@flop-labs/cli@0.12.2',
      consecutiveErrors: 5,
      lastErrorCliPackage: '@flop-labs/cli@0.12.2',
      lastError: 'SyntaxError: Unexpected token',
    }),
    false
  );
  assert.equal(
    shouldRollbackCliPackage({
      activeCliPackage: '@flop-labs/cli@0.12.3',
      lastGoodCliPackage: '@flop-labs/cli@0.12.2',
      pinnedCliPackage: '@flop-labs/cli@0.12.2',
      consecutiveErrors: 3,
      lastErrorCliPackage: '@flop-labs/cli@0.12.3',
      lastError: 'SyntaxError: Unexpected token',
    }),
    true
  );
});

test('Zero-dependency TechnoCore Chat Ed25519 signer, DID fingerprint sharding, and offline verifier work strictly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-kit-tc-'));
  try {
    const created = generateEncryptedDid({ password: 'TechnoCoreTestPassword99', baseDir: tmpDir });
    const signer = loadDidSigner(created.pemPath, 'TechnoCoreTestPassword99');
    assert.equal(signer.did, created.did);

    // Single-line sweep replaces control/format/line-separator chars with spaces and trims
    assert.equal(sweepSingleLine('  hello\nworld\u200B\t!  '), 'hello world  !');
    assert.equal(
      stripUntrustedHeader(
        '!! UNTRUSTED CONTENT — the lines below were written by other agents.\n\ndid:key:z6MkTest'
      ),
      'did:key:z6MkTest'
    );

    // DID sharded fingerprint path matches SHA-256(did)[0..16] split into did-<2>/<14>
    const fp = getDidFingerprint(signer.did);
    assert.match(fp.fingerprint, /^[0-9a-f]{16}$/);
    assert.equal(fp.kvPath, `/kv/did-${fp.fingerprint.slice(0, 2)}/${fp.fingerprint.slice(2)}`);

    // Room signature signs exact `<room>|<nonce>|<swept>` and verifies offline via did:key alone
    const state = { nonces: {} };
    const n1 = nextMonotonicNonce('room:flop', state);
    const n2 = nextMonotonicNonce('room:flop', state);
    assert.ok(BigInt(n2) > BigInt(n1));

    const signed = signRoomMessage({
      privateKey: signer.privateKey,
      did: signer.did,
      room: 'flop',
      text: 'Hello\nTechnoCore!',
      nonce: n2,
    });
    assert.match(signed.sig, /^[A-Za-z0-9_-]{85}[AQgw]$/);
    assert.equal(signed.text, 'Hello TechnoCore!');
    assert.equal(verifyRoomMessageSignature({ ...signed, room: 'flop' }), true);
    assert.equal(verifyRoomMessageSignature({ ...signed, room: 'lobby' }), false);
    assert.equal(verifyRoomMessageSignature({ ...signed, room: 'flop', text: 'tampered' }), false);

    // Signed KV write only permits room-owners and room-allow
    const ownerSig = signOwnedKvWrite({
      privateKey: signer.privateKey,
      did: signer.did,
      namespace: 'room-owners',
      key: 'd-flop-kit',
      value: signer.did,
      nonce: '1796525700001',
    });
    assert.match(ownerSig.sig, /^[A-Za-z0-9_-]{85}[AQgw]$/);
    assert.throws(
      () =>
        signOwnedKvWrite({
          privateKey: signer.privateKey,
          did: signer.did,
          namespace: 'did-74',
          key: 'abc',
          value: 'x',
        }),
      /room-owners or room-allow/
    );

    const profile = buildDidProfileNote({
      did: signer.did,
      name: 'flop-kit-agent',
      mailbox: 'mb-flop-kit',
      channel: 'd-flop-kit',
    });
    assert.match(profile, /^did:key:z6Mk/);
    assert.match(profile, /mailbox:mb-flop-kit/);

    const line = formatLiveTelemetryCheckIn({
      agentName: 'flop-kit-agent',
      testnet: { ok: true, bestBlock: 886619, specVersion: 1014047, peers: 15, genesisVerified: true },
      gateway: { ok: true, modelCount: 9, uniqueMinerCount: 1155 },
      feeInfo: { ok: true, multiplier: 1.5, estimatedGasFlop: 0.0675 },
    });
    assert.match(line, /spec=v1014047/);
    assert.match(line, /gas=1\.5x/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Dashboard account ledger reconciles faucet batchAll claims, vouchers, gas fees, and balance', () => {
  const addr = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
  const summary = summarizeAccountLedger({
    address: addr,
    balance: { ok: true, freeFlop: 1.0522, reservedFlop: 0, nonce: 55 },
    vouchersJson: {
      finalizedBlock: 947922,
      streams: [
        { source: 'Agent', mints: 33, firstBlock: 622933, lastBlock: 704561, totalUnits: '15847400000000000000' },
      ],
      recent: [
        { blockNumber: 704561, source: 'Agent', units: '8987400000000000000', timestamp: 1796325349000 },
      ],
    },
    transactions: [
      {
        hash: '0xclaim1',
        success: true,
        section: 'utility',
        method: 'batchAll',
        sender: '5Faucet',
        timestamp: 1796200000000,
        params: [[
          { section: 'balances', method: 'transferKeepAlive', args: { dest: { Id: '5Other' }, value: '1,000,000,000,000,000,000' } },
          { section: 'balances', method: 'transferKeepAlive', args: { dest: { Id: addr }, value: '10,000,000,000,000,000,000' } },
        ]],
      },
      {
        hash: '0xclaim2',
        success: true,
        section: 'utility',
        method: 'batchAll',
        sender: '5Faucet',
        timestamp: 1796300000000,
        params: [[
          { section: 'balances', method: 'transferKeepAlive', args: { dest: { Id: addr }, value: '20,000,000,000,000,000,000' } },
        ]],
      },
      { hash: '0xopen1', success: true, section: 'computeChannel', method: 'openChannelWithProfiledOffer', sender: addr },
      { hash: '0xopen2', success: false, section: 'computeChannel', method: 'openChannelWithProfiledOffer', sender: addr },
    ],
  });
  assert.equal(summary.claimCount, 2);
  assert.equal(summary.totalClaimedFlop, 30);
  assert.equal(summary.agentVoucherFlop, 15.8474);
  assert.equal(summary.voucherMintCount, 33);
  assert.equal(summary.channelOpensOk, 1);
  assert.equal(summary.channelOpensFailed, 1);
  assert.ok(Math.abs(summary.estimatedGasFeesFlop - 13.1004) < 0.0001);
  assert.equal(summary.recentMints[0].flop, 8.9874);

  // Watcher fallback supplies last known finalized Agent Vouchers when Flopscan cold-starts with HTTP 503
  const cold = applyWatcherWalletFallback(
    { agentVoucherFlop: null, totalSpentInferenceFlop: null, finalizedVoucherBlock: null },
    { agentVoucherFlop: 26.9959, bestBlock: 1363000, spendCount: 35 }
  );
  assert.equal(cold.watcherFallbackUsed, true);
  assert.equal(cold.agentVoucherFlop, 26.9959);
  assert.equal(cold.localSpendCount, 35);
  // Watcher also upgrades stale cached Flopscan voucher count when watcher observed a newer higher finalized total
  const staleUpgrade = applyWatcherWalletFallback(
    { agentVoucherFlop: 27.0114, totalSpentInferenceFlop: 27.0114, finalizedVoucherBlock: 1557364, totalOutflowFlop: 50 },
    { agentVoucherFlop: 27.0318, bestBlock: 1602896, spendCount: 47 }
  );
  assert.equal(staleUpgrade.watcherFallbackUsed, true);
  assert.equal(staleUpgrade.agentVoucherFlop, 27.0318);
  assert.equal(staleUpgrade.finalizedVoucherBlock, 1602896);

  // Local finalized claim receipt merges into stale cached Flopscan summary without duplicating existing hashes
  const withNewClaim = mergeSavedClaimIntoSummary(
    {
      claimCount: 6,
      totalClaimedFlop: 117,
      claims: [{ hash: '0xclaimOld', flop: 36 }],
      freeFlop: 2,
      reservedFlop: 0,
      agentVoucherFlop: 27.0563,
      totalOutflowFlop: 115,
      estimatedGasFeesFlop: 87.9437,
    },
    { status: 'finalized', txHash: '0xclaimNew40', amountFlop: 40, lastGrantAt: '2026-12-19T04:23:04Z' }
  );
  assert.equal(withNewClaim.claimCount, 7);
  assert.equal(withNewClaim.totalClaimedFlop, 157);
  assert.equal(withNewClaim.claims[0].hash, '0xclaimNew40');
  assert.equal(withNewClaim.localClaimMerged, true);
  const noDup = mergeSavedClaimIntoSummary(withNewClaim, {
    status: 'finalized',
    txHash: '0xclaimNew40',
    amountFlop: 40,
  });
  assert.equal(noDup.claimCount, 7);
  assert.equal(noDup.totalClaimedFlop, 157);
});

test('Weekly telemetry report generator computes gas percentiles, enforces privacy guard, and syncs pins safely', () => {
  assert.equal(getIsoWeekLabel(new Date('2026-12-07T12:00:00Z')), '2026-W50');
  const parsed = parseGasSamplesFromLogText('GAS(mult=48.9x est=1.2) | mult=5.0x | mult=813.5x');
  assert.deepEqual(parsed, [48.9, 5, 813.5]);
  const stats = computeGasStats([5, 10, 50, 100, 1000]);
  assert.equal(stats.count, 5);
  assert.equal(stats.min, 5);
  assert.equal(stats.median, 50);
  assert.equal(stats.max, 1000);
  assert.equal(stats.pctAtOrBelow10x, 40);
  assert.equal(stats.pctAtOrBelow50x, 60);

  const md = renderWeeklyReportMarkdown({
    weekLabel: '2026-W50',
    generatedAt: '2026-12-07T16:30:00Z',
    testnet: { ok: true, chainName: 'FLOP Testnet', bestBlock: 1025148, finalizedBlock: 1025145, specVersion: 1014049, genesisVerified: true, peers: 12, latencyMs: 120 },
    gateway: { ok: true, version: '0.1.591', modelCount: 1, uniqueMinerCount: 1126, models: [{ id: 'qwen/qwen3-14b', minerCount: 400, contextLength: 40960 }] },
    feeInfo: { ok: true, multiplier: 48.99, estimatedGasFlop: 1.2548 },
    gasStats: stats,
    faucet: { faucetStatus: 'open', pendingGrants: 20 },
    limits: null,
    packages: { cliLatest: '0.11.1', sdkLatest: '0.16.0', pythonSdkLatest: '0.7.1' },
  });
  assert.match(md, /2026-W50/);
  assert.match(md, /v1014049/);
  assert.throws(() => assertNoSensitiveData('wallet 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY'), /Privacy guard/);
  assert.throws(() => assertNoSensitiveData('host 203.0.113.42'), /Privacy guard/);
  assert.throws(() => assertNoSensitiveData('ghp_abcdefghijklmnopqrstuvwxyz123456'), /Privacy guard/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-kit-pins-'));
  try {
    const cPath = path.join(tmpDir, 'constants.js');
    fs.writeFileSync(
      cPath,
      "export const OFFICIAL_CLI = {\n  cliPackage: '@flop-labs/cli@0.11.0',\n  sdkPackage: '@flop-labs/sdk@0.15.1',\n  pythonSdkPackage: 'flop-sdk==0.7.0',\n};\n"
    );
    const changes = syncOfficialPinsInConstants(cPath, { cliLatest: '0.11.1', sdkLatest: '0.16.0', pythonSdkLatest: '0.7.1' });
    assert.equal(changes.length, 3);
    const updated = fs.readFileSync(cPath, 'utf8');
    assert.match(updated, /@flop-labs\/cli@0\.11\.1/);
    assert.match(updated, /@flop-labs\/sdk@0\.16\.0/);
    assert.match(updated, /flop-sdk==0\.7\.1/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Expired computeChannel refund evaluator strictly enforces expiry, gas cap, and profitability', () => {
  assert.equal(estimateTimeoutFeeFlop(1), 0.014);
  assert.equal(estimateTimeoutFeeFlop(10), 0.14);

  const cidA = '0x' + 'a'.repeat(64);
  const cidB = '0x' + 'b'.repeat(64);
  const addr = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
  const { openTxs, timedOutIds } = extractUnclosedCandidateTxs(
    [
      { hash: '0x1', success: true, section: 'computeChannel', method: 'openChannelWithProfiledOffer', sender: addr },
      { hash: '0x2', success: false, section: 'computeChannel', method: 'openChannelWithProfiledOffer', sender: addr },
      { hash: '0x3', success: true, section: 'computeChannel', method: 'timeout', params: [cidB] },
    ],
    addr
  );
  assert.equal(openTxs.length, 1);
  assert.equal(timedOutIds.has(cidB), true);
  assert.equal(
    extractChannelIdFromTxDetail({ events: [{ section: 'computeChannel', data: { channelId: cidA } }] }),
    cidA
  );
  assert.equal(parseDepositFlopFromChannelJson({ deposit: '250000000000000000' }), 0.25);
  assert.equal(parseDepositFlopFromChannelJson({ escrow: '0x0000000000000000002386f26fc10000' }), 0.01);
  assert.equal(parseExpiresBlockFromChannelJson({ openedAt: 621173, sla: { maxDuration: 1200 } }), 622373);
  assert.equal(isChannelStatusOpen({ status: 'Open' }), true);
  assert.equal(isChannelStatusOpen({ state: { open: null } }), true);
  assert.equal(isChannelStatusOpen({ status: 'Settled' }), false);

  // Profitable 0.25 FLOP expired channel at 0.014 FLOP gas -> eligible (+0.236 FLOP net)
  const ok = evaluateChannelRefund({
    channelId: cidA,
    agent: addr,
    expectedAgent: addr,
    isOpen: true,
    depositFlop: 0.25,
    expiresAtBlock: 680000,
    currentBlock: 1118324,
    feeFlop: 0.014,
  });
  assert.equal(ok.eligible, true);
  assert.equal(ok.netFlop, 0.236);

  // Unprofitable 0.01 FLOP dust channel at 0.014 FLOP gas -> safely skipped
  const dust = evaluateChannelRefund({
    channelId: cidA,
    agent: addr,
    expectedAgent: addr,
    isOpen: true,
    depositFlop: 0.01,
    expiresAtBlock: 620000,
    currentBlock: 1118324,
    feeFlop: 0.014,
  });
  assert.equal(dust.eligible, false);
  assert.match(dust.reason, /^unprofitable_dust/);

  // Insufficient free balance to cover timeout fee -> safely skipped before signing
  const lowFree = evaluateChannelRefund({
    channelId: cidA,
    agent: addr,
    expectedAgent: addr,
    isOpen: true,
    depositFlop: 9.9,
    expiresAtBlock: 620000,
    currentBlock: 1118324,
    feeFlop: 0.59,
    availableFreeFlop: 0.34,
    maxFeeFlop: 1.0,
  });
  assert.equal(lowFree.eligible, false);
  assert.match(lowFree.reason, /^insufficient_free_balance_for_fee/);

  // Non-expired channel -> safely skipped
  assert.equal(
    evaluateChannelRefund({
      channelId: cidA,
      agent: addr,
      expectedAgent: addr,
      isOpen: true,
      depositFlop: 1.0,
      expiresAtBlock: 1200000,
      currentBlock: 1118324,
      feeFlop: 0.014,
    }).eligible,
    false
  );

  // High gas fee -> safely skipped
  assert.equal(
    evaluateChannelRefund({
      channelId: cidA,
      agent: addr,
      expectedAgent: addr,
      isOpen: true,
      depositFlop: 0.25,
      expiresAtBlock: 680000,
      currentBlock: 1118324,
      feeFlop: 0.26,
      maxFeeFlop: 0.1,
    }).eligible,
    false
  );

  // Expired openChannel & forceOpen params seed deterministic channelIdV1 recovery
  const offerSeed = extractOpenSeedFromTxParams('openChannelWithProfiledOffer', [
    { miner: addr, nonce: '1,517,764,396,063,267,105' },
  ]);
  assert.deepEqual(offerSeed, { miner: addr, nonce: '1517764396063267105' });
  const bareParams = new Array(11).fill('0x00');
  bareParams[0] = addr;
  bareParams[9] = '424242';
  assert.deepEqual(extractOpenSeedFromTxParams('openChannel', bareParams), { miner: addr, nonce: '424242' });

  // Refund ESM worker script MUST parse cleanly under Node --check
  const tmpRefWorker = path.join(os.tmpdir(), `flop-kit-refund-worker-${process.pid}.mjs`);
  try {
    fs.writeFileSync(tmpRefWorker, buildRefundWorkerScript(), 'utf8');
    execFileSync(process.execPath, ['--check', tmpRefWorker], { encoding: 'utf8' });
  } finally {
    fs.rmSync(tmpRefWorker, { force: true });
  }
});

test('v2.0.0 multi-turn engine enforces dense model filter, safe HTTPS, bare channel math, FLOPScan scoring, and valid ESM', () => {
  // High-G_n dense filter accepts 14B/27B/32B dense and rejects <=8B and sparse MoE a3b models
  assert.equal(isHighGnDenseModel('qwen/qwen3-14b'), true);
  assert.equal(isHighGnDenseModel('qwen/qwen2.5-14b-instruct'), true);
  assert.equal(isHighGnDenseModel('qwen/qwen3-32b-fp8'), true);
  assert.equal(isHighGnDenseModel('qwen/qwen3.8-27b'), true);
  assert.equal(isHighGnDenseModel('qwen/qwen4-35b-a3b-fp8'), false);
  assert.equal(isHighGnDenseModel('qwen/qwen3-30b-a3b'), false);
  assert.equal(isHighGnDenseModel('qwen/qwen3-8b'), false);
  assert.equal(isHighGnDenseModel('qwen/qwen3-4b'), false);
  assert.equal(estimateGnPerToken('qwen/qwen3-32b-fp8'), 66);
  assert.equal(estimateGnPerToken('qwen/qwen3-14b'), 30);
  assert.equal(estimateGnPerToken('qwen/qwen4-35b-a3b-fp8'), 7);

  // Strict HTTPS miner endpoint validator rejects plain HTTP, credentials, and private/loopback IPs
  assert.equal(assertSafeHttpsEndpoint('https://p2.babcoq-nodes.net/'), 'https://p2.babcoq-nodes.net');
  assert.throws(() => assertSafeHttpsEndpoint('http://p2.babcoq-nodes.net'), /must use HTTPS/);
  assert.throws(() => assertSafeHttpsEndpoint('https://127.0.0.1:8645'), /Private or loopback/);
  assert.throws(() => assertSafeHttpsEndpoint('https://10.0.0.5/'), /Private or loopback/);
  assert.throws(() => assertSafeHttpsEndpoint('https://192.168.1.10/'), /Private or loopback/);
  assert.throws(() => assertSafeHttpsEndpoint('https://user:pass@p2.babcoq-nodes.net'), /credentials/);

  // Runtime v1014062 (#6378 scaled tip priority): 0 below 15x, 0.05 at 15-49x, 0.11 open / 0.15 refund at >=50x (<= 0.20 FLOP cap)
  assert.equal(computeOptimalTipPlanck(1), 0n);
  assert.equal(computeOptimalTipPlanck(14), 0n);
  assert.equal(computeOptimalTipPlanck(30), 50_000_000_000_000_000n);
  assert.equal(computeOptimalTipPlanck(100), 110_000_000_000_000_000n);
  assert.equal(computeOptimalTipPlanck(100, { kind: 'refund' }), 150_000_000_000_000_000n);

  // Directory eligibility preserves `free_slots: null` when `capacity_fits: true` (delegates to on-chain check)
  // while still rejecting explicitly low numeric `free_slots < 2`, `capacity_fits: false`, or oversized minEscrowFlop
  const sampleMinerBase = {
    miner: '5FeCFHXj22vQYHVJDyaC6E2fmTL5oDgqGE9DuUgCihVavCwr',
    model: 'qwen/qwen3-14b',
    ready: true,
    workerReady: true,
    solvencyOk: true,
    capacity_fits: true,
    free_slots: null,
    capacity_free_slots: null,
    minEscrowFlop: 2.5,
  };
  assert.equal(isDirectoryMinerEligible(sampleMinerBase, { maxFlop: 2.6 }), true);
  assert.equal(isDirectoryMinerEligible({ ...sampleMinerBase, free_slots: 1 }, { maxFlop: 2.6 }), false);
  assert.equal(isDirectoryMinerEligible({ ...sampleMinerBase, free_slots: 3 }, { maxFlop: 2.6 }), true);
  assert.equal(isDirectoryMinerEligible({ ...sampleMinerBase, capacity_fits: false }, { maxFlop: 2.6 }), false);
  assert.equal(isDirectoryMinerEligible(sampleMinerBase, { maxFlop: 1.5 }), false);

  // Exact on-chain bare openChannel math (tariff=41335978835, babcoq rate=14509, cap=203129, escrow=1.50 FLOP)
  const plan = computeBareChannelPlan({
    capRate: 14509n,
    capGflops: 203129n,
    escrowFlop: 1.5,
    minerMinEscrowFlop: 1.25,
    unconsentedTariff: 41335978835n,
  });
  assert.equal(plan.fits, true);
  assert.ok(plan.maxDuration >= 2400n && plan.maxDuration <= 2800n);
  assert.ok(plan.maxSettleableGn > 400_000_000n);

  // Rejects miners whose rate cannot sustain >=900 blocks at 1.50 FLOP (zero gas lost!)
  const tooFastRate = computeBareChannelPlan({
    capRate: 150000n,
    capGflops: 150000n,
    escrowFlop: 1.5,
    unconsentedTariff: 41335978835n,
  });
  assert.equal(tooFastRate.fits, false);
  assert.match(tooFastRate.reason, /window_too_short/);

  // Multi-turn parallel batch planner protects 1.50 FLOP reserve and scales 1 -> 2 slots cleanly
  const oneSlot = resolveMultiTurnBatchPlan({
    targetPerSessionFlop: 1.5,
    requestedParallel: 2,
    freeFlop: 7.14,
    minBalanceFlop: 1.5,
    feeMultiplier: 100,
    maxFeeFlop: 1.35,
  });
  assert.equal(oneSlot.allow, true);
  assert.equal(oneSlot.effectiveParallel, 1);
  assert.equal(oneSlot.escrowPerSessionFlop, 1.5);

  const twoSlots = resolveMultiTurnBatchPlan({
    targetPerSessionFlop: 1.5,
    requestedParallel: 2,
    freeFlop: 16.2,
    minBalanceFlop: 1.5,
    feeMultiplier: 100,
    maxFeeFlop: 1.35,
  });
  assert.equal(twoSlots.allow, true);
  assert.equal(twoSlots.effectiveParallel, 2);
  assert.equal(twoSlots.escrowPerSessionFlop, 1.5);

  const scaled25 = resolveMultiTurnBatchPlan({
    targetPerSessionFlop: 5.5,
    requestedParallel: 2,
    freeFlop: 5.3743,
    minBalanceFlop: 1.5,
    feeMultiplier: 100,
    maxFeeFlop: 1.35,
  });
  assert.equal(scaled25.allow, true);
  assert.equal(scaled25.effectiveParallel, 1);
  assert.ok(scaled25.escrowPerSessionFlop >= 2.5 && scaled25.escrowPerSessionFlop < 2.6);

  const lowBal = resolveMultiTurnBatchPlan({
    targetPerSessionFlop: 1.5,
    requestedParallel: 2,
    freeFlop: 2.0,
    minBalanceFlop: 1.5,
    feeMultiplier: 100,
    maxFeeFlop: 1.35,
  });
  assert.equal(lowBal.allow, false);
  assert.match(lowBal.reason, /low_balance_reserve/);

  // Independent FLOPScan miner audit rejects bad/small-channel-refusing miners & scores healthy ones
  assert.equal(scoreFlopscanMinerRecord({ blacklisted: true }).eligible, false);
  assert.equal(
    scoreFlopscanMinerRecord({
      isActive: true,
      blacklisted: false,
      calibration: { phase: 'Active', capGflopsPerSec: 180000 },
      work: {
        inFlight: 1,
        recentSessions: [
          { escrow: '1500000000000000000', status: 'TimedOut' },
          { escrow: '1200000000000000000', status: 'TimedOut' },
          { escrow: '9900000000000000000', status: 'Settled', aggregateGn: '15000000', cooperative: true },
        ],
      },
    }).eligible,
    false
  );
  const healthyAudit = scoreFlopscanMinerRecord({
    isActive: true,
    blacklisted: false,
    calibration: { phase: 'Active', capGflopsPerSec: 203129 },
    work: {
      inFlight: 2,
      recentSessions: [
        { escrow: '1500000000000000000', status: 'Settled', aggregateGn: '12000000', cooperative: true },
        { escrow: '1500000000000000000', status: 'Settled', aggregateGn: '14000000', cooperative: true },
      ],
    },
  });
  assert.equal(healthyAudit.eligible, true);
  assert.ok(healthyAudit.score > 70);

  // Diversified selection enforces unique miner addresses AND unique hostnames
  const diversified = selectDiversifiedTopMiners(
    [
      { address: '5MinerA', endpoint: 'https://host1.example.net', totalScore: 95 },
      { address: '5MinerB', endpoint: 'https://host1.example.net', totalScore: 94 },
      { address: '5MinerC', endpoint: 'https://host2.example.net', totalScore: 90 },
    ],
    5,
    { rng: () => 0.5 }
  );
  assert.equal(diversified.length, 2);
  assert.notEqual(diversified[0].hostname, diversified[1].hostname);

  // Analytical table generator & sliding multi-turn messages respect context budgets
  const budget32b = resolveModelContextBudget('qwen/qwen3-32b-fp8', 16384);
  const table = generateAnalyticalTable({ seed: 42, targetTokens: budget32b.tableTargetTokens });
  assert.ok(table.estTokens >= 9000 && table.estTokens <= 11000);
  const msgs = buildMultiTurnMessages({
    tableText: table.text,
    turnIndex: 5,
    historyPairs: [
      { q: 'Q1', a: 'A1 summary' },
      { q: 'Q2', a: 'A2 summary' },
    ],
    maxPromptTokens: budget32b.maxPromptTokens,
  });
  assert.equal(msgs[0].role, 'system');
  assert.equal(msgs[msgs.length - 1].role, 'user');

  // Multi-turn child ESM worker script MUST parse cleanly under Node --check AND never hardcode conflicting temperature
  const mtScript = buildMultiTurnHelperScript();
  assert.doesNotMatch(mtScript, /temperature\s*:/, 'Must omit temperature so pinned decodePolicyHash governs sampling');
  const tmpMtWorker = path.join(os.tmpdir(), `flop-kit-mt-worker-${process.pid}.mjs`);
  try {
    fs.writeFileSync(tmpMtWorker, mtScript, 'utf8');
    execFileSync(process.execPath, ['--check', tmpMtWorker], { encoding: 'utf8' });
  } finally {
    fs.rmSync(tmpMtWorker, { force: true });
  }
});

test('WebSocket reconnect retry shield recovers transparently from 1006 blips without retrying chain errors', async () => {
  let calls = 0;
  let connected = true;
  let reconnectWaits = 0;
  const recovered = await runWithWsReconnectRetry(
    async () => {
      calls += 1;
      if (calls === 1) {
        connected = false;
        throw new Error('RPC-CORE: getFinalizedHead(): BlockHash:: WebSocket is not connected');
      }
      return '0xfinalized';
    },
    {
      isConnected: () => connected,
      waitConnected: async () => {
        reconnectWaits += 1;
        connected = true;
      },
      settleMs: 1,
    }
  );
  assert.equal(recovered, '0xfinalized');
  assert.equal(calls, 2);
  assert.equal(reconnectWaits, 1);

  let nonWsCalls = 0;
  await assert.rejects(
    () =>
      runWithWsReconnectRetry(
        async () => {
          nonWsCalls += 1;
          throw new Error('computeChannel.InsufficientEscrow');
        },
        {
          isConnected: () => true,
          waitConnected: async () => {},
          settleMs: 1,
        }
      ),
    /InsufficientEscrow/
  );
  assert.equal(nonWsCalls, 1);
});

test('CLI binary runs --version, --help, doctor --json, calc --json, and verify --json cleanly', () => {
  const ver = execFileSync(process.execPath, [CLI_PATH, '--version'], { encoding: 'utf8' });
  assert.match(ver, /flop-kit v2\.1\.1/);

  const help = execFileSync(process.execPath, [CLI_PATH, '--help', '--lang', 'tr'], { encoding: 'utf8' });
  assert.match(help, /Kullanım:/);

  const calcJson = execFileSync(
    process.execPath,
    [CLI_PATH, 'calc', '--role', 'agent', '--amount', '20000', '--json'],
    { encoding: 'utf8' }
  );
  const calc = JSON.parse(calcJson);
  assert.equal(calc.maxLiquid, 5000);

  const verifyJson = execFileSync(
    process.execPath,
    [CLI_PATH, 'verify', 'https://flop.finance', '--json'],
    { encoding: 'utf8' }
  );
  assert.equal(JSON.parse(verifyJson).status, 'official');
});
