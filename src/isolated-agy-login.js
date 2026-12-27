'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const {
  extractEmbeddedIdentity,
  decodeSecurityPasswordOutput,
  runSecurityInteractive
} = require('./keychain/macos');
const { OFFICIAL_SERVICE, OFFICIAL_ACCOUNTS } = require('./keychain/constants');

const KNOWN_ISOLATED_TOKEN_FILES = Object.freeze([
  path.join('.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'),
  path.join('.gemini', 'jetski-standalone-oauth-token-unified'),
  path.join('.gemini', 'antigravity', 'antigravity-oauth-token-unified'),
  path.join('.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
  path.join('.gemini', 'antigravity', 'antigravity-oauth-token')
]);

const DEFAULT_LOGIN_TIMEOUT_MS = 120_000;
const KILL_GRACE_MS = 1500;

const PRESERVED_ENV_KEYS = [
  'PATH',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS'
];

function isExecutableFile(fsMod, filePath) {
  try {
    const stat = fsMod.statSync(filePath);
    if (!stat.isFile()) return false;
    fsMod.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the `agy` CLI binary across PATH and common macOS install directories.
 * GUI-launched Electron hosts often inherit a minimal PATH without `~/.local/bin`.
 */
function resolveAgyBinary(options = {}) {
  const fsMod = options.fs || fs;
  const homeDir = options.homeDir || os.homedir();
  const pathEnv = options.pathEnv !== undefined ? options.pathEnv : (process.env.PATH || '');

  if (typeof options.agyBin === 'string' && options.agyBin.trim()) {
    const explicit = options.agyBin.trim();
    if (options.skipBinaryCheck || isExecutableFile(fsMod, explicit)) {
      return { ok: true, path: explicit };
    }
    return {
      ok: false,
      code: 'AGY_CLI_NOT_FOUND',
      error: 'agy CLI executable was not found. Install agy CLI first.'
    };
  }

  const candidates = [];
  for (const dir of String(pathEnv).split(path.delimiter)) {
    const trimmed = dir.trim();
    if (trimmed) candidates.push(path.join(trimmed, 'agy'));
  }
  candidates.push(
    path.join(homeDir, '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
    '/usr/bin/agy'
  );

  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (isExecutableFile(fsMod, candidate)) {
      return { ok: true, path: candidate };
    }
  }

  return {
    ok: false,
    code: 'AGY_CLI_NOT_FOUND',
    error: 'agy CLI executable was not found. Install agy CLI first.'
  };
}

/**
 * Build an isolated environment for `agy login` so HOME and XDG directories
 * point to `isolatedHome` while proxy/CA/PATH settings remain intact.
 */
function buildIsolatedEnv(isolatedHome, baseEnv = process.env) {
  const env = {};
  for (const key of PRESERVED_ENV_KEYS) {
    if (baseEnv && Object.prototype.hasOwnProperty.call(baseEnv, key) && baseEnv[key] !== undefined) {
      env[key] = String(baseEnv[key]);
    }
  }
  env.HOME = isolatedHome;
  env.XDG_CONFIG_HOME = path.join(isolatedHome, '.config');
  env.XDG_DATA_HOME = path.join(isolatedHome, '.local', 'share');
  env.XDG_CACHE_HOME = path.join(isolatedHome, '.cache');
  // Force agy CLI and Antigravity language_server to store OAuth tokens in files
  // under isolatedHome instead of touching the host user's macOS Keychain.
  env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  return env;
}

function findTokenPayloadInObject(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return null;
  if (
    typeof obj.refresh_token === 'string' ||
    typeof obj.access_token === 'string' ||
    typeof obj.id_token === 'string' ||
    typeof obj.idToken === 'string' ||
    (obj.token &&
      typeof obj.token === 'object' &&
      (typeof obj.token.refresh_token === 'string' || typeof obj.token.access_token === 'string'))
  ) {
    return JSON.stringify(obj);
  }
  for (const val of Object.values(obj)) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.startsWith('go-keyring-base64:')) {
        const id = extractEmbeddedIdentity(trimmed);
        if (id.email) return trimmed;
      }
    } else if (val && typeof val === 'object') {
      const nested = findTokenPayloadInObject(val, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

function normalizeVaultSecret(rawSecret) {
  const trimmed = String(rawSecret || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('go-keyring-base64:')) {
    return trimmed;
  }
  if (trimmed.startsWith('{')) {
    return `go-keyring-base64:${Buffer.from(trimmed, 'utf8').toString('base64')}`;
  }
  return trimmed;
}

function collectJsonFiles(fsMod, dirPath, depth = 0, out = []) {
  if (depth > 5) return out;
  let entries;
  try {
    entries = fsMod.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'logs') continue;
      collectJsonFiles(fsMod, full, depth + 1, out);
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Previously attempted to create a throwaway macOS keychain and run
 * `security list-keychains -d user -s` / `default-keychain -d user -s` with
 * `HOME=isolatedHome`. On macOS, Security.framework writes user keychain
 * preferences via cfprefsd using the real UID home directory (ignoring HOME),
 * which overwrote the host user's `~/Library/Preferences/com.apple.security.plist`
 * and broke the system default keychain once `isolatedHome` was deleted.
 *
 * Isolation now relies exclusively on `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`
 * (and Chromium `--use-mock-keychain` for GUI). Keep this export as a safe no-op
 * so callers can never mutate host macOS keychain preferences.
 */
async function prepareIsolatedKeychain() {
  return { ok: true, skipped: true, strategy: 'file-token-storage' };
}

async function readSecretFromIsolatedKeychain(isolatedHome, options = {}) {
  const spawnFn = options.spawn || cp.spawn;
  const securityBin = options.securityBin;
  const fsMod = options.fs || fs;
  const kcDir = path.join(isolatedHome, 'Library', 'Keychains');
  let kcFiles = [];
  try {
    kcFiles = fsMod.readdirSync(kcDir)
      .filter((name) => name.endsWith('.keychain-db') || name.endsWith('.keychain'))
      .map((name) => path.join(kcDir, name));
  } catch {
    // No keychain directory in isolatedHome
  }

  // Only query if a keychain file exists in isolatedHome or a custom security runner is injected
  if (kcFiles.length === 0 && !options.securityBin) {
    return null;
  }

  const targetKc = kcFiles[0] || '';
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: isolatedHome
  };
  const escapedSvc = `"${OFFICIAL_SERVICE}"`;

  for (const account of OFFICIAL_ACCOUNTS) {
    const escapedAcc = `"${account}"`;
    const cmd = targetKc
      ? `find-generic-password -s ${escapedSvc} -a ${escapedAcc} -w "${targetKc.replace(/"/g, '\\"')}"`
      : `find-generic-password -s ${escapedSvc} -a ${escapedAcc} -w`;

    try {
      // Scope security invocation to isolatedHome; never read real user keychain
      const res = await runSecurityInteractive([cmd], {
        spawn: spawnFn,
        securityBin,
        env,
        timeoutMs: 5000
      });
      if (res.code === 0 && res.stdout) {
        const secret = decodeSecurityPasswordOutput(res.stdout.replace(/\r?\n$/, ''));
        if (secret) return secret;
      }
    } catch {
      // Try next account name or fall back to file token storage scan
    }
  }
  return null;
}

function tryExtractCredentialFromFile(fsMod, filePath) {
  let raw = '';
  try {
    if (!fsMod.existsSync(filePath)) return null;
    raw = fsMod.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('go-keyring-base64:')) {
    const identity = extractEmbeddedIdentity(trimmed);
    if (identity.email) {
      return { ok: true, secret: trimmed, identity };
    }
    return null;
  }

  try {
    const parsed = JSON.parse(trimmed);
    const tokenPayload = findTokenPayloadInObject(parsed);
    if (!tokenPayload) return null;
    const identity = extractEmbeddedIdentity(tokenPayload);
    if (identity.email) {
      return {
        ok: true,
        secret: normalizeVaultSecret(tokenPayload),
        identity
      };
    }
  } catch {
    // Ignore non-JSON or unrelated files
  }
  return null;
}

/**
 * Extract the authenticated credential from `isolatedHome` purely in memory.
 */
async function extractIsolatedCredential(isolatedHome, options = {}) {
  const fsMod = options.fs || fs;

  // 1. Prefer known extensionless token files written under AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
  for (const relPath of KNOWN_ISOLATED_TOKEN_FILES) {
    const found = tryExtractCredentialFromFile(fsMod, path.join(isolatedHome, relPath));
    if (found) return found;
  }

  // 2. Fallback to any JSON token files in isolatedHome
  const jsonFiles = collectJsonFiles(fsMod, isolatedHome);
  for (const filePath of jsonFiles) {
    const found = tryExtractCredentialFromFile(fsMod, filePath);
    if (found) return found;
  }

  // 3. Legacy/mock fallback: only read from an isolated keychain file if one exists (or mock injected)
  const kcSecret = await readSecretFromIsolatedKeychain(isolatedHome, options);
  if (kcSecret) {
    const identity = extractEmbeddedIdentity(kcSecret);
    if (identity.email) {
      return {
        ok: true,
        secret: normalizeVaultSecret(kcSecret),
        identity
      };
    }
  }

  return {
    ok: false,
    code: 'ISOLATED_CREDENTIAL_MISSING',
    error: 'Isolated agy login completed, but no valid credential with email was found.'
  };
}

/**
 * Create a single-flight runner for `HOME=<isolatedHome> agy login`.
 */
function createIsolatedAgyLoginRunner(options = {}) {
  const fsMod = options.fs || fs;
  const spawnFn = options.spawn || cp.spawn;
  const tmpDir = options.tmpDir || os.tmpdir();
  const defaultTimeoutMs = options.timeoutMs || DEFAULT_LOGIN_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs || KILL_GRACE_MS;

  let activeRun = null;

  function isInProgress() {
    return Boolean(activeRun);
  }

  function terminateChild(child) {
    if (!child || child.killed) return;
    try { child.kill('SIGTERM'); } catch {}
    const killTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, killGraceMs);
    return killTimer;
  }

  function cancel() {
    if (!activeRun) {
      return { ok: false, code: 'NO_ACTIVE_ADD_ACCOUNT', error: 'No add-account login is currently in progress.' };
    }
    activeRun.cancelled = true;
    if (!activeRun.exited && activeRun.child && !activeRun.killTimer) {
      activeRun.killTimer = terminateChild(activeRun.child);
    }
    return { ok: true, code: 'ADD_ACCOUNT_CANCELLED' };
  }

  async function run(runOpts = {}) {
    if (activeRun) {
      return {
        ok: false,
        code: 'ADD_ACCOUNT_IN_PROGRESS',
        error: 'An add-account authentication flow is already in progress.'
      };
    }

    const binRes = resolveAgyBinary({
      agyBin: options.agyBin,
      pathEnv: options.pathEnv,
      homeDir: options.homeDir,
      fs: fsMod,
      skipBinaryCheck: options.skipBinaryCheck
    });
    if (!binRes.ok) {
      return binRes;
    }

    const isolatedHome = fsMod.mkdtempSync(path.join(tmpDir, 'agy-login-iso-'));
    const runState = { child: null, cancelled: false, timedOut: false, exited: false, killTimer: null };
    activeRun = runState;
    let timer = null;
    try {
      fsMod.chmodSync(isolatedHome, 0o700);
      fsMod.mkdirSync(path.join(isolatedHome, '.config'), { recursive: true, mode: 0o700 });
      fsMod.mkdirSync(path.join(isolatedHome, '.local', 'share'), { recursive: true, mode: 0o700 });
      fsMod.mkdirSync(path.join(isolatedHome, '.cache'), { recursive: true, mode: 0o700 });

      const env = buildIsolatedEnv(isolatedHome, options.baseEnv || process.env);
      const timeoutMs = runOpts.timeoutMs || defaultTimeoutMs;

      const exitResult = await new Promise((resolve) => {
        let settled = false;
        const finish = (outcome) => {
          if (settled) return;
          settled = true;
          runState.exited = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (runState.killTimer) {
            clearTimeout(runState.killTimer);
            runState.killTimer = null;
          }
          resolve(outcome);
        };

        let child;
        try {
          child = spawnFn(binRes.path, ['login'], {
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: false
          });
        } catch (err) {
          finish({ ok: false, code: 'ISOLATED_LOGIN_FAILED', exitCode: 1, spawnError: err?.code || 'SPAWN_ERROR' });
          return;
        }

        runState.child = child;

        // Drain stdout/stderr without retaining or logging any potential token strings
        child.stdout?.on('data', () => {});
        child.stderr?.on('data', () => {});

        timer = setTimeout(() => {
          if (!runState.exited) {
            runState.timedOut = true;
            if (!runState.killTimer) {
              runState.killTimer = terminateChild(child);
            }
          }
        }, timeoutMs);

        child.on('error', (err) => {
          if (err?.code === 'ENOENT') {
            finish({ ok: false, code: 'AGY_CLI_NOT_FOUND' });
          } else {
            finish({ ok: false, code: 'ISOLATED_LOGIN_FAILED', exitCode: 1 });
          }
        });

        child.on('close', (code) => {
          if (runState.cancelled) {
            finish({ ok: false, code: 'ADD_ACCOUNT_CANCELLED' });
            return;
          }
          if (runState.timedOut) {
            finish({ ok: false, code: 'ADD_ACCOUNT_TIMEOUT' });
            return;
          }
          if (code === 0) {
            finish({ ok: true });
            return;
          }
          finish({
            ok: false,
            code: 'ISOLATED_LOGIN_FAILED',
            exitCode: typeof code === 'number' ? code : 1
          });
        });
      });

      if (!exitResult.ok) {
        const errorMessages = {
          AGY_CLI_NOT_FOUND: 'agy CLI executable was not found. Install agy CLI first.',
          ADD_ACCOUNT_CANCELLED: 'Add-account authentication was cancelled.',
          ADD_ACCOUNT_TIMEOUT: 'Isolated agy login timed out.',
          ISOLATED_LOGIN_FAILED: `Isolated agy login failed (exit ${exitResult.exitCode ?? 1}).`
        };
        return {
          ok: false,
          code: exitResult.code,
          exitCode: exitResult.exitCode,
          error: errorMessages[exitResult.code] || 'Isolated agy login failed.'
        };
      }

      if (runState.cancelled) {
        return {
          ok: false,
          code: 'ADD_ACCOUNT_CANCELLED',
          error: 'Add-account authentication was cancelled.'
        };
      }
      if (runState.timedOut) {
        return {
          ok: false,
          code: 'ADD_ACCOUNT_TIMEOUT',
          error: 'Isolated agy login timed out.'
        };
      }

      const extractRes = await extractIsolatedCredential(isolatedHome, {
        fs: fsMod,
        spawn: options.securitySpawn || options.spawn,
        securityBin: options.securityBin
      });

      if (runState.cancelled) {
        return {
          ok: false,
          code: 'ADD_ACCOUNT_CANCELLED',
          error: 'Add-account authentication was cancelled.'
        };
      }
      if (runState.timedOut) {
        return {
          ok: false,
          code: 'ADD_ACCOUNT_TIMEOUT',
          error: 'Isolated agy login timed out.'
        };
      }

      return extractRes;
    } finally {
      if (activeRun === runState) {
        activeRun = null;
      }
      if (timer) clearTimeout(timer);
      if (runState.killTimer) {
        clearTimeout(runState.killTimer);
        runState.killTimer = null;
      }
      try {
        fsMod.rmSync(isolatedHome, { recursive: true, force: true });
      } catch {}
    }
  }

  return {
    isInProgress,
    run,
    cancel
  };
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
