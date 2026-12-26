'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { normalizeDisplayTier } = require('./i18n');

const SQLITE3_BIN = '/usr/bin/sqlite3';

const GUI_AUTH_KEYS = Object.freeze([
  'antigravityUnifiedStateSync.oauthToken',
  'antigravityAuthStatus',
  'antigravityUnifiedStateSync.userStatus',
  'agy.onboarding.lastLoginUsername',
  'jetski.onboarding.lastLoginUsername',
  'google.antigravity'
]);

const GUI_ONBOARDING_KEY = 'antigravityUnifiedStateSync.onboarding';

const GUI_ALL_MANAGED_KEYS = Object.freeze([
  ...GUI_AUTH_KEYS,
  GUI_ONBOARDING_KEY
]);

const ALLOWED_MANAGED_KEY_SET = new Set(GUI_ALL_MANAGED_KEYS);

const JETSKI_SNAPSHOT_VERSION = 2;
const JETSKI_SNAPSHOT_KIND = 'antigravity-gui-snapshot-v2';

function getDefaultStateDbPath(homeDir = os.homedir()) {
  return path.join(homeDir, 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'state.vscdb');
}

function getJetskiGuiAuthPaths(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const geminiDir = options.geminiDir || path.join(homeDir, '.gemini');
  const appSupportDir = options.appSupportDir || path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
  return {
    jetskiUnified: path.join(geminiDir, 'jetski-standalone-oauth-token-unified'),
    antigravityOauth: path.join(geminiDir, 'antigravity', 'antigravity-oauth-token'),
    googleAccounts: path.join(geminiDir, 'google_accounts.json'),
    credentialUserScope: path.join(appSupportDir, 'credential-user-scope')
  };
}

function decodeJwtClaims(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const parsed = JSON.parse(Buffer.from(b64 + pad, 'base64').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      email: normalizeEmail(parsed.email),
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : null
    };
  } catch {
    return null;
  }
}

function hasJetskiGuiAuth(options = {}) {
  const fsMod = options.fs || fs;
  const paths = getJetskiGuiAuthPaths(options);
  return Boolean(fsMod.existsSync(paths.jetskiUnified) || fsMod.existsSync(paths.antigravityOauth));
}

function hasGuiStorage(options = {}) {
  const fsMod = options.fs || fs;
  const dbPath = options.dbPath;
  return hasJetskiGuiAuth(options) || Boolean(dbPath && fsMod.existsSync(dbPath));
}

function readJsonFileSafe(fsMod, filePath) {
  try {
    if (!fsMod.existsSync(filePath)) return null;
    const raw = fsMod.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readJetskiGuiIdentity(options = {}) {
  const fsMod = options.fs || fs;
  const paths = getJetskiGuiAuthPaths(options);
  const unified = readJsonFileSafe(fsMod, paths.jetskiUnified);
  const oauth = readJsonFileSafe(fsMod, paths.antigravityOauth);
  const accounts = readJsonFileSafe(fsMod, paths.googleAccounts);
  const jwtClaims = decodeJwtClaims(oauth?.id_token);

  const email =
    normalizeEmail(unified?.id_token_email) ||
    normalizeEmail(oauth?.id_token_email) ||
    normalizeEmail(jwtClaims?.email) ||
    normalizeEmail(accounts?.active) ||
    null;

  const name =
    (typeof jwtClaims?.name === 'string' && jwtClaims.name.trim()) ||
    null;

  const hasAuthToken = Boolean(
    (unified && unified.token) ||
    (oauth && oauth.token)
  );

  return {
    ok: true,
    dbExists: true,
    storageMode: 'jetski-v2',
    authenticated: Boolean(email && hasAuthToken),
    email,
    name,
    tier: null,
    hasAuthToken
  };
}

function readGuiIdentity(options = {}) {
  if (hasJetskiGuiAuth(options)) {
    return readJetskiGuiIdentity(options);
  }
  const res = readGuiIdentityFromDb(options.dbPath, options);
  return { ...res, storageMode: 'legacy-vscdb' };
}

function readGuiSnapshot(options = {}) {
  const fsMod = options.fs || fs;
  if (hasJetskiGuiAuth(options)) {
    const paths = getJetskiGuiAuthPaths(options);
    /** @type {Record<string, string | null>} */
    const files = {};
    for (const [key, filePath] of Object.entries(paths)) {
      if (fsMod.existsSync(filePath)) {
        files[key] = fsMod.readFileSync(filePath, 'utf8');
      } else {
        files[key] = null;
      }
    }
    const identity = readJetskiGuiIdentity(options);
    return {
      ok: true,
      identity,
      snapshot: {
        version: JETSKI_SNAPSHOT_VERSION,
        kind: JETSKI_SNAPSHOT_KIND,
        files
      }
    };
  }
  return readGuiSnapshotFromDb(options.dbPath, options);
}

function writeFileAtomic(fsMod, targetPath, content) {
  fsMod.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  fsMod.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  fsMod.renameSync(tmpPath, targetPath);
}

function writeGuiSnapshot(snapshot, options = {}) {
  const fsMod = options.fs || fs;
  if (
    snapshot &&
    typeof snapshot === 'object' &&
    (snapshot.version === JETSKI_SNAPSHOT_VERSION || snapshot.kind === JETSKI_SNAPSHOT_KIND) &&
    snapshot.files &&
    typeof snapshot.files === 'object'
  ) {
    const paths = getJetskiGuiAuthPaths(options);
    /** @type {Record<string, string | null>} */
    const backups = {};
    for (const [key, filePath] of Object.entries(paths)) {
      if (fsMod.existsSync(filePath)) {
        try {
          backups[key] = fsMod.readFileSync(filePath, 'utf8');
        } catch {
          backups[key] = null;
        }
      } else {
        backups[key] = null;
      }
    }

    try {
      for (const [key, filePath] of Object.entries(paths)) {
        if (!Object.prototype.hasOwnProperty.call(snapshot.files, key)) continue;
        const val = snapshot.files[key];
        if (typeof val === 'string') {
          writeFileAtomic(fsMod, filePath, val);
        } else if (val === null && fsMod.existsSync(filePath)) {
          fsMod.rmSync(filePath, { force: true });
        }
      }
      return { ok: true, storageMode: 'jetski-v2' };
    } catch (err) {
      // Best-effort rollback of modified files
      for (const [key, filePath] of Object.entries(paths)) {
        try {
          if (typeof backups[key] === 'string') {
            writeFileAtomic(fsMod, filePath, backups[key]);
          } else if (backups[key] === null && fsMod.existsSync(filePath)) {
            fsMod.rmSync(filePath, { force: true });
          }
        } catch {}
      }
      return {
        ok: false,
        code: 'GUI_WRITE_FAILED',
        error: err?.message || 'Failed to write Antigravity 2.x GUI credentials.'
      };
    }
  }

  return writeGuiSnapshotToDb(options.dbPath, snapshot, options);
}

function clearGuiAuth(options = {}) {
  const fsMod = options.fs || fs;
  const paths = getJetskiGuiAuthPaths(options);
  let clearedAny = false;
  for (const filePath of Object.values(paths)) {
    if (fsMod.existsSync(filePath)) {
      fsMod.rmSync(filePath, { force: true });
      clearedAny = true;
    }
  }
  if (options.dbPath && fsMod.existsSync(options.dbPath)) {
    const dbRes = clearGuiAuthInDb(options.dbPath, options);
    if (!dbRes.ok) return dbRes;
    clearedAny = true;
  }
  if (!clearedAny) {
    return {
      ok: false,
      code: 'GUI_DB_MISSING',
      error: 'Antigravity GUI credential storage was not found.'
    };
  }
  return { ok: true };
}

function toSqlTextExpr(val) {
  const hex = Buffer.from(String(val), 'utf8').toString('hex');
  return `CAST(X'${hex}' AS TEXT)`;
}

function toSqlKeyList(keys) {
  return keys.map((k) => toSqlTextExpr(k)).join(', ');
}

function defaultRunSqlite(dbPath, sql, options = {}) {
  const bin = options.sqliteBin || SQLITE3_BIN;
  const timeout = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 8000;
  const res = cp.spawnSync(bin, ['-bail', '-batch', dbPath], {
    input: sql,
    encoding: 'utf8',
    timeout
  });
  if (res.error) {
    return {
      ok: false,
      code: 'SQLITE_EXEC_FAILED',
      error: res.error.message || 'Failed to invoke sqlite3'
    };
  }
  if (res.status !== 0) {
    const errText = String(res.stderr || '').trim().slice(0, 200);
    return {
      ok: false,
      code: 'SQLITE_QUERY_FAILED',
      error: errText || `sqlite3 exited with status ${res.status}`
    };
  }
  return {
    ok: true,
    stdout: String(res.stdout || '')
  };
}

function normalizeEmail(email) {
  if (typeof email !== 'string') return null;
  const clean = email.trim().toLowerCase();
  return clean && clean.includes('@') ? clean : null;
}

/**
 * Parse non-sensitive identity metadata from antigravityAuthStatus JSON in memory.
 * Never returns apiKey or raw JSON.
 * @param {string | null | undefined} rawAuthStatus
 */
function parseGuiAuthStatusMetadata(rawAuthStatus) {
  if (typeof rawAuthStatus !== 'string' || !rawAuthStatus.trim()) {
    return { email: null, name: null, tier: null };
  }
  try {
    const parsed = JSON.parse(rawAuthStatus);
    if (!parsed || typeof parsed !== 'object') {
      return { email: null, name: null, tier: null };
    }
    const user = parsed.userStatus || parsed.user || parsed;
    const email =
      normalizeEmail(parsed.email) ||
      normalizeEmail(user.email) ||
      normalizeEmail(user.userEmail) ||
      normalizeEmail(user.accountEmail) ||
      null;
    const rawName = parsed.name || user.name || user.displayName || null;
    const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : null;
    const rawTier =
      user.userTier?.name ||
      user.userTier?.id ||
      user.planStatus?.planInfo?.planName ||
      user.planStatus?.planInfo?.teamsTier ||
      parsed.tier ||
      user.tier ||
      user.plan ||
      parsed.plan ||
      null;
    const tier = normalizeDisplayTier(rawTier);
    return { email, name, tier };
  } catch {
    return { email: null, name: null, tier: null };
  }
}

/**
 * Read non-sensitive GUI account identity from state.vscdb.
 * Never reads or returns oauthToken or apiKey values.
 */
function readGuiIdentityFromDb(dbPath, options = {}) {
  const fsMod = options.fs || fs;
  const runSqlite = options.runSqlite || defaultRunSqlite;
  if (!dbPath || !fsMod.existsSync(dbPath)) {
    return {
      ok: true,
      dbExists: false,
      authenticated: false,
      email: null,
      name: null,
      tier: null,
      hasAuthToken: false
    };
  }

  const sql = [
    'PRAGMA busy_timeout = 3000;',
    `SELECT 'auth', hex(CAST(value AS BLOB)) FROM ItemTable WHERE key = ${toSqlTextExpr('antigravityAuthStatus')} LIMIT 1;`,
    `SELECT 'has_token', CASE WHEN length(value) > 0 THEN 1 ELSE 0 END FROM ItemTable WHERE key = ${toSqlTextExpr('antigravityUnifiedStateSync.oauthToken')} LIMIT 1;`
  ].join('\n');

  const res = runSqlite(dbPath, sql, options);
  if (!res.ok) {
    return {
      ok: false,
      dbExists: true,
      authenticated: false,
      email: null,
      name: null,
      tier: null,
      hasAuthToken: false,
      code: res.code,
      error: res.error
    };
  }

  let rawAuth = null;
  let hasAuthToken = false;
  for (const rawLine of res.stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const sep = line.indexOf('|');
    if (sep < 0) continue;
    const tag = line.slice(0, sep);
    const val = line.slice(sep + 1);
    if (tag === 'auth' && val) {
      try {
        rawAuth = Buffer.from(val, 'hex').toString('utf8');
      } catch {
        rawAuth = null;
      }
    } else if (tag === 'has_token') {
      hasAuthToken = val === '1';
    }
  }

  const meta = parseGuiAuthStatusMetadata(rawAuth);
  return {
    ok: true,
    dbExists: true,
    authenticated: Boolean(meta.email),
    email: meta.email,
    name: meta.name,
    tier: meta.tier,
    hasAuthToken
  };
}

/**
 * Read GUI auth keys from state.vscdb into memory for Keychain snapshot storage.
 */
function readGuiSnapshotFromDb(dbPath, options = {}) {
  const fsMod = options.fs || fs;
  const runSqlite = options.runSqlite || defaultRunSqlite;
  if (!dbPath || !fsMod.existsSync(dbPath)) {
    return {
      ok: false,
      code: 'GUI_DB_MISSING',
      error: 'Antigravity GUI state.vscdb was not found.'
    };
  }

  const sql = [
    'PRAGMA busy_timeout = 3000;',
    `SELECT key, hex(CAST(value AS BLOB)) FROM ItemTable WHERE key IN (${toSqlKeyList(GUI_ALL_MANAGED_KEYS)});`
  ].join('\n');

  const res = runSqlite(dbPath, sql, options);
  if (!res.ok) {
    return res;
  }

  /** @type {Record<string, string>} */
  const entries = {};
  for (const rawLine of res.stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const sep = line.indexOf('|');
    if (sep < 0) continue;
    const key = line.slice(0, sep);
    const hexVal = line.slice(sep + 1);
    if (!ALLOWED_MANAGED_KEY_SET.has(key)) continue;
    entries[key] = hexVal ? Buffer.from(hexVal, 'hex').toString('utf8') : '';
  }

  const identity = parseGuiAuthStatusMetadata(entries.antigravityAuthStatus);
  return {
    ok: true,
    identity,
    snapshot: {
      version: 1,
      kind: 'antigravity-gui-snapshot',
      entries
    }
  };
}

/**
 * Atomically replace GUI auth keys in state.vscdb inside a BEGIN IMMEDIATE transaction.
 */
function writeGuiSnapshotToDb(dbPath, snapshot, options = {}) {
  const fsMod = options.fs || fs;
  const runSqlite = options.runSqlite || defaultRunSqlite;
  const preserveOnboarding = options.preserveOnboarding !== false;

  if (!dbPath || !fsMod.existsSync(dbPath)) {
    return {
      ok: false,
      code: 'GUI_DB_MISSING',
      error: 'Antigravity GUI state.vscdb was not found.'
    };
  }
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.entries || typeof snapshot.entries !== 'object') {
    return {
      ok: false,
      code: 'INVALID_GUI_SNAPSHOT',
      error: 'Invalid GUI credential snapshot payload.'
    };
  }

  const keysToManage = preserveOnboarding ? GUI_ALL_MANAGED_KEYS : GUI_AUTH_KEYS;
  const statements = [
    'PRAGMA busy_timeout = 5000;',
    'BEGIN IMMEDIATE;',
    `DELETE FROM ItemTable WHERE key IN (${toSqlKeyList(keysToManage)});`
  ];

  for (const key of keysToManage) {
    if (Object.prototype.hasOwnProperty.call(snapshot.entries, key) && typeof snapshot.entries[key] === 'string') {
      statements.push(
        `INSERT OR REPLACE INTO ItemTable (key, value) VALUES (${toSqlTextExpr(key)}, ${toSqlTextExpr(snapshot.entries[key])});`
      );
    }
  }

  statements.push('COMMIT;');
  const writeRes = runSqlite(dbPath, statements.join('\n'), options);
  if (!writeRes.ok) {
    return writeRes;
  }

  // Best-effort WAL checkpoint & truncate so state.vscdb is self-contained
  runSqlite(dbPath, 'PRAGMA wal_checkpoint(TRUNCATE);', options);
  return { ok: true };
}

/**
 * Atomically clear GUI auth keys in state.vscdb for clean new-account login.
 */
function clearGuiAuthInDb(dbPath, options = {}) {
  const fsMod = options.fs || fs;
  const runSqlite = options.runSqlite || defaultRunSqlite;
  const preserveOnboarding = options.preserveOnboarding !== false;

  if (!dbPath || !fsMod.existsSync(dbPath)) {
    return {
      ok: false,
      code: 'GUI_DB_MISSING',
      error: 'Antigravity GUI state.vscdb was not found.'
    };
  }

  const keysToDelete = preserveOnboarding ? GUI_ALL_MANAGED_KEYS : GUI_AUTH_KEYS;
  const sql = [
    'PRAGMA busy_timeout = 5000;',
    'BEGIN IMMEDIATE;',
    `DELETE FROM ItemTable WHERE key IN (${toSqlKeyList(keysToDelete)});`,
    'COMMIT;'
  ].join('\n');

  const clearRes = runSqlite(dbPath, sql, options);
  if (!clearRes.ok) {
    return clearRes;
  }

  runSqlite(dbPath, 'PRAGMA wal_checkpoint(TRUNCATE);', options);
  return { ok: true };
}

module.exports = {
  SQLITE3_BIN,
  GUI_AUTH_KEYS,
  GUI_ONBOARDING_KEY,
  GUI_ALL_MANAGED_KEYS,
  getDefaultStateDbPath,
  getJetskiGuiAuthPaths,
  hasJetskiGuiAuth,
  hasGuiStorage,
  toSqlTextExpr,
  parseGuiAuthStatusMetadata,
  readGuiIdentityFromDb,
  readGuiSnapshotFromDb,
  writeGuiSnapshotToDb,
  clearGuiAuthInDb,
  readGuiIdentity,
  readGuiSnapshot,
  writeGuiSnapshot,
  clearGuiAuth
};
