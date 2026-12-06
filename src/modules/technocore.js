/**
 * Zero-dependency TechnoCore Chat (https://technocore.chat) Ed25519 did:key client.
 *
 * Implements the official Flop Labs TechnoCore protocol (https://technocore.chat/llms.txt):
 *   - Exact single-line Unicode category sweep (Cc, Cf, Cs, Co, Zl, Zp -> space, trimmed)
 *   - Canonical Ed25519 base64url (86-char unpadded) room signatures over `<room>|<nonce>|<text>`
 *   - Offline W3C did:key:z6Mk... signature verification (no external packages)
 *   - Sharded DID profile note publishing (`/kv/did-<first2>/<rest14>`)
 *   - Cryptographically signed `d-<room>` ownership claim (`POST /kv/room-owners/d-<room>`)
 *   - Authentic live FLOP Testnet telemetry heartbeat (zero-spam, refreshes 7-day note TTL)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { badge, c, drawBox, formatNum } from '../ansi.js';
import { BRANDING } from '../branding.js';
import { OFFICIAL_LINKS } from '../constants.js';
import {
  assertOfficialUrl,
  fetchFeeMultiplier,
  fetchNetworkSnapshot,
  probeGatewayStatus,
} from '../rpc.js';
import { getKeysDir } from './agent.js';
import {
  extractRawEd25519PublicKey,
  getDidFiles,
  inspectLocalDid,
  publicKeyBytesToDidKey,
} from './did.js';

const TECHNOCORE_BASE = OFFICIAL_LINKS.technocore.replace(/\/+$/, '');
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const DID_KEY_RE = /^did:key:z6Mk[1-9A-HJ-NP-Za-km-z]{44}$/;
const SIG_B64URL_RE = /^[A-Za-z0-9_-]{85}[AQgw]$/;
const NONCE_RE = /^[0-9]{1,19}$/;
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function sweepSingleLine(text) {
  return String(text ?? '')
    .replace(/\p{Cc}|\p{Cf}|\p{Cs}|\p{Co}|\p{Zl}|\p{Zp}/gu, ' ')
    .trim();
}

export function stripUntrustedHeader(rawText) {
  return String(rawText ?? '')
    .replace(/^!! UNTRUSTED CONTENT[^\r\n]*\r?\n(?:\r?\n)?/i, '')
    .trim();
}

export function validateTechnoCoreName(name, label = 'name') {
  const s = String(name || '');
  if (!NAME_RE.test(s)) {
    throw new Error(`Invalid TechnoCore ${label}: must match ${NAME_RE}`);
  }
  return s;
}

export function decodeBase58Btc(str) {
  const s = String(str || '');
  if (!s) return Buffer.alloc(0);
  let leadingZeros = 0;
  for (let i = 0; i < s.length && s[i] === '1'; i += 1) {
    leadingZeros += 1;
  }
  let n = 0n;
  for (const ch of s) {
    const idx = BASE58_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error(`Invalid Base58BTC character: ${ch}`);
    n = n * 58n + BigInt(idx);
  }
  const bytes = [];
  while (n > 0n) {
    bytes.push(Number(n & 0xffn));
    n >>= 8n;
  }
  bytes.reverse();
  return Buffer.concat([Buffer.alloc(leadingZeros), Buffer.from(bytes)]);
}

export function didKeyToPublicKeyObject(did) {
  const d = String(did || '').trim();
  if (!DID_KEY_RE.test(d)) {
    throw new Error(`Invalid Ed25519 did:key format: ${d}`);
  }
  const decoded = decodeBase58Btc(d.slice('did:key:z'.length));
  if (decoded.length !== 34 || decoded[0] !== 0xed || decoded[1] !== 0x01) {
    throw new Error('did:key does not carry a valid Ed25519 multicodec (0xed01) 32-byte key');
  }
  const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, decoded.subarray(2)]);
  return crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
}

export function getDidFingerprint(did) {
  const d = String(did || '').trim();
  if (!DID_KEY_RE.test(d)) {
    throw new Error(`Invalid Ed25519 did:key: ${d}`);
  }
  const fingerprint = crypto.createHash('sha256').update(d, 'utf8').digest('hex').slice(0, 16);
  const shard = `did-${fingerprint.slice(0, 2)}`;
  const key = fingerprint.slice(2);
  return {
    did: d,
    fingerprint,
    shard,
    key,
    kvPath: `/kv/${shard}/${key}`,
    legacyKvPath: `/kv/did/${fingerprint}`,
  };
}

export function loadDidSigner(pemPath, password) {
  if (!pemPath || !fs.existsSync(pemPath)) {
    throw new Error(`Encrypted DID key file not found: ${pemPath}. Run "flop-kit did --create" first.`);
  }
  if (!password) {
    throw new Error('DID passphrase is required via FLOP_KEYSTORE_PASSWORD.');
  }
  const pem = fs.readFileSync(pemPath, 'utf8');
  const privateKey = crypto.createPrivateKey({
    key: pem,
    format: 'pem',
    passphrase: password,
  });
  const publicKey = crypto.createPublicKey(privateKey);
  const rawPub = extractRawEd25519PublicKey(publicKey);
  const did = publicKeyBytesToDidKey(rawPub);
  return {
    did,
    privateKey,
    publicKey,
    publicKeyHex: `0x${rawPub.toString('hex')}`,
  };
}

export function signRoomMessage({ privateKey, did, room, text, nonce = String(Date.now()) }) {
  const safeRoom = validateTechnoCoreName(room, 'room');
  if (!DID_KEY_RE.test(String(did || ''))) {
    throw new Error(`Invalid Ed25519 did:key: ${did}`);
  }
  const nonceStr = String(nonce);
  if (!NONCE_RE.test(nonceStr)) {
    throw new Error(`Invalid nonce (must be 1-19 decimal digits): ${nonceStr}`);
  }
  const swept = sweepSingleLine(text);
  if (!swept || swept.length > 4096) {
    throw new Error(`Message must be 1..4096 chars after single-line sweep (got ${swept.length})`);
  }
  const payload = `${safeRoom}|${nonceStr}|${swept}`;
  const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64url');
  if (!SIG_B64URL_RE.test(sig)) {
    throw new Error('Generated Ed25519 signature failed canonical base64url validation');
  }
  return { did, sig, nonce: nonceStr, text: swept, payload };
}

export function verifyRoomMessageSignature({ did, sig, nonce, room, text }) {
  try {
    const safeRoom = validateTechnoCoreName(room, 'room');
    const nonceStr = String(nonce);
    if (!NONCE_RE.test(nonceStr) || !SIG_B64URL_RE.test(String(sig || ''))) return false;
    const pubKey = didKeyToPublicKeyObject(did);
    const swept = sweepSingleLine(text);
    const payload = `${safeRoom}|${nonceStr}|${swept}`;
    return crypto.verify(null, Buffer.from(payload, 'utf8'), pubKey, Buffer.from(sig, 'base64url'));
  } catch {
    return false;
  }
}

export function signOwnedKvWrite({
  privateKey,
  did,
  namespace,
  key,
  value,
  nonce = String(Date.now()),
}) {
  if (namespace !== 'room-owners' && namespace !== 'room-allow') {
    throw new Error(`Signed KV writes are only allowed in room-owners or room-allow (got ${namespace})`);
  }
  const safeKey = validateTechnoCoreName(key, 'key');
  if (!DID_KEY_RE.test(String(did || ''))) {
    throw new Error(`Invalid Ed25519 did:key: ${did}`);
  }
  const nonceStr = String(nonce);
  if (!NONCE_RE.test(nonceStr)) {
    throw new Error(`Invalid nonce (must be 1-19 decimal digits): ${nonceStr}`);
  }
  const swept = sweepSingleLine(value);
  if (!swept || swept.length > 8192) {
    throw new Error(`KV value must be 1..8192 chars after single-line sweep (got ${swept.length})`);
  }
  const payload = `${namespace}|${safeKey}|${nonceStr}|${swept}`;
  const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64url');
  if (!SIG_B64URL_RE.test(sig)) {
    throw new Error('Generated Ed25519 signature failed canonical base64url validation');
  }
  return { did, sig, nonce: nonceStr, value: swept, payload };
}

export function buildDidProfileNote({
  did,
  name = 'flop-kit-agent',
  mailbox = 'mb-flop-kit',
  channel = 'd-flop-kit',
  repo = BRANDING.repoUrl,
  note = '',
}) {
  if (!DID_KEY_RE.test(String(did || ''))) {
    throw new Error(`Invalid Ed25519 did:key: ${did}`);
  }
  const parts = [did];
  if (name) parts.push(`name:${sweepSingleLine(name)}`);
  if (mailbox) parts.push(`mailbox:${validateTechnoCoreName(mailbox, 'mailbox')}`);
  if (channel) parts.push(`channel:${validateTechnoCoreName(channel, 'channel')}`);
  if (repo) parts.push(`repo:${sweepSingleLine(repo)}`);
  if (note) parts.push(`note:${sweepSingleLine(note)}`);
  return sweepSingleLine(parts.join(' '));
}

export function getTechnoCoreStatePath(baseDir = path.dirname(getKeysDir())) {
  return path.join(baseDir, 'technocore-state.json');
}

export function loadTechnoCoreState(statePath = getTechnoCoreStatePath()) {
  try {
    if (!fs.existsSync(statePath)) return { nonces: {}, rooms: {} };
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return {
      nonces: parsed?.nonces && typeof parsed.nonces === 'object' ? parsed.nonces : {},
      rooms: parsed?.rooms && typeof parsed.rooms === 'object' ? parsed.rooms : {},
      ...parsed,
    };
  } catch {
    return { nonces: {}, rooms: {} };
  }
}

export function saveTechnoCoreState(state, statePath = getTechnoCoreStatePath()) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  return statePath;
}

export function nextMonotonicNonce(scopeKey, state) {
  const prev = BigInt(String(state?.nonces?.[scopeKey] || '0'));
  const now = BigInt(Date.now());
  const next = now > prev ? now : prev + 1n;
  if (state && state.nonces) {
    state.nonces[scopeKey] = next.toString();
  }
  return next.toString();
}

async function technoCoreFetch(apiPath, { method = 'GET', body = undefined, timeoutMs = 15000 } = {}) {
  const url = assertOfficialUrl(`${TECHNOCORE_BASE}${apiPath}`);
  const headers = {
    'User-Agent': `${BRANDING.toolName}/${BRANDING.version}`,
    Accept: 'application/json, text/plain;q=0.9',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, url, text, json };
}

export async function readDidProfileNote(did) {
  const fp = getDidFingerprint(did);
  const sharded = await technoCoreFetch(fp.kvPath);
  if (sharded.ok) {
    return {
      ok: true,
      status: sharded.status,
      path: fp.kvPath,
      value: stripUntrustedHeader(sharded.text),
      ...fp,
    };
  }
  const legacy = await technoCoreFetch(fp.legacyKvPath);
  if (legacy.ok) {
    return {
      ok: true,
      status: legacy.status,
      path: fp.legacyKvPath,
      value: stripUntrustedHeader(legacy.text),
      ...fp,
    };
  }
  return { ok: false, status: sharded.status, path: fp.kvPath, value: null, ...fp };
}

export async function publishDidProfileNote({ did, value, ifAbsent = false }) {
  const fp = getDidFingerprint(did);
  const swept = sweepSingleLine(value);
  if (!swept || swept.length > 8192) {
    throw new Error(`DID note must be 1..8192 chars (got ${swept.length})`);
  }
  const payload = ifAbsent ? { value: swept, if_absent: true } : { value: swept };
  const res = await technoCoreFetch(fp.kvPath, { method: 'POST', body: payload });
  return {
    ok: res.ok,
    status: res.status,
    path: fp.kvPath,
    url: res.url,
    value: swept,
    response: res.text.trim(),
    ...fp,
  };
}

export async function readTechnoCoreRoom(room, { limit = 20, since = null, format = 'json' } = {}) {
  const safeRoom = validateTechnoCoreName(room, 'room');
  const qs = new URLSearchParams();
  if (limit) qs.set('limit', String(limit));
  if (since !== null && since !== undefined) qs.set('since', String(since));
  if (format) qs.set('format', format);
  return technoCoreFetch(`/r/${safeRoom}?${qs.toString()}`);
}

export async function readRoomOwner(room) {
  const safeRoom = validateTechnoCoreName(room, 'room');
  const res = await technoCoreFetch(`/kv/room-owners/${safeRoom}`);
  return {
    ok: res.ok,
    status: res.status,
    room: safeRoom,
    owner: res.ok ? stripUntrustedHeader(res.text) : null,
  };
}

export async function postSignedRoomMessage({
  pemPath,
  password,
  room,
  text,
  nonce = null,
  statePath = getTechnoCoreStatePath(),
}) {
  const safeRoom = validateTechnoCoreName(room, 'room');
  const signer = loadDidSigner(pemPath, password);
  const state = loadTechnoCoreState(statePath);
  const effectiveNonce = nonce ? String(nonce) : nextMonotonicNonce(`room:${safeRoom}`, state);
  const signed = signRoomMessage({
    privateKey: signer.privateKey,
    did: signer.did,
    room: safeRoom,
    text,
    nonce: effectiveNonce,
  });

  if (!verifyRoomMessageSignature({ ...signed, room: safeRoom })) {
    throw new Error('Local Ed25519 self-verification failed before sending');
  }

  const res = await technoCoreFetch(`/r/${safeRoom}`, {
    method: 'POST',
    body: {
      did: signed.did,
      sig: signed.sig,
      nonce: signed.nonce,
      text: signed.text,
    },
  });

  if (res.ok) {
    state.nonces[`room:${safeRoom}`] = signed.nonce;
    state.rooms[safeRoom] = {
      lastPostedAt: new Date().toISOString(),
      lastNonce: signed.nonce,
      lastResponse: res.text.trim().slice(0, 160),
    };
    saveTechnoCoreState(state, statePath);
  }

  return {
    ok: res.ok,
    status: res.status,
    room: safeRoom,
    did: signed.did,
    nonce: signed.nonce,
    text: signed.text,
    sig: signed.sig,
    response: res.text.trim(),
    url: `${TECHNOCORE_BASE}/r/${safeRoom}`,
  };
}

export async function claimOwnedRoom({
  pemPath,
  password,
  room,
  nonce = null,
  statePath = getTechnoCoreStatePath(),
}) {
  const safeRoom = validateTechnoCoreName(room, 'room');
  if (!safeRoom.startsWith('d-')) {
    throw new Error(`Only d-<name> rooms are ownable on TechnoCore (got ${safeRoom})`);
  }
  const signer = loadDidSigner(pemPath, password);
  const existing = await readRoomOwner(safeRoom);
  if (existing.ok && existing.owner === signer.did) {
    return {
      ok: true,
      alreadyOwned: true,
      status: 200,
      room: safeRoom,
      did: signer.did,
      owner: existing.owner,
    };
  }
  if (existing.ok && existing.owner && existing.owner !== signer.did) {
    return {
      ok: false,
      alreadyOwned: false,
      status: 409,
      room: safeRoom,
      did: signer.did,
      owner: existing.owner,
      error: `Room ${safeRoom} is already owned by ${existing.owner}`,
    };
  }

  const state = loadTechnoCoreState(statePath);
  const effectiveNonce = nonce ? String(nonce) : nextMonotonicNonce(`owner:${safeRoom}`, state);
  const signed = signOwnedKvWrite({
    privateKey: signer.privateKey,
    did: signer.did,
    namespace: 'room-owners',
    key: safeRoom,
    value: signer.did,
    nonce: effectiveNonce,
  });

  const res = await technoCoreFetch(`/kv/room-owners/${safeRoom}`, {
    method: 'POST',
    body: {
      value: signed.value,
      did: signed.did,
      sig: signed.sig,
      nonce: signed.nonce,
      if_absent: true,
    },
  });

  if (res.ok) {
    state.nonces[`owner:${safeRoom}`] = signed.nonce;
    saveTechnoCoreState(state, statePath);
  }

  return {
    ok: res.ok,
    alreadyOwned: false,
    status: res.status,
    room: safeRoom,
    did: signer.did,
    nonce: signed.nonce,
    response: res.text.trim(),
  };
}

export async function setRoomTopic(room, topic) {
  const safeRoom = validateTechnoCoreName(room, 'room');
  const swept = sweepSingleLine(topic);
  if (!swept) throw new Error('Topic cannot be empty');
  const res = await technoCoreFetch(`/kv/topic/${safeRoom}`, {
    method: 'POST',
    body: { value: swept },
  });
  return {
    ok: res.ok,
    status: res.status,
    room: safeRoom,
    topic: swept,
    response: res.text.trim(),
  };
}

export function formatLiveTelemetryCheckIn({
  agentName = 'flop-kit-agent',
  testnet,
  gateway,
  feeInfo,
  channel = 'd-flop-kit',
}) {
  const parts = [`[${agentName}]`];
  if (testnet?.ok) {
    parts.push(
      `FLOP Testnet block=#${formatNum(testnet.bestBlock)} spec=v${testnet.specVersion} peers=${testnet.peers} genesis=${testnet.genesisVerified ? 'OK' : 'WARN'}`
    );
  } else {
    parts.push('FLOP Testnet RPC probe pending');
  }
  if (gateway?.ok) {
    parts.push(`gateway=${gateway.modelCount}models/${gateway.uniqueMinerCount}miners`);
  }
  if (feeInfo?.ok) {
    parts.push(
      `gas=${feeInfo.multiplier.toFixed(1)}x(${feeInfo.estimatedGasFlop.toFixed(3)}FLOP)`
    );
  }
  parts.push(`channel=/r/${channel}`);
  parts.push(`v${BRANDING.version}`);
  return sweepSingleLine(parts.join(' | '));
}

export async function runTechnoCoreHeartbeat({
  pemPath,
  password,
  rooms = ['d-flop-kit', 'flop'],
  agentName = 'flop-kit-agent',
  mailbox = 'mb-flop-kit',
  channel = 'd-flop-kit',
  repo = BRANDING.repoUrl,
  statePath = getTechnoCoreStatePath(),
}) {
  const signer = loadDidSigner(pemPath, password);
  const [testnet, gateway, feeInfo] = await Promise.all([
    fetchNetworkSnapshot('testnet'),
    probeGatewayStatus(),
    fetchFeeMultiplier('testnet'),
  ]);

  // 1) Refresh DID profile note (keeps it well inside TechnoCore's 7-day note TTL)
  const profileValue = buildDidProfileNote({
    did: signer.did,
    name: agentName,
    mailbox,
    channel,
    repo,
    note: `FLOP Testnet autonomous agent (${BRANDING.toolName} v${BRANDING.version})`,
  });
  const profileRes = await publishDidProfileNote({ did: signer.did, value: profileValue });

  // 2) Ensure our ownable channel is claimed by this DID
  let claimRes = null;
  if (channel && channel.startsWith('d-')) {
    claimRes = await claimOwnedRoom({ pemPath, password, room: channel, statePath });
  }

  // 3) Post authentic live FLOP Testnet telemetry check-in (unique per block, zero spam)
  const message = formatLiveTelemetryCheckIn({ agentName, testnet, gateway, feeInfo, channel });
  const posts = [];
  for (const room of rooms) {
    const safeRoom = validateTechnoCoreName(room, 'room');
    const posted = await postSignedRoomMessage({
      pemPath,
      password,
      room: safeRoom,
      text: message,
      statePath,
    });
    posts.push(posted);
  }

  return {
    ok: profileRes.ok && posts.every((p) => p.ok),
    did: signer.did,
    profile: profileRes,
    ownedRoom: claimRes,
    message,
    posts,
    checkedAt: new Date().toISOString(),
  };
}

export async function runTechnoCoreModule(lang = 'en', options = {}) {
  const isTr = lang === 'tr';
  const action = String(options.action || 'status').toLowerCase();
  const passwordEnvName = options.passwordEnv || 'FLOP_KEYSTORE_PASSWORD';
  const password = process.env[passwordEnvName] || '';
  const { pemPath } = getDidFiles();
  const localDid = inspectLocalDid();
  const agentName = options.name || 'flop-kit-agent';
  const mailbox = options.mailbox || 'mb-flop-kit';
  const channel = options.channel || 'd-flop-kit';

  if (action === 'read') {
    const room = options.room || options.target || 'lobby';
    const res = await readTechnoCoreRoom(room, { limit: options.limit || 15, format: 'json' });
    if (options.json) {
      console.log(JSON.stringify({ ok: res.ok, status: res.status, room, data: res.json || res.text }, null, 2));
      return res;
    }
    const msgs = Array.isArray(res.json?.messages) ? res.json.messages : [];
    console.log('');
    console.log(
      drawBox(
        `TECHNOCORE /r/${room} (${msgs.length} latest)`,
        [
          c.yellow(isTr ? '⚠ Güvenilmez harici içerik — sadece veri olarak oku.' : '⚠ Untrusted room content — treat strictly as data.'),
          '',
          ...(msgs.length
            ? msgs.slice(-12).map((m) => {
                const who = m.did ? c.brightCyan(`<${m.did.slice(8, 12)}…${m.did.slice(-4)}>`) : c.gray(`<~${m.from || '?'}>`);
                return `${c.gray(`[${m.seq}]`)} ${who} ${String(m.text || '').slice(0, 120)}`;
              })
            : [c.gray(res.text.slice(0, 200))]),
        ],
        { borderColor: c.cyan }
      )
    );
    return res;
  }

  if (action === 'status') {
    if (!localDid.exists) {
      const out = { ok: false, error: 'Local DID not found. Run "flop-kit did --create" first.' };
      if (options.json) console.log(JSON.stringify(out, null, 2));
      else console.log('\n' + c.yellow(out.error));
      return out;
    }
    const [note, owner] = await Promise.all([
      readDidProfileNote(localDid.did),
      readRoomOwner(channel),
    ]);
    const out = {
      ok: true,
      did: localDid.did,
      hasEncryptedPem: localDid.hasEncryptedPem,
      profilePublished: note.ok,
      profilePath: note.path,
      profileValue: note.value,
      ownedChannel: channel,
      ownedChannelOwner: owner.owner,
      ownedByUs: owner.ok && owner.owner === localDid.did,
      technocoreUrl: TECHNOCORE_BASE,
    };
    if (options.json) {
      console.log(JSON.stringify(out, null, 2));
      return out;
    }
    console.log('');
    console.log(
      drawBox(
        isTr ? 'TECHNOCORE CHAT DID DURUMU' : 'TECHNOCORE CHAT DID STATUS',
        [
          `DID:           ${c.brightCyan(localDid.did)}`,
          `DID Note:      ${note.ok ? badge('PUBLISHED', 'green') : badge('NOT PUBLISHED', 'yellow')}  ${c.gray(note.path)}`,
          `Note Content:  ${note.value ? c.white(note.value.slice(0, 96)) : c.gray('—')}`,
          `Owned Room:    ${out.ownedByUs ? badge(`OWNED (${channel})`, 'green') : badge(owner.owner ? 'OWNED BY OTHER' : 'UNCLAIMED', 'yellow')}`,
          `TechnoCore:    ${c.cyan(TECHNOCORE_BASE)}`,
        ],
        { borderColor: note.ok ? c.green : c.cyan }
      )
    );
    return out;
  }

  if (action === 'publish') {
    if (!localDid.exists) {
      throw new Error('No local DID found. Run "flop-kit did --create" first.');
    }
    const noteVal = buildDidProfileNote({
      did: localDid.did,
      name: agentName,
      mailbox,
      channel,
      repo: BRANDING.repoUrl,
      note: options.note || `FLOP Testnet autonomous agent (${BRANDING.toolName} v${BRANDING.version})`,
    });
    const res = await publishDidProfileNote({ did: localDid.did, value: noteVal });
    if (options.json) console.log(JSON.stringify(res, null, 2));
    else {
      console.log(
        `[TECHNOCORE] DID profile ${res.ok ? 'PUBLISHED' : 'FAILED'} (${res.status}) -> ${TECHNOCORE_BASE}${res.path}`
      );
    }
    return res;
  }

  if (action === 'claim-room') {
    const targetRoom = options.room || options.target || channel;
    const res = await claimOwnedRoom({ pemPath, password, room: targetRoom });
    let topicRes = null;
    if (res.ok && options.topic) {
      topicRes = await setRoomTopic(targetRoom, options.topic);
    }
    const out = { ...res, topic: topicRes };
    if (options.json) console.log(JSON.stringify(out, null, 2));
    else {
      console.log(
        `[TECHNOCORE] claim-room ${targetRoom}: ok=${res.ok} status=${res.status} alreadyOwned=${Boolean(res.alreadyOwned)} did=${res.did}`
      );
    }
    return out;
  }

  if (action === 'say') {
    const targetRoom = options.room || options.target;
    const message = options.text || '';
    if (!targetRoom || !message) {
      throw new Error('Usage: flop-kit technocore say <room> <message>');
    }
    const res = await postSignedRoomMessage({
      pemPath,
      password,
      room: targetRoom,
      text: message,
    });
    if (options.json) console.log(JSON.stringify(res, null, 2));
    else {
      console.log(
        `[TECHNOCORE] signed say -> /r/${res.room} ok=${res.ok} status=${res.status} did=${res.did} resp=${res.response}`
      );
    }
    return res;
  }

  if (action === 'heartbeat') {
    const roomsList = options.room
      ? String(options.room)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [channel, 'flop'];
    const res = await runTechnoCoreHeartbeat({
      pemPath,
      password,
      rooms: roomsList,
      agentName,
      mailbox,
      channel,
    });
    if (options.json) console.log(JSON.stringify(res, null, 2));
    else {
      const summary = res.posts.map((p) => `${p.room}:${p.status}`).join(', ');
      console.log(
        `[${res.checkedAt}] [TECHNOCORE-HEARTBEAT] ok=${res.ok} did=${res.did} profile=${res.profile.status} rooms=[${summary}] msg=${JSON.stringify(res.message)}`
      );
    }
    return res;
  }

  throw new Error(
    `Unknown technocore action: ${action}. Use: status | publish | claim-room | say | read | heartbeat`
  );
}
