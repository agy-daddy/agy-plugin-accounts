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

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PRINTABLE_ASCII_RE = /^[ -~]+$/;
const MAX_INLINE_HEX_LEN = 2048;
const CHUNK_B64_LEN = 1000;
const CHUNK_MANIFEST_VERSION = 1;
const CHUNK_ACCOUNT_SUFFIX = '#chunk:';
const MAX_CHUNKS = 256;
const BIOUTIL_BIN = '/usr/bin/bioutil';
const SWIFT_BIN = '/usr/bin/swift';
const OSASCRIPT_BIN = '/usr/bin/osascript';

const BIOMETRIC_AUTH_SWIFT_SCRIPT = [
  'import Foundation',
  'import LocalAuthentication',
  'let context = LAContext()',
  'var authError: NSError?',
  'let reason = "解锁多账号管理以访问系统钥匙串"',
  'guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &authError) else {',
  '  fputs("LA_UNAVAILABLE\\n", stderr)',
  '  exit(2)',
  '}',
  'let sem = DispatchSemaphore(value: 0)',
  'var exitCode: Int32 = 1',
  'context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, error in',
  '  if success {',
  '    exitCode = 0',
  '  } else if let err = error as? LAError, err.code == .userCancel || err.code == .systemCancel || err.code == .appCancel {',
  '    fputs("LA_CANCELLED\\n", stderr)',
  '    exitCode = 3',
  '  } else {',
  '    fputs("LA_FAILED\\n", stderr)',
  '    exitCode = 4',
  '  }',
  '  sem.signal()',
  '}',
  'sem.wait()',
  'exit(exitCode)'
].join('\n');

function isPrintableAscii(str) {
  return typeof str === 'string' && PRINTABLE_ASCII_RE.test(str);
}

/**
 * macOS `/usr/bin/security find-generic-password -w` prints raw hex when a
 * stored value contains non-ASCII UTF-8 bytes or newlines. Decode it safely
 * back to UTF-8 only when it is unambiguously a hex-encoded payload.
 */
function decodeSecurityPasswordOutput(raw) {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (trimmed.length < 16 || trimmed.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(trimmed)) {
    return raw;
  }
  try {
    const buf = Buffer.from(trimmed, 'hex');
    const decoded = buf.toString('utf8');
    if (!Buffer.from(decoded, 'utf8').equals(buf)) {
      return raw;
    }
    if (!isPrintableAscii(decoded) || decoded.startsWith('{') || decoded.startsWith('go-keyring-base64:')) {
      return decoded;
    }
    return raw;
  } catch {
    return raw;
  }
}

function classifySecurityFailure(res) {
  const code = typeof res?.code === 'number' ? res.code : 1;
  const stderr = String(res?.stderr || '');
  if (
    code === 36 ||
    /user interaction is not allowed|-25308|errSecInteractionNotAllowed|errSecAuthFailed|-25293|keychain is locked/i.test(stderr)
  ) {
    return 'KEYCHAIN_LOCKED';
  }
  if (/default keychain could not be found|-25307/i.test(stderr)) {
    return 'KEYCHAIN_NO_DEFAULT';
  }
  if (code === 44 || /could not be found|SecKeychainSearchCopyNext|-25300/i.test(stderr)) {
    return 'KEYCHAIN_ITEM_NOT_FOUND';
  }
  return null;
}

function getChunkAccountName(account, index) {
  return `${account}${CHUNK_ACCOUNT_SUFFIX}${index}`;
}

function parseChunkManifest(rawSecret) {
  if (typeof rawSecret !== 'string' || !rawSecret.startsWith('{"__agyVaultChunked":')) {
    return null;
  }
  try {
    const parsed = JSON.parse(rawSecret);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.__agyVaultChunked !== CHUNK_MANIFEST_VERSION) return null;
    if (parsed.encoding !== 'gzip+base64') return null;
    if (!Number.isInteger(parsed.chunks) || parsed.chunks <= 0 || parsed.chunks > MAX_CHUNKS) {
      return null;
    }
    if (typeof parsed.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(parsed.sha256)) {
      return null;
    }
    return {
      __agyVaultChunked: CHUNK_MANIFEST_VERSION,
      encoding: 'gzip+base64',
      chunks: parsed.chunks,
      sha256: parsed.sha256.toLowerCase()
    };
  } catch {
    return null;
  }
}

/**
 * Validate a keychain attribute (service/account/label) so it cannot inject
 * interactive commands or break stdin line framing.
 */
function validateKeychainToken(value, fieldName) {
  if (typeof value !== 'string') {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${fieldName} must not be empty`);
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`${fieldName} contains disallowed control characters`);
  }
  return trimmed;
}

/**
 * Escape a string for `/usr/bin/security -i` interactive line input.
 */
function formatInteractiveArg(value) {
  const safe = validateKeychainToken(value, 'keychain argument');
  const escaped = safe.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

/**
 * Encode secret payload as hex for `add-generic-password -X <hex>` so
 * newlines, quotes, and UTF-8 bytes pass safely through stdin.
 */
function encodeHexSecret(secret) {
  if (typeof secret !== 'string' || !secret.length) {
    throw new Error('Keychain secret payload must be a non-empty string');
  }
  return Buffer.from(secret, 'utf8').toString('hex');
}

function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const json = Buffer.from(b64 + pad, 'base64').toString('utf8');
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Extract non-secret identity metadata (email, sub) from a credential payload
 * purely in memory. Never returns tokens or raw secrets.
 */
function extractEmbeddedIdentity(rawSecret) {
  if (typeof rawSecret !== 'string' || !rawSecret.trim()) {
    return { email: null, sub: null };
  }
  const trimmed = rawSecret.trim();
  const GO_KEYRING_B64_PREFIX = 'go-keyring-base64:';
  let candidate = trimmed;
  if (candidate.startsWith(GO_KEYRING_B64_PREFIX)) {
    const encoded = candidate.slice(GO_KEYRING_B64_PREFIX.length).trim();
    if (!encoded) return { email: null, sub: null };
    try {
      candidate = Buffer.from(encoded, 'base64').toString('utf8').trim();
    } catch {
      return { email: null, sub: null };
    }
  }
  const normalizeEmail = (v) => (typeof v === 'string' && v.includes('@') ? v.trim().toLowerCase() : null);

  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object') {
      const directEmail =
        normalizeEmail(parsed.email) ||
        normalizeEmail(parsed.id_token_email) ||
        normalizeEmail(parsed.idTokenEmail) ||
        normalizeEmail(parsed.userEmail) ||
        normalizeEmail(parsed.account) ||
        normalizeEmail(parsed.user?.email) ||
        normalizeEmail(parsed.userInfo?.email) ||
        normalizeEmail(parsed.token?.email);
      const idClaims = decodeJwtPayload(
        parsed.id_token ||
        parsed.idToken ||
        parsed.token?.id_token ||
        parsed.token?.idToken
      );
      const email = directEmail || normalizeEmail(idClaims?.email) || null;
      const sub =
        (typeof parsed.sub === 'string' && parsed.sub.trim()) ||
        (typeof idClaims?.sub === 'string' && idClaims.sub.trim()) ||
        null;
      return { email, sub };
    }
  } catch {
    // Not JSON; try JWT directly
  }

  const jwtClaims = decodeJwtPayload(candidate);
  if (jwtClaims) {
    return {
      email: normalizeEmail(jwtClaims.email),
      sub: typeof jwtClaims.sub === 'string' ? jwtClaims.sub.trim() : null
    };
  }

  return { email: null, sub: null };
}

function defaultSpawn(bin, args, opts) {
  return cp.spawn(bin, args, opts);
}

function runSecurityInteractive(lines, options = {}) {
  const spawnFn = options.spawn || defaultSpawn;
  const securityBin = options.securityBin || SECURITY_BIN;
  const script = `${lines.join('\n')}\n`;

  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const child = spawnFn(securityBin, ['-i'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: options.env || {
        PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: process.env.HOME || ''
      }
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('KEYCHAIN_TIMEOUT: /usr/bin/security -i timed out'));
    }, options.timeoutMs || 10000);

    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: typeof code === 'number' ? code : 1,
        stdout,
        stderr
      });
    });

    try {
      child.stdin?.write(script, 'utf8');
      child.stdin?.end();
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    }
  });
}

function createMacosKeychainAdapter(options = {}) {
  const fsMod = options.fs || fs;
  const envObj = options.env || process.env;
  const spawnSyncFn = options.spawnSync || cp.spawnSync;
  const autoUnlock = options.autoUnlock !== false;
  const runInteractive = (lines) => runSecurityInteractive(lines, options);

  async function probeUnlockCapabilities() {
    let defaultKeychainPath = null;
    try {
      const defRes = await runInteractive(['default-keychain']);
      if (defRes.code === 0 && defRes.stdout) {
        const match = defRes.stdout.match(/"([^"]+)"/);
        defaultKeychainPath = match ? match[1] : defRes.stdout.trim() || null;
      }
    } catch {
      defaultKeychainPath = null;
    }

    let touchIdConfigured = false;
    try {
      const bioRes = spawnSyncFn(options.bioutilBin || BIOUTIL_BIN, ['-r'], {
        encoding: 'utf8',
        timeout: 3000
      });
      const bioOut = String(bioRes?.stdout || '');
      touchIdConfigured = /Effective biometrics for unlock:\s*1/i.test(bioOut);
    } catch {
      touchIdConfigured = false;
    }

    const isSsh = Boolean(envObj.SSH_CONNECTION || envObj.SSH_TTY);
    const isTestMode = envObj.AGY_DADDY_TEST_MODE === '1';
    const interactiveAvailable = !isSsh && !isTestMode;
    const swiftExists = Boolean(fsMod.existsSync?.(options.swiftBin || SWIFT_BIN));
    const osascriptExists = Boolean(fsMod.existsSync?.(options.osascriptBin || OSASCRIPT_BIN));

    return {
      platform: 'darwin',
      touchIdConfigured,
      touchIdPromptSupported: Boolean(interactiveAvailable && touchIdConfigured && swiftExists),
      guiPasswordPromptSupported: Boolean(interactiveAvailable && osascriptExists),
      defaultKeychainPath,
      interactiveAvailable,
      biometricDirectKeychainUnlock: false
    };
  }

  async function unlockKeychain(opts = {}) {
    if (typeof options.unlockHandler === 'function') {
      return options.unlockHandler(opts);
    }

    const caps = await probeUnlockCapabilities();
    if (!caps.defaultKeychainPath && !(await hasDefaultKeychain())) {
      return {
        ok: false,
        code: 'KEYCHAIN_NO_DEFAULT',
        method: 'none',
        error: 'No default system keychain was found.'
      };
    }
    if (!caps.interactiveAvailable) {
      return {
        ok: false,
        code: 'KEYCHAIN_LOCKED',
        method: 'none',
        error: 'Keychain is locked and interactive unlock is unavailable in this environment.'
      };
    }

    let usedBiometrics = false;
    if (caps.touchIdPromptSupported && opts.useBiometrics !== false) {
      try {
        const bioRes = spawnSyncFn(options.swiftBin || SWIFT_BIN, ['-e', BIOMETRIC_AUTH_SWIFT_SCRIPT], {
          encoding: 'utf8',
          timeout: 60000
        });
        const stderr = String(bioRes?.stderr || '');
        if (bioRes?.status === 3 || stderr.includes('LA_CANCELLED')) {
          return {
            ok: false,
            code: 'KEYCHAIN_AUTH_CANCELLED',
            method: 'biometrics',
            error: 'Biometric authentication cancelled by user.'
          };
        }
        if (bioRes?.status === 0) {
          usedBiometrics = true;
        }
      } catch {
        // Silently degrade to standard keychain unlock below
      }
    }

    try {
      const unlockNoPw = await runInteractive(['unlock-keychain']);
      if (unlockNoPw.code === 0) {
        return {
          ok: true,
          method: usedBiometrics ? 'biometrics+keychain' : 'keychain-unlocked'
        };
      }
    } catch {
      // Fall through to GUI password prompt
    }

    if (caps.guiPasswordPromptSupported) {
      let pw = null;
      try {
        const script = 'display dialog "请输入 macOS 登录钥匙串密码以解锁多账号管理：" with title "解锁系统钥匙串" default answer "" with hidden answer buttons {"取消", "解锁"} default button "解锁"';
        const promptRes = spawnSyncFn(options.osascriptBin || OSASCRIPT_BIN, ['-e', script], {
          encoding: 'utf8',
          timeout: 60000
        });
        if (promptRes?.status !== 0) {
          return {
            ok: false,
            code: 'KEYCHAIN_AUTH_CANCELLED',
            method: 'gui-password',
            error: 'Keychain unlock cancelled by user.'
          };
        }
        const rawOut = String(promptRes.stdout || '').trim();
        const match = rawOut.match(/text returned:(.*)$/);
        pw = match ? match[1] : '';
        if (!pw) {
          return {
            ok: false,
            code: 'KEYCHAIN_AUTH_CANCELLED',
            method: 'gui-password',
            error: 'Empty keychain password provided.'
          };
        }
        const unlockRes = await runInteractive([`unlock-keychain -p ${formatInteractiveArg(pw)}`]);
        pw = null;
        if (unlockRes.code === 0) {
          return {
            ok: true,
            method: usedBiometrics ? 'biometrics+gui-password' : 'gui-password'
          };
        }
        return {
          ok: false,
          code: 'KEYCHAIN_LOCKED',
          method: 'gui-password',
          error: 'Failed to unlock system keychain.'
        };
      } catch {
        pw = null;
        return {
          ok: false,
          code: 'KEYCHAIN_LOCKED',
          method: 'gui-password',
          error: 'Failed to unlock system keychain.'
        };
      }
    }

    return {
      ok: false,
      code: 'KEYCHAIN_LOCKED',
      method: 'none',
      error: 'System keychain is locked and no unlock method succeeded.'
    };
  }

  async function withAutoUnlockRetry(op) {
    const first = await op();
    if (!first.ok && first.code === 'KEYCHAIN_LOCKED' && autoUnlock) {
      const unlockRes = await unlockKeychain();
      if (unlockRes?.ok) {
        return op();
      }
      return {
        ok: false,
        code: unlockRes?.code || 'KEYCHAIN_LOCKED',
        error: unlockRes?.error || first.error
      };
    }
    return first;
  }

  async function hasDefaultKeychain() {
    try {
      const defRes = await runInteractive(['default-keychain']);
      if (defRes.code !== 0 && classifySecurityFailure(defRes) === 'KEYCHAIN_NO_DEFAULT') {
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  async function probeSlot(service, account) {
    const safeService = validateKeychainToken(service, 'service');
    const safeAccount = validateKeychainToken(account, 'account');
    // Metadata-only probe: never pass -w
    const cmd = `find-generic-password -s ${formatInteractiveArg(safeService)} -a ${formatInteractiveArg(safeAccount)}`;
    const res = await runInteractive([cmd]);
    if (res.code !== 0) {
      const classified = classifySecurityFailure(res);
      if (classified === 'KEYCHAIN_LOCKED' || classified === 'KEYCHAIN_NO_DEFAULT') {
        return { exists: false, service: safeService, account: safeAccount, code: classified };
      }
      if (safeService === OFFICIAL_SERVICE && !(await hasDefaultKeychain())) {
        return { exists: false, service: safeService, account: safeAccount, code: 'KEYCHAIN_NO_DEFAULT' };
      }
      return { exists: false, service: safeService, account: safeAccount };
    }
    const labelMatch = res.stdout.match(/"labl"<blob>="([^"]*)"/);
    return {
      exists: true,
      service: safeService,
      account: safeAccount,
      label: labelMatch ? labelMatch[1] : null
    };
  }

  async function readRawSingleItemOnce(service, account) {
    const safeService = validateKeychainToken(service, 'service');
    const safeAccount = validateKeychainToken(account, 'account');
    const cmd = `find-generic-password -s ${formatInteractiveArg(safeService)} -a ${formatInteractiveArg(safeAccount)} -w`;
    const res = await runInteractive([cmd]);
    if (res.code !== 0) {
      const classified = classifySecurityFailure(res) || 'KEYCHAIN_ITEM_NOT_FOUND';
      return {
        ok: false,
        code: classified,
        error:
          classified === 'KEYCHAIN_LOCKED'
            ? `Keychain is locked while reading ${safeService}/${safeAccount}`
            : classified === 'KEYCHAIN_NO_DEFAULT'
              ? 'No default system keychain was found'
              : `Keychain item not found for ${safeService}/${safeAccount}`
      };
    }
    const rawSecret = res.stdout.replace(/\r?\n$/, '');
    const secret = decodeSecurityPasswordOutput(rawSecret);
    if (!secret) {
      return {
        ok: false,
        code: 'KEYCHAIN_EMPTY_SECRET',
        error: `Keychain item is empty for ${safeService}/${safeAccount}`
      };
    }
    return { ok: true, secret };
  }

  function readRawSingleItem(service, account) {
    return withAutoUnlockRetry(() => readRawSingleItemOnce(service, account));
  }

  async function writeRawSingleItemOnce(service, account, secret, label) {
    const safeService = validateKeychainToken(service, 'service');
    const safeAccount = validateKeychainToken(account, 'account');
    const hex = encodeHexSecret(secret);
    const parts = [
      'add-generic-password',
      '-U',
      '-s',
      formatInteractiveArg(safeService),
      '-a',
      formatInteractiveArg(safeAccount)
    ];
    if (typeof label === 'string' && label.trim()) {
      parts.push('-l', formatInteractiveArg(label.trim()));
    }
    parts.push('-X', hex);
    const res = await runInteractive([parts.join(' ')]);
    if (res.code !== 0) {
      const classified = classifySecurityFailure(res);
      return {
        ok: false,
        code: classified === 'KEYCHAIN_LOCKED' || classified === 'KEYCHAIN_NO_DEFAULT' ? classified : 'KEYCHAIN_WRITE_FAILED',
        error:
          classified === 'KEYCHAIN_LOCKED'
            ? `Keychain is locked while writing ${safeService}/${safeAccount}`
            : classified === 'KEYCHAIN_NO_DEFAULT'
              ? 'No default system keychain was found'
              : `Failed to write keychain item ${safeService}/${safeAccount} (exit ${res.code})`
      };
    }
    return { ok: true };
  }

  function writeRawSingleItem(service, account, secret, label) {
    return withAutoUnlockRetry(() => writeRawSingleItemOnce(service, account, secret, label));
  }

  async function deleteRawSingleItemOnce(service, account) {
    const safeService = validateKeychainToken(service, 'service');
    const safeAccount = validateKeychainToken(account, 'account');
    const cmd = `delete-generic-password -s ${formatInteractiveArg(safeService)} -a ${formatInteractiveArg(safeAccount)}`;
    const res = await runInteractive([cmd]);
    if (res.code !== 0) {
      const classified = classifySecurityFailure(res);
      if (classified === 'KEYCHAIN_ITEM_NOT_FOUND') {
        return { ok: true, existed: false, code: 'NOT_FOUND' };
      }
      if (classified === 'KEYCHAIN_LOCKED' || classified === 'KEYCHAIN_NO_DEFAULT') {
        return {
          ok: false,
          existed: true,
          code: classified,
          error:
            classified === 'KEYCHAIN_LOCKED'
              ? `Keychain is locked while deleting ${safeService}/${safeAccount}`
              : 'No default system keychain was found'
        };
      }
      return {
        ok: false,
        existed: true,
        code: 'KEYCHAIN_DELETE_FAILED',
        error: `Failed to delete keychain item ${safeService}/${safeAccount}`
      };
    }
    return { ok: true, existed: true };
  }

  function deleteRawSingleItem(service, account) {
    return withAutoUnlockRetry(() => deleteRawSingleItemOnce(service, account));
  }

  async function readSecretInMemory(service, account) {
    const safeService = validateKeychainToken(service, 'service');
    const safeAccount = validateKeychainToken(account, 'account');
    const res = await readRawSingleItem(safeService, safeAccount);
    if (!res.ok) return res;

    const manifest = parseChunkManifest(res.secret);
    if (!manifest) {
      return res;
    }

    const parts = [];
    for (let i = 0; i < manifest.chunks; i += 1) {
      const chunkAccount = getChunkAccountName(safeAccount, i);
      const chunkRes = await readRawSingleItem(safeService, chunkAccount);
      if (!chunkRes.ok) {
        return {
          ok: false,
          code: 'KEYCHAIN_CHUNK_READ_FAILED',
          error: `Failed to read keychain chunk ${i}/${manifest.chunks} for ${safeService}/${safeAccount}`
        };
      }
      parts.push(chunkRes.secret);
    }

    try {
      const compressed = Buffer.from(parts.join(''), 'base64');
      const rawBuf = zlib.gunzipSync(compressed);
      const digest = crypto.createHash('sha256').update(rawBuf).digest('hex');
      if (digest !== manifest.sha256) {
        return {
          ok: false,
          code: 'KEYCHAIN_CHUNK_CORRUPT',
          error: `Keychain chunk checksum mismatch for ${safeService}/${safeAccount}`
        };
      }
      return { ok: true, secret: rawBuf.toString('utf8') };
    } catch {
      return {
        ok: false,
        code: 'KEYCHAIN_CHUNK_CORRUPT',
        error: `Failed to decode keychain chunks for ${safeService}/${safeAccount}`
      };
    }
  }

  let writeQueue = Promise.resolve();
  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function withWriteLock(fn) {
    const run = writeQueue.then(fn, fn);
    writeQueue = run.then(() => {}, () => {});
    return run;
  }

  function writeSecretInMemory(service, account, secret, label) {
    return withWriteLock(async () => {
      if (!(await hasDefaultKeychain())) {
        return {
          ok: false,
          code: 'KEYCHAIN_NO_DEFAULT',
          error: 'No default system keychain was found'
        };
      }

      const safeService = validateKeychainToken(service, 'service');
      const safeAccount = validateKeychainToken(account, 'account');
      const hex = encodeHexSecret(secret);
      const allowChunking = safeService !== OFFICIAL_SERVICE;

      let prevChunkCount = 0;
      let prevManifest = null;
      if (allowChunking) {
        const prevRes = await readRawSingleItem(safeService, safeAccount);
        if (prevRes.ok) {
          prevManifest = parseChunkManifest(prevRes.secret);
          if (prevManifest) prevChunkCount = prevManifest.chunks;
        }
      }

      if ((hex.length <= MAX_INLINE_HEX_LEN && (!allowChunking || isPrintableAscii(secret))) || !allowChunking) {
        const writeRes = await writeRawSingleItem(safeService, safeAccount, secret, label);
        if (!writeRes.ok) return writeRes;
        for (let i = 0; i < prevChunkCount; i += 1) {
          await deleteRawSingleItem(safeService, getChunkAccountName(safeAccount, i)).catch(() => {});
        }
        return { ok: true };
      }

      const rawBuf = Buffer.from(secret, 'utf8');
      const sha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
      const b64 = zlib.gzipSync(rawBuf).toString('base64');
      const chunks = [];
      for (let offset = 0; offset < b64.length; offset += CHUNK_B64_LEN) {
        chunks.push(b64.slice(offset, offset + CHUNK_B64_LEN));
      }
      if (chunks.length > MAX_CHUNKS) {
        return {
          ok: false,
          code: 'KEYCHAIN_WRITE_FAILED',
          error: `Keychain payload too large (${chunks.length} chunks > ${MAX_CHUNKS})`
        };
      }

      if (prevManifest && prevManifest.sha256 === sha256 && prevManifest.chunks === chunks.length) {
        let allPresent = true;
        for (let i = 0; i < chunks.length; i += 1) {
          const probe = await probeSlot(safeService, getChunkAccountName(safeAccount, i));
          if (!probe.exists) {
            allPresent = false;
            break;
          }
        }
        if (allPresent) {
          return { ok: true, skipped: true };
        }
      }

      const baseLabel = typeof label === 'string' && label.trim() ? label.trim() : safeAccount;
      for (let i = 0; i < chunks.length; i += 1) {
        const chunkRes = await writeRawSingleItem(
          safeService,
          getChunkAccountName(safeAccount, i),
          chunks[i],
          `${baseLabel} (chunk ${i + 1}/${chunks.length})`
        );
        if (!chunkRes.ok) {
          return chunkRes;
        }
      }

      const manifestJson = JSON.stringify({
        __agyVaultChunked: CHUNK_MANIFEST_VERSION,
        encoding: 'gzip+base64',
        chunks: chunks.length,
        sha256
      });
      const manifestRes = await writeRawSingleItem(safeService, safeAccount, manifestJson, label);
      if (!manifestRes.ok) {
        return manifestRes;
      }

      for (let i = chunks.length; i < prevChunkCount; i += 1) {
        await deleteRawSingleItem(safeService, getChunkAccountName(safeAccount, i)).catch(() => {});
      }
      return { ok: true };
    });
  }

  function deleteSlot(service, account) {
    return withWriteLock(async () => {
      const safeService = validateKeychainToken(service, 'service');
      const safeAccount = validateKeychainToken(account, 'account');
      let chunkCount = 0;
      if (safeService !== OFFICIAL_SERVICE) {
        const prevRes = await readRawSingleItem(safeService, safeAccount);
        if (prevRes.ok) {
          const prevManifest = parseChunkManifest(prevRes.secret);
          if (prevManifest) chunkCount = prevManifest.chunks;
        }
      }
      const delRes = await deleteRawSingleItem(safeService, safeAccount);
      for (let i = 0; i < chunkCount; i += 1) {
        await deleteRawSingleItem(safeService, getChunkAccountName(safeAccount, i)).catch(() => {});
      }
      return delRes;
    });
  }

  return {
    platform: 'darwin',
    supported: true,
    probeUnlockCapabilities,
    unlockKeychain,
    async probeOfficialSlot() {
      let lastRes = { exists: false };
      for (const account of OFFICIAL_ACCOUNTS) {
        const res = await probeSlot(OFFICIAL_SERVICE, account);
        if (res.exists) return { ...res, account };
        if (res.code === 'KEYCHAIN_NO_DEFAULT' || res.code === 'KEYCHAIN_LOCKED') {
          return res;
        }
        lastRes = res;
      }
      return lastRes;
    },
    probeVaultSlot(slotId) {
      return probeSlot(VAULT_SERVICE, slotId);
    },
    async probeOfficialIdentity() {
      let lastErr = null;
      for (const account of OFFICIAL_ACCOUNTS) {
        const readRes = await readSecretInMemory(OFFICIAL_SERVICE, account);
        if (readRes.ok) {
          const identity = extractEmbeddedIdentity(readRes.secret);
          return { ok: true, ...identity, account };
        }
        if (readRes.code !== 'KEYCHAIN_ITEM_NOT_FOUND') {
          return { ok: false, code: readRes.code, error: readRes.error };
        }
        lastErr = readRes;
      }
      return {
        ok: false,
        code: lastErr?.code || 'KEYCHAIN_ITEM_NOT_FOUND',
        error: lastErr?.error || 'Official keychain item not found'
      };
    },
    /**
     * @param {{ slotId?: string, expectedEmail?: string | null, label?: string | null }} [opts]
     */
    async backupOfficialToVault({ slotId, expectedEmail = null, label = null } = {}) {
      const safeSlot = validateKeychainToken(slotId, 'slotId');
      let readRes = null;
      for (const account of OFFICIAL_ACCOUNTS) {
        const attempt = await readSecretInMemory(OFFICIAL_SERVICE, account);
        if (attempt.ok) {
          readRes = attempt;
          break;
        }
        if (attempt.code !== 'KEYCHAIN_ITEM_NOT_FOUND') {
          return attempt;
        }
        readRes = attempt;
      }
      if (!readRes || !readRes.ok) return readRes || { ok: false, code: 'KEYCHAIN_ITEM_NOT_FOUND' };

      const identity = extractEmbeddedIdentity(readRes.secret);
      if (expectedEmail && identity.email && identity.email !== expectedEmail.trim().toLowerCase()) {
        return {
          ok: false,
          code: 'IDENTITY_MISMATCH',
          error: `Active session (${expectedEmail}) does not match keychain identity (${identity.email})`,
          sessionEmail: expectedEmail.trim().toLowerCase(),
          keychainEmail: identity.email
        };
      }

      const writeRes = await writeSecretInMemory(
        VAULT_SERVICE,
        safeSlot,
        readRes.secret,
        label || `Agy-Daddy Vault (${safeSlot})`
      );
      if (!writeRes.ok) return writeRes;
      return {
        ok: true,
        slotId: safeSlot,
        identity
      };
    },
    /**
     * Write a credential payload directly to a plugin Vault slot without touching
     * the official ("gemini", "antigravity" / "antigravity-unified") slot.
     * @param {{ slotId?: string, secret?: string, label?: string | null }} [opts]
     */
    async writeVaultSlot({ slotId, secret, label = null } = {}) {
      const safeSlot = validateKeychainToken(slotId, 'slotId');
      const writeRes = await writeSecretInMemory(
        VAULT_SERVICE,
        safeSlot,
        secret,
        label || `Agy-Daddy Vault (${safeSlot})`
      );
      if (!writeRes.ok) return writeRes;
      return {
        ok: true,
        slotId: safeSlot,
        identity: extractEmbeddedIdentity(secret)
      };
    },
    /**
     * @param {{ slotId?: string }} [opts]
     */
    async restoreVaultToOfficial({ slotId } = {}) {
      const safeSlot = validateKeychainToken(slotId, 'slotId');
      const readRes = await readSecretInMemory(VAULT_SERVICE, safeSlot);
      if (!readRes.ok) return readRes;

      const unifiedRes = await writeSecretInMemory(
        OFFICIAL_SERVICE,
        OFFICIAL_UNIFIED_ACCOUNT,
        readRes.secret,
        OFFICIAL_UNIFIED_ACCOUNT
      );
      if (!unifiedRes.ok) return unifiedRes;

      const legacyRes = await writeSecretInMemory(
        OFFICIAL_SERVICE,
        OFFICIAL_ACCOUNT,
        readRes.secret,
        OFFICIAL_ACCOUNT
      );
      if (!legacyRes.ok) return legacyRes;

      return {
        ok: true,
        slotId: safeSlot,
        identity: extractEmbeddedIdentity(readRes.secret)
      };
    },
    deleteOfficialSlot() {
      let deletedAny = false;
      let lastRes = { ok: true };
      return (async () => {
        for (const account of OFFICIAL_ACCOUNTS) {
          const res = await deleteSlot(OFFICIAL_SERVICE, account);
          if (res.ok) {
            deletedAny = true;
          } else if (res.code !== 'KEYCHAIN_ITEM_NOT_FOUND') {
            return res;
          } else {
            lastRes = res;
          }
        }
        return deletedAny ? { ok: true } : lastRes;
      })();
    },
    /**
     * Write a unified credential payload to the official ("gemini", "antigravity-unified") slot.
     * @param {{ secret?: string }} [opts]
     */
    async writeOfficialUnifiedSlot({ secret } = {}) {
      return writeSecretInMemory(
        OFFICIAL_SERVICE,
        OFFICIAL_UNIFIED_ACCOUNT,
        secret,
        OFFICIAL_UNIFIED_ACCOUNT
      );
    },
    /**
     * @param {{ slotId?: string }} [opts]
     */
    deleteVaultSlot({ slotId } = {}) {
      const safeSlot = validateKeychainToken(slotId, 'slotId');
      return deleteSlot(VAULT_SERVICE, safeSlot);
    },
    probeGuiVaultSlot(slotId) {
      return probeSlot(GUI_VAULT_SERVICE, slotId);
    },
    /**
     * Write a GUI credential snapshot directly to the GUI Vault Keychain namespace.
     * @param {{ slotId?: string, secret?: string, label?: string | null }} [opts]
     */
    async writeGuiVaultSlot({ slotId, secret, label = null } = {}) {
      const safeSlot = validateKeychainToken(slotId, 'slotId');
      const writeRes = await writeSecretInMemory(
        GUI_VAULT_SERVICE,
        safeSlot,
        secret,
        label || `Agy-Daddy GUI Vault (${safeSlot})`
      );
      if (!writeRes.ok) return writeRes;
      return {
        ok: true,
        slotId: safeSlot,
        ...(writeRes.skipped ? { skipped: true } : {})
      };
    },
    /**
     * Read a GUI credential snapshot from the GUI Vault Keychain namespace into memory.
     * @param {{ slotId?: string }} [opts]
     */
    async readGuiVaultSlot({ slotId } = {}) {
      const safeSlot = validateKeychainToken(slotId, 'slotId');
      return readSecretInMemory(GUI_VAULT_SERVICE, safeSlot);
    },
    /**
     * @param {{ slotId?: string }} [opts]
     */
    deleteGuiVaultSlot({ slotId } = {}) {
      const safeSlot = validateKeychainToken(slotId, 'slotId');
      return deleteSlot(GUI_VAULT_SERVICE, safeSlot);
    }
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
  isPrintableAscii,
  decodeSecurityPasswordOutput,
  classifySecurityFailure,
  MAX_INLINE_HEX_LEN,
  CHUNK_B64_LEN
};
