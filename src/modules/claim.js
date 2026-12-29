/**
 * Signed FLOP Testnet Agent Faucet Claim Module (10 test $FLOP / rolling 24h).
 *
 * Implements the official protocol documented in https://flop.network/llms.txt
 * ("## Get Testnet FLOP"):
 *   1. Verify GET https://faucet.flop.network/chain matches Testnet genesis & live RPC block 0.
 *   2. Verify GET https://faucet.flop.network/limits shows faucet.status === "open"
 *      and claimPath === "/v1/testnet/agent-claims".
 *   3. Sign UTF-8 challenge: flop-faucet-agent/v1|<genesisHash>|<address>|<nonce>
 *   4. POST https://faucet.flop.network/v1/testnet/agent-claims with { address, nonce, signature }.
 *   5. Persist pending nonce locally (~/.flop-kit/claims/<address>.json) for safe idempotent retries
 *      (never stores passwords or private keys).
 *
 * Zero-dependency architecture: locates @polkadot/keyring + @polkadot/util-crypto from the
 * official @flop-labs/cli@0.11.0 cache so flop-kit keeps `"dependencies": {}`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { askLine, badge, c, drawBox, formatNum } from '../ansi.js';
import { NETWORKS, OFFICIAL_CLI, OFFICIAL_LINKS } from '../constants.js';
import { assertOfficialUrl, jsonRpcCall, probeFaucetIdentity } from '../rpc.js';
import { getKeysDir } from './agent.js';

export const AGENT_CLAIM_PREFIX = 'flop-faucet-agent/v1';

export function validateClaimNonce(nonce) {
  const s = String(nonce ?? '').trim();
  return /^[1-9]\d{0,18}$/.test(s);
}

export function buildAgentClaimMessage(genesisHash, address, nonce) {
  if (!genesisHash || !/^0x[0-9a-fA-F]{64}$/.test(genesisHash)) {
    throw new Error(`Invalid genesisHash: ${genesisHash}`);
  }
  if (!address || typeof address !== 'string' || address.trim().length < 20) {
    throw new Error(`Invalid SS58 address: ${address}`);
  }
  if (!validateClaimNonce(nonce)) {
    throw new Error(`Nonce must be a canonical decimal string up to 19 digits (got "${nonce}")`);
  }
  return `${AGENT_CLAIM_PREFIX}|${genesisHash.toLowerCase()}|${address.trim()}|${String(nonce).trim()}`;
}

export function getClaimsDir() {
  return path.join(os.homedir(), '.flop-kit', 'claims');
}

export function getClaimStatePath(address) {
  const safeAddr = String(address).replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(getClaimsDir(), `${safeAddr}.json`);
}

export function loadSavedClaimState(address) {
  const filePath = getClaimStatePath(address);
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function saveClaimState(address, state) {
  const dir = getClaimsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = getClaimStatePath(address);
  fs.writeFileSync(filePath, JSON.stringify(state, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  return filePath;
}

function findPolkadotNodeModules() {
  const candidates = [];

  // 1. Official npx cache locations (Windows & Unix)
  const localAppData = process.env.LOCALAPPDATA;
  const npxRoots = [
    localAppData ? path.join(localAppData, 'npm-cache', '_npx') : null,
    path.join(os.homedir(), '.npm', '_npx'),
    process.env.npm_config_cache ? path.join(process.env.npm_config_cache, '_npx') : null,
  ].filter(Boolean);

  for (const root of npxRoots) {
    if (!fs.existsSync(root)) continue;
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const nm = path.join(root, ent.name, 'node_modules');
      if (
        fs.existsSync(path.join(nm, '@flop-labs', 'cli')) &&
        fs.existsSync(path.join(nm, '@polkadot', 'keyring', 'index.js')) &&
        fs.existsSync(path.join(nm, '@polkadot', 'util-crypto', 'index.js'))
      ) {
        candidates.push(nm);
      }
    }
  }

  return candidates[0] || null;
}

function ensurePolkadotModules() {
  let nm = findPolkadotNodeModules();
  if (nm) return nm;

  // Warm official @flop-labs/cli@0.11.0 npx cache cleanly (no extra third-party deps)
  const execBin = process.platform === 'win32' ? 'cmd.exe' : 'npx';
  const execArgs =
    process.platform === 'win32'
      ? ['/d', '/s', '/c', 'npx', '--yes', '--package', OFFICIAL_CLI.cliPackage, 'flop', '--version']
      : ['--yes', '--package', OFFICIAL_CLI.cliPackage, 'flop', '--version'];
  execFileSync(execBin, execArgs, {
    encoding: 'utf8',
    timeout: 60000,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  nm = findPolkadotNodeModules();
  if (!nm) {
    throw new Error(
      `Could not locate @polkadot/keyring inside official ${OFFICIAL_CLI.cliPackage} cache.`
    );
  }
  return nm;
}

export async function signWithKeystore(keystorePath, password, message) {
  if (!fs.existsSync(keystorePath)) {
    throw new Error(`Keystore file not found: ${keystorePath}`);
  }
  if (!password) {
    throw new Error('Keystore password is required (set FLOP_KEYSTORE_PASSWORD env var).');
  }

  const nm = ensurePolkadotModules();
  const { cryptoWaitReady } = await import(
    pathToFileURL(path.join(nm, '@polkadot', 'util-crypto', 'index.js')).href
  );
  const { Keyring } = await import(
    pathToFileURL(path.join(nm, '@polkadot', 'keyring', 'index.js')).href
  );
  await cryptoWaitReady();

  const json = JSON.parse(fs.readFileSync(keystorePath, 'utf8'));
  const keyring = new Keyring({ ss58Format: 42 });
  const pair = keyring.addFromJson(json);
  pair.decodePkcs8(password);

  const sigBytes = pair.sign(new TextEncoder().encode(message));
  return {
    address: pair.address,
    signature: `0x${Buffer.from(sigBytes).toString('hex')}`,
  };
}

export function parseRetryAfterHeaderSeconds(headerValue, nowMs = Date.now()) {
  if (headerValue === null || headerValue === undefined) return null;
  const raw = String(headerValue).trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw);
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return Math.max(0, Math.ceil((parsed - nowMs) / 1000));
  return null;
}

export function buildAgentClaimPayload({ address, nonce, signature, asyncClaims = false }) {
  return {
    address,
    nonce,
    signature,
    ...(asyncClaims === true ? { async: true } : {}),
  };
}

function parseClaimResponseBody(rawText, res) {
  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    body = null;
  }
  const contentType = res.headers.get('content-type') || '';
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    const isHtml = /^text\/html\b/i.test(contentType) || /^\s*</.test(String(rawText || ''));
    if (isHtml) {
      const ray =
        res.headers.get('cf-ray') ||
        String(rawText || '').match(/Ray ID:\s*(?:<[^>]+>\s*)*([a-f0-9]{16,32})\b/i)?.[1] ||
        null;
      const baseMsg =
        res.status === 429
          ? /\b1015\b/.test(String(rawText || ''))
            ? 'Cloudflare rate limit (1015)'
            : 'Rate limited'
          : 'Gateway returned an HTML error page';
      body = {
        success: false,
        error: ray ? `${baseMsg} (Ray ID ${ray})` : baseMsg,
        ...(ray ? { rayId: ray } : {}),
      };
    } else {
      body = { raw: rawText };
    }
  }
  // Never propagate or persist a bearer claim receipt outside the in-memory status poll loop
  if ('receipt' in body) delete body.receipt;
  const hdrRetry = parseRetryAfterHeaderSeconds(res.headers.get('retry-after'));
  if (hdrRetry !== null && body.retryAfterSeconds === undefined) {
    body.retryAfterSeconds = hdrRetry;
  }
  return body;
}

export async function submitSignedTestnetClaim({
  keystorePath,
  password,
  explicitNonce,
  forceNewNonce = false,
  verifiedFaucet = null,
  verifiedRpcGenesis = null,
  maxBusyRetries = 1,
} = {}) {
  const expectedGenesis = NETWORKS.testnet.expectedGenesis.toLowerCase();

  // Step 1: Verify faucet /chain & /limits AND live Testnet RPC genesis block 0
  // Reuse same-cycle verified snapshots supplied by autopilot to cut duplicate faucet/RPC load in half.
  const canReuseFaucet =
    Boolean(verifiedFaucet?.ok) &&
    verifiedFaucet.detectedTarget === 'testnet' &&
    verifiedFaucet.genesisVerified === true &&
    typeof verifiedFaucet.asyncClaims === 'boolean' &&
    String(verifiedFaucet.genesisHash || '').toLowerCase() === expectedGenesis &&
    verifiedFaucet.faucetStatus === 'open';
  const canReuseGenesis =
    typeof verifiedRpcGenesis === 'string' &&
    verifiedRpcGenesis.toLowerCase() === expectedGenesis;
  const [faucetProbe, rpcGenesis] = await Promise.all([
    canReuseFaucet ? Promise.resolve(verifiedFaucet) : probeFaucetIdentity(10000),
    canReuseGenesis
      ? Promise.resolve(verifiedRpcGenesis)
      : jsonRpcCall(NETWORKS.testnet.rpcHttp, 'chain_getBlockHash', [0], 10000).catch((err) => {
          throw new Error(`Testnet RPC genesis check failed: ${err?.message || String(err)}`);
        }),
  ]);

  if (!faucetProbe.ok || faucetProbe.detectedTarget !== 'testnet') {
    throw new Error(
      `Faucet does not report FLOP Testnet (detected: ${faucetProbe.detectedTarget}). Aborting before signing.`
    );
  }
  if (!faucetProbe.genesisVerified) {
    throw new Error(
      `Faucet genesis mismatch: got ${faucetProbe.genesisHash}, expected ${expectedGenesis}`
    );
  }
  if (!rpcGenesis || rpcGenesis.toLowerCase() !== expectedGenesis) {
    throw new Error(
      `Live Testnet RPC genesis mismatch: got ${rpcGenesis}, expected ${expectedGenesis}`
    );
  }
  if (faucetProbe.faucetStatus !== 'open') {
    throw new Error(`Testnet faucet is not open (status: ${faucetProbe.faucetStatus || 'unknown'}).`);
  }

  const claimPath = faucetProbe.claimPath || '/v1/testnet/agent-claims';
  const claimUrl = assertOfficialUrl(`https://faucet.flop.network${claimPath}`);

  // Step 2: Read address from keystore JSON (public metadata) to resolve idempotent nonce
  const keystoreMeta = JSON.parse(fs.readFileSync(keystorePath, 'utf8'));
  const address = keystoreMeta.address;
  if (!address) {
    throw new Error(`Keystore missing SS58 address field: ${keystorePath}`);
  }

  const saved = loadSavedClaimState(address);
  let nonce;
  let reusedPendingNonce = false;
  // Only reuse a saved nonce when the faucet actually queued/accepted it, timed out
  // ambiguously (504 / 429), OR when the edge proxy rejected with `queue: "busy"` before
  // forwarding (official llms.txt & cli@0.15.0 instruct repeating the exact same nonce!).
  // Retain grant_pending / submitted_timeout nonces for 36h (#4585: 202->502 claims finalized up to 26.7h later).
  const reusableStatuses = new Set([
    'grant_pending',
    'included',
    'finalized',
    'submitted',
    'submitted_timeout',
    'faucet_busy',
    'http_429',
    'http_504',
  ]);
  const savedAgeMs = saved?.updatedAt ? Date.now() - Date.parse(saved.updatedAt) : Infinity;
  const maxReuseAgeMs =
    saved?.status === 'grant_pending' || saved?.status === 'submitted_timeout'
      ? 36 * 60 * 60 * 1000
      : 4 * 60 * 60 * 1000;
  const canReuseBusyNonce = saved?.status !== 'faucet_busy' || saved?.queue === 'busy';

  if (explicitNonce) {
    nonce = String(explicitNonce).trim();
  } else if (
    !forceNewNonce &&
    saved?.nonce &&
    reusableStatuses.has(saved?.status) &&
    canReuseBusyNonce &&
    Number.isFinite(savedAgeMs) &&
    savedAgeMs < maxReuseAgeMs
  ) {
    nonce = String(saved.nonce);
    reusedPendingNonce = true;
  } else {
    nonce = String(Date.now());
  }

  const message = buildAgentClaimMessage(expectedGenesis, address, nonce);

  // Step 3: Sign challenge with recipient sr25519/ed25519 keystore
  const signed = await signWithKeystore(keystorePath, password, message);
  if (signed.address !== address) {
    throw new Error(`Decoded keystore address (${signed.address}) differs from metadata (${address}).`);
  }

  // Persist idempotent nonce BEFORE POST so even a network timeout preserves the same nonce
  saveClaimState(address, {
    network: 'testnet',
    address,
    nonce,
    genesisHash: expectedGenesis,
    claimUrl,
    httpStatus: null,
    status: 'submitted_timeout',
    txHash: saved?.txHash || null,
    lastGrantAt: saved?.lastGrantAt || null,
    amountFlop: faucetProbe.agentGrantFlop ?? 10,
    updatedAt: new Date().toISOString(),
  });

  // Step 4: Submit POST to official /v1/testnet/agent-claims using async receipt lane when advertised
  const useAsyncLane = faucetProbe.asyncClaims === true;
  const payload = buildAgentClaimPayload({
    address,
    nonce,
    signature: signed.signature,
    asyncClaims: useAsyncLane,
  });
  const statusUrl = assertOfficialUrl(`${claimUrl}/status`);
  const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const submitOnce = async () => {
    const deadline = Date.now() + 120_000;
    const remainingSignal = () => AbortSignal.timeout(Math.max(1_000, deadline - Date.now()));
    let res = await fetch(claimUrl, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal: remainingSignal(),
    });

    let receipt = null;
    let prefetchedText = null;
    while (true) {
      if (res.status === 202) {
        const pending = await res.json().catch(() => null);
        if (
          !useAsyncLane ||
          pending?.status !== 'pending' ||
          pending?.success !== false ||
          typeof pending?.receipt !== 'string' ||
          !/^0x[0-9a-f]{32}$/.test(pending.receipt) ||
          (receipt && pending.receipt !== receipt)
        ) {
          throw new Error('Invalid async claim receipt returned by faucet');
        }
        const firstReceipt = !receipt;
        receipt = pending.receipt;
        if (firstReceipt) {
          // Persist grant_pending immediately (without the bearer receipt) so nonce reconciliation is crash-safe
          saveClaimState(address, {
            network: 'testnet',
            address,
            nonce,
            genesisHash: expectedGenesis,
            claimUrl,
            httpStatus: 202,
            status: 'grant_pending',
            txHash: saved?.txHash || null,
            lastGrantAt: saved?.lastGrantAt || null,
            amountFlop: faucetProbe.agentRefillFlop ?? faucetProbe.agentGrantFlop ?? 10,
            updatedAt: new Date().toISOString(),
          });
        }
        const hdrSec = parseRetryAfterHeaderSeconds(res.headers.get('retry-after'));
        const delaySec = hdrSec !== null && hdrSec > 0 ? Math.min(hdrSec, 30) : 3;
        if (Date.now() + delaySec * 1000 >= deadline) {
          return {
            httpStatus: 202,
            ok: false,
            receiptSeen: true,
            body: {
              success: false,
              status: 'grant_pending',
              reason: 'grant_pending',
              retryAfterSeconds: delaySec,
              error: 'Async claim still pending; reconcile original nonce.',
            },
          };
        }
        await sleepMs(delaySec * 1000);
        res = await fetch(statusUrl, {
          method: 'GET',
          redirect: 'error',
          cache: 'no-store',
          headers: {
            Authorization: `Bearer ${receipt}`,
            Accept: 'application/json',
          },
          signal: remainingSignal(),
        });
        continue;
      }

      if (receipt && res.status === 503) {
        const busyText = await res.text();
        let statusBusy = false;
        try {
          statusBusy = JSON.parse(busyText)?.queue === 'busy';
        } catch {
          statusBusy = false;
        }
        if (statusBusy) {
          const hdrSec = parseRetryAfterHeaderSeconds(res.headers.get('retry-after'));
          const delaySec = hdrSec !== null && hdrSec > 0 ? Math.min(hdrSec, 30) : 3;
          if (Date.now() + delaySec * 1000 < deadline) {
            await sleepMs(delaySec * 1000);
            res = await fetch(statusUrl, {
              method: 'GET',
              redirect: 'error',
              cache: 'no-store',
              headers: {
                Authorization: `Bearer ${receipt}`,
                'User-Agent': 'flop-kit/1.17.0',
                Accept: 'application/json',
              },
              signal: remainingSignal(),
            });
            continue;
          }
        }
        prefetchedText = busyText;
      }
      break;
    }

    const rawText = prefetchedText !== null ? prefetchedText : await res.text();
    const parsedBody = parseClaimResponseBody(rawText, res);
    if (receipt) {
      const definitiveFailed = res.status === 502 && parsedBody?.reason === 'transfer_failed';
      const accepted =
        res.status === 200 &&
        parsedBody?.success === true &&
        typeof parsedBody?.txHash === 'string' &&
        /^0x[0-9a-f]{64}$/i.test(parsedBody.txHash);
      if (!accepted && !definitiveFailed) {
        return {
          httpStatus: res.status,
          ok: false,
          receiptSeen: true,
          body: {
            ...parsedBody,
            success: false,
            status: 'grant_pending',
            reason: 'grant_pending',
            error: parsedBody?.error || 'Async claim status unavailable; reconcile original nonce.',
          },
        };
      }
    }
    return {
      httpStatus: res.status,
      ok: Boolean(res.ok && parsedBody?.success),
      receiptSeen: Boolean(receipt),
      body: parsedBody,
    };
  };

  let attempt = await submitOnce();
  // Honor official Retry-After politely on explicit edge saturation (`queue: "busy"`),
  // repeating the exact same signed request up to `maxBusyRetries` times (1..3) with +2s jitter.
  const clampedBusyRetries = Math.max(0, Math.min(3, Math.floor(Number(maxBusyRetries) || 0)));
  for (let busyTry = 0; busyTry < clampedBusyRetries; busyTry += 1) {
    const busyDelaySec = Number(attempt.body?.retryAfterSeconds);
    if (
      attempt.receiptSeen ||
      attempt.httpStatus !== 503 ||
      attempt.body?.reason !== 'faucet_busy' ||
      attempt.body?.queue !== 'busy' ||
      !Number.isFinite(busyDelaySec) ||
      busyDelaySec < 1 ||
      busyDelaySec > 45
    ) {
      break;
    }
    await sleepMs(Math.ceil((busyDelaySec + 2) * 1000));
    attempt = await submitOnce();
  }

  const res = { status: attempt.httpStatus, ok: attempt.ok };
  const body = attempt.body;

  const statusTag = body?.success
    ? body.status || 'submitted'
    : body?.reason || `http_${res.status}`;
  const nowIso = new Date().toISOString();

  // Persist idempotent state (strictly public fields only — NO secrets or bearer receipts)
  saveClaimState(address, {
    network: 'testnet',
    address,
    nonce,
    genesisHash: expectedGenesis,
    claimUrl,
    httpStatus: res.status,
    status: statusTag,
    queue: body?.queue || null,
    txHash: body?.txHash || saved?.txHash || null,
    lastGrantAt: body?.success ? nowIso : saved?.lastGrantAt || null,
    amountFlop: body?.amount ?? faucetProbe.agentGrantFlop ?? 10,
    updatedAt: nowIso,
  });

  return {
    ok: Boolean(res.ok && body?.success),
    httpStatus: res.status,
    address,
    nonce,
    reusedPendingNonce,
    claimUrl,
    faucet: faucetProbe,
    response: body,
  };
}

export async function runClaimModule(lang = 'en', options = {}) {
  const isTr = lang === 'tr';
  const defaultKeystore = path.join(getKeysDir(), 'agent-testnet.json');

  // Quick status-only check mode
  if (options.check) {
    const probe = await probeFaucetIdentity(10000);
    if (options.json) {
      console.log(JSON.stringify(probe, null, 2));
      return probe;
    }
    console.log('');
    console.log(
      drawBox(
        isTr ? 'TESTNET FAUCET HAZIRLIK KONTROLÜ' : 'TESTNET FAUCET READINESS CHECK',
        [
          `Endpoint:          ${c.cyan(probe.url)}`,
          `Target Network:    ${probe.detectedTarget === 'testnet' ? badge('TESTNET', 'green') : badge(String(probe.detectedTarget).toUpperCase(), 'yellow')}`,
          `Genesis Match:     ${probe.genesisVerified ? badge('VERIFIED', 'green') : badge('UNVERIFIED', 'red')}`,
          `Faucet Status:     ${probe.faucetStatus === 'open' ? badge('OPEN', 'green') : badge(String(probe.faucetStatus || '?').toUpperCase(), 'yellow')}`,
          `Agent Grant:       ${c.white(`${probe.agentGrantFlop ?? 10} test $FLOP / 24h`)}  ${c.gray(`(${probe.claimPath || '/v1/testnet/agent-claims'})`)}`,
          `Daily Remaining:   ${c.brightGreen(formatNum(probe.dailyRemainingFlop) + ' FLOP')}  |  Pending Queue: ${c.yellow(formatNum(probe.pendingGrants))}`,
          `Protocol Ref:      ${c.gray(OFFICIAL_LINKS.agentLlmsGuide)}`,
        ],
        { borderColor: c.cyan }
      )
    );
    return probe;
  }

  let keystorePath = options.keystore || defaultKeystore;
  const passwordEnvName = options.passwordEnv || 'FLOP_KEYSTORE_PASSWORD';
  let password = process.env[passwordEnvName] || '';

  if (!options.json && process.stdin.isTTY && !options.keystore) {
    console.log('');
    console.log(
      drawBox(
        isTr ? 'İMZALI TESTNET FAUCET TALEBİ (10 $FLOP / 24S)' : 'SIGNED TESTNET FAUCET CLAIM (10 $FLOP / 24H)',
        isTr
          ? [
              '• Resmi https://flop.network/llms.txt protokolünü uygular (flop-faucet-agent/v1).',
              '• İmzalamadan önce faucet /chain ile canlı Testnet RPC genesis hash eşleşmesini doğrular.',
              '• Kuyrukta (grant_pending) kalırsa aynı idempotent nonce değerini otomatik korur.',
              `• Varsayılan keystore: ${c.cyan(defaultKeystore)}`,
            ]
          : [
              '• Implements the official https://flop.network/llms.txt protocol (flop-faucet-agent/v1).',
              '• Verifies faucet /chain against live Testnet RPC block 0 genesis BEFORE signing.',
              '• Persists pending nonce automatically for safe idempotent retries (never saves passwords).',
              `• Default keystore: ${c.cyan(defaultKeystore)}`,
            ],
        { borderColor: c.cyan }
      )
    );

    const enteredPath = await askLine(
      c.brightCyan(
        isTr
          ? `\nKeystore yolu [Enter = ${defaultKeystore}]: `
          : `\nKeystore path [Enter = ${defaultKeystore}]: `
      )
    );
    if (enteredPath) keystorePath = enteredPath;
  }

  if (!fs.existsSync(keystorePath)) {
    const msg = isTr
      ? `Keystore bulunamadı: ${keystorePath}\nÖnce resmi CLI ile yeni sr25519 Agent cüzdanı oluştur:\n  npx --yes --package ${OFFICIAL_CLI.cliPackage} flop keys generate --name flop-agent-testnet --type sr25519 --out "${keystorePath}" --password-env ${passwordEnvName}`
      : `Keystore not found: ${keystorePath}\nFirst create a dedicated sr25519 Agent keystore with official CLI:\n  npx --yes --package ${OFFICIAL_CLI.cliPackage} flop keys generate --name flop-agent-testnet --type sr25519 --out "${keystorePath}" --password-env ${passwordEnvName}`;
    if (options.json) {
      console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
    } else {
      console.log('\n' + c.yellow(msg));
    }
    return { ok: false, error: msg };
  }

  if (!password) {
    const msg = isTr
      ? `${passwordEnvName} ortam değişkeni boş. Güvenlik için parolayı ortam değişkeniyle ver:\n  PowerShell: $env:${passwordEnvName} = "PAROLAN"; node bin/flop-kit.js claim\n  Bash/Zsh:   ${passwordEnvName}="PAROLAN" node bin/flop-kit.js claim`
      : `${passwordEnvName} env var is not set. Pass the keystore password via environment variable:\n  PowerShell: $env:${passwordEnvName} = "YOUR_PASSWORD"; node bin/flop-kit.js claim\n  Bash/Zsh:   ${passwordEnvName}="YOUR_PASSWORD" node bin/flop-kit.js claim`;
    if (options.json) {
      console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
    } else {
      console.log('\n' + c.yellow(msg));
    }
    return { ok: false, error: msg };
  }

  if (!options.json) {
    console.log(
      c.dim(
        isTr
          ? '\nTestnet genesis doğrulanıyor, mesaj imzalanıyor ve talep gönderiliyor...'
          : '\nVerifying Testnet genesis, signing challenge, and submitting claim...'
      )
    );
  }

  const result = await submitSignedTestnetClaim({
    keystorePath,
    password,
    explicitNonce: options.nonce,
    forceNewNonce: Boolean(options.newNonce),
  });

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return result;
  }

  const isPending = result.response?.reason === 'grant_pending';
  const statusBadge = result.ok
    ? badge(isTr ? 'BAŞARILI' : 'SUBMITTED', 'green')
    : isPending
      ? badge('QUEUED / PENDING', 'yellow')
      : badge(`HTTP ${result.httpStatus}`, 'red');

  const lines = [
    `Status:          ${statusBadge}`,
    `Address:         ${c.white(result.address)}`,
    `Nonce:           ${c.cyan(result.nonce)} ${result.reusedPendingNonce ? c.gray('(reused pending idempotent nonce)') : ''}`,
    `Endpoint:        ${c.gray(result.claimUrl)}`,
    `Daily Left:      ${c.brightGreen(formatNum(result.faucet.dailyRemainingFlop) + ' FLOP')}  |  Queue: ${c.yellow(formatNum(result.faucet.pendingGrants))}`,
  ];

  if (result.response?.txHash) {
    lines.push(`Tx Hash:         ${c.brightGreen(result.response.txHash)}`);
  }
  if (result.response?.error) {
    lines.push(`Message:         ${c.yellow(result.response.error)}`);
  }
  if (isPending) {
    lines.push(
      '',
      c.gray(
        isTr
          ? `Not: Talebin sırada. Aynı komutu ~${result.response.retryAfterSeconds || 60}s sonra tekrar çalıştırırsan aynı nonce otomatik kullanılır.`
          : `Note: Your grant is queued. Re-run 'flop-kit claim' after ~${result.response.retryAfterSeconds || 60}s — the same idempotent nonce is reused automatically.`
      )
    );
  }

  console.log('');
  console.log(
    drawBox(
      isTr ? 'TESTNET FAUCET TALEP SONUCU' : 'TESTNET FAUCET CLAIM RESULT',
      lines,
      { borderColor: result.ok ? c.green : isPending ? c.yellow : c.red }
    )
  );
  return result;
}
