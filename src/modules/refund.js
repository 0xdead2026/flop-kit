/**
 * Zero-dependency Expired Compute Channel Escrow Scanner & Safe Auto-Refunder.
 *
 * Recovers Testnet $FLOP left in un-settled, expired `computeChannel` offers by calling
 * the official on-chain `computeChannel.timeout(channelId)` extrinsic directly against
 * `wss://testnet.flop.network` (verifying exact Testnet genesis hash, never contacting
 * any third-party site or wallet wrapper).
 *
 * Strictly profitable by default:
 *   - Skips any run while live `TransactionPayment.NextFeeMultiplier` puts timeout gas
 *     above `--max-fee-flop` (default `0.10` FLOP).
 *   - For each on-chain `Open` expired channel owned by the wallet, verifies exact
 *     `paymentInfo` partialFee and ONLY submits `timeout(id)` when
 *     `depositFlop - feeFlop >= minNetFlop` (default `0.01` FLOP) AND
 *     `depositFlop >= feeFlop * 1.25` (so dust channels like 0.01 FLOP at 0.014 FLOP gas
 *     are safely skipped instead of losing balance).
 *
 * Keeps `"dependencies": {}`: on-chain submission reuses the official `@polkadot/api`
 * already cached locally by `npx --package @flop-labs/cli@...`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { c, drawBox, formatNum } from '../ansi.js';
import { BRANDING } from '../branding.js';
import { NETWORKS, OFFICIAL_LINKS } from '../constants.js';
import { assertOfficialUrl, fetchFeeMultiplier } from '../rpc.js';
import { getKeysDir } from './agent.js';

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
  // Calibrated on FLOP Testnet runtime v1014049: ~0.0140 FLOP at 1.0x NextFeeMultiplier
  return Number((0.014 * m).toFixed(4));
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
      meth.startsWith('openChannel') &&
      (!agentAddress || tx.sender === agentAddress)
    ) {
      openTxs.push({
        hash: String(tx.hash || ''),
        timestamp: tx.timestamp ?? null,
        method: meth,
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

async function discoverCandidateChannelIdsFromFlopscan(address, limit = 200) {
  const listUrl = assertOfficialUrl(
    `https://testnet.flopscan.io/api/accounts/${encodeURIComponent(address)}/transactions?limit=${limit}`
  );
  let res = null;
  let lastStatus = 0;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      res = await fetch(listUrl, {
        headers: { 'User-Agent': `${BRANDING.toolName}/${BRANDING.version}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
      });
      lastStatus = res.status;
      if (res.ok) break;
      if (![502, 503, 504, 429].includes(res.status) || attempt === 3) break;
    } catch (err) {
      if (attempt === 3) throw err;
    }
    await new Promise((r) => setTimeout(r, attempt * 4000));
  }
  if (!res || !res.ok) {
    throw new Error(`Flopscan transactions query failed: HTTP ${lastStatus}`);
  }
  const txs = await res.json();
  const { openTxs, timedOutIds } = extractUnclosedCandidateTxs(txs, address);

  // Also check finalized voucher mint count: if opens - timeouts <= voucherMints, nothing is unclosed!
  let voucherMints = null;
  try {
    const vUrl = assertOfficialUrl(
      `https://testnet.flopscan.io/api/accounts/${encodeURIComponent(address)}/vouchers?limit=5`
    );
    const vRes = await fetch(vUrl, {
      headers: { 'User-Agent': `${BRANDING.toolName}/${BRANDING.version}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
    if (vRes.ok) {
      const vj = await vRes.json();
      const agentStream = (vj?.streams || []).find(
        (s) => String(s?.source || '').toLowerCase() === 'agent'
      );
      if (agentStream) voucherMints = Number(agentStream.mints || 0);
    }
  } catch {
    voucherMints = null;
  }

  if (
    openTxs.length < limit &&
    voucherMints !== null &&
    openTxs.length - timedOutIds.size <= voucherMints
  ) {
    return {
      openCount: openTxs.length,
      timedOutCount: timedOutIds.size,
      voucherMints,
      candidateIds: [],
      fastSkipped: true,
    };
  }

  const candidateIds = new Set();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const batchSize = 2;
  for (let i = 0; i < openTxs.length; i += batchSize) {
    const batch = openTxs.slice(i, i + batchSize);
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
    if (i + batchSize < openTxs.length) await sleep(200);
  }

  return {
    openCount: openTxs.length,
    timedOutCount: timedOutIds.size,
    voucherMints,
    candidateIds: [...candidateIds],
    fastSkipped: false,
  };
}

function runPolkadotRefundWorker({
  nodeModulesDir,
  keystorePath,
  passwordEnvName,
  address,
  channelIds,
  execute,
  maxFeeFlop,
  minNetFlop,
}) {
  const helperScript = `
const fs = require('fs');
const { ApiPromise, WsProvider, Keyring } = require('@polkadot/api');
const { cryptoWaitReady } = require('@polkadot/util-crypto');

const cfg = JSON.parse(process.env.FLOP_REFUND_CFG);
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

(async () => {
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
  const api = await ApiPromise.create({ provider: new WsProvider(cfg.rpcWs, 5000) });
  try {
    const genesis = api.genesisHash.toHex();
    if (genesis.toLowerCase() !== cfg.expectedGenesis.toLowerCase()) {
      throw new Error('Genesis mismatch: ' + genesis);
    }
    const header = await api.rpc.chain.getHeader();
    const curBlock = header.number.toNumber();
    const beforeAcc = await api.query.system.account(cfg.address);
    const beforeFree = Number(beforeAcc.data.free.toBigInt()) / 1e18;
    let runningFree = beforeFree;

    const inspected = [];
    const refunded = [];
    const skipped = [];

    for (const id of cfg.channelIds) {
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
      const fee = Number(info.partialFee.toBigInt()) / 1e18;
      const net = Number((dep - fee).toFixed(4));
      const item = { channelId: id, agent, depositFlop: dep, expiresAtBlock: exp, feeFlop: fee, netFlop: net };
      inspected.push(item);

      if (agent && agent !== cfg.address) {
        skipped.push({ ...item, reason: 'agent_mismatch' });
        continue;
      }
      if (exp !== null && curBlock <= exp) {
        skipped.push({ ...item, reason: 'not_expired' });
        continue;
      }
      if (fee > cfg.maxFeeFlop) {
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
        const res = await new Promise((resolve, reject) => {
          tx.signAndSend(pair, ({ status, dispatchError, txHash }) => {
            if (status.isInBlock) {
              if (dispatchError) {
                const msg = dispatchError.isModule
                  ? JSON.stringify(api.registry.findMetaError(dispatchError.asModule))
                  : dispatchError.toString();
                resolve({ ok: false, txHash: txHash.toHex(), error: msg });
              } else {
                resolve({ ok: true, txHash: txHash.toHex(), blockHash: status.asInBlock.toHex() });
              }
            }
          }).catch(reject);
        });
        refunded.push({ ...item, ...res });
        if (res.ok) runningFree = Math.max(0, runningFree + dep - fee);
      }
    }

    const afterAcc = await api.query.system.account(cfg.address);
    const afterFree = Number(afterAcc.data.free.toBigInt()) / 1e18;
    process.stdout.write('__FLOP_REFUND_JSON__' + JSON.stringify({
      ok: true,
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
})().catch((e) => {
  process.stderr.write(String(e?.message || e) + '\\n');
  process.exit(1);
});
`;

  const cfg = {
    rpcWs: NETWORKS.testnet.rpcWs,
    expectedGenesis: NETWORKS.testnet.expectedGenesis,
    keystorePath,
    passwordEnvName,
    address,
    channelIds,
    execute: Boolean(execute),
    maxFeeFlop,
    minNetFlop,
  };

  const out = execFileSync(process.execPath, ['-e', helperScript], {
    env: {
      ...process.env,
      NODE_PATH: nodeModulesDir,
      NODE_OPTIONS: '--max-old-space-size=384',
      FLOP_REFUND_CFG: JSON.stringify(cfg),
    },
    encoding: 'utf8',
    timeout: 180000,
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

  // 2) Resolve candidate channel IDs (either explicit --channel or Flopscan account history)
  let candidateIds = [];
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
    scanMeta = await discoverCandidateChannelIdsFromFlopscan(address);
    candidateIds = scanMeta.candidateIds;
    if (scanMeta.fastSkipped || candidateIds.length === 0) {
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

  // 3) Query live chain state (and optionally submit profitable computeChannel.timeout calls)
  const nmDir = findCachedPolkadotNodeModules();
  if (!nmDir) {
    throw new Error(
      'Official @polkadot/api cache not found in ~/.npm/_npx. Run @flop-labs/cli once first (e.g. via flop-kit watcher).'
    );
  }

  const workerRes = runPolkadotRefundWorker({
    nodeModulesDir: nmDir,
    keystorePath,
    passwordEnvName,
    address,
    channelIds: candidateIds,
    execute,
    maxFeeFlop,
    minNetFlop,
  });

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
          `Open Channels: ${openCount}  |  Refunded: ${c.brightGreen(String(refOk))}  |  Skipped (dust/active): ${workerRes.skipped.length}`,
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
