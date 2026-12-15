'use strict';

const cp = require('node:child_process');
const {
  OFFICIAL_SERVICE,
  OFFICIAL_ACCOUNT,
  VAULT_SERVICE,
  GUI_VAULT_SERVICE,
  SECURITY_BIN
} = require('./constants');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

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
        normalizeEmail(parsed.userEmail) ||
        normalizeEmail(parsed.account) ||
        normalizeEmail(parsed.user?.email) ||
        normalizeEmail(parsed.userInfo?.email);
      const idClaims = decodeJwtPayload(parsed.id_token || parsed.idToken);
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
      env: {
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
  const runInteractive = (lines) => runSecurityInteractive(lines, options);

  async function probeSlot(service, account) {
    const safeService = validateKeychainToken(service, 'service');
    const safeAccount = validateKeychainToken(account, 'account');
    // Metadata-only probe: never pass -w
    const cmd = `find-generic-password -s ${formatInteractiveArg(safeService)} -a ${formatInteractiveArg(safeAccount)}`;
    const res = await runInteractive([cmd]);
    if (res.code !== 0) {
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

  async function readSecretInMemory(service, account) {
    const safeService = validateKeychainToken(service, 'service');
    const safeAccount = validateKeychainToken(account, 'account');
    const cmd = `find-generic-password -s ${formatInteractiveArg(safeService)} -a ${formatInteractiveArg(safeAccount)} -w`;
    const res = await runInteractive([cmd]);
    if (res.code !== 0) {
      return {
        ok: false,
        code: 'KEYCHAIN_ITEM_NOT_FOUND',
        error: `Keychain item not found for ${safeService}/${safeAccount}`
      };
    }
    const secret = res.stdout.replace(/\r?\n$/, '');
    if (!secret) {
      return {
        ok: false,
        code: 'KEYCHAIN_EMPTY_SECRET',
        error: `Keychain item is empty for ${safeService}/${safeAccount}`
      };
    }
    return { ok: true, secret };
  }

  async function writeSecretInMemory(service, account, secret, label) {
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
      return {
        ok: false,
        code: 'KEYCHAIN_WRITE_FAILED',
        error: `Failed to write keychain item ${safeService}/${safeAccount} (exit ${res.code})`
      };
    }
    return { ok: true };
  }

  async function deleteSlot(service, account) {
    const safeService = validateKeychainToken(service, 'service');
    const safeAccount = validateKeychainToken(account, 'account');
    const cmd = `delete-generic-password -s ${formatInteractiveArg(safeService)} -a ${formatInteractiveArg(safeAccount)}`;
    const res = await runInteractive([cmd]);
    if (res.code !== 0) {
      const notFound = /could not be found|SecKeychainSearchCopyNext/i.test(res.stderr);
      return {
        ok: notFound,
        existed: !notFound,
        code: notFound ? 'NOT_FOUND' : 'KEYCHAIN_DELETE_FAILED',
        error: notFound ? undefined : `Failed to delete keychain item ${safeService}/${safeAccount}`
      };
    }
    return { ok: true, existed: true };
  }

  return {
    platform: 'darwin',
    supported: true,
    probeOfficialSlot() {
      return probeSlot(OFFICIAL_SERVICE, OFFICIAL_ACCOUNT);
    },
    probeVaultSlot(slotId) {
      return probeSlot(VAULT_SERVICE, slotId);
    },
    async probeOfficialIdentity() {
      const readRes = await readSecretInMemory(OFFICIAL_SERVICE, OFFICIAL_ACCOUNT);
      if (!readRes.ok) return { ok: false, code: readRes.code, error: readRes.error };
      const identity = extractEmbeddedIdentity(readRes.secret);
      return { ok: true, ...identity };
    },
    /**
     * @param {{ slotId?: string, expectedEmail?: string | null, label?: string | null }} [opts]
     */
    async backupOfficialToVault({ slotId, expectedEmail = null, label = null } = {}) {
      const safeSlot = validateKeychainToken(slotId, 'slotId');
      const readRes = await readSecretInMemory(OFFICIAL_SERVICE, OFFICIAL_ACCOUNT);
      if (!readRes.ok) return readRes;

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
     * the official ("gemini", "antigravity") slot.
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

      const writeRes = await writeSecretInMemory(
        OFFICIAL_SERVICE,
        OFFICIAL_ACCOUNT,
        readRes.secret,
        'antigravity'
      );
      if (!writeRes.ok) return writeRes;
      return {
        ok: true,
        slotId: safeSlot,
        identity: extractEmbeddedIdentity(readRes.secret)
      };
    },
    deleteOfficialSlot() {
      return deleteSlot(OFFICIAL_SERVICE, OFFICIAL_ACCOUNT);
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
        slotId: safeSlot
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
  runSecurityInteractive
};
