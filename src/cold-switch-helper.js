'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { createKeychainAdapter } = require('./keychain');
const { getDefaultStateDbPath, writeGuiSnapshot, clearGuiAuth } = require('./gui-state-store');
const { listProcessesSync, fail } = require('./shared');

const STRIP_ENV_PREFIXES = ['NODE_', 'ELECTRON_', 'DYLD_', 'LD_'];
const STRIP_ENV_EXACT = new Set(['BASH_ENV', 'ENV', 'ZDOTDIR', 'IFS', 'PYTHONPATH', 'PYTHONSTARTUP']);
const ONBOARDING_ALLOWED_KEYS = new Set(['onboardingCompleted', 'hasCompletedOnboarding', 'welcomeDismissed', 'tourVersion']);
const GUI_ISOLATION_ENV = Object.freeze({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' });

function buildCleanLaunchEnv(baseEnv = process.env) {
  /** @type {Record<string, string>} */
  const clean = {};
  for (const [key, val] of Object.entries(baseEnv || {})) {
    if (val === undefined) continue;
    const upper = key.toUpperCase();
    if (!STRIP_ENV_EXACT.has(upper) && !STRIP_ENV_PREFIXES.some((p) => upper.startsWith(p))) clean[key] = val;
  }
  return clean;
}

function isAntigravityRuntimeProcess(proc, selfPid = process.pid) {
  if (!proc || !Number.isFinite(proc.pid) || proc.pid === selfPid) return false;
  const text = `${proc.comm || ''} ${proc.args || ''}`;
  if (text.includes('cold-switch-helper.js')) return false;
  return /Antigravity\.app\/Contents\//i.test(text) ||
    /(?:^|\/)Antigravity(?:\s|$)/i.test(proc.comm || '') ||
    /(?:^|\/)language_server(?:_|$|\s)/i.test(text) ||
    /antigravity-sidecar/i.test(text);
}

async function stopAndWaitForZeroProcesses(options = {}) {
  const listProcesses = options.listProcesses || listProcessesSync;
  const killProcess = options.killProcess || ((pid, sig) => process.kill(pid, sig));
  const sleep = options.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15000;
  const pollMs = Number.isFinite(options.pollMs) ? options.pollMs : 250;
  const selfPid = options.selfPid || process.pid;

  const findActive = () => listProcesses().filter((p) => isAntigravityRuntimeProcess(p, selfPid));
  let active = findActive();
  const signaledPids = [];
  for (const proc of active) {
    try { killProcess(proc.pid, 'SIGTERM'); signaledPids.push(proc.pid); } catch {}
  }

  const deadline = Date.now() + timeoutMs;
  while (active.length > 0 && Date.now() < deadline) {
    await sleep(pollMs);
    active = findActive();
  }
  if (active.length > 0) {
    return fail('PROCESS_EXIT_TIMEOUT', `Timed out waiting for ${active.length} Antigravity process(es) to exit`, {
      remainingCount: active.length,
      signaledPids,
      remainingPids: active.map((p) => p.pid)
    });
  }
  return { ok: true, signaledPids, remainingPids: [] };
}

function safeUnlink(fsMod, targetPath) {
  try {
    if (fsMod.existsSync(targetPath)) { fsMod.rmSync(targetPath, { recursive: true, force: true }); return true; }
  } catch {}
  return false;
}

function sanitizeOnboardingPayload(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return {};
  const out = {};
  for (const key of ONBOARDING_ALLOWED_KEYS) {
    if (Object.prototype.hasOwnProperty.call(rawObj, key)) out[key] = rawObj[key];
  }
  return out;
}

function backupAndCleanAccountFiles(options = {}) {
  const fsMod = options.fs || fs;
  const homeDir = options.homeDir || os.homedir();
  const appSupportDir = options.appSupportDir || path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
  const geminiDir = options.geminiDir || path.join(homeDir, '.gemini');
  const onboardingDir = options.onboardingDir || null;
  const preserveOnboarding = options.preserveOnboarding !== false;
  const onboardingFile = path.join(appSupportDir, 'User', 'globalStorage', 'onboarding-state.json');

  if (preserveOnboarding && onboardingDir && options.fromAccountId && fsMod.existsSync(onboardingFile)) {
    try {
      const sanitized = sanitizeOnboardingPayload(JSON.parse(fsMod.readFileSync(onboardingFile, 'utf8')));
      fsMod.mkdirSync(onboardingDir, { recursive: true });
      fsMod.writeFileSync(path.join(onboardingDir, `${options.fromAccountId}.json`), JSON.stringify(sanitized, null, 2), 'utf8');
    } catch {}
  }

  const targets = [
    ...['SingletonLock', 'SingletonSocket', 'SingletonCookie'].map((n) => path.join(appSupportDir, n)),
    path.join(geminiDir, 'antigravity', 'credential-user-scope'),
    path.join(geminiDir, 'antigravity', 'credential-user-scope.json'),
    path.join(geminiDir, 'jetski-standalone-oauth-token'),
    path.join(appSupportDir, 'CachedMendelFlags.json'),
    path.join(appSupportDir, 'mendel-cache.json')
  ];
  const cleaned = targets.filter((p) => safeUnlink(fsMod, p));
  const preserved = [
    path.join(appSupportDir, 'installation_id'),
    path.join(geminiDir, 'antigravity', 'installation_id'),
    path.join(geminiDir, 'antigravity', 'conversations'),
    path.join(geminiDir, 'antigravity', 'brain')
  ].filter((p) => fsMod.existsSync(p));

  if (preserveOnboarding && onboardingDir && options.toAccountId) {
    const savedPath = path.join(onboardingDir, `${options.toAccountId}.json`);
    if (fsMod.existsSync(savedPath)) {
      try {
        const saved = sanitizeOnboardingPayload(JSON.parse(fsMod.readFileSync(savedPath, 'utf8')));
        fsMod.mkdirSync(path.dirname(onboardingFile), { recursive: true });
        fsMod.writeFileSync(onboardingFile, JSON.stringify(saved, null, 2), 'utf8');
      } catch {}
    }
  }
  return { cleaned, preserved };
}

function defaultRelaunch({
  launcherCommand,
  appPath,
  cleanEnv,
  forceFileTokenStorage = false,
  spawn = cp.spawn,
  platform = process.platform
}) {
  const cmd = typeof launcherCommand === 'string' ? launcherCommand.trim() : '';
  const targetApp = appPath || '/Applications/Antigravity.app';
  const launchEnv = forceFileTokenStorage ? { ...cleanEnv, ...GUI_ISOLATION_ENV } : cleanEnv;
  // On macOS, bare `agy-daddy` prints status without launching the GUI, and `open -a`
  // ignores inherited env unless `--env` is passed explicitly.
  if (platform === 'darwin' && (!cmd || (forceFileTokenStorage && cmd === 'agy-daddy'))) {
    const openArgs = [];
    if (forceFileTokenStorage) openArgs.push('--env', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1');
    openArgs.push('-a', targetApp);
    if (cmd === 'agy-daddy') openArgs.push('--args', '--remote-debugging-port=0');
    const child = spawn('open', openArgs, { detached: true, stdio: 'ignore', env: launchEnv });
    child?.unref?.();
    return { ok: true, method: 'open', appPath: targetApp, args: openArgs };
  }
  const hasLauncher = Boolean(cmd);
  const parts = hasLauncher ? cmd.split(/\s+/) : [];
  const bin = hasLauncher ? parts[0] : 'open';
  const args = hasLauncher ? parts.slice(1) : ['-a', targetApp];
  const child = spawn(bin, args, { detached: true, stdio: 'ignore', env: launchEnv });
  child?.unref?.();
  return hasLauncher
    ? { ok: true, method: 'launcher', command: cmd }
    : { ok: true, method: 'open', appPath: targetApp };
}

async function runColdSwitch(job, deps = {}) {
  const fsMod = deps.fs || fs;
  const keychain = deps.keychain || createKeychainAdapter();
  const relaunch = deps.relaunch || defaultRelaunch;
  const steps = [];

  const finalize = (payload) => {
    const out = { mode: job.mode, ...payload, steps, finishedAt: new Date().toISOString() };
    if (job.resultFile) {
      try {
        fsMod.mkdirSync(path.dirname(job.resultFile), { recursive: true });
        fsMod.writeFileSync(job.resultFile, JSON.stringify(out, null, 2), 'utf8');
      } catch {}
    }
    return out;
  };

  if (!keychain.supported) {
    return finalize({ ok: false, code: 'KEYCHAIN_UNSUPPORTED_PLATFORM', error: 'System keychain is not supported on this platform.' });
  }

  const stopRes = job.skipStop
    ? { ok: true, signaledPids: [] }
    : await stopAndWaitForZeroProcesses({ listProcesses: deps.listProcesses, killProcess: deps.killProcess, sleep: deps.sleep, timeoutMs: job.timeoutMs || 15000, pollMs: deps.pollMs || 250 });
  steps.push({ step: 'stop-processes', ok: stopRes.ok, ...(job.skipStop ? { skipped: true } : {}), signaledCount: stopRes.signaledPids.length });
  if (!stopRes.ok) return finalize({ ok: false, code: stopRes.code, remainingCount: stopRes.remainingCount, fromAccountId: job.fromAccountId || null, toAccountId: job.toAccountId || null, error: stopRes.error });

  const fsRes = backupAndCleanAccountFiles({ fs: fsMod, homeDir: job.homeDir, appSupportDir: job.appSupportDir, geminiDir: job.geminiDir, onboardingDir: job.onboardingDir, preserveOnboarding: job.preserveOnboarding !== false, fromAccountId: job.fromAccountId, toAccountId: job.toAccountId });
  steps.push({ step: 'clean-and-preserve', ok: true, cleanedCount: fsRes.cleaned.length, preservedCount: fsRes.preserved.length });

  let rolledBack = false;
  const guiOpts = () => ({ dbPath: job.dbPath || getDefaultStateDbPath(job.homeDir), homeDir: job.homeDir, geminiDir: job.geminiDir, appSupportDir: job.appSupportDir, fs: fsMod, preserveOnboarding: job.preserveOnboarding !== false, runSqlite: deps.runSqlite });

  if (job.mode === 'gui-add-new') {
    const clearRes = clearGuiAuth(guiOpts());
    steps.push({ step: 'clear-gui-auth', ok: clearRes.ok });
    if (!clearRes.ok) return finalize({ ok: false, code: clearRes.code || 'GUI_CLEAR_FAILED', error: clearRes.error || 'Failed to clear GUI auth state for new login' });
  } else if (job.mode === 'gui-switch') {
    const readRes = await keychain.readGuiVaultSlot({ slotId: job.toSlotId });
    let snapshot = null;
    if (readRes.ok) { try { snapshot = JSON.parse(readRes.secret); } catch {} }
    // Keep GUI and CLI credential pools strictly decoupled: never write to CLI's
    // `gemini / antigravity-unified` keychain slot during a GUI switch.
    const writeRes = readRes.ok && snapshot
      ? writeGuiSnapshot(snapshot, guiOpts())
      : fail(readRes.ok ? 'INVALID_GUI_SNAPSHOT' : (readRes.code || 'KEYCHAIN_ITEM_NOT_FOUND'), readRes.ok ? 'Invalid GUI snapshot JSON in keychain' : (readRes.error || 'Failed to read GUI snapshot'));
    steps.push({ step: 'swap-gui-db', ok: writeRes.ok });
    if (!writeRes.ok) {
      if (job.fromSlotId) {
        const prevRead = await keychain.readGuiVaultSlot({ slotId: job.fromSlotId }).catch(() => ({ ok: false }));
        if (prevRead?.ok) {
          try { rolledBack = Boolean(writeGuiSnapshot(JSON.parse(prevRead.secret), guiOpts())?.ok); } catch {}
          steps.push({ step: 'rollback-gui-db', ok: rolledBack });
        }
      }
      return finalize({ ok: false, code: writeRes.code || 'GUI_SWAP_FAILED', fromAccountId: job.fromAccountId || null, toAccountId: job.toAccountId || null, rolledBack, error: writeRes.error || 'Failed to restore target GUI account into state.vscdb' });
    }
  } else if (job.mode === 'add-new') {
    const delRes = await keychain.deleteOfficialSlot();
    steps.push({ step: 'clear-official-slot', ok: delRes.ok });
    if (!delRes.ok) return finalize({ ok: false, code: delRes.code || 'KEYCHAIN_CLEAR_FAILED', error: delRes.error || 'Failed to clear active keychain slot for new login' });
  } else {
    const swapRes = await keychain.restoreVaultToOfficial({ slotId: job.toSlotId });
    steps.push({ step: 'swap-keychain', ok: swapRes.ok });
    if (!swapRes.ok) {
      if (job.fromSlotId) {
        rolledBack = Boolean((await keychain.restoreVaultToOfficial({ slotId: job.fromSlotId }).catch(() => ({ ok: false })))?.ok);
        steps.push({ step: 'rollback-keychain', ok: rolledBack });
      }
      return finalize({ ok: false, code: swapRes.code || 'KEYCHAIN_SWAP_FAILED', fromAccountId: job.fromAccountId || null, toAccountId: job.toAccountId || null, rolledBack, error: swapRes.error || 'Failed to restore target account from Vault keychain' });
    }
  }

  let relaunchRes;
  if (job.skipRelaunch) {
    relaunchRes = { ok: true, method: 'skipped' };
    steps.push({ step: 'relaunch', ok: true, skipped: true, method: 'skipped' });
  } else {
    const isGuiMode = job.mode === 'gui-switch' || job.mode === 'gui-add-new';
    const cleanEnv = buildCleanLaunchEnv(deps.env || process.env);
    if (isGuiMode) Object.assign(cleanEnv, GUI_ISOLATION_ENV);
    try {
      relaunchRes = await relaunch({ launcherCommand: job.launcherCommand, appPath: job.appPath, cleanEnv, forceFileTokenStorage: isGuiMode });
      steps.push({ step: 'relaunch', ok: Boolean(relaunchRes?.ok), method: relaunchRes?.method || 'unknown' });
    } catch (err) {
      relaunchRes = { ok: false, error: err?.message || String(err) };
      steps.push({ step: 'relaunch', ok: false, error: relaunchRes.error });
    }
  }

  return finalize({
    ok: Boolean(relaunchRes?.ok),
    code: relaunchRes?.ok ? 'COLD_SWITCH_OK' : 'RELAUNCH_FAILED',
    fromAccountId: job.fromAccountId || null,
    toAccountId: job.toAccountId || null,
    rolledBack,
    error: relaunchRes?.ok ? null : relaunchRes?.error || 'Relaunch failed'
  });
}

if (require.main === module) {
  const idx = process.argv.indexOf('--job-file');
  const jobFile = idx >= 0 ? process.argv[idx + 1] : null;
  if (!jobFile) process.exit(1);
  let job;
  try { job = JSON.parse(fs.readFileSync(jobFile, 'utf8')); safeUnlink(fs, jobFile); } catch { process.exit(1); }
  runColdSwitch(job).then((res) => process.exit(res.ok ? 0 : 1)).catch(() => process.exit(1));
}

module.exports = { GUI_ISOLATION_ENV, buildCleanLaunchEnv, isAntigravityRuntimeProcess, stopAndWaitForZeroProcesses, backupAndCleanAccountFiles, defaultRelaunch, runColdSwitch };
