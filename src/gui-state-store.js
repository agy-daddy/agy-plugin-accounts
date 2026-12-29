'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { normalizeDisplayTier } = require('./i18n');
const { normalizeEmail, decodeJwtPayload, fail } = require('./shared');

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
const GUI_ALL_MANAGED_KEYS = Object.freeze([...GUI_AUTH_KEYS, GUI_ONBOARDING_KEY]);
const ALLOWED_MANAGED_KEY_SET = new Set(GUI_ALL_MANAGED_KEYS);
const JETSKI_SNAPSHOT_VERSION = 2;
const JETSKI_SNAPSHOT_KIND = 'antigravity-gui-snapshot-v2';

const getDefaultStateDbPath = (homeDir = os.homedir()) =>
  path.join(homeDir, 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'state.vscdb');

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

function hasJetskiGuiAuth(options = {}) {
  const fsMod = options.fs || fs;
  const p = getJetskiGuiAuthPaths(options);
  return Boolean(fsMod.existsSync(p.jetskiUnified) || fsMod.existsSync(p.antigravityOauth));
}

const hasGuiStorage = (options = {}) =>
  hasJetskiGuiAuth(options) || Boolean(options.dbPath && (options.fs || fs).existsSync(options.dbPath));

function readJsonFileSafe(fsMod, filePath) {
  try {
    if (!fsMod.existsSync(filePath)) return null;
    const parsed = JSON.parse(fsMod.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readJetskiGuiIdentity(options = {}) {
  const fsMod = options.fs || fs;
  const p = getJetskiGuiAuthPaths(options);
  const unified = readJsonFileSafe(fsMod, p.jetskiUnified);
  const oauth = readJsonFileSafe(fsMod, p.antigravityOauth);
  const accounts = readJsonFileSafe(fsMod, p.googleAccounts);
  const jwt = decodeJwtPayload(oauth?.id_token);
  const email = [unified?.id_token_email, oauth?.id_token_email, jwt?.email, accounts?.active].map(normalizeEmail).find(Boolean) || null;
  const jwtMatchesEmail = !jwt?.email || normalizeEmail(jwt.email) === email;
  const name = jwtMatchesEmail && typeof jwt?.name === 'string' && jwt.name.trim() ? jwt.name.trim() : null;
  const hasAuthToken = Boolean(unified?.token || oauth?.token);
  return { ok: true, dbExists: true, storageMode: 'jetski-v2', authenticated: Boolean(email && hasAuthToken), email, name, tier: null, hasAuthToken };
}

function readGuiIdentity(options = {}) {
  return hasJetskiGuiAuth(options)
    ? readJetskiGuiIdentity(options)
    : { ...readGuiIdentityFromDb(options.dbPath, options), storageMode: 'legacy-vscdb' };
}

function readGuiSnapshot(options = {}) {
  const fsMod = options.fs || fs;
  if (!hasJetskiGuiAuth(options)) return readGuiSnapshotFromDb(options.dbPath, options);
  const paths = getJetskiGuiAuthPaths(options);
  /** @type {Record<string, string | null>} */
  const files = {};
  for (const [k, fp] of Object.entries(paths)) files[k] = fsMod.existsSync(fp) ? fsMod.readFileSync(fp, 'utf8') : null;
  return {
    ok: true,
    identity: readJetskiGuiIdentity(options),
    snapshot: { version: JETSKI_SNAPSHOT_VERSION, kind: JETSKI_SNAPSHOT_KIND, files }
  };
}

function writeFileAtomic(fsMod, targetPath, content) {
  fsMod.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  fsMod.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  fsMod.renameSync(tmpPath, targetPath);
}

function writeGuiSnapshot(snapshot, options = {}) {
  const fsMod = options.fs || fs;
  if (snapshot && typeof snapshot === 'object' && (snapshot.version === JETSKI_SNAPSHOT_VERSION || snapshot.kind === JETSKI_SNAPSHOT_KIND) && snapshot.files && typeof snapshot.files === 'object') {
    const paths = getJetskiGuiAuthPaths(options);
    /** @type {Record<string, string | null>} */
    const backups = {};
    for (const [k, fp] of Object.entries(paths)) {
      try { backups[k] = fsMod.existsSync(fp) ? fsMod.readFileSync(fp, 'utf8') : null; } catch { backups[k] = null; }
    }
    try {
      for (const [k, fp] of Object.entries(paths)) {
        if (!Object.prototype.hasOwnProperty.call(snapshot.files, k)) continue;
        const val = snapshot.files[k];
        if (typeof val === 'string') writeFileAtomic(fsMod, fp, val);
        else if (val === null && fsMod.existsSync(fp)) fsMod.rmSync(fp, { force: true });
      }
      return { ok: true, storageMode: 'jetski-v2' };
    } catch (err) {
      for (const [k, fp] of Object.entries(paths)) {
        try {
          if (typeof backups[k] === 'string') writeFileAtomic(fsMod, fp, backups[k]);
          else if (backups[k] === null && fsMod.existsSync(fp)) fsMod.rmSync(fp, { force: true });
        } catch {}
      }
      return fail('GUI_WRITE_FAILED', err?.message || 'Failed to write Antigravity 2.x GUI credentials.');
    }
  }
  return writeGuiSnapshotToDb(options.dbPath, snapshot, options);
}

function clearGuiAuth(options = {}) {
  const fsMod = options.fs || fs;
  let clearedAny = false;
  for (const fp of Object.values(getJetskiGuiAuthPaths(options))) {
    if (fsMod.existsSync(fp)) { fsMod.rmSync(fp, { force: true }); clearedAny = true; }
  }
  if (options.dbPath && fsMod.existsSync(options.dbPath)) {
    const dbRes = clearGuiAuthInDb(options.dbPath, options);
    if (!dbRes.ok) return dbRes;
    clearedAny = true;
  }
  return clearedAny ? { ok: true } : fail('GUI_DB_MISSING', 'Antigravity GUI credential storage was not found.');
}

const toSqlTextExpr = (val) => `CAST(X'${Buffer.from(String(val), 'utf8').toString('hex')}' AS TEXT)`;
const toSqlKeyList = (keys) => keys.map(toSqlTextExpr).join(', ');

function defaultRunSqlite(dbPath, sql, options = {}) {
  const res = cp.spawnSync(options.sqliteBin || SQLITE3_BIN, ['-bail', '-batch', dbPath], {
    input: sql,
    encoding: 'utf8',
    timeout: Number.isFinite(options.timeoutMs) ? options.timeoutMs : 8000
  });
  if (res.error) return fail('SQLITE_EXEC_FAILED', res.error.message || 'Failed to invoke sqlite3');
  if (res.status !== 0) return fail('SQLITE_QUERY_FAILED', String(res.stderr || '').trim().slice(0, 200) || `sqlite3 exited with status ${res.status}`);
  return { ok: true, stdout: String(res.stdout || '') };
}

function parseGuiAuthStatusMetadata(rawAuthStatus) {
  if (typeof rawAuthStatus !== 'string' || !rawAuthStatus.trim()) return { email: null, name: null, tier: null };
  try {
    const parsed = JSON.parse(rawAuthStatus);
    if (!parsed || typeof parsed !== 'object') return { email: null, name: null, tier: null };
    const user = parsed.userStatus || parsed.user || parsed;
    const email = [parsed.email, user.email, user.userEmail, user.accountEmail].map(normalizeEmail).find(Boolean) || null;
    const rawName = parsed.name || user.name || user.displayName || null;
    const rawTier = user.userTier?.name || user.userTier?.id || user.planStatus?.planInfo?.planName ||
      user.planStatus?.planInfo?.teamsTier || parsed.tier || user.tier || user.plan || parsed.plan || null;
    return { email, name: typeof rawName === 'string' && rawName.trim() ? rawName.trim() : null, tier: normalizeDisplayTier(rawTier) };
  } catch {
    return { email: null, name: null, tier: null };
  }
}

function readGuiIdentityFromDb(dbPath, options = {}) {
  const fsMod = options.fs || fs;
  const runSqlite = options.runSqlite || defaultRunSqlite;
  const empty = (dbExists, extra) => ({ ok: true, dbExists, authenticated: false, email: null, name: null, tier: null, hasAuthToken: false, ...extra });
  if (!dbPath || !fsMod.existsSync(dbPath)) return empty(false);

  const sql = [
    'PRAGMA busy_timeout = 3000;',
    `SELECT 'auth', hex(CAST(value AS BLOB)) FROM ItemTable WHERE key = ${toSqlTextExpr('antigravityAuthStatus')} LIMIT 1;`,
    `SELECT 'has_token', CASE WHEN length(value) > 0 THEN 1 ELSE 0 END FROM ItemTable WHERE key = ${toSqlTextExpr('antigravityUnifiedStateSync.oauthToken')} LIMIT 1;`
  ].join('\n');
  const res = runSqlite(dbPath, sql, options);
  if (!res.ok) return empty(true, { ok: false, code: res.code, error: res.error });

  let rawAuth = null;
  let hasAuthToken = false;
  for (const line of res.stdout.split('\n')) {
    const sep = line.trim().indexOf('|');
    if (sep < 0) continue;
    const tag = line.trim().slice(0, sep);
    const val = line.trim().slice(sep + 1);
    if (tag === 'auth' && val) { try { rawAuth = Buffer.from(val, 'hex').toString('utf8'); } catch {} }
    else if (tag === 'has_token') hasAuthToken = val === '1';
  }
  const meta = parseGuiAuthStatusMetadata(rawAuth);
  return { ok: true, dbExists: true, authenticated: Boolean(meta.email), ...meta, hasAuthToken };
}

function readGuiSnapshotFromDb(dbPath, options = {}) {
  const fsMod = options.fs || fs;
  const runSqlite = options.runSqlite || defaultRunSqlite;
  if (!dbPath || !fsMod.existsSync(dbPath)) return fail('GUI_DB_MISSING', 'Antigravity GUI state.vscdb was not found.');
  const sql = `PRAGMA busy_timeout = 3000;\nSELECT key, hex(CAST(value AS BLOB)) FROM ItemTable WHERE key IN (${toSqlKeyList(GUI_ALL_MANAGED_KEYS)});`;
  const res = runSqlite(dbPath, sql, options);
  if (!res.ok) return res;
  /** @type {Record<string, string>} */
  const entries = {};
  for (const rawLine of res.stdout.split('\n')) {
    const line = rawLine.trim();
    const sep = line.indexOf('|');
    if (sep < 0) continue;
    const key = line.slice(0, sep);
    const hexVal = line.slice(sep + 1);
    if (ALLOWED_MANAGED_KEY_SET.has(key)) entries[key] = hexVal ? Buffer.from(hexVal, 'hex').toString('utf8') : '';
  }
  return { ok: true, identity: parseGuiAuthStatusMetadata(entries.antigravityAuthStatus), snapshot: { version: 1, kind: 'antigravity-gui-snapshot', entries } };
}

function runDbMutation(dbPath, statements, options = {}) {
  const fsMod = options.fs || fs;
  const runSqlite = options.runSqlite || defaultRunSqlite;
  if (!dbPath || !fsMod.existsSync(dbPath)) return fail('GUI_DB_MISSING', 'Antigravity GUI state.vscdb was not found.');
  const res = runSqlite(dbPath, ['PRAGMA busy_timeout = 5000;', 'BEGIN IMMEDIATE;', ...statements, 'COMMIT;'].join('\n'), options);
  if (!res.ok) return res;
  runSqlite(dbPath, 'PRAGMA wal_checkpoint(TRUNCATE);', options);
  return { ok: true };
}

function writeGuiSnapshotToDb(dbPath, snapshot, options = {}) {
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.entries || typeof snapshot.entries !== 'object') {
    return fail('INVALID_GUI_SNAPSHOT', 'Invalid GUI credential snapshot payload.');
  }
  const keys = options.preserveOnboarding !== false ? GUI_ALL_MANAGED_KEYS : GUI_AUTH_KEYS;
  const stmts = [`DELETE FROM ItemTable WHERE key IN (${toSqlKeyList(keys)});`];
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(snapshot.entries, key) && typeof snapshot.entries[key] === 'string') {
      stmts.push(`INSERT OR REPLACE INTO ItemTable (key, value) VALUES (${toSqlTextExpr(key)}, ${toSqlTextExpr(snapshot.entries[key])});`);
    }
  }
  return runDbMutation(dbPath, stmts, options);
}

function clearGuiAuthInDb(dbPath, options = {}) {
  const keys = options.preserveOnboarding !== false ? GUI_ALL_MANAGED_KEYS : GUI_AUTH_KEYS;
  return runDbMutation(dbPath, [`DELETE FROM ItemTable WHERE key IN (${toSqlKeyList(keys)});`], options);
}

module.exports = {
  SQLITE3_BIN, GUI_AUTH_KEYS, GUI_ONBOARDING_KEY, GUI_ALL_MANAGED_KEYS,
  getDefaultStateDbPath, getJetskiGuiAuthPaths, hasJetskiGuiAuth, hasGuiStorage,
  toSqlTextExpr, parseGuiAuthStatusMetadata,
  readGuiIdentityFromDb, readGuiSnapshotFromDb, writeGuiSnapshotToDb, clearGuiAuthInDb,
  readGuiIdentity, readGuiSnapshot, writeGuiSnapshot, clearGuiAuth
};
