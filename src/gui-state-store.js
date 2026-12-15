'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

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

function getDefaultStateDbPath(homeDir = os.homedir()) {
  return path.join(homeDir, 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'state.vscdb');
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
      user.planStatus?.planInfo?.teamsTier ||
      user.userTier?.name ||
      user.userTier?.id ||
      parsed.tier ||
      parsed.plan ||
      null;
    const tier = typeof rawTier === 'string' && rawTier.trim() ? rawTier.trim() : null;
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
  toSqlTextExpr,
  parseGuiAuthStatusMetadata,
  readGuiIdentityFromDb,
  readGuiSnapshotFromDb,
  writeGuiSnapshotToDb,
  clearGuiAuthInDb
};
