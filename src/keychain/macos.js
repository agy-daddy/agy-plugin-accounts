'use strict';

const cp = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const zlib = require('node:zlib');
const {
  OFFICIAL_SERVICE,
  OFFICIAL_ACCOUNT,
  OFFICIAL_UNIFIED_ACCOUNT,
  OFFICIAL_ACCOUNTS,
  VAULT_SERVICE,
  GUI_VAULT_SERVICE,
  SECURITY_BIN
} = require('./constants');
const { normalizeEmail, decodeJwtPayload, fail } = require('../shared');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PRINTABLE_ASCII_RE = /^[ -~]+$/;
const MAX_INLINE_HEX_LEN = 2048;
const CHUNK_B64_LEN = 1000;
const CHUNK_MANIFEST_VERSION = 1;
const CHUNK_ACCOUNT_SUFFIX = '#chunk:';
const MAX_CHUNKS = 256;
const META_CACHE_TTL_MS = 2500;
const BIOUTIL_BIN = '/usr/bin/bioutil';
const SWIFT_BIN = '/usr/bin/swift';
const OSASCRIPT_BIN = '/usr/bin/osascript';

const BIOMETRIC_AUTH_SWIFT_SCRIPT = [
  'import Foundation; import LocalAuthentication',
  'let c = LAContext(); var e: NSError?',
  'guard c.canEvaluatePolicy(.deviceOwnerAuthentication, error: &e) else { fputs("LA_UNAVAILABLE\\n", stderr); exit(2) }',
  'let s = DispatchSemaphore(value: 0); var r: Int32 = 1',
  'c.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "解锁多账号管理以访问系统钥匙串") { ok, err in',
  '  if ok { r = 0 } else if let le = err as? LAError, [.userCancel, .systemCancel, .appCancel].contains(le.code) { fputs("LA_CANCELLED\\n", stderr); r = 3 } else { fputs("LA_FAILED\\n", stderr); r = 4 }',
  '  s.signal()',
  '}; s.wait(); exit(r)'
].join('\n');

const isPrintableAscii = (str) => typeof str === 'string' && PRINTABLE_ASCII_RE.test(str);
const getChunkAccountName = (account, i) => `${account}${CHUNK_ACCOUNT_SUFFIX}${i}`;

function decodeSecurityPasswordOutput(raw) {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (trimmed.length < 16 || trimmed.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(trimmed)) return raw;
  try {
    const buf = Buffer.from(trimmed, 'hex');
    const decoded = buf.toString('utf8');
    if (!Buffer.from(decoded, 'utf8').equals(buf)) return raw;
    return !isPrintableAscii(decoded) || decoded.startsWith('{') || decoded.startsWith('go-keyring-base64:') ? decoded : raw;
  } catch {
    return raw;
  }
}

function classifySecurityFailure(res) {
  const code = typeof res?.code === 'number' ? res.code : 1;
  const stderr = String(res?.stderr || '');
  if (code === 36 || /user interaction is not allowed|-25308|errSecInteractionNotAllowed|errSecAuthFailed|-25293|keychain is locked/i.test(stderr)) {
    return 'KEYCHAIN_LOCKED';
  }
  if (/default keychain could not be found|-25307/i.test(stderr)) return 'KEYCHAIN_NO_DEFAULT';
  if (code === 44 || /could not be found|SecKeychainSearchCopyNext|-25300/i.test(stderr)) return 'KEYCHAIN_ITEM_NOT_FOUND';
  return null;
}

function parseChunkManifest(rawSecret) {
  if (typeof rawSecret !== 'string' || !rawSecret.startsWith('{"__agyVaultChunked":')) return null;
  try {
    const p = JSON.parse(rawSecret);
    if (!p || p.__agyVaultChunked !== CHUNK_MANIFEST_VERSION || p.encoding !== 'gzip+base64') return null;
    if (!Number.isInteger(p.chunks) || p.chunks <= 0 || p.chunks > MAX_CHUNKS) return null;
    if (typeof p.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(p.sha256)) return null;
    return { __agyVaultChunked: CHUNK_MANIFEST_VERSION, encoding: 'gzip+base64', chunks: p.chunks, sha256: p.sha256.toLowerCase() };
  } catch {
    return null;
  }
}

function validateKeychainToken(value, fieldName) {
  if (typeof value !== 'string') throw new Error(`${fieldName} must be a non-empty string`);
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${fieldName} must not be empty`);
  if (CONTROL_CHAR_RE.test(trimmed)) throw new Error(`${fieldName} contains disallowed control characters`);
  return trimmed;
}

function formatInteractiveArg(value) {
  return `"${validateKeychainToken(value, 'keychain argument').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function encodeHexSecret(secret) {
  if (typeof secret !== 'string' || !secret.length) throw new Error('Keychain secret payload must be a non-empty string');
  return Buffer.from(secret, 'utf8').toString('hex');
}

/** Extract non-secret identity metadata (email, sub) purely in memory. */
function extractEmbeddedIdentity(rawSecret) {
  if (typeof rawSecret !== 'string' || !rawSecret.trim()) return { email: null, sub: null };
  let candidate = rawSecret.trim();
  if (candidate.startsWith('go-keyring-base64:')) {
    const encoded = candidate.slice(18).trim();
    if (!encoded) return { email: null, sub: null };
    try { candidate = Buffer.from(encoded, 'base64').toString('utf8').trim(); } catch { return { email: null, sub: null }; }
  }
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object') {
      const directEmail = [
        parsed.email, parsed.id_token_email, parsed.idTokenEmail, parsed.userEmail,
        parsed.account, parsed.user?.email, parsed.userInfo?.email, parsed.token?.email
      ].map(normalizeEmail).find(Boolean) || null;
      const idClaims = decodeJwtPayload(parsed.id_token || parsed.idToken || parsed.token?.id_token || parsed.token?.idToken);
      const email = directEmail || normalizeEmail(idClaims?.email) || null;
      const sub = (typeof parsed.sub === 'string' && parsed.sub.trim()) || (typeof idClaims?.sub === 'string' && idClaims.sub.trim()) || null;
      return { email, sub };
    }
  } catch {}
  const jwtClaims = decodeJwtPayload(candidate);
  return jwtClaims
    ? { email: normalizeEmail(jwtClaims.email), sub: typeof jwtClaims.sub === 'string' ? jwtClaims.sub.trim() : null }
    : { email: null, sub: null };
}

function runSecurityInteractive(lines, options = {}) {
  const spawnFn = options.spawn || cp.spawn;
  const securityBin = options.securityBin || SECURITY_BIN;
  const script = `${lines.join('\n')}\n`;

  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const child = spawnFn(securityBin, ['-i'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: options.env || { PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin', HOME: process.env.HOME || '' }
    });
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      done(new Error('KEYCHAIN_TIMEOUT: /usr/bin/security -i timed out'));
    }, options.timeoutMs || 10000);

    child.stdout?.on('data', (c) => { stdout += String(c); });
    child.stderr?.on('data', (c) => { stderr += String(c); });
    child.on('error', (err) => done(err));
    child.on('close', (code) => done(null, { code: typeof code === 'number' ? code : 1, stdout, stderr }));
    try {
      child.stdin?.write(script, 'utf8');
      child.stdin?.end();
    } catch (err) {
      done(err);
    }
  });
}

function parseDumpKeychainSlots(stdout) {
  const services = new Set([OFFICIAL_SERVICE, VAULT_SERVICE, GUI_VAULT_SERVICE]);
  /** @type {Set<string>} */
  const slots = new Set();
  let svce = null;
  let acct = null;
  const flush = () => {
    if (svce && acct && services.has(svce)) slots.add(`${svce}\0${acct}`);
    svce = null;
    acct = null;
  };
  for (const line of String(stdout || '').split('\n')) {
    if (line.startsWith('keychain:')) { flush(); continue; }
    const m = line.match(/"(svce|acct)"<blob>="([^"]*)"/);
    if (m) { if (m[1] === 'svce') svce = m[2]; else acct = m[2]; }
  }
  flush();
  return slots;
}

function createMacosKeychainAdapter(options = {}) {
  const fsMod = options.fs || fs;
  const envObj = options.env || process.env;
  const spawnSyncFn = options.spawnSync || cp.spawnSync;
  const autoUnlock = options.autoUnlock !== false;
  const canUseFastMetaCache = !options.spawn && !options.securityBin;
  const runInteractive = (lines) => runSecurityInteractive(lines, options);

  /** Non-secret metadata cache only (never stores secrets/tokens). */
  let metaCache = { at: 0, slotSet: null, officialId: null, hasDefault: null };
  const invalidateMetaCache = () => { metaCache = { at: 0, slotSet: null, officialId: null, hasDefault: null }; };
  const isCacheFresh = () => canUseFastMetaCache && Date.now() - metaCache.at < META_CACHE_TTL_MS;

  /**
   * Single-process metadata scan (`security dump-keychain`, ~14ms, zero secrets read)
   * replaces N+2 serial `find-generic-password` probes in getState().
   */
  async function loadSlotsIndex() {
    if (!canUseFastMetaCache) return null;
    if (isCacheFresh() && metaCache.slotSet) return metaCache.slotSet;
    return new Promise((resolve) => {
      cp.execFile(SECURITY_BIN, ['dump-keychain'], { encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
        if (err) { resolve(null); return; }
        const slotSet = parseDumpKeychainSlots(stdout);
        metaCache.slotSet = slotSet;
        metaCache.at = Date.now();
        resolve(slotSet);
      });
    });
  }

  async function hasDefaultKeychain() {
    if (isCacheFresh() && typeof metaCache.hasDefault === 'boolean') return metaCache.hasDefault;
    try {
      const defRes = await runInteractive(['default-keychain']);
      const ok = !(defRes.code !== 0 && classifySecurityFailure(defRes) === 'KEYCHAIN_NO_DEFAULT');
      if (canUseFastMetaCache) { metaCache.hasDefault = ok; metaCache.at = Date.now(); }
      return ok;
    } catch {
      return true;
    }
  }

  async function probeUnlockCapabilities() {
    let defaultKeychainPath = null;
    try {
      const r = await runInteractive(['default-keychain']);
      if (r.code === 0 && r.stdout) defaultKeychainPath = (r.stdout.match(/"([^"]+)"/)?.[1]) || r.stdout.trim() || null;
    } catch {}
    let touchIdConfigured = false;
    try { touchIdConfigured = /Effective biometrics for unlock:\s*1/i.test(String(spawnSyncFn(options.bioutilBin || BIOUTIL_BIN, ['-r'], { encoding: 'utf8', timeout: 3000 })?.stdout || '')); } catch {}
    const interactiveAvailable = !Boolean(envObj.SSH_CONNECTION || envObj.SSH_TTY) && envObj.AGY_DADDY_TEST_MODE !== '1';
    return {
      platform: 'darwin', touchIdConfigured, interactiveAvailable, defaultKeychainPath, biometricDirectKeychainUnlock: false,
      touchIdPromptSupported: Boolean(interactiveAvailable && touchIdConfigured && fsMod.existsSync?.(options.swiftBin || SWIFT_BIN)),
      guiPasswordPromptSupported: Boolean(interactiveAvailable && fsMod.existsSync?.(options.osascriptBin || OSASCRIPT_BIN))
    };
  }

  async function unlockKeychain(opts = {}) {
    if (typeof options.unlockHandler === 'function') return options.unlockHandler(opts);
    const caps = await probeUnlockCapabilities();
    if (!caps.defaultKeychainPath && !(await hasDefaultKeychain())) return fail('KEYCHAIN_NO_DEFAULT', 'No default system keychain was found.', { method: 'none' });
    if (!caps.interactiveAvailable) return fail('KEYCHAIN_LOCKED', 'Keychain is locked and interactive unlock is unavailable in this environment.', { method: 'none' });

    let usedBiometrics = false;
    if (caps.touchIdPromptSupported && opts.useBiometrics !== false) {
      try {
        const bioRes = spawnSyncFn(options.swiftBin || SWIFT_BIN, ['-e', BIOMETRIC_AUTH_SWIFT_SCRIPT], { encoding: 'utf8', timeout: 60000 });
        if (bioRes?.status === 3 || String(bioRes?.stderr || '').includes('LA_CANCELLED')) return fail('KEYCHAIN_AUTH_CANCELLED', 'Biometric authentication cancelled by user.', { method: 'biometrics' });
        usedBiometrics = bioRes?.status === 0;
      } catch {}
    }
    try {
      if ((await runInteractive(['unlock-keychain'])).code === 0) return { ok: true, method: usedBiometrics ? 'biometrics+keychain' : 'keychain-unlocked' };
    } catch {}
    if (caps.guiPasswordPromptSupported) {
      let pw = null;
      try {
        const script = 'display dialog "请输入 macOS 登录钥匙串密码以解锁多账号管理：" with title "解锁系统钥匙串" default answer "" with hidden answer buttons {"取消", "解锁"} default button "解锁"';
        const promptRes = spawnSyncFn(options.osascriptBin || OSASCRIPT_BIN, ['-e', script], { encoding: 'utf8', timeout: 60000 });
        if (promptRes?.status !== 0) return fail('KEYCHAIN_AUTH_CANCELLED', 'Keychain unlock cancelled by user.', { method: 'gui-password' });
        pw = String(promptRes.stdout || '').trim().match(/text returned:(.*)$/)?.[1] || '';
        if (!pw) return fail('KEYCHAIN_AUTH_CANCELLED', 'Empty keychain password provided.', { method: 'gui-password' });
        const unlockRes = await runInteractive([`unlock-keychain -p ${formatInteractiveArg(pw)}`]);
        pw = null;
        if (unlockRes.code === 0) return { ok: true, method: usedBiometrics ? 'biometrics+gui-password' : 'gui-password' };
      } catch { pw = null; }
      return fail('KEYCHAIN_LOCKED', 'Failed to unlock system keychain.', { method: 'gui-password' });
    }
    return fail('KEYCHAIN_LOCKED', 'System keychain is locked and no unlock method succeeded.', { method: 'none' });
  }

  async function withAutoUnlockRetry(op) {
    const first = await op();
    if (!first.ok && first.code === 'KEYCHAIN_LOCKED' && autoUnlock) {
      const unlockRes = await unlockKeychain();
      if (unlockRes?.ok) return op();
      return fail(unlockRes?.code || 'KEYCHAIN_LOCKED', unlockRes?.error || first.error);
    }
    return first;
  }

  const isMacSlotErr = (c) => c === 'KEYCHAIN_LOCKED' || c === 'KEYCHAIN_NO_DEFAULT';

  async function probeSlot(service, account) {
    const s = validateKeychainToken(service, 'service');
    const a = validateKeychainToken(account, 'account');
    const slotSet = await loadSlotsIndex();
    if (slotSet) {
      if (slotSet.has(`${s}\0${a}`)) return { exists: true, service: s, account: a, label: null };
      if (s === OFFICIAL_SERVICE && !(await hasDefaultKeychain())) return { exists: false, service: s, account: a, code: 'KEYCHAIN_NO_DEFAULT' };
      return { exists: false, service: s, account: a };
    }
    const res = await runInteractive([`find-generic-password -s ${formatInteractiveArg(s)} -a ${formatInteractiveArg(a)}`]);
    if (res.code !== 0) {
      const c = classifySecurityFailure(res);
      if (isMacSlotErr(c)) return { exists: false, service: s, account: a, code: c };
      if (s === OFFICIAL_SERVICE && !(await hasDefaultKeychain())) return { exists: false, service: s, account: a, code: 'KEYCHAIN_NO_DEFAULT' };
      return { exists: false, service: s, account: a };
    }
    const m = res.stdout.match(/"labl"<blob>="([^"]*)"/);
    return { exists: true, service: s, account: a, label: m ? m[1] : null };
  }

  function mapSecurityError(action, s, a, res, fallbackCode) {
    const c = classifySecurityFailure(res);
    if (c === 'KEYCHAIN_LOCKED') return fail('KEYCHAIN_LOCKED', `Keychain is locked while ${action} ${s}/${a}`);
    if (c === 'KEYCHAIN_NO_DEFAULT') return fail('KEYCHAIN_NO_DEFAULT', 'No default system keychain was found');
    return fail(c || fallbackCode, `Failed while ${action} ${s}/${a} (exit ${res.code})`);
  }

  const readRawSingleItem = (service, account) => withAutoUnlockRetry(async () => {
    const s = validateKeychainToken(service, 'service');
    const a = validateKeychainToken(account, 'account');
    const res = await runInteractive([`find-generic-password -s ${formatInteractiveArg(s)} -a ${formatInteractiveArg(a)} -w`]);
    if (res.code !== 0) return mapSecurityError('reading', s, a, res, 'KEYCHAIN_ITEM_NOT_FOUND');
    const secret = decodeSecurityPasswordOutput(res.stdout.replace(/\r?\n$/, ''));
    return secret ? { ok: true, secret } : fail('KEYCHAIN_EMPTY_SECRET', `Keychain item is empty for ${s}/${a}`);
  });

  const writeRawSingleItem = (service, account, secret, label) => withAutoUnlockRetry(async () => {
    const s = validateKeychainToken(service, 'service');
    const a = validateKeychainToken(account, 'account');
    const parts = ['add-generic-password', '-U', '-s', formatInteractiveArg(s), '-a', formatInteractiveArg(a)];
    if (typeof label === 'string' && label.trim()) parts.push('-l', formatInteractiveArg(label.trim()));
    parts.push('-X', encodeHexSecret(secret));
    const res = await runInteractive([parts.join(' ')]);
    invalidateMetaCache();
    if (res.code !== 0) {
      return isMacSlotErr(classifySecurityFailure(res))
        ? mapSecurityError('writing', s, a, res, 'KEYCHAIN_WRITE_FAILED')
        : fail('KEYCHAIN_WRITE_FAILED', `Failed to write keychain item ${s}/${a} (exit ${res.code})`);
    }
    return { ok: true };
  });

  const deleteRawSingleItem = (service, account) => withAutoUnlockRetry(async () => {
    const s = validateKeychainToken(service, 'service');
    const a = validateKeychainToken(account, 'account');
    const res = await runInteractive([`delete-generic-password -s ${formatInteractiveArg(s)} -a ${formatInteractiveArg(a)}`]);
    invalidateMetaCache();
    if (res.code !== 0) {
      if (classifySecurityFailure(res) === 'KEYCHAIN_ITEM_NOT_FOUND') return { ok: true, existed: false, code: 'NOT_FOUND' };
      return { ...mapSecurityError('deleting', s, a, res, 'KEYCHAIN_DELETE_FAILED'), existed: true };
    }
    return { ok: true, existed: true };
  });

  async function readSecretInMemory(service, account) {
    const safeService = validateKeychainToken(service, 'service');
    const safeAccount = validateKeychainToken(account, 'account');
    const res = await readRawSingleItem(safeService, safeAccount);
    if (!res.ok) return res;
    const manifest = parseChunkManifest(res.secret);
    if (!manifest) return res;

    const parts = [];
    for (let i = 0; i < manifest.chunks; i += 1) {
      const chunkRes = await readRawSingleItem(safeService, getChunkAccountName(safeAccount, i));
      if (!chunkRes.ok) return fail('KEYCHAIN_CHUNK_READ_FAILED', `Failed to read keychain chunk ${i}/${manifest.chunks} for ${safeService}/${safeAccount}`);
      parts.push(chunkRes.secret);
    }
    try {
      const rawBuf = zlib.gunzipSync(Buffer.from(parts.join(''), 'base64'));
      if (crypto.createHash('sha256').update(rawBuf).digest('hex') !== manifest.sha256) {
        return fail('KEYCHAIN_CHUNK_CORRUPT', `Keychain chunk checksum mismatch for ${safeService}/${safeAccount}`);
      }
      return { ok: true, secret: rawBuf.toString('utf8') };
    } catch {
      return fail('KEYCHAIN_CHUNK_CORRUPT', `Failed to decode keychain chunks for ${safeService}/${safeAccount}`);
    }
  }

  let writeQueue = Promise.resolve();
  /** @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
  function withWriteLock(fn) {
    const run = writeQueue.then(fn, fn);
    writeQueue = run.then(() => {}, () => {});
    return run;
  }

  const deleteChunks = async (s, a, from, to) => {
    for (let i = from; i < to; i += 1) await deleteRawSingleItem(s, getChunkAccountName(a, i)).catch(() => {});
  };

  function writeSecretInMemory(service, account, secret, label) {
    return withWriteLock(async () => {
      if (!(await hasDefaultKeychain())) return fail('KEYCHAIN_NO_DEFAULT', 'No default system keychain was found');
      const s = validateKeychainToken(service, 'service');
      const a = validateKeychainToken(account, 'account');
      const hex = encodeHexSecret(secret);
      const allowChunking = s !== OFFICIAL_SERVICE;
      const prevRes = allowChunking ? await readRawSingleItem(s, a) : null;
      const prevManifest = prevRes?.ok ? parseChunkManifest(prevRes.secret) : null;
      const prevCount = prevManifest ? prevManifest.chunks : 0;

      if (!allowChunking || (hex.length <= MAX_INLINE_HEX_LEN && isPrintableAscii(secret))) {
        const writeRes = await writeRawSingleItem(s, a, secret, label);
        if (!writeRes.ok) return writeRes;
        await deleteChunks(s, a, 0, prevCount);
        return { ok: true };
      }

      const rawBuf = Buffer.from(secret, 'utf8');
      const sha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
      const b64 = zlib.gzipSync(rawBuf).toString('base64');
      const chunks = [];
      for (let off = 0; off < b64.length; off += CHUNK_B64_LEN) chunks.push(b64.slice(off, off + CHUNK_B64_LEN));
      if (chunks.length > MAX_CHUNKS) return fail('KEYCHAIN_WRITE_FAILED', `Keychain payload too large (${chunks.length} chunks > ${MAX_CHUNKS})`);

      if (prevManifest && prevManifest.sha256 === sha256 && prevManifest.chunks === chunks.length) {
        let allPresent = true;
        for (let i = 0; i < chunks.length; i += 1) {
          if (!(await probeSlot(s, getChunkAccountName(a, i))).exists) { allPresent = false; break; }
        }
        if (allPresent) return { ok: true, skipped: true };
      }

      const baseLabel = typeof label === 'string' && label.trim() ? label.trim() : a;
      for (let i = 0; i < chunks.length; i += 1) {
        const cr = await writeRawSingleItem(s, getChunkAccountName(a, i), chunks[i], `${baseLabel} (chunk ${i + 1}/${chunks.length})`);
        if (!cr.ok) return cr;
      }
      const manifestJson = JSON.stringify({ __agyVaultChunked: CHUNK_MANIFEST_VERSION, encoding: 'gzip+base64', chunks: chunks.length, sha256 });
      const mr = await writeRawSingleItem(s, a, manifestJson, label);
      if (!mr.ok) return mr;
      await deleteChunks(s, a, chunks.length, prevCount);
      return { ok: true };
    });
  }

  function deleteSlot(service, account) {
    return withWriteLock(async () => {
      const s = validateKeychainToken(service, 'service');
      const a = validateKeychainToken(account, 'account');
      const prevRes = s !== OFFICIAL_SERVICE ? await readRawSingleItem(s, a) : null;
      const chunkCount = prevRes?.ok ? (parseChunkManifest(prevRes.secret)?.chunks || 0) : 0;
      const delRes = await deleteRawSingleItem(s, a);
      await deleteChunks(s, a, 0, chunkCount);
      return delRes;
    });
  }

  async function readFirstOfficialSecret() {
    let lastRes = null;
    for (const account of OFFICIAL_ACCOUNTS) {
      const res = await readSecretInMemory(OFFICIAL_SERVICE, account);
      if (res.ok) return { ...res, account };
      if (res.code !== 'KEYCHAIN_ITEM_NOT_FOUND') return res;
      lastRes = res;
    }
    return lastRes || fail('KEYCHAIN_ITEM_NOT_FOUND', 'Official keychain item not found');
  }

  return {
    platform: 'darwin',
    supported: true,
    invalidateMetaCache,
    probeUnlockCapabilities,
    unlockKeychain,
    async probeOfficialSlot() {
      let lastRes = { exists: false };
      for (const account of OFFICIAL_ACCOUNTS) {
        const res = await probeSlot(OFFICIAL_SERVICE, account);
        if (res.exists) return { ...res, account };
        if (res.code === 'KEYCHAIN_NO_DEFAULT' || res.code === 'KEYCHAIN_LOCKED') return res;
        lastRes = res;
      }
      return lastRes;
    },
    probeVaultSlot: (slotId) => probeSlot(VAULT_SERVICE, slotId),
    probeGuiVaultSlot: (slotId) => probeSlot(GUI_VAULT_SERVICE, slotId),
    async probeOfficialIdentity() {
      if (isCacheFresh() && metaCache.officialId) return metaCache.officialId;
      const readRes = await readFirstOfficialSecret();
      if (!readRes.ok) return fail(readRes.code, readRes.error);
      const out = { ok: true, ...extractEmbeddedIdentity(readRes.secret), account: readRes.account };
      if (canUseFastMetaCache) { metaCache.officialId = out; metaCache.at = Date.now(); }
      return out;
    },
    /** @param {any} [opts] */
    async backupOfficialToVault({ slotId, expectedEmail = null, label = null } = {}) {
      const safeSlot = validateKeychainToken(slotId, 'slotId');
      const readRes = await readFirstOfficialSecret();
      if (!readRes.ok) return readRes;
      const identity = extractEmbeddedIdentity(readRes.secret);
      if (expectedEmail && identity.email && identity.email !== expectedEmail.trim().toLowerCase()) {
        return fail('IDENTITY_MISMATCH', `Active session (${expectedEmail}) does not match keychain identity (${identity.email})`, {
          sessionEmail: expectedEmail.trim().toLowerCase(),
          keychainEmail: identity.email
        });
      }
      const writeRes = await writeSecretInMemory(VAULT_SERVICE, safeSlot, readRes.secret, label || `Agy-Daddy Vault (${safeSlot})`);
      return writeRes.ok ? { ok: true, slotId: safeSlot, identity } : writeRes;
    },
    /** @param {any} [opts] */
    async writeVaultSlot({ slotId, secret, label = null } = {}) {
      const safeSlot = validateKeychainToken(slotId, 'slotId');
      const writeRes = await writeSecretInMemory(VAULT_SERVICE, safeSlot, secret, label || `Agy-Daddy Vault (${safeSlot})`);
      return writeRes.ok ? { ok: true, slotId: safeSlot, identity: extractEmbeddedIdentity(secret) } : writeRes;
    },
    /** @param {any} [opts] */
    async restoreVaultToOfficial({ slotId } = {}) {
      const safeSlot = validateKeychainToken(slotId, 'slotId');
      const readRes = await readSecretInMemory(VAULT_SERVICE, safeSlot);
      if (!readRes.ok) return readRes;
      for (const account of OFFICIAL_ACCOUNTS) {
        const r = await writeSecretInMemory(OFFICIAL_SERVICE, account, readRes.secret, account);
        if (!r.ok) return r;
      }
      return { ok: true, slotId: safeSlot, identity: extractEmbeddedIdentity(readRes.secret) };
    },
    async deleteOfficialSlot() {
      let deletedAny = false;
      let lastRes = { ok: true };
      for (const account of OFFICIAL_ACCOUNTS) {
        const res = await deleteSlot(OFFICIAL_SERVICE, account);
        if (res.ok) deletedAny = true;
        else if (res.code !== 'KEYCHAIN_ITEM_NOT_FOUND') return res;
        else lastRes = res;
      }
      return deletedAny ? { ok: true } : lastRes;
    },
    /** @param {any} [opts] */
    writeOfficialUnifiedSlot: ({ secret } = {}) => writeSecretInMemory(OFFICIAL_SERVICE, OFFICIAL_UNIFIED_ACCOUNT, secret, OFFICIAL_UNIFIED_ACCOUNT),
    /** @param {any} [opts] */
    deleteVaultSlot: ({ slotId } = {}) => deleteSlot(VAULT_SERVICE, validateKeychainToken(slotId, 'slotId')),
    /** @param {any} [opts] */
    async writeGuiVaultSlot({ slotId, secret, label = null } = {}) {
      const safeSlot = validateKeychainToken(slotId, 'slotId');
      const writeRes = await writeSecretInMemory(GUI_VAULT_SERVICE, safeSlot, secret, label || `Agy-Daddy GUI Vault (${safeSlot})`);
      return writeRes.ok ? { ok: true, slotId: safeSlot, ...(writeRes.skipped ? { skipped: true } : {}) } : writeRes;
    },
    /** @param {any} [opts] */
    readGuiVaultSlot: ({ slotId } = {}) => readSecretInMemory(GUI_VAULT_SERVICE, validateKeychainToken(slotId, 'slotId')),
    /** @param {any} [opts] */
    deleteGuiVaultSlot: ({ slotId } = {}) => deleteSlot(GUI_VAULT_SERVICE, validateKeychainToken(slotId, 'slotId'))
  };
}

module.exports = {
  createMacosKeychainAdapter,
  validateKeychainToken,
  formatInteractiveArg,
  encodeHexSecret,
  extractEmbeddedIdentity,
  runSecurityInteractive,
  parseChunkManifest,
  parseDumpKeychainSlots,
  isPrintableAscii,
  decodeSecurityPasswordOutput,
  classifySecurityFailure,
  MAX_INLINE_HEX_LEN,
  CHUNK_B64_LEN
};
