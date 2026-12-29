'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { buildIsolatedEnv, prepareIsolatedKeychain, extractIsolatedCredential } = require('./isolated-agy-login');
const { readGuiSnapshot, getDefaultStateDbPath, getJetskiGuiAuthPaths } = require('./gui-state-store');
const { isExecutableFile, fail } = require('./shared');

const DEFAULT_GUI_LOGIN_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_STABILITY_MS = 1500;
const KILL_GRACE_MS = 1500;
const DEFAULT_APP_PATH = '/Applications/Antigravity.app';

function resolveAntigravityExecutable(options = {}) {
  const fsMod = options.fs || fs;
  const raw = typeof options.appPath === 'string' && options.appPath.trim() ? options.appPath.trim() : DEFAULT_APP_PATH;
  const execPath = raw.endsWith('.app') ? path.join(raw, 'Contents', 'MacOS', 'Antigravity') : raw;
  return options.skipBinaryCheck || isExecutableFile(fsMod, execPath)
    ? { ok: true, path: execPath }
    : fail('GUI_APP_NOT_FOUND', 'Antigravity app executable was not found.');
}

function decodeKeyringJsonBody(rawSecret) {
  const trimmed = String(rawSecret || '').trim();
  if (!trimmed) return null;
  try {
    const body = trimmed.startsWith('go-keyring-base64:')
      ? Buffer.from(trimmed.slice(18).trim(), 'base64').toString('utf8').trim()
      : trimmed;
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === 'object' ? JSON.stringify(parsed) : null;
  } catch {
    return null;
  }
}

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

  function signalChild(child, signal) {
    if (!child) return;
    if (!isMockSpawn && typeof child.pid === 'number' && child.pid > 0) {
      try { process.kill(-child.pid, signal); return; } catch {}
    }
    try { child.kill(signal); } catch {}
  }

  function terminateChild(child) {
    if (!child || child.killed) return null;
    signalChild(child, 'SIGTERM');
    const t = setTimeout(() => signalChild(child, 'SIGKILL'), killGraceMs);
    t.unref?.();
    return t;
  }

  function cancel() {
    if (!activeRun) return fail('NO_ACTIVE_ADD_ACCOUNT', 'No add-account login is currently in progress.');
    activeRun.cancelled = true;
    if (!activeRun.exited && activeRun.child && !activeRun.killTimer) activeRun.killTimer = terminateChild(activeRun.child);
    return { ok: true, code: 'ADD_ACCOUNT_CANCELLED' };
  }

  const readOpt = (fp) => { try { return fsMod.existsSync(fp) ? fsMod.readFileSync(fp, 'utf8') : null; } catch { return null; } };

  async function readIsolatedSnapshot(isolatedHome) {
    let diskSnap = null;
    try {
      const snapRes = readGuiSnapshot({ homeDir: isolatedHome, dbPath: getDefaultStateDbPath(isolatedHome), fs: fsMod });
      if (snapRes?.ok && snapRes.identity?.authenticated && snapRes.identity?.email && snapRes.snapshot) {
        diskSnap = { ok: true, snapshot: snapRes.snapshot, identity: snapRes.identity };
      }
    } catch {}

    let kcRes = null;
    if (!diskSnap || !diskSnap.snapshot.files?.jetskiUnified) {
      try {
        const res = await extractIsolatedCredential(isolatedHome, {
          fs: fsMod,
          spawn: options.securitySpawn || (!isMockSpawn ? cp.spawn : undefined),
          securityBin: options.securityBin
        });
        if (res?.ok && res.identity?.email && res.secret) kcRes = res;
      } catch {}
    }

    if (diskSnap) {
      let unifiedSecret = null;
      if (kcRes?.secret) {
        try {
          const decoded = decodeKeyringJsonBody(kcRes.secret);
          if (decoded && JSON.parse(decoded)?.unified === true) unifiedSecret = kcRes.secret;
        } catch {}
      }
      return { ok: true, identity: diskSnap.identity, snapshot: unifiedSecret ? { ...diskSnap.snapshot, keychainUnifiedSecret: unifiedSecret } : diskSnap.snapshot };
    }

    if (!kcRes) return null;
    const paths = getJetskiGuiAuthPaths({ homeDir: isolatedHome });
    return {
      ok: true,
      identity: { authenticated: true, email: kcRes.identity.email, name: null, tier: null, hasAuthToken: true },
      snapshot: {
        version: 2,
        kind: 'antigravity-gui-snapshot-v2',
        keychainUnifiedSecret: kcRes.secret,
        files: {
          jetskiUnified: decodeKeyringJsonBody(kcRes.secret),
          antigravityOauth: readOpt(paths.antigravityOauth),
          googleAccounts: readOpt(paths.googleAccounts) || JSON.stringify({ active: kcRes.identity.email, old: [] }),
          credentialUserScope: readOpt(paths.credentialUserScope)
        }
      }
    };
  }

  async function run(runOpts = {}) {
    if (activeRun) return fail('ADD_ACCOUNT_IN_PROGRESS', 'An add-account authentication flow is already in progress.');
    const binRes = resolveAntigravityExecutable({ appPath: runOpts.appPath || options.appPath, fs: fsMod, skipBinaryCheck: options.skipBinaryCheck });
    if (!binRes.ok) return binRes;

    const isolatedHome = fsMod.mkdtempSync(path.join(tmpDir, 'agy-gui-login-iso-'));
    const runState = { child: null, cancelled: false, timedOut: false, exited: false, killTimer: null };
    activeRun = runState;
    let pollTimer = null;
    let timeoutTimer = null;
    let resolveChildExit = () => {};
    const childExitPromise = new Promise((resolve) => { resolveChildExit = () => resolve(undefined); });
    const markChildExited = () => {
      runState.exited = true;
      if (runState.killTimer) { clearTimeout(runState.killTimer); runState.killTimer = null; }
      resolveChildExit();
    };

    try {
      const userDataDir = path.join(isolatedHome, 'userdata');
      fsMod.chmodSync(isolatedHome, 0o700);
      for (const dir of [userDataDir, '.gemini', '.config', '.local/share', '.cache', 'Library/Application Support/Antigravity']) {
        fsMod.mkdirSync(dir === userDataDir ? dir : path.join(isolatedHome, ...dir.split('/')), { recursive: true, mode: 0o700 });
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

      const outcome = await new Promise((resolve) => {
        let settled = false;
        let firstAuthAt = 0;
        let prevSnapKey = null;
        let polling = false;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
          if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
          resolve(result);
        };
        let child;
        try {
          child = spawnFn(binRes.path, [`--user-data-dir=${userDataDir}`, '--no-first-run', '--use-mock-keychain'], { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (err) {
          markChildExited();
          return finish(fail('GUI_APP_NOT_FOUND', err?.message || 'Failed to launch isolated Antigravity window.'));
        }
        runState.child = child;
        child.stdout?.on('data', () => {});
        child.stderr?.on('data', () => {});

        pollTimer = setInterval(async () => {
          if (polling || settled || runState.cancelled || runState.timedOut) return;
          polling = true;
          try {
            const ready = await readIsolatedSnapshot(isolatedHome);
            if (!ready || settled || runState.cancelled || runState.timedOut) {
              if (!ready) { firstAuthAt = 0; prevSnapKey = null; }
              return;
            }
            const snapKey = JSON.stringify(ready.snapshot);
            const complete = Boolean((ready.snapshot.files?.jetskiUnified && ready.snapshot.files?.antigravityOauth) || (ready.snapshot.keychainUnifiedSecret && ready.snapshot.files?.credentialUserScope));
            const now = Date.now();
            if (!firstAuthAt) { firstAuthAt = now; prevSnapKey = snapKey; return; }
            const elapsed = now - firstAuthAt;
            if ((complete && (snapKey === prevSnapKey || elapsed >= stabilityMs)) || elapsed >= stabilityMs * 2) {
              if (!runState.exited && !runState.killTimer) runState.killTimer = terminateChild(child);
              finish(ready);
              return;
            }
            prevSnapKey = snapKey;
          } finally { polling = false; }
        }, pollIntervalMs);

        timeoutTimer = setTimeout(() => {
          if (settled) return;
          runState.timedOut = true;
          if (!runState.exited && !runState.killTimer) runState.killTimer = terminateChild(child);
          finish(fail('ADD_ACCOUNT_TIMEOUT', 'Isolated GUI login timed out.'));
        }, timeoutMs);

        child.on('error', (err) => { markChildExited(); finish(fail(err?.code === 'ENOENT' ? 'GUI_APP_NOT_FOUND' : 'UNKNOWN', err?.message || 'Failed to launch isolated Antigravity window.')); });
        child.on('close', async () => {
          markChildExited();
          if (settled) return;
          if (runState.cancelled) return finish(fail('ADD_ACCOUNT_CANCELLED', 'Add-account authentication was cancelled.'));
          if (runState.timedOut) return finish(fail('ADD_ACCOUNT_TIMEOUT', 'Isolated GUI login timed out.'));
          finish((await readIsolatedSnapshot(isolatedHome)) || fail('ADD_ACCOUNT_CANCELLED', 'Isolated GUI login window was closed before sign-in completed.'));
        });
      });

      if (runState.cancelled) return fail('ADD_ACCOUNT_CANCELLED', 'Add-account authentication was cancelled.');
      if (runState.timedOut) return fail('ADD_ACCOUNT_TIMEOUT', 'Isolated GUI login timed out.');
      return outcome;
    } finally {
      if (pollTimer) clearInterval(pollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (runState.child && !runState.exited) {
        if (!runState.killTimer) runState.killTimer = terminateChild(runState.child);
        let cleanupWaitTimer = null;
        await Promise.race([
          childExitPromise,
          new Promise((resolve) => {
            cleanupWaitTimer = setTimeout(resolve, killGraceMs + 500);
            cleanupWaitTimer.unref?.();
          })
        ]);
        if (cleanupWaitTimer) clearTimeout(cleanupWaitTimer);
      }
      if (runState.killTimer) { clearTimeout(runState.killTimer); runState.killTimer = null; }
      if (activeRun === runState) activeRun = null;
      try { fsMod.rmSync(isolatedHome, { recursive: true, force: true }); } catch {}
    }
  }

  return { isInProgress: () => Boolean(activeRun), run, cancel };
}

module.exports = {
  resolveAntigravityExecutable,
  createIsolatedGuiLoginRunner,
  DEFAULT_GUI_LOGIN_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_STABILITY_MS
};
