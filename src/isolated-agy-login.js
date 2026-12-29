'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const { extractEmbeddedIdentity, decodeSecurityPasswordOutput, formatInteractiveArg, runSecurityInteractive } = require('./keychain/macos');
const { OFFICIAL_SERVICE, OFFICIAL_ACCOUNTS } = require('./keychain/constants');
const { isExecutableFile, fail } = require('./shared');

const DEFAULT_LOGIN_TIMEOUT_MS = 120_000;
const KILL_GRACE_MS = 1500;

const KNOWN_ISOLATED_TOKEN_FILES = Object.freeze([
  '.gemini/antigravity-cli/antigravity-oauth-token-unified',
  '.gemini/jetski-standalone-oauth-token-unified',
  '.gemini/antigravity/antigravity-oauth-token-unified',
  '.gemini/antigravity-cli/antigravity-oauth-token',
  '.gemini/antigravity/antigravity-oauth-token'
].map((p) => path.join(...p.split('/'))));

const PRESERVED_ENV_KEYS = [
  'PATH', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'
];

function resolveAgyBinary(options = {}) {
  const fsMod = options.fs || fs;
  const homeDir = options.homeDir || os.homedir();
  const pathEnv = options.pathEnv !== undefined ? options.pathEnv : (process.env.PATH || '');
  const missing = () => fail('AGY_CLI_NOT_FOUND', 'agy CLI executable was not found. Install agy CLI first.');
  if (typeof options.agyBin === 'string' && options.agyBin.trim()) {
    const explicit = options.agyBin.trim();
    return options.skipBinaryCheck || isExecutableFile(fsMod, explicit) ? { ok: true, path: explicit } : missing();
  }
  const candidates = [
    ...String(pathEnv).split(path.delimiter).map((d) => d.trim()).filter(Boolean).map((d) => path.join(d, 'agy')),
    path.join(homeDir, '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy', '/usr/bin/agy'
  ];
  for (const c of new Set(candidates)) if (isExecutableFile(fsMod, c)) return { ok: true, path: c };
  return missing();
}

function buildIsolatedEnv(isolatedHome, baseEnv = process.env) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const k of PRESERVED_ENV_KEYS) if (baseEnv && Object.prototype.hasOwnProperty.call(baseEnv, k) && baseEnv[k] !== undefined) env[k] = String(baseEnv[k]);
  return Object.assign(env, {
    HOME: isolatedHome,
    XDG_CONFIG_HOME: path.join(isolatedHome, '.config'),
    XDG_DATA_HOME: path.join(isolatedHome, '.local', 'share'),
    XDG_CACHE_HOME: path.join(isolatedHome, '.cache'),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1'
  });
}

function findTokenPayloadInObject(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return null;
  if (
    typeof obj.refresh_token === 'string' || typeof obj.access_token === 'string' ||
    typeof obj.id_token === 'string' || typeof obj.idToken === 'string' ||
    (obj.token && typeof obj.token === 'object' && (typeof obj.token.refresh_token === 'string' || typeof obj.token.access_token === 'string'))
  ) {
    return JSON.stringify(obj);
  }
  for (const val of Object.values(obj)) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.startsWith('go-keyring-base64:') && extractEmbeddedIdentity(trimmed).email) return trimmed;
    } else if (val && typeof val === 'object') {
      const nested = findTokenPayloadInObject(val, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

function normalizeVaultSecret(rawSecret) {
  const trimmed = String(rawSecret || '').trim();
  if (!trimmed || trimmed.startsWith('go-keyring-base64:')) return trimmed;
  return trimmed.startsWith('{') ? `go-keyring-base64:${Buffer.from(trimmed, 'utf8').toString('base64')}` : trimmed;
}

function collectJsonFiles(fsMod, dirPath, depth = 0, out = []) {
  if (depth > 5) return out;
  let entries;
  try { entries = fsMod.readdirSync(dirPath, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dirPath, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'node_modules' && e.name !== '.git' && e.name !== 'logs') collectJsonFiles(fsMod, full, depth + 1, out);
    } else if (e.isFile() && e.name.endsWith('.json')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Pre-create an unlocked throwaway `login.keychain-db` inside `isolatedHome`.
 *
 * On macOS, `~/Library/Preferences/com.apple.security.plist` stores the user's
 * login keychain as a tilde-relative path (`~/Library/Keychains/login.keychain`).
 * Processes spawned with `HOME=isolatedHome` expand `~` to `isolatedHome`. Even
 * with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and `--use-mock-keychain`, Go binaries
 * (`language_server` / `agy`) still write non-OAuth items such as
 * `mesh-client-identity-antigravity-*` to the default keychain; if
 * `$isolatedHome/Library/Keychains/login.keychain-db` does not exist, macOS pops
 * up "找不到用于储存 ... 的钥匙串" (Keychain Not Found).
 *
 * CRITICAL: ONLY run `create-keychain` + `set-keychain-settings` on the isolated
 * file. NEVER call `list-keychains`, `default-keychain`, or `delete-keychain`,
 * because those go through cfprefsd and mutate the host user's
 * `~/Library/Preferences/com.apple.security.plist`.
 */
async function prepareIsolatedKeychain(isolatedHome, options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'darwin' || options.skipIsolatedKeychain === true) {
    return { ok: true, skipped: true, strategy: 'file-token-storage' };
  }
  if (options.spawn && !options.securitySpawn && !options.securityBin) {
    return { ok: true, skipped: true, strategy: 'file-token-storage' };
  }

  const fsMod = options.fs || fs;
  const kcDir = path.join(isolatedHome, 'Library', 'Keychains');
  fsMod.mkdirSync(kcDir, { recursive: true, mode: 0o700 });

  let realIsoHome = isolatedHome;
  try {
    if (typeof fsMod.realpathSync === 'function') realIsoHome = fsMod.realpathSync(isolatedHome);
  } catch {
    realIsoHome = isolatedHome;
  }

  const kcPath = path.join(realIsoHome, 'Library', 'Keychains', 'login.keychain-db');
  const ephemeralPass = crypto.randomBytes(24).toString('hex');
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: isolatedHome
  };

  try {
    const res = await runSecurityInteractive([
      `create-keychain -p ${formatInteractiveArg(ephemeralPass)} ${formatInteractiveArg(kcPath)}`,
      `set-keychain-settings ${formatInteractiveArg(kcPath)}`
    ], {
      spawn: options.securitySpawn || cp.spawn,
      securityBin: options.securityBin,
      env,
      timeoutMs: 5000
    });
    return { ok: res.code === 0, strategy: 'isolated-login-keychain', kcPath };
  } catch {
    return { ok: false, strategy: 'isolated-login-keychain', kcPath };
  }
}

async function readSecretFromIsolatedKeychain(isolatedHome, options = {}) {
  const fsMod = options.fs || fs;
  const kcDir = path.join(isolatedHome, 'Library', 'Keychains');
  let kcFiles = [];
  try {
    kcFiles = fsMod.readdirSync(kcDir)
      .filter((n) => n.endsWith('.keychain-db') || n.endsWith('.keychain'))
      .map((n) => path.join(kcDir, n));
  } catch {}
  if (kcFiles.length === 0 && !options.securityBin) return null;

  const targetKc = kcFiles[0] || '';
  const env = { PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin', HOME: isolatedHome };
  for (const account of OFFICIAL_ACCOUNTS) {
    const cmd = targetKc
      ? `find-generic-password -s "${OFFICIAL_SERVICE}" -a "${account}" -w "${targetKc.replace(/"/g, '\\"')}"`
      : `find-generic-password -s "${OFFICIAL_SERVICE}" -a "${account}" -w`;
    try {
      const res = await runSecurityInteractive([cmd], { spawn: options.spawn || cp.spawn, securityBin: options.securityBin, env, timeoutMs: 5000 });
      if (res.code === 0 && res.stdout) {
        const secret = decodeSecurityPasswordOutput(res.stdout.replace(/\r?\n$/, ''));
        if (secret) return secret;
      }
    } catch {}
  }
  return null;
}

function tryExtractCredentialFromFile(fsMod, filePath) {
  let raw = '';
  try {
    if (!fsMod.existsSync(filePath)) return null;
    raw = fsMod.readFileSync(filePath, 'utf8').trim();
  } catch { return null; }
  if (!raw) return null;

  if (raw.startsWith('go-keyring-base64:')) {
    const identity = extractEmbeddedIdentity(raw);
    return identity.email ? { ok: true, secret: raw, identity } : null;
  }
  try {
    const tokenPayload = findTokenPayloadInObject(JSON.parse(raw));
    if (!tokenPayload) return null;
    const identity = extractEmbeddedIdentity(tokenPayload);
    return identity.email ? { ok: true, secret: normalizeVaultSecret(tokenPayload), identity } : null;
  } catch {
    return null;
  }
}

async function extractIsolatedCredential(isolatedHome, options = {}) {
  const fsMod = options.fs || fs;
  for (const relPath of KNOWN_ISOLATED_TOKEN_FILES) {
    const found = tryExtractCredentialFromFile(fsMod, path.join(isolatedHome, relPath));
    if (found) return found;
  }
  for (const filePath of collectJsonFiles(fsMod, isolatedHome)) {
    const found = tryExtractCredentialFromFile(fsMod, filePath);
    if (found) return found;
  }
  const kcSecret = await readSecretFromIsolatedKeychain(isolatedHome, options);
  if (kcSecret) {
    const identity = extractEmbeddedIdentity(kcSecret);
    if (identity.email) return { ok: true, secret: normalizeVaultSecret(kcSecret), identity };
  }
  return fail('ISOLATED_CREDENTIAL_MISSING', 'Isolated agy login completed, but no valid credential with email was found.');
}

function createIsolatedAgyLoginRunner(options = {}) {
  const fsMod = options.fs || fs;
  const spawnFn = options.spawn || cp.spawn;
  const tmpDir = options.tmpDir || os.tmpdir();
  const defaultTimeoutMs = options.timeoutMs || DEFAULT_LOGIN_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs || KILL_GRACE_MS;
  let activeRun = null;

  function terminateChild(child) {
    if (!child || child.killed) return null;
    try { child.kill('SIGTERM'); } catch {}
    return setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, killGraceMs);
  }

  function cancel() {
    if (!activeRun) return fail('NO_ACTIVE_ADD_ACCOUNT', 'No add-account login is currently in progress.');
    activeRun.cancelled = true;
    if (!activeRun.exited && activeRun.child && !activeRun.killTimer) activeRun.killTimer = terminateChild(activeRun.child);
    return { ok: true, code: 'ADD_ACCOUNT_CANCELLED' };
  }

  const checkAbort = (runState) =>
    runState.cancelled
      ? fail('ADD_ACCOUNT_CANCELLED', 'Add-account authentication was cancelled.')
      : runState.timedOut
        ? fail('ADD_ACCOUNT_TIMEOUT', 'Isolated agy login timed out.')
        : null;

  async function run(runOpts = {}) {
    if (activeRun) return fail('ADD_ACCOUNT_IN_PROGRESS', 'An add-account authentication flow is already in progress.');
    const binRes = resolveAgyBinary({ ...options, fs: fsMod });
    if (!binRes.ok) return binRes;

    const isolatedHome = fsMod.mkdtempSync(path.join(tmpDir, 'agy-login-iso-'));
    const runState = { child: null, cancelled: false, timedOut: false, exited: false, killTimer: null };
    activeRun = runState;
    let timer = null;

    try {
      fsMod.chmodSync(isolatedHome, 0o700);
      for (const sub of ['.config', path.join('.local', 'share'), '.cache']) {
        fsMod.mkdirSync(path.join(isolatedHome, sub), { recursive: true, mode: 0o700 });
      }
      await prepareIsolatedKeychain(isolatedHome, {
        fs: fsMod,
        platform: options.platform,
        skipIsolatedKeychain: options.skipIsolatedKeychain,
        spawn: options.spawn,
        securitySpawn: options.securitySpawn,
        securityBin: options.securityBin
      });
      const env = buildIsolatedEnv(isolatedHome, options.baseEnv || process.env);
      const timeoutMs = runOpts.timeoutMs || defaultTimeoutMs;

      const exitResult = await new Promise((resolve) => {
        let settled = false;
        const finish = (outcome) => {
          if (settled) return;
          settled = true;
          runState.exited = true;
          if (timer) { clearTimeout(timer); timer = null; }
          if (runState.killTimer) { clearTimeout(runState.killTimer); runState.killTimer = null; }
          resolve(outcome);
        };
        let child;
        try {
          child = spawnFn(binRes.path, ['login'], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: false });
        } catch (err) {
          finish({ ok: false, code: 'ISOLATED_LOGIN_FAILED', exitCode: 1, spawnError: err?.code || 'SPAWN_ERROR' });
          return;
        }
        runState.child = child;
        child.stdout?.on('data', () => {});
        child.stderr?.on('data', () => {});
        timer = setTimeout(() => {
          if (!runState.exited) {
            runState.timedOut = true;
            if (!runState.killTimer) runState.killTimer = terminateChild(child);
          }
        }, timeoutMs);
        child.on('error', (err) => finish({ ok: false, code: err?.code === 'ENOENT' ? 'AGY_CLI_NOT_FOUND' : 'ISOLATED_LOGIN_FAILED', exitCode: 1 }));
        child.on('close', (code) => {
          if (runState.cancelled) return finish({ ok: false, code: 'ADD_ACCOUNT_CANCELLED' });
          if (runState.timedOut) return finish({ ok: false, code: 'ADD_ACCOUNT_TIMEOUT' });
          finish(code === 0 ? { ok: true } : { ok: false, code: 'ISOLATED_LOGIN_FAILED', exitCode: typeof code === 'number' ? code : 1 });
        });
      });

      if (!exitResult.ok) {
        const msgs = {
          AGY_CLI_NOT_FOUND: 'agy CLI executable was not found. Install agy CLI first.',
          ADD_ACCOUNT_CANCELLED: 'Add-account authentication was cancelled.',
          ADD_ACCOUNT_TIMEOUT: 'Isolated agy login timed out.',
          ISOLATED_LOGIN_FAILED: `Isolated agy login failed (exit ${exitResult.exitCode ?? 1}).`
        };
        return fail(exitResult.code, msgs[exitResult.code] || 'Isolated agy login failed.', { exitCode: exitResult.exitCode });
      }
      const abortedBeforeExtract = checkAbort(runState);
      if (abortedBeforeExtract) return abortedBeforeExtract;

      const extractRes = await extractIsolatedCredential(isolatedHome, {
        fs: fsMod,
        spawn: options.securitySpawn || options.spawn,
        securityBin: options.securityBin
      });
      return checkAbort(runState) || extractRes;
    } finally {
      if (activeRun === runState) activeRun = null;
      if (timer) clearTimeout(timer);
      if (runState.killTimer) { clearTimeout(runState.killTimer); runState.killTimer = null; }
      try { fsMod.rmSync(isolatedHome, { recursive: true, force: true }); } catch {}
    }
  }

  return { isInProgress: () => Boolean(activeRun), run, cancel };
}

module.exports = {
  resolveAgyBinary,
  buildIsolatedEnv,
  prepareIsolatedKeychain,
  extractIsolatedCredential,
  createIsolatedAgyLoginRunner,
  normalizeVaultSecret,
  DEFAULT_LOGIN_TIMEOUT_MS
};
