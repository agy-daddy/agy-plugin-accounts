'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { buildIsolatedEnv, extractIsolatedCredential } = require('./isolated-agy-login');
const { readGuiSnapshot, getDefaultStateDbPath, getJetskiGuiAuthPaths } = require('./gui-state-store');

const DEFAULT_GUI_LOGIN_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_STABILITY_MS = 1500;
const KILL_GRACE_MS = 1500;
const DEFAULT_APP_PATH = '/Applications/Antigravity.app';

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
 * Resolve the Antigravity desktop executable from a `.app` bundle path or direct binary path.
 */
function resolveAntigravityExecutable(options = {}) {
  const fsMod = options.fs || fs;
  const rawAppPath =
    typeof options.appPath === 'string' && options.appPath.trim()
      ? options.appPath.trim()
      : DEFAULT_APP_PATH;

  const execPath = rawAppPath.endsWith('.app')
    ? path.join(rawAppPath, 'Contents', 'MacOS', 'Antigravity')
    : rawAppPath;

  if (options.skipBinaryCheck || isExecutableFile(fsMod, execPath)) {
    return { ok: true, path: execPath };
  }

  return {
    ok: false,
    code: 'GUI_APP_NOT_FOUND',
    error: 'Antigravity app executable was not found.'
  };
}

/**
 * Create a single-flight runner that launches an isolated Antigravity GUI window
 * (`HOME=<isolatedHome>` + `--user-data-dir=<isolatedHome>/userdata`) so users can
 * sign in to a second GUI account without quitting the running primary App.
 */
function createIsolatedGuiLoginRunner(options = {}) {
  const fsMod = options.fs || fs;
  const spawnFn = options.spawn || cp.spawn;
  const isMockSpawn = Boolean(options.spawn);
  const tmpDir = options.tmpDir || os.tmpdir();
  const defaultTimeoutMs = options.timeoutMs || DEFAULT_GUI_LOGIN_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS;
  const stabilityMs = options.stabilityMs || DEFAULT_STABILITY_MS;
  const killGraceMs = options.killGraceMs || KILL_GRACE_MS;

  let activeRun = null;

  function isInProgress() {
    return Boolean(activeRun);
  }

  function signalChild(child, signal) {
    if (!child) return;
    if (!isMockSpawn && typeof child.pid === 'number' && child.pid > 0) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        // Fallback to direct child signal
      }
    }
    try {
      child.kill(signal);
    } catch {}
  }

  function terminateChild(child) {
    if (!child || child.killed) return null;
    signalChild(child, 'SIGTERM');
    const killTimer = setTimeout(() => {
      signalChild(child, 'SIGKILL');
    }, killGraceMs);
    killTimer.unref?.();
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

  function decodeKeyringJsonBody(rawSecret) {
    const trimmed = String(rawSecret || '').trim();
    const prefix = 'go-keyring-base64:';
    if (!trimmed) return null;
    try {
      const body = trimmed.startsWith(prefix)
        ? Buffer.from(trimmed.slice(prefix.length).trim(), 'base64').toString('utf8').trim()
        : trimmed;
      const parsed = JSON.parse(body);
      return parsed && typeof parsed === 'object' ? JSON.stringify(parsed) : null;
    } catch {
      return null;
    }
  }

  function readOptionalFile(filePath) {
    try {
      if (fsMod.existsSync(filePath)) {
        return fsMod.readFileSync(filePath, 'utf8');
      }
    } catch {}
    return null;
  }

  async function readIsolatedSnapshot(isolatedHome) {
    let diskSnap = null;
    try {
      const snapRes = readGuiSnapshot({
        homeDir: isolatedHome,
        dbPath: getDefaultStateDbPath(isolatedHome),
        fs: fsMod
      });
      if (
        snapRes?.ok &&
        snapRes.identity?.authenticated &&
        snapRes.identity?.email &&
        snapRes.snapshot
      ) {
        diskSnap = {
          ok: true,
          snapshot: snapRes.snapshot,
          identity: snapRes.identity
        };
      }
    } catch {
      // Ignore transient partial-write read errors while Antigravity writes files
    }

    let kcRes = null;
    const shouldCheckIsolatedFallback = !diskSnap || !diskSnap.snapshot.files?.jetskiUnified;
    if (shouldCheckIsolatedFallback) {
      try {
        const res = await extractIsolatedCredential(isolatedHome, {
          fs: fsMod,
          spawn: options.securitySpawn || (!isMockSpawn ? cp.spawn : undefined),
          securityBin: options.securityBin
        });
        if (res?.ok && res.identity?.email && res.secret) {
          kcRes = res;
        }
      } catch {}
    }

    if (diskSnap) {
      let unifiedSecret = null;
      if (kcRes?.secret) {
        const decoded = decodeKeyringJsonBody(kcRes.secret);
        try {
          const parsed = decoded ? JSON.parse(decoded) : null;
          if (parsed?.unified === true) {
            unifiedSecret = kcRes.secret;
          }
        } catch {}
      }
      return {
        ok: true,
        identity: diskSnap.identity,
        snapshot: unifiedSecret ? { ...diskSnap.snapshot, keychainUnifiedSecret: unifiedSecret } : diskSnap.snapshot
      };
    }

    if (kcRes) {
      const paths = getJetskiGuiAuthPaths({ homeDir: isolatedHome });
      const jetskiUnified = decodeKeyringJsonBody(kcRes.secret);
      const antigravityOauth = readOptionalFile(paths.antigravityOauth);
      const googleAccounts =
        readOptionalFile(paths.googleAccounts) ||
        JSON.stringify({ active: kcRes.identity.email, old: [] });
      const credentialUserScope = readOptionalFile(paths.credentialUserScope);

      return {
        ok: true,
        identity: {
          authenticated: true,
          email: kcRes.identity.email,
          name: null,
          tier: null,
          hasAuthToken: true
        },
        snapshot: {
          version: 2,
          kind: 'antigravity-gui-snapshot-v2',
          keychainUnifiedSecret: kcRes.secret,
          files: {
            jetskiUnified,
            antigravityOauth,
            googleAccounts,
            credentialUserScope
          }
        }
      };
    }

    return null;
  }

  async function run(runOpts = {}) {
    if (activeRun) {
      return {
        ok: false,
        code: 'ADD_ACCOUNT_IN_PROGRESS',
        error: 'An add-account authentication flow is already in progress.'
      };
    }

    const binRes = resolveAntigravityExecutable({
      appPath: runOpts.appPath || options.appPath,
      fs: fsMod,
      skipBinaryCheck: options.skipBinaryCheck
    });
    if (!binRes.ok) {
      return binRes;
    }

    const isolatedHome = fsMod.mkdtempSync(path.join(tmpDir, 'agy-gui-login-iso-'));
    const runState = {
      child: null,
      cancelled: false,
      timedOut: false,
      exited: false,
      killTimer: null
    };
    activeRun = runState;
    let pollTimer = null;
    let timeoutTimer = null;

    try {
      const userDataDir = path.join(isolatedHome, 'userdata');
      fsMod.chmodSync(isolatedHome, 0o700);
      fsMod.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
      fsMod.mkdirSync(path.join(isolatedHome, '.gemini'), { recursive: true, mode: 0o700 });
      fsMod.mkdirSync(path.join(isolatedHome, '.config'), { recursive: true, mode: 0o700 });
      fsMod.mkdirSync(path.join(isolatedHome, '.local', 'share'), { recursive: true, mode: 0o700 });
      fsMod.mkdirSync(path.join(isolatedHome, '.cache'), { recursive: true, mode: 0o700 });
      fsMod.mkdirSync(path.join(isolatedHome, 'Library', 'Application Support', 'Antigravity'), {
        recursive: true,
        mode: 0o700
      });

      const env = buildIsolatedEnv(isolatedHome, options.baseEnv || process.env);
      const timeoutMs = runOpts.timeoutMs || defaultTimeoutMs;

      const outcome = await new Promise((resolve) => {
        let settled = false;
        let firstAuthAt = 0;
        let prevSnapKey = null;

        const clearTimers = () => {
          if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
          }
          if (timeoutTimer) {
            clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }
          if (runState.killTimer) {
            clearTimeout(runState.killTimer);
            runState.killTimer = null;
          }
        };

        const finish = (result) => {
          if (settled) return;
          settled = true;
          clearTimers();
          resolve(result);
        };

        let child;
        try {
          child = spawnFn(
            binRes.path,
            [`--user-data-dir=${userDataDir}`, '--no-first-run', '--use-mock-keychain'],
            {
              env,
              detached: true,
              stdio: ['ignore', 'pipe', 'pipe']
            }
          );
        } catch (err) {
          runState.exited = true;
          finish({
            ok: false,
            code: 'GUI_APP_NOT_FOUND',
            error: err?.message || 'Failed to launch isolated Antigravity window.'
          });
          return;
        }

        runState.child = child;
        child.stdout?.on('data', () => {});
        child.stderr?.on('data', () => {});

        let polling = false;
        pollTimer = setInterval(async () => {
          if (polling || settled || runState.cancelled || runState.timedOut) return;
          polling = true;
          try {
            const ready = await readIsolatedSnapshot(isolatedHome);
            if (!ready || settled || runState.cancelled || runState.timedOut) {
              if (!ready) {
                firstAuthAt = 0;
                prevSnapKey = null;
              }
              return;
            }
            const snapKey = JSON.stringify(ready.snapshot);
            const hasCompleteAuth = Boolean(
              (ready.snapshot.files?.jetskiUnified && ready.snapshot.files?.antigravityOauth) ||
              (ready.snapshot.keychainUnifiedSecret && ready.snapshot.files?.credentialUserScope)
            );
            const now = Date.now();
            if (!firstAuthAt) {
              firstAuthAt = now;
              prevSnapKey = snapKey;
              return;
            }
            const elapsed = now - firstAuthAt;
            if ((hasCompleteAuth && (snapKey === prevSnapKey || elapsed >= stabilityMs)) || elapsed >= stabilityMs * 2) {
              if (!runState.exited && !runState.killTimer) {
                runState.killTimer = terminateChild(child);
              }
              finish(ready);
              return;
            }
            prevSnapKey = snapKey;
          } finally {
            polling = false;
          }
        }, pollIntervalMs);

        timeoutTimer = setTimeout(() => {
          if (!settled) {
            runState.timedOut = true;
            if (!runState.exited && !runState.killTimer) {
              runState.killTimer = terminateChild(child);
            }
            finish({
              ok: false,
              code: 'ADD_ACCOUNT_TIMEOUT',
              error: 'Isolated GUI login timed out.'
            });
          }
        }, timeoutMs);

        child.on('error', (err) => {
          runState.exited = true;
          finish({
            ok: false,
            code: err?.code === 'ENOENT' ? 'GUI_APP_NOT_FOUND' : 'UNKNOWN',
            error: err?.message || 'Failed to launch isolated Antigravity window.'
          });
        });

        child.on('close', async () => {
          runState.exited = true;
          if (settled) return;
          if (runState.cancelled) {
            finish({
              ok: false,
              code: 'ADD_ACCOUNT_CANCELLED',
              error: 'Add-account authentication was cancelled.'
            });
            return;
          }
          if (runState.timedOut) {
            finish({
              ok: false,
              code: 'ADD_ACCOUNT_TIMEOUT',
              error: 'Isolated GUI login timed out.'
            });
            return;
          }
          const finalSnap = await readIsolatedSnapshot(isolatedHome);
          if (finalSnap) {
            finish(finalSnap);
            return;
          }
          finish({
            ok: false,
            code: 'ADD_ACCOUNT_CANCELLED',
            error: 'Isolated GUI login window was closed before sign-in completed.'
          });
        });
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
          error: 'Isolated GUI login timed out.'
        };
      }
      return outcome;
    } finally {
      if (pollTimer) clearInterval(pollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (runState.child && !runState.exited && !runState.killTimer) {
        runState.killTimer = terminateChild(runState.child);
      }
      if (runState.killTimer) {
        clearTimeout(runState.killTimer);
        runState.killTimer = null;
      }
      if (activeRun === runState) {
        activeRun = null;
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
  resolveAntigravityExecutable,
  createIsolatedGuiLoginRunner,
  DEFAULT_GUI_LOGIN_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_STABILITY_MS
};
