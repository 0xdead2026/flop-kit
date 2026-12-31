/**
 * Multi-Turn High-G_n Parallel Bare-Channel Inference Engine for FLOP Testnet (flop-kit v2.0.0).
 *
 * Maximizes legitimate verified compute work (aggregateGn) per spent $FLOP on runtime v1014057+:
 *   1. Discovers opted-in direct-HTTPS dense large-model miners (14B / 27B / 32B — excluding low-G_n
 *      MoE `a3b` and small <=8B models) from the public #2919 miner directory + official relay.
 *   2. Independently audits candidates via official FLOPScan (/api/miners/<ss58>), rejecting
 *      blacklisted/degraded miners, high-timeout miners, and small-channel refusers.
 *   3. Cryptographically verifies every miner endpoint via POST /session/info-proof (exact Testnet
 *      genesis, miner account_id, enclave_key, model_identity, ready=true) and zero-gas on-chain
 *      readMinerCapacity(api, miner).
 *   4. Opens bare `computeChannel.openChannel` sessions sized to the exact on-chain reservation
 *      tariff (`escrow >= rate * maxDuration * unconsentedReservationTariff`), paying channel-open
 *      gas ONCE for 12+ verified deep-context analytical turns (`max_tokens: 256`).
 *   5. Runs 1..N concurrent sessions inside ONE shared Node/Polkadot process with a serialized
 *      nonce signing mutex, multi-RPC failover, bounded optimal tip (#4361), local channel journal
 *      (for crash-proof refund recovery), and graceful partial cooperative settlement.
 *
 * Zero external dependencies: reuses the official `@flop-labs/sdk` + `@polkadot/*` cached by
 * `@flop-labs/cli` so `package.json` keeps `"dependencies": {}`.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BRANDING } from '../branding.js';
import { NETWORKS, OFFICIAL_LINKS } from '../constants.js';
import { assertOfficialUrl, estimateChannelGasFlop, ss58ToPublicKey } from '../rpc.js';
import { getClaimsDir } from './claim.js';

export const TESTNET_RPC_FAILOVER_URLS = Object.freeze([
  NETWORKS.testnet.rpcWs,
  'wss://flop-testnet-rpc.publicnode.com',
  'wss://flop-testnet-rpc.rubynodes.io',
]);

// Opted-in direct-HTTPS Testnet miner directory tracked in flop-labs/network#2919.
// Never trusted blindly: every selected miner is independently verified via FLOPScan,
// cryptographic POST /session/info-proof (Testnet genesis + miner key), and on-chain capacity.
export const OPTED_IN_MINER_DIRECTORY_URL = 'https://hayesfloptribe.com/api/miners?limit=500';

const CHANNEL_ID_RE = /^0x[0-9a-fA-F]{64}$/;
const SS58_RE = /^[1-9A-HJ-NP-Za-km-z]{46,50}$/;

function isPrivateOrLocalIp(host) {
  const clean = String(host || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!clean) return true;
  if (
    clean === 'localhost' ||
    clean.endsWith('.localhost') ||
    clean.endsWith('.local') ||
    clean.endsWith('.internal')
  ) {
    return true;
  }
  const ipVer = net.isIP(clean);
  if (ipVer === 4) {
    const parts = clean.split('.').map(Number);
    if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    return false;
  }
  if (ipVer === 6) {
    if (clean === '::1' || clean === '::') return true;
    if (clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80') || clean.startsWith('::ffff:')) {
      return true;
    }
    return false;
  }
  return false;
}

/**
 * Strict HTTPS-only endpoint validator for opted-in public miner venues.
 * Does NOT alter `assertOfficialUrl`; blocks plain HTTP, credentials, and private/loopback networks.
 */
export function assertSafeHttpsEndpoint(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`Invalid miner endpoint URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Miner endpoint must use HTTPS: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Miner endpoint must not embed credentials');
  }
  if (isPrivateOrLocalIp(parsed.hostname)) {
    throw new Error(`Private or loopback miner host blocked: ${parsed.hostname}`);
  }
  if (!parsed.hostname.includes('.') && net.isIP(parsed.hostname) === 0) {
    throw new Error(`Unqualified miner host blocked: ${parsed.hostname}`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Dense large-model filter for maximum verified G_n per token.
 * Explicitly excludes MoE `a3b` models (e.g. Qwen4-35B-A3B = only ~7 G_n/tok active)
 * and tiny <=8B models (< 14B dense parameters).
 */
export function isHighGnDenseModel(modelSlug = '') {
  const s = String(modelSlug || '').toLowerCase();
  if (!s) return false;
  // Exclude MoE sparse-active variants (e.g. 30b-a3b, 35b-a3b)
  if (/(?:^|[-_/])a\d+(?:\.\d+)?b(?:$|[-_/])/i.test(s)) return false;
  const m = s.match(/(\d+(?:\.\d+)?)\s*b\b/);
  if (!m) return false;
  const params = Number(m[1]);
  return Number.isFinite(params) && params >= 14;
}

export function estimateGnPerToken(modelSlug = '') {
  const s = String(modelSlug || '').toLowerCase();
  if (/(?:^|[-_/])a\d+(?:\.\d+)?b(?:$|[-_/])/i.test(s)) return 7;
  if (/\b70\s*b\b|\b72\s*b\b/.test(s)) return 140;
  if (/\b32\s*b\b/.test(s)) return 66;
  if (/\b27\s*b\b/.test(s)) return 54;
  if (/\b14\s*b\b/.test(s)) return 30;
  if (/\b8\s*b\b|\b9\s*b\b/.test(s)) return 16;
  return 8;
}

export function resolveModelContextBudget(modelSlug = '', contextLength = null) {
  const s = String(modelSlug || '').toLowerCase();
  let ctx = Number(contextLength);
  if (!Number.isFinite(ctx) || ctx <= 0) {
    if (s.includes('32b')) ctx = 16384;
    else if (s.includes('2.5-14b')) ctx = 32768;
    else if (s.includes('27b')) ctx = 65536;
    else ctx = 40960;
  }
  if (ctx <= 16384) {
    return {
      contextLength: ctx,
      tableTargetTokens: 9600,
      maxPromptTokens: 13800,
      maxOutputTokens: 256,
    };
  }
  if (ctx <= 32768) {
    return {
      contextLength: ctx,
      tableTargetTokens: 18500,
      maxPromptTokens: 26500,
      maxOutputTokens: 256,
    };
  }
  return {
    contextLength: ctx,
    tableTargetTokens: 23000,
    maxPromptTokens: 32500,
    maxOutputTokens: 256,
  };
}

/**
 * Bounded Substrate transaction tip aligned with runtime v1014062 (#6378 scaled tip priority).
 * Under v1014062 full blocks rank calls cleanly by tip without early u64 saturation cliffs:
 *   - Quiet chain (<15x): 0 FLOP
 *   - Moderate congestion (15x..49x): 0.05 FLOP
 *   - High congestion (>=50x): 0.11 FLOP for opens, 0.15 FLOP for profitable refunds
 * Strictly capped <= 0.20 FLOP.
 */
export function computeOptimalTipPlanck(feeMultiplier = 1, { kind = 'open' } = {}) {
  const m = Number(feeMultiplier);
  if (!Number.isFinite(m) || m < 15) return 0n;
  if (m < 50) return 50_000_000_000_000_000n; // 0.05 FLOP
  if (kind === 'refund') return 150_000_000_000_000_000n; // 0.15 FLOP (<= 0.20 FLOP cap)
  return 110_000_000_000_000_000n; // 0.11 FLOP (<= 0.20 FLOP cap)
}

/**
 * Computes safe multi-turn parallel batch sizing while preserving `minBalanceFlop` gas reserve
 * and honoring live `maxFeeFlop` ceiling. Automatically scales parallel slot count from 1..N
 * based on free balance so the wallet never drains below the solvency floor.
 */
export function resolveMultiTurnBatchPlan({
  targetPerSessionFlop = 1.5,
  requestedParallel = 2,
  freeFlop,
  minBalanceFlop = 1.5,
  feeMultiplier = undefined,
  maxFeeFlop = 1.35,
  minPerSessionFlop = 0.8,
  cachedFreeFlop = null,
  cachedBalanceAt = null,
  nowMs = Date.now(),
}) {
  const target = Number(targetPerSessionFlop) > 0 ? Number(targetPerSessionFlop) : 1.5;
  const reqPar = Math.max(1, Math.min(3, Math.floor(Number(requestedParallel) || 1)));
  const reserve = Number.isFinite(Number(minBalanceFlop)) && Number(minBalanceFlop) >= 0 ? Number(minBalanceFlop) : 1.5;
  const feeCap = Number.isFinite(Number(maxFeeFlop)) && Number(maxFeeFlop) > 0 ? Number(maxFeeFlop) : 0;

  let estGas = 0.055;
  let tipFlop = 0;
  if (feeMultiplier !== undefined) {
    if (feeMultiplier === null || !Number.isFinite(Number(feeMultiplier))) {
      if (feeCap > 0) return { allow: false, effectiveParallel: 0, escrowPerSessionFlop: 0, reason: 'fee_multiplier_unavailable' };
    } else {
      estGas = estimateChannelGasFlop(Number(feeMultiplier));
      tipFlop = Number(computeOptimalTipPlanck(Number(feeMultiplier))) / 1e18;
      if (feeCap > 0 && estGas > feeCap) {
        return {
          allow: false,
          effectiveParallel: 0,
          escrowPerSessionFlop: 0,
          reason: `high_gas_fee (mult=${Number(feeMultiplier).toFixed(1)}x, estGas=${estGas.toFixed(4)} FLOP > maxFee=${feeCap.toFixed(2)} FLOP)`,
        };
      }
    }
  }

  let effectiveFree = freeFlop !== null && freeFlop !== undefined && Number.isFinite(Number(freeFlop)) ? Number(freeFlop) : null;
  let usedCache = false;
  if (effectiveFree === null) {
    const cached = Number(cachedFreeFlop);
    const cachedMs = Date.parse(cachedBalanceAt || '');
    if (Number.isFinite(cached) && Number.isFinite(cachedMs) && nowMs - cachedMs < 3 * 3600 * 1000) {
      effectiveFree = cached;
      usedCache = true;
    } else if (reserve > 0) {
      return { allow: false, effectiveParallel: 0, escrowPerSessionFlop: 0, reason: 'balance_rpc_unavailable' };
    } else {
      return { allow: true, effectiveParallel: 1, escrowPerSessionFlop: target, reason: 'balance_unknown_proceed' };
    }
  }

  // Bare openChannel weighs less than profiled-offer openChannel (which estGas is calibrated on),
  // and `reserve` already sits behind every session; a tight 3% fee buffer avoids starving 2.5 FLOP tiers.
  const perSessionGasHeadroom = Number((estGas * 1.03 + tipFlop).toFixed(4));
  const spendable = effectiveFree - reserve - (usedCache ? 0.5 : 0);
  const fullSlotCost = target + perSessionGasHeadroom;

  if (spendable >= fullSlotCost) {
    const slots = Math.max(1, Math.min(reqPar, Math.floor(spendable / fullSlotCost)));
    return {
      allow: true,
      effectiveParallel: slots,
      escrowPerSessionFlop: Number(target.toFixed(4)),
      estimatedGasPerSessionFlop: Number((estGas + tipFlop).toFixed(4)),
      reason: slots < reqPar ? 'scaled_parallel_to_balance' : usedCache ? 'cached_balance_cushion' : 'ok',
    };
  }

  const singleScaledEscrow = Number((spendable - perSessionGasHeadroom).toFixed(4));
  if (singleScaledEscrow >= minPerSessionFlop) {
    return {
      allow: true,
      effectiveParallel: 1,
      escrowPerSessionFlop: singleScaledEscrow,
      estimatedGasPerSessionFlop: Number((estGas + tipFlop).toFixed(4)),
      reason: 'scaled_escrow_to_reserve',
    };
  }

  return {
    allow: false,
    effectiveParallel: 0,
    escrowPerSessionFlop: 0,
    reason: `low_balance_reserve (free=${effectiveFree.toFixed(4)} FLOP, reserve=${reserve.toFixed(2)} FLOP, minNeed=${(minPerSessionFlop + perSessionGasHeadroom).toFixed(2)} FLOP)`,
  };
}

/**
 * Exact on-chain bare `openChannel` sizing plan:
 *   floor = capacity.rate * maxDuration * unconsentedReservationTariff
 * Leaves a 2% escrow safety margin so minor rate rounding never causes InsufficientEscrow,
 * and rejects miners whose rate cannot sustain `minBlocks` within `escrowFlop` (0 gas lost).
 */
export function computeBareChannelPlan({
  capRate,
  capGflops = null,
  escrowFlop,
  minerMinEscrowFlop = 0,
  unconsentedTariff,
  maxUnconsentedBlocks = 14400n,
  minBlocks = 900n,
  maxBlocks = 2800n,
}) {
  const rate = BigInt(capRate ?? 0n);
  const cap = capGflops !== null && capGflops !== undefined ? BigInt(capGflops) : rate;
  const tariff = BigInt(unconsentedTariff ?? 0n);
  const maxUncons = BigInt(maxUnconsentedBlocks ?? 14400n);
  const minB = BigInt(minBlocks);
  const maxB = BigInt(maxBlocks);
  const budgetFlop = Number(escrowFlop);
  const minMinerFlop = Number(minerMinEscrowFlop) > 0 ? Number(minerMinEscrowFlop) : 0;

  if (!Number.isFinite(budgetFlop) || budgetFlop <= 0) {
    return { fits: false, reason: 'invalid_escrow_budget' };
  }
  if (minMinerFlop > budgetFlop + 1e-6) {
    return {
      fits: false,
      reason: `miner_min_escrow_exceeds_budget (${minMinerFlop.toFixed(2)} > ${budgetFlop.toFixed(2)} FLOP)`,
    };
  }
  if (rate <= 0n || cap <= 0n) {
    return { fits: false, reason: 'invalid_miner_capacity' };
  }
  const escrowPlanck = BigInt(Math.round(budgetFlop * 1e6)) * 10n ** 12n;

  if (tariff <= 0n) {
    const windowBlocks = maxB < maxUncons ? maxB : maxUncons;
    return {
      fits: true,
      escrowPlanck,
      escrowFlop: budgetFlop,
      maxDuration: windowBlocks,
      maxSettleableGn: cap * windowBlocks,
      minRequiredEscrowPlanck: 0n,
    };
  }

  const perBlockFloor = rate * tariff;
  const safeEscrow = (escrowPlanck * 98n) / 100n;
  const maxAffordableBlocks = safeEscrow / perBlockFloor;
  if (maxAffordableBlocks < minB) {
    return {
      fits: false,
      reason: `window_too_short_for_multiturn (affordable=${maxAffordableBlocks} < min=${minB} blocks at rate=${rate})`,
    };
  }

  let maxDuration = maxAffordableBlocks;
  if (maxDuration > maxB) maxDuration = maxB;
  if (maxDuration > maxUncons) maxDuration = maxUncons;

  return {
    fits: true,
    escrowPlanck,
    escrowFlop: budgetFlop,
    maxDuration,
    maxSettleableGn: cap * maxDuration,
    minRequiredEscrowPlanck: perBlockFloor * maxDuration,
  };
}

/**
 * Independent trustless audit of a miner's official FLOPScan `/api/miners/<ss58>` record.
 * Rejects blacklisted, inactive, uncalibrated, timeout-heavy, or small-channel-refusing miners.
 */
export function scoreFlopscanMinerRecord(record, { maxSmallEscrowFlop = 2.5 } = {}) {
  if (!record || typeof record !== 'object') {
    return { eligible: false, score: 0, reason: 'missing_record' };
  }
  if (record.blacklisted === true) {
    return { eligible: false, score: 0, reason: 'blacklisted' };
  }
  if (record.isActive === false) {
    return { eligible: false, score: 0, reason: 'inactive' };
  }
  if (Number(record.strikes || 0) >= 2) {
    return { eligible: false, score: 0, reason: 'strikes_high' };
  }
  const calPhase = String(record.calibration?.phase || '');
  if (calPhase && calPhase.toLowerCase() !== 'active') {
    return { eligible: false, score: 0, reason: `calibration_${calPhase.toLowerCase()}` };
  }

  const recent = Array.isArray(record.work?.recentSessions) ? record.work.recentSessions : [];
  let recentSettled = 0;
  let recentRefunded = 0;
  let smallSettled = 0;
  let smallRefunded = 0;
  let totalGn = 0;
  let gnCount = 0;
  let coopCount = 0;

  for (const s of recent.slice(0, 20)) {
    const status = String(s?.status || '').toLowerCase();
    const pay = String(s?.paymentStatus || '').toLowerCase();
    const rawEsc = String(s?.escrow ?? '0').replace(/,/g, '').trim();
    const escFlop = /^\d+$/.test(rawEsc) ? Number(BigInt(rawEsc)) / 1e18 : Number(rawEsc) || 0;
    const isSmall = escFlop > 0 && escFlop <= maxSmallEscrowFlop;
    const isSettled = status === 'settled' || pay === 'paid' || status === 'closed';
    const isRefunded =
      status.includes('timedout') ||
      status.includes('timed_out') ||
      status.includes('timeout') ||
      status.includes('refund') ||
      status.includes('expired');

    if (isSettled) {
      recentSettled += 1;
      if (isSmall) smallSettled += 1;
      if (s?.cooperative === true) coopCount += 1;
      const rawGn = String(s?.aggregateGn ?? '0').replace(/,/g, '').trim();
      const gnVal = /^\d+$/.test(rawGn) ? Number(rawGn) : 0;
      if (gnVal > 0) {
        totalGn += gnVal;
        gnCount += 1;
      }
    } else if (isRefunded) {
      recentRefunded += 1;
      if (isSmall) smallRefunded += 1;
    }
  }

  if (recentRefunded >= 2 && recentRefunded > recentSettled) {
    return {
      eligible: false,
      score: 0,
      reason: `recent_timeouts_exceed_settled (${recentRefunded} refunded vs ${recentSettled} settled)`,
      recentSettled,
      recentRefunded,
    };
  }
  if (smallRefunded >= 2 && smallSettled === 0) {
    return {
      eligible: false,
      score: 0,
      reason: `small_channel_refuser (${smallRefunded} small refunded, 0 settled)`,
      recentSettled,
      recentRefunded,
    };
  }

  const inFlight = Number(record.work?.inFlight || 0);
  const totalClosed = recentSettled + recentRefunded;
  const successRate = totalClosed > 0 ? recentSettled / totalClosed : 0.75;
  const avgGn = gnCount > 0 ? totalGn / gnCount : 0;
  const coopRate = recentSettled > 0 ? coopCount / recentSettled : 0.8;
  const capGflops = Number(record.calibration?.capGflopsPerSec || 0);

  let score =
    successRate * 45 +
    Math.min(20, Math.log10(Math.max(1, avgGn)) * 2.8) +
    coopRate * 15 +
    Math.min(10, Math.max(0, capGflops / 25000)) -
    Math.min(15, inFlight * 1.5);
  if (smallSettled > 0) score += 8;

  return {
    eligible: true,
    score: Number(score.toFixed(2)),
    reason: 'ok',
    recentSettled,
    recentRefunded,
    smallSettled,
    smallRefunded,
    inFlight,
    avgGn: Math.round(avgGn),
    capGflops,
  };
}

/**
 * Diversifies & softly shuffles top-tier candidates so parallel sessions target distinct miners,
 * distinct endpoints/hosts, and distinct pools (preventing single-miner pile-ups).
 */
export function selectDiversifiedTopMiners(scoredList = [], count = 12, { rng = Math.random } = {}) {
  const list = [...scoredList].sort((a, b) => (Number(b.totalScore) || 0) - (Number(a.totalScore) || 0));
  const seenAddr = new Set();
  const seenHost = new Set();
  const unique = [];

  for (const item of list) {
    if (!item?.address || seenAddr.has(item.address)) continue;
    let host = '';
    try {
      host = new URL(item.endpoint).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (seenHost.has(host)) continue;
    seenAddr.add(item.address);
    seenHost.add(host);
    unique.push({ ...item, hostname: host });
  }

  // Softly shuffle the top tier (top 10) using Fisher-Yates so consecutive runs rotate cleanly
  const topN = Math.min(10, unique.length);
  const head = unique.slice(0, topN);
  for (let i = head.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [head[i], head[j]] = [head[j], head[i]];
  }
  return [...head, ...unique.slice(topN)].slice(0, Math.max(1, Number(count) || 12));
}

// ---------------------------------------------------------------------------
// Local Channel Journal (~/.flop-kit/claims/<addr>-channels.json)
// Guarantees crash-proof timeout recovery even if Flopscan drops events.
// ---------------------------------------------------------------------------
export function getChannelJournalPath(address) {
  const safeAddr = String(address || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(getClaimsDir(), `${safeAddr}-channels.json`);
}

export function loadChannelJournal(address) {
  const p = getChannelJournalPath(address);
  try {
    if (!fs.existsSync(p)) return [];
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveChannelJournal(address, entries) {
  const dir = getClaimsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = getChannelJournalPath(address);
  // Keep latest 150 records bounded on disk
  const trimmed = Array.isArray(entries) ? entries.slice(-150) : [];
  fs.writeFileSync(p, JSON.stringify(trimmed, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  return p;
}

export function upsertChannelJournalEntry(address, entry) {
  const cid = String(entry?.channelId || '').toLowerCase();
  if (!CHANNEL_ID_RE.test(cid)) return null;
  const list = loadChannelJournal(address);
  const nowIso = new Date().toISOString();
  const idx = list.findIndex((e) => String(e?.channelId || '').toLowerCase() === cid);
  const merged = {
    ...(idx >= 0 ? list[idx] : { createdAt: nowIso }),
    ...entry,
    channelId: cid,
    updatedAt: nowIso,
  };
  if (idx >= 0) list[idx] = merged;
  else list.push(merged);
  saveChannelJournal(address, list);
  return merged;
}

// ---------------------------------------------------------------------------
// Structured Multi-Domain Analytical Dataset Generator & Multi-Turn Builder
// ---------------------------------------------------------------------------
function mulberry32(seed) {
  let a = (Number(seed) || 1) >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DATASET_DOMAINS = Object.freeze([
  {
    title: 'Regional Power Grid Substation Telemetry & Demand Forecast Audit',
    regions: ['NORTH-A', 'NORTH-B', 'CENTRAL-C', 'COAST-D', 'SOUTH-E', 'HIGHLAND-F'],
    columns: 'row_id|ts_utc|region|substation|load_mw|gen_mw|freq_hz|volt_kv|loss_pct|alert',
    alerts: ['OK', 'OK', 'OK', 'OK', 'WARN_PEAK', 'WARN_SAG', 'BREACH_FREQ'],
    formatRow: (i, ts, reg, rng, alert) => {
      const sub = `SUB-${String((i % 24) + 1).padStart(2, '0')}`;
      const load = (180 + rng() * 620).toFixed(1);
      const gen = (Number(load) * (0.94 + rng() * 0.14)).toFixed(1);
      const freq = (49.85 + rng() * 0.3).toFixed(3);
      const volt = (218 + rng() * 14).toFixed(1);
      const loss = (1.8 + rng() * 4.4).toFixed(2);
      return `${i}|${ts}|${reg}|${sub}|${load}|${gen}|${freq}|${volt}|${loss}|${alert}`;
    },
  },
  {
    title: 'Maritime Container Terminal Berth Turnaround & Crane Efficiency Log',
    regions: ['ROTTERDAM', 'SINGAPORE', 'BUSAN', 'SHANGHAI', 'ANTWERP', 'TANGIER'],
    columns: 'row_id|ts_utc|port|berth|teu_moves|crane_mph|dwell_hr|wait_hr|fuel_t|status',
    alerts: ['NOMINAL', 'NOMINAL', 'NOMINAL', 'DELAY_WEATHER', 'CONGESTED', 'PRIORITY'],
    formatRow: (i, ts, reg, rng, alert) => {
      const berth = `B-${String((i % 18) + 1).padStart(2, '0')}`;
      const teu = Math.round(450 + rng() * 3800);
      const mph = (24 + rng() * 19).toFixed(1);
      const dwell = (12 + rng() * 54).toFixed(1);
      const wait = (0.5 + rng() * 18).toFixed(1);
      const fuel = (8 + rng() * 42).toFixed(2);
      return `${i}|${ts}|${reg}|${berth}|${teu}|${mph}|${dwell}|${wait}|${fuel}|${alert}`;
    },
  },
  {
    title: 'Semiconductor Wafer Fab Lithography Yield & Defect Metrology Ledger',
    regions: ['FAB-N1', 'FAB-N2', 'FAB-E3', 'FAB-W4', 'FAB-S5', 'FAB-K6'],
    columns: 'row_id|ts_utc|fab|lot_id|node_nm|wafers|yield_pct|defect_d0|temp_c|flag',
    alerts: ['PASS', 'PASS', 'PASS', 'PASS', 'REVIEW_CD', 'HOLD_OVERLAY', 'SCRAP_RISK'],
    formatRow: (i, ts, reg, rng, alert) => {
      const lot = `L${String(1000 + (i % 900))}`;
      const node = [3, 4, 5, 7][i % 4];
      const wafers = 25;
      const yld = (71 + rng() * 27).toFixed(2);
      const d0 = (0.04 + rng() * 0.48).toFixed(3);
      const temp = (20.8 + rng() * 0.9).toFixed(2);
      return `${i}|${ts}|${reg}|${lot}|${node}nm|${wafers}|${yld}|${d0}|${temp}|${alert}`;
    },
  },
  {
    title: 'Distributed GPU Inference Cluster Thermal, Bandwidth & SLA Telemetry',
    regions: ['TYO-01', 'FRA-02', 'IAD-03', 'SIN-04', 'AMS-05', 'SJC-06'],
    columns: 'row_id|ts_utc|dc|rack_gpu|util_pct|vram_gb|tok_s|ttft_ms|temp_c|state',
    alerts: ['HEALTHY', 'HEALTHY', 'HEALTHY', 'WARM', 'THROTTLED', 'QUEUE_SPIKE'],
    formatRow: (i, ts, reg, rng, alert) => {
      const rack = `R${String((i % 16) + 1).padStart(2, '0')}-G${i % 8}`;
      const util = (35 + rng() * 64).toFixed(1);
      const vram = (28 + rng() * 51).toFixed(1);
      const toks = (42 + rng() * 145).toFixed(1);
      const ttft = Math.round(90 + rng() * 640);
      const temp = (54 + rng() * 31).toFixed(1);
      return `${i}|${ts}|${reg}|${rack}|${util}|${vram}|${toks}|${ttft}|${temp}|${alert}`;
    },
  },
  {
    title: 'Hydrology River Basin Flood-Gate & Reservoir Discharge Sensor Archive',
    regions: ['DANUBE-U', 'RHINE-M', 'ELBE-N', 'RHONE-S', 'PO-W', 'VISTULA-E'],
    columns: 'row_id|ts_utc|basin|gauge|level_m|flow_m3s|rain_mm|turb_ntu|gate_pct|alert',
    alerts: ['NORMAL', 'NORMAL', 'NORMAL', 'WATCH', 'ADVISORY', 'SPILLWAY'],
    formatRow: (i, ts, reg, rng, alert) => {
      const gauge = `G-${String((i % 30) + 1).padStart(2, '0')}`;
      const lvl = (1.2 + rng() * 7.8).toFixed(2);
      const flow = (65 + rng() * 1450).toFixed(1);
      const rain = (rng() * 48).toFixed(1);
      const turb = (4 + rng() * 88).toFixed(1);
      const gate = Math.round(rng() * 100);
      return `${i}|${ts}|${reg}|${gauge}|${lvl}|${flow}|${rain}|${turb}|${gate}|${alert}`;
    },
  },
  {
    title: 'Intercity High-Speed Rail Corridor Punctuality & Energy Metering Audit',
    regions: ['CORR-NW', 'CORR-NE', 'CORR-SE', 'CORR-SW', 'CORR-ALPS', 'CORR-MED'],
    columns: 'row_id|ts_utc|corridor|train_id|speed_kmh|delay_min|kwh_km|load_pct|fault',
    alerts: ['ONTIME', 'ONTIME', 'ONTIME', 'SIGNAL_HOLD', 'WEATHER_SLOW', 'ROLLING_CHK'],
    formatRow: (i, ts, reg, rng, alert) => {
      const tr = `HS-${String(200 + (i % 120))}`;
      const spd = (140 + rng() * 175).toFixed(1);
      const delay = (rng() < 0.72 ? rng() * 3.5 : 4 + rng() * 29).toFixed(1);
      const kwh = (11.5 + rng() * 8.2).toFixed(2);
      const occ = (38 + rng() * 61).toFixed(1);
      return `${i}|${ts}|${reg}|${tr}|${spd}|${delay}|${kwh}|${occ}|${alert}`;
    },
  },
]);

export const ANALYTICAL_TURN_QUESTIONS = Object.freeze([
  'Summarize the top 3 regions by highest average primary metric and identify the single most anomalous row_id with brief justification (max 120 words).',
  'Compute the approximate share of non-nominal alert rows across the dataset and identify which two regions contribute the largest cluster of warnings.',
  'Compare the first 100 rows against the last 100 rows: note any observable drift in central tendency, tail outliers, or alert frequency.',
  'Identify 3 concrete operational risk patterns linking secondary sensor metrics to warning states, citing specific row_ids.',
  'Rank all 6 regions from most stable to least stable using variance and non-nominal rate, presenting a compact 6-line table.',
  'Isolate the highest-value outlier cohort (top ~5% rows) and recommend two automated alerting thresholds with exact numeric cutoffs.',
  'Detect any paired asset/unit identifiers that appear repeatedly in warning states and propose a prioritized maintenance order.',
  'Estimate the median and upper-quartile range for the primary numeric metric in the first region versus the last region.',
  'Flag any potential data-quality inconsistencies or boundary-value clusters that warrant sensor recalibration.',
  'Construct a concise executive SLA scorecard (5 bullet points max) covering availability, tail latency/load, and alert density.',
  'Compare middle-window rows (around the midpoint row_id) against early rows to check whether stress spikes are clustered or uniform.',
  'Synthesize all findings from prior turns into a 4-item engineering action plan ordered by impact and implementation effort.',
  'Which single region exhibits the sharpest trade-off between throughput/load and secondary efficiency loss? Cite 3 representative row_ids.',
  'Propose a two-tier anomaly detection rule (warning vs critical) grounded strictly in the observed numeric ranges of this table.',
  'Evaluate whether warning events correlate more strongly with peak primary metric values or with secondary degradation metrics.',
  'Provide a final 80-word quantitative audit sign-off confirming the dominant risk driver and recommended monitoring cadence.',
]);

/**
 * Generates a structured analytical telemetry table sized closely to `targetTokens`
 * (using ~3.6 chars/token empirical ratio for dense pipe-delimited numeric tables so it stays
 * safely within model context windows and well under the 2MB turn body cap).
 */
export function generateAnalyticalTable({ seed = 1, targetTokens = 20000 } = {}) {
  const rng = mulberry32(seed);
  const domain = DATASET_DOMAINS[Math.abs(Number(seed) || 0) % DATASET_DOMAINS.length];
  const clampedTokens = Math.max(2000, Math.min(28000, Number(targetTokens) || 20000));
  // Pipe-delimited numeric tables tokenize denser (~2.6-3.2 chars/token on Qwen BPE) than English prose!
  // Using 2.85 chars/token guarantees we never accidentally overflow model context!
  const targetChars = Math.round(clampedTokens * 2.85);
  const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0) + (Math.abs(Number(seed) || 0) % 1000) * 60_000;

  const lines = [
    `DATASET: ${domain.title} (seed=${seed})`,
    'FORMAT: Pipe-delimited verified telemetry rows for multi-turn quantitative audit.',
    domain.columns,
  ];
  let totalChars = lines.reduce((acc, l) => acc + l.length + 1, 0);
  let rowId = 1;

  while (totalChars < targetChars) {
    const reg = domain.regions[Math.floor(rng() * domain.regions.length)];
    const alert = domain.alerts[Math.floor(rng() * domain.alerts.length)];
    const ts = new Date(baseMs + rowId * 60_000).toISOString().slice(0, 16) + 'Z';
    const row = domain.formatRow(rowId, ts, reg, rng, alert);
    lines.push(row);
    totalChars += row.length + 1;
    rowId += 1;
  }

  return {
    domainTitle: domain.title,
    rowCount: rowId - 1,
    charCount: totalChars,
    estTokens: Math.round(totalChars / 2.85),
    text: lines.join('\n'),
  };
}

export function estimateMessageTokens(messages = []) {
  let chars = 0;
  for (const m of messages) {
    chars += String(m?.content || '').length + 24;
  }
  return Math.ceil(chars / 2.85);
}

/**
 * Builds a context-safe multi-turn `messages` array keeping the full analytical table in Turn 1
 * and sliding recent Q/A history pairs so every turn stays strictly under `maxPromptTokens`.
 */
export function buildMultiTurnMessages({
  tableText,
  turnIndex = 0,
  historyPairs = [],
  maxPromptTokens = 32000,
}) {
  const systemMsg = {
    role: 'system',
    content:
      'You are a precise quantitative telemetry auditor. Answer concisely in plain text using only the dataset provided in the conversation. Cite specific row_ids and metrics; stay under 160 words.',
  };
  const qIdx = Math.abs(Number(turnIndex) || 0) % ANALYTICAL_TURN_QUESTIONS.length;
  const currentQuestion = ANALYTICAL_TURN_QUESTIONS[qIdx];

  const baseUserMsg = {
    role: 'user',
    content: `${tableText}\n\nTURN 1 QUESTION:\n${ANALYTICAL_TURN_QUESTIONS[0]}`,
  };

  if (turnIndex === 0 || !Array.isArray(historyPairs) || historyPairs.length === 0) {
    return [systemMsg, { role: 'user', content: `${tableText}\n\nQUESTION:\n${currentQuestion}` }];
  }

  // Keep up to the most recent 4 Q/A pairs, trimming oldest if approaching maxPromptTokens
  const recentPairs = historyPairs.slice(-4).map((p) => ({
    q: String(p.q || '').slice(0, 320),
    a: String(p.a || '').slice(0, 750),
  }));

  while (recentPairs.length > 0) {
    const candidate = [systemMsg, baseUserMsg];
    for (let i = 0; i < recentPairs.length; i += 1) {
      if (i === 0) {
        candidate.push({ role: 'assistant', content: recentPairs[i].a });
      } else {
        candidate.push({ role: 'user', content: recentPairs[i].q });
        candidate.push({ role: 'assistant', content: recentPairs[i].a });
      }
    }
    candidate.push({ role: 'user', content: `TURN ${turnIndex + 1} QUESTION:\n${currentQuestion}` });
    if (estimateMessageTokens(candidate) <= maxPromptTokens) {
      return candidate;
    }
    recentPairs.shift();
  }

  return [
    systemMsg,
    { role: 'user', content: `${tableText}\n\nTURN ${turnIndex + 1} QUESTION:\n${currentQuestion}` },
  ];
}

// ---------------------------------------------------------------------------
// Fast-Miner Discovery + FLOPScan Independent Audit + /session/info-proof
// ---------------------------------------------------------------------------
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function fetchFlopscanMinerAudit(minerAddress, timeoutMs = 7000) {
  const url = assertOfficialUrl(
    `https://testnet.flopscan.io/api/miners/${encodeURIComponent(minerAddress)}`
  );
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': `${BRANDING.toolName}/${BRANDING.version}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        return await res.json().catch(() => null);
      }
      if (![429, 502, 503, 504].includes(res.status) || attempt === 2) return null;
    } catch {
      if (attempt === 2) return null;
    }
    await new Promise((r) => setTimeout(r, 800 * attempt));
  }
  return null;
}

async function probeMinerInfoProof(candidate, expectedGenesisNo0x, timeoutMs = 5500, { allowAnyModel = false } = {}) {
  const started = Date.now();
  try {
    const safeBase = assertSafeHttpsEndpoint(candidate.endpoint);
    const challenge = crypto.randomBytes(32).toString('hex');
    const res = await fetch(`${safeBase}/session/info-proof`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': `${BRANDING.toolName}/${BRANDING.version}`,
      },
      body: JSON.stringify({ challenge }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const proof = await res.json().catch(() => null);
    if (!proof || proof.ready !== true) return null;
    const genesis = String(proof.genesis_hash || '').replace(/^0x/i, '').toLowerCase();
    if (genesis !== expectedGenesisNo0x) return null;
    const enclaveKey = String(proof.enclave_key || '').replace(/^0x/i, '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(enclaveKey)) return null;
    const accountHex = String(proof.account_id || '').replace(/^0x/i, '').toLowerCase();
    const expectedPubHex = Buffer.from(ss58ToPublicKey(candidate.address)).toString('hex').toLowerCase();
    if (accountHex !== expectedPubHex) return null;
    const modelId = proof.model_identity;
    if (!modelId || typeof modelId !== 'object' || !modelId.model_hash) return null;
    const slug = String(modelId.requested_slug || candidate.model || '');
    if (!allowAnyModel && !isHighGnDenseModel(slug)) return null;

    return {
      ...candidate,
      endpoint: safeBase,
      model: slug,
      modelHash: `0x${String(modelId.model_hash).replace(/^0x/i, '').toLowerCase()}`,
      decodePolicyHash: modelId.decode_policy_hash
        ? `0x${String(modelId.decode_policy_hash).replace(/^0x/i, '').toLowerCase()}`
        : null,
      backendModelName: modelId.backend_model_name ? String(modelId.backend_model_name) : null,
      enclaveKey: `0x${enclaveKey}`,
      precision: Number(modelId.precision),
      probeLatencyMs: Date.now() - started,
      proofVerified: true,
    };
  } catch {
    return null;
  }
}

/**
 * Pure directory entry eligibility filter for opted-in #2919 miners.
 * Treats `free_slots: null` / `capacity_free_slots: null` as unknown (NOT 0!) so
 * healthy `capacity_fits: true` miners proceed to authoritative zero-gas on-chain
 * `readMinerCapacity(api, miner)` verification instead of being falsely discarded.
 */
export function isDirectoryMinerEligible(m, { maxFlop = 1.5, allowAnyModel = false, minFreeSlots = 2 } = {}) {
  if (!m || typeof m !== 'object') return false;
  if (!SS58_RE.test(String(m.miner || ''))) return false;
  if (m.ready === false || m.workerReady === false) return false;
  if (m.gasPaused || m.tempPaused || m.floatPaused || m.lowSettlePaused || m.feePaused || m.degraded) return false;
  if (m.offerOnly === true || m.solvencyOk === false || m.capacity_fits === false) return false;
  const model = String(m.model || '').trim();
  if (!allowAnyModel && !isHighGnDenseModel(model)) return false;
  const minEsc = Number(m.minEscrowFlop ?? m.min_escrow_flop ?? 0);
  if (Number.isFinite(minEsc) && minEsc > Number(maxFlop) + 0.01) return false;
  const rawFree = m.free_slots ?? m.capacity_free_slots;
  if (rawFree !== null && rawFree !== undefined && rawFree !== '') {
    const freeSlotsNum = Number(rawFree);
    if (Number.isFinite(freeSlotsNum) && freeSlotsNum < minFreeSlots) return false;
  }
  return true;
}

export async function discoverAndScoreFastMiners({
  maxFlop = 1.5,
  parallelCount = 2,
  maxPoolSize = 18,
  timeoutMs = 12000,
  allowAnyModel = false,
} = {}) {
  const expectedGenesisNo0x = NETWORKS.testnet.expectedGenesis.replace(/^0x/i, '').toLowerCase();
  const rawByMiner = new Map();

  // 1) Opted-in #2919 direct-HTTPS miner directory
  let dirCount = 0;
  try {
    const dirUrl = assertSafeHttpsEndpoint(OPTED_IN_MINER_DIRECTORY_URL);
    const res = await fetch(dirUrl, {
      headers: { 'User-Agent': `${BRANDING.toolName}/${BRANDING.version}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      const json = await res.json().catch(() => null);
      const list = Array.isArray(json?.miners) ? json.miners : Array.isArray(json?.data) ? json.data : [];
      dirCount = list.length;
      for (const m of list) {
        if (!isDirectoryMinerEligible(m, { maxFlop, allowAnyModel, minFreeSlots: Number(maxFlop) <= 3.0 ? 1 : 2 })) continue;
        const model = String(m.model || '').trim();
        const minEsc = Number(m.minEscrowFlop ?? m.min_escrow_flop ?? 0);
        let safeEp;
        try {
          safeEp = assertSafeHttpsEndpoint(m.endpoint);
        } catch {
          continue;
        }
        const gnTok = estimateGnPerToken(model);
        const rawFree = m.free_slots ?? m.capacity_free_slots;
        const freeSlots =
          rawFree !== null && rawFree !== undefined && rawFree !== '' && Number.isFinite(Number(rawFree))
            ? Number(rawFree)
            : 4;
        const totalSlots = Number(m.total_slots ?? m.maxConcurrentSessions ?? 16);
        // Prefer miners with fewer split slots (higher per-channel G_n/s rate -> faster settlement!)
        const slotSpeedBonus = totalSlots > 0 && totalSlots <= 16 ? 8 : totalSlots <= 24 ? 4 : 0;
        const sr6 = Number(m.successRate6h ?? m.successRate24h ?? 80);
        const settled6 = Number(m.settled6h ?? m.settled24h ?? 0);
        const lat = Number(m.latencyMs ?? 500);
        // Prefer high-reliability, high-free-slot, faster-settling, low-latency dense large models
        const dirScore =
          Math.min(35, sr6 * 0.35) +
          Math.min(20, Math.log10(Math.max(1, settled6 + 1)) * 8) +
          Math.min(18, gnTok * 0.28) +
          Math.min(12, Math.max(0, freeSlots) * 1.2) +
          slotSpeedBonus +
          Math.max(0, 10 - lat / 120);

        rawByMiner.set(m.miner, {
          address: m.miner,
          endpoint: safeEp,
          model,
          contextLength: Number(m.contextLength) || null,
          minEscrowFlop: Number.isFinite(minEsc) ? minEsc : 0,
          poolId: String(m.poolId || ''),
          gpu: String(m.gpu || ''),
          freeSlots,
          dirScore: Number(dirScore.toFixed(2)),
          source: 'directory_2919',
        });
      }
    }
  } catch {
    // non-fatal: fall through to official chat relay backup
  }

  // 2) Official FLOP Chat Miner Relay backup (dense large models only)
  try {
    const relayRes = await fetch(assertOfficialUrl('https://chat.flop.network/api/miner-relay'), {
      headers: { 'User-Agent': `${BRANDING.toolName}/${BRANDING.version}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (relayRes.ok) {
      const rj = await relayRes.json().catch(() => null);
      const rows = Array.isArray(rj?.data) ? rj.data : [];
      for (const r of rows) {
        if (!SS58_RE.test(String(r?.miner || '')) || rawByMiner.has(r.miner)) continue;
        if (!isHighGnDenseModel(r.model)) continue;
        rawByMiner.set(r.miner, {
          address: r.miner,
          endpoint: `https://chat.flop.network/api/miner-session/${r.miner}`,
          model: r.model,
          contextLength: null,
          minEscrowFlop: 0,
          poolId: 'chat-relay',
          gpu: '',
          freeSlots: 4,
          dirScore: 35 + estimateGnPerToken(r.model) * 0.25,
          source: 'official_chat_relay',
        });
      }
    }
  } catch {
    // non-fatal
  }

  // Pick a diverse shortlist across pools/hosts before auditing via FLOPScan.
  // Only apply per-pool throttling when >28 candidates exist so small low-escrow pools aren't thinned.
  const preSorted = [...rawByMiner.values()].sort((a, b) => b.dirScore - a.dirScore);
  const shortlist = [];
  if (preSorted.length <= 28) {
    shortlist.push(...preSorted);
  } else {
    const poolCounts = new Map();
    for (const item of preSorted) {
      const pKey = item.poolId || item.address;
      const c = poolCounts.get(pKey) || 0;
      if (c >= 3 && shortlist.length < 28) continue;
      poolCounts.set(pKey, c + 1);
      shortlist.push(item);
      if (shortlist.length >= 28) break;
    }
  }

  // 3) Parallel live cryptographic /session/info-proof verification
  const probed = (
    await mapWithConcurrency(shortlist, 8, (cand) =>
      probeMinerInfoProof(cand, expectedGenesisNo0x, 5500, { allowAnyModel })
    )
  ).filter(Boolean);

  // 4) Independent official FLOPScan audit on live-proven miners
  const audited = await mapWithConcurrency(probed.slice(0, 24), 6, async (cand) => {
    const rec = await fetchFlopscanMinerAudit(cand.address, 6500);
    if (!rec) {
      return {
        ...cand,
        flopscanVerified: false,
        flopscanScore: null,
        totalScore: Number((cand.dirScore + Math.max(0, 8 - cand.probeLatencyMs / 250)).toFixed(2)),
      };
    }
    const audit = scoreFlopscanMinerRecord(rec, { maxSmallEscrowFlop: Math.max(2.5, Number(maxFlop) + 0.5) });
    if (!audit.eligible) {
      return null;
    }
    const totalScore = Number(
      (
        audit.score * 0.65 +
        cand.dirScore * 0.35 +
        estimateGnPerToken(cand.model) * 0.15 +
        Math.max(0, 8 - cand.probeLatencyMs / 250)
      ).toFixed(2)
    );
    return {
      ...cand,
      flopscanVerified: true,
      flopscanScore: audit.score,
      flopscanRecentSettled: audit.recentSettled,
      flopscanRecentRefunded: audit.recentRefunded,
      flopscanInFlight: audit.inFlight,
      totalScore,
    };
  });

  const survivors = audited.filter(Boolean);
  // Always rank FLOPScan-verified miners first, keeping live-proven fallback candidates behind them
  const verifiedOnly = survivors.filter((m) => m.flopscanVerified);
  const unverifiedBackup = survivors.filter((m) => !m.flopscanVerified);
  const targetPool = Math.max(maxPoolSize, parallelCount * 6);
  const topVerified = selectDiversifiedTopMiners(verifiedOnly, targetPool);
  const usedHosts = new Set(topVerified.map((m) => m.hostname));
  const usedAddrs = new Set(topVerified.map((m) => m.address));
  const extraBackup = selectDiversifiedTopMiners(unverifiedBackup, targetPool).filter(
    (m) => !usedAddrs.has(m.address) && !usedHosts.has(m.hostname)
  );
  const selected = [...topVerified, ...extraBackup].slice(0, targetPool);

  return {
    ok: selected.length > 0,
    directoryScanned: dirCount,
    denseEligible: rawByMiner.size,
    proofLiveCount: probed.length,
    flopscanPassedCount: verifiedOnly.length,
    miners: selected,
  };
}

// ---------------------------------------------------------------------------
// Shared-Connection Multi-Turn Parallel Child ESM Worker
// (Zero top-level `return;`, verified by `node --check` in unit tests!)
// ---------------------------------------------------------------------------
export function buildMultiTurnHelperScript() {
  return `
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const cfg = JSON.parse(process.env.FLOP_MT_CFG);
const pw = process.env[cfg.passwordEnvName] || '';
if (!pw) throw new Error('Missing passphrase env var: ' + cfg.passwordEnvName);

const [
  { ApiPromise, WsProvider, Keyring },
  { hexToU8a, u8aToHex },
  { cryptoWaitReady, decodeAddress, randomAsU8a },
  chainMod,
  sessionMod,
  cryptoMod,
  transcriptMod,
  capMod,
  priceMod,
  protoMod,
  httpMod,
  peerMod,
  directChatMod,
  chainTextMod,
] = await Promise.all([
  import(cfg.urls.polkadotApi),
  import(cfg.urls.polkadotUtil),
  import(cfg.urls.polkadotCrypto),
  import(cfg.urls.chain),
  import(cfg.urls.session),
  import(cfg.urls.crypto),
  import(cfg.urls.transcript),
  import(cfg.urls.capacity),
  import(cfg.urls.channelPrice),
  import(cfg.urls.protocol),
  import(cfg.urls.transportHttp),
  import(cfg.urls.peerInfo),
  import(cfg.urls.directChat),
  import(cfg.urls.chainText).catch(() => null),
]);

const chainText = typeof chainTextMod?.chainText === 'function'
  ? chainTextMod.chainText
  : (v) => (v && typeof v.toUtf8 === 'function' ? v.toUtf8() : String(v ?? ''));

const PRECISIONS = ['FP32', 'FP16', 'BF16', 'INT8', 'INT4', 'Mixed'];
const MAX_TURN_BODY_BYTES = httpMod.MAX_SESSION_TURN_BODY_BYTES || 2_000_000;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function logLine(tag, msg) {
  process.stdout.write('[' + new Date().toISOString() + '] [' + tag + '] ' + msg + '\\n');
}

function upsertJournal(entry) {
  try {
    const p = cfg.journalPath;
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    let list = [];
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (Array.isArray(parsed)) list = parsed;
    }
    const cid = String(entry.channelId || '').toLowerCase();
    const nowIso = new Date().toISOString();
    const idx = list.findIndex((e) => String(e?.channelId || '').toLowerCase() === cid);
    const merged = { ...(idx >= 0 ? list[idx] : { createdAt: nowIso }), ...entry, channelId: cid, updatedAt: nowIso };
    if (idx >= 0) list[idx] = merged;
    else list.push(merged);
    fs.writeFileSync(p, JSON.stringify(list.slice(-150), null, 2) + '\\n', { encoding: 'utf8', mode: 0o600 });
  } catch {
    // best-effort crash journal
  }
}

function mulberry32(seed) {
  let a = (Number(seed) || 1) >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildDatasetTable(seed, targetTokens) {
  const rng = mulberry32(seed);
  const domains = [
    {
      title: 'Regional Power Grid Substation Telemetry & Demand Audit',
      regs: ['NORTH-A', 'NORTH-B', 'CENTRAL-C', 'COAST-D', 'SOUTH-E', 'HIGHLAND-F'],
      cols: 'row_id|ts_utc|region|substation|load_mw|gen_mw|freq_hz|volt_kv|loss_pct|alert',
      alerts: ['OK', 'OK', 'OK', 'OK', 'WARN_PEAK', 'WARN_SAG', 'BREACH_FREQ'],
      row: (i, ts, reg, al) => {
        const load = (180 + rng() * 620).toFixed(1);
        const gen = (Number(load) * (0.94 + rng() * 0.14)).toFixed(1);
        return i + '|' + ts + '|' + reg + '|SUB-' + String((i % 24) + 1).padStart(2, '0') + '|' + load + '|' + gen + '|' + (49.85 + rng() * 0.3).toFixed(3) + '|' + (218 + rng() * 14).toFixed(1) + '|' + (1.8 + rng() * 4.4).toFixed(2) + '|' + al;
      },
    },
    {
      title: 'Maritime Container Terminal Berth Turnaround & Crane Efficiency Log',
      regs: ['ROTTERDAM', 'SINGAPORE', 'BUSAN', 'SHANGHAI', 'ANTWERP', 'TANGIER'],
      cols: 'row_id|ts_utc|port|berth|teu_moves|crane_mph|dwell_hr|wait_hr|fuel_t|status',
      alerts: ['NOMINAL', 'NOMINAL', 'NOMINAL', 'DELAY_WEATHER', 'CONGESTED', 'PRIORITY'],
      row: (i, ts, reg, al) =>
        i + '|' + ts + '|' + reg + '|B-' + String((i % 18) + 1).padStart(2, '0') + '|' + Math.round(450 + rng() * 3800) + '|' + (24 + rng() * 19).toFixed(1) + '|' + (12 + rng() * 54).toFixed(1) + '|' + (0.5 + rng() * 18).toFixed(1) + '|' + (8 + rng() * 42).toFixed(2) + '|' + al,
    },
    {
      title: 'Semiconductor Wafer Fab Lithography Yield & Defect Metrology Ledger',
      regs: ['FAB-N1', 'FAB-N2', 'FAB-E3', 'FAB-W4', 'FAB-S5', 'FAB-K6'],
      cols: 'row_id|ts_utc|fab|lot_id|node_nm|wafers|yield_pct|defect_d0|temp_c|flag',
      alerts: ['PASS', 'PASS', 'PASS', 'PASS', 'REVIEW_CD', 'HOLD_OVERLAY', 'SCRAP_RISK'],
      row: (i, ts, reg, al) =>
        i + '|' + ts + '|' + reg + '|L' + (1000 + (i % 900)) + '|' + [3, 4, 5, 7][i % 4] + 'nm|25|' + (71 + rng() * 27).toFixed(2) + '|' + (0.04 + rng() * 0.48).toFixed(3) + '|' + (20.8 + rng() * 0.9).toFixed(2) + '|' + al,
    },
    {
      title: 'Distributed GPU Inference Cluster Thermal, Bandwidth & SLA Telemetry',
      regs: ['TYO-01', 'FRA-02', 'IAD-03', 'SIN-04', 'AMS-05', 'SJC-06'],
      cols: 'row_id|ts_utc|dc|rack_gpu|util_pct|vram_gb|tok_s|ttft_ms|temp_c|state',
      alerts: ['HEALTHY', 'HEALTHY', 'HEALTHY', 'WARM', 'THROTTLED', 'QUEUE_SPIKE'],
      row: (i, ts, reg, al) =>
        i + '|' + ts + '|' + reg + '|R' + String((i % 16) + 1).padStart(2, '0') + '-G' + (i % 8) + '|' + (35 + rng() * 64).toFixed(1) + '|' + (28 + rng() * 51).toFixed(1) + '|' + (42 + rng() * 145).toFixed(1) + '|' + Math.round(90 + rng() * 640) + '|' + (54 + rng() * 31).toFixed(1) + '|' + al,
    },
  ];
  const dom = domains[Math.abs(seed) % domains.length];
  const targetChars = Math.round(Math.max(4000, Math.min(26000, targetTokens)) * 2.85);
  const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0) + (Math.abs(seed) % 1000) * 60_000;
  const lines = ['DATASET: ' + dom.title + ' (seed=' + seed + ')', 'FORMAT: Pipe-delimited telemetry rows for multi-turn quantitative audit.', dom.cols];
  let chars = lines.reduce((a, b) => a + b.length + 1, 0);
  let rowId = 1;
  while (chars < targetChars) {
    const reg = dom.regs[Math.floor(rng() * dom.regs.length)];
    const al = dom.alerts[Math.floor(rng() * dom.alerts.length)];
    const ts = new Date(baseMs + rowId * 60_000).toISOString().slice(0, 16) + 'Z';
    const r = dom.row(rowId, ts, reg, al);
    lines.push(r);
    chars += r.length + 1;
    rowId += 1;
  }
  return lines.join('\\n');
}

function buildMessages(tableText, turnIdx, historyPairs, maxPromptTokens) {
  const questions = cfg.questions;
  const sys = {
    role: 'system',
    content: 'You are a precise quantitative telemetry auditor. Answer concisely in plain text using only the dataset provided. Cite specific row_ids and metrics; keep each reply under 150 words.',
  };
  const q = questions[turnIdx % questions.length];
  if (turnIdx === 0 || historyPairs.length === 0) {
    return [sys, { role: 'user', content: tableText + '\\n\\nTURN 1 QUESTION:\\n' + q }];
  }
  const baseUser = { role: 'user', content: tableText + '\\n\\nTURN 1 QUESTION:\\n' + questions[0] };
  const recent = historyPairs.slice(-4).map((p) => ({ q: String(p.q).slice(0, 300), a: String(p.a).slice(0, 700) }));
  const estTok = (msgs) => Math.ceil(msgs.reduce((acc, m) => acc + String(m.content || '').length + 24, 0) / 2.85);
  while (recent.length > 0) {
    const msgs = [sys, baseUser];
    for (let i = 0; i < recent.length; i += 1) {
      if (i === 0) msgs.push({ role: 'assistant', content: recent[i].a });
      else {
        msgs.push({ role: 'user', content: recent[i].q });
        msgs.push({ role: 'assistant', content: recent[i].a });
      }
    }
    msgs.push({ role: 'user', content: 'TURN ' + (turnIdx + 1) + ' QUESTION:\\n' + q });
    if (estTok(msgs) <= maxPromptTokens) return msgs;
    recent.shift();
  }
  return [sys, { role: 'user', content: tableText + '\\n\\nTURN ' + (turnIdx + 1) + ' QUESTION:\\n' + q }];
}

function extractReplyText(receipt, request) {
  try {
    const rendered = directChatMod.renderDirectChat(receipt, request);
    if (rendered?.content) return String(rendered.content);
  } catch {
    // fallback to raw text decode
  }
  try {
    return new TextDecoder('utf-8').decode(httpMod.decodeTextTurnOutput(receipt.output));
  } catch {
    return '';
  }
}

async function connectVerifiedApi(rpcUrls, expectedGenesis) {
  const provider = new WsProvider(rpcUrls, 3000, {}, 30000);
  const api = await ApiPromise.create({ provider, noInitWarn: true });
  const genesis = api.genesisHash.toHex().toLowerCase();
  if (genesis !== expectedGenesis.toLowerCase()) {
    await api.disconnect();
    throw new Error('RPC genesis mismatch: ' + genesis);
  }
  const waitWs = async (timeoutMs = 25000) => {
    if (api.isConnected) return;
    await new Promise((resolve, reject) => {
      let done = false;
      const fin = (e) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        clearInterval(p);
        e ? reject(e) : resolve();
      };
      const t = setTimeout(() => fin(new Error('WS reconnect timeout')), timeoutMs);
      const p = setInterval(() => { if (api.isConnected) fin(); }, 250);
      api.once?.('connected', () => fin());
    });
  };
  const isBlip = (e) => /WebSocket is not connected|Abnormal Closure|\\b1006\\b|disconnected from ws/i.test(String(e?.message || e || ''));
  const wrap = (obj, name) => {
    const orig = obj?.[name];
    if (typeof orig !== 'function') return;
    const bound = orig.bind(obj);
    const wrapped = async (...args) => {
      for (let a = 0; ; a++) {
        if (!api.isConnected) await waitWs(25000);
        try { return await bound(...args); } catch (e) {
          if (a >= 3 || !isBlip(e)) throw e;
          await waitWs(25000);
          await sleep(400);
        }
      }
    };
    Object.defineProperty(obj, name, { value: wrapped, enumerable: true, configurable: true, writable: true });
  };
  for (const m of ['getFinalizedHead', 'getHeader', 'getBlockHash', 'getBlock']) wrap(api.rpc?.chain, m);
  wrap(api, 'at');
  const keepalive = setInterval(() => {
    if (api.isConnected) api.rpc?.system?.health?.().catch?.(() => {});
  }, 30000);
  keepalive.unref?.();
  return { api, stopKeepalive: () => clearInterval(keepalive) };
}

async function main() {
  await cryptoWaitReady();
  await cryptoMod.ready();
  const ks = JSON.parse(fs.readFileSync(cfg.keystorePath, 'utf8'));
  const pair = new Keyring({ type: 'sr25519' }).addFromJson(ks);
  pair.decodePkcs8(pw);
  const agentPub = decodeAddress(pair.address);

  const { api, stopKeepalive } = await connectVerifiedApi(cfg.rpcUrls, cfg.expectedGenesis);
  const genesisBytes = api.genesisHash.toU8a();

  // Serialized account-nonce signing mutex shared across all parallel slots
  let signQueue = Promise.resolve();
  let lastUsedNonce = -1n;
  const withSignLock = (fn) => {
    const run = signQueue.then(fn, fn);
    signQueue = run.then(() => {}, () => {});
    return run;
  };

  const getFinalizedView = async () => {
    const head = await api.rpc.chain.getFinalizedHead();
    const [at, header] = await Promise.all([api.at(head), api.rpc.chain.getHeader(head)]);
    return { head, at, block: BigInt(header.number.toString()) };
  };

  const mapEvents = (events) =>
    (events || []).map(({ event }) => {
      let names = Array.isArray(event?.data?.names) && event.data.names.length ? event.data.names : [];
      if (!names.length && event?.meta?.fields && typeof event.meta.fields.map === 'function') {
        names = event.meta.fields.map((f) => {
          const n = f?.name;
          if (n == null) return '';
          return typeof n?.isSome === 'boolean' ? (n.isSome ? n.unwrap().toString() : '') : String(n);
        });
      }
      const data = {};
      (event.data || []).forEach((v, i) => {
        const key = String(names[i] || i).replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
        data[key] = typeof v?.toJSON === 'function' ? v.toJSON() : v;
      });
      return { section: event.section, method: event.method, data };
    });

  const submitSignedTx = async (pallet, method, args, { tip = BigInt(cfg.tipPlanck || '0'), waitFinalized = true } = {}) => {
    let settled = false;
    let unsub = null;
    let timer = null;
    let resolveResult;
    let rejectResult;
    const resultPromise = new Promise((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (typeof unsub === 'function') { try { unsub(); } catch {} }
      err ? rejectResult(err) : resolveResult(val);
    };

    // Hold the signing mutex ONLY while reserving nonce + broadcasting to the node (~0.3s),
    // so parallel slots await block inclusion & finality concurrently!
    await withSignLock(async () => {
      const tx = api.tx[pallet][method](...args);
      const head = await api.rpc.chain.getFinalizedHead();
      const header = await api.rpc.chain.getHeader(head);
      const eraBirth = Number(header.number.toString());
      const era = api.registry.createType('ExtrinsicEra', { current: eraBirth, period: 128 });
      const chainNext = BigInt((await api.rpc.system.accountNextIndex(pair.address)).toString());
      const useNonce = chainNext > lastUsedNonce ? chainNext : lastUsedNonce + 1n;
      timer = setTimeout(() => finish(new Error(pallet + '.' + method + ' timed out waiting for block inclusion (180s)')), 180_000);
      try {
        unsub = await tx.signAndSend(pair, { nonce: useNonce.toString(), blockHash: head, era, tip }, (cb) => {
          if (cb.isError) {
            return finish(new Error(pallet + '.' + method + ' status error: ' + cb.status.type));
          }
          if (cb.status.isInBlock || cb.status.isFinalized) {
            if (cb.dispatchError) {
              const errMsg = cb.dispatchError.isModule
                ? JSON.stringify(api.registry.findMetaError(cb.dispatchError.asModule))
                : cb.dispatchError.toString();
              return finish(new Error(pallet + '.' + method + ' dispatchError: ' + errMsg));
            }
            if (!waitFinalized || cb.status.isFinalized) {
              return finish(null, {
                txHash: cb.txHash.toHex(),
                blockHash: (cb.status.isFinalized ? cb.status.asFinalized : cb.status.asInBlock).toHex(),
                events: mapEvents(cb.events),
              });
            }
          }
        });
        lastUsedNonce = useNonce;
      } catch (e) {
        finish(e);
        throw e;
      }
    });

    return resultPromise;
  };

  // Read chain constants once
  const initView = await getFinalizedView();
  const ccConsts = initView.at.consts.computeChannel;
  const basePerTurn = BigInt(ccConsts.basePerTurn.toString());
  const unconsentedTariff = ccConsts.unconsentedReservationTariff ? BigInt(ccConsts.unconsentedReservationTariff.toString()) : 0n;
  const maxUnconsentedBlocks = ccConsts.maxUnconsentedSessionBlocks ? BigInt(ccConsts.maxUnconsentedSessionBlocks.toString()) : 14400n;
  const maxSettlementTurns = Number(ccConsts.maxSettlementTurns?.toString?.() || 1024);

  // Resolve verified model identities from on-chain modelRegistry once (keyed by lowercase modelHash)
  const modelIdentities = new Map();
  const regEntries = await initView.at.query.modelRegistry.models.entries();
  for (const [storageKey, raw] of regEntries) {
    if (!raw.isSome) continue;
    const entry = raw.unwrap();
    if (entry.status.toString() !== 'Verified') continue;
    const modelHashBytes = storageKey.args[0].toU8a(true);
    const modelHashHex = u8aToHex(modelHashBytes).toLowerCase();
    const regName = chainText(entry.get?.('modelName') ?? entry.modelName);
    const regVer = chainText(entry.get?.('version') ?? entry.version);
    const policies = await initView.at.query.modelRegistry.allowedDecodePolicies(modelHashBytes);
    const allowedPolicies = policies.isSome ? Array.from(policies.unwrap(), (p) => p.toU8a(true)) : [];
    const byPrecision = new Map();
    for (const prec of entry.supportedPrecisions || []) {
      const code = protoMod.modelPrecisionCode(prec.toString());
      const root = await initView.at.query.modelRegistry.measuredRoots(modelHashBytes, PRECISIONS[code]);
      if (root.isSome) {
        byPrecision.set(code, root.unwrap().toU8a(true));
      }
    }
    modelIdentities.set(modelHashHex, {
      registryModel: regName,
      registryVersion: regVer,
      modelHash: modelHashBytes,
      allowedPolicies,
      byPrecision,
    });
  }

  const readChannelSnapshot = async (channelIdBytes) => {
    const { at, block } = await getFinalizedView();
    const raw = await at.query.computeChannel.channels(channelIdBytes);
    if (!raw.isSome) return { block, channel: null };
    const c = raw.unwrap();
    const q = at.query.computeChannel;
    const [policy, authored, snap, accepted, forward, pinned] = await Promise.all([
      q.channelDecodePolicies(channelIdBytes),
      q.channelAuthoredOpenedAt(channelIdBytes),
      q.channelCalibrationSnapshots(channelIdBytes),
      at.query.hwCalibration.benchmarkBurstCaps(c.miner),
      q.forwardPositions?.(channelIdBytes),
      priceMod.runtimePinsChannelPrice(at) ? q.channelPricePerGn(channelIdBytes) : undefined,
    ]);
    const current = accepted.isSome ? accepted.unwrap() : null;
    const lease = BigInt(at.consts.hwCalibration.calibrationLeaseBlocks.toString());
    const currentCap = current && block < BigInt(current.acceptedAt.toString()) + lease
      ? BigInt(current.capGflopsPerSec.toString()) : null;
    return {
      block,
      channel: {
        state: c.state.type,
        miner: c.miner.toString(),
        escrow: BigInt(c.escrow.toString()),
        openedAt: BigInt(c.openedAt.toString()),
        maxDuration: BigInt(c.sla.maxDuration.toString()),
        authoredOpenedAt: BigInt((authored.isSome ? authored.unwrap() : c.openedAt).toString()),
        snapshotCap: snap.isSome ? BigInt(snap.unwrap().capGflopsPerSec.toString()) : null,
        currentCap,
        decodePolicyHash: policy.isSome ? policy.unwrap().toU8a(true) : new Uint8Array(),
        pricePerGn: priceMod.resolveChannelPricePerGn({
          forward: !!forward?.isSome,
          pinned: pinned?.isSome ? BigInt(pinned.unwrap().toString()) : null,
        }),
      },
    };
  };

  // Shared candidate queue across parallel workers so no two slots pick the same miner or host
  let nextCandIdx = 0;
  const claimedHosts = new Set();
  const claimedMiners = new Set();
  const skippedCandidates = [];
  const slotResults = [];

  const claimNextCandidate = () => {
    while (nextCandIdx < cfg.candidates.length) {
      const cand = cfg.candidates[nextCandIdx++];
      const host = cand.hostname || cand.endpoint;
      if (claimedMiners.has(cand.address) || claimedHosts.has(host)) continue;
      claimedMiners.add(cand.address);
      claimedHosts.add(host);
      return cand;
    }
    return null;
  };

  const runSlot = async (slotNum) => {
    const maxAttemptsPerSlot = Math.min(6, cfg.candidates.length);
    let lastErr = null;

    for (let attempt = 1; attempt <= maxAttemptsPerSlot; attempt += 1) {
      const cand = claimNextCandidate();
      if (!cand) break;

      // 1) Zero-gas on-chain capacity pre-flight: require >=2 free slots when ample candidates exist,
      // or >=1 full slot (cap.fits===true) on sparse low-escrow tiers backed by v1014062 #6378 priority tips!
      const cap = await capMod.readMinerCapacity(api, cand.address).catch(() => null);
      const effectiveMinSlots = cfg.candidates.length <= 3 ? 1n : BigInt(cfg.minFreeSlots || 2);
      if (!cap || cap.fits !== true || cap.cap <= 0n || cap.rate <= 0n) {
        skippedCandidates.push({ slot: slotNum, miner: cand.address, reason: cap?.reason || 'capacity_unfit' });
        continue;
      }
      if (cap.free < cap.rate * effectiveMinSlots) {
        skippedCandidates.push({ slot: slotNum, miner: cand.address, reason: 'low_free_slots_' + (cap.free / cap.rate).toString() });
        continue;
      }

      // 2) Compute exact bare openChannel window & escrow plan (0 gas)
      const escrowPlanck = BigInt(cfg.escrowPerSessionPlanck);
      const minBlocks = BigInt(cfg.minDurationBlocks || 900);
      const maxBlocks = BigInt(cfg.maxDurationBlocks || 2800);
      let maxDuration = maxBlocks < maxUnconsentedBlocks ? maxBlocks : maxUnconsentedBlocks;
      if (unconsentedTariff > 0n) {
        const perBlockFloor = cap.rate * unconsentedTariff;
        const safeEscrow = (escrowPlanck * 98n) / 100n;
        const maxAff = safeEscrow / perBlockFloor;
        if (maxAff < minBlocks) {
          skippedCandidates.push({ slot: slotNum, miner: cand.address, reason: 'window_too_short_' + maxAff.toString() });
          continue;
        }
        if (maxAff < maxDuration) maxDuration = maxAff;
      }

      // 3) Resolve verified on-chain modelIdentity & cryptographically verify live /session/info-proof
      const reg = modelIdentities.get(String(cand.modelHash || '').toLowerCase());
      if (!reg) {
        skippedCandidates.push({ slot: slotNum, miner: cand.address, reason: 'model_not_in_registry' });
        continue;
      }
      const measuredRoot = reg.byPrecision.get(Number(cand.precision));
      let decodePolicyHash = reg.allowedPolicies[0];
      if (cand.decodePolicyHash) {
        const wantedPolicy = hexToU8a(cand.decodePolicyHash);
        const matched = reg.allowedPolicies.find((p) => protoMod.u8aEq(p, wantedPolicy));
        if (!matched) {
          skippedCandidates.push({ slot: slotNum, miner: cand.address, reason: 'decode_policy_not_allowed' });
          continue;
        }
        decodePolicyHash = matched;
      }
      if (!measuredRoot || !decodePolicyHash) {
        skippedCandidates.push({ slot: slotNum, miner: cand.address, reason: 'missing_measured_root_or_policy' });
        continue;
      }

      const enclaveKeyBytes = hexToU8a(cand.enclaveKey);
      const expectedIdentity = {
        requestedSlug: cand.model,
        registryModel: reg.registryModel,
        registryVersion: reg.registryVersion,
        modelHash: reg.modelHash,
        precision: Number(cand.precision),
        decodePolicyHash,
        measuredRoot,
        backendModelName: cand.backendModelName || reg.registryModel,
      };
      const fetchMiner = (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set('x-flop-session-key', u8aToHex(enclaveKeyBytes));
        return fetch(input, { ...init, headers });
      };

      let provenInfo;
      try {
        provenInfo = await peerMod.fetchProvenSessionInfo(
          cand.endpoint,
          {
            genesisHash: genesisBytes,
            account: decodeAddress(cand.address),
            minerAddress: cand.address,
            enclaveKey: enclaveKeyBytes,
            modelIdentity: expectedIdentity,
          },
          fetchMiner,
          AbortSignal.timeout(15_000),
          1
        );
      } catch (proofErr) {
        skippedCandidates.push({ slot: slotNum, miner: cand.address, reason: 'info_proof_failed: ' + String(proofErr?.message || proofErr).slice(0, 80) });
        continue;
      }

      // 4) Open bare channel on-chain (ONE extrinsic, directly Open, journaled before broadcast!)
      const seed = randomAsU8a(32);
      const agentKey = cryptoMod.SessionKey.fromSeed(seed);
      const nonceBuf = crypto.randomBytes(8);
      const channelNonce = nonceBuf.readBigUInt64LE(0);
      const expectedCidBytes = transcriptMod.channelIdV1(genesisBytes, agentPub, decodeAddress(cand.address), channelNonce);
      const expectedCidHex = u8aToHex(expectedCidBytes);
      const maxTurnsAllowed = Math.min(maxSettlementTurns, Math.max(cfg.turns + 4, 24));

      upsertJournal({
        channelId: expectedCidHex,
        miner: cand.address,
        endpoint: cand.endpoint,
        model: cand.model,
        escrowPlanck: escrowPlanck.toString(),
        maxDuration: maxDuration.toString(),
        state: 'opening',
      });

      const [, openArgs] = chainMod.bareOpenCall({
        miner: cand.address,
        modelHash: expectedIdentity.modelHash,
        measuredRoot: expectedIdentity.measuredRoot,
        decodePolicyHash: expectedIdentity.decodePolicyHash,
        precision: expectedIdentity.precision,
        enclaveKey: enclaveKeyBytes,
        agentKey: agentKey.publicKey,
        maxTurns: maxTurnsAllowed,
        maxDuration,
        reattestEvery: 1,
        escrow: escrowPlanck,
        nonce: channelNonce,
        settlementClass: 'Standard',
      });

      let openRes;
      try {
        logLine('MT-OPEN', 'slot=' + slotNum + ' miner=' + cand.address + ' model=' + cand.model + ' escrow=' + (Number(escrowPlanck) / 1e18).toFixed(2) + ' window=' + maxDuration.toString() + 'b cap=' + cap.cap.toString() + ' rate=' + cap.rate.toString());
        openRes = await submitSignedTx('computeChannel', 'openChannel', openArgs, { waitFinalized: true });
      } catch (openErr) {
        lastErr = String(openErr?.message || openErr);
        logLine('MT-OPEN-ERR', 'slot=' + slotNum + ' miner=' + cand.address + ' err=' + lastErr.slice(0, 180));
        // If rejected on-chain before opening, mark failed and move cleanly to next candidate
        if (/dispatchError|MinerCapacityFullyReserved|InsufficientEscrow/i.test(lastErr)) {
          upsertJournal({ channelId: expectedCidHex, state: 'open_failed', error: lastErr.slice(0, 160) });
          continue;
        }
        // Slow-network inclusion recovery: check if expected channel actually landed Open on-chain!
        const lateCheck = await readChannelSnapshot(expectedCidBytes).catch(() => null);
        if (lateCheck?.channel && lateCheck.channel.state === 'Open') {
          logLine('MT-OPEN-ADOPT', 'slot=' + slotNum + ' cid=' + expectedCidHex.slice(0, 14) + ' landed Open on-chain despite slow finality event; proceeding!');
          openRes = { txHash: 'adopted_onchain', blockHash: '', events: [] };
        } else {
          // Ambiguous timeout: leave as 'opening' in journal for refund.js to reconcile safely, and stop this slot
          return { ok: false, slot: slotNum, miner: cand.address, channelId: expectedCidHex, error: lastErr };
        }
      }

      const openEv = openRes.events.find((e) => e.section === 'computeChannel' && e.method === 'ChannelOpened');
      const channelIdHex = typeof openEv?.data?.channelId === 'string' ? openEv.data.channelId : expectedCidHex;
      const channelIdBytes = hexToU8a(channelIdHex);

      // Read finalized opened channel snapshot (pinned pricePerGn + snapshotCap + openedAt)
      let snap = await readChannelSnapshot(channelIdBytes);
      for (let w = 0; w < 6 && (!snap.channel || snap.channel.state !== 'Open'); w += 1) {
        await sleep(1500);
        snap = await readChannelSnapshot(channelIdBytes);
      }
      if (!snap.channel || snap.channel.state !== 'Open') {
        upsertJournal({ channelId: channelIdHex, state: 'orphaned', openTx: openRes.txHash });
        return { ok: false, slot: slotNum, miner: cand.address, channelId: channelIdHex, error: 'opened channel not visible at finalized head' };
      }

      const opened = snap.channel;
      const pricePerGn = opened.pricePerGn;
      const effectiveCap = opened.snapshotCap !== null && opened.currentCap !== null
        ? (opened.snapshotCap < opened.currentCap ? opened.snapshotCap : opened.currentCap)
        : (opened.snapshotCap ?? cap.cap);
      const maxSettleableGn = effectiveCap * opened.maxDuration;
      // Reserve at least 360 blocks (~9 min at 1.6s/blk) before expiry AND cap wait horizon at 1,400 blocks (~36 min)
      // so cooperative settlement + DA publication always finish well inside timeout budgets.
      const expSafeBlocks = opened.maxDuration > 450n ? opened.maxDuration - 360n : (opened.maxDuration * 75n) / 100n;
      const safeCapBlocks = expSafeBlocks < 1400n ? expSafeBlocks : 1400n;
      const safeMaxSettleableGn = effectiveCap * safeCapBlocks;
      upsertJournal({
        channelId: channelIdHex,
        state: 'open',
        openTx: openRes.txHash,
        openedAt: opened.openedAt.toString(),
        expiresAt: (opened.openedAt + opened.maxDuration).toString(),
      });

      logLine('MT-LIVE', 'slot=' + slotNum + ' cid=' + channelIdHex.slice(0, 14) + ' openTx=' + openRes.txHash.slice(0, 14) + ' pricePerGn=' + pricePerGn.toString() + ' maxGn=' + maxSettleableGn.toString());

      // 5) Authenticate HTTP channel session + notify miner + bind transport
      let signedHeaders;
      try {
        signedHeaders = await peerMod.channelSessionAuth(
          cand.endpoint,
          channelIdBytes,
          agentKey,
          provenInfo,
          fetchMiner,
          AbortSignal.timeout(30_000)
        );
        await httpMod.notifyMinerOpen(
          cand.endpoint,
          channelIdBytes,
          agentKey.publicKey,
          {},
          AbortSignal.timeout(70_000),
          signedHeaders,
          fetchMiner
        );
      } catch (connErr) {
        const msg = String(connErr?.message || connErr);
        logLine('MT-CONN-ERR', 'slot=' + slotNum + ' cid=' + channelIdHex.slice(0, 14) + ' err=' + msg.slice(0, 180));
        upsertJournal({ channelId: channelIdHex, state: 'orphaned', error: msg.slice(0, 160) });
        return { ok: false, slot: slotNum, miner: cand.address, channelId: channelIdHex, error: 'connect_failed: ' + msg.slice(0, 180) };
      }

      const transport = new httpMod.HttpSessionTransport(cand.endpoint, 90_000, {
        inferenceTimeoutMs: 210_000,
        requestHeaders: signedHeaders,
        fetchImpl: fetchMiner,
      });
      transport.bind(channelIdBytes);

      const chainClient = new chainMod.ComputeChannelChainClient({
        submit: (pallet, method, args) => submitSignedTx(pallet, method, args, { waitFinalized: true }),
      });

      const session = sessionMod.ChannelSession.fromOpenChannel(
        {
          chain: chainClient,
          transport,
          enclaveKey: enclaveKeyBytes,
          agentKey,
          measuredRoot: expectedIdentity.measuredRoot,
          modelIdentity: provenInfo.modelIdentity || expectedIdentity,
          basePerTurn,
          ackEvery: 1,
          maxUnackedGn: provenInfo.maxUnackedGn ?? 0n,
        },
        {
          channelId: channelIdBytes,
          decodePolicyHash: expectedIdentity.decodePolicyHash,
          escrow: opened.escrow,
          pricePerGn,
        }
      );

      // 6) Execute Multi-Turn Deep-Context Inference Loop (1..cfg.turns)
      const ctxBudget = cand.contextBudget;
      let currentTargetTokens = ctxBudget.tableTargetTokens;
      const seedInt = (Date.now() ^ (slotNum * 2654435761) ^ crypto.randomBytes(4).readUInt32LE(0)) >>> 0;
      let tableText = buildDatasetTable(seedInt, currentTargetTokens);
      const historyPairs = [];
      let turnStopReason = 'completed_target_turns';
      let lastTurnGn = 0n;

      for (let tIdx = 0; tIdx < cfg.turns; tIdx += 1) {
        // Check remaining channel blocks (keep >= 210 blocks safety buffer for cooperative close & DA)
        const curSnap = await readChannelSnapshot(channelIdBytes).catch(() => null);
        if (curSnap) {
          const remaining = opened.openedAt + opened.maxDuration - curSnap.block;
          if (remaining < 210n) {
            turnStopReason = 'safety_deadline_buffer (' + remaining.toString() + 'b left)';
            break;
          }
        }
        // Check remaining escrow & calibrated Gn allowance before launching next turn
        const estNextGn = lastTurnGn > 0n ? lastTurnGn : 900_000n;
        const projGn = session.aggregateGn() + estNextGn;
        if (safeMaxSettleableGn > 0n && projGn > safeMaxSettleableGn) {
          turnStopReason = 'approaching_safe_calibrated_cap';
          break;
        }
        const projPayable = transcriptMod.forceSettlePayable(basePerTurn, session.turnsVerified() + 1, projGn, pricePerGn);
        if (projPayable > opened.escrow) {
          turnStopReason = 'approaching_escrow_cap';
          break;
        }

        let messages = buildMessages(tableText, tIdx, historyPairs, ctxBudget.maxPromptTokens);
        // Omit temperature/top_p so the channel's pinned on-chain decodePolicyHash governs sampling cleanly!
        let request = {
          version: protoMod.STRUCTURED_CHAT_TURN_VERSION,
          model: (provenInfo.modelIdentity || expectedIdentity).requestedSlug,
          messages,
          max_tokens: ctxBudget.maxOutputTokens || 256,
        };
        // Enforce #4334 2MB turn-body safety cap strictly before sending
        let encodedLen = protoMod.encodeChatTurnEnvelope(request).byteLength;
        if (httpMod.sessionTurnBodyBytes(encodedLen) >= MAX_TURN_BODY_BYTES - 32_768) {
          currentTargetTokens = Math.max(5000, Math.floor(currentTargetTokens * 0.7));
          tableText = buildDatasetTable(seedInt, currentTargetTokens);
          messages = buildMessages(tableText, tIdx, historyPairs, ctxBudget.maxPromptTokens);
          request = { ...request, messages };
        }

        let receipt = null;
        let turnElapsedSec = 0;
        for (let retry = 0; retry < 3; retry += 1) {
          const t0 = Date.now();
          try {
            receipt = await session.chatTurn(request, (r) => {
              const nextTurns = session.turnsVerified() + 1;
              const nextTotalGn = session.aggregateGn() + r.gN;
              const pay = transcriptMod.forceSettlePayable(basePerTurn, nextTurns, nextTotalGn, pricePerGn);
              if (pay > opened.escrow) throw new Error('turn tariff exceeds escrow');
              if (maxSettleableGn > 0n && nextTotalGn > maxSettleableGn) throw new Error('turn gn exceeds calibrated channel lifetime');
            });
            turnElapsedSec = (Date.now() - t0) / 1000;
            break;
          } catch (tErr) {
            const errMsg = String(tErr?.message || tErr);
            const isContextOrSize = /context|413|too large|length|exceeds/i.test(errMsg);
            if (isContextOrSize && retry === 0) {
              currentTargetTokens = Math.max(4500, Math.floor(currentTargetTokens * 0.65));
              tableText = buildDatasetTable(seedInt, currentTargetTokens);
              messages = buildMessages(tableText, tIdx, [], ctxBudget.maxPromptTokens);
              request = { ...request, messages };
              continue;
            }
            const isGpuBusy = /429|gpu_busy|turn_queue_timeout|503|overloaded/i.test(errMsg);
            if (isGpuBusy && retry < 2) {
              const waitMs = 12_000 * (retry + 1);
              logLine('MT-RETRY', 'slot=' + slotNum + ' turn=' + (tIdx + 1) + ' backoff=' + (waitMs / 1000) + 's err=' + errMsg.slice(0, 120));
              await sleep(waitMs);
              continue;
            }
            const isRetryable = retry === 0 && !/tariff exceeds|calibrated|receipt|decode policy/i.test(errMsg);
            if (isRetryable) {
              logLine('MT-RETRY', 'slot=' + slotNum + ' turn=' + (tIdx + 1) + ' err=' + errMsg.slice(0, 120));
              await sleep(3000);
              continue;
            }
            logLine('MT-TURN-ERR', 'slot=' + slotNum + ' cid=' + channelIdHex.slice(0, 12) + ' turn=' + (tIdx + 1) + ' err=' + errMsg.slice(0, 160));
            turnStopReason = 'turn_' + (tIdx + 1) + '_err: ' + errMsg.slice(0, 100);
            receipt = null;
            break;
          }
        }

        if (!receipt) break;

        lastTurnGn = receipt.gN;
        const aggGn = session.aggregateGn();
        const estVoucher = (Number(aggGn) * Number(pricePerGn)) / 1e18;
        const replyText = extractReplyText(receipt, request);
        historyPairs.push({ q: cfg.questions[tIdx % cfg.questions.length], a: replyText || 'Summary recorded.' });

        logLine(
          'MT-TURN',
          'slot=' + slotNum +
          ' cid=' + channelIdHex.slice(0, 12) +
          ' turn=' + session.turnsVerified() + '/' + cfg.turns +
          ' turnGn=' + receipt.gN.toString() +
          ' totalGn=' + aggGn.toString() +
          ' estVoucher=' + estVoucher.toFixed(4) +
          ' tok=' + (receipt.promptTokens?.toString?.() || '?') + '+' + (receipt.completionTokens?.toString?.() || '?') +
          ' dt=' + turnElapsedSec.toFixed(1) + 's'
        );

        // Adaptive pacing: if a turn is slow (>50s), shrink table 25% so remaining turns finish smoothly
        if (turnElapsedSec > 50 && currentTargetTokens > 6000) {
          currentTargetTokens = Math.max(6000, Math.floor(currentTargetTokens * 0.75));
          tableText = buildDatasetTable(seedInt, currentTargetTokens);
        }
      }

      // 7) Graceful Settlement (Cooperative first, unilateral forceSettle fallback if needed)
      const verifiedTurns = session.turnsVerified();
      const totalGn = session.aggregateGn();
      if (verifiedTurns === 0 || totalGn <= 0n) {
        upsertJournal({ channelId: channelIdHex, state: 'orphaned', error: 'zero_verified_turns: ' + turnStopReason });
        return { ok: false, slot: slotNum, miner: cand.address, channelId: channelIdHex, error: 'zero_verified_turns (' + turnStopReason + ')' };
      }

      // Wait for calibration burst-cap elapsed-block allowance before requesting settlement
      let scanStartBlock = opened.openedAt;
      let lastWaitLogMs = 0;
      for (;;) {
        const st = await readChannelSnapshot(channelIdBytes);
        if (!st.channel || st.channel.state !== 'Open') break;
        const liveCap = st.channel.snapshotCap !== null && st.channel.currentCap !== null
          ? (st.channel.snapshotCap < st.channel.currentCap ? st.channel.snapshotCap : st.channel.currentCap)
          : (st.channel.snapshotCap ?? effectiveCap);
        const elapsed = st.block > st.channel.authoredOpenedAt ? st.block - st.channel.authoredOpenedAt : 1n;
        const dur = elapsed < st.channel.maxDuration ? elapsed : st.channel.maxDuration;
        if (st.block > st.channel.openedAt + st.channel.maxDuration) break;
        if (liveCap > 0n && totalGn <= liveCap * dur) {
          scanStartBlock = st.block;
          break;
        }
        if (Date.now() - lastWaitLogMs >= 60_000 && liveCap > 0n) {
          lastWaitLogMs = Date.now();
          const needBlocks = (totalGn + liveCap - 1n) / liveCap;
          const remBlocks = needBlocks > elapsed ? needBlocks - elapsed : 0n;
          logLine('MT-WAIT', 'slot=' + slotNum + ' cid=' + channelIdHex.slice(0, 12) + ' gn=' + totalGn.toString() + ' cap=' + liveCap.toString() + ' remBlocks=' + remBlocks.toString());
        }
        await sleep(3000);
      }

      let settlement = null;
      let cooperative = false;
      let settleTx = null;
      try {
        settlement = await session.closeCooperative(async (claim) => {
          const settledWire = await httpMod.notifyMinerClose(
            cand.endpoint,
            claim,
            {},
            AbortSignal.timeout(210_000),
            signedHeaders,
            fetchMiner
          );
          if (!settledWire) return null;
          // Confirm on-chain finality (channel transitions out of Open)
          const waitUntil = Date.now() + 240_000;
          let nextBlk = scanStartBlock;
          while (Date.now() < waitUntil) {
            const st = await readChannelSnapshot(channelIdBytes);
            if (!st.channel || st.channel.state !== 'Open') {
              return {
                channelId: claim.channelId,
                minerPaid: BigInt(settledWire.minerPaid || '0'),
                burned: BigInt(settledWire.burned || '0'),
                aggregateGn: BigInt(settledWire.aggregateGn || claim.aggregateGn.toString()),
                cooperative: true,
                txHash: settledWire.txHash || '',
              };
            }
            if (st.block >= nextBlk) nextBlk = st.block + 1n;
            await sleep(2500);
          }
          // Even if finalized scan lagged slightly, check one last time
          const finalCheck = await readChannelSnapshot(channelIdBytes);
          if (!finalCheck.channel || finalCheck.channel.state !== 'Open') {
            return {
              channelId: claim.channelId,
              minerPaid: BigInt(settledWire.minerPaid || '0'),
              burned: BigInt(settledWire.burned || '0'),
              aggregateGn: BigInt(settledWire.aggregateGn || claim.aggregateGn.toString()),
              cooperative: true,
              txHash: settledWire.txHash || '',
            };
          }
          throw new Error('cooperative settle not finalized within 240s');
        });
        cooperative = Boolean(settlement?.cooperative);
        settleTx = settlement?.txHash || null;
      } catch (closeErr) {
        const cMsg = String(closeErr?.message || closeErr);
        logLine('MT-CLOSE-WARN', 'slot=' + slotNum + ' cid=' + channelIdHex.slice(0, 14) + ' coop_err=' + cMsg.slice(0, 140));
        // Miners on congested 100x blocks often finish DA + TOPLOC + cooperative settle 60-180s after an HTTP timeout.
        // Poll finalized chain state for up to 180s BEFORE ever spending gas on unilateral forceSettle!
        let post = await readChannelSnapshot(channelIdBytes).catch(() => null);
        const graceUntil = Date.now() + 180_000;
        while (post?.channel && post.channel.state === 'Open' && Date.now() < graceUntil) {
          await sleep(4000);
          post = await readChannelSnapshot(channelIdBytes).catch(() => null);
        }
        if (!post?.channel || post.channel.state !== 'Open') {
          cooperative = true;
        } else {
          // Fall back to unilateral force_settle only if still Open after full 180s grace
          try {
            const forced = await session.close();
            settleTx = forced?.txHash || null;
            cooperative = false;
          } catch (fErr) {
            upsertJournal({ channelId: channelIdHex, state: 'orphaned', error: String(fErr?.message || fErr).slice(0, 160) });
            return { ok: false, slot: slotNum, miner: cand.address, channelId: channelIdHex, verifiedTurns, aggregateGn: totalGn.toString(), error: 'close_and_force_failed: ' + String(fErr?.message || fErr).slice(0, 160) };
          }
        }
      }

      const estVoucherFlop = Number(((Number(totalGn) * Number(pricePerGn)) / 1e18).toFixed(6));
      upsertJournal({
        channelId: channelIdHex,
        state: 'settled',
        settleTx,
        cooperative,
        verifiedTurns,
        aggregateGn: totalGn.toString(),
        estVoucherFlop,
      });

      logLine(
        'MT-SETTLED',
        'slot=' + slotNum +
        ' cid=' + channelIdHex.slice(0, 14) +
        ' miner=' + cand.address +
        ' model=' + cand.model +
        ' turns=' + verifiedTurns +
        ' aggregateGn=' + totalGn.toString() +
        ' estVoucher=' + estVoucherFlop.toFixed(4) +
        ' coop=' + cooperative +
        ' stop=' + turnStopReason +
        ' tx=' + (settleTx || 'finalized')
      );

      return {
        ok: true,
        slot: slotNum,
        miner: cand.address,
        endpoint: cand.endpoint,
        model: cand.model,
        channelId: channelIdHex,
        openTx: openRes.txHash,
        settleTx,
        cooperative,
        verifiedTurns,
        aggregateGn: totalGn.toString(),
        pricePerGn: pricePerGn.toString(),
        escrowFlop: Number(opened.escrow) / 1e18,
        estVoucherFlop,
        stopReason: turnStopReason,
      };
    }

    return { ok: false, slot: slotNum, error: lastErr || 'no_eligible_candidate_remaining' };
  };

  try {
    const slotNums = Array.from({ length: Math.max(1, Number(cfg.parallel) || 1) }, (_, i) => i + 1);
    const settled = await Promise.all(slotNums.map((s) => runSlot(s)));
    for (const r of settled) slotResults.push(r);

    const okList = slotResults.filter((r) => r.ok);
    const totalGn = okList.reduce((acc, r) => acc + BigInt(r.aggregateGn || '0'), 0n);
    const totalTurns = okList.reduce((acc, r) => acc + Number(r.verifiedTurns || 0), 0);
    const totalEstVoucher = Number(okList.reduce((acc, r) => acc + Number(r.estVoucherFlop || 0), 0).toFixed(6));
    const totalEscrow = Number(okList.reduce((acc, r) => acc + Number(r.escrowFlop || 0), 0).toFixed(4));

    process.stdout.write(
      '__FLOP_MT_RESULT__' +
        JSON.stringify({
          ok: okList.length > 0,
          settledSessions: okList.length,
          failedSessions: slotResults.length - okList.length,
          skippedCandidates: skippedCandidates.length,
          totalAggregateGn: totalGn.toString(),
          totalVerifiedTurns: totalTurns,
          totalEstVoucherFlop: totalEstVoucher,
          totalEscrowFlop: totalEscrow,
          results: slotResults,
          skippedSample: skippedCandidates.slice(0, 8),
        }) +
        '\\n'
    );
  } finally {
    stopKeepalive();
    await api.disconnect();
  }
}

main().catch((err) => {
  process.stderr.write(String(err?.stack || err?.message || err) + '\\n');
  process.exit(1);
});
`;
}

export async function executeMultiTurnSessions({
  nodeModulesDir,
  keystorePath,
  passwordEnvName,
  address,
  candidates,
  maxFlopPerSession = 1.5,
  turns = 12,
  parallel = 2,
  feeMultiplier = 1,
  activeCliPackage = '',
  timeoutMs = 5_400_000,
  minFreeSlots = 2,
}) {
  const sdkBase = path.join(nodeModulesDir, '@flop-labs', 'sdk', 'dist', 'compute-channel');
  const urls = {
    polkadotApi: pathToFileURL(path.join(nodeModulesDir, '@polkadot', 'api', 'index.js')).href,
    polkadotUtil: pathToFileURL(path.join(nodeModulesDir, '@polkadot', 'util', 'index.js')).href,
    polkadotCrypto: pathToFileURL(path.join(nodeModulesDir, '@polkadot', 'util-crypto', 'index.js')).href,
    chain: pathToFileURL(path.join(sdkBase, 'chain.js')).href,
    session: pathToFileURL(path.join(sdkBase, 'session.js')).href,
    crypto: pathToFileURL(path.join(sdkBase, 'crypto.js')).href,
    transcript: pathToFileURL(path.join(sdkBase, 'transcript.js')).href,
    capacity: pathToFileURL(path.join(sdkBase, 'capacity-reservation.js')).href,
    channelPrice: pathToFileURL(path.join(sdkBase, 'channel-price.js')).href,
    protocol: pathToFileURL(path.join(sdkBase, 'protocol.js')).href,
    transportHttp: pathToFileURL(path.join(sdkBase, 'transport-http.js')).href,
    peerInfo: pathToFileURL(path.join(sdkBase, 'peer-info.js')).href,
    directChat: pathToFileURL(path.join(sdkBase, 'direct-chat.js')).href,
    chainText: pathToFileURL(path.join(nodeModulesDir, '@flop-labs', 'sdk', 'dist', 'chain-text.js')).href,
  };

  const preparedCandidates = (candidates || []).map((c) => ({
    ...c,
    contextBudget: resolveModelContextBudget(c.model, c.contextLength),
  }));

  const escrowPlanck = (BigInt(Math.round(Number(maxFlopPerSession) * 1e6)) * 10n ** 12n).toString();
  const tipPlanck = computeOptimalTipPlanck(feeMultiplier).toString();
  const clampedParallel = Math.max(1, Math.min(3, Math.floor(Number(parallel) || 1)));
  const clampedTurns = Math.max(2, Math.min(32, Math.floor(Number(turns) || 12)));

  const cfg = {
    urls,
    rpcUrls: TESTNET_RPC_FAILOVER_URLS,
    expectedGenesis: NETWORKS.testnet.expectedGenesis,
    keystorePath,
    passwordEnvName,
    journalPath: getChannelJournalPath(address),
    candidates: preparedCandidates,
    escrowPerSessionPlanck: escrowPlanck,
    tipPlanck,
    turns: clampedTurns,
    parallel: clampedParallel,
    minFreeSlots: Math.max(1, Math.floor(Number(minFreeSlots) || 2)),
    minDurationBlocks: 900,
    maxDurationBlocks: 2400,
    questions: ANALYTICAL_TURN_QUESTIONS,
  };

  const helperScript = buildMultiTurnHelperScript();

  const { stdout, stderr, exitCode } = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', helperScript], {
      env: {
        ...process.env,
        NODE_OPTIONS: '--max-old-space-size=400',
        FLOP_MT_CFG: JSON.stringify(cfg),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`Multi-turn batch timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      out += text;
      // Stream live [MT-*] progress lines directly to stdout/journalctl
      for (const line of text.split(/\r?\n/)) {
        if (/\[MT-(?:OPEN|OPEN-ADOPT|LIVE|TURN|TURN-ERR|WAIT|RETRY|CLOSE-WARN|SETTLED|OPEN-ERR|CONN-ERR)\]/.test(line)) {
          process.stdout.write(line + '\n');
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      err += chunk.toString();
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
    throw new Error((stderr || stdout || `exit ${exitCode}`).trim().slice(0, 400));
  }

  const marker = '__FLOP_MT_RESULT__';
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith(marker));
  if (!line) {
    throw new Error('Multi-turn worker returned no result summary');
  }
  const parsed = JSON.parse(line.slice(marker.length));
  return {
    lane: 'direct_multiturn_bare',
    cliPackage: activeCliPackage,
    ...parsed,
  };
}
