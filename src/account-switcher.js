'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const { createKeychainAdapter } = require('./keychain');
const { createIsolatedAgyLoginRunner } = require('./isolated-agy-login');

const VAULT_META_FILE = 'vault-meta.json';
const LAST_SWITCH_FILE = 'last-switch.json';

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

function isAgyCliProcess(proc) {
  if (!proc) return false;
  const comm = String(proc.comm || '');
  const args = String(proc.args || '');
  const combined = `${comm} ${args}`;
  if (/agy-daddy-host|plugin-worker|Antigravity\.app|cold-switch-helper/i.test(combined)) {
    return false;
  }
  return /(?:^|\/)agy(?:\s|$)/i.test(comm) || /\bagy\s+(?:chat|run|exec|login|auth|status)\b/i.test(args);
}

function normalizeEmail(email) {
  if (typeof email !== 'string') return null;
  const clean = email.trim().toLowerCase();
  return clean && clean.includes('@') ? clean : null;
}

function makeSlotId(email) {
  const hash = crypto.createHash('sha256').update(String(email)).digest('hex').slice(0, 12);
  const safePrefix = String(email).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 24);
  return `slot_${safePrefix}_${hash}`;
}

function defaultSpawnHelper(jobFilePath) {
  const helperPath = path.join(__dirname, 'cold-switch-helper.js');
  const child = cp.spawn(process.execPath, [helperPath, '--job-file', jobFilePath], {
    detached: true,
    stdio: 'ignore'
  });
  child.unref();
  return { spawned: true, pid: child.pid || null };
}

function createAccountSwitcher(options = {}) {
  const storage = options.storage;
  const keychain = options.keychain || createKeychainAdapter();
  const listProcesses = options.listProcesses || defaultListProcesses;
  const spawnHelper = options.spawnHelper || defaultSpawnHelper;
  const getSettings = options.getSettings || (() => ({}));
  const getSessionInfo = options.getSessionInfo || (async () => ({ email: null, isRemoteSsh: false }));
  const fsMod = options.fs || fs;
  const homeDir = options.homeDir || os.homedir();
  const isolatedLoginRunner = options.isolatedLoginRunner || createIsolatedAgyLoginRunner(options.isolatedLoginOptions || {});
  const onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
  let currentAddToken = null;

  function readMeta() {
    const res = storage.readJson(VAULT_META_FILE, {
      accounts: [],
      activeAccountId: null
    });
    const data = res?.data && typeof res.data === 'object' ? res.data : {};
    return {
      accounts: Array.isArray(data.accounts) ? data.accounts : [],
      activeAccountId: typeof data.activeAccountId === 'string' ? data.activeAccountId : null
    };
  }

  function writeMeta(meta) {
    // Defense in depth: strip any accidental secret-looking keys before persisting
    const sanitizedAccounts = (meta.accounts || []).map((acc) => ({
      id: acc.id,
      slotId: acc.slotId,
      email: acc.email,
      label: acc.label || acc.email,
      tier: acc.tier || 'standard',
      savedAt: acc.savedAt,
      lastSwitchedAt: acc.lastSwitchedAt || null
    }));
    return storage.writeJson(VAULT_META_FILE, {
      accounts: sanitizedAccounts,
      activeAccountId: meta.activeAccountId || null
    });
  }

  function readLastSwitch() {
    const res = storage.readJson(LAST_SWITCH_FILE, null);
    return res?.exists && res?.data ? res.data : null;
  }

  function getActiveCliProcesses() {
    try {
      return listProcesses().filter(isAgyCliProcess);
    } catch {
      return [];
    }
  }

  function isRemoteSshSession(session) {
    if (session?.isRemoteSsh) return true;
    return Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY);
  }

  async function getState() {
    const meta = readMeta();
    const session = await getSessionInfo();
    const officialProbe = await keychain.probeOfficialSlot();
    const activeEmail = normalizeEmail(session?.email);

    const enrichedAccounts = [];
    for (const acc of meta.accounts) {
      const vaultProbe = await keychain.probeVaultSlot(acc.slotId);
      enrichedAccounts.push({
        ...acc,
        vaultExists: Boolean(vaultProbe?.exists),
        isActive: Boolean(activeEmail && acc.email === activeEmail)
      });
    }

    let sessionDiagnostic = null;
    if (session?.rpcOk === false) {
      sessionDiagnostic = {
        code: session.diagnosticCode || 'RPC_FAILED',
        detail: session.diagnosticDetail || null,
        message: session.diagnosticMessage || 'Failed to connect to LanguageServer'
      };
    } else if (!activeEmail && keychain.supported && !officialProbe?.exists) {
      sessionDiagnostic = {
        code: 'OFFICIAL_SLOT_MISSING',
        message: 'Official keychain credential slot (gemini / antigravity) was not found'
      };
    } else if (!activeEmail && keychain.supported && officialProbe?.exists) {
      sessionDiagnostic = {
        code: session?.diagnosticCode || 'SESSION_UNAUTHENTICATED',
        message: 'Official keychain slot exists, but the active session has no email'
      };
    }

    return {
      supported: Boolean(keychain.supported),
      platform: keychain.platform,
      isRemoteSsh: isRemoteSshSession(session),
      officialSlotExists: Boolean(officialProbe?.exists),
      activeSession: {
        authenticated: Boolean(activeEmail),
        email: activeEmail,
        tier: session?.tier || null
      },
      sessionDiagnostic,
      accounts: enrichedAccounts,
      activeAccountId: meta.activeAccountId,
      activeCliCount: getActiveCliProcesses().length,
      addingAccount: Boolean(isolatedLoginRunner.isInProgress?.()),
      lastSwitchResult: readLastSwitch()
    };
  }

  async function saveCurrentAccount({ label = null } = {}) {
    if (!keychain.supported) {
      return {
        ok: false,
        code: 'KEYCHAIN_UNSUPPORTED_PLATFORM',
        platform: keychain.platform,
        error: `Keychain is not supported on ${keychain.platform}`
      };
    }
    const session = await getSessionInfo();
    if (isRemoteSshSession(session)) {
      return {
        ok: false,
        code: 'SSH_UNSUPPORTED',
        error: 'Zero-Patch mode does not support in-place account switching over built-in Remote SSH.'
      };
    }

    const officialProbe = await keychain.probeOfficialSlot();
    if (!officialProbe.exists) {
      return {
        ok: false,
        code: 'NO_ACTIVE_KEYCHAIN_CREDENTIAL',
        error: 'No active Antigravity credential found in system keychain.'
      };
    }

    const settings = getSettings();
    const activeEmail = normalizeEmail(session?.email);
    const idRes = await keychain.probeOfficialIdentity();
    const resolvedEmail = activeEmail || idRes?.email || null;
    if (!resolvedEmail) {
      return {
        ok: false,
        code: 'IDENTITY_UNKNOWN',
        error: 'Unable to determine account email from session or keychain.'
      };
    }

    const expectedEmail = settings.verifyIdentityBeforeBackup !== false ? activeEmail : null;
    const slotId = makeSlotId(resolvedEmail);
    const backupRes = await keychain.backupOfficialToVault({
      slotId,
      expectedEmail,
      label: label || resolvedEmail
    });
    if (!backupRes.ok) {
      return backupRes;
    }

    const meta = readMeta();
    const existingIdx = meta.accounts.findIndex((a) => a.email === resolvedEmail);
    const now = new Date().toISOString();
    const record = {
      id: existingIdx >= 0 ? meta.accounts[existingIdx].id : `acc_${crypto.randomBytes(6).toString('hex')}`,
      slotId,
      email: resolvedEmail,
      label: (typeof label === 'string' && label.trim()) || (existingIdx >= 0 ? meta.accounts[existingIdx].label : resolvedEmail),
      tier: session?.tier || (existingIdx >= 0 ? meta.accounts[existingIdx].tier : 'standard'),
      savedAt: now,
      lastSwitchedAt: existingIdx >= 0 ? meta.accounts[existingIdx].lastSwitchedAt : null
    };

    if (existingIdx >= 0) {
      meta.accounts[existingIdx] = record;
    } else {
      meta.accounts.push(record);
    }
    meta.activeAccountId = record.id;
    writeMeta(meta);

    return { ok: true, account: record };
  }

  /**
   * @param {{ accountId?: string, label?: string }} opts
   */
  function updateAccountLabel({ accountId, label }) {
    const cleanLabel = typeof label === 'string' ? label.trim() : '';
    if (!cleanLabel) {
      return { ok: false, code: 'INVALID_LABEL', error: 'Label must not be empty' };
    }
    const meta = readMeta();
    const target = meta.accounts.find((a) => a.id === accountId);
    if (!target) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Account not found in Vault' };
    }
    target.label = cleanLabel;
    writeMeta(meta);
    return { ok: true, account: target };
  }

  /**
   * @param {{ accountId?: string, confirm?: boolean }} [opts]
   */
  async function deleteAccount({ accountId, confirm = false } = {}) {
    if (confirm !== true) {
      return {
        ok: false,
        code: 'CONFIRM_REQUIRED',
        error: 'Two-step confirmation is required before deleting a Vault account.'
      };
    }
    const meta = readMeta();
    const idx = meta.accounts.findIndex((a) => a.id === accountId);
    if (idx < 0) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Account not found in Vault' };
    }
    const target = meta.accounts[idx];
    const delRes = await keychain.deleteVaultSlot({ slotId: target.slotId });
    if (!delRes.ok) {
      return delRes;
    }
    meta.accounts.splice(idx, 1);
    if (meta.activeAccountId === accountId) {
      meta.activeAccountId = null;
    }
    writeMeta(meta);
    return { ok: true, deletedId: accountId };
  }

  function writeJobFile(job) {
    const tmpDir = path.join(os.tmpdir(), 'agy-plugin-accounts');
    fsMod.mkdirSync(tmpDir, { recursive: true });
    const jobFile = path.join(tmpDir, `job-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`);
    fsMod.writeFileSync(jobFile, JSON.stringify(job, null, 2), 'utf8');
    return jobFile;
  }

  async function prepareColdSwitchGuard(confirm) {
    if (!keychain.supported) {
      return {
        ok: false,
        code: 'KEYCHAIN_UNSUPPORTED_PLATFORM',
        platform: keychain.platform,
        error: `Keychain is not supported on ${keychain.platform}`
      };
    }
    const session = await getSessionInfo();
    if (isRemoteSshSession(session)) {
      return {
        ok: false,
        code: 'SSH_UNSUPPORTED',
        error: 'Zero-Patch mode does not support in-place account switching over built-in Remote SSH.'
      };
    }
    if (confirm !== true) {
      return {
        ok: false,
        code: 'CONFIRM_REQUIRED',
        error: 'Cold switch requires explicit user confirmation.'
      };
    }
    const settings = getSettings();
    if (settings.requireCliCheck !== false) {
      const cliProcs = getActiveCliProcesses();
      if (cliProcs.length > 0) {
        return {
          ok: false,
          code: 'ACTIVE_CLI_PROCESS',
          count: cliProcs.length,
          pids: cliProcs.map((p) => p.pid),
          error: `Detected ${cliProcs.length} running agy CLI process(es). Stop them before cold switching.`
        };
      }
    }
    return { ok: true, session, settings };
  }

  /**
   * @param {{ accountId?: string, confirm?: boolean }} [opts]
   */
  async function switchAccount({ accountId, confirm = false } = {}) {
    const guard = await prepareColdSwitchGuard(confirm);
    if (!guard.ok) return guard;

    const meta = readMeta();
    const target = meta.accounts.find((a) => a.id === accountId);
    if (!target) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Target account not found in Vault' };
    }
    const vaultProbe = await keychain.probeVaultSlot(target.slotId);
    if (!vaultProbe.exists) {
      return {
        ok: false,
        code: 'VAULT_CREDENTIAL_MISSING',
        email: target.email,
        error: `Keychain credential missing for ${target.email}`
      };
    }

    // Auto-backup current account if authenticated before switching away
    let fromAccountId = meta.activeAccountId;
    let fromSlotId = null;
    if (guard.session?.email) {
      const saveRes = await saveCurrentAccount();
      if (!saveRes.ok && saveRes.code !== 'NO_ACTIVE_KEYCHAIN_CREDENTIAL') {
        return saveRes;
      }
      if (saveRes.ok) {
        fromAccountId = saveRes.account.id;
        fromSlotId = saveRes.account.slotId;
      }
    }

    target.lastSwitchedAt = new Date().toISOString();
    meta.activeAccountId = target.id;
    writeMeta(meta);

    const pluginDataDir = storage.pluginDir || path.join(homeDir, '.agy-daddy', 'plugins-data', 'community.accounts');
    const jobFile = writeJobFile({
      mode: 'switch',
      fromAccountId,
      fromSlotId,
      toAccountId: target.id,
      toSlotId: target.slotId,
      homeDir,
      appSupportDir: path.join(homeDir, 'Library', 'Application Support', 'Antigravity'),
      geminiDir: path.join(homeDir, '.gemini'),
      onboardingDir: path.join(pluginDataDir, 'onboarding'),
      resultFile: path.join(pluginDataDir, LAST_SWITCH_FILE),
      preserveOnboarding: guard.settings.preserveOnboardingPerAccount !== false,
      launcherCommand: guard.settings.launcherCommand || 'agy-daddy',
      appPath: guard.settings.antigravityAppPath || '/Applications/Antigravity.app',
      timeoutMs: (guard.settings.coldStopTimeoutSec || 15) * 1000
    });

    const spawnRes = spawnHelper(jobFile);
    return {
      ok: true,
      mode: 'switch',
      targetAccountId: target.id,
      targetEmail: target.email,
      helperPid: spawnRes?.pid || null
    };
  }

  async function probeOfficialSnapshot() {
    const probe = await keychain.probeOfficialSlot();
    const exists = Boolean(probe?.exists);
    let email = null;
    let sub = null;
    if (exists && typeof keychain.probeOfficialIdentity === 'function') {
      const idRes = await keychain.probeOfficialIdentity();
      if (idRes?.ok !== false) {
        email = normalizeEmail(idRes?.email);
        sub = typeof idRes?.sub === 'string' && idRes.sub.trim() ? idRes.sub.trim() : null;
      }
    }
    return { exists, email, sub };
  }

  async function addNewAccount(opts = {}) {
    if (!keychain.supported) {
      return {
        ok: false,
        code: 'KEYCHAIN_UNSUPPORTED_PLATFORM',
        platform: keychain.platform,
        error: `Keychain is not supported on ${keychain.platform}`
      };
    }
    const session = await getSessionInfo();
    if (isRemoteSshSession(session)) {
      return {
        ok: false,
        code: 'SSH_UNSUPPORTED',
        error: 'Zero-Patch mode does not support in-place account switching over built-in Remote SSH.'
      };
    }

    const beforeSnapshot = await probeOfficialSnapshot();
    const addToken = !currentAddToken ? { cancelled: false } : null;
    if (addToken) {
      currentAddToken = addToken;
    }

    try {
      const loginPromise = isolatedLoginRunner.run({ timeoutMs: opts.timeoutMs });
      if (onStateChange) {
        void Promise.resolve().then(() => onStateChange());
      }
      const loginRes = await loginPromise;

      const afterSnapshot = await probeOfficialSnapshot();
      const emailDrifted = Boolean(
        beforeSnapshot.email && afterSnapshot.email && beforeSnapshot.email !== afterSnapshot.email
      );
      const subDrifted = Boolean(
        beforeSnapshot.sub && afterSnapshot.sub && beforeSnapshot.sub !== afterSnapshot.sub
      );
      const officialDrifted =
        (!beforeSnapshot.exists && afterSnapshot.exists) ||
        (beforeSnapshot.exists && !afterSnapshot.exists) ||
        (beforeSnapshot.exists && afterSnapshot.exists && (emailDrifted || subDrifted));

      if (officialDrifted) {
        return {
          ok: false,
          code: 'OFFICIAL_SLOT_DRIFT_DETECTED',
          beforeExists: beforeSnapshot.exists,
          afterExists: afterSnapshot.exists,
          beforeEmail: beforeSnapshot.email,
          afterEmail: afterSnapshot.email,
          causeCode: loginRes.ok ? null : (loginRes.code || null),
          error: 'Official keychain slot changed during isolated agy login; aborted to prevent credential inconsistency.'
        };
      }

      if (!loginRes.ok) {
        return loginRes;
      }
      if (addToken?.cancelled) {
        return {
          ok: false,
          code: 'ADD_ACCOUNT_CANCELLED',
          error: 'Add-account authentication was cancelled.'
        };
      }

      const resolvedEmail = normalizeEmail(loginRes.identity?.email);
      if (!resolvedEmail) {
        return {
          ok: false,
          code: 'IDENTITY_UNKNOWN',
          error: 'Unable to determine account email from isolated login credential.'
        };
      }

      const meta = readMeta();
      const existingIdx = meta.accounts.findIndex((a) => normalizeEmail(a.email) === resolvedEmail);
      const slotId = existingIdx >= 0 ? meta.accounts[existingIdx].slotId : makeSlotId(resolvedEmail);
      const existing = existingIdx >= 0 ? meta.accounts[existingIdx] : null;
      const label = (typeof opts.label === 'string' && opts.label.trim()) || existing?.label || resolvedEmail;

      if (addToken?.cancelled) {
        return {
          ok: false,
          code: 'ADD_ACCOUNT_CANCELLED',
          error: 'Add-account authentication was cancelled.'
        };
      }

      const writeRes = await keychain.writeVaultSlot({
        slotId,
        secret: loginRes.secret,
        label
      });
      if (!writeRes.ok) {
        return writeRes;
      }

      const now = new Date().toISOString();
      const record = {
        id: existing ? existing.id : `acc_${crypto.randomBytes(6).toString('hex')}`,
        slotId,
        email: resolvedEmail,
        label,
        tier: existing?.tier || 'standard',
        savedAt: now,
        lastSwitchedAt: existing?.lastSwitchedAt || null
      };

      if (existingIdx >= 0) {
        meta.accounts[existingIdx] = record;
      } else {
        meta.accounts.push(record);
      }
      // Preserve activeAccountId and never touch official ("gemini", "antigravity") slot
      writeMeta(meta);

      return {
        ok: true,
        mode: 'add-new',
        account: record,
        updated: existingIdx >= 0
      };
    } finally {
      if (addToken && currentAddToken === addToken) {
        currentAddToken = null;
      }
    }
  }

  function cancelAddAccount() {
    const res = isolatedLoginRunner.cancel();
    if (currentAddToken) {
      if (res?.ok) {
        currentAddToken.cancelled = true;
      } else if (res?.code === 'NO_ACTIVE_ADD_ACCOUNT') {
        currentAddToken.cancelled = true;
        return { ok: true, code: 'ADD_ACCOUNT_CANCELLED' };
      }
    }
    return res;
  }

  return {
    getState,
    saveCurrentAccount,
    updateAccountLabel,
    deleteAccount,
    switchAccount,
    addNewAccount,
    cancelAddAccount,
    getActiveCliProcesses
  };
}

module.exports = {
  createAccountSwitcher,
  isAgyCliProcess,
  makeSlotId
};
