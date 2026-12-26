'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { createKeychainAdapter } = require('./keychain');
const {
  getDefaultStateDbPath,
  writeGuiSnapshot,
  clearGuiAuth
} = require('./gui-state-store');

const STRIP_ENV_PREFIXES = ['NODE_', 'ELECTRON_', 'DYLD_', 'LD_'];
const STRIP_ENV_EXACT = new Set([
  'BASH_ENV',
  'ENV',
  'ZDOTDIR',
  'IFS',
  'PYTHONPATH',
  'PYTHONSTARTUP'
]);

const ONBOARDING_ALLOWED_KEYS = new Set([
  'onboardingCompleted',
  'hasCompletedOnboarding',
  'welcomeDismissed',
  'tourVersion'
]);

function buildCleanLaunchEnv(baseEnv = process.env) {
  const clean = {};
  for (const [key, val] of Object.entries(baseEnv || {})) {
    if (val === undefined) continue;
    const upper = key.toUpperCase();
    if (STRIP_ENV_EXACT.has(upper)) continue;
    if (STRIP_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    clean[key] = val;
  }
  return clean;
}

function defaultListProcesses() {
  const res = cp.spawnSync('ps', ['-axo', 'pid=,comm=,args='], {
    encoding: 'utf8',
    timeout: 5000
  });
  if (res.status !== 0 || !res.stdout) return [];
  const items = [];
  for (const rawLine of res.stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(\S+)\s*(.*)$/);
    if (!match) continue;
    items.push({
      pid: Number(match[1]),
      comm: match[2],
      args: match[3] || ''
    });
  }
  return items;
}

function isAntigravityRuntimeProcess(proc, selfPid = process.pid) {
  if (!proc || !Number.isFinite(proc.pid) || proc.pid === selfPid) return false;
  const text = `${proc.comm || ''} ${proc.args || ''}`;
  if (text.includes('cold-switch-helper.js')) return false;
  return (
    /Antigravity\.app\/Contents\//i.test(text) ||
    /(?:^|\/)Antigravity(?:\s|$)/i.test(proc.comm || '') ||
    /(?:^|\/)language_server(?:_|$|\s)/i.test(text) ||
    /antigravity-sidecar/i.test(text)
  );
}

async function stopAndWaitForZeroProcesses(options = {}) {
  const listProcesses = options.listProcesses || defaultListProcesses;
  const killProcess = options.killProcess || ((pid, sig) => process.kill(pid, sig));
  const sleep = options.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15000;
  const pollMs = Number.isFinite(options.pollMs) ? options.pollMs : 250;
  const selfPid = options.selfPid || process.pid;

  let active = listProcesses().filter((p) => isAntigravityRuntimeProcess(p, selfPid));
  const signaledPids = [];

  for (const proc of active) {
    try {
      killProcess(proc.pid, 'SIGTERM');
      signaledPids.push(proc.pid);
    } catch {
      // Process may have already exited
    }
  }

  const deadline = Date.now() + timeoutMs;
  while (active.length > 0 && Date.now() < deadline) {
    await sleep(pollMs);
    active = listProcesses().filter((p) => isAntigravityRuntimeProcess(p, selfPid));
  }

  if (active.length > 0) {
    return {
      ok: false,
      code: 'PROCESS_EXIT_TIMEOUT',
      remainingCount: active.length,
      signaledPids,
      remainingPids: active.map((p) => p.pid),
      error: `Timed out waiting for ${active.length} Antigravity process(es) to exit`
    };
  }

  return {
    ok: true,
    signaledPids,
    remainingPids: []
  };
}

function safeUnlink(fsMod, targetPath) {
  try {
    if (fsMod.existsSync(targetPath)) {
      fsMod.rmSync(targetPath, { recursive: true, force: true });
      return true;
    }
  } catch {
    // Ignore missing/already removed
  }
  return false;
}

function sanitizeOnboardingPayload(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return {};
  const out = {};
  for (const key of ONBOARDING_ALLOWED_KEYS) {
    if (Object.prototype.hasOwnProperty.call(rawObj, key)) {
      out[key] = rawObj[key];
    }
  }
  return out;
}

function backupAndCleanAccountFiles(options = {}) {
  const fsMod = options.fs || fs;
  const homeDir = options.homeDir || os.homedir();
  const appSupportDir =
    options.appSupportDir || path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
  const geminiDir = options.geminiDir || path.join(homeDir, '.gemini');
  const onboardingDir = options.onboardingDir || null;
  const preserveOnboarding = options.preserveOnboarding !== false;
  const fromAccountId = options.fromAccountId || null;
  const toAccountId = options.toAccountId || null;

  const cleaned = [];
  const preserved = [];

  // 1. Backup non-secret onboarding flags for outgoing account
  const onboardingFile = path.join(appSupportDir, 'User', 'globalStorage', 'onboarding-state.json');
  if (preserveOnboarding && onboardingDir && fromAccountId && fsMod.existsSync(onboardingFile)) {
    try {
      const raw = JSON.parse(fsMod.readFileSync(onboardingFile, 'utf8'));
      const sanitized = sanitizeOnboardingPayload(raw);
      fsMod.mkdirSync(onboardingDir, { recursive: true });
      fsMod.writeFileSync(
        path.join(onboardingDir, `${fromAccountId}.json`),
        JSON.stringify(sanitized, null, 2),
        'utf8'
      );
    } catch {
      // Non-fatal
    }
  }

  // 2. Clean Chromium/Electron lock files
  for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    const p = path.join(appSupportDir, lockName);
    if (safeUnlink(fsMod, p)) cleaned.push(p);
  }

  // 3. Clean account-level residues (never touch installation_id or conversations/brain)
  const residueTargets = [
    path.join(geminiDir, 'antigravity', 'credential-user-scope'),
    path.join(geminiDir, 'antigravity', 'credential-user-scope.json'),
    path.join(geminiDir, 'jetski-standalone-oauth-token'),
    path.join(appSupportDir, 'CachedMendelFlags.json'),
    path.join(appSupportDir, 'mendel-cache.json')
  ];
  for (const target of residueTargets) {
    if (safeUnlink(fsMod, target)) cleaned.push(target);
  }

  // Record preserved shared assets if present
  for (const sharedPath of [
    path.join(appSupportDir, 'installation_id'),
    path.join(geminiDir, 'antigravity', 'installation_id'),
    path.join(geminiDir, 'antigravity', 'conversations'),
    path.join(geminiDir, 'antigravity', 'brain')
  ]) {
    if (fsMod.existsSync(sharedPath)) preserved.push(sharedPath);
  }

  // 4. Restore incoming account's onboarding flags if saved
  if (preserveOnboarding && onboardingDir && toAccountId) {
    const savedPath = path.join(onboardingDir, `${toAccountId}.json`);
    if (fsMod.existsSync(savedPath)) {
      try {
        const saved = sanitizeOnboardingPayload(JSON.parse(fsMod.readFileSync(savedPath, 'utf8')));
        fsMod.mkdirSync(path.dirname(onboardingFile), { recursive: true });
        fsMod.writeFileSync(onboardingFile, JSON.stringify(saved, null, 2), 'utf8');
      } catch {
        // Non-fatal
      }
    }
  }

  return { cleaned, preserved };
}

function defaultRelaunch({ launcherCommand, appPath, cleanEnv }) {
  if (launcherCommand && launcherCommand.trim()) {
    const child = cp.spawn(launcherCommand.trim(), [], {
      detached: true,
      stdio: 'ignore',
      env: cleanEnv
    });
    child.unref();
    return { ok: true, method: 'launcher', command: launcherCommand.trim() };
  }
  const child = cp.spawn('open', ['-a', appPath || '/Applications/Antigravity.app'], {
    detached: true,
    stdio: 'ignore',
    env: cleanEnv
  });
  child.unref();
  return { ok: true, method: 'open', appPath: appPath || '/Applications/Antigravity.app' };
}

async function runColdSwitch(job, deps = {}) {
  const fsMod = deps.fs || fs;
  const keychain = deps.keychain || createKeychainAdapter();
  const relaunch = deps.relaunch || defaultRelaunch;
  const steps = [];

  const writeResult = (payload) => {
    if (!job.resultFile) return;
    try {
      fsMod.mkdirSync(path.dirname(job.resultFile), { recursive: true });
      fsMod.writeFileSync(job.resultFile, JSON.stringify(payload, null, 2), 'utf8');
    } catch {
      // Best-effort result persistence
    }
  };

  if (!keychain.supported) {
    const out = {
      ok: false,
      code: 'KEYCHAIN_UNSUPPORTED_PLATFORM',
      mode: job.mode,
      error: 'System keychain is not supported on this platform.',
      steps,
      finishedAt: new Date().toISOString()
    };
    writeResult(out);
    return out;
  }

  // 1. Wait for Antigravity processes to reach zero
  if (!job.skipStop) {
    const stopRes = await stopAndWaitForZeroProcesses({
      listProcesses: deps.listProcesses,
      killProcess: deps.killProcess,
      sleep: deps.sleep,
      timeoutMs: job.timeoutMs || 15000,
      pollMs: deps.pollMs || 250
    });
    steps.push({ step: 'stop-processes', ok: stopRes.ok, signaledCount: stopRes.signaledPids.length });
    if (!stopRes.ok) {
      const out = {
        ok: false,
        code: stopRes.code,
        remainingCount: stopRes.remainingCount,
        mode: job.mode,
        fromAccountId: job.fromAccountId || null,
        toAccountId: job.toAccountId || null,
        error: stopRes.error,
        steps,
        finishedAt: new Date().toISOString()
      };
      writeResult(out);
      return out;
    }
  } else {
    steps.push({ step: 'stop-processes', ok: true, skipped: true, signaledCount: 0 });
  }

  // 2. Clean locks and account residues, preserve installation_id and conversations
  const fsRes = backupAndCleanAccountFiles({
    fs: fsMod,
    homeDir: job.homeDir,
    appSupportDir: job.appSupportDir,
    geminiDir: job.geminiDir,
    onboardingDir: job.onboardingDir,
    preserveOnboarding: job.preserveOnboarding !== false,
    fromAccountId: job.fromAccountId,
    toAccountId: job.toAccountId
  });
  steps.push({
    step: 'clean-and-preserve',
    ok: true,
    cleanedCount: fsRes.cleaned.length,
    preservedCount: fsRes.preserved.length
  });

  // 3. Atomic credential swap (CLI keychain or GUI state.vscdb)
  let rolledBack = false;
  if (job.mode === 'gui-add-new') {
    const dbPath = job.dbPath || getDefaultStateDbPath(job.homeDir);
    const clearRes = clearGuiAuth({
      dbPath,
      homeDir: job.homeDir,
      geminiDir: job.geminiDir,
      appSupportDir: job.appSupportDir,
      fs: fsMod,
      preserveOnboarding: job.preserveOnboarding !== false,
      runSqlite: deps.runSqlite
    });
    steps.push({ step: 'clear-gui-auth', ok: clearRes.ok });
    if (!clearRes.ok) {
      const out = {
        ok: false,
        code: clearRes.code || 'GUI_CLEAR_FAILED',
        mode: job.mode,
        error: clearRes.error || 'Failed to clear GUI auth state for new login',
        steps,
        finishedAt: new Date().toISOString()
      };
      writeResult(out);
      return out;
    }
  } else if (job.mode === 'gui-switch') {
    const dbPath = job.dbPath || getDefaultStateDbPath(job.homeDir);
    const readRes = await keychain.readGuiVaultSlot({ slotId: job.toSlotId });
    let snapshot = null;
    if (readRes.ok) {
      try {
        snapshot = JSON.parse(readRes.secret);
      } catch {
        snapshot = null;
      }
    }
    let writeRes = readRes.ok && snapshot
      ? writeGuiSnapshot(snapshot, {
          dbPath,
          homeDir: job.homeDir,
          geminiDir: job.geminiDir,
          appSupportDir: job.appSupportDir,
          fs: fsMod,
          preserveOnboarding: job.preserveOnboarding !== false,
          runSqlite: deps.runSqlite
        })
      : {
          ok: false,
          code: readRes.ok ? 'INVALID_GUI_SNAPSHOT' : (readRes.code || 'KEYCHAIN_ITEM_NOT_FOUND'),
          error: readRes.ok ? 'Invalid GUI snapshot JSON in keychain' : (readRes.error || 'Failed to read GUI snapshot')
        };
    if (
      writeRes.ok &&
      typeof snapshot?.keychainUnifiedSecret === 'string' &&
      snapshot.keychainUnifiedSecret.trim() &&
      typeof keychain.writeOfficialUnifiedSlot === 'function'
    ) {
      const kcWriteRes = await keychain.writeOfficialUnifiedSlot({ secret: snapshot.keychainUnifiedSecret });
      if (!kcWriteRes.ok) {
        writeRes = kcWriteRes;
      }
    }
    steps.push({ step: 'swap-gui-db', ok: writeRes.ok });
    if (!writeRes.ok) {
      if (job.fromSlotId) {
        const prevRead = await keychain.readGuiVaultSlot({ slotId: job.fromSlotId }).catch(() => ({ ok: false }));
        if (prevRead?.ok) {
          try {
            const prevSnap = JSON.parse(prevRead.secret);
            const rbRes = writeGuiSnapshot(prevSnap, {
              dbPath,
              homeDir: job.homeDir,
              geminiDir: job.geminiDir,
              appSupportDir: job.appSupportDir,
              fs: fsMod,
              preserveOnboarding: job.preserveOnboarding !== false,
              runSqlite: deps.runSqlite
            });
            rolledBack = Boolean(rbRes?.ok);
          } catch {
            rolledBack = false;
          }
          steps.push({ step: 'rollback-gui-db', ok: rolledBack });
        }
      }
      const out = {
        ok: false,
        code: writeRes.code || 'GUI_SWAP_FAILED',
        mode: job.mode,
        fromAccountId: job.fromAccountId || null,
        toAccountId: job.toAccountId || null,
        rolledBack,
        error: writeRes.error || 'Failed to restore target GUI account into state.vscdb',
        steps,
        finishedAt: new Date().toISOString()
      };
      writeResult(out);
      return out;
    }
  } else if (job.mode === 'add-new') {
    const delRes = await keychain.deleteOfficialSlot();
    steps.push({ step: 'clear-official-slot', ok: delRes.ok });
    if (!delRes.ok) {
      const out = {
        ok: false,
        code: delRes.code || 'KEYCHAIN_CLEAR_FAILED',
        mode: job.mode,
        error: delRes.error || 'Failed to clear active keychain slot for new login',
        steps,
        finishedAt: new Date().toISOString()
      };
      writeResult(out);
      return out;
    }
  } else {
    const swapRes = await keychain.restoreVaultToOfficial({ slotId: job.toSlotId });
    steps.push({ step: 'swap-keychain', ok: swapRes.ok });
    if (!swapRes.ok) {
      if (job.fromSlotId) {
        const rbRes = await keychain.restoreVaultToOfficial({ slotId: job.fromSlotId }).catch(() => ({ ok: false }));
        rolledBack = Boolean(rbRes?.ok);
        steps.push({ step: 'rollback-keychain', ok: rolledBack });
      }
      const out = {
        ok: false,
        code: swapRes.code || 'KEYCHAIN_SWAP_FAILED',
        mode: job.mode,
        fromAccountId: job.fromAccountId || null,
        toAccountId: job.toAccountId || null,
        rolledBack,
        error: swapRes.error || 'Failed to restore target account from Vault keychain',
        steps,
        finishedAt: new Date().toISOString()
      };
      writeResult(out);
      return out;
    }
  }

  // 4. Cold relaunch with clean environment (unless skipped for offline GUI switch)
  let relaunchRes;
  if (job.skipRelaunch) {
    relaunchRes = { ok: true, method: 'skipped' };
    steps.push({ step: 'relaunch', ok: true, skipped: true, method: 'skipped' });
  } else {
    const cleanEnv = buildCleanLaunchEnv(deps.env || process.env);
    try {
      relaunchRes = await relaunch({
        launcherCommand: job.launcherCommand,
        appPath: job.appPath,
        cleanEnv
      });
      steps.push({ step: 'relaunch', ok: Boolean(relaunchRes?.ok), method: relaunchRes?.method || 'unknown' });
    } catch (err) {
      relaunchRes = { ok: false, error: err?.message || String(err) };
      steps.push({ step: 'relaunch', ok: false, error: relaunchRes.error });
    }
  }

  const out = {
    ok: Boolean(relaunchRes?.ok),
    code: relaunchRes?.ok ? 'COLD_SWITCH_OK' : 'RELAUNCH_FAILED',
    mode: job.mode,
    fromAccountId: job.fromAccountId || null,
    toAccountId: job.toAccountId || null,
    rolledBack,
    steps,
    error: relaunchRes?.ok ? null : relaunchRes?.error || 'Relaunch failed',
    finishedAt: new Date().toISOString()
  };
  writeResult(out);
  return out;
}

if (require.main === module) {
  const idx = process.argv.indexOf('--job-file');
  const jobFile = idx >= 0 ? process.argv[idx + 1] : null;
  if (!jobFile) {
    process.exit(1);
  }
  let job;
  try {
    job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
    safeUnlink(fs, jobFile);
  } catch {
    process.exit(1);
  }
  runColdSwitch(job)
    .then((res) => process.exit(res.ok ? 0 : 1))
    .catch(() => process.exit(1));
}

module.exports = {
  buildCleanLaunchEnv,
  isAntigravityRuntimeProcess,
  stopAndWaitForZeroProcesses,
  backupAndCleanAccountFiles,
  runColdSwitch
};
