/**
 * Zero-dependency JSON-RPC client & live faucet network probe for FLOP Network.
 * Strictly enforces official Flop Labs domain allowlist on every network call.
 */
import {
  NETWORKS,
  OFFICIAL_LINKS,
  OFFICIAL_ROOT_DOMAINS,
} from './constants.js';

export function isOfficialFlopHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return OFFICIAL_ROOT_DOMAINS.some(
    (root) => host === root || host.endsWith(`.${root}`)
  );
}

export function assertOfficialUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL blocked: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'wss:') {
    throw new Error(`Insecure protocol blocked: ${parsed.protocol}`);
  }
  if (!isOfficialFlopHost(parsed.hostname)) {
    throw new Error(`Non-official host blocked: ${parsed.hostname}`);
  }
  return parsed.toString();
}

export async function jsonRpcCall(rpcUrl, method, params = [], timeoutMs = 15000) {
  const safeUrl = assertOfficialUrl(rpcUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(safeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'flop-kit/1.0.0',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
    const data = await res.json();
    if (data.error) {
      throw new Error(`RPC error ${data.error.code}: ${data.error.message}`);
    }
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

export async function jsonRpcBatch(rpcUrl, calls, timeoutMs = 15000) {
  const safeUrl = assertOfficialUrl(rpcUrl);
  const payload = calls.map((call, idx) => ({
    jsonrpc: '2.0',
    id: idx + 1,
    method: call.method,
    params: call.params || [],
  }));

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(safeUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'flop-kit/1.0.0',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (res.status === 429 && attempt === 0) {
        const retryAfter = Math.min(3000, (Number(res.headers.get('retry-after')) || 1) * 1000);
        await new Promise((r) => setTimeout(r, retryAfter));
        continue;
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }

      const data = await res.json();
      if (!Array.isArray(data)) {
        throw new Error('Batch RPC not supported by endpoint');
      }
      const byId = new Map(data.map((item) => [item.id, item]));
      return calls.map((_, idx) => {
        const entry = byId.get(idx + 1);
        if (!entry || entry.error) return null;
        return entry.result;
      });
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('HTTP 429 Too Many Requests');
}

export function hexBlockToNumber(hex) {
  if (typeof hex === 'number') return hex;
  if (typeof hex !== 'string') return null;
  const parsed = parseInt(hex, 16);
  return Number.isNaN(parsed) ? null : parsed;
}

export async function fetchNetworkSnapshot(networkKey = 'testnet') {
  const net = NETWORKS[networkKey];
  if (!net) throw new Error(`Unknown network: ${networkKey}`);

  const startedAt = Date.now();
  try {
    let results;
    const calls = [
      { method: 'chain_getBlockHash', params: [0] },
      { method: 'chain_getHeader', params: [] },
      { method: 'chain_getFinalizedHead', params: [] },
      { method: 'state_getRuntimeVersion', params: [] },
      { method: 'system_chain', params: [] },
      { method: 'system_health', params: [] },
    ];

    try {
      // Single HTTP batch request avoids rate-limit (HTTP 429) spikes
      results = await jsonRpcBatch(net.rpcHttp, calls);
    } catch (batchErr) {
      // Fallback to gentle sequential calls only if batching is disabled
      if (String(batchErr.message).includes('429')) throw batchErr;
      results = [];
      for (const call of calls) {
        try {
          results.push(await jsonRpcCall(net.rpcHttp, call.method, call.params));
        } catch {
          results.push(null);
        }
      }
    }

    let [
      genesisHash,
      bestHeader,
      finalizedHash,
      runtimeVersion,
      chainName,
      health,
    ] = results;

    if (!genesisHash && bestHeader) {
      try {
        genesisHash = await jsonRpcCall(net.rpcHttp, 'chain_getBlockHash', [0]);
      } catch {
        // keep null if retry also fails
      }
    }

    if (!genesisHash && !bestHeader) {
      throw new Error('RPC returned empty response');
    }

    let finalizedBlock = null;
    if (finalizedHash) {
      try {
        const finHeader = await jsonRpcCall(net.rpcHttp, 'chain_getHeader', [
          finalizedHash,
        ]);
        finalizedBlock = hexBlockToNumber(finHeader?.number);
      } catch {
        finalizedBlock = null;
      }
    }

    const bestBlock = hexBlockToNumber(bestHeader?.number);
    const genesisVerified =
      typeof genesisHash === 'string' &&
      genesisHash.toLowerCase() === net.expectedGenesis.toLowerCase();

    return {
      ok: true,
      network: networkKey,
      rpcHttp: net.rpcHttp,
      latencyMs: Date.now() - startedAt,
      chainName: chainName || net.chainId,
      genesisHash: genesisHash || 'unavailable',
      expectedGenesis: net.expectedGenesis,
      genesisVerified,
      bestBlock,
      finalizedBlock,
      specName: runtimeVersion?.specName ?? null,
      specVersion: runtimeVersion?.specVersion ?? null,
      transactionVersion: runtimeVersion?.transactionVersion ?? null,
      peers: typeof health?.peers === 'number' ? health.peers : null,
      isSyncing: Boolean(health?.isSyncing),
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    return {
      ok: false,
      network: networkKey,
      rpcHttp: net.rpcHttp,
      latencyMs: Date.now() - startedAt,
      error: err?.message || String(err),
      checkedAt: new Date().toISOString(),
    };
  }
}

export function parseFaucetApiProbe(chainInfo, limitsInfo, safeUrl) {
  const detectedTarget = String(chainInfo?.network || limitsInfo?.network || 'unknown').toLowerCase();
  const genesisHash = chainInfo?.genesisHash || null;
  const expected =
    detectedTarget === 'testnet'
      ? NETWORKS.testnet.expectedGenesis
      : detectedTarget === 'devnet'
        ? NETWORKS.devnet.expectedGenesis
        : null;
  const genesisVerified =
    Boolean(genesisHash && expected) &&
    genesisHash.toLowerCase() === expected.toLowerCase();

  const f = limitsInfo?.faucet || null;
  return {
    ok: true,
    statusCode: 200,
    url: safeUrl,
    detectedTarget,
    chain: chainInfo?.chain || null,
    genesisHash,
    genesisVerified,
    faucetStatus: f?.status || null,
    asyncClaims: chainInfo?.asyncClaims === true,
    agentGrantFlop: f?.agent?.grantFlop ?? null,
    agentRefillFlop: f?.agent?.refillFlop ?? null,
    agentRolling24hCapFlop: f?.agent?.rolling24HourCapFlop ?? chainInfo?.agentClaims?.rolling24HourCapFlop ?? null,
    refillSpendMultiplier: f?.agent?.refillSpendMultiplier ?? chainInfo?.agentClaims?.refillSpendMultiplier ?? null,
    minimumRefillSpendFlop: f?.agent?.minimumRefillSpendFlop ?? chainInfo?.agentClaims?.minimumRefillSpendFlop ?? null,
    claimPath: f?.agent?.claimPath || null,
    rolloverRequiresSpend: f?.agent?.rolloverRequiresSpend ?? null,
    inferenceSpendUrl: f?.agent?.inferenceSpendUrl || null,
    rewardGuidance: f?.agent?.rewardGuidance || null,
    dailyRemainingFlop: f?.dailyCap?.remainingFlop ?? null,
    dailyLimitFlop: f?.dailyCap?.limitFlop ?? null,
    pendingGrants: typeof f?.pendingGrants === 'number' ? f.pendingGrants : null,
    checkedAt: new Date().toISOString(),
  };
}

export async function probeFaucetIdentity(timeoutMs = 8000) {
  const safeUrl = assertOfficialUrl(OFFICIAL_LINKS.faucet);
  const chainUrl = assertOfficialUrl('https://faucet.flop.network/chain');
  const limitsUrl = assertOfficialUrl('https://faucet.flop.network/limits');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const [chainRes, limitsRes] = await Promise.all([
      fetch(chainUrl, {
        method: 'GET',
        headers: { 'User-Agent': 'flop-kit/1.1.0', Accept: 'application/json' },
        signal: controller.signal,
      }),
      fetch(limitsUrl, {
        method: 'GET',
        headers: { 'User-Agent': 'flop-kit/1.1.0', Accept: 'application/json' },
        signal: controller.signal,
      }).catch(() => null),
    ]);

    if (chainRes.ok) {
      const chainInfo = await chainRes.json();
      const limitsInfo = limitsRes && limitsRes.ok ? await limitsRes.json().catch(() => null) : null;
      return parseFaucetApiProbe(chainInfo, limitsInfo, safeUrl);
    }

    // Fallback to HTML probe if /chain is unavailable
    const res = await fetch(safeUrl, {
      method: 'GET',
      headers: { 'User-Agent': 'flop-kit/1.1.0' },
      signal: controller.signal,
    });
    const html = await res.text();
    const lower = html.toLowerCase();

    const mentionsDevnet =
      lower.includes('devnet faucet') ||
      lower.includes('rpc.devnet.flop.network') ||
      lower.includes('network - devnet');
    const mentionsTestnet =
      lower.includes('testnet faucet') ||
      lower.includes('wss://testnet.flop.network') ||
      lower.includes('network - testnet') ||
      lower.includes('flop_testnet');

    let detectedTarget = 'unknown';
    if (mentionsTestnet && !mentionsDevnet) detectedTarget = 'testnet';
    else if (mentionsDevnet && !mentionsTestnet) detectedTarget = 'devnet';
    else if (mentionsDevnet && mentionsTestnet) detectedTarget = 'mixed';

    return {
      ok: res.ok,
      statusCode: res.status,
      url: safeUrl,
      detectedTarget,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    return {
      ok: false,
      url: safeUrl,
      detectedTarget: 'unreachable',
      error: err?.message || String(err),
      checkedAt: new Date().toISOString(),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function parseGatewayProbe(healthJson, modelsJson, safeUrl, healthStatus = 200) {
  const rawModels = Array.isArray(modelsJson?.data) ? modelsJson.data : [];
  const models = rawModels.map((m) => {
    const xFlop = m?.['x-flop'] || {};
    const priceSources = Array.isArray(xFlop.price_sources) ? xFlop.price_sources : [];
    const uniqueMiners = new Set(priceSources.map((p) => p?.miner_address).filter(Boolean));
    const capacityTpm =
      xFlop.capacity_tpm ?? xFlop.measurements?.capacity_tpm?.value ?? null;
    return {
      id: m.id,
      name: m.name || m.id,
      modelHash: xFlop.model_hash || null,
      contextLength: m.context_length ?? null,
      minerCount: uniqueMiners.size,
      capacityTpm,
    };
  });

  const allMiners = new Set();
  for (const m of rawModels) {
    for (const p of m?.['x-flop']?.price_sources || []) {
      if (p?.miner_address) allMiners.add(p.miner_address);
    }
  }

  return {
    ok: healthStatus >= 200 && healthStatus < 300 && Boolean(healthJson?.connected),
    statusCode: healthStatus,
    url: safeUrl,
    status: healthJson?.status || (healthStatus >= 200 && healthStatus < 300 ? 'ok' : `http_${healthStatus}`),
    connected: Boolean(healthJson?.connected),
    version: healthJson?.image?.version || healthJson?.version || null,
    modelCount: models.length,
    uniqueMinerCount: allMiners.size,
    models,
    checkedAt: new Date().toISOString(),
  };
}

export async function probeGatewayStatus(timeoutMs = 12000) {
  const safeBase = assertOfficialUrl(OFFICIAL_LINKS.gatewayTestnet);
  const healthUrl = assertOfficialUrl(`${OFFICIAL_LINKS.gatewayTestnet}/health`);
  const modelsUrl = assertOfficialUrl(`${OFFICIAL_LINKS.gatewayTestnet}/v1/models`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const [healthRes, modelsRes] = await Promise.all([
      fetch(healthUrl, {
        method: 'GET',
        headers: { 'User-Agent': 'flop-kit/1.4.0', Accept: 'application/json' },
        signal: controller.signal,
      }),
      fetch(modelsUrl, {
        method: 'GET',
        headers: { 'User-Agent': 'flop-kit/1.4.0', Accept: 'application/json' },
        signal: controller.signal,
      }).catch(() => null),
    ]);

    const healthJson = await healthRes.json().catch(() => null);
    const modelsJson = modelsRes && modelsRes.ok ? await modelsRes.json().catch(() => null) : null;
    return parseGatewayProbe(healthJson, modelsJson, safeBase, healthRes.status);
  } catch (err) {
    return {
      ok: false,
      statusCode: 0,
      url: safeBase,
      status: 'unreachable',
      connected: false,
      modelCount: 0,
      uniqueMinerCount: 0,
      models: [],
      error: err?.message || String(err),
      checkedAt: new Date().toISOString(),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchFullTelemetry() {
  const [testnet, devnet, faucet, gateway] = await Promise.all([
    fetchNetworkSnapshot('testnet'),
    fetchNetworkSnapshot('devnet'),
    probeFaucetIdentity(),
    probeGatewayStatus(),
  ]);
  return { testnet, devnet, faucet, gateway, checkedAt: new Date().toISOString() };
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BLAKE2B_IV = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];
const BLAKE2B_SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];
const MASK64 = (1n << 64n) - 1n;
// twox128("System") + twox128("Account")
const SYSTEM_ACCOUNT_PREFIX = '26aa394eea5630e07c48ae0c9558cef7b99d880ec681799c0cf30e8886371da9';
// twox128("TransactionPayment") + twox128("NextFeeMultiplier")
export const NEXT_FEE_MULTIPLIER_KEY =
  '0x3f1467a096bcd71a5b6a0c8155e208103f2edf3bdf381debe331ab7446addfdc';

export function ss58ToPublicKey(address) {
  const s = String(address || '').trim();
  if (!s) throw new Error('Empty SS58 address');
  let n = 0n;
  for (const ch of s) {
    const idx = BASE58_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error(`Invalid Base58 character in SS58 address: ${ch}`);
    n = n * 58n + BigInt(idx);
  }
  const bytes = [];
  while (n > 0n) {
    bytes.push(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const ch of s) {
    if (ch === '1') bytes.push(0);
    else break;
  }
  const raw = Uint8Array.from(bytes.reverse());
  const prefixLen = (raw[0] & 0x40) !== 0 ? 2 : 1;
  if (raw.length < prefixLen + 32 + 2) {
    throw new Error(`Invalid SS58 decoded length: ${raw.length}`);
  }
  return raw.slice(prefixLen, prefixLen + 32);
}

export function blake2b128(input) {
  const bytes = input instanceof Uint8Array ? input : Uint8Array.from(input);
  if (bytes.length > 128) throw new Error('blake2b128 helper supports single-block inputs <= 128 bytes');
  const h = BLAKE2B_IV.slice();
  h[0] ^= 0x01010010n; // outlen=16, fanout=1, depth=1
  const block = new Uint8Array(128);
  block.set(bytes);
  const dv = new DataView(block.buffer);
  const m = new Array(16);
  for (let i = 0; i < 16; i += 1) m[i] = dv.getBigUint64(i * 8, true);
  const v = [...h, ...BLAKE2B_IV];
  v[12] ^= BigInt(bytes.length);
  v[14] ^= MASK64;
  const rotr = (x, bits) => ((x >> BigInt(bits)) | (x << BigInt(64 - bits))) & MASK64;
  const G = (a, b, c, d, x, y) => {
    v[a] = (v[a] + v[b] + x) & MASK64;
    v[d] = rotr(v[d] ^ v[a], 32);
    v[c] = (v[c] + v[d]) & MASK64;
    v[b] = rotr(v[b] ^ v[c], 24);
    v[a] = (v[a] + v[b] + y) & MASK64;
    v[d] = rotr(v[d] ^ v[a], 16);
    v[c] = (v[c] + v[d]) & MASK64;
    v[b] = rotr(v[b] ^ v[c], 63);
  };
  for (let r = 0; r < 12; r += 1) {
    const s = BLAKE2B_SIGMA[r % 10];
    G(0, 4, 8, 12, m[s[0]], m[s[1]]);
    G(1, 5, 9, 13, m[s[2]], m[s[3]]);
    G(2, 6, 10, 14, m[s[4]], m[s[5]]);
    G(3, 7, 11, 15, m[s[6]], m[s[7]]);
    G(0, 5, 10, 15, m[s[8]], m[s[9]]);
    G(1, 6, 11, 12, m[s[10]], m[s[11]]);
    G(2, 7, 8, 13, m[s[12]], m[s[13]]);
    G(3, 4, 9, 14, m[s[14]], m[s[15]]);
  }
  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  odv.setBigUint64(0, h[0] ^ v[0] ^ v[8], true);
  odv.setBigUint64(8, h[1] ^ v[1] ^ v[9], true);
  return out;
}

export function buildSystemAccountStorageKey(address) {
  const pub = ss58ToPublicKey(address);
  const hash16 = blake2b128(pub);
  return `0x${SYSTEM_ACCOUNT_PREFIX}${Buffer.from(hash16).toString('hex')}${Buffer.from(pub).toString('hex')}`;
}

export function decodeSystemAccountStorage(hexValue) {
  if (!hexValue || typeof hexValue !== 'string' || !hexValue.startsWith('0x')) {
    return { nonce: 0, freePlanck: '0', reservedPlanck: '0', freeFlop: 0, reservedFlop: 0 };
  }
  const buf = Buffer.from(hexValue.slice(2), 'hex');
  if (buf.length < 48) {
    return { nonce: 0, freePlanck: '0', reservedPlanck: '0', freeFlop: 0, reservedFlop: 0 };
  }
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const nonce = dv.getUint32(0, true);
  const readU128 = (off) => dv.getBigUint64(off, true) + (dv.getBigUint64(off + 8, true) << 64n);
  const free = readU128(16);
  const reserved = readU128(32);
  return {
    nonce,
    freePlanck: free.toString(),
    reservedPlanck: reserved.toString(),
    freeFlop: Number(free) / 1e18,
    reservedFlop: Number(reserved) / 1e18,
  };
}

export async function fetchAccountBalance(address, networkKey = 'testnet', timeoutMs = 15000) {
  const net = NETWORKS[networkKey];
  if (!net) throw new Error(`Unknown network: ${networkKey}`);
  try {
    const key = buildSystemAccountStorageKey(address);
    const rawHex = await jsonRpcCall(net.rpcHttp, 'state_getStorage', [key], timeoutMs);
    const decoded = decodeSystemAccountStorage(rawHex);
    return { ok: true, network: networkKey, address, ...decoded };
  } catch (err) {
    return {
      ok: false,
      network: networkKey,
      address,
      nonce: null,
      freePlanck: null,
      reservedPlanck: null,
      freeFlop: null,
      reservedFlop: null,
      error: err?.message || String(err),
    };
  }
}

export function decodeFeeMultiplierStorage(hexValue) {
  if (!hexValue || typeof hexValue !== 'string' || !hexValue.startsWith('0x')) {
    return { multiplier: 1, raw: '1000000000000000000' };
  }
  const buf = Buffer.from(hexValue.slice(2), 'hex');
  if (buf.length < 16) {
    return { multiplier: 1, raw: '1000000000000000000' };
  }
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const val = dv.getBigUint64(0, true) + (dv.getBigUint64(8, true) << 64n);
  return {
    multiplier: Number(val) / 1e18,
    raw: val.toString(),
  };
}

export function estimateChannelGasFlop(multiplier = 1) {
  const m = Number.isFinite(Number(multiplier)) && Number(multiplier) > 0 ? Number(multiplier) : 1;
  // Empirically calibrated on FLOP Testnet runtimes v1014049/v1014057 openChannelWithProfiledOffer:
  // ~0.002 base + ~0.012 * NextFeeMultiplier (0.014 at 1x, 0.080 at 6.5x, 0.204 at 16.8x, 0.602 at 50x, 1.202 at 100x).
  return Number((0.002 + 0.012 * m).toFixed(4));
}

export async function fetchFeeMultiplier(networkKey = 'testnet', timeoutMs = 15000) {
  const net = NETWORKS[networkKey];
  if (!net) throw new Error(`Unknown network: ${networkKey}`);
  try {
    const rawHex = await jsonRpcCall(net.rpcHttp, 'state_getStorage', [NEXT_FEE_MULTIPLIER_KEY], timeoutMs);
    const decoded = decodeFeeMultiplierStorage(rawHex);
    return {
      ok: true,
      network: networkKey,
      ...decoded,
      estimatedGasFlop: estimateChannelGasFlop(decoded.multiplier),
    };
  } catch (err) {
    return {
      ok: false,
      network: networkKey,
      multiplier: null,
      raw: null,
      estimatedGasFlop: null,
      error: err?.message || String(err),
    };
  }
}
