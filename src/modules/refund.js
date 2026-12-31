/**
 * Zero-dependency Expired Compute Channel Escrow Scanner & Safe Auto-Refunder (v2.0.0).
 *
 * Recovers Testnet $FLOP left in un-settled, expired `computeChannel` sessions by calling
 * the official on-chain `computeChannel.timeout(channelId)` extrinsic with:
 *   1. Deterministic `channelIdV1(genesis, agent, miner, nonce)` derivation from `tx.params`
 *      for `openChannel`, `openChannelWithOffer`, `openChannelWithProfiledOffer`, and `forceOpen`
 *      (resilient even when Flopscan omits decoded events on `/api/transactions/<hash>`).
 *   2. Local crash-safe channel journal (`~/.flop-kit/claims/<addr>-channels.json`) merge so
 *      opened channels are NEVER lost even during explorer outages.
 *   3. Multi-RPC failover (`testnet.flop.network`, `publicnode`, `rubynodes`, all pinned to
 *      exact Testnet genesis) + bounded optimal saturation tip (#4361) at >=20x/50x gas so
 *      refund transactions enter blocks reliably without 120s mempool starvation.
 *   4. Strict profitability & solvency guards: skips any channel where fee > maxFeeFlop,
 *      net < minNetFlop, deposit < 1.25 * fee, or free balance < 1.15 * fee.
 *
 * Keeps `"dependencies": {}`: on-chain submission reuses the official `@polkadot/api`
 * and `@flop-labs/sdk` cached locally by `@flop-labs/cli`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { c, drawBox, formatNum } from '../ansi.js';
import { BRANDING } from '../branding.js';
import { NETWORKS, OFFICIAL_LINKS } from '../constants.js';
import { assertOfficialUrl, fetchFeeMultiplier } from '../rpc.js';
import { getKeysDir } from './agent.js';
import {
  TESTNET_RPC_FAILOVER_URLS,
  computeOptimalTipPlanck,
  getChannelJournalPath,
  loadChannelJournal,
  upsertChannelJournalEntry,
} from './multiturn.js';

const CHANNEL_ID_RE = /^0x[0-9a-fA-F]{64}$/;
const SS58_RE = /^[1-9A-HJ-NP-Za-km-z]{46,50}$/;

function parseBigIntSafe(val) {
  const s = String(val ?? '0')
    .replace(/,/g, '')
    .trim();
  if (/^0x[0-9a-fA-F]+$/.test(s)) return BigInt(s);
  if (/^[0-9]+$/.test(s)) return BigInt(s);
  return 0n;
}

export function estimateTimeoutFeeFlop(multiplier = 1) {
  const m = Number.isFinite(Number(multiplier)) && Number(multiplier) > 0 ? Number(multiplier) : 1;
  // Calibrated on FLOP Testnet runtime v1014049/v1014058: ~0.0140 FLOP at 1.0x NextFeeMultiplier
  return Number((0.014 * m).toFixed(4));
}

/**
 * Extracts `(miner, nonce)` tuple from a computeChannel open extrinsic's decoded params
 * so we can compute deterministic `channelIdV1(genesis, agent, miner, nonce)` even when
 * explorer `/api/transactions/<hash>` omits event logs.
 */
export function extractOpenSeedFromTxParams(method, params) {
  const m = String(method || '');
  const p = Array.isArray(params) ? params : [];
  if (!p.length) return null;

  // openChannelWithOffer / openChannelWithProfiledOffer: params[0] is SessionOffer { miner, nonce, ... }
  if (m === 'openChannelWithOffer' || m === 'openChannelWithProfiledOffer') {
    const offer = p[0];
    if (offer && typeof offer === 'object') {
      const miner = String(offer.miner || '').trim();
      const rawNonce = String(offer.nonce ?? '').replace(/,/g, '').trim();
      if (SS58_RE.test(miner) && /^\d+$/.test(rawNonce)) {
        return { miner, nonce: rawNonce };
      }
    }
    return null;
  }

  // bare openChannel(miner, modelHash, measuredRoot, decodePolicyHash, precision, enclaveKey, agentKey, sla, escrow, nonce, settlementClass)
  if (m === 'openChannel') {
    const miner = String(p[0] || '').trim();
    const rawNonce = String(p[9] ?? '').replace(/,/g, '').trim();
    if (SS58_RE.test(miner) && /^\d+$/.test(rawNonce)) {
      return { miner, nonce: rawNonce };
    }
    return null;
  }

  // forceOpen(miner, modelHash, measuredRoot, decodePolicyHash, precision, agentKey, sla, escrow, nonce)
  if (m === 'forceOpen') {
    const miner = String(p[0] || '').trim();
    const rawNonce = String(p[8] ?? '').replace(/,/g, '').trim();
    if (SS58_RE.test(miner) && /^\d+$/.test(rawNonce)) {
      return { miner, nonce: rawNonce };
    }
    return null;
  }

  return null;
}

export function extractUnclosedCandidateTxs(transactions = [], agentAddress = '') {
  const arr = Array.isArray(transactions)
    ? transactions
    : Array.isArray(transactions?.data)
      ? transactions.data
      : [];
  const timedOutIds = new Set();
  const openTxs = [];

  for (const tx of arr) {
    if (!tx?.success) continue;
    const sec = String(tx.section || '');
    const meth = String(tx.method || '');
    if (sec === 'computeChannel' && meth === 'timeout') {
      const cid = String(tx.params?.[0] || '').toLowerCase();
      if (CHANNEL_ID_RE.test(cid)) timedOutIds.add(cid);
    } else if (
      sec === 'computeChannel' &&
      (meth.startsWith('openChannel') || meth === 'forceOpen') &&
      (!agentAddress || tx.sender === agentAddress)
    ) {
      const seed = extractOpenSeedFromTxParams(meth, tx.params);
      openTxs.push({
        hash: String(tx.hash || ''),
        timestamp: tx.timestamp ?? null,
        method: meth,
        ...(seed ? { miner: seed.miner, nonce: seed.nonce } : {}),
      });
    }
  }

  return { openTxs, timedOutIds };
}

export function extractChannelIdFromTxDetail(txDetail) {
  const events = Array.isArray(txDetail?.events) ? txDetail.events : [];
  for (const ev of events) {
    if (ev?.section === 'computeChannel') {
      const cid = ev?.data?.channelId ?? (Array.isArray(ev?.data) ? ev.data[0] : null);
      if (typeof cid === 'string' && CHANNEL_ID_RE.test(cid)) {
        return cid.toLowerCase();
      }
    }
  }
  return null;
}

export function parseDepositFlopFromChannelJson(channelJson) {
  if (!channelJson || typeof channelJson !== 'object') return 0;
  const candidates = [
    channelJson.deposit,
    channelJson.escrow,
    channelJson.escrowAmount,
    channelJson.maxCost,
    channelJson.locked,
    channelJson.amount,
  ];
  for (const raw of candidates) {
    if (raw !== undefined && raw !== null) {
      const bi = parseBigIntSafe(raw);
      if (bi > 0n) return Number(bi) / 1e18;
    }
  }
  return 0;
}

export function parseExpiresBlockFromChannelJson(channelJson) {
  if (!channelJson || typeof channelJson !== 'object') return null;
  const raw =
    channelJson.expiresAt ??
    channelJson.expiryBlock ??
    channelJson.deadline ??
    channelJson.timeoutBlock ??
    channelJson.expireAt;
  if (raw !== undefined && raw !== null) {
    const num = Number(String(raw).replace(/,/g, '').trim());
    if (Number.isFinite(num)) return num;
  }
  const openedAt = channelJson.openedAt;
  const maxDur = channelJson.sla?.maxDuration;
  if (openedAt !== undefined && openedAt !== null && maxDur !== undefined && maxDur !== null) {
    const o = Number(String(openedAt).replace(/,/g, '').trim());
    const d = Number(String(maxDur).replace(/,/g, '').trim());
    if (Number.isFinite(o) && Number.isFinite(d)) return o + d;
  }
  return null;
}

export function isChannelStatusOpen(channelHumanOrJson) {
  const st = channelHumanOrJson?.status ?? channelHumanOrJson?.state;
  if (typeof st === 'string') return st.toLowerCase() === 'open';
  if (st && typeof st === 'object') {
    const keys = Object.keys(st).map((k) => k.toLowerCase());
    return keys.includes('open');
  }
  return false;
}

export function evaluateChannelRefund({
  channelId,
  agent,
  expectedAgent,
  isOpen,
  depositFlop,
  expiresAtBlock,
  currentBlock,
  feeFlop,
  availableFreeFlop = undefined,
  maxFeeFlop = 0.1,
  minNetFlop = 0.01,
}) {
  if (!CHANNEL_ID_RE.test(String(channelId || ''))) {
    return { eligible: false, reason: 'invalid_channel_id', netFlop: 0 };
  }
  if (expectedAgent && agent && agent !== expectedAgent) {
    return { eligible: false, reason: 'agent_mismatch', netFlop: 0 };
  }
  if (!isOpen) {
    return { eligible: false, reason: 'not_open', netFlop: 0 };
  }
  if (
    expiresAtBlock !== null &&
    expiresAtBlock !== undefined &&
    Number.isFinite(Number(currentBlock)) &&
    Number(currentBlock) <= Number(expiresAtBlock)
  ) {
    return {
      eligible: false,
      reason: `not_expired (expires #${expiresAtBlock}, head #${currentBlock})`,
      netFlop: 0,
    };
  }
  const dep = Number(depositFlop) || 0;
  const fee = Number(feeFlop) || 0;
  const net = Number((dep - fee).toFixed(4));
  if (fee > maxFeeFlop) {
    return {
      eligible: false,
      reason: `fee_above_cap (${fee.toFixed(4)} > ${maxFeeFlop.toFixed(4)} FLOP)`,
      netFlop: net,
    };
  }
  if (
    availableFreeFlop !== undefined &&
    availableFreeFlop !== null &&
    Number.isFinite(Number(availableFreeFlop)) &&
    Number(availableFreeFlop) < fee * 1.15
  ) {
    return {
      eligible: false,
      reason: `insufficient_free_balance_for_fee (free=${Number(availableFreeFlop).toFixed(4)}, fee=${fee.toFixed(4)} FLOP)`,
      netFlop: net,
    };
  }
  if (net < minNetFlop || dep < fee * 1.25) {
    return {
      eligible: false,
      reason: `unprofitable_dust (deposit=${dep.toFixed(4)}, fee=${fee.toFixed(4)}, net=${net.toFixed(4)} FLOP)`,
      netFlop: net,
    };
  }
  return { eligible: true, reason: 'profitable_expired', netFlop: net };
}

export function findCachedPolkadotNodeModules() {
  const candidates = [
    path.join(os.homedir(), '.npm', '_npx'),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'npm-cache', '_npx') : null,
  ].filter(Boolean);

  for (const root of candidates) {
    if (!fs.existsSync(root)) continue;
    try {
      const entries = fs.readdirSync(root);
      for (const e of entries) {
        const nm = path.join(root, e, 'node_modules');
        if (
          fs.existsSync(path.join(nm, '@polkadot', 'api')) &&
          fs.existsSync(path.join(nm, '@polkadot', 'util-crypto'))
        ) {
          return nm;
        }
      }
    } catch {
      // keep scanning
    }
  }
  return null;
}

async function discoverCandidateChannels(address, limit = 200) {
  // Always merge local crash-safe channel journal first (never misses locally opened channels)
  const journalEntries = loadChannelJournal(address);
  const journalOpenIds = new Set();
  for (const e of journalEntries) {
    const cid = String(e?.channelId || '').toLowerCase();
    const st = String(e?.state || '').toLowerCase();
    if (CHANNEL_ID_RE.test(cid) && ['opening', 'open', 'orphaned'].includes(st)) {
      journalOpenIds.add(cid);
    }
  }

  const listUrl = assertOfficialUrl(
    `https://testnet.flopscan.io/api/accounts/${encodeURIComponent(address)}/transactions?limit=${limit}`
  );
  let res = null;
  let lastStatus = 0;
  let flopscanFailed = false;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      res = await fetch(listUrl, {
        headers: { 'User-Agent': `${BRANDING.toolName}/${BRANDING.version}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
      });
      lastStatus = res.status;
      if (res.ok) break;
      if (![502, 503, 504, 429].includes(res.status) || attempt === 3) break;
    } catch {
      if (attempt === 3) flopscanFailed = true;
    }
    await new Promise((r) => setTimeout(r, attempt * 3500));
  }

  if (flopscanFailed || !res || !res.ok) {
    if (journalOpenIds.size > 0) {
      return {
        openCount: 0,
        timedOutCount: 0,
        voucherMints: null,
        candidateIds: [...journalOpenIds],
        candidateSeeds: [],
        journalCount: journalOpenIds.size,
        fastSkipped: false,
        flopscanWarning: `HTTP ${lastStatus || 0}`,
      };
    }
    throw new Error(`Flopscan transactions query failed: HTTP ${lastStatus}`);
  }

  const txs = await res.json();
  const { openTxs, timedOutIds } = extractUnclosedCandidateTxs(txs, address);

  // Collect deterministic (miner, nonce) seeds from tx.params so channelIdV1 can be derived
  // even when Flopscan omits txDetail.events!
  const candidateSeeds = [];
  const needDetailTxs = [];
  for (const t of openTxs) {
    if (t.miner && t.nonce) {
      candidateSeeds.push({ miner: t.miner, nonce: t.nonce, method: t.method, hash: t.hash });
    } else if (t.hash) {
      needDetailTxs.push(t);
    }
  }

  const candidateIds = new Set(journalOpenIds);
  for (const cid of timedOutIds) candidateIds.delete(cid);

  // Only hit per-tx detail endpoint for open txs that lacked miner/nonce params
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const batchSize = 2;
  for (let i = 0; i < needDetailTxs.length; i += batchSize) {
    const batch = needDetailTxs.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (t) => {
        const dUrl = assertOfficialUrl(
          `https://testnet.flopscan.io/api/transactions/${encodeURIComponent(t.hash)}`
        );
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            const dr = await fetch(dUrl, {
              headers: {
                'User-Agent': `${BRANDING.toolName}/${BRANDING.version}`,
                Accept: 'application/json',
              },
              signal: AbortSignal.timeout(10000),
            });
            if (dr.ok) {
              const dj = await dr.json();
              const cid = extractChannelIdFromTxDetail(dj);
              if (cid && !timedOutIds.has(cid)) {
                candidateIds.add(cid);
              }
              return;
            }
            if (![429, 502, 503, 504].includes(dr.status) || attempt === 3) return;
          } catch {
            if (attempt === 3) return;
          }
          await sleep(attempt * 1200);
        }
      })
    );
    if (i + batchSize < needDetailTxs.length) await sleep(200);
  }

  return {
    openCount: openTxs.length,
    timedOutCount: timedOutIds.size,
    journalCount: journalOpenIds.size,
    candidateIds: [...candidateIds],
    candidateSeeds,
    timedOutIds: [...timedOutIds],
    fastSkipped: false,
  };
}

export function buildRefundWorkerScript() {
  return `
import fs from 'node:fs';
const cfg = JSON.parse(process.env.FLOP_REFUND_CFG);

const [{ ApiPromise, WsProvider, Keyring }, { u8aToHex }, { cryptoWaitReady, decodeAddress }, transcriptMod] = await Promise.all([
  import(cfg.urls.polkadotApi),
  import(cfg.urls.polkadotUtil),
  import(cfg.urls.polkadotCrypto),
  cfg.urls.transcript ? import(cfg.urls.transcript).catch(() => null) : Promise.resolve(null),
]);

const parseBig = (v) => {
  const s = String(v ?? '0').replace(/,/g, '').trim();
  if (/^0x[0-9a-fA-F]+$/.test(s)) return BigInt(s);
  return /^[0-9]+$/.test(s) ? BigInt(s) : 0n;
};
const parseDep = (j) => {
  if (!j || typeof j !== 'object') return 0;
  for (const raw of [j.escrow, j.deposit, j.escrowAmount, j.maxCost, j.locked, j.amount]) {
    if (raw !== undefined && raw !== null) {
      const b = parseBig(raw);
      if (b > 0n) return Number(b) / 1e18;
    }
  }
  return 0;
};
const parseExp = (j) => {
  if (!j || typeof j !== 'object') return null;
  const raw = j.expiresAt ?? j.expiryBlock ?? j.deadline ?? j.timeoutBlock ?? j.expireAt;
  if (raw !== undefined && raw !== null) {
    const n = Number(String(raw).replace(/,/g, '').trim());
    if (Number.isFinite(n)) return n;
  }
  if (j.openedAt != null && j.sla && j.sla.maxDuration != null) {
    const o = Number(String(j.openedAt).replace(/,/g, '').trim());
    const d = Number(String(j.sla.maxDuration).replace(/,/g, '').trim());
    if (Number.isFinite(o) && Number.isFinite(d)) return o + d;
  }
  return null;
};
const isOpenStatus = (h, j) => {
  const st = (h && (h.status ?? h.state)) ?? (j && (j.status ?? j.state));
  if (typeof st === 'string') return st.toLowerCase() === 'open';
  if (st && typeof st === 'object') return Object.keys(st).some((k) => k.toLowerCase() === 'open');
  return false;
};

async function main() {
  await cryptoWaitReady();
  let pair = null;
  if (cfg.execute) {
    const pw = process.env[cfg.passwordEnvName] || '';
    if (!pw) throw new Error('Missing passphrase env var: ' + cfg.passwordEnvName);
    const ks = JSON.parse(fs.readFileSync(cfg.keystorePath, 'utf8'));
    const kr = new Keyring({ type: 'sr25519' });
    pair = kr.addFromJson(ks);
    pair.decodePkcs8(pw);
  }
  const api = await ApiPromise.create({ provider: new WsProvider(cfg.rpcUrls, 3000, {}, 25000), noInitWarn: true });
  try {
    const genesis = api.genesisHash.toHex();
    if (genesis.toLowerCase() !== cfg.expectedGenesis.toLowerCase()) {
      throw new Error('Genesis mismatch: ' + genesis);
    }

    const timedOutSet = new Set((cfg.timedOutIds || []).map((s) => String(s).toLowerCase()));
    const allIdSet = new Set((cfg.channelIds || []).map((s) => String(s).toLowerCase()));
    if (typeof transcriptMod?.channelIdV1 === 'function' && Array.isArray(cfg.candidateSeeds) && cfg.candidateSeeds.length) {
      const genBytes = api.genesisHash.toU8a();
      const agentBytes = decodeAddress(cfg.address);
      for (const seed of cfg.candidateSeeds) {
        try {
          const cidBytes = transcriptMod.channelIdV1(genBytes, agentBytes, decodeAddress(seed.miner), BigInt(seed.nonce));
          const cidHex = u8aToHex(cidBytes).toLowerCase();
          if (!timedOutSet.has(cidHex)) allIdSet.add(cidHex);
        } catch {
          // ignore malformed seed
        }
      }
    }
    const allIds = [...allIdSet];

    const header = await api.rpc.chain.getHeader();
    const curBlock = header.number.toNumber();
    const beforeAcc = await api.query.system.account(cfg.address);
    const beforeFree = Number(beforeAcc.data.free.toBigInt()) / 1e18;
    let runningFree = beforeFree;
    let nextNonce = beforeAcc.nonce.toNumber();

    const inspected = [];
    const refunded = [];
    const skipped = [];
    const tip = BigInt(cfg.tipPlanck || '0');
    const tipFlop = Number(tip) / 1e18;

    for (const id of allIds) {
      const ch = await api.query.computeChannel.channels(id);
      if (ch.isNone) continue;
      const h = ch.toHuman();
      const j = ch.toJSON();
      const open = isOpenStatus(h, j);
      if (!open) continue;
      const dep = parseDep(j);
      const exp = parseExp(j);
      const agent = h?.agent || j?.agent || null;
      const tx = api.tx.computeChannel.timeout(id);
      const info = await tx.paymentInfo(cfg.address);
      const baseFee = Number(info.partialFee.toBigInt()) / 1e18;
      const fee = Number((baseFee + tipFlop).toFixed(4));
      const net = Number((dep - fee).toFixed(4));
      const item = { channelId: id, agent, depositFlop: dep, expiresAtBlock: exp, feeFlop: fee, baseFeeFlop: baseFee, tipFlop, netFlop: net };
      inspected.push(item);

      if (agent && agent !== cfg.address) {
        skipped.push({ ...item, reason: 'agent_mismatch' });
        continue;
      }
      if (exp !== null && curBlock <= exp) {
        skipped.push({ ...item, reason: 'not_expired' });
        continue;
      }
      if (baseFee > cfg.maxFeeFlop) {
        skipped.push({ ...item, reason: 'fee_above_cap' });
        continue;
      }
      if (runningFree < fee * 1.15) {
        skipped.push({ ...item, reason: 'insufficient_free_balance_for_fee' });
        continue;
      }
      if (net < cfg.minNetFlop || dep < fee * 1.25) {
        skipped.push({ ...item, reason: 'unprofitable_dust' });
        continue;
      }

      if (cfg.execute && pair) {
        // Explicit sequential on-chain nonce + tip: replaces any stale untipped tx stuck at current nonce!
        const submitNonce = nextNonce;
        const res = await new Promise((resolve, reject) => {
          let done = false;
          let unsub = null;
          const finish = (err, val) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (typeof unsub === 'function') { try { unsub(); } catch {} }
            err ? reject(err) : resolve(val);
          };
          const timer = setTimeout(() => finish(null, { ok: false, error: 'timeout_tx_wait_expired_90s' }), 90_000);
          tx.signAndSend(pair, { nonce: submitNonce, tip }, ({ status, dispatchError, txHash }) => {
            if (status.isInBlock || status.isFinalized) {
              if (dispatchError) {
                const msg = dispatchError.isModule
                  ? JSON.stringify(api.registry.findMetaError(dispatchError.asModule))
                  : dispatchError.toString();
                finish(null, { ok: false, txHash: txHash.toHex(), error: msg });
              } else {
                finish(null, { ok: true, txHash: txHash.toHex(), blockHash: (status.isInBlock ? status.asInBlock : status.asFinalized).toHex() });
              }
            }
          }).then((u) => { unsub = u; }).catch((e) => finish(null, { ok: false, error: String(e?.message || e) }));
        });
        refunded.push({ ...item, ...res });
        if (res.ok) {
          runningFree = Math.max(0, runningFree + dep - fee);
          nextNonce += 1;
        }
      }
    }

    const afterAcc = await api.query.system.account(cfg.address);
    const afterFree = Number(afterAcc.data.free.toBigInt()) / 1e18;
    process.stdout.write('__FLOP_REFUND_JSON__' + JSON.stringify({
      ok: true,
      checkedCount: allIds.length,
      currentBlock: curBlock,
      beforeFreeFlop: Number(beforeFree.toFixed(4)),
      afterFreeFlop: Number(afterFree.toFixed(4)),
      netGainFlop: Number((afterFree - beforeFree).toFixed(4)),
      openChannels: inspected,
      refunded,
      skipped,
    }) + '\\n');
  } finally {
    await api.disconnect();
  }
}

main().catch((e) => {
  process.stderr.write(String(e?.message || e) + '\\n');
  process.exit(1);
});
`;
}

function runPolkadotRefundWorker({
  nodeModulesDir,
  keystorePath,
  passwordEnvName,
  address,
  channelIds,
  candidateSeeds = [],
  timedOutIds = [],
  execute,
  maxFeeFlop,
  minNetFlop,
  tipPlanck = '0',
}) {
  const transcriptPath = path.join(
    nodeModulesDir,
    '@flop-labs',
    'sdk',
    'dist',
    'compute-channel',
    'transcript.js'
  );
  const urls = {
    polkadotApi: pathToFileURL(path.join(nodeModulesDir, '@polkadot', 'api', 'index.js')).href,
    polkadotUtil: pathToFileURL(path.join(nodeModulesDir, '@polkadot', 'util', 'index.js')).href,
    polkadotCrypto: pathToFileURL(path.join(nodeModulesDir, '@polkadot', 'util-crypto', 'index.js')).href,
    transcript: fs.existsSync(transcriptPath) ? pathToFileURL(transcriptPath).href : null,
  };

  const helperScript = buildRefundWorkerScript();

  const cfg = {
    urls,
    rpcUrls: TESTNET_RPC_FAILOVER_URLS,
    expectedGenesis: NETWORKS.testnet.expectedGenesis,
    keystorePath,
    passwordEnvName,
    address,
    channelIds,
    candidateSeeds,
    timedOutIds,
    execute: Boolean(execute),
    maxFeeFlop,
    minNetFlop,
    tipPlanck,
  };

  const out = execFileSync(process.execPath, ['--input-type=module', '-e', helperScript], {
    env: {
      ...process.env,
      NODE_OPTIONS: '--max-old-space-size=384',
      FLOP_REFUND_CFG: JSON.stringify(cfg),
    },
    encoding: 'utf8',
    timeout: 240000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const marker = '__FLOP_REFUND_JSON__';
  const line = out.split(/\r?\n/).find((l) => l.startsWith(marker));
  if (!line) throw new Error('Refund worker returned no JSON payload');
  return JSON.parse(line.slice(marker.length));
}

export async function runRefundModule(lang = 'en', options = {}) {
  const isTr = lang === 'tr';
  const keystorePath = options.keystore || path.join(getKeysDir(), 'agent-testnet.json');
  const passwordEnvName = options.passwordEnv || 'FLOP_KEYSTORE_PASSWORD';
  const execute = Boolean(options.execute);
  const maxFeeFlop =
    options.maxFeeFlop !== undefined && Number.isFinite(Number(options.maxFeeFlop)) && Number(options.maxFeeFlop) > 0
      ? Number(options.maxFeeFlop)
      : 0.1;
  const minNetFlop =
    options.minNetFlop !== undefined && Number.isFinite(Number(options.minNetFlop)) && Number(options.minNetFlop) >= 0
      ? Number(options.minNetFlop)
      : 0.01;

  let address = String(options.address || '').trim();
  if (!SS58_RE.test(address)) {
    if (!fs.existsSync(keystorePath)) {
      throw new Error(`Keystore not found at ${keystorePath}`);
    }
    address = String(JSON.parse(fs.readFileSync(keystorePath, 'utf8')).address || '').trim();
  }
  if (!SS58_RE.test(address)) {
    throw new Error('Could not resolve valid SS58 Testnet address');
  }

  // 1) Pre-flight live NextFeeMultiplier check (takes ~150ms, 0 MB polkadot RAM)
  const feeInfo = await fetchFeeMultiplier('testnet');
  if (!feeInfo.ok) {
    const out = { ok: false, skipped: true, reason: 'fee_multiplier_unavailable', address };
    if (options.json) console.log(JSON.stringify(out, null, 2));
    else console.log(`[REFUND-SKIP] fee_multiplier_unavailable`);
    return out;
  }
  const estTimeoutFee = estimateTimeoutFeeFlop(feeInfo.multiplier);
  if (estTimeoutFee > maxFeeFlop) {
    const out = {
      ok: true,
      skipped: true,
      reason: `high_gas_fee (mult=${feeInfo.multiplier.toFixed(1)}x, estTimeoutFee=${estTimeoutFee.toFixed(4)} > maxFee=${maxFeeFlop.toFixed(4)} FLOP)`,
      address,
      multiplier: feeInfo.multiplier,
      estTimeoutFee,
    };
    if (options.json) console.log(JSON.stringify(out, null, 2));
    else console.log(`[REFUND-SKIP] ${out.reason}`);
    return out;
  }

  // 2) Resolve candidate channel IDs (explicit --channel OR local journal + Flopscan params/events)
  let candidateIds = [];
  let candidateSeeds = [];
  let timedOutIds = [];
  let scanMeta = null;
  if (options.channel) {
    candidateIds = String(options.channel)
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => CHANNEL_ID_RE.test(s));
    if (!candidateIds.length) {
      throw new Error('Invalid --channel ID (expected 0x + 64 hex chars)');
    }
  } else {
    scanMeta = await discoverCandidateChannels(address);
    candidateIds = scanMeta.candidateIds;
    candidateSeeds = scanMeta.candidateSeeds || [];
    timedOutIds = scanMeta.timedOutIds || [];
    if (candidateIds.length === 0 && candidateSeeds.length === 0) {
      const out = {
        ok: true,
        skipped: true,
        reason: 'no_unclosed_channels_detected',
        address,
        multiplier: feeInfo.multiplier,
        estTimeoutFee,
        scanMeta,
      };
      if (options.json) console.log(JSON.stringify(out, null, 2));
      else console.log(`[REFUND-OK] No unclosed expired channels detected for ${address} (gas=${feeInfo.multiplier.toFixed(1)}x).`);
      return out;
    }
  }

  // 3) Query live chain state (and optionally submit profitable computeChannel.timeout calls with tip)
  const nmDir = findCachedPolkadotNodeModules();
  if (!nmDir) {
    throw new Error(
      'Official @polkadot/api cache not found in ~/.npm/_npx. Run @flop-labs/cli once first (e.g. via flop-kit watcher).'
    );
  }

  const tipPlanck = computeOptimalTipPlanck(feeInfo.multiplier, { kind: 'refund' }).toString();
  const workerRes = runPolkadotRefundWorker({
    nodeModulesDir: nmDir,
    keystorePath,
    passwordEnvName,
    address,
    channelIds: candidateIds,
    candidateSeeds,
    timedOutIds,
    execute,
    maxFeeFlop,
    minNetFlop,
    tipPlanck,
  });

  // Update local channel journal for refunded channels and mark any non-Open journal channels closed
  try {
    const openSet = new Set((workerRes.openChannels || []).map((o) => String(o.channelId || '').toLowerCase()));
    for (const r of workerRes.refunded || []) {
      if (r.ok && r.channelId) {
        upsertChannelJournalEntry(address, {
          channelId: r.channelId,
          state: 'refunded',
          refundTx: r.txHash || null,
        });
      }
    }
    if (fs.existsSync(getChannelJournalPath(address))) {
      for (const entry of loadChannelJournal(address)) {
        const cid = String(entry?.channelId || '').toLowerCase();
        if (['opening', 'open', 'orphaned'].includes(String(entry?.state || '').toLowerCase()) && !openSet.has(cid)) {
          upsertChannelJournalEntry(address, { channelId: cid, state: 'closed_verified' });
        }
      }
    }
  } catch {
    // non-fatal
  }

  const finalOut = {
    ...workerRes,
    address,
    execute,
    multiplier: feeInfo.multiplier,
    estTimeoutFee,
    scanMeta,
    checkedAt: new Date().toISOString(),
  };

  if (options.json) {
    console.log(JSON.stringify(finalOut, null, 2));
  } else {
    const openCount = workerRes.openChannels.length;
    const refOk = workerRes.refunded.filter((r) => r.ok).length;
    console.log(
      drawBox(
        isTr ? 'COMPUTE CHANNEL ESCROW İADE TARAMASI' : 'COMPUTE CHANNEL ESCROW REFUND SCAN',
        [
          `Address:       ${c.white(address)}`,
          `Mode:          ${execute ? c.brightGreen('EXECUTE (on-chain timeout)') : c.cyan('DRY-RUN (pass --execute to refund)')}`,
          `Block / Gas:   #${formatNum(workerRes.currentBlock)} · ${feeInfo.multiplier.toFixed(1)}x (est ${estTimeoutFee.toFixed(4)} FLOP · cap ${maxFeeFlop} FLOP)`,
          `Checked IDs:   ${workerRes.checkedCount ?? candidateIds.length}  |  Open: ${openCount}  |  Refunded: ${c.brightGreen(String(refOk))}  |  Skipped: ${workerRes.skipped.length}`,
          `Balance:       ${workerRes.beforeFreeFlop.toFixed(4)} -> ${c.brightCyan(workerRes.afterFreeFlop.toFixed(4))} FLOP (net ${workerRes.netGainFlop >= 0 ? '+' : ''}${workerRes.netGainFlop.toFixed(4)} FLOP)`,
        ],
        { borderColor: refOk > 0 ? c.green : c.cyan }
      )
    );
    if (!execute && openCount > workerRes.skipped.length) {
      console.log(
        c.yellow(
          isTr
            ? `İade için --execute bayrağını ekle (${OFFICIAL_LINKS.explorerTestnet}).`
            : `Pass --execute to submit profitable computeChannel.timeout calls.`
        )
      );
    }
  }
  return finalOut;
}
