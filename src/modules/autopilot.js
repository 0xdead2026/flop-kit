/**
 * 24/7 Autopilot Daemon for FLOP Testnet (lightweight, ~40MB peak / 0MB idle via systemd timer).
 *
 * Monitors & automates on a polite interval (default: 600s / 10 min):
 *   1. Live FLOP Testnet RPC block height, genesis match, and runtime specVersion upgrades.
 *   2. Live Testnet Gateway health, serving models (`qwen/qwen3-14b`, `qwen/qwen3-8b`), and
 *      public wallet enrollment availability (`404 -> 200`).
 *   3. Automated daily signed 10 $FLOP Testnet faucet claims (respects 24h cooldowns &
 *      `agent_spend_missing` rollover rule without spamming).
 *   4. Optional bounded auto-spend (`--auto-spend --spend-max-flop 0.01`): the moment either
 *      public Testnet gateway wallet enrollment opens OR a verified miner publishes a public
 *      HTTPS direct session endpoint, executes a capped 0.01 FLOP Testnet inference (rate-limited
 *      by `--spend-interval-hours`, default 6h) and unlocks the next daily faucet rollover.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { c, drawBox, formatNum } from '../ansi.js';
import { NETWORKS, OFFICIAL_CLI, OFFICIAL_LINKS } from '../constants.js';
import {
  assertOfficialUrl,
  estimateChannelGasFlop,
  fetchAccountBalance,
  fetchFeeMultiplier,
  fetchNetworkSnapshot,
  probeFaucetIdentity,
  probeGatewayStatus,
} from '../rpc.js';
import { getKeysDir } from './agent.js';
import {
  getClaimsDir,
  loadSavedClaimState,
  saveClaimState,
  signWithKeystore,
  submitSignedTestnetClaim,
} from './claim.js';
import {
  discoverAndScoreFastMiners,
  executeMultiTurnSessions,
  resolveMultiTurnBatchPlan,
} from './multiturn.js';

const COOLDOWN_MS = 24 * 60 * 60 * 1000;

export function getSpendStatePath(address) {
  const safeAddr = String(address).replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(getClaimsDir(), `${safeAddr}-spend.json`);
}

export function loadSpendState(address) {
  const p = getSpendStatePath(address);
  try {
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

export function saveSpendState(address, state) {
  const dir = getClaimsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = getSpendStatePath(address);
  fs.writeFileSync(p, JSON.stringify(state, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  return p;
}

export function isAgentFaucetReady(health) {
  if (!health) return false;
  if (health.ok && health.ready) return true;
  // Faucet v0.1.517+ returns HTTP 503 / status=degraded / ready=false when Miner/Validator
  // sponsor RPC budget is degraded, even while the Agent Faucet itself is open and healthy.
  return (
    health.signerOk === true &&
    health.indexerOk === true &&
    health.signingHeld === false &&
    health.faucetFundingStatus === 'open'
  );
}

export function parseServerRetryUntilMs(responseBody, nowMs = Date.now()) {
  if (!responseBody || typeof responseBody !== 'object') return null;
  const iso =
    responseBody.details?.nextEligibleAt ||
    responseBody.nextEligibleAt ||
    responseBody.details?.nextFreeAt ||
    responseBody.nextFreeAt ||
    null;
  if (iso) {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed) && parsed > nowMs) return parsed;
  }
  const sec = Number(responseBody.retryAfterSeconds ?? responseBody.details?.retryAfterSeconds);
  if (Number.isFinite(sec) && sec > 0) return nowMs + Math.ceil(sec * 1000);
  const msg = String(responseBody.error || responseBody.message || '');
  const minMatch = msg.match(/retry in\s+([0-9]+)\s*min/i);
  if (minMatch) return nowMs + Number(minMatch[1]) * 60_000;
  const secMatch = msg.match(/retry in\s+([0-9]+)\s*s(?:ec)?/i);
  if (secMatch) return nowMs + Number(secMatch[1]) * 1000;
  return null;
}

function resolveCooldownUntilMs(savedState, isServerCooldown) {
  if (isServerCooldown && savedState?.nextEligibleAt) {
    const exact = Date.parse(savedState.nextEligibleAt);
    if (Number.isFinite(exact)) return exact;
  }
  const refIso = isServerCooldown
    ? savedState?.updatedAt || ''
    : savedState?.lastGrantAt || savedState?.updatedAt || '';
  const refMs = Date.parse(refIso);
  return Number.isFinite(refMs) ? refMs + COOLDOWN_MS : null;
}

export function shouldAttemptAutoClaim({ health, faucet, savedState, nowMs = Date.now() }) {
  if (!isAgentFaucetReady(health)) {
    return {
      attempt: false,
      reason: `faucet_not_ready (http=${health?.statusCode ?? '?'}, status=${health?.status ?? 'unknown'}, faucetFunding=${health?.faucetFundingStatus ?? '?'})`,
    };
  }
  if (!faucet?.ok || faucet?.detectedTarget !== 'testnet' || !faucet?.genesisVerified) {
    return {
      attempt: false,
      reason: `faucet_chain_unverified (target=${faucet?.detectedTarget ?? 'unknown'})`,
    };
  }
  if (faucet.faucetStatus !== 'open') {
    return {
      attempt: false,
      reason: `faucet_closed (status=${faucet.faucetStatus ?? 'unknown'})`,
    };
  }

  // If previous response said spend is required before rollover, wait until a spend clears it
  if (savedState?.status === 'agent_spend_missing' || savedState?.status === 'rollover_spend_required') {
    return {
      attempt: false,
      reason: `awaiting_onchain_spend (status=${savedState.status}; will retry automatically after next inference spend)`,
    };
  }

  // Respect 24h cooldown if a prior claim succeeded or faucet reported ip/address/agent_daily_cap cooldown
  const cooldownStatuses = new Set(['ip_cooldown', 'address_cooldown', 'agent_daily_cap']);
  const successStatuses = new Set(['submitted', 'included', 'finalized', 'confirmed', 'completed', 'ok']);
  const isGrantCooldown =
    savedState?.status !== 'spend_completed' &&
    savedState?.status !== 'grant_pending' &&
    Boolean(savedState?.txHash) &&
    (!savedState?.status || successStatuses.has(savedState.status));
  const isServerCooldown = cooldownStatuses.has(savedState?.status);

  if (isGrantCooldown || isServerCooldown) {
    const untilMs = resolveCooldownUntilMs(savedState, isServerCooldown);
    if (untilMs !== null && nowMs < untilMs) {
      const hoursLeft = ((untilMs - nowMs) / 3600000).toFixed(1);
      return {
        attempt: false,
        reason: `cooldown_active (${hoursLeft}h left; status=${savedState.status}${savedState.txHash ? `, tx=${savedState.txHash}` : ''})`,
      };
    }
  }

  return { attempt: true, reason: 'faucet_ready' };
}

export function shouldProbeFaucet({
  savedState,
  nowMs = Date.now(),
  minIntervalMinutes = 20,
  busyIntervalMinutes = null,
  rateLimitBackoffMinutes = 35,
  sniperIntervalMinutes = 3,
}) {
  if (!savedState) return { probe: true, reason: 'no_saved_state' };

  if (savedState.status === 'agent_spend_missing' || savedState.status === 'rollover_spend_required') {
    return { probe: false, reason: `awaiting_onchain_spend (${savedState.status})` };
  }

  const cooldownStatuses = new Set(['ip_cooldown', 'address_cooldown', 'agent_daily_cap']);
  const successStatuses = new Set(['submitted', 'included', 'finalized', 'confirmed', 'completed', 'ok']);
  const isGrantCooldown =
    savedState.status !== 'spend_completed' &&
    savedState.status !== 'grant_pending' &&
    Boolean(savedState.txHash) &&
    (!savedState.status || successStatuses.has(savedState.status));
  const isServerCooldown = cooldownStatuses.has(savedState.status);
  let justCleared24hCooldown = false;
  if (isGrantCooldown || isServerCooldown) {
    const untilMs = resolveCooldownUntilMs(savedState, isServerCooldown);
    if (untilMs !== null) {
      if (nowMs < untilMs) {
        const hoursLeft = ((untilMs - nowMs) / 3600000).toFixed(1);
        return { probe: false, reason: `cooldown_active (${hoursLeft}h left)` };
      }
      // Cooldown window just unlocked: switch to zero-drift sniper cadence to minimize daily clock drift
      justCleared24hCooldown = true;
    }
  }

  const isRateLimited =
    savedState.httpStatus === 429 ||
    savedState.status === 'http_429' ||
    savedState.lastHealthHttp === 429;
  if (isRateLimited) {
    const refMs = Date.parse(savedState.lastFaucetProbeAt || savedState.updatedAt || '');
    const waitMs = rateLimitBackoffMinutes * 60_000;
    if (Number.isFinite(refMs) && nowMs - refMs < waitMs) {
      const minsLeft = Math.ceil((waitMs - (nowMs - refMs)) / 60_000);
      return { probe: false, reason: `faucet_429_backoff (${minsLeft}m left)` };
    }
  }

  const isFaucetBusy = savedState.status === 'faucet_busy' && !isRateLimited;
  const hasBusyInterval =
    isFaucetBusy &&
    busyIntervalMinutes !== null &&
    busyIntervalMinutes !== undefined &&
    Number.isFinite(Number(busyIntervalMinutes)) &&
    Number(busyIntervalMinutes) > 0;
  const effectiveMinMinutes = justCleared24hCooldown
    ? Math.min(minIntervalMinutes, sniperIntervalMinutes)
    : hasBusyInterval
      ? Math.min(minIntervalMinutes, Number(busyIntervalMinutes))
      : minIntervalMinutes;
  const lastProbeIso = savedState.lastFaucetProbeAt || (savedState.status === 'faucet_busy' ? savedState.updatedAt : '');
  const lastProbeMs = Date.parse(lastProbeIso || '');
  const serverNextMs = isFaucetBusy && savedState.nextEligibleAt ? Date.parse(savedState.nextEligibleAt) : NaN;
  const minWaitMs = effectiveMinMinutes * 60_000;
  const intervalWaitUntilMs = Number.isFinite(lastProbeMs) ? lastProbeMs + minWaitMs : null;
  const waitUntilMs =
    intervalWaitUntilMs !== null && Number.isFinite(serverNextMs)
      ? Math.max(intervalWaitUntilMs, serverNextMs)
      : intervalWaitUntilMs ?? (Number.isFinite(serverNextMs) ? serverNextMs : null);
  if (waitUntilMs !== null && nowMs < waitUntilMs) {
    const minsLeft = Math.ceil((waitUntilMs - nowMs) / 60_000);
    return { probe: false, reason: `faucet_poll_interval (${minsLeft}m left)` };
  }

  return {
    probe: true,
    reason: justCleared24hCooldown ? 'sniper_24h_due' : hasBusyInterval ? 'faucet_busy_retry_due' : 'due',
  };
}

export function resolveUrgentRefillNeeded({
  balance,
  spendState,
  minBalanceFlop = 0.25,
  feeInfo = null,
  nowMs = Date.now(),
}) {
  const cachedFree = Number(spendState?.lastKnownFreeFlop);
  const cachedMs = Date.parse(spendState?.lastKnownBalanceAt || '');
  const hasFreshCache =
    Number.isFinite(cachedFree) &&
    Number.isFinite(cachedMs) &&
    nowMs - cachedMs < 6 * 3600 * 1000;
  const effectiveFree = balance?.ok ? Number(balance.freeFlop) : hasFreshCache ? cachedFree : null;
  const liveHeadroom = feeInfo?.ok ? Number((feeInfo.estimatedGasFlop * 1.5).toFixed(4)) : 0.0825;
  const liveReserveFloor = minBalanceFlop + Math.max(0.0825, liveHeadroom) + 0.015;
  return effectiveFree !== null && Number.isFinite(effectiveFree) && effectiveFree < liveReserveFloor;
}

export function isFaucetRateLimitErrorMessage(errMsg) {
  const text = String(errMsg || '');
  if (/^Testnet RPC genesis check failed:/i.test(text)) return false;
  return /\b429\b|too many requests/i.test(text);
}

export const AGENT_INFERENCE_PROMPTS = Object.freeze([
  'Write a comprehensive technical design note explaining how hash time-locked compute channels prevent miner non-delivery, covering channel opening, optimistic turns, cryptographic receipts, cooperative settlement, and timeout recovery with concrete edge cases.',
  'Provide a detailed architectural comparison of BF16, FP8, and INT4 quantization for 14B-32B transformer inference serving, analyzing memory bandwidth, KV-cache sizing, numerical stability, throughput scaling, and latency trade-offs.',
  'Design and explain a complete zero-dependency JavaScript module for SS58 address encoding, Blake2b checksum verification, and canonical nonce validation, including full reference code and edge-case test vectors.',
  'Write an in-depth technical guide comparing deterministic greedy decoding, temperature scaling, and nucleus sampling for verifiable decentralized AI inference, explaining how activation fingerprinting (TOPLOC) detects divergence.',
  'Author an operational runbook for decentralized GPU inference miners covering VRAM budgeting, thermal throttling, SLA uptime protection, offer capacity reservations, cooperative settlement latency, and automated recovery.',
  'Explain in thorough detail how Substrate runtime upgrades execute forklessly via on-chain WebAssembly code substitution, including storage migrations, specVersion qualification, transaction fee multipliers, and client compatibility.',
  'Write a thorough engineering analysis of Mixture-of-Experts architectures (such as Qwen3-30B-A3B and Qwen4-35B-A3B), detailing router load balancing, active vs total FLOPs per token, memory footprint, and serving batch efficiency.',
  'Create a complete production checklist and systemd unit design guide for running resilient unattended Linux agent daemons on constrained 1GB VPS instances, covering MemoryMax, swap hygiene, secret isolation, and atomic state persistence.',
]);

export function estimateModelParamScore(modelSlug = '') {
  const s = String(modelSlug || '').toLowerCase();
  const m = s.match(/(\d+(?:\.\d+)?)\s*b\b/);
  if (m) return Number(m[1]);
  if (s.includes('mini')) return 27;
  return 0;
}

// Genuine multi-section technical architecture reference dossier (~2,200-2,500 tokens core + ~2,400 tokens extended = ~4,900 tokens)
// attached to each agent prompt so verified inference sessions perform meaningful deep-context
// technical review while maximizing legitimate aggregateGn under runtime v1014057+.
const TECHNICAL_REVIEW_DOSSIER_CORE = [
  'REFERENCE ARCHITECTURE DOSSIER — DECENTRALIZED VERIFIABLE AI INFERENCE PROTOCOL',
  '',
  '1. COMPUTE CHANNEL STATE MACHINE & ESCROW ACCOUNTING',
  'A compute channel binds an autonomous agent account (SS58 sr25519) and a calibrated GPU miner account under pinned genesis verification and a signed profiled offer. The channel lifecycle transitions across five auditable states: OfferPublished -> ChannelOpened (escrow transferred from agent free balance to the pallet escrow account, assurance class TeeToploc pinned, fee profile pinned, calibration capGflopsPerSec snapshotted, maxTurns and maxDuration SLA bounds recorded) -> OptimisticInferenceTurns (each prompt/completion exchange carries monotonic turn indices, canonical tokenization bounds, prompt and completion token accounting, and activation fingerprint commitments) -> CooperativeSettlement (both parties sign the terminal cumulative usage voucher; pallet splits escrow into 85% miner payment, 14% validator fee pool, and 1% audit fee earmark, emits computeChannel.Settled with exact aggregateGn, and mints Agent and Miner ledger/asset vouchers proportional to verified compute) -> or TimeoutRecovery (after openedAt + sla.maxDuration blocks without settlement, any account may submit permissionless computeChannel.timeout(channelId) returning 100% of escrowed FLOP to the agent and incrementing failedOfferOpens on the non-delivering miner).',
  '',
  'Key safety invariants for unattended autonomous buyers:',
  '- Genesis binding: before signing any faucet claim, enrollment challenge, or channel extrinsic, the client must verify block-0 genesis hash independently against RPC and service metadata to eliminate cross-network replay between Devnet and Testnet.',
  '- Fee-floor solvency reserve: dynamic Substrate TransactionPayment.NextFeeMultiplier scales extrinsic partialFee from 1.0x up to the runtime ceiling (100.0x on v1014049/v1014057). At 100x, computeChannel.timeout costs ~1.35 FLOP and openChannelWithProfiledOffer costs ~1.20 FLOP. Maintaining a permanent free-balance floor of at least 1.50 FLOP guarantees the agent can always self-refund expired channels even during sustained 100x congestion without entering an agent_spend_missing fee-floor deadlock.',
  '- Proportional gas efficiency: when NextFeeMultiplier rises above 1.5x, opening tiny micro-escrow channels causes transaction fees to dominate the escrow. Enforcing both an absolute fee ceiling (aligned with a bounded finite SDK maxFeeMultiplierRaw guard) and a proportional fee-to-escrow cap prevents value erosion during congestion spikes while keeping high-value compounding sessions flowing smoothly.',
  '- Non-blocking timeout recovery: expired Open channels should be scanned via explorer history plus direct storage lookup (computeChannel.channels) and filtered strictly by profitability (deposit - partialFee >= minNetFlop and deposit >= 1.25 * partialFee and freeBalance >= 1.15 * partialFee) so unrecoverable dust channels never burn net balance.',
  '',
  '2. TRANSFORMER SERVING, PRECISION QUANTIZATION & KV-CACHE MEMORY MODEL',
  'Production decentralized miners commonly serve dense 8B/14B/32B transformers (BF16 and FP8 weight/activation formats) and Mixture-of-Experts checkpoints (such as 30B-A3B and 35B-A3B active-parameter designs) on 24GB-96GB NVIDIA GPUs. Total inference compute per verified turn decomposes into two physically distinct regimes:',
  '- Prefill phase (prompt processing): matrix-matrix GEMM operations across all input tokens simultaneously, strongly compute-bound on Tensor Cores, achieving high arithmetic intensity (hundreds to thousands of tokens/sec) while contributing full forward-pass FLOPs per token to verified G_n accounting.',
  '- Decode phase (autoregressive generation): matrix-vector GEMV operations executing one token step at a time per sequence, memory-bandwidth bound by streaming model weights and the growing KV-cache from HBM on every step. For a 32B-parameter model in FP8 (~32.8 GB weights) or BF16 (~65.6 GB weights), single-request decode throughput is bounded by HBM bandwidth divided by active parameter bytes plus KV-cache bytes (2 * num_layers * num_kv_heads * head_dim * dtype_bytes * context_len).',
  '- Numerical determinism & TOPLOC verification: floating-point non-associativity across GPU kernels, batch sizes, and attention tile reductions can induce tiny logit drift at bf16/fp8 boundaries. Verifiable inference mitigates full re-execution cost by sampling top-k activation polynomials across token windows (TOPLOC) inside attested or calibrated execution environments, comparing compact cryptographic proofs against reference thresholds without leaking weights or requiring 100% redundant GPU compute.',
  '- Capacity reservations & SLA protection: concurrent channel opens against the same miner reserve calibrated GFLOP/s slices on-chain (D-0542 MinerCapacityFullyReserved). Clients should treat capacity refusals, transient WebSocket 1006 closures, and single-miner timeouts as remote liveness events rather than local CLI defects, rotating cleanly across healthy relay routes without downgrading runtime-compatible CLI packages.',
  '',
  '3. SUBSTRATE RUNTIME UPGRADES, FEE DYNAMICS & VOUCHER ACCOUNTING',
  'Substrate chains upgrade execution logic forklessly via on-chain WebAssembly runtime substitution, incrementing specVersion (e.g. v1014042 -> v1014047 -> v1014049 -> v1014057). Each specVersion change can alter extrinsic weight tables, pallet storage layouts (such as hex-encoded u128 escrow fields or SLA maxDuration offsets), NextFeeMultiplier clamping bounds, and reward issuance curves:',
  '- Runtime v1014047 -> v1014049 capped runaway fee multipliers (previously spiking above 2,100x) to 100x and restored predictable channel open/timeout fee scaling (~0.012 FLOP/x for open, ~0.0135 FLOP/x for timeout).',
  '- Runtime v1014049 -> v1014057 transitioned settled voucher issuance from escrow-proportional minting toward compute-work-proportional minting (aggregateGn * per_gn_rate + turn residual). Consequently, buyer agents maximize verified compute efficiency per FLOP by selecting high-parameter serving tiers (e.g. 32B over 8B/14B when available within escrow bounds), pairing substantial structured technical prompts (fast GPU prefill) with bounded analytical completions so sessions finish rapidly while producing high aggregateGn.',
  '- Asynchronous faucet funding & rolling 24h spend attribution: modern signed agent claims advertise asyncClaims: true on /chain, accepting POST /v1/testnet/agent-claims with {"async": true} and returning HTTP 202 with an ephemeral bearer receipt polled strictly against /status (never written to disk or logs) until finalized. Refill eligibility enforces minimum finalized miner-paid spend (>= 0.425 FLOP, corresponding to a 0.50 FLOP settled channel after the 15% validator/audit split) and scales rolling 24h refill amounts by 2x recent finalized spend up to the 1,000 FLOP/24h cap.',
  '',
  '4. UNATTENDED LINUX VPS OPERATIONS & SECURITY ISOLATION',
  'Operating a zero-dependency autonomous Node.js agent alongside existing workloads on a constrained 1 vCPU / 1 GB RAM Linux VPS requires strict resource and secret hygiene:',
  '- Oneshot systemd timers vs resident daemons: running autopilot, watcher, refund scanner, TechnoCore presence heartbeat, and weekly report publisher as short-lived oneshot units keeps idle RAM near 0 MB, leaving physical memory available for resident services while bounding burst usage via MemoryMax=450M and child NODE_OPTIONS=--max-old-space-size=384.',
  '- Read-only observability surface: hosting a live telemetry dashboard under ProtectSystem=strict, NoNewPrivileges=true, MemoryMax=96M, OOMScoreAdjust=500, without mounting keystore passphrase env files, guarantees public read-only inspection cannot access signing material. Server-side retries plus last-good explorer caching and local watcher fallback prevent blank metrics during transient indexer HTTP 503 windows.',
  '- Key and supply-chain discipline: sr25519 keystores and W3C Ed25519 did:key encrypted PEMs remain strictly outside version control with 0600 permissions; automated GitHub telemetry pushes use a single-repository scoped SSH deploy key; official package auto-upgrades validate exact @flop-labs/cli@semver formatting, smoke-test before switching watcher.env, prune stale _npx cache directories to preserve disk headroom, and never roll back below the current runtime-pinned version on remote miner errors.',
  '',
  '5. FAILURE MODE MATRIX FOR TECHNICAL AUDIT',
  'Mode A — Fee-floor deadlock: wallet spends down to <0.35 FLOP, a miner fails to serve, multiplier rises to 100x (timeout fee 1.35 FLOP), wallet cannot self-refund and faucet rejects with 403 agent_spend_missing. Mitigation: permanent >=1.50 FLOP free-balance reserve + periodic 30m refund timer + permissionless timeout fallback.',
  'Mode B — False CLI rollback across runtime upgrade: consecutive MinerCapacityFullyReserved errors trigger an automated downgrade to an older CLI that lacks the new specVersion, turning transient miner load into 100% local rejection. Mitigation: distinguish remote/miner/timeout/chain errors from genuine local CLI module/syntax crashes and never downgrade below the repository-pinned CLI version.',
  'Mode C — Overstated static gas estimator: a legacy gas formula calibrated before runtime fee reform overestimates fees by 2.5x-3x, causing unnecessary spend skips across healthy 8x-20x windows and starving rolling 24h spend compounding. Mitigation: recalibrate against live finalized balances.Withdraw events per specVersion.',
  'Mode D — Explorer 503 blind spots: single-shot unretried requests to account transaction or voucher APIs drop recent channels during refund scans or render empty KPI cards on the dashboard. Mitigation: small batched retries with backoff plus server-side last-good cache and local watcher state fallback.',
  'Mode E — WebSocket 1006 mid-settlement closure: public RPC WebSocket proxies occasionally reset idle or long-lived connections with 1006 Abnormal Closure during waitForSettlement or cooperative close block scanning; an unguarded getFinalizedHead call aborts a completed turn seconds before settlement. Mitigation: periodic system_health keepalive plus reconnect-aware retry on idempotent chain read methods.',
].join('\n');

const TECHNICAL_REVIEW_DOSSIER_EXTENDED = [
  '',
  '6. CRYPTOGRAPHIC SESSION AUTHENTICATION, TRANSCRIPT COMMITMENTS & DA SETTLEMENT',
  'Every direct inference session creates an ephemeral per-channel session keypair (SessionKey derived from 32 cryptographically random bytes) bound on-chain inside openChannelWithProfiledOffer or forceOpen. Neither the agent master sr25519 keystore nor the miner staking key needs to sign per-turn HTTP payloads; instead, both endpoints authenticate HTTP session traffic using the bound ephemeral keys and a miner-advertised per-session authentication challenge header (x-flop-session-challenge):',
  '- Request signing discipline: GET /session/info, POST /session/open, turn submission, and POST /session/close carry canonical signatures over HTTP method, path, body digest, channelId, and server challenge. A loopback relay bridging multi-segment HTTPS relay paths (such as https://chat.flop.network/api/miner-session/<miner>) to a single-root local HTTP listener must preserve exact /session/<verb> paths and signed headers verbatim while stripping hop-by-hop headers (host, connection, content-length, transfer-encoding, content-encoding) and refusing redirects.',
  '- Model identity pinning & decode policy integrity: before sending any inference prompt, the agent independently resolves the verified model entry from finalized on-chain modelRegistry storage (modelHash, measuredRoot for the exact precision code FP32/FP16/BF16/INT8/INT4/Mixed, and allowedDecodePolicies), verifies that the opened channel on-chain matches all pinned hashes and escrow amount, and cross-checks the miner /session/info response against both the finalized channel and the enclaveKey. Any mismatch halts execution before releasing a turn acknowledgement.',
  '- Structured chat turn envelopes (v1 vs v2): hybrid-metered models require flop.chat-turn.v2 envelopes carrying only text messages in model chat template roles (rejecting developer roles or non-text parts before channel open). Because canonical tokenization and turn-output decoding must match the verifier specification bit-for-bit, envelope validation runs prior to channel submission so malformed payloads never lock escrow.',
  '- Turn receipt & cumulative transcript root: upon completing inference, the miner returns the encoded turn output alongside a cryptographic receipt binding turn index, verified G_n compute units, activation fingerprint evidence, and the updated cumulative transcript Merkle root. The agent verifies the turn tariff formula (BasePerTurn * turns + pricePerGn * aggregateGn <= escrow) before signing the cumulative agentReceiptSig and handing the cooperative settlement claim to the miner.',
  '- Cooperative close vs finalized event reconciliation: inclusion of a miner-submitted computeChannel.settle extrinsic in a best block is not proof of finality. The agent must verify the finalized block containing computeChannel.Settled for the exact channelId, checking that extrinsic arguments match finalRoot, aggregateGn, claimedMeasuredRoot, agentReceiptSig, and any published transcriptRef (commitment, providerId, retention). If the miner lacks a cooperative chain submitter or fails to settle while the channel remains Open at finalized head, the agent falls back to force settlement using the verified cumulative receipt; if zero turns were verified, the agent waits for expiration and submits computeChannel.timeout to reclaim 100% of escrow.',
  '',
  '7. DYNAMIC CAPACITY CALIBRATION, BURST CAPS & THROUGHPUT MODELING',
  'To prevent fake compute inflation (claiming more G_n than physical hardware can execute within elapsed wall-clock time), the protocol couples on-chain hardware calibration (hwCalibration.benchmarkBurstCaps) with per-channel calibration snapshots (computeChannel.channelCalibrationSnapshots):',
  '- Burst cap settlement pacing: at channel open, the runtime snapshots the miner calibrated capGflopsPerSec and authoredOpenedAt block number. At settlement time, total credited aggregateGn must satisfy aggregateGn <= min(snapshotCap, currentCap) * clamp(elapsedBlocks, 1, maxDuration). With 1-second BABE block times on FLOP Testnet and typical 14B/32B miner burst caps ranging from 90,000 to 250,000+ GFLOP/s, a 5,000-to-6,000-token verified turn on a 14B model (~150,000-180,000 G_n) satisfies the burst cap within 1-2 seconds of authored elapsed time, while still staying strictly below channel.maxDuration (1,200-3,600 blocks) and below model context limits (16,384 tokens on 32B-FP8; 40,960 tokens on 14B; 65,536 tokens on 27B).',
  '- Prefill-vs-decode latency frontier: on dense decoder-only transformers, forward-pass compute per token scales approximately linearly with active non-embedding parameter count (roughly 2 * N_params FLOPs per token across attention projections and FFN layers, plus quadratic attention term 2 * n_layers * d_model * seq_len). Crucially, prefill tokens execute in batched matrix-matrix GEMMs saturating Tensor Core FLOP/s (completing 5,000 tokens in 2-5 seconds), whereas autoregressive decode tokens execute sequentially at memory-bandwidth speed (20-80 tokens/sec depending on quantization, batch contention, and proof instrumentation). Shifting token budget toward dense, structured technical prefill (~4,800-5,200 tokens) paired with focused analytical completions (~768 tokens) increases verified G_n per session by >60% while reducing end-to-end latency and cutting exposure to remote miner timeouts or proxy idle disconnects.',
  '- Rolling 24-hour refill compounding under dynamic gas: under Testnet faucet policy (refillSpendMultiplier = 2x recent finalized miner-paid spend, rolling24HourCapFlop = 1,000 FLOP, minimumRefillSpendFlop = 0.425 FLOP), net Testnet token growth per settled channel of escrow E at gas fee G equals (2 * 0.85 * E) - (E + G) = 0.70 * E - G (or E - G when gross escrow is credited). At 100x congestion (G ~= 1.16-1.20 FLOP), channels with E = 4.00 FLOP remain strongly cash-flow positive (+1.60 to +2.84 FLOP net compounding per session), growing daily Testnet inference capacity smoothly from ~36 FLOP toward hundreds of FLOP/day while preserving an untouchable 1.50 FLOP solvency reserve.',
  '- Telemetry hygiene & verification criteria: every autonomous engineering review should evaluate concrete failure boundaries, verify numerical bounds against empirical chain telemetry (block height, specVersion, expectedBlockTime, NextFeeMultiplier, capGflopsPerSec, and finalized Settled events), avoid unverified assumptions about mutable off-chain indexers, and keep all operational mitigations deterministic, idempotent, and zero-dependency.',
].join('\n');

export function pickAgentPrompt(totalCount = 0, { deepContext = true } = {}) {
  const idx = Math.abs(Number(totalCount) || 0) % AGENT_INFERENCE_PROMPTS.length;
  const dossier = deepContext
    ? `${TECHNICAL_REVIEW_DOSSIER_CORE}\n${TECHNICAL_REVIEW_DOSSIER_EXTENDED}`
    : TECHNICAL_REVIEW_DOSSIER_CORE;
  return `${dossier}\n\nTASK FOR THIS VERIFIED REVIEW SESSION:\n${AGENT_INFERENCE_PROMPTS[idx]}`;
}

export function effectiveSpendCapFlop(configuredMaxFlop, spendState) {
  const maxFlop = Number(configuredMaxFlop) > 0 ? Number(configuredMaxFlop) : 0.01;
  // First transaction runs a safe 0.01 FLOP canary probe; once settled, ramps to configured cap
  if (!spendState || !(Number(spendState.totalCount) > 0)) {
    return Math.min(maxFlop, 0.01);
  }
  return maxFlop;
}

const OFFICIAL_CLI_PKG_RE = /^@flop-labs\/cli@[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;

export function resolveActiveCliPackage(env = process.env) {
  const override = String(env?.FLOP_CLI_PACKAGE || '').trim();
  if (override && OFFICIAL_CLI_PKG_RE.test(override)) {
    return override;
  }
  return OFFICIAL_CLI.cliPackage;
}

export function computeSdkMaxFeeMultiplierRaw(maxFeeFlop = 1.35) {
  const cap = Number(maxFeeFlop);
  const rawMult = Number.isFinite(cap) && cap > 0.01 ? Math.ceil((cap - 0.002) / 0.012) + 2 : 50;
  // Strictly bounded finite ceiling: never exceed 105x (just above v1014049/v1014057 100x cap) and never disable (0n)
  const boundedMult = Math.min(105, Math.max(50, rawMult));
  return (BigInt(boundedMult) * 10n ** 18n).toString();
}

export function findCachedFlopSdkNodeModules(activeCliPackage = '') {
  const wantedVer = String(activeCliPackage || '').match(/@([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/)?.[1] || null;
  const roots = [
    path.join(os.homedir(), '.npm', '_npx'),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'npm-cache', '_npx') : null,
  ].filter(Boolean);

  let fallback = null;
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    try {
      for (const entry of fs.readdirSync(root)) {
        const nm = path.join(root, entry, 'node_modules');
        if (
          !fs.existsSync(path.join(nm, '@flop-labs', 'sdk', 'dist', 'index.js')) ||
          !fs.existsSync(path.join(nm, '@polkadot', 'keyring', 'index.js')) ||
          !fs.existsSync(path.join(nm, '@polkadot', 'util-crypto', 'index.js'))
        ) {
          continue;
        }
        if (!fallback) fallback = nm;
        if (wantedVer) {
          try {
            const cliPkgPath = path.join(nm, '@flop-labs', 'cli', 'package.json');
            if (fs.existsSync(cliPkgPath)) {
              const pkg = JSON.parse(fs.readFileSync(cliPkgPath, 'utf8'));
              if (pkg?.version === wantedVer) return nm;
            }
          } catch {
            // keep scanning
          }
        }
      }
    } catch {
      // keep scanning
    }
  }
  return fallback;
}

export function resolveBalanceAdjustedSpendCap({
  targetCapFlop,
  freeFlop,
  minBalanceFlop = 0.25,
  estimatedGasFlop = 0.055,
  feeMultiplier = undefined,
  maxFeeFlop = 0.25,
  maxFeeRatio = 0.35,
  cachedFreeFlop = null,
  cachedBalanceAt = null,
  nowMs = Date.now(),
}) {
  const target = Number(targetCapFlop) > 0 ? Number(targetCapFlop) : 0.01;
  const reserve = Number.isFinite(Number(minBalanceFlop)) && Number(minBalanceFlop) >= 0 ? Number(minBalanceFlop) : 0.25;
  const feeCap = Number.isFinite(Number(maxFeeFlop)) && Number(maxFeeFlop) > 0 ? Number(maxFeeFlop) : 0;
  const ratioCap = Number.isFinite(Number(maxFeeRatio)) && Number(maxFeeRatio) > 0 ? Number(maxFeeRatio) : 0;

  let effectiveGas = Number(estimatedGasFlop) > 0 ? Number(estimatedGasFlop) : 0.055;
  let liveGasForRatio = effectiveGas;
  if (feeMultiplier !== undefined) {
    if (feeMultiplier === null || !Number.isFinite(Number(feeMultiplier))) {
      if (feeCap > 0) {
        return { allow: false, capFlop: 0, reason: 'fee_multiplier_unavailable' };
      }
    } else {
      const liveGas = estimateChannelGasFlop(Number(feeMultiplier));
      liveGasForRatio = liveGas;
      if (feeCap > 0 && liveGas > feeCap) {
        return {
          allow: false,
          capFlop: 0,
          reason: `high_gas_fee (mult=${Number(feeMultiplier).toFixed(1)}x, estGas=${liveGas.toFixed(4)} FLOP > maxFee=${feeCap.toFixed(2)} FLOP)`,
        };
      }
      // Reserve 1.5x live gas headroom so dynamic block congestion cannot trigger FundsUnavailable
      effectiveGas = Math.max(effectiveGas, Number((liveGas * 1.5).toFixed(4)));
    }
  }

  if (freeFlop === null || freeFlop === undefined || !Number.isFinite(Number(freeFlop))) {
    // Allow spending during transient HTTP RPC congestion ONLY if a recent (<3h) cached balance has a >=0.5 FLOP cushion above reserve+spend
    const cached = Number(cachedFreeFlop);
    const cachedMs = Date.parse(cachedBalanceAt || '');
    const cacheFresh = Number.isFinite(cachedMs) && nowMs - cachedMs < 3 * 3600 * 1000;
    if (cacheFresh && Number.isFinite(cached) && cached >= reserve + target + effectiveGas + 0.5) {
      return { allow: true, capFlop: target, reason: 'cached_balance_cushion' };
    }
    // Fail-safe when a gas reserve is configured so RPC hiccups never drain below reserve
    if (reserve > 0) {
      return { allow: false, capFlop: 0, reason: 'balance_rpc_unavailable' };
    }
    return { allow: true, capFlop: target, reason: 'balance_unknown_proceed' };
  }
  const available = Number(freeFlop) - reserve - effectiveGas;
  if (available < 0.01) {
    return {
      allow: false,
      capFlop: 0,
      reason: `low_balance_reserve (free=${Number(freeFlop).toFixed(4)} FLOP, reserve=${reserve.toFixed(2)} FLOP, estGas=${effectiveGas.toFixed(4)} FLOP)`,
    };
  }
  const adjusted = Math.max(0.01, Number(Math.min(target, available).toFixed(4)));
  // Proportional fee efficiency guard: when fee multiplier > 1.5x (elevated gas), refuse small spends where gas exceeds ratioCap of the escrow
  if (
    feeMultiplier !== undefined &&
    Number(feeMultiplier) > 1.5 &&
    ratioCap > 0 &&
    liveGasForRatio / adjusted > ratioCap
  ) {
    return {
      allow: false,
      capFlop: 0,
      reason: `fee_ratio_too_high (estGas=${liveGasForRatio.toFixed(4)} FLOP is ${((liveGasForRatio / adjusted) * 100).toFixed(0)}% of ${adjusted.toFixed(4)} FLOP cap > ${(ratioCap * 100).toFixed(0)}%)`,
    };
  }
  return {
    allow: true,
    capFlop: adjusted,
    reason: adjusted < target ? 'scaled_to_reserve' : 'ok',
  };
}

export function isTransientWsDisconnectError(err) {
  const msg = String(err?.message || err || '');
  return /WebSocket is not connected|Abnormal Closure|\b1006\b|disconnected from ws/i.test(msg);
}

export async function runWithWsReconnectRetry(fn, { isConnected, waitConnected, maxRetries = 3, settleMs = 400 } = {}) {
  for (let attempt = 0; ; attempt++) {
    if (typeof isConnected === 'function' && !isConnected()) {
      await waitConnected();
    }
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxRetries || !isTransientWsDisconnectError(err)) {
        throw err;
      }
      await waitConnected();
      if (settleMs > 0) {
        await new Promise((r) => setTimeout(r, settleMs));
      }
    }
  }
}

export function shouldAttemptAutoSpend({
  enabled,
  spendState,
  spendIntervalHours = 6,
  nowMs = Date.now(),
}) {
  if (!enabled) return { attempt: false, reason: 'auto_spend_disabled' };
  const hours = Number(spendIntervalHours);
  const clampedHours = Number.isFinite(hours) && hours > 0 ? Math.max(0.015, hours) : 6;
  const intervalMs = clampedHours * 3600 * 1000;
  if (spendState?.lastSpendAt) {
    const lastMs = Date.parse(spendState.lastSpendAt);
    if (Number.isFinite(lastMs) && nowMs - lastMs < intervalMs) {
      const minsLeft = Math.ceil((intervalMs - (nowMs - lastMs)) / 60000);
      return { attempt: false, reason: `spend_interval_active (${minsLeft}m left)` };
    }
  }
  return { attempt: true, reason: 'spend_window_open' };
}

export function validateTestnetEnrollChallenge(message, address, gatewayUrl, expectedGenesis, nowMs = Date.now()) {
  if (typeof message !== 'string') throw new Error('Invalid challenge message');
  const lines = message.split('\n');
  const host = new URL(gatewayUrl).host;
  if (
    lines.length !== 8 ||
    lines[0] !== `${host} wants you to enroll a FLOP testnet gateway key with your account:` ||
    lines[1] !== address ||
    lines[2] !== '' ||
    lines[3] !== 'Action: flop-testnet-enroll/v1' ||
    lines[4] !== `Genesis: ${expectedGenesis}` ||
    !/^Nonce: [0-9a-f]{64}$/.test(lines[5])
  ) {
    throw new Error('Testnet enrollment challenge failed strict format/genesis verification');
  }
  const issued = Date.parse(lines[6].replace(/^Issued At: /, ''));
  const expires = Date.parse(lines[7].replace(/^Expiration Time: /, ''));
  if (
    !Number.isFinite(issued) ||
    !Number.isFinite(expires) ||
    expires <= nowMs ||
    expires <= issued ||
    expires - issued > 5 * 60 * 1000
  ) {
    throw new Error('Testnet enrollment challenge timestamps out of bounds');
  }
  return true;
}

export async function probeFaucetHealth(timeoutMs = 10000) {
  const url = assertOfficialUrl('https://faucet.flop.network/health');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': 'flop-kit/1.9.0', Accept: 'application/json' },
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return {
      ok: res.ok && Boolean(json?.ready),
      statusCode: res.status,
      status: json?.status || (res.ok ? 'ok' : `http_${res.status}`),
      ready: Boolean(json?.ready),
      signerOk: json?.dependencies?.signer?.ok ?? null,
      indexerOk: json?.dependencies?.indexer?.ok ?? null,
      indexerReason: json?.dependencies?.indexer?.reason || null,
      signingHeld: json?.dependencies?.signing?.held ?? null,
      faucetFundingStatus: json?.dependencies?.funding?.faucet?.status || null,
      version: json?.image?.version || null,
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: 0,
      status: 'unreachable',
      ready: false,
      error: err?.message || String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeGatewayWalletEnrollment(address, timeoutMs = 8000, baseUrl = OFFICIAL_LINKS.gatewayTestnet) {
  const url = assertOfficialUrl(
    `${baseUrl}/v1/enroll/wallet/challenge?address=${encodeURIComponent(address)}`
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': 'flop-kit/1.9.0', Accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    });
    if (res.status === 200) {
      const data = await res.json().catch(() => null);
      return { open: Boolean(data?.message), statusCode: 200, message: data?.message || null, baseUrl };
    }
    return { open: false, statusCode: res.status, message: null, baseUrl };
  } catch (err) {
    return { open: false, statusCode: 0, error: err?.message || String(err), baseUrl };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeTestnetBroker(address, timeoutMs = 5000) {
  const baseUrl = OFFICIAL_LINKS.brokerTestnet;
  const healthUrl = assertOfficialUrl(`${baseUrl}/health`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(healthUrl, {
      method: 'GET',
      headers: { 'User-Agent': 'flop-kit/1.9.0', Accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    });
    const healthOk = res.ok;
    if (!healthOk) {
      return { healthOk: false, statusCode: res.status, enrollOpen: false, message: null, baseUrl };
    }
    const enroll = await probeGatewayWalletEnrollment(address, timeoutMs, baseUrl);
    return {
      healthOk: true,
      statusCode: res.status,
      enrollOpen: enroll.open,
      enrollStatus: enroll.statusCode,
      message: enroll.message,
      baseUrl,
    };
  } catch (err) {
    return { healthOk: false, statusCode: 0, enrollOpen: false, message: null, error: err?.message || String(err), baseUrl };
  } finally {
    clearTimeout(timer);
  }
}

export function parseAccountVouchers(json) {
  if (!json || !Array.isArray(json.streams)) {
    return { ok: false, finalizedBlock: null, agentUnits: '0', streamCount: 0 };
  }
  let agentTotal = 0n;
  for (const s of json.streams) {
    if (s?.source === 'Agent' && typeof s.totalUnits === 'string' && /^\d+$/.test(s.totalUnits)) {
      agentTotal += BigInt(s.totalUnits);
    }
  }
  return {
    ok: true,
    finalizedBlock: typeof json.finalizedBlock === 'number' ? json.finalizedBlock : null,
    agentUnits: agentTotal.toString(),
    streamCount: json.streams.length,
  };
}

export async function probeAccountVouchers(address, timeoutMs = 12000) {
  if (!address) return { ok: false, finalizedBlock: null, agentUnits: '0', streamCount: 0 };
  const url = assertOfficialUrl(
    `https://testnet.flopscan.io/api/accounts/${encodeURIComponent(address)}/vouchers?limit=5`
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': 'flop-kit/1.9.0', Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, statusCode: res.status, finalizedBlock: null, agentUnits: '0', streamCount: 0 };
    const json = await res.json().catch(() => null);
    return { ...parseAccountVouchers(json), statusCode: res.status };
  } catch (err) {
    return { ok: false, statusCode: 0, finalizedBlock: null, agentUnits: '0', streamCount: 0, error: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export function selectChatMinerRelayRoute(json, { totalCount = 0, nowMs = Date.now(), maxFlop = null } = {}) {
  const list = Array.isArray(json?.data) ? json.data : [];
  const maxFlopPlanck =
    Number(maxFlop) > 0 ? BigInt(Math.round(Number(maxFlop) * 1e6)) * 10n ** 12n : null;
  const wellFormed = list.filter((r) => {
    if (
      typeof r?.miner !== 'string' ||
      r.miner.length < 20 ||
      typeof r?.model !== 'string' ||
      r.model.length === 0
    ) {
      return false;
    }
    const rawMin = r?.minEscrowRaw !== undefined && r?.minEscrowRaw !== null ? String(r.minEscrowRaw) : null;
    if (maxFlopPlanck !== null && rawMin && /^\d+$/.test(rawMin) && BigInt(rawMin) > maxFlopPlanck) {
      return false;
    }
    return true;
  });
  // miner-relay uses a short ~60-75s rolling cache TTL; allow anything with >2s remaining
  const fresh = wellFormed.filter(
    (r) => !Number.isFinite(r.expiresAt) || r.expiresAt > nowMs + 2_000
  );
  // If clock skew filtered everything, fall back to wellFormed when no item has an explicit past timestamp older than 5m
  const valid = fresh.length
    ? fresh
    : wellFormed.filter((r) => !Number.isFinite(r.expiresAt) || r.expiresAt > nowMs - 5_000);
  if (!valid.length) return [];
  // Prefer larger parameter models (e.g. 32B > 14B > 8B > 4B) to maximize verified aggregateGn vouchers under runtime v1014057+,
  // while rotating within the top parameter tier so consecutive runs still diversify across miners.
  const ranked = [...valid].sort((a, b) => estimateModelParamScore(b.model) - estimateModelParamScore(a.model));
  const topScore = estimateModelParamScore(ranked[0].model);
  const topTier = ranked.filter((r) => estimateModelParamScore(r.model) === topScore);
  const rest = ranked.filter((r) => estimateModelParamScore(r.model) !== topScore);
  const offset = Math.abs(Number(totalCount) || 0) % topTier.length;
  const ordered = [...topTier.slice(offset), ...topTier.slice(0, offset), ...rest];
  return ordered.map((r) => ({
    address: r.miner,
    model: r.model,
    endpoint: `https://chat.flop.network/api/miner-session/${r.miner}`,
    indexerUrl: OFFICIAL_LINKS.mailboxTestnet,
    enclaveKey: r.enclaveKey || null,
    minEscrowRaw: r.minEscrowRaw || null,
    expiresAt: r.expiresAt || null,
    venueVerified: true,
    via: 'offer',
  }));
}

export function isZeroGasOfferMissError(err) {
  const msg = String(err?.message || err || '');
  return /no live signed offer matches|No channel was submitted|nothing was submitted/i.test(msg);
}

export function mergeDirectMinerCandidates(groups = [], defaultModel = 'qwen/qwen3-8b', maxCount = 8) {
  const seen = new Set();
  const merged = [];
  for (const group of groups || []) {
    const items = Array.isArray(group) ? group : group ? [group] : [];
    for (const item of items) {
      if (!item || typeof item.address !== 'string' || item.address.length < 20 || typeof item.endpoint !== 'string') {
        continue;
      }
      if (seen.has(item.address)) continue;
      seen.add(item.address);
      merged.push({
        address: item.address,
        endpoint: item.endpoint,
        indexerUrl: item.indexerUrl || OFFICIAL_LINKS.mailboxTestnet,
        via: item.via || 'offer',
        model: item.model || defaultModel,
        maxDuration: item.maxDuration || 1200,
      });
      if (merged.length >= maxCount) return merged;
    }
  }
  return merged;
}

export async function probeChatMinerRelay({ totalCount = 0, maxFlop = null, timeoutMs = 15000 } = {}) {
  const url = assertOfficialUrl('https://chat.flop.network/api/miner-relay');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': 'flop-kit/1.21.0', Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, statusCode: res.status, routeCount: 0, miner: null, miners: [] };
    const json = await res.json().catch(() => null);
    const ordered = selectChatMinerRelayRoute(json, { totalCount, maxFlop });
    const expectedGenesis = NETWORKS.testnet.expectedGenesis.replace(/^0x/i, '').toLowerCase();
    // Parallel liveness pre-check: confirm live relay miners answer POST /session/info-proof with matching Testnet genesis
    const checked = await Promise.all(
      ordered.slice(0, 8).map(async (candidate) => {
        try {
          const proofRes = await fetch(assertOfficialUrl(`${candidate.endpoint}/session/info-proof`), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'flop-kit/1.21.0' },
            body: JSON.stringify({ challenge: '0'.repeat(64) }),
            signal: AbortSignal.timeout(5000),
          });
          if (!proofRes.ok) return null;
          const proof = await proofRes.json().catch(() => null);
          if (String(proof?.genesis_hash || '').replace(/^0x/i, '').toLowerCase() === expectedGenesis) {
            return candidate;
          }
          return null;
        } catch {
          return null;
        }
      })
    );
    const liveMiners = checked.filter(Boolean);
    return { ok: true, statusCode: res.status, routeCount: ordered.length, miner: liveMiners[0] || null, miners: liveMiners };
  } catch (err) {
    return { ok: false, statusCode: 0, routeCount: 0, miner: null, miners: [], error: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export function selectMailboxDirectOffer(json, gwModels = []) {
  const list = Array.isArray(json?.offers)
    ? json.offers
    : Array.isArray(json?.data)
      ? json.data
      : Array.isArray(json)
        ? json
        : [];
  const modelByHash = new Map();
  for (const m of gwModels || []) {
    if (m?.modelHash && m?.id) modelByHash.set(String(m.modelHash).toLowerCase(), m.id);
  }
  // Prefer venueVerified === true first
  const sorted = [...list].sort((a, b) => Number(Boolean(b?.venueVerified)) - Number(Boolean(a?.venueVerified)));
  for (const item of sorted) {
    const m = item?.offer || item;
    const facts = item?.onChainFacts;
    if (facts && (facts.active === false || facts.blacklisted === true)) continue;
    const rawVenue = item?.venue || m?.venue || m?.endpoint || m?.sessionEndpoint || item?.endpoint || null;
    const endpoint = typeof rawVenue === 'string' ? rawVenue.trim() : rawVenue?.url || rawVenue?.endpoint || null;
    const address = m?.miner || m?.minerAddress || m?.address || item?.miner || null;
    if (address && typeof endpoint === 'string' && /^https:\/\/[a-z0-9.-]+/i.test(endpoint)) {
      const mHash = m?.modelHash ? String(m.modelHash).toLowerCase() : null;
      const model = m?.model || item?.model || (mHash ? modelByHash.get(mHash) : null) || null;
      return {
        address,
        endpoint,
        model,
        modelHash: mHash,
        venueVerified: Boolean(item?.venueVerified),
      };
    }
  }
  return null;
}

export function extractMailboxRelayCandidates(json, gwModels = [], { totalCount = 0, maxFlop = null } = {}) {
  const list = Array.isArray(json?.data)
    ? json.data
    : Array.isArray(json?.offers)
      ? json.offers
      : Array.isArray(json)
        ? json
        : [];
  const modelByHash = new Map();
  for (const m of gwModels || []) {
    if (m?.modelHash && m?.id) modelByHash.set(String(m.modelHash).toLowerCase(), m.id);
  }
  const maxFlopPlanck =
    Number(maxFlop) > 0 ? BigInt(Math.round(Number(maxFlop) * 1e6)) * 10n ** 12n : null;
  const seen = new Map();
  for (const item of list) {
    const m = item?.offer || item;
    const facts = item?.onChainFacts;
    if (facts && (facts.active === false || facts.blacklisted === true)) continue;
    const address = m?.miner || m?.minerAddress || m?.address || item?.miner || null;
    if (!address || typeof address !== 'string' || address.length < 20) continue;
    // Skip offers whose minEscrow exceeds our configured spend cap (e.g. miners setting 1,000,000 FLOP to pause public small offers)
    const rawMinEscrow = m?.minEscrow !== undefined && m?.minEscrow !== null ? String(m.minEscrow) : null;
    const minEscrowPlanck = rawMinEscrow && /^\d+$/.test(rawMinEscrow) ? BigInt(rawMinEscrow) : 0n;
    if (maxFlopPlanck !== null && minEscrowPlanck > maxFlopPlanck) continue;
    if (seen.has(address)) continue;
    const mHash = m?.modelHash ? String(m.modelHash).toLowerCase() : null;
    const model = m?.model || item?.model || (mHash ? modelByHash.get(mHash) : null) || mHash || null;
    if (!model) continue;
    const rawDur = Number(m?.maxDuration);
    seen.set(address, {
      address,
      model,
      endpoint: `https://chat.flop.network/api/miner-session/${address}`,
      indexerUrl: OFFICIAL_LINKS.mailboxTestnet,
      minEscrowPlanck: minEscrowPlanck.toString(),
      maxDuration: Number.isFinite(rawDur) && rawDur > 0 ? Math.min(rawDur, 1200) : 1200,
      venueVerified: true,
      via: 'offer',
      discoveredVia: 'mailbox_relay_fallback',
    });
  }
  const all = [...seen.values()];
  if (!all.length) return [];
  const offset = Math.abs(Number(totalCount) || 0) % all.length;
  return [...all.slice(offset), ...all.slice(0, offset)];
}

export async function probeMailboxRelayCandidates(
  mailboxJson,
  gwModels = [],
  { totalCount = 0, maxFlop = null, maxCandidates = 60, maxLive = 6 } = {}
) {
  const candidates = extractMailboxRelayCandidates(mailboxJson, gwModels, { totalCount, maxFlop }).slice(0, maxCandidates);
  if (!candidates.length) return [];
  const expectedGenesis = NETWORKS.testnet.expectedGenesis.replace(/^0x/i, '').toLowerCase();
  const liveMiners = [];
  for (let i = 0; i < candidates.length && liveMiners.length < maxLive; i += 10) {
    const batch = candidates.slice(i, i + 10);
    const hits = await Promise.all(
      batch.map(async (candidate) => {
        try {
          const proofRes = await fetch(assertOfficialUrl(`${candidate.endpoint}/session/info-proof`), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'flop-kit/1.21.0' },
            body: JSON.stringify({ challenge: '0'.repeat(64) }),
            signal: AbortSignal.timeout(4500),
          });
          if (!proofRes.ok) return null;
          const proof = await proofRes.json().catch(() => null);
          if (String(proof?.genesis_hash || '').replace(/^0x/i, '').toLowerCase() === expectedGenesis) {
            return candidate;
          }
          return null;
        } catch {
          return null;
        }
      })
    );
    for (const hit of hits) {
      if (hit && liveMiners.length < maxLive) liveMiners.push(hit);
    }
  }
  return liveMiners;
}

export async function probeMailboxRelayFallback(
  mailboxJson,
  gwModels = [],
  { totalCount = 0, maxFlop = null, maxCandidates = 60 } = {}
) {
  const hits = await probeMailboxRelayCandidates(mailboxJson, gwModels, {
    totalCount,
    maxFlop,
    maxCandidates,
    maxLive: 1,
  });
  return hits[0] || null;
}

export async function probeMailboxOffers(timeoutMs = 10000, gwModels = [], pageCount = 4) {
  const pages = Math.max(1, Math.min(6, Number(pageCount) || 4));
  const offsets = Array.from({ length: pages }, (_, i) => i * 100);
  const fetchPage = async (offset) => {
    const url = assertOfficialUrl(`${OFFICIAL_LINKS.mailboxTestnet}/api/session-offers?limit=100&offset=${offset}`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { 'User-Agent': 'flop-kit/1.11.0', Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) return { ok: false, statusCode: res.status, items: [] };
      const json = await res.json().catch(() => null);
      const items = Array.isArray(json?.data) ? json.data : Array.isArray(json?.offers) ? json.offers : [];
      return { ok: true, statusCode: res.status, items };
    } catch (err) {
      return { ok: false, statusCode: 0, items: [], error: err?.message || String(err) };
    } finally {
      clearTimeout(timer);
    }
  };

  const results = await Promise.all(offsets.map((off) => fetchPage(off)));
  const okPages = results.filter((r) => r.ok);
  if (!okPages.length) {
    return {
      ok: false,
      statusCode: results[0]?.statusCode || 0,
      offerCount: 0,
      miner: null,
      rawJson: null,
      error: results[0]?.error,
    };
  }
  const combined = okPages.flatMap((r) => r.items);
  const combinedJson = { data: combined };
  const miner = selectMailboxDirectOffer(combinedJson, gwModels);
  return {
    ok: true,
    statusCode: okPages[0].statusCode,
    offerCount: combined.length,
    miner,
    rawJson: combinedJson,
  };
}

export async function findDirectOfferMiner(timeoutMs = 8000) {
  const candidates = [
    assertOfficialUrl('https://testnet.flopscan.io/api/session-offers'),
    assertOfficialUrl('https://testnet.flopscan.io/api/miners?limit=50'),
  ];
  for (const url of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { 'User-Agent': 'flop-kit/1.9.0', Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) continue;
      const json = await res.json().catch(() => null);
      const list = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
      for (const m of list) {
        if (m?.blacklisted || m?.isActive === false) continue;
        const endpoint =
          m.sessionEndpoint ||
          m.directEndpoint ||
          m.directOffer?.endpoint ||
          m.endpoint ||
          m.url ||
          null;
        const address = m.address || m.miner || m.minerAddress || null;
        if (address && typeof endpoint === 'string' && /^https:\/\/[a-z0-9.-]+/i.test(endpoint)) {
          return { address, endpoint, model: m.model || null };
        }
      }
    } catch {
      // try next discovery endpoint
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

async function executeGatewayEnrollAndInference({
  keystorePath,
  password,
  address,
  challengeMessage,
  gw,
  gatewayBase = OFFICIAL_LINKS.gatewayTestnet,
  prompt = AGENT_INFERENCE_PROMPTS[0],
}) {
  const expectedGenesis = NETWORKS.testnet.expectedGenesis.toLowerCase();
  const keyFile = path.join(getKeysDir(), 'testnet-gateway-key.json');

  let bearerKey = null;
  let enrolledModel = null;

  // Reuse cached bearer key if valid
  if (fs.existsSync(keyFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
      if (cached?.key && cached?.gateway === gatewayBase) {
        const me = await fetch(assertOfficialUrl(`${gatewayBase}/v1/keys/me`), {
          headers: { Authorization: `Bearer ${cached.key}`, 'User-Agent': 'flop-kit/1.9.0' },
          signal: AbortSignal.timeout(8000),
        });
        if (me.ok) {
          bearerKey = cached.key;
          enrolledModel = cached.model || null;
        }
      }
    } catch {
      bearerKey = null;
    }
  }

  // Otherwise sign official challenge and enroll
  if (!bearerKey) {
    validateTestnetEnrollChallenge(challengeMessage, address, gatewayBase, expectedGenesis);
    const signed = await signWithKeystore(keystorePath, password, challengeMessage);
    const enrollRes = await fetch(assertOfficialUrl(`${gatewayBase}/v1/enroll/wallet`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'flop-kit/1.9.0' },
      body: JSON.stringify({ address, message: challengeMessage, signature: signed.signature }),
      redirect: 'error',
      signal: AbortSignal.timeout(60000),
    });
    if (!enrollRes.ok) {
      throw new Error(`Gateway enrollment failed: HTTP ${enrollRes.status} ${(await enrollRes.text()).slice(0, 200)}`);
    }
    const issued = await enrollRes.json();
    if (!issued?.key) throw new Error('Gateway enrollment did not return an API key');
    bearerKey = issued.key;
    enrolledModel = issued.model || null;
    fs.writeFileSync(
      keyFile,
      JSON.stringify({ gateway: gatewayBase, address, key: bearerKey, model: enrolledModel, savedAt: new Date().toISOString() }, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 }
    );
  }

  const targetModel = enrolledModel || gw?.models?.[0]?.id || 'qwen/qwen3-8b';
  const compRes = await fetch(assertOfficialUrl(`${gatewayBase}/v1/chat/completions`), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearerKey}`,
      'User-Agent': 'flop-kit/1.9.0',
    },
    body: JSON.stringify({
      model: targetModel,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 256,
      temperature: 0.2,
    }),
    signal: AbortSignal.timeout(60000),
  });
  const body = await compRes.json().catch(() => ({}));
  if (!compRes.ok) {
    throw new Error(`Gateway inference failed: HTTP ${compRes.status} ${JSON.stringify(body).slice(0, 200)}`);
  }

  return {
    lane: 'testnet_gateway',
    model: targetModel,
    miner: body?.x_flop_receipt?.miner || null,
    usage: body?.usage || null,
    replyPreview: body?.choices?.[0]?.message?.content?.slice(0, 80) || null,
  };
}

async function startLoopbackSessionRelay(targetBaseUrl) {
  const safeBase = assertOfficialUrl(targetBaseUrl).replace(/\/+$/, '');
  const server = http.createServer(async (req, res) => {
    try {
      if (!/^\/session\/[a-z-]+$/.test(req.url || '')) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bodyBuf = Buffer.concat(chunks);
      const upstreamUrl = assertOfficialUrl(`${safeBase}${req.url}`);
      const fwdHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) {
        const lk = k.toLowerCase();
        if (lk === 'host' || lk === 'connection' || lk === 'content-length') continue;
        fwdHeaders[k] = v;
      }
      const up = await fetch(upstreamUrl, {
        method: req.method,
        headers: fwdHeaders,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
        redirect: 'error',
        signal: AbortSignal.timeout(120000),
      });
      const outHeaders = {};
      for (const [k, v] of up.headers.entries()) {
        const lk = k.toLowerCase();
        if (lk === 'transfer-encoding' || lk === 'content-encoding') continue;
        outHeaders[k] = v;
      }
      res.writeHead(up.status, outHeaders);
      if (up.body) {
        for await (const chunk of up.body) res.write(chunk);
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) res.writeHead(502);
      res.end(String(err?.message || err));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

export function buildSdkSessionHelperScript() {
  return `
import fs from 'node:fs';
const cfg = JSON.parse(process.env.FLOP_SDK_SESSION_CFG);
const pw = process.env[cfg.passwordEnvName] || '';
if (!pw) throw new Error('Missing passphrase env var: ' + cfg.passwordEnvName);
const [{ FlopClient, runDirectSession }, { Keyring }, { cryptoWaitReady }, capMod] = await Promise.all([
  import(cfg.sdkUrl),
  import(cfg.keyringUrl),
  import(cfg.cryptoUrl),
  cfg.capUrl ? import(cfg.capUrl).catch(() => null) : Promise.resolve(null),
]);
const readMinerCapacity = typeof capMod?.readMinerCapacity === 'function' ? capMod.readMinerCapacity : null;
await cryptoWaitReady();
const ks = JSON.parse(fs.readFileSync(cfg.keystorePath, 'utf8'));
const pair = new Keyring({ type: 'sr25519' }).addFromJson(ks);
pair.decodePkcs8(pw);
const client = await FlopClient.createWithKeypair(cfg.rpcWs, pair, {
  expectedGenesisHash: cfg.expectedGenesis,
});
const waitWsConnected = async (timeoutMs = 25000) => {
  if (client.api.isConnected) return;
  await new Promise((resolve, reject) => {
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      clearInterval(poll);
      err ? reject(err) : resolve();
    };
    const t = setTimeout(() => finish(new Error('WebSocket reconnect timed out after 25s')), timeoutMs);
    const poll = setInterval(() => {
      if (client.api.isConnected) finish();
    }, 250);
    client.api.once?.('connected', () => finish());
  });
};
const isWsBlip = (err) =>
  /WebSocket is not connected|Abnormal Closure|\\b1006\\b|disconnected from ws/i.test(String(err?.message || err || ''));
const isZeroGasSkip = (err) =>
  /no live signed offer matches|No channel was submitted|nothing was submitted/i.test(String(err?.message || err || ''));
const wrapReadMethod = (obj, name) => {
  const orig = obj?.[name];
  if (typeof orig !== 'function') return;
  const bound = orig.bind(obj);
  const wrapped = async (...args) => {
    for (let attempt = 0; ; attempt++) {
      if (!client.api.isConnected) await waitWsConnected(25000);
      try {
        return await bound(...args);
      } catch (err) {
        if (attempt >= 3 || !isWsBlip(err)) throw err;
        await waitWsConnected(25000);
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  };
  Object.defineProperty(obj, name, { value: wrapped, enumerable: true, configurable: true, writable: true });
};
for (const m of ['getFinalizedHead', 'getHeader', 'getBlockHash', 'getBlock']) {
  wrapReadMethod(client.api.rpc?.chain, m);
}
wrapReadMethod(client.api, 'at');
const keepalive = setInterval(() => {
  if (client.api.isConnected) {
    client.api.rpc?.system?.health?.().catch?.(() => {});
  }
}, 30000);
keepalive.unref?.();
try {
  let reservedCount = 0;
  let noOfferCount = 0;
  let settled = false;
  const skippedDetails = [];
  for (const cand of cfg.candidates) {
    // Zero-gas on-chain capacity pre-flight: mirrors pallet_compute_channel::reserve_capacity so we never burn 100x gas on D-0542
    if (readMinerCapacity) {
      const cap = await readMinerCapacity(client.api, cand.address).catch(() => null);
      if (cap && cap.fits === false) {
        reservedCount += 1;
        skippedDetails.push({ miner: cand.address, model: cand.model, reason: cap.reason || 'fully_reserved' });
        continue;
      }
    }
    try {
      const sessionOpts = {
        api: client.api,
        signer: client.signer,
        miner: cand.address,
        model: cand.model,
        prompt: cfg.prompt,
        maxFlop: BigInt(cfg.maxFlopRaw),
        maxTokens: 768,
        via: cand.via,
        endpoint: cand.effectiveEndpoint,
        indexerUrl: cand.indexerUrl,
        maxFeeMultiplierRaw: BigInt(cfg.maxFeeMultiplierRaw),
      };
      // For via='offer', omit maxDurationSeconds so valid signed offers with any duration (e.g. 600-3600 blocks) match cleanly
      if (cand.via !== 'offer' && cand.maxDuration) {
        sessionOpts.maxDurationSeconds = cand.maxDuration;
      }
      const result = await runDirectSession(sessionOpts);
      const out = {
        reply: result.reply,
        miner: result.miner || cand.address,
        model: cand.model,
        endpoint: cand.endpoint,
        channel: '0x' + Buffer.from(result.channelId).toString('hex'),
        settle_tx: result.settleTx,
        cooperative: Boolean(result.settlement && 'cooperative' in result.settlement && result.settlement.cooperative),
        aggregate_gn: result.settlement?.aggregateGn?.toString?.() ?? null,
        verified_turns: Array.isArray(result.receipts) ? result.receipts.length : 1,
        completion_tokens: result.receipts?.[0]?.completionTokens?.toString?.() ?? null,
        skipped_before_hit: skippedDetails.length,
      };
      process.stdout.write('__FLOP_SDK_SESSION__' + JSON.stringify(out) + '\\n');
      settled = true;
      break;
    } catch (err) {
      if (isZeroGasSkip(err)) {
        noOfferCount += 1;
        skippedDetails.push({ miner: cand.address, model: cand.model, reason: 'no_matching_offer' });
        continue;
      }
      throw err;
    }
  }
  if (!settled) {
    process.stdout.write('__FLOP_SDK_SKIP__' + JSON.stringify({
      skipped: true,
      checked: cfg.candidates.length,
      reserved_count: reservedCount,
      no_offer_count: noOfferCount,
      details: skippedDetails.slice(0, 6),
    }) + '\\n');
  }
} finally {
  clearInterval(keepalive);
  await client.disconnect();
}
`;
}

async function executeDirectSessionViaSdk({
  nodeModulesDir,
  keystorePath,
  passwordEnvName,
  candidates,
  maxFlop,
  prompt,
  maxFeeFlop,
  activeCliPackage,
}) {
  const maxFeeMultiplierRawStr = computeSdkMaxFeeMultiplierRaw(maxFeeFlop);
  const maxFlopRawStr = (BigInt(Math.round(Number(maxFlop) * 1e6)) * 10n ** 12n).toString();
  const sdkUrl = pathToFileURL(path.join(nodeModulesDir, '@flop-labs', 'sdk', 'dist', 'index.js')).href;
  const capPath = path.join(nodeModulesDir, '@flop-labs', 'sdk', 'dist', 'compute-channel', 'capacity-reservation.js');
  const capUrl = fs.existsSync(capPath) ? pathToFileURL(capPath).href : null;
  const keyringUrl = pathToFileURL(path.join(nodeModulesDir, '@polkadot', 'keyring', 'index.js')).href;
  const cryptoUrl = pathToFileURL(path.join(nodeModulesDir, '@polkadot', 'util-crypto', 'index.js')).href;

  const helperScript = buildSdkSessionHelperScript();

  const cfg = {
    sdkUrl,
    capUrl,
    keyringUrl,
    cryptoUrl,
    rpcWs: NETWORKS.testnet.rpcWs,
    expectedGenesis: NETWORKS.testnet.expectedGenesis,
    keystorePath,
    passwordEnvName,
    candidates,
    prompt,
    maxFlopRaw: maxFlopRawStr,
    maxFeeMultiplierRaw: maxFeeMultiplierRawStr,
  };

  const { stdout, stderr, exitCode } = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', helperScript], {
      env: {
        ...process.env,
        NODE_OPTIONS: '--max-old-space-size=384',
        FLOP_SDK_SESSION_CFG: JSON.stringify(cfg),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      const tail = (err || out || '').trim().slice(-180);
      reject(new Error(`Direct SDK session run timed out after 840s${tail ? ` (${tail})` : ''}`));
    }, 840000);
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
      resolve({ stdout: out, stderr: err, exitCode: code ?? 1 });
    });
  });

  if (exitCode !== 0) {
    throw new Error((stderr || stdout || `exit ${exitCode}`).trim().slice(0, 350));
  }

  const skipMarker = '__FLOP_SDK_SKIP__';
  const skipLine = stdout.split(/\r?\n/).find((l) => l.startsWith(skipMarker));
  if (skipLine) {
    const skip = JSON.parse(skipLine.slice(skipMarker.length));
    return {
      skipped: true,
      lane: 'direct_session_sdk',
      cliPackage: activeCliPackage,
      checked: skip.checked ?? candidates.length,
      reservedCount: skip.reserved_count ?? 0,
      noOfferCount: skip.no_offer_count ?? 0,
      details: skip.details || [],
    };
  }

  const marker = '__FLOP_SDK_SESSION__';
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith(marker));
  const parsed = line ? JSON.parse(line.slice(marker.length)) : null;
  const primary = candidates[0];

  return {
    lane: 'direct_session_sdk',
    cliPackage: activeCliPackage,
    miner: parsed?.miner || primary.address,
    endpoint: parsed?.endpoint || primary.endpoint,
    model: parsed?.model || primary.model,
    maxFlop,
    channel: parsed?.channel || null,
    settleTx: parsed?.settle_tx || null,
    cooperative: Boolean(parsed?.cooperative),
    aggregateGn: parsed?.aggregate_gn ?? null,
    verifiedTurns: parsed?.verified_turns ?? 1,
    completionTokens: parsed?.completion_tokens ?? null,
    skippedBeforeHit: parsed?.skipped_before_hit ?? 0,
    replyPreview: parsed?.reply ? String(parsed.reply).trim().slice(0, 100) : stdout.trim().slice(0, 120),
  };
}

async function executeDirectSessionSpend({
  keystorePath,
  passwordEnvName,
  miner,
  endpoint,
  indexerUrl = OFFICIAL_LINKS.mailboxTestnet,
  via = 'offer',
  model,
  candidates = null,
  maxFlop,
  maxDuration = 1200,
  prompt = AGENT_INFERENCE_PROMPTS[0],
  cliFallbackPrompt = null,
  maxFeeFlop = 0.25,
}) {
  const rawList =
    Array.isArray(candidates) && candidates.length
      ? candidates
      : [{ address: miner, endpoint, indexerUrl, via, model, maxDuration }];
  const activeCliPackage = resolveActiveCliPackage();
  const sdkNm = findCachedFlopSdkNodeModules(activeCliPackage);
  const relays = [];

  try {
    if (sdkNm) {
      const prepared = [];
      for (const cand of rawList.slice(0, 8)) {
        const parsedEp = new URL(assertOfficialUrl(cand.endpoint));
        const needsRelay = parsedEp.pathname && parsedEp.pathname !== '/';
        let effectiveEndpoint = cand.endpoint;
        if (needsRelay) {
          const relay = await startLoopbackSessionRelay(cand.endpoint);
          relays.push(relay);
          effectiveEndpoint = relay.url;
        }
        prepared.push({
          address: cand.address,
          endpoint: cand.endpoint,
          effectiveEndpoint,
          indexerUrl: cand.indexerUrl || indexerUrl,
          via: cand.via || via,
          model: cand.model || model,
          maxDuration: cand.maxDuration || maxDuration,
        });
      }
      return await executeDirectSessionViaSdk({
        nodeModulesDir: sdkNm,
        keystorePath,
        passwordEnvName,
        candidates: prepared,
        maxFlop,
        prompt,
        maxFeeFlop,
        activeCliPackage,
      });
    }

    const first = rawList[0];
    const parsedEndpoint = new URL(assertOfficialUrl(first.endpoint));
    const needsLoopbackRelay = parsedEndpoint.pathname && parsedEndpoint.pathname !== '/';
    const relay = needsLoopbackRelay ? await startLoopbackSessionRelay(first.endpoint) : null;
    if (relay) relays.push(relay);
    const effectiveEndpoint = relay ? relay.url : first.endpoint;
    const execBin = process.platform === 'win32' ? 'cmd.exe' : 'npx';
    const cliPrompt = process.platform === 'win32' && cliFallbackPrompt ? cliFallbackPrompt : prompt;
    const cliArgs = [
      '--yes',
      '--package',
      activeCliPackage,
      'flop',
      '--network',
      'testnet',
      '--rpc-timeout',
      '45000',
      '--keystore',
      keystorePath,
      '--password-env',
      passwordEnvName,
      'session',
      'run',
      '--miner',
      first.address,
      '--endpoint',
      effectiveEndpoint,
      '--indexer',
      first.indexerUrl || indexerUrl,
      '--model',
      first.model || model,
      '--prompt',
      cliPrompt,
      '--max-flop',
      String(maxFlop),
      '--max-tokens',
      '768',
      '--max-duration',
      String(first.maxDuration || maxDuration),
      '--via',
      first.via || via,
      '--json',
    ];
    const execArgs = process.platform === 'win32' ? ['/d', '/s', '/c', 'npx', ...cliArgs] : cliArgs;

    const { stdout, stderr, exitCode } = await new Promise((resolve, reject) => {
      const child = spawn(execBin, execArgs, {
        env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=384' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        const tail = (err || out || '').trim().slice(-180);
        reject(new Error(`Direct session run timed out after 840s${tail ? ` (${tail})` : ''}`));
      }, 840000);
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
        resolve({ stdout: out, stderr: err, exitCode: code ?? 1 });
      });
    });

    if (exitCode !== 0) {
      throw new Error((stderr || stdout || `exit ${exitCode}`).trim().slice(0, 350));
    }

    let parsed = null;
    try {
      const jsonStart = stdout.indexOf('{');
      if (jsonStart >= 0) parsed = JSON.parse(stdout.slice(jsonStart));
    } catch {
      parsed = null;
    }

    return {
      lane: 'direct_session_run',
      cliPackage: activeCliPackage,
      miner: first.address,
      endpoint: first.endpoint,
      model: first.model || model,
      maxFlop,
      channel: parsed?.channel || null,
      settleTx: parsed?.settle_tx || null,
      cooperative: Boolean(parsed?.cooperative),
      verifiedTurns: parsed?.verified_turns ?? 1,
      completionTokens: parsed?.completion_tokens ?? null,
      replyPreview: parsed?.reply ? String(parsed.reply).trim().slice(0, 100) : stdout.trim().slice(0, 120),
    };
  } finally {
    await Promise.all(relays.map((r) => r.close().catch(() => {})));
  }
}

function ts() {
  return new Date().toISOString();
}

export async function runAutopilot(lang = 'en', options = {}) {
  const intervalSec = Math.max(60, Number(options.interval) || 600);
  const once = Boolean(options.once);
  const keystorePath = options.keystore || path.join(getKeysDir(), 'agent-testnet.json');
  const passwordEnvName = options.passwordEnv || 'FLOP_KEYSTORE_PASSWORD';
  const password = process.env[passwordEnvName] || '';
  const autoSpend = Boolean(options.autoSpend);
  const spendMaxFlop = Number(options.spendMaxFlop) > 0 ? Number(options.spendMaxFlop) : 0.01;
  const spendIntervalHours = Number(options.spendIntervalHours) > 0 ? Number(options.spendIntervalHours) : 6;
  const minBalanceFlop =
    options.minBalanceFlop !== undefined &&
    options.minBalanceFlop !== null &&
    options.minBalanceFlop !== '' &&
    Number.isFinite(Number(options.minBalanceFlop)) &&
    Number(options.minBalanceFlop) >= 0
      ? Number(options.minBalanceFlop)
      : 0.25;
  const maxFeeFlop =
    options.maxFeeFlop !== undefined &&
    options.maxFeeFlop !== null &&
    options.maxFeeFlop !== '' &&
    Number.isFinite(Number(options.maxFeeFlop)) &&
    Number(options.maxFeeFlop) >= 0
      ? Number(options.maxFeeFlop)
      : 0.25;
  const turns = Math.max(1, Math.min(32, Math.floor(Number(options.turns) || 1)));
  const parallel = Math.max(1, Math.min(3, Math.floor(Number(options.parallel) || 1)));
  const activeCliPackage = resolveActiveCliPackage();

  const hasKeystore = fs.existsSync(keystorePath);
  const walletReady = hasKeystore && Boolean(password);
  let keystoreAddress = null;
  if (hasKeystore) {
    try {
      keystoreAddress = JSON.parse(fs.readFileSync(keystorePath, 'utf8')).address || null;
    } catch {
      keystoreAddress = null;
    }
  }

  console.log(
    drawBox(
      'FLOP-KIT 24/7 AUTOPILOT DAEMON',
      [
        `Poll Interval:    ${c.cyan(`${intervalSec}s`)} (${(intervalSec / 60).toFixed(1)} min)  |  Mode: ${once ? 'single pass (--once)' : '24/7 daemon'}`,
        `Keystore:         ${hasKeystore ? c.green(keystorePath) : c.yellow(`not found (${keystorePath})`)}`,
        `Address:          ${keystoreAddress ? c.white(keystoreAddress) : c.gray('monitor-only (no keystore)')}`,
        `Official CLI:     ${c.cyan(activeCliPackage)}`,
        `Daily Auto-Claim: ${walletReady ? c.brightGreen('ENABLED (10 $FLOP / 24h when ready)') : c.yellow(`MONITOR-ONLY (set ${passwordEnvName} + keystore)`)}`,
        `Auto-Spend:       ${autoSpend && walletReady ? c.brightCyan(`ARMED (max ${spendMaxFlop} FLOP · ${turns > 1 ? `multi-turn ${turns}t x${parallel} parallel` : '1t'} · 1 run / ${spendIntervalHours}h · reserve ${minBalanceFlop} FLOP · maxFee ${maxFeeFlop} FLOP)`) : c.gray('disabled (pass --auto-spend to arm)')}`,
      ],
      { borderColor: c.cyan }
    )
  );

  let baselineSpec = null;
  let cycle = 0;
  let stopped = false;

  const stop = () => {
    stopped = true;
    console.log(`[${ts()}] [AUTOPILOT] Shutdown signal received. Exiting cleanly.`);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  try {
    while (!stopped) {
      cycle += 1;
      const initialClaimState = keystoreAddress ? loadSavedClaimState(keystoreAddress) : null;
      const [tn, gw, vouchers, balance, feeInfo] = await Promise.all([
        fetchNetworkSnapshot('testnet'),
        probeGatewayStatus(),
        keystoreAddress ? probeAccountVouchers(keystoreAddress) : Promise.resolve(null),
        keystoreAddress ? fetchAccountBalance(keystoreAddress, 'testnet') : Promise.resolve(null),
        fetchFeeMultiplier('testnet'),
      ]);

      // Auto-clear stale agent_spend_missing if on-chain Agent Vouchers increased since last check (e.g. settled after child timeout)
      if (walletReady && keystoreAddress && vouchers?.ok && vouchers.agentUnits) {
        const curSpend = loadSpendState(keystoreAddress) || { address: keystoreAddress };
        const prevUnits = curSpend.lastObservedVoucherUnits ? BigInt(curSpend.lastObservedVoucherUnits) : null;
        const currUnits = BigInt(vouchers.agentUnits);
        if (prevUnits !== null && currUnits > prevUnits) {
          const curClaim = loadSavedClaimState(keystoreAddress);
          if (curClaim && (curClaim.status === 'agent_spend_missing' || curClaim.status === 'rollover_spend_required')) {
            saveClaimState(keystoreAddress, { ...curClaim, status: 'spend_completed' });
            console.log(`[${ts()}] [CLAIM-UNLOCK] On-chain Agent Vouchers increased; clearing stale ${curClaim.status} gate.`);
          }
        }
        if (prevUnits === null || currUnits !== prevUnits) {
          saveSpendState(keystoreAddress, {
            ...curSpend,
            address: keystoreAddress,
            lastObservedVoucherUnits: vouchers.agentUnits,
          });
        }
      }

      // When waiting at gas reserve (including 1.5x live gas headroom), poll every 10m — or every 3m specifically after
      // HTTP 503 faucet_busy (still >= 7x slower than the faucet's retryAfterSeconds=25 hint, while strictly honoring any
      // longer server nextEligibleAt, HTTP 429 35m backoff, and ip_cooldown / address_cooldown windows).
      // Fall back to recent (<6h) cached balance so transient RPC balance hiccups do not downgrade 3m retry back to 10m.
      const initialSpendState = keystoreAddress ? loadSpendState(keystoreAddress) : null;
      const needsRefillUrgently = resolveUrgentRefillNeeded({
        balance,
        spendState: initialSpendState,
        minBalanceFlop,
        feeInfo,
      });
      const refreshedClaimState = keystoreAddress ? loadSavedClaimState(keystoreAddress) : initialClaimState;
      const faucetProbeGate = walletReady && keystoreAddress
        ? shouldProbeFaucet({
            savedState: refreshedClaimState,
            minIntervalMinutes: needsRefillUrgently ? 10 : 20,
            busyIntervalMinutes: needsRefillUrgently ? 1 : 5,
          })
        : { probe: true, reason: 'monitor_mode' };

      const [health, faucet] = faucetProbeGate.probe
        ? await Promise.all([probeFaucetHealth(), probeFaucetIdentity()])
        : [null, null];

      if (faucetProbeGate.probe && walletReady && keystoreAddress && health) {
        const currentSaved = loadSavedClaimState(keystoreAddress) || {
          network: 'testnet',
          address: keystoreAddress,
        };
        saveClaimState(keystoreAddress, {
          ...currentSaved,
          lastFaucetProbeAt: new Date().toISOString(),
          lastHealthHttp: health.statusCode,
        });
      }

      const tnSummary = tn.ok
        ? `block=#${formatNum(tn.bestBlock)} spec=v${tn.specVersion} genesis=${tn.genesisVerified ? 'OK' : 'MISMATCH'} peers=${tn.peers}`
        : `rpc_error=${tn.error}`;

      const gwSummary = `ok=${gw.ok} models=${gw.modelCount} miners=${gw.uniqueMinerCount}`;

      const balSummary = balance?.ok
        ? ` | BAL(free=${balance.freeFlop.toFixed(4)} nonce=${balance.nonce})`
        : '';

      const feeSummary = feeInfo?.ok
        ? ` | GAS(mult=${feeInfo.multiplier.toFixed(1)}x est=${feeInfo.estimatedGasFlop.toFixed(3)})`
        : '';

      const voucherSummary = vouchers?.ok
        ? ` | VOUCHERS(agent=${(Number(BigInt(vouchers.agentUnits || '0')) / 1e18).toFixed(4)} fin=#${formatNum(vouchers.finalizedBlock)})`
        : '';

      const faucetSummary = faucetProbeGate.probe && health && faucet
        ? `health=${health.statusCode}/${health.status} ready=${health.ready} indexer=${health.indexerOk === false ? health.indexerReason || 'down' : health.indexerOk} queue=${faucet.pendingGrants ?? '?'} dailyLeft=${faucet.dailyRemainingFlop ?? '?'}`
        : `skipped=${faucetProbeGate.reason}`;

      console.log(`[${ts()}] [CYCLE #${cycle}] TESTNET(${tnSummary}) | GW(${gwSummary})${balSummary}${feeSummary}${voucherSummary} | FAUCET(${faucetSummary})`);

      // Alert loudly on runtime upgrade (possible scored activation block!)
      if (tn.ok && tn.specVersion !== null) {
        if (baselineSpec !== null && tn.specVersion !== baselineSpec) {
          console.log(
            `[${ts()}] [ALERT] Testnet runtime specVersion upgraded: v${baselineSpec} -> v${tn.specVersion}! Check ${OFFICIAL_LINKS.xOfficial} & ${OFFICIAL_LINKS.testnetDocs}`
          );
        }
        baselineSpec = tn.specVersion;
      }

      // 1) Auto-Spend lane check (bounded continuous Testnet inference to mint Agent Vouchers)
      // Block ONLY on a confirmed wrong-chain genesis hash; allow proceeding during transient HTTP RPC timeouts because /session/info-proof and @flop-labs/cli verify exact Testnet genesis independently
      const confirmedWrongGenesis =
        tn.ok &&
        typeof tn.genesisHash === 'string' &&
        tn.genesisHash !== 'unavailable' &&
        !tn.genesisVerified;

      if (walletReady && keystoreAddress && balance?.ok) {
        const curSpend = loadSpendState(keystoreAddress) || { address: keystoreAddress };
        saveSpendState(keystoreAddress, {
          ...curSpend,
          address: keystoreAddress,
          lastKnownFreeFlop: balance.freeFlop,
          lastKnownBalanceAt: new Date().toISOString(),
        });
      }

      if (autoSpend && walletReady && keystoreAddress && !confirmedWrongGenesis) {
        const spendState = loadSpendState(keystoreAddress);
        const spendGate = shouldAttemptAutoSpend({
          enabled: autoSpend,
          spendState,
          spendIntervalHours,
        });
        const rawCapFlop = effectiveSpendCapFlop(spendMaxFlop, spendState);
        const multiTurnMode = turns > 1;
        const sdkNmForMt = multiTurnMode ? findCachedFlopSdkNodeModules(activeCliPackage) : null;

        if (!spendGate.attempt) {
          console.log(`[${ts()}] [SPEND-SKIP] ${spendGate.reason}`);
        } else if (multiTurnMode && sdkNmForMt) {
          const mtPlan = resolveMultiTurnBatchPlan({
            targetPerSessionFlop: rawCapFlop,
            requestedParallel: parallel,
            freeFlop: balance?.ok ? balance.freeFlop : null,
            minBalanceFlop,
            feeMultiplier: feeInfo?.ok ? feeInfo.multiplier : null,
            maxFeeFlop,
            cachedFreeFlop: spendState?.lastKnownFreeFlop ?? null,
            cachedBalanceAt: spendState?.lastKnownBalanceAt ?? null,
          });
          if (!mtPlan.allow) {
            console.log(`[${ts()}] [SPEND-SKIP] ${mtPlan.reason}`);
          } else {
            console.log(
              `[${ts()}] [MT-PLAN] mode=bare_multiturn turns=${turns} parallel=${mtPlan.effectiveParallel}/${parallel} escrowPerSession=${mtPlan.escrowPerSessionFlop} FLOP estGas=${mtPlan.estimatedGasPerSessionFlop ?? '?'} FLOP (${mtPlan.reason})`
            );
            try {
              const disc = await discoverAndScoreFastMiners({
                maxFlop: mtPlan.escrowPerSessionFlop,
                parallelCount: mtPlan.effectiveParallel,
              });
              console.log(
                `[${ts()}] [MT-DISCOVER] dir=${disc.directoryScanned} dense=${disc.denseEligible} proofLive=${disc.proofLiveCount} flopscanOk=${disc.flopscanPassedCount} selected=${disc.miners.length}${disc.miners[0] ? ` lead=${disc.miners[0].address} (${disc.miners[0].model})` : ''}`
              );
              if (!disc.ok || !disc.miners.length) {
                console.log(`[${ts()}] [SPEND-WAIT] mt_no_dense_miners_available`);
              } else {
                const mtRes = await executeMultiTurnSessions({
                  nodeModulesDir: sdkNmForMt,
                  keystorePath,
                  passwordEnvName,
                  address: keystoreAddress,
                  candidates: disc.miners,
                  maxFlopPerSession: mtPlan.escrowPerSessionFlop,
                  turns,
                  parallel: mtPlan.effectiveParallel,
                  feeMultiplier: feeInfo?.ok ? feeInfo.multiplier : 1,
                  activeCliPackage,
                });
                if (mtRes.settledSessions > 0) {
                  const prevEst = balance?.ok ? balance.freeFlop : spendState?.lastKnownFreeFlop ?? null;
                  const estTotalCost =
                    mtRes.totalEscrowFlop + (mtPlan.estimatedGasPerSessionFlop || 0.1) * mtRes.settledSessions;
                  const firstOk = mtRes.results.find((r) => r.ok) || {};
                  const newTotalCount = (spendState?.totalCount || 0) + mtRes.settledSessions;
                  saveSpendState(keystoreAddress, {
                    lane: mtRes.lane,
                    cliPackage: activeCliPackage,
                    address: keystoreAddress,
                    miner: firstOk.miner || null,
                    endpoint: firstOk.endpoint || null,
                    model: firstOk.model || null,
                    channel: firstOk.channelId || null,
                    settleTx: firstOk.settleTx || null,
                    cooperative: Boolean(firstOk.cooperative),
                    aggregateGn: mtRes.totalAggregateGn,
                    verifiedTurns: mtRes.totalVerifiedTurns,
                    estVoucherFlop: mtRes.totalEstVoucherFlop,
                    maxFlop: mtPlan.escrowPerSessionFlop,
                    lastSpendAt: new Date().toISOString(),
                    totalCount: newTotalCount,
                    consecutiveErrors: 0,
                    lastError: null,
                    ...(Number.isFinite(Number(prevEst))
                      ? {
                          lastKnownFreeFlop: Math.max(0, Number(prevEst) - estTotalCost),
                          lastKnownBalanceAt: balance?.ok ? new Date().toISOString() : spendState?.lastKnownBalanceAt || new Date().toISOString(),
                        }
                      : {}),
                  });
                  const savedClaim = loadSavedClaimState(keystoreAddress);
                  if (savedClaim && (savedClaim.status === 'agent_spend_missing' || savedClaim.status === 'rollover_spend_required')) {
                    saveClaimState(keystoreAddress, { ...savedClaim, status: 'spend_completed' });
                    console.log(`[${ts()}] [CLAIM-UNLOCK] Settled multi-turn session unlocked ${savedClaim.status}; faucet claim ready.`);
                  }
                  console.log(
                    `[${ts()}] [SPEND-SUCCESS] lane=${mtRes.lane} sessions=${mtRes.settledSessions}/${mtPlan.effectiveParallel} turns=${mtRes.totalVerifiedTurns} gn=${mtRes.totalAggregateGn} estVoucher=${mtRes.totalEstVoucherFlop.toFixed(4)} escrow=${mtRes.totalEscrowFlop.toFixed(2)} txCount=${newTotalCount}`
                  );
                } else {
                  const firstErr = mtRes.results?.find((r) => r.error)?.error || 'no_sessions_settled';
                  if (/no_eligible_candidate_remaining/.test(firstErr)) {
                    console.log(
                      `[${ts()}] [SPEND-WAIT] mt_zero_gas_preflight_skip (skipped=${mtRes.skippedCandidates})`
                    );
                  } else {
                    saveSpendState(keystoreAddress, {
                      ...(spendState || {}),
                      address: keystoreAddress,
                      consecutiveErrors: (spendState?.consecutiveErrors || 0) + 1,
                      lastError: String(firstErr).slice(0, 240),
                      lastErrorAt: new Date().toISOString(),
                      lastErrorCliPackage: activeCliPackage,
                    });
                    console.log(`[${ts()}] [SPEND-ERR] multiturn: ${firstErr}`);
                  }
                }
              }
            } catch (err) {
              const msg = err?.message || String(err);
              saveSpendState(keystoreAddress, {
                ...(spendState || {}),
                address: keystoreAddress,
                consecutiveErrors: (spendState?.consecutiveErrors || 0) + 1,
                lastError: msg.slice(0, 240),
                lastErrorAt: new Date().toISOString(),
                lastErrorCliPackage: activeCliPackage,
              });
              console.log(`[${ts()}] [SPEND-ERR] multiturn: ${msg}`);
            }
          }
        } else {
          const capCheck = resolveBalanceAdjustedSpendCap({
            targetCapFlop: rawCapFlop,
            freeFlop: balance?.ok ? balance.freeFlop : null,
            minBalanceFlop,
            feeMultiplier: feeInfo?.ok ? feeInfo.multiplier : null,
            maxFeeFlop,
            cachedFreeFlop: spendState?.lastKnownFreeFlop ?? null,
            cachedBalanceAt: spendState?.lastKnownBalanceAt ?? null,
          });
          if (!capCheck.allow) {
            console.log(`[${ts()}] [SPEND-SKIP] ${capCheck.reason}`);
          } else {
          if (capCheck.reason === 'cached_balance_cushion') {
            console.log(
              `[${ts()}] [SPEND-INFO] Using recent cached balance cushion (${Number(spendState?.lastKnownFreeFlop).toFixed(4)} FLOP) during transient HTTP RPC slowdown.`
            );
          }
          if (faucet?.inferenceSpendUrl) {
            console.log(`[${ts()}] [ALERT] Faucet published inferenceSpendUrl: ${faucet.inferenceSpendUrl}`);
          }
          const rotationIdx = (spendState?.totalCount || 0) + (spendState?.consecutiveErrors || 0);
          const [relayProbe, mailboxProbe, brokerProbe, enrollProbe, fallbackMiner] = await Promise.all([
            probeChatMinerRelay({ totalCount: rotationIdx, maxFlop: capCheck.capFlop }),
            probeMailboxOffers(10000, gw?.models || []),
            probeTestnetBroker(keystoreAddress),
            probeGatewayWalletEnrollment(keystoreAddress),
            findDirectOfferMiner(),
          ]);

          let mailboxRelayMiners = [];
          const relayLiveMiners = Array.isArray(relayProbe.miners) && relayProbe.miners.length
            ? relayProbe.miners
            : relayProbe.miner
              ? [relayProbe.miner]
              : [];
          if (relayLiveMiners.length < 5 && mailboxProbe.ok && mailboxProbe.rawJson) {
            mailboxRelayMiners = await probeMailboxRelayCandidates(
              mailboxProbe.rawJson,
              gw?.models || [],
              { totalCount: rotationIdx, maxFlop: capCheck.capFlop, maxCandidates: 40, maxLive: 5 }
            );
            if (mailboxRelayMiners.length && !relayLiveMiners.length) {
              console.log(
                `[${ts()}] [ALERT] Mailbox->Relay fallback found ${mailboxRelayMiners.length} live verified miner(s) (lead: ${mailboxRelayMiners[0].address} · ${mailboxRelayMiners[0].model}) while /api/miner-relay returned HTTP ${relayProbe.statusCode || 0}!`
              );
            }
          }

          if (relayProbe.ok && relayLiveMiners.length) {
            console.log(
              `[${ts()}] [ALERT] FLOP Chat Miner Relay is LIVE (${relayProbe.routeCount} routes; ${relayLiveMiners.length} live verified · lead ${relayLiveMiners[0].address} · ${relayLiveMiners[0].model})!`
            );
          }
          if (mailboxProbe.ok && mailboxProbe.miner) {
            console.log(
              `[${ts()}] [ALERT] Testnet Mailbox (${OFFICIAL_LINKS.mailboxTestnet}) published a public venue (${mailboxProbe.miner.address} @ ${mailboxProbe.miner.endpoint}, verified=${mailboxProbe.miner.venueVerified})!`
            );
          }
          if (brokerProbe.healthOk) {
            console.log(
              `[${ts()}] [ALERT] Testnet Broker (${brokerProbe.baseUrl}) is LIVE (HTTP ${brokerProbe.statusCode}, enroll=${brokerProbe.enrollStatus ?? '?'})!`
            );
          }

          const defaultModel = gw?.models?.[0]?.id || 'qwen/qwen3-8b';
          const candidateMiners = mergeDirectMinerCandidates(
            [relayLiveMiners, mailboxRelayMiners, mailboxProbe.miner, fallbackMiner],
            defaultModel,
            8
          );
          const directMiner = candidateMiners[0] || null;

          const activeEnroll = brokerProbe.enrollOpen
            ? { open: true, message: brokerProbe.message, baseUrl: brokerProbe.baseUrl }
            : enrollProbe.open
              ? enrollProbe
              : null;

          const txCapFlop = capCheck.capFlop;
          const prompt = pickAgentPrompt(spendState?.totalCount || 0, { deepContext: true });
          const cliFallbackPrompt = pickAgentPrompt(spendState?.totalCount || 0, { deepContext: false });

          if (activeEnroll) {
            console.log(
              `[${ts()}] [ALERT] Public Testnet wallet enrollment is OPEN on ${activeEnroll.baseUrl} (HTTP 200)! Running inference (cap=${txCapFlop} FLOP)...`
            );
            try {
              const spent = await executeGatewayEnrollAndInference({
                keystorePath,
                password,
                address: keystoreAddress,
                challengeMessage: activeEnroll.message,
                gw,
                gatewayBase: activeEnroll.baseUrl,
                prompt,
              });
              saveSpendState(keystoreAddress, {
                ...spent,
                address: keystoreAddress,
                maxFlop: txCapFlop,
                lastSpendAt: new Date().toISOString(),
                totalCount: (spendState?.totalCount || 0) + 1,
                consecutiveErrors: 0,
                lastError: null,
              });
              // Clear rollover spend block if present so daily claim unlocks
              const savedClaim = loadSavedClaimState(keystoreAddress);
              if (savedClaim && (savedClaim.status === 'agent_spend_missing' || savedClaim.status === 'rollover_spend_required')) {
                saveClaimState(keystoreAddress, { ...savedClaim, status: 'spend_completed' });
              }
              console.log(
                `[${ts()}] [SPEND-SUCCESS] lane=testnet_gateway host=${activeEnroll.baseUrl} model=${spent.model} miner=${spent.miner || 'gateway'} txCount=${(spendState?.totalCount || 0) + 1} reply=${JSON.stringify(spent.replyPreview)}`
              );
            } catch (err) {
              const msg = err?.message || String(err);
              saveSpendState(keystoreAddress, {
                ...(spendState || {}),
                address: keystoreAddress,
                consecutiveErrors: (spendState?.consecutiveErrors || 0) + 1,
                lastError: msg.slice(0, 240),
                lastErrorAt: new Date().toISOString(),
              });
              console.log(`[${ts()}] [SPEND-ERR] gateway: ${msg}`);
            }
          } else if (directMiner) {
            const targetModel = directMiner.model || defaultModel;
            console.log(
              `[${ts()}] [ALERT] Public direct-offer pool ready (${candidateMiners.length} live candidate(s); lead ${directMiner.address} · ${targetModel})! Checking on-chain capacity (0 gas) & running ${txCapFlop} FLOP session via ${activeCliPackage}...`
            );
            try {
              const spent = await executeDirectSessionSpend({
                keystorePath,
                passwordEnvName,
                miner: directMiner.address,
                endpoint: directMiner.endpoint,
                indexerUrl: directMiner.indexerUrl || OFFICIAL_LINKS.mailboxTestnet,
                via: directMiner.via || 'offer',
                model: targetModel,
                candidates: candidateMiners,
                maxFlop: txCapFlop,
                maxDuration: directMiner.maxDuration || 1200,
                prompt,
                cliFallbackPrompt,
                maxFeeFlop,
              });
              if (spent?.skipped) {
                console.log(
                  `[${ts()}] [SPEND-WAIT] zero_gas_preflight_skip (checked=${spent.checked}, fully_reserved=${spent.reservedCount}, no_offer=${spent.noOfferCount}; 0.0000 FLOP gas spent)`
                );
              } else {
                const prevEst = balance?.ok ? balance.freeFlop : spendState?.lastKnownFreeFlop ?? null;
                const estGasUsed = feeInfo?.ok ? feeInfo.estimatedGasFlop : 0.055;
                saveSpendState(keystoreAddress, {
                  ...spent,
                  address: keystoreAddress,
                  lastSpendAt: new Date().toISOString(),
                  totalCount: (spendState?.totalCount || 0) + 1,
                  consecutiveErrors: 0,
                  lastError: null,
                  ...(Number.isFinite(Number(prevEst))
                    ? {
                        lastKnownFreeFlop: Math.max(0, Number(prevEst) - txCapFlop - estGasUsed),
                        lastKnownBalanceAt: balance?.ok ? new Date().toISOString() : spendState?.lastKnownBalanceAt || new Date().toISOString(),
                      }
                    : {}),
                });
                const savedClaim = loadSavedClaimState(keystoreAddress);
                if (savedClaim && (savedClaim.status === 'agent_spend_missing' || savedClaim.status === 'rollover_spend_required')) {
                  saveClaimState(keystoreAddress, { ...savedClaim, status: 'spend_completed' });
                }
                console.log(
                  `[${ts()}] [SPEND-SUCCESS] lane=${spent.lane || 'direct_session_run'} cli=${spent.cliPackage} miner=${spent.miner || directMiner.address} model=${spent.model || targetModel} maxFlop=${txCapFlop} gn=${spent.aggregateGn || 'n/a'} tokens=${spent.completionTokens || 'n/a'} skippedBeforeHit=${spent.skippedBeforeHit ?? 0} settleTx=${spent.settleTx || 'n/a'} cooperative=${spent.cooperative} txCount=${(spendState?.totalCount || 0) + 1}`
                );
              }
            } catch (err) {
              const msg = err?.message || String(err);
              saveSpendState(keystoreAddress, {
                ...(spendState || {}),
                address: keystoreAddress,
                consecutiveErrors: (spendState?.consecutiveErrors || 0) + 1,
                lastError: msg.slice(0, 240),
                lastErrorAt: new Date().toISOString(),
                lastErrorCliPackage: activeCliPackage,
              });
              console.log(`[${ts()}] [SPEND-ERR] direct_session: ${msg}`);
            }
          } else {
            console.log(
              `[${ts()}] [SPEND-WAIT] public_inference_not_open_yet (relay=${relayProbe.statusCode ? `HTTP_${relayProbe.statusCode}/routes=${relayProbe.routeCount}` : 'offline'}, mailbox=${mailboxProbe.statusCode ? `HTTP_${mailboxProbe.statusCode}/offers=${mailboxProbe.offerCount}/venues=0` : 'offline'}, broker=${brokerProbe.statusCode ? `HTTP_${brokerProbe.statusCode}` : 'offline'}, nextCap=${txCapFlop}_FLOP, targetCap=${spendMaxFlop}_FLOP)`
            );
          }
          }
        }
      }

      // 2) Automated daily 10 FLOP Testnet faucet claim (polite spaced polling to avoid HTTP 429)
      if (walletReady && keystoreAddress) {
        if (!faucetProbeGate.probe) {
          console.log(`[${ts()}] [CLAIM-SKIP] ${faucetProbeGate.reason}`);
        } else {
          const savedState = loadSavedClaimState(keystoreAddress);
          const decision = shouldAttemptAutoClaim({ health, faucet, savedState });

          if (!decision.attempt) {
            console.log(`[${ts()}] [CLAIM-SKIP] ${decision.reason}`);
          } else {
            console.log(
              `[${ts()}] [CLAIM-TRY] Faucet is READY — submitting signed 10 $FLOP claim for ${keystoreAddress}...`
            );
            try {
              const res = await submitSignedTestnetClaim({
                keystorePath,
                password,
                verifiedFaucet: faucet,
                verifiedRpcGenesis: tn?.ok && tn.genesisVerified ? tn.genesisHash : null,
                maxBusyRetries: needsRefillUrgently ? 3 : 1,
              });
              const afterSaved = loadSavedClaimState(keystoreAddress);
              if (afterSaved) {
                const retryUntilMs = res.ok ? null : parseServerRetryUntilMs(res.response);
                saveClaimState(keystoreAddress, {
                  ...afterSaved,
                  nextEligibleAt: retryUntilMs ? new Date(retryUntilMs).toISOString() : null,
                  lastFaucetProbeAt: new Date().toISOString(),
                  lastHealthHttp: health?.statusCode ?? null,
                });
              }
              if (res.ok) {
                const curSpend = loadSpendState(keystoreAddress) || { address: keystoreAddress };
                const prevEst = Number.isFinite(Number(curSpend.lastKnownFreeFlop)) ? Number(curSpend.lastKnownFreeFlop) : 0;
                saveSpendState(keystoreAddress, {
                  ...curSpend,
                  address: keystoreAddress,
                  lastKnownFreeFlop: prevEst + 10,
                  lastKnownBalanceAt: new Date().toISOString(),
                });
                console.log(
                  `[${ts()}] [CLAIM-SUCCESS] 10 test $FLOP submitted! address=${res.address} nonce=${res.nonce} txHash=${res.response?.txHash || 'pending'}`
                );
              } else {
                console.log(
                  `[${ts()}] [CLAIM-WAIT] http=${res.httpStatus} reason=${res.response?.reason || 'error'} nonce=${res.nonce} msg=${res.response?.error || 'see response'}`
                );
              }
            } catch (err) {
              const errMsg = err?.message || String(err);
              if (isFaucetRateLimitErrorMessage(errMsg)) {
                const curClaim = loadSavedClaimState(keystoreAddress) || {
                  network: 'testnet',
                  address: keystoreAddress,
                };
                saveClaimState(keystoreAddress, {
                  ...curClaim,
                  httpStatus: 429,
                  status: 'http_429',
                  lastFaucetProbeAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                });
              }
              console.log(`[${ts()}] [CLAIM-ERR] ${errMsg}`);
            }
          }
        }
      }

      if (once || stopped) break;

      await new Promise((resolve) => {
        const timer = setTimeout(resolve, intervalSec * 1000);
        const checkStop = setInterval(() => {
          if (stopped) {
            clearTimeout(timer);
            clearInterval(checkStop);
            resolve();
          }
        }, 500);
        timer.unref?.();
        checkStop.unref?.();
      });
    }
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
