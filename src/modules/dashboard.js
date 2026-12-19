/**
 * Zero-dependency Local Mission Control Web Dashboard (127.0.0.1 only).
 * Serves a self-contained dark-mode telemetry, live agent wallet portfolio
 * (balance, faucet claims, inference spend, finalized Agent Vouchers, gas guard),
 * unlock simulator, command builder, and anti-phishing verifier directly from
 * Node's built-in http module.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { c, drawBox } from '../ansi.js';
import { BRANDING } from '../branding.js';
import { NETWORKS, OFFICIAL_CLI, OFFICIAL_LINKS } from '../constants.js';
import { t } from '../i18n.js';
import {
  assertOfficialUrl,
  fetchAccountBalance,
  fetchFeeMultiplier,
  fetchFullTelemetry,
} from '../rpc.js';
import { getKeysDir } from './agent.js';
import { loadSavedClaimState } from './claim.js';
import { inspectLocalDid } from './did.js';
import { collectSystemReport } from './doctor.js';
import { getDidFingerprint } from './technocore.js';
import { classifyUrl } from './verify.js';

const SS58_RE = /^[1-9A-HJ-NP-Za-km-z]{46,50}$/;

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parseBigIntAmount(val) {
  const cleaned = String(val ?? '0')
    .replace(/,/g, '')
    .trim();
  if (!/^[0-9]+$/.test(cleaned)) return 0n;
  return BigInt(cleaned);
}

function readLocalWalletAddress() {
  try {
    const p = path.join(getKeysDir(), 'agent-testnet.json');
    if (!fs.existsSync(p)) return null;
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const addr = String(j?.address || '').trim();
    return SS58_RE.test(addr) ? addr : null;
  } catch {
    return null;
  }
}

export function summarizeAccountLedger({
  address,
  balance = null,
  vouchersJson = null,
  transactions = null,
}) {
  const freeFlop =
    balance?.ok && Number.isFinite(Number(balance.freeFlop)) ? Number(balance.freeFlop) : null;
  const reservedFlop =
    balance?.ok && Number.isFinite(Number(balance.reservedFlop))
      ? Number(balance.reservedFlop)
      : null;
  const nonce = balance?.ok && Number.isFinite(Number(balance.nonce)) ? Number(balance.nonce) : null;

  let agentVoucherUnits = 0n;
  let voucherMintCount = 0;
  let firstVoucherBlock = null;
  let lastVoucherBlock = null;
  const streams = Array.isArray(vouchersJson?.streams) ? vouchersJson.streams : [];
  for (const s of streams) {
    if (String(s?.source || '').toLowerCase() === 'agent') {
      agentVoucherUnits += parseBigIntAmount(s?.totalUnits);
      voucherMintCount += Number(s?.mints || 0);
      if (Number.isFinite(Number(s?.firstBlock))) {
        firstVoucherBlock =
          firstVoucherBlock === null
            ? Number(s.firstBlock)
            : Math.min(firstVoucherBlock, Number(s.firstBlock));
      }
      if (Number.isFinite(Number(s?.lastBlock))) {
        lastVoucherBlock =
          lastVoucherBlock === null
            ? Number(s.lastBlock)
            : Math.max(lastVoucherBlock, Number(s.lastBlock));
      }
    }
  }
  const hasVouchers = Boolean(vouchersJson && Array.isArray(vouchersJson.streams));
  const agentVoucherFlop = hasVouchers ? Number(agentVoucherUnits) / 1e18 : null;
  const recentMints = (Array.isArray(vouchersJson?.recent) ? vouchersJson.recent : [])
    .slice(0, 12)
    .map((m) => ({
      blockNumber: Number(m?.blockNumber || 0),
      source: m?.source || 'Agent',
      flop: Number(parseBigIntAmount(m?.units)) / 1e18,
      timestamp: Number.isFinite(Number(m?.timestamp))
        ? new Date(Number(m.timestamp)).toISOString()
        : null,
    }));

  const txArr = Array.isArray(transactions)
    ? transactions
    : Array.isArray(transactions?.data)
      ? transactions.data
      : null;

  let totalClaimedUnits = 0n;
  const claims = [];
  let channelOpensOk = 0;
  let channelOpensFailed = 0;
  let timeouts = 0;

  if (txArr) {
    for (const tx of txArr) {
      const ok = Boolean(tx?.success);
      const sec = String(tx?.section || '');
      const meth = String(tx?.method || '');
      const sender = String(tx?.sender || '');

      if (ok && sec === 'utility' && (meth === 'batchAll' || meth === 'batch')) {
        const calls = Array.isArray(tx?.params?.[0]) ? tx.params[0] : [];
        for (const call of calls) {
          const dest = call?.args?.dest?.Id ?? call?.args?.dest;
          if (call?.section === 'balances' && dest === address) {
            const val = parseBigIntAmount(call?.args?.value);
            if (val > 0n) {
              totalClaimedUnits += val;
              claims.push({
                timestamp: Number.isFinite(Number(tx?.timestamp))
                  ? new Date(Number(tx.timestamp)).toISOString()
                  : null,
                flop: Number(val) / 1e18,
                hash: String(tx?.hash || ''),
                sender,
              });
            }
          }
        }
      } else if (ok && sec === 'balances' && sender !== address) {
        const dest = tx?.params?.[0]?.Id ?? tx?.params?.[0];
        if (dest === address) {
          const val = parseBigIntAmount(tx?.params?.[1]);
          if (val > 0n) {
            totalClaimedUnits += val;
            claims.push({
              timestamp: Number.isFinite(Number(tx?.timestamp))
                ? new Date(Number(tx.timestamp)).toISOString()
                : null,
              flop: Number(val) / 1e18,
              hash: String(tx?.hash || ''),
              sender,
            });
          }
        }
      }

      if (sec === 'computeChannel' && meth.startsWith('openChannel') && sender === address) {
        if (ok) channelOpensOk += 1;
        else channelOpensFailed += 1;
      } else if (sec === 'computeChannel' && meth === 'timeout') {
        timeouts += 1;
      }
    }
  }

  const totalClaimedFlop = txArr ? Number(totalClaimedUnits) / 1e18 : null;
  const totalSpentInferenceFlop = agentVoucherFlop;
  const heldFlop = freeFlop !== null ? freeFlop + (reservedFlop || 0) : null;
  const totalOutflowFlop =
    totalClaimedFlop !== null && heldFlop !== null
      ? Math.max(0, totalClaimedFlop - heldFlop)
      : null;
  const estimatedGasFeesFlop =
    totalOutflowFlop !== null && agentVoucherFlop !== null
      ? Math.max(0, totalOutflowFlop - agentVoucherFlop)
      : null;
  const yieldPct =
    totalOutflowFlop !== null && totalOutflowFlop > 0 && agentVoucherFlop !== null
      ? Number(Math.min(100, (agentVoucherFlop / totalOutflowFlop) * 100).toFixed(1))
      : null;

  return {
    address,
    freeFlop,
    reservedFlop,
    nonce,
    claimCount: txArr ? claims.length : null,
    totalClaimedFlop,
    claims: claims.slice(0, 20),
    totalSpentInferenceFlop,
    agentVoucherFlop,
    voucherMintCount: hasVouchers ? voucherMintCount : null,
    finalizedVoucherBlock: vouchersJson?.finalizedBlock ?? null,
    firstVoucherBlock,
    lastVoucherBlock,
    recentMints,
    estimatedGasFeesFlop,
    totalOutflowFlop,
    yieldPct,
    txCount: txArr ? txArr.length : null,
    txHistoryTruncated: Boolean(txArr && txArr.length >= 200),
    channelOpensOk: txArr ? channelOpensOk : null,
    channelOpensFailed: txArr ? channelOpensFailed : null,
    timeouts: txArr ? timeouts : null,
  };
}

const lastGoodFlopscanByAddr = new Map();

function readLocalWatcherSnapshot(address) {
  try {
    const baseDir = path.dirname(getKeysDir());
    const p = path.join(baseDir, 'watcher-state.json');
    if (!fs.existsSync(p)) return null;
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (address && j?.address && j.address !== address) return null;
    return j;
  } catch {
    return null;
  }
}

export function mergeSavedClaimIntoSummary(summary, savedClaim) {
  if (!summary || !savedClaim) return summary;
  const okStatuses = new Set(['finalized', 'confirmed', 'completed', 'included', 'ok']);
  const amount = Number(savedClaim.amountFlop);
  const hash = String(savedClaim.txHash || '').trim();
  if (!okStatuses.has(String(savedClaim.status || '').toLowerCase()) || !hash || !Number.isFinite(amount) || amount <= 0) {
    return summary;
  }
  const existing = Array.isArray(summary.claims) ? summary.claims : [];
  if (existing.some((c) => String(c?.hash || '').toLowerCase() === hash.toLowerCase())) {
    return summary;
  }
  const mergedClaims = [
    {
      timestamp: savedClaim.lastGrantAt || savedClaim.updatedAt || null,
      flop: amount,
      hash,
      sender: 'faucet_local_receipt',
    },
    ...existing,
  ].slice(0, 20);
  const totalClaimedFlop =
    summary.totalClaimedFlop !== null && Number.isFinite(Number(summary.totalClaimedFlop))
      ? Number(summary.totalClaimedFlop) + amount
      : amount;
  const claimCount =
    summary.claimCount !== null && Number.isFinite(Number(summary.claimCount))
      ? Number(summary.claimCount) + 1
      : mergedClaims.length;
  const heldFlop =
    summary.freeFlop !== null && Number.isFinite(Number(summary.freeFlop))
      ? Number(summary.freeFlop) + (Number(summary.reservedFlop) || 0)
      : null;
  const totalOutflowFlop =
    heldFlop !== null ? Math.max(0, totalClaimedFlop - heldFlop) : summary.totalOutflowFlop;
  const estimatedGasFeesFlop =
    totalOutflowFlop !== null && summary.agentVoucherFlop !== null
      ? Math.max(0, totalOutflowFlop - Number(summary.agentVoucherFlop))
      : summary.estimatedGasFeesFlop;
  const yieldPct =
    totalOutflowFlop !== null && totalOutflowFlop > 0 && summary.agentVoucherFlop !== null
      ? Number(Math.min(100, (Number(summary.agentVoucherFlop) / totalOutflowFlop) * 100).toFixed(1))
      : summary.yieldPct;
  return {
    ...summary,
    claimCount,
    totalClaimedFlop,
    claims: mergedClaims,
    totalOutflowFlop,
    estimatedGasFeesFlop,
    yieldPct,
    localClaimMerged: true,
  };
}

export function applyWatcherWalletFallback(summary, watcherState) {
  if (!summary || !watcherState) return { ...summary, watcherFallbackUsed: false };
  let used = false;
  const out = { ...summary };
  const watcherVoucher = Number(watcherState.agentVoucherFlop);
  if (
    Number.isFinite(watcherVoucher) &&
    (out.agentVoucherFlop === null || watcherVoucher > Number(out.agentVoucherFlop) + 1e-6)
  ) {
    out.agentVoucherFlop = watcherVoucher;
    out.totalSpentInferenceFlop = watcherVoucher;
    if (out.totalOutflowFlop !== null) {
      out.estimatedGasFeesFlop = Math.max(0, out.totalOutflowFlop - watcherVoucher);
    }
    used = true;
  }
  const watcherBlock = Number(watcherState.bestBlock);
  if (
    Number.isFinite(watcherBlock) &&
    (out.finalizedVoucherBlock === null || (used && watcherBlock > Number(out.finalizedVoucherBlock)))
  ) {
    out.finalizedVoucherBlock = watcherBlock;
  }
  if (Number.isFinite(Number(watcherState.spendCount))) {
    out.localSpendCount = Number(watcherState.spendCount);
  }
  return { ...out, watcherFallbackUsed: used };
}

async function fetchJsonSafe(url, timeoutMs = 10000, maxAttempts = 3) {
  const safe = assertOfficialUrl(url);
  let lastStatus = 0;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetch(safe, {
        method: 'GET',
        headers: {
          'User-Agent': `${BRANDING.toolName}/${BRANDING.version}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      lastStatus = res.status;
      if (res.ok) return { ok: true, status: res.status, data: await res.json() };
      if (![429, 502, 503, 504].includes(res.status) || attempt === maxAttempts) {
        return { ok: false, status: res.status, data: null };
      }
    } catch (err) {
      lastError = err?.message || String(err);
      if (attempt === maxAttempts) {
        return { ok: false, status: lastStatus, data: null, error: lastError };
      }
    }
    await new Promise((r) => setTimeout(r, attempt * 800));
  }
  return { ok: false, status: lastStatus, data: null, ...(lastError ? { error: lastError } : {}) };
}

export async function fetchWalletPortfolio(explicitAddress = null, maxFeeFlop = 0.25) {
  const candidate = String(explicitAddress || '').trim();
  const address = SS58_RE.test(candidate) ? candidate : readLocalWalletAddress();
  const localDid = inspectLocalDid();
  let didInfo = null;
  if (localDid?.exists && localDid?.did) {
    try {
      const fp = getDidFingerprint(localDid.did);
      didInfo = {
        did: localDid.did,
        kvPath: fp.kvPath,
        noteUrl: `${OFFICIAL_LINKS.technocore.replace(/\/+$/, '')}${fp.kvPath}`,
        channelUrl: `${OFFICIAL_LINKS.technocore.replace(/\/+$/, '')}/r/d-flop-kit`,
        mailboxUrl: `${OFFICIAL_LINKS.technocore.replace(/\/+$/, '')}/r/mb-flop-kit`,
      };
    } catch {
      didInfo = { did: localDid.did };
    }
  }

  const feeInfo = await fetchFeeMultiplier('testnet');

  if (!address) {
    return {
      ok: false,
      configured: false,
      error: 'No local Testnet keystore found (~/.flop-kit/keys/agent-testnet.json). Paste any SS58 address above to inspect it.',
      did: didInfo,
      gas: feeInfo,
      maxFeeFlop,
      checkedAt: new Date().toISOString(),
    };
  }

  const [balance, vouchersRes, txsRes] = await Promise.all([
    fetchAccountBalance(address, 'testnet'),
    fetchJsonSafe(
      `https://testnet.flopscan.io/api/accounts/${encodeURIComponent(address)}/vouchers?limit=50`
    ),
    fetchJsonSafe(
      `https://testnet.flopscan.io/api/accounts/${encodeURIComponent(address)}/transactions?limit=200`
    ),
  ]);

  const prevGood = lastGoodFlopscanByAddr.get(address) || {};
  const nextGood = { ...prevGood };
  if (vouchersRes.ok && vouchersRes.data) nextGood.vouchers = vouchersRes.data;
  if (txsRes.ok && txsRes.data) nextGood.txs = txsRes.data;
  if (nextGood.vouchers || nextGood.txs) {
    if (lastGoodFlopscanByAddr.size > 32) lastGoodFlopscanByAddr.clear();
    lastGoodFlopscanByAddr.set(address, nextGood);
  }

  const vouchersData = vouchersRes.ok ? vouchersRes.data : nextGood.vouchers || null;
  const txsData = txsRes.ok ? txsRes.data : nextGood.txs || null;
  const vouchersCached = !vouchersRes.ok && Boolean(vouchersData);
  const txsCached = !txsRes.ok && Boolean(txsData);

  const rawSummary = summarizeAccountLedger({
    address,
    balance,
    vouchersJson: vouchersData,
    transactions: txsData,
  });
  const localAddr = readLocalWalletAddress();
  const watcherState = localAddr && localAddr === address ? readLocalWatcherSnapshot(address) : null;
  const savedClaim = loadSavedClaimState(address);
  const summary = mergeSavedClaimIntoSummary(applyWatcherWalletFallback(rawSummary, watcherState), savedClaim);
  const gasGuarded = Boolean(feeInfo?.ok && feeInfo.estimatedGasFlop > maxFeeFlop);

  return {
    ok: true,
    configured: true,
    ...summary,
    explorerUrl: `https://testnet.flopscan.io/account/${address}`,
    vouchersApiUrl: `https://testnet.flopscan.io/api/accounts/${address}/vouchers?limit=5`,
    sources: {
      balanceRpcOk: Boolean(balance?.ok),
      vouchersApiOk: Boolean(vouchersRes.ok || vouchersCached),
      vouchersApiStatus: vouchersRes.status,
      vouchersCached,
      txsApiOk: Boolean(txsRes.ok || txsCached),
      txsApiStatus: txsRes.status,
      txsCached,
      watcherFallbackUsed: Boolean(summary.watcherFallbackUsed),
    },
    savedClaimStatus: savedClaim?.status || null,
    gas: {
      ok: Boolean(feeInfo?.ok),
      multiplier: feeInfo?.multiplier ?? null,
      estimatedGasFlop: feeInfo?.estimatedGasFlop ?? null,
      maxFeeFlop,
      guarded: gasGuarded,
    },
    did: didInfo,
    checkedAt: new Date().toISOString(),
  };
}

export function renderDashboardHtml() {
  const brandJson = JSON.stringify({
    toolName: BRANDING.toolName,
    version: BRANDING.version,
    githubUser: BRANDING.githubUser,
    xHandle: BRANDING.xHandle,
    repoUrl: BRANDING.repoUrl,
    xUrl: BRANDING.xUrl,
    cliPackage: OFFICIAL_CLI.cliPackage,
    sdkPackage: OFFICIAL_CLI.sdkPackage,
    testnetGenesis: NETWORKS.testnet.expectedGenesis,
    links: OFFICIAL_LINKS,
  });

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(BRANDING.toolName)} v${escapeHtml(BRANDING.version)} — FLOP Network Mission Control</title>
<style>
  :root {
    --bg: #070b14;
    --panel: #0e1627;
    --panel-2: #121d33;
    --border: rgba(56, 189, 248, 0.22);
    --text: #e2e8f0;
    --muted: #94a3b8;
    --cyan: #22d3ee;
    --green: #34d399;
    --yellow: #fbbf24;
    --red: #f87171;
    --magenta: #c084fc;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    background: radial-gradient(circle at top right, rgba(34,211,238,0.12), transparent 42%),
                radial-gradient(circle at bottom left, rgba(192,132,252,0.10), transparent 42%),
                var(--bg);
    color: var(--text);
    min-height: 100vh;
    padding: 24px;
  }
  .wrap { max-width: 1200px; margin: 0 auto; }
  header {
    display: flex; flex-wrap: wrap; gap: 16px; align-items: center; justify-content: space-between;
    background: linear-gradient(135deg, rgba(14,22,39,0.95), rgba(18,29,51,0.9));
    border: 1px solid var(--border); border-radius: 16px; padding: 18px 22px;
    box-shadow: 0 12px 40px rgba(0,0,0,0.45);
  }
  .brand h1 { margin: 0; font-size: 1.45rem; letter-spacing: 0.04em; color: var(--cyan); }
  .brand p { margin: 4px 0 0; color: var(--muted); font-size: 0.88rem; }
  .pills { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .pill {
    font-size: 0.78rem; padding: 6px 12px; border-radius: 999px;
    background: rgba(34,211,238,0.1); border: 1px solid var(--border); color: var(--cyan);
    text-decoration: none; font-weight: 600; cursor: pointer;
  }
  .pill.warn { background: rgba(251,191,36,0.12); border-color: rgba(251,191,36,0.4); color: var(--yellow); }
  .pill.green { background: rgba(52,211,153,0.12); border-color: rgba(52,211,153,0.4); color: var(--green); }
  .banner {
    margin-top: 16px; padding: 12px 18px; border-radius: 12px;
    background: rgba(52,211,153,0.08); border: 1px solid rgba(52,211,153,0.35);
    color: #a7f3d0; font-size: 0.88rem; line-height: 1.45;
  }
  .banner strong { color: var(--green); }
  .hero {
    margin-top: 16px;
    background: linear-gradient(160deg, rgba(14,22,39,0.98), rgba(17,28,50,0.94));
    border: 1px solid rgba(34,211,238,0.34); border-radius: 16px;
    padding: 20px; box-shadow: 0 12px 36px rgba(0,0,0,0.45);
  }
  .hero-top {
    display: flex; flex-wrap: wrap; gap: 12px; justify-content: space-between; align-items: center;
    margin-bottom: 14px;
  }
  .hero-top h2 { margin: 0; font-size: 1.08rem; color: var(--cyan); display: flex; align-items: center; gap: 8px; }
  .addr-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .addr-bar input {
    width: 320px; max-width: 100%; margin: 0; padding: 7px 10px; font-size: 0.78rem;
  }
  .kpi-grid {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(195px, 1fr)); gap: 12px;
  }
  .kpi {
    background: rgba(7,11,20,0.72); border: 1px solid rgba(148,163,184,0.18);
    border-radius: 12px; padding: 14px 16px;
  }
  .kpi.k-green { border-color: rgba(52,211,153,0.42); background: rgba(16,185,129,0.06); }
  .kpi.k-cyan { border-color: rgba(34,211,238,0.38); background: rgba(34,211,238,0.05); }
  .kpi.k-warn { border-color: rgba(251,191,36,0.42); background: rgba(251,191,36,0.06); }
  .kpi .lbl { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); font-weight: 700; }
  .kpi .val { margin-top: 6px; font-size: 1.45rem; font-weight: 800; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: var(--text); }
  .kpi.k-green .val { color: var(--green); }
  .kpi.k-cyan .val { color: var(--cyan); }
  .kpi.k-warn .val { color: var(--yellow); }
  .kpi .sub { margin-top: 4px; font-size: 0.76rem; color: var(--muted); font-family: ui-monospace, monospace; }
  .recon-bar {
    height: 12px; border-radius: 999px; background: #1e293b; overflow: hidden; display: flex;
    margin: 14px 0 6px;
  }
  .seg-voucher { background: linear-gradient(90deg, #10b981, #34d399); }
  .seg-gas { background: linear-gradient(90deg, #d97706, #fbbf24); }
  .seg-bal { background: linear-gradient(90deg, #06b6d4, #22d3ee); }
  .legend { display: flex; flex-wrap: wrap; gap: 14px; font-size: 0.77rem; color: var(--muted); margin-bottom: 12px; }
  .dot-l { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 5px; vertical-align: middle; }
  .tables-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 14px; margin-top: 12px; }
  .subpanel {
    background: rgba(7,11,20,0.58); border: 1px solid rgba(148,163,184,0.16);
    border-radius: 12px; padding: 12px 14px;
  }
  .subpanel h3 {
    margin: 0 0 8px; font-size: 0.84rem; color: #cbd5e1; text-transform: uppercase; letter-spacing: 0.04em;
    display: flex; justify-content: space-between; align-items: center;
  }
  table.mini { width: 100%; border-collapse: collapse; font-size: 0.78rem; font-family: ui-monospace, monospace; }
  table.mini th { text-align: left; color: var(--muted); font-weight: 600; padding: 5px 6px; border-bottom: 1px solid rgba(148,163,184,0.18); }
  table.mini td { padding: 5px 6px; border-bottom: 1px solid rgba(148,163,184,0.09); }
  table.mini tr:last-child td { border-bottom: none; }
  table.mini td.num, table.mini th.num { text-align: right; }
  .did-strip {
    margin-top: 12px; padding: 10px 14px; border-radius: 10px;
    background: rgba(192,132,252,0.07); border: 1px solid rgba(192,132,252,0.28);
    font-size: 0.78rem; display: flex; flex-wrap: wrap; gap: 10px; justify-content: space-between; align-items: center;
  }
  .did-strip a { color: var(--magenta); text-decoration: none; font-weight: 600; }
  .did-strip a:hover { text-decoration: underline; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(330px, 1fr)); gap: 16px; margin-top: 16px; }
  .card {
    background: var(--panel); border: 1px solid var(--border); border-radius: 14px;
    padding: 18px; box-shadow: 0 8px 28px rgba(0,0,0,0.35);
  }
  .card h2 {
    margin: 0 0 12px; font-size: 1rem; color: var(--cyan);
    display: flex; justify-content: space-between; align-items: center;
  }
  .kv { display: flex; justify-content: space-between; gap: 12px; padding: 7px 0; border-bottom: 1px solid rgba(148,163,184,0.12); font-size: 0.88rem; }
  .kv:last-child { border-bottom: none; }
  .kv .k { color: var(--muted); }
  .kv .v { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; text-align: right; word-break: break-word; overflow-wrap: anywhere; }
  .kv .v a { color: var(--cyan); text-decoration: none; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 6px; font-size: 0.74rem; font-weight: 700; }
  .b-ok { background: rgba(52,211,153,0.16); color: var(--green); }
  .b-warn { background: rgba(251,191,36,0.16); color: var(--yellow); }
  .b-err { background: rgba(248,113,113,0.18); color: var(--red); }
  .tabs { display: flex; gap: 6px; margin-bottom: 12px; }
  .tab {
    flex: 1; padding: 8px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--panel-2); color: var(--muted); font-weight: 600; cursor: pointer;
  }
  .tab.active { background: rgba(34,211,238,0.18); color: var(--cyan); border-color: var(--cyan); }
  input[type="number"], input[type="text"], select {
    width: 100%; padding: 10px 12px; border-radius: 8px;
    border: 1px solid rgba(148,163,184,0.28); background: #09101f; color: var(--text);
    font-family: ui-monospace, monospace; font-size: 0.9rem; margin-bottom: 10px;
  }
  .bar-track { height: 14px; border-radius: 999px; background: #1e293b; overflow: hidden; display: flex; margin: 10px 0; }
  .bar-liq { background: linear-gradient(90deg, #10b981, #34d399); }
  .bar-lock { background: linear-gradient(90deg, #f59e0b, #fbbf24); }
  pre {
    margin: 8px 0; padding: 12px; border-radius: 10px; background: #050911;
    border: 1px solid rgba(148,163,184,0.18); color: #67e8f9; overflow-x: auto;
    font-size: 0.8rem; line-height: 1.45;
  }
  button.action {
    padding: 7px 14px; border-radius: 8px; border: 1px solid var(--cyan);
    background: rgba(34,211,238,0.14); color: var(--cyan); font-weight: 700; cursor: pointer; font-size: 0.82rem;
  }
  button.action:hover { background: rgba(34,211,238,0.26); }
  footer { margin-top: 20px; text-align: center; color: var(--muted); font-size: 0.8rem; }
  footer a { color: var(--cyan); text-decoration: none; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <h1>FLOP-KIT v${escapeHtml(BRANDING.version)} · MISSION CONTROL</h1>
      <p id="subtitle">Zero-Dependency FLOP Network Testnet Cockpit &amp; Live Agent Portfolio</p>
    </div>
    <div class="pills">
      <span class="pill green">0 Dependencies · Read-Only Live</span>
      <a class="pill warn" href="/terminal">Terminal View</a>
      <button class="pill" id="refreshBtn">↻ Refresh</button>
      <a class="pill" href="${escapeHtml(BRANDING.repoUrl)}" target="_blank" rel="noreferrer">GitHub</a>
      <a class="pill" href="${escapeHtml(BRANDING.xUrl)}" target="_blank" rel="noreferrer">${escapeHtml(BRANDING.xHandle)}</a>
    </div>
  </header>

  <div class="banner" id="campaignBanner"><strong>● SCORED VOUCHER CAMPAIGN LIVE</strong> (activated Block #448,897 · 90-day window). Holding test $FLOP earns 0 — only settled Testnet inference mints <strong>Agent Vouchers (1:1)</strong>. Official FLOP Labs has NO Discord, Telegram, Reddit, or Medium.</div>

  <section class="hero">
    <div class="hero-top">
      <h2>
        <span>Agent Wallet, Claims &amp; Voucher Ledger</span>
        <span id="walletGasBadge" class="badge b-warn">LOADING</span>
      </h2>
      <div class="addr-bar">
        <input type="text" id="walletAddrInput" placeholder="Auto-detected local keystore (or paste SS58)" />
        <button class="action" id="loadWalletBtn">Inspect</button>
        <a class="pill" id="flopscanLink" href="${escapeHtml(OFFICIAL_LINKS.explorerTestnet)}" target="_blank" rel="noreferrer">Flopscan ↗</a>
      </div>
    </div>

    <div class="kpi-grid" id="walletKpis">
      <div class="kpi k-cyan"><div class="lbl">Current Balance</div><div class="val">—</div><div class="sub">Loading on-chain balance…</div></div>
      <div class="kpi"><div class="lbl">Total Claimed</div><div class="val">—</div><div class="sub">Faucet grants</div></div>
      <div class="kpi"><div class="lbl">Spent on Inference</div><div class="val">—</div><div class="sub">Settled compute</div></div>
      <div class="kpi k-green"><div class="lbl">Earned Vouchers</div><div class="val">—</div><div class="sub">Finalized Agent score</div></div>
      <div class="kpi k-warn"><div class="lbl">Gas Fees / Live Gas</div><div class="val">—</div><div class="sub">NextFeeMultiplier guard</div></div>
    </div>

    <div class="recon-bar" id="reconBar" style="display:none;">
      <div class="seg-voucher" id="segVoucher" style="width:0%"></div>
      <div class="seg-gas" id="segGas" style="width:0%"></div>
      <div class="seg-bal" id="segBal" style="width:0%"></div>
    </div>
    <div class="legend" id="reconLegend"></div>

    <div class="tables-grid">
      <div class="subpanel">
        <h3><span>Faucet Claims History</span><span id="claimsCountBadge" class="badge b-ok">—</span></h3>
        <div id="claimsTableWrap" style="color:var(--muted);font-size:0.8rem;">Loading claim history…</div>
      </div>
      <div class="subpanel">
        <h3><span>Recent Agent Voucher Mints</span><span id="mintsCountBadge" class="badge b-ok">—</span></h3>
        <div id="mintsTableWrap" style="color:var(--muted);font-size:0.8rem;">Loading voucher mints…</div>
      </div>
    </div>

    <div class="did-strip" id="didStrip" style="display:none;"></div>
  </section>

  <div class="grid">
    <section class="card">
      <h2><span id="tTestnet">FLOP Public Testnet</span><span id="testnetBadge" class="badge b-warn">LOADING</span></h2>
      <div id="testnetBody"></div>
    </section>

    <section class="card">
      <h2><span id="tDevnet">FLOP Devnet &amp; Faucet Probe</span><span id="faucetBadge" class="badge b-warn">LOADING</span></h2>
      <div id="devnetBody"></div>
    </section>

    <section class="card">
      <h2><span id="tDoctor">Local Hardware &amp; Role Readiness</span><span id="doctorBadge" class="badge b-ok">LOCAL</span></h2>
      <div id="doctorBody"></div>
    </section>
  </div>

  <div class="grid">
    <section class="card">
      <h2 id="tCalc">Airdrop &amp; Unlock Math Simulator</h2>
      <div class="tabs">
        <button class="tab active" data-role="agent">Agent (3:1)</button>
        <button class="tab" data-role="miner">Miner (25/75)</button>
        <button class="tab" data-role="validator">Validator (10y)</button>
      </div>
      <label id="calcLabel" style="font-size:0.82rem;color:var(--muted);display:block;margin-bottom:4px;"></label>
      <input type="number" id="calcInput" value="10000" min="1" />
      <div class="bar-track"><div class="bar-liq" id="barLiq"></div><div class="bar-lock" id="barLock"></div></div>
      <div id="calcResults"></div>
    </section>

    <section class="card">
      <h2 id="tVerify">Official Domain &amp; Anti-Phishing Verifier</h2>
      <input type="text" id="verifyInput" placeholder="https://flop.finance or discord.gg/fake-flop" />
      <button class="action" id="verifyBtn">Verify URL</button>
      <div id="verifyResult" style="margin-top:12px;"></div>
    </section>
  </div>

  <section class="card" style="margin-top:16px;">
    <h2><span id="tCmd">Official CLI Command Builder ($0 Agent Flow)</span><button class="action" id="copyBtn">Copy</button></h2>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
      <select id="cmdNet">
        <option value="testnet">testnet (live scored Agent Voucher campaign)</option>
        <option value="devnet">devnet (practice only — 0 airdrop weight)</option>
      </select>
      <input type="text" id="cmdCap" value="9.90" placeholder="max-flop cap" />
    </div>
    <pre id="cmdPreview"></pre>
  </section>

  <footer>
    Built with <strong>${escapeHtml(BRANDING.toolName)}</strong> · Zero external dependencies · Auto-refreshes every 20s · Official domains only:
    <a href="${escapeHtml(OFFICIAL_LINKS.website)}" target="_blank">flop.finance</a> ·
    <a href="${escapeHtml(OFFICIAL_LINKS.docs)}" target="_blank">docs.flop.network</a> ·
    <a href="${escapeHtml(OFFICIAL_LINKS.explorerTestnet)}" target="_blank">testnet.flopscan.io</a> ·
    <a href="${escapeHtml(OFFICIAL_LINKS.technocore)}" target="_blank">technocore.chat</a> ·
    <a href="${escapeHtml(OFFICIAL_LINKS.xOfficial)}" target="_blank">@flop_labs</a>
  </footer>
</div>

<script>
const CFG = ${brandJson};
let calcRole = 'agent';
let activeWalletQuery = '';
let lastGoodWallet = null;

const TEXT = {
  calcLabelAgent: 'Estimated Agent $FLOP Allocation:',
  calcLabelMiner: 'Estimated Miner $FLOP Allocation:',
  calcLabelVal: 'Number of Mainnet Validator Seats (1.2M $FLOP each):',
  copyBtn: 'Copy Command',
  copied: 'Copied!',
};

function fmt(n) { return (n === null || n === undefined) ? '—' : Number(n).toLocaleString('en-US'); }
function fmtFlop(n) { return (n === null || n === undefined || !Number.isFinite(Number(n))) ? '—' : Number(n).toFixed(4); }
function fmtTs(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    return d.toLocaleDateString('en-US', { month: 'short', day: '2-digit' }) + ' ' +
      d.toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit' });
  } catch { return iso; }
}
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function kv(k, v) { return '<div class="kv"><span class="k">' + k + '</span><span class="v">' + v + '</span></div>'; }

function renderWallet(w) {
  const badgeEl = document.getElementById('walletGasBadge');
  const gas = w.gas || {};
  if (gas.ok) {
    if (gas.guarded) {
      badgeEl.className = 'badge b-warn';
      badgeEl.textContent = 'GAS GUARD ACTIVE · ' + Number(gas.multiplier).toFixed(1) + 'x (~' + Number(gas.estimatedGasFlop).toFixed(2) + ' FLOP)';
    } else {
      badgeEl.className = 'badge b-ok';
      badgeEl.textContent = 'GAS READY · ' + Number(gas.multiplier).toFixed(1) + 'x (~' + Number(gas.estimatedGasFlop).toFixed(3) + ' FLOP)';
    }
  } else {
    badgeEl.className = 'badge b-warn';
    badgeEl.textContent = 'GAS PROBE RETRYING';
  }

  if (!w.configured) {
    document.getElementById('walletKpis').innerHTML =
      '<div class="kpi" style="grid-column:1/-1;"><div class="lbl">Wallet Status</div><div class="sub" style="font-size:0.86rem;color:var(--yellow);">' + esc(w.error || 'No local wallet configured.') + '</div></div>';
    document.getElementById('reconBar').style.display = 'none';
    document.getElementById('reconLegend').innerHTML = '';
    document.getElementById('claimsTableWrap').textContent = 'No wallet loaded.';
    document.getElementById('mintsTableWrap').textContent = 'No wallet loaded.';
    return;
  }

  const inputEl = document.getElementById('walletAddrInput');
  if (!inputEl.value && w.address) inputEl.value = w.address;
  if (w.explorerUrl) document.getElementById('flopscanLink').href = w.explorerUrl;

  const freeText = w.freeFlop !== null ? fmtFlop(w.freeFlop) + ' $FLOP' : '—';
  const claimText = w.totalClaimedFlop !== null ? fmtFlop(w.totalClaimedFlop) + ' $FLOP' : '—';
  const spentText = w.totalSpentInferenceFlop !== null ? fmtFlop(w.totalSpentInferenceFlop) + ' $FLOP' : '—';
  const voucherText = w.agentVoucherFlop !== null ? fmtFlop(w.agentVoucherFlop) : '—';
  const feeText = w.estimatedGasFeesFlop !== null ? fmtFlop(w.estimatedGasFeesFlop) + ' $FLOP' : '—';

  const balSub = (w.nonce !== null ? fmt(w.nonce) + ' signed txs (nonce #' + fmt(w.nonce) + ')' : 'nonce —') + ' · reserved ' + fmtFlop(w.reservedFlop || 0);
  const claimSub = (w.claimCount !== null ? fmt(w.claimCount) + ' faucet claims' + (w.sources?.txsCached ? ' (cached)' : '') : 'Flopscan retrying') + (w.txHistoryTruncated ? ' (latest 200 txs)' : '');
  const spentSub = w.channelOpensOk !== null
    ? fmt(w.channelOpensOk) + ' channels ok · ' + fmt(w.channelOpensFailed) + ' failed · ' + fmt(w.txCount) + ' txs'
    : (w.localSpendCount !== undefined && w.localSpendCount !== null
      ? fmt(w.localSpendCount) + ' settled sessions · ' + fmt(w.nonce) + ' on-chain txs'
      : '1:1 settled compute');
  const voucherSub = (w.voucherMintCount !== null
    ? fmt(w.voucherMintCount) + ' finalized mints' + (w.sources?.vouchersCached ? ' (cached)' : '')
    : (w.sources?.watcherFallbackUsed ? 'synced via local watcher' : 'Flopscan retrying')) + (w.finalizedVoucherBlock ? ' · fin #' + fmt(w.finalizedVoucherBlock) : '');
  const gasSub = gas.ok
    ? 'live: ' + Number(gas.multiplier).toFixed(1) + 'x (cap ' + Number(gas.maxFeeFlop).toFixed(2) + ' FLOP)'
    : 'live gas check pending';

  document.getElementById('walletKpis').innerHTML =
    '<div class="kpi k-cyan"><div class="lbl">Current Balance</div><div class="val">' + esc(freeText) + '</div><div class="sub">' + esc(balSub) + '</div></div>' +
    '<div class="kpi"><div class="lbl">Total Claimed</div><div class="val">' + esc(claimText) + '</div><div class="sub">' + esc(claimSub) + '</div></div>' +
    '<div class="kpi"><div class="lbl">Spent on Inference</div><div class="val">' + esc(spentText) + '</div><div class="sub">' + esc(spentSub) + '</div></div>' +
    '<div class="kpi k-green"><div class="lbl">Earned Agent Vouchers</div><div class="val">' + esc(voucherText) + '</div><div class="sub">' + esc(voucherSub) + '</div></div>' +
    '<div class="kpi ' + (gas.guarded ? 'k-warn' : '') + '"><div class="lbl">Gas, Escrow &amp; Diff</div><div class="val">' + esc(feeText) + '</div><div class="sub">' + esc(gasSub) + '</div></div>';

  if (w.totalClaimedFlop > 0 && w.agentVoucherFlop !== null && w.freeFlop !== null) {
    const total = w.totalClaimedFlop;
    const pV = Math.min(100, (w.agentVoucherFlop / total) * 100);
    const pB = Math.min(100 - pV, (w.freeFlop / total) * 100);
    const pG = Math.max(0, 100 - pV - pB);
    document.getElementById('reconBar').style.display = 'flex';
    document.getElementById('segVoucher').style.width = pV.toFixed(2) + '%';
    document.getElementById('segGas').style.width = pG.toFixed(2) + '%';
    document.getElementById('segBal').style.width = pB.toFixed(2) + '%';
    document.getElementById('reconLegend').innerHTML =
      '<span><i class="dot-l" style="background:var(--green)"></i>Vouchers / Inference: <strong>' + fmtFlop(w.agentVoucherFlop) + '</strong> (' + pV.toFixed(1) + '%)</span>' +
      '<span><i class="dot-l" style="background:var(--yellow)"></i>Gas / Escrow / Non-Voucher: <strong>' + fmtFlop(w.estimatedGasFeesFlop) + '</strong> (' + pG.toFixed(1) + '%)</span>' +
      '<span><i class="dot-l" style="background:var(--cyan)"></i>Free Balance: <strong>' + fmtFlop(w.freeFlop) + '</strong> (' + pB.toFixed(1) + '%)</span>' +
      '<span style="margin-left:auto;">Updated ' + esc(new Date(w.checkedAt).toLocaleTimeString()) + '</span>';
  }

  document.getElementById('claimsCountBadge').textContent = w.claimCount !== null ? w.claimCount + ' claims' : '—';
  if (Array.isArray(w.claims) && w.claims.length) {
    document.getElementById('claimsTableWrap').innerHTML =
      '<table class="mini"><thead><tr><th>Date</th><th>Tx Hash</th><th class="num">Amount</th></tr></thead><tbody>' +
      w.claims.slice(0, 8).map(c =>
        '<tr><td>' + esc(fmtTs(c.timestamp)) + '</td><td>' + esc(c.hash ? c.hash.slice(0, 14) + '…' : '—') + '</td><td class="num" style="color:var(--cyan);">+' + fmtFlop(c.flop) + '</td></tr>'
      ).join('') +
      '</tbody></table>';
  } else {
    document.getElementById('claimsTableWrap').textContent = w.sources?.txsApiOk ? 'No incoming claims found.' : 'Flopscan API temporarily busy — showing cached data if available.';
  }

  document.getElementById('mintsCountBadge').textContent = w.voucherMintCount !== null ? w.voucherMintCount + ' mints' : '—';
  if (Array.isArray(w.recentMints) && w.recentMints.length) {
    document.getElementById('mintsTableWrap').innerHTML =
      '<table class="mini"><thead><tr><th>Date</th><th>Block</th><th class="num">Vouchers</th></tr></thead><tbody>' +
      w.recentMints.slice(0, 8).map(m =>
        '<tr><td>' + esc(fmtTs(m.timestamp)) + '</td><td>#' + fmt(m.blockNumber) + '</td><td class="num" style="color:var(--green);">+' + fmtFlop(m.flop) + '</td></tr>'
      ).join('') +
      '</tbody></table>';
  } else {
    document.getElementById('mintsTableWrap').textContent = w.sources?.vouchersApiOk ? 'No finalized voucher mints yet.' : 'Flopscan API temporarily busy — retrying automatically.';
  }

  const didEl = document.getElementById('didStrip');
  if (w.did && w.did.did) {
    didEl.style.display = 'flex';
    didEl.innerHTML =
      '<span><strong style="color:var(--magenta);">DID Identity:</strong> <code>' + esc(w.did.did) + '</code></span>' +
      '<span style="display:flex;gap:12px;flex-wrap:wrap;">' +
      (w.did.noteUrl ? '<a href="' + esc(w.did.noteUrl) + '" target="_blank" rel="noreferrer">DID Profile Note ↗</a>' : '') +
      (w.did.channelUrl ? '<a href="' + esc(w.did.channelUrl) + '" target="_blank" rel="noreferrer">/r/d-flop-kit ↗</a>' : '') +
      (w.did.mailboxUrl ? '<a href="' + esc(w.did.mailboxUrl) + '" target="_blank" rel="noreferrer">/r/mb-flop-kit ↗</a>' : '') +
      '</span>';
  } else {
    didEl.style.display = 'none';
  }
}

async function loadWallet() {
  try {
    const qs = activeWalletQuery ? '?address=' + encodeURIComponent(activeWalletQuery) : '';
    const res = await fetch('/api/wallet' + qs);
    const data = await res.json();
    // Preserve last good Flopscan lists if explorer momentarily returns HTTP 503
    if (lastGoodWallet && data.address && lastGoodWallet.address === data.address) {
      if (!data.sources?.vouchersApiOk && lastGoodWallet.sources?.vouchersApiOk) {
        data.agentVoucherFlop = lastGoodWallet.agentVoucherFlop;
        data.totalSpentInferenceFlop = lastGoodWallet.totalSpentInferenceFlop;
        data.voucherMintCount = lastGoodWallet.voucherMintCount;
        data.finalizedVoucherBlock = lastGoodWallet.finalizedVoucherBlock;
        data.recentMints = lastGoodWallet.recentMints;
      }
      if (!data.sources?.txsApiOk && lastGoodWallet.sources?.txsApiOk) {
        data.totalClaimedFlop = lastGoodWallet.totalClaimedFlop;
        data.claimCount = lastGoodWallet.claimCount;
        data.claims = lastGoodWallet.claims;
        data.channelOpensOk = lastGoodWallet.channelOpensOk;
        data.channelOpensFailed = lastGoodWallet.channelOpensFailed;
      }
      if (data.totalClaimedFlop !== null && data.freeFlop !== null && data.agentVoucherFlop !== null) {
        data.estimatedGasFeesFlop = Math.max(0, data.totalClaimedFlop - data.freeFlop - (data.reservedFlop || 0) - data.agentVoucherFlop);
      }
    }
    if (data.configured && (data.sources?.vouchersApiOk || data.sources?.txsApiOk)) {
      lastGoodWallet = data;
    }
    renderWallet(data);
  } catch (e) {
    document.getElementById('walletGasBadge').className = 'badge b-err';
    document.getElementById('walletGasBadge').textContent = 'FETCH ERROR';
  }
}

function updateCalc() {
  const val = Math.max(0, Number(document.getElementById('calcInput').value) || 0);
  const label = document.getElementById('calcLabel');
  let html = '', liqPct = 0;

  if (calcRole === 'agent') {
    label.textContent = TEXT.calcLabelAgent;
    const burn = val * 0.75;
    const liq = val * 0.25;
    liqPct = 25;
    html =
      kv('TGE Liquid', '<span class="badge b-err">0 $FLOP (0%)</span>') +
      kv('Consumed on Mainnet Inference (75%)', fmt(burn) + ' $FLOP') +
      kv('Max Liquid Unlocked (3:1 rule, 25%)', '<strong style="color:var(--green)">' + fmt(liq) + ' $FLOP</strong>');
  } else if (calcRole === 'miner') {
    label.textContent = TEXT.calcLabelMiner;
    const tge = val * 0.25;
    const locked = val * 0.75;
    liqPct = 25;
    html =
      kv('Liquid at Genesis (25%)', '<strong style="color:var(--green)">' + fmt(tge) + ' $FLOP</strong>') +
      kv('Locked (1:1 earn-to-unlock, 75%)', fmt(locked) + ' $FLOP') +
      kv('Usable as Mainnet Miner Stake', '<span class="badge b-ok">YES</span>');
  } else {
    label.textContent = TEXT.calcLabelVal;
    const seats = Math.max(1, Math.floor(val || 1));
    const total = seats * 1200000;
    liqPct = 0;
    html =
      kv('Fixed Bond Allocation', fmt(total) + ' $FLOP') +
      kv('Liquid at TGE', '<span class="badge b-err">0 $FLOP (Bonded)</span>') +
      kv('Unlock Schedule', '~10 years (5 halvings · ' + fmt(total / 10) + '/yr linear)');
  }
  document.getElementById('barLiq').style.width = liqPct + '%';
  document.getElementById('barLock').style.width = (100 - liqPct) + '%';
  document.getElementById('calcResults').innerHTML = html;
}

function updateCmd() {
  const net = document.getElementById('cmdNet').value;
  const cap = document.getElementById('cmdCap').value || '9.90';
  const model = net === 'testnet' ? 'qwen/qwen3-14b' : 'qwen/qwen2.5-0.5b-instruct';
  const lines = [
    'npx --yes --package ' + CFG.cliPackage + ' flop \\\\',
    '  --network ' + net + ' \\\\',
    '  --keystore ~/.flop-kit/keys/agent-' + net + '.json \\\\',
    '  --password-env FLOP_KEYSTORE_PASSWORD \\\\',
    '  session run \\\\',
    '  --miner "<MINER_SS58>" \\\\',
    '  --model ' + model + ' \\\\',
    '  --prompt "Verify Proof of Useful Inference." \\\\',
    '  --max-flop ' + cap + ' --max-duration 1200 --via offer --json'
  ];
  document.getElementById('cmdPreview').textContent = lines.join(String.fromCharCode(10));
}

async function loadTelemetry() {
  try {
    const res = await fetch('/api/telemetry');
    const data = await res.json();
    const tn = data.testnet;
    const tnBadge = document.getElementById('testnetBadge');
    if (tn.ok) {
      tnBadge.className = 'badge ' + (tn.genesisVerified ? 'b-ok' : 'b-err');
      tnBadge.textContent = tn.genesisVerified ? 'GENESIS VERIFIED' : 'GENESIS MISMATCH';
      const gw = data.gateway;
      const gwSummary = gw && gw.ok
        ? '<span class="badge b-ok">LIVE</span> ' + gw.modelCount + ' models · ' + gw.uniqueMinerCount + ' miners'
        : '<span class="badge b-warn">' + (gw ? gw.status : 'OFFLINE') + '</span>';
      document.getElementById('testnetBody').innerHTML =
        kv('Chain', esc(tn.chainName)) +
        kv('Best / Finalized Block', '#' + fmt(tn.bestBlock) + ' / #' + fmt(tn.finalizedBlock)) +
        kv('Runtime Spec', esc((tn.specName || 'flop') + ' v' + tn.specVersion)) +
        kv('Testnet Gateway', gwSummary) +
        kv('RPC Peers / Latency', fmt(tn.peers) + ' / ' + tn.latencyMs + 'ms') +
        kv('Official CLI / SDK', esc(CFG.cliPackage.replace('@flop-labs/', '') + ' · ' + CFG.sdkPackage.replace('@flop-labs/', '')));
    } else {
      tnBadge.className = 'badge b-err';
      tnBadge.textContent = 'OFFLINE';
      document.getElementById('testnetBody').innerHTML = kv('Error', esc(tn.error));
    }

    const dn = data.devnet;
    const fc = data.faucet;
    const fcBadge = document.getElementById('faucetBadge');
    fcBadge.className = 'badge ' + (fc.detectedTarget === 'testnet' && fc.faucetStatus === 'open' ? 'b-ok' : 'b-warn');
    fcBadge.textContent = 'FAUCET: ' + String(fc.detectedTarget).toUpperCase() + (fc.faucetStatus ? ' · ' + String(fc.faucetStatus).toUpperCase() : '');
    document.getElementById('devnetBody').innerHTML =
      kv('Devnet Block', dn.ok ? '#' + fmt(dn.bestBlock) + ' (v' + dn.specVersion + ')' : 'OFFLINE') +
      kv('Faucet Target', '<span class="badge ' + (fc.detectedTarget === 'testnet' ? 'b-ok' : 'b-warn') + '">' + esc(fc.detectedTarget) + '</span>' + (fc.genesisVerified ? ' <span class="badge b-ok">GENESIS OK</span>' : '')) +
      kv('Agent Daily Refill', '10 FLOP / 24h (min spend 0.5 FLOP)') +
      kv('Pending Queue / Daily Left', (fc.pendingGrants !== null && fc.pendingGrants !== undefined ? fmt(fc.pendingGrants) : '—') + ' / ' + (fc.dailyRemainingFlop ? fmt(fc.dailyRemainingFlop) + ' FLOP' : '—')) +
      kv('Last Checked', esc(new Date(data.checkedAt).toLocaleTimeString()));
  } catch (e) {
    document.getElementById('testnetBody').innerHTML = kv('Fetch Error', esc(e.message));
  }
}

async function loadDoctor() {
  try {
    const res = await fetch('/api/doctor');
    const r = await res.json();
    const gpus = r.hardware.gpus.length ? r.hardware.gpus.map(g => g.name + ' (' + g.vramGb + 'GB)').join(', ') : 'None';
    document.getElementById('doctorBody').innerHTML =
      kv('Node.js', esc(r.node.version) + (r.node.ok ? ' <span class="badge b-ok">OK</span>' : ' <span class="badge b-err">OLD</span>')) +
      kv('CPU / RAM', r.hardware.cpuCores + ' cores · ' + r.hardware.ramGb + ' GB') +
      kv('Free Disk', r.hardware.freeDiskGb !== null ? r.hardware.freeDiskGb + ' GB' : '—') +
      kv('NVIDIA GPU', esc(gpus)) +
      kv('$0 Agent Ready', r.roles.agent ? '<span class="badge b-ok">READY</span>' : '<span class="badge b-err">NO</span>') +
      kv('Validator / Miner', (r.roles.validatorProduction ? '<span class="badge b-ok">VAL</span>' : '<span class="badge b-warn">NO VAL</span>') + ' / ' + (r.roles.miner ? '<span class="badge b-ok">MINER</span>' : '<span class="badge b-warn">NO GPU</span>'));
  } catch (e) {
    document.getElementById('doctorBody').innerHTML = kv('Error', esc(e.message));
  }
}

document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    calcRole = btn.dataset.role;
    document.getElementById('calcInput').value = calcRole === 'validator' ? 1 : 10000;
    updateCalc();
  });
});

document.getElementById('calcInput').addEventListener('input', updateCalc);
document.getElementById('cmdNet').addEventListener('change', updateCmd);
document.getElementById('cmdCap').addEventListener('input', updateCmd);
document.getElementById('loadWalletBtn').addEventListener('click', () => {
  activeWalletQuery = document.getElementById('walletAddrInput').value.trim();
  lastGoodWallet = null;
  loadWallet();
});
document.getElementById('refreshBtn').addEventListener('click', () => { loadWallet(); loadTelemetry(); loadDoctor(); });
document.getElementById('copyBtn').addEventListener('click', async () => {
  await navigator.clipboard.writeText(document.getElementById('cmdPreview').textContent);
  document.getElementById('copyBtn').textContent = TEXT.copied;
  setTimeout(() => { document.getElementById('copyBtn').textContent = TEXT.copyBtn; }, 1500);
});
document.getElementById('verifyBtn').addEventListener('click', async () => {
  const u = document.getElementById('verifyInput').value.trim();
  if (!u) return;
  const res = await fetch('/api/verify?url=' + encodeURIComponent(u));
  const data = await res.json();
  const cls = data.status === 'official' ? 'b-ok' : (data.status === 'scam_channel' || data.status === 'suspicious_lookalike' ? 'b-err' : 'b-warn');
  document.getElementById('verifyResult').innerHTML =
    kv('Verdict', '<span class="badge ' + cls + '">' + esc(String(data.status).toUpperCase()) + '</span>') +
    kv('Detail', esc(data.reason || ''));
});

document.getElementById('copyBtn').textContent = TEXT.copyBtn;
updateCalc();
updateCmd();
loadWallet();
loadTelemetry();
loadDoctor();
setInterval(() => { loadWallet(); loadTelemetry(); }, 20000);
</script>
</body>
</html>`;
}

export function renderTerminalShowcaseHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(BRANDING.toolName)} — Terminal Cockpit Preview</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center;
    padding: 16px 24px;
    background: radial-gradient(circle at 20% 15%, rgba(34,211,238,0.18), transparent 45%),
                radial-gradient(circle at 80% 85%, rgba(192,132,252,0.16), transparent 45%),
                #04070f;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    color: #e2e8f0;
  }
  .controls { margin-bottom: 10px; display: flex; gap: 10px; }
  .btn {
    padding: 6px 14px; border-radius: 999px; border: 1px solid rgba(56,189,248,0.35);
    background: rgba(14,22,39,0.9); color: #22d3ee; text-decoration: none;
    font-family: ui-sans-serif, system-ui, sans-serif; font-size: 0.8rem; font-weight: 600; cursor: pointer;
  }
  .window {
    width: 100%; max-width: 920px; border-radius: 16px; overflow: hidden;
    background: #0a101f; border: 1px solid rgba(56,189,248,0.32);
    box-shadow: 0 28px 80px rgba(0,0,0,0.75), 0 0 40px rgba(34,211,238,0.12);
  }
  .titlebar {
    display: flex; align-items: center; justify-content: space-between;
    padding: 10px 16px; background: #10192e; border-bottom: 1px solid rgba(148,163,184,0.14);
  }
  .dots { display: flex; gap: 8px; }
  .dot { width: 11px; height: 11px; border-radius: 50%; }
  .d-r { background: #ef4444; } .d-y { background: #f59e0b; } .d-g { background: #10b981; }
  .tb-title { color: #94a3b8; font-size: 0.8rem; }
  .screen { padding: 16px 22px; font-size: 0.82rem; line-height: 1.42; }
  .logo { color: #22d3ee; white-space: pre; font-weight: 700; margin: 0 0 8px; font-size: 0.78rem; line-height: 1.14; }
  .meta { color: #cbd5e1; margin-bottom: 4px; }
  .live { color: #34d399; margin-bottom: 10px; font-size: 0.81rem; }
  .box { border-radius: 10px; padding: 10px 14px; margin-bottom: 10px; }
  .box-warn { border: 1px solid rgba(52,211,153,0.55); background: rgba(52,211,153,0.06); color: #a7f3d0; }
  .box-menu { border: 1px solid rgba(34,211,238,0.45); background: rgba(15,23,42,0.7); }
  .box-title { font-weight: 700; margin-bottom: 6px; letter-spacing: 0.03em; }
  .item { padding: 2px 6px; border-radius: 6px; }
  .item.active { background: rgba(34,211,238,0.16); color: #22d3ee; font-weight: 700; }
  .muted { color: #64748b; }
  .cyan { color: #22d3ee; }
  .mag { color: #c084fc; }
  .yel { color: #fbbf24; }
  .grn { color: #34d399; }
</style>
</head>
<body>
  <div class="controls">
    <a class="btn" href="/">← Mission Control Dashboard</a>
  </div>
  <div class="window">
    <div class="titlebar">
      <div class="dots"><span class="dot d-r"></span><span class="dot d-y"></span><span class="dot d-g"></span></div>
      <div class="tb-title">${escapeHtml(BRANDING.toolName)} v${escapeHtml(BRANDING.version)} — node bin/flop-kit.js</div>
      <div class="tb-title" style="color:#34d399;">0 Dependencies</div>
    </div>
    <div class="screen">
<pre class="logo">  ███████╗██╗      ██████╗ ██████╗       ██╗  ██╗██╗████████╗
  ██╔════╝██║     ██╔═══██╗██╔══██╗      ██║ ██╔╝██║╚══██╔══╝
  █████╗  ██║     ██║   ██║██████╔╝█████╗█████╔╝ ██║   ██║
  ██╔══╝  ██║     ██║   ██║██╔═══╝ ╚════╝██╔═██╗ ██║   ██║
  ██║     ███████╗╚██████╔╝██║           ██║  ██╗██║   ██║
  ╚═╝     ╚══════╝ ╚═════╝ ╚═╝           ╚═╝  ╚═╝╚═╝   ╚═╝</pre>
      <div class="meta"><strong>${escapeHtml(BRANDING.toolName)} v${escapeHtml(BRANDING.version)}</strong> · <span id="tagline" class="cyan"></span></div>
      <div class="meta"><span class="muted">GitHub:</span> ${escapeHtml(BRANDING.repoUrl)}  ·  <span class="muted">X:</span> <span class="mag">${escapeHtml(BRANDING.xHandle)}</span></div>
      <div class="live" id="liveBar">Connecting to live FLOP Testnet RPC...</div>

      <div class="box box-warn">
        <div class="box-title" id="warnTitle"></div>
        <div id="warnBody"></div>
      </div>

      <div class="box box-menu">
        <div class="box-title cyan" id="menuTitle"></div>
        <div id="menuBody"></div>
      </div>
      <div class="muted" id="footerHint"></div>
    </div>
  </div>
<script>
const COPY = {
  tagline: 'Zero-Dependency FLOP Network Testnet Cockpit & Mission Control',
  warnTitle: '● SCORED TESTNET VOUCHER CAMPAIGN & SECURITY',
  warnLines: [
    '• Zero external dependencies (0 npm packages) — every line is locally auditable.',
    '• NEVER asks for seed phrases, private keys, or real mainnet funds.',
    '• Scored campaign LIVE since Block #448,897 — only settled inference mints Agent Vouchers.',
    '• NO official FLOP Discord, Telegram, Reddit, or Medium exists — watch out for scams.'
  ],
  menuTitle: 'MAIN CONTROL MENU',
  items: [
    '[1] ◈  Live Network Status & Genesis Check (Testnet + Devnet)',
    '[2] ✦  Signed Testnet Faucet Claim (10 $FLOP / 24h · Official Protocol)',
    '[3] ◉  Activation Sniper (Watch Runtime Upgrade & Faucet Switch)',
    '[4] ✚  System Doctor & Role Eligibility Audit (CPU / RAM / GPU)',
    '[5] ▶  $0 Agent Hub (Keystore, Official session run, Hermes, Faucet)',
    '[6] ◆  Validator Prep & Devnet Rehearsal Receipt Generator',
    '[7] ▲  Miner Hardware Readiness (NVIDIA 16GB+ VRAM & Docker)',
    '[8] ∑  Airdrop & Unlock Math Simulator (3:1 Agent / Miner / Validator)',
    '[9] ◎  Official Domain & Anti-Phishing URL Verifier',
    '[d] ⊞  Launch Local Mission Control Web Dashboard (127.0.0.1)',
    '[0] ✕  Exit flop-kit'
  ],
  hint: 'Use ↑/↓ arrows (or 1-9) + Enter · [L] Language · [Q] Quit'
};
function render() {
  document.getElementById('tagline').textContent = COPY.tagline;
  document.getElementById('warnTitle').textContent = COPY.warnTitle;
  document.getElementById('warnBody').innerHTML = COPY.warnLines.map(l => '<div>' + l + '</div>').join('');
  document.getElementById('menuTitle').textContent = COPY.menuTitle;
  document.getElementById('menuBody').innerHTML = COPY.items.map((l, i) => '<div class="item' + (i === 0 ? ' active' : '') + '">' + (i === 0 ? '▸ ' : '  ') + l + '</div>').join('');
  document.getElementById('footerHint').textContent = COPY.hint;
}
async function loadLive() {
  try {
    const [r, wr] = await Promise.all([fetch('/api/telemetry'), fetch('/api/wallet')]);
    const data = await r.json();
    const w = await wr.json();
    const tn = data.testnet;
    if (tn && tn.ok) {
      const balPart = w && w.configured && w.freeFlop !== null
        ? ' · <span class="grn">Bal: ' + Number(w.freeFlop).toFixed(4) + ' FLOP</span>'
        : '';
      const vPart = w && w.configured && w.agentVoucherFlop !== null
        ? ' · <span class="grn">Vouchers: ' + Number(w.agentVoucherFlop).toFixed(4) + '</span>'
        : '';
      const gPart = w && w.gas && w.gas.ok
        ? ' · <span class="' + (w.gas.guarded ? 'yel' : 'grn') + '">Gas: ' + Number(w.gas.multiplier).toFixed(1) + 'x</span>'
        : '';
      document.getElementById('liveBar').innerHTML =
        '<span class="cyan">Testnet #' + Number(tn.bestBlock).toLocaleString('en-US') + ' (v' + tn.specVersion + ')</span> ' +
        '<span class="grn">✓ Genesis</span>' + balPart + vPart + gPart;
    }
  } catch {}
}
render();
loadLive();
</script>
</body>
</html>`;
}

function checkBasicAuth(authHeader, expectedCreds) {
  if (!expectedCreds) return true;
  if (!authHeader || !String(authHeader).startsWith('Basic ')) return false;
  try {
    const provided = Buffer.from(String(authHeader).slice(6).trim(), 'base64');
    const expected = Buffer.from(String(expectedCreds), 'utf8');
    if (provided.length !== expected.length) return false;
    return crypto.timingSafeEqual(provided, expected);
  } catch {
    return false;
  }
}

export function createDashboardServer(lang = 'en', options = {}) {
  const cacheTtlMs = Math.max(0, Number(options.cacheTtlMs ?? 15000));
  const basicAuthCreds = options.basicAuthCreds || '';
  const isRemote = Boolean(options.isRemote);
  let telemetryCache = { ts: 0, data: null };
  const walletCache = new Map();

  const secHeaders = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
  };

  return http.createServer(async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Read-only dashboard: GET only' }));
      return;
    }

    if (basicAuthCreds && !checkBasicAuth(req.headers.authorization, basicAuthCreds)) {
      res.writeHead(401, {
        ...secHeaders,
        'WWW-Authenticate': 'Basic realm="flop-kit Mission Control"',
        'Content-Type': 'text/plain; charset=utf-8',
      });
      res.end('Authentication required');
      return;
    }

    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');

    if (parsedUrl.pathname === '/api/wallet') {
      const explicitAddr = parsedUrl.searchParams.get('address') || '';
      const cacheKey = SS58_RE.test(explicitAddr.trim()) ? explicitAddr.trim() : '__default__';
      const now = Date.now();
      const cached = walletCache.get(cacheKey);
      let data;
      if (cacheTtlMs > 0 && cached && now - cached.ts < cacheTtlMs) {
        data = cached.data;
      } else {
        data = await fetchWalletPortfolio(explicitAddr || null);
        if (walletCache.size > 32) walletCache.clear();
        walletCache.set(cacheKey, { ts: now, data });
      }
      res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
      return;
    }

    if (parsedUrl.pathname === '/api/telemetry') {
      const now = Date.now();
      let data;
      if (cacheTtlMs > 0 && telemetryCache.data && now - telemetryCache.ts < cacheTtlMs) {
        data = telemetryCache.data;
      } else {
        data = await fetchFullTelemetry();
        telemetryCache = { ts: now, data };
      }
      res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
      return;
    }

    if (parsedUrl.pathname === '/api/doctor') {
      const rep = collectSystemReport();
      const body = isRemote
        ? {
            node: rep.node,
            hardware: {
              cpuCores: rep.hardware.cpuCores,
              ramGb: rep.hardware.ramGb,
              freeDiskGb: null,
              gpus: [],
            },
            roles: rep.roles,
            mode: 'remote-read-only',
          }
        : rep;
      res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
      return;
    }

    if (parsedUrl.pathname === '/api/verify') {
      const target = parsedUrl.searchParams.get('url') || '';
      const result = classifyUrl(target);
      res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
      return;
    }

    if (parsedUrl.pathname === '/terminal') {
      res.writeHead(200, { ...secHeaders, 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderTerminalShowcaseHtml());
      return;
    }

    if (parsedUrl.pathname === '/' || parsedUrl.pathname === '/index.html') {
      res.writeHead(200, { ...secHeaders, 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderDashboardHtml());
      return;
    }

    res.writeHead(404, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
}

export async function runDashboard(lang = 'en', options = {}) {
  const port = Number(options.port) || 4141;
  const host = String(options.host || '127.0.0.1').trim() || '127.0.0.1';
  const isRemote = host !== '127.0.0.1' && host !== '::1' && host !== 'localhost';
  const authEnvName = options.authEnv ? String(options.authEnv).trim() : '';
  const basicAuthCreds = authEnvName ? String(process.env[authEnvName] || '').trim() : '';
  console.log(c.dim(t(lang, 'dashboard.starting')));

  const server = createDashboardServer(lang, { isRemote, basicAuthCreds });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}`;

  console.log('');
  console.log(
    drawBox(
      isRemote ? 'FLOP-KIT 24/7 MISSION CONTROL (READ-ONLY)' : 'FLOP-KIT LOCAL MISSION CONTROL',
      [
        c.brightGreen(t(lang, 'dashboard.running', { url })),
        c.gray(t(lang, 'dashboard.hint')),
        isRemote
          ? c.yellow(
              `Bound to ${host} (read-only · 15s cache · auth=${basicAuthCreds ? 'Basic Auth ON' : 'public read-only'}).`
            )
          : c.gray('Bound strictly to 127.0.0.1 (local machine only — never exposed externally).'),
      ],
      { borderColor: c.cyan }
    )
  );

  // Warm server-side Flopscan cache once on startup so the first browser load sees complete voucher & tx history immediately
  if (!options.returnServer) {
    fetchWalletPortfolio().catch(() => {});
  }

  if (options.returnServer) {
    return { server, url, port: actualPort };
  }

  await new Promise((resolve) => {
    const shutdown = () => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}
