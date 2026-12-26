'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const { createKeychainAdapter } = require('./keychain');
const { createIsolatedAgyLoginRunner } = require('./isolated-agy-login');
const { createIsolatedGuiLoginRunner } = require('./isolated-gui-login');
const { normalizeDisplayTier } = require('./i18n');
const { isAntigravityRuntimeProcess, runColdSwitch } = require('./cold-switch-helper');
const {
  getDefaultStateDbPath,
  hasGuiStorage,
  readGuiIdentity,
  readGuiSnapshot
} = require('./gui-state-store');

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

function normalizeRealTier(raw) {
  return normalizeDisplayTier(raw);
}

function makeSlotId(email) {
  const hash = crypto.createHash('sha256').update(String(email)).digest('hex').slice(0, 12);
  const safePrefix = String(email).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 24);
  return `slot_${safePrefix}_${hash}`;
}

function sanitizeAccountList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((acc) => acc && typeof acc === 'object' && typeof acc.id === 'string' && typeof acc.slotId === 'string')
    .map((acc) => ({
      id: acc.id,
      slotId: acc.slotId,
      email: acc.email,
      label: acc.label || acc.email,
      tier: acc.tier || 'standard',
      savedAt: acc.savedAt || null,
      lastSwitchedAt: acc.lastSwitchedAt || null
    }));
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
  const runOfflineColdSwitch = options.runColdSwitch || runColdSwitch;
  const getSettings = options.getSettings || (() => ({}));
  const getSessionInfo = options.getSessionInfo || (async () => ({ email: null, isRemoteSsh: false }));
  const fsMod = options.fs || fs;
  const homeDir = options.homeDir || os.homedir();
  const dbPath = options.dbPath || getDefaultStateDbPath(homeDir);
  const runSqlite = options.runSqlite;
  const isolatedLoginRunner = options.isolatedLoginRunner || createIsolatedAgyLoginRunner(options.isolatedLoginOptions || {});
  const isolatedGuiLoginRunner = options.isolatedGuiLoginRunner || createIsolatedGuiLoginRunner(options.isolatedGuiLoginOptions || {});
  const onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
  let currentAddToken = null;
  let currentGuiAddToken = null;

  function readMeta() {
    const res = storage.readJson(VAULT_META_FILE, {
      version: 2,
      cli: { accounts: [], activeAccountId: null },
      gui: { accounts: [], activeAccountId: null }
    });
    const data = res?.data && typeof res.data === 'object' ? res.data : {};

    // Smooth migration from legacy single-pool { accounts, activeAccountId } to dual-pool { cli, gui }
    if (data.cli && typeof data.cli === 'object') {
      return {
        version: 2,
        cli: {
          accounts: sanitizeAccountList(data.cli.accounts),
          activeAccountId: typeof data.cli.activeAccountId === 'string' ? data.cli.activeAccountId : null
        },
        gui: {
          accounts: sanitizeAccountList(data.gui?.accounts),
          activeAccountId: typeof data.gui?.activeAccountId === 'string' ? data.gui.activeAccountId : null
        }
      };
    }

    return {
      version: 2,
      cli: {
        accounts: sanitizeAccountList(data.accounts),
        activeAccountId: typeof data.activeAccountId === 'string' ? data.activeAccountId : null
      },
      gui: {
        accounts: [],
        activeAccountId: null
      }
    };
  }

  function writeMeta(meta) {
    // Defense in depth: strip any accidental secret-looking keys before persisting
    return storage.writeJson(VAULT_META_FILE, {
      version: 2,
      cli: {
        accounts: sanitizeAccountList(meta.cli?.accounts),
        activeAccountId: meta.cli?.activeAccountId || null
      },
      gui: {
        accounts: sanitizeAccountList(meta.gui?.accounts),
        activeAccountId: meta.gui?.activeAccountId || null
      }
    });
  }

  function readLastSwitch() {
    const res = storage.readJson(LAST_SWITCH_FILE, null);
    return res?.exists && res?.data ? res.data : null;
  }

  function writeLastSwitch(payload) {
    storage.writeJson(LAST_SWITCH_FILE, payload);
  }

  function getActiveCliProcesses() {
    try {
      return listProcesses().filter(isAgyCliProcess);
    } catch {
      return [];
    }
  }

  function getActiveGuiProcesses() {
    try {
      return listProcesses().filter((p) => isAntigravityRuntimeProcess(p, process.pid));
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
    const rpcEmail = normalizeEmail(session?.email);
    const rpcTier = normalizeRealTier(session?.tier);

    // Sync real subscription tier from GetUserStatus to matching GUI/CLI accounts
    if (rpcEmail && rpcTier) {
      let metaDirty = false;
      for (const acc of meta.cli.accounts) {
        if (normalizeEmail(acc.email) === rpcEmail && acc.tier !== rpcTier) {
          acc.tier = rpcTier;
          metaDirty = true;
        }
      }
      for (const acc of meta.gui.accounts) {
        if (normalizeEmail(acc.email) === rpcEmail && acc.tier !== rpcTier) {
          acc.tier = rpcTier;
          metaDirty = true;
        }
      }
      if (metaDirty) {
        writeMeta(meta);
      }
    }

    // Offline CLI identity fallback: read email from ("gemini", "antigravity") in memory
    let keychainCliEmail = null;
    if (!rpcEmail && keychain.supported && officialProbe?.exists) {
      const idRes = await keychain.probeOfficialIdentity().catch(() => null);
      if (idRes?.ok && idRes.email) {
        keychainCliEmail = normalizeEmail(idRes.email);
      }
    }
    const cliActiveEmail = rpcEmail || keychainCliEmail || null;

    const enrichedCliAccounts = [];
    for (const acc of meta.cli.accounts) {
      const vaultProbe = await keychain.probeVaultSlot(acc.slotId);
      enrichedCliAccounts.push({
        ...acc,
        vaultExists: Boolean(vaultProbe?.exists),
        isActive: Boolean(cliActiveEmail && normalizeEmail(acc.email) === cliActiveEmail)
      });
    }

    // Offline GUI identity probe (Jetski 2.x files preferred, legacy state.vscdb fallback)
    const guiIdentity = readGuiIdentity({ dbPath, homeDir, fs: fsMod, runSqlite });
    const guiActiveEmail = normalizeEmail(guiIdentity.email);
    const enrichedGuiAccounts = [];
    for (const acc of meta.gui.accounts) {
      const vaultProbe = await keychain.probeGuiVaultSlot(acc.slotId);
      enrichedGuiAccounts.push({
        ...acc,
        vaultExists: Boolean(vaultProbe?.exists),
        isActive: Boolean(guiActiveEmail && normalizeEmail(acc.email) === guiActiveEmail)
      });
    }

    let sessionDiagnostic = null;
    if (session?.rpcOk === false && !cliActiveEmail) {
      sessionDiagnostic = {
        code: session.diagnosticCode || 'RPC_FAILED',
        detail: session.diagnosticDetail || null,
        message: session.diagnosticMessage || 'Failed to connect to LanguageServer'
      };
    } else if (!cliActiveEmail && keychain.supported && !officialProbe?.exists) {
      sessionDiagnostic = {
        code: 'OFFICIAL_SLOT_MISSING',
        message: 'Official keychain credential slot (gemini / antigravity) was not found'
      };
    } else if (!cliActiveEmail && keychain.supported && officialProbe?.exists) {
      sessionDiagnostic = {
        code: session?.diagnosticCode || 'SESSION_UNAUTHENTICATED',
        message: 'Official keychain slot exists, but no account email was found'
      };
    }

    const cliActiveSession = {
      authenticated: Boolean(cliActiveEmail),
      email: cliActiveEmail,
      tier: (rpcEmail && cliActiveEmail && rpcEmail === cliActiveEmail ? rpcTier : null) || (!rpcEmail ? rpcTier : null)
    };

    const guiActiveSession = {
      authenticated: Boolean(guiIdentity.authenticated && guiActiveEmail),
      email: guiActiveEmail,
      name: guiIdentity.name || null,
      tier: normalizeRealTier(guiIdentity.tier) || (rpcEmail && guiActiveEmail && rpcEmail === guiActiveEmail ? rpcTier : null),
      hasAuthToken: Boolean(guiIdentity.hasAuthToken)
    };

    return {
      supported: Boolean(keychain.supported),
      platform: keychain.platform,
      isRemoteSsh: isRemoteSshSession(session),
      officialSlotExists: Boolean(officialProbe?.exists),
      activeSession: cliActiveSession,
      sessionDiagnostic,
      accounts: enrichedCliAccounts,
      activeAccountId: meta.cli.activeAccountId,
      cli: {
        officialSlotExists: Boolean(officialProbe?.exists),
        activeSession: cliActiveSession,
        sessionDiagnostic,
        accounts: enrichedCliAccounts,
        activeAccountId: meta.cli.activeAccountId
      },
      gui: {
        dbExists: Boolean(guiIdentity.dbExists),
        activeSession: guiActiveSession,
        accounts: enrichedGuiAccounts,
        activeAccountId: meta.gui.activeAccountId
      },
      activeCliCount: getActiveCliProcesses().length,
      activeGuiCount: getActiveGuiProcesses().length,
      addingAccount: Boolean(isolatedLoginRunner.isInProgress?.()),
      addingGuiAccount: Boolean(isolatedGuiLoginRunner.isInProgress?.()),
      lastSwitchResult: readLastSwitch()
    };
  }

  /**
   * @param {{ label?: string | null }} [opts]
   */
  async function saveCurrentGuiAccount({ label = null } = {}) {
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

    const snapRes = readGuiSnapshot({ dbPath, homeDir, fs: fsMod, runSqlite });
    if (!snapRes.ok) {
      return snapRes;
    }

    const resolvedEmail = normalizeEmail(snapRes.identity?.email);
    if (!resolvedEmail) {
      return {
        ok: false,
        code: 'IDENTITY_UNKNOWN',
        error: 'Unable to determine GUI account email.'
      };
    }

    const meta = readMeta();
    const existingIdx = meta.gui.accounts.findIndex((a) => normalizeEmail(a.email) === resolvedEmail);
    const slotId = existingIdx >= 0 ? meta.gui.accounts[existingIdx].slotId : makeSlotId(resolvedEmail);
    const recordLabel =
      (typeof label === 'string' && label.trim()) ||
      snapRes.identity?.name ||
      resolvedEmail;

    const writeRes = await keychain.writeGuiVaultSlot({
      slotId,
      secret: JSON.stringify(snapRes.snapshot),
      label: recordLabel
    });
    if (!writeRes.ok) {
      return writeRes;
    }

    const rpcEmail = normalizeEmail(session?.email);
    const matchedRpcTier = rpcEmail && rpcEmail === resolvedEmail ? normalizeRealTier(session?.tier) : null;
    const now = new Date().toISOString();
    const record = {
      id: existingIdx >= 0 ? meta.gui.accounts[existingIdx].id : `gui_${crypto.randomBytes(6).toString('hex')}`,
      slotId,
      email: resolvedEmail,
      label: (typeof label === 'string' && label.trim()) || (existingIdx >= 0 ? meta.gui.accounts[existingIdx].label : recordLabel),
      tier: normalizeRealTier(snapRes.identity?.tier) || matchedRpcTier || (existingIdx >= 0 ? meta.gui.accounts[existingIdx].tier : 'standard'),
      savedAt: now,
      lastSwitchedAt: existingIdx >= 0 ? meta.gui.accounts[existingIdx].lastSwitchedAt : null
    };

    if (existingIdx >= 0) {
      meta.gui.accounts[existingIdx] = record;
    } else {
      meta.gui.accounts.push(record);
    }
    meta.gui.activeAccountId = record.id;
    writeMeta(meta);

    return { ok: true, pool: 'gui', account: record };
  }

  /**
   * @param {{ pool?: 'cli' | 'gui', label?: string | null }} [opts]
   */
  async function saveCurrentAccount({ pool = 'cli', label = null } = {}) {
    if (pool === 'gui') {
      return saveCurrentGuiAccount({ label });
    }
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
      if (officialProbe.code === 'KEYCHAIN_NO_DEFAULT') {
        return {
          ok: false,
          code: 'KEYCHAIN_NO_DEFAULT',
          error: 'No default system keychain was found.'
        };
      }
      if (officialProbe.code === 'KEYCHAIN_LOCKED') {
        return {
          ok: false,
          code: 'KEYCHAIN_LOCKED',
          error: 'System keychain is locked.'
        };
      }
      return {
        ok: false,
        code: 'NO_ACTIVE_KEYCHAIN_CREDENTIAL',
        error: 'No active Antigravity credential found in system keychain.'
      };
    }

    const settings = getSettings();
    const rpcEmail = session?.rpcOk !== false ? normalizeEmail(session?.email) : null;
    const idRes = await keychain.probeOfficialIdentity();
    const resolvedEmail = rpcEmail || normalizeEmail(idRes?.email) || null;
    if (!resolvedEmail) {
      return {
        ok: false,
        code: 'IDENTITY_UNKNOWN',
        error: 'Unable to determine account email from session or keychain.'
      };
    }

    // Only enforce RPC-vs-Keychain match when RPC is actually reachable
    const expectedEmail = settings.verifyIdentityBeforeBackup !== false && rpcEmail ? rpcEmail : null;
    const meta = readMeta();
    const existingIdx = meta.cli.accounts.findIndex((a) => normalizeEmail(a.email) === resolvedEmail);
    const slotId = existingIdx >= 0 ? meta.cli.accounts[existingIdx].slotId : makeSlotId(resolvedEmail);
    const backupRes = await keychain.backupOfficialToVault({
      slotId,
      expectedEmail,
      label: label || resolvedEmail
    });
    if (!backupRes.ok) {
      return backupRes;
    }

    const rpcEmailForTier = normalizeEmail(session?.email);
    const matchedCliRpcTier = rpcEmailForTier && rpcEmailForTier === resolvedEmail ? normalizeRealTier(session?.tier) : null;
    const now = new Date().toISOString();
    const record = {
      id: existingIdx >= 0 ? meta.cli.accounts[existingIdx].id : `acc_${crypto.randomBytes(6).toString('hex')}`,
      slotId,
      email: resolvedEmail,
      label: (typeof label === 'string' && label.trim()) || (existingIdx >= 0 ? meta.cli.accounts[existingIdx].label : resolvedEmail),
      tier: matchedCliRpcTier || (existingIdx >= 0 ? meta.cli.accounts[existingIdx].tier : 'standard'),
      savedAt: now,
      lastSwitchedAt: existingIdx >= 0 ? meta.cli.accounts[existingIdx].lastSwitchedAt : null
    };

    if (existingIdx >= 0) {
      meta.cli.accounts[existingIdx] = record;
    } else {
      meta.cli.accounts.push(record);
    }
    meta.cli.activeAccountId = record.id;
    writeMeta(meta);

    return { ok: true, pool: 'cli', account: record };
  }

  /**
   * @param {{ pool?: 'cli' | 'gui', accountId?: string, label?: string, syncEmail?: boolean }} opts
   */
  function updateAccountLabel({ pool, accountId, label, syncEmail = false }) {
    const cleanLabel = typeof label === 'string' ? label.trim() : '';
    if (!cleanLabel) {
      return { ok: false, code: 'INVALID_LABEL', error: 'Label must not be empty' };
    }
    const meta = readMeta();
    const targetPool =
      pool === 'gui'
        ? meta.gui
        : pool === 'cli'
          ? meta.cli
          : meta.cli.accounts.some((a) => a.id === accountId)
            ? meta.cli
            : meta.gui;
    const otherPool = targetPool === meta.gui ? meta.cli : meta.gui;

    const target = targetPool.accounts.find((a) => a.id === accountId);
    if (!target) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Account not found in Vault' };
    }
    target.label = cleanLabel;
    if (syncEmail === true) {
      const targetEmail = normalizeEmail(target.email);
      if (targetEmail) {
        for (const other of otherPool.accounts) {
          if (normalizeEmail(other.email) === targetEmail) {
            other.label = cleanLabel;
          }
        }
      }
    }
    writeMeta(meta);
    return { ok: true, account: target };
  }

  /**
   * @param {{ pool?: 'cli' | 'gui', accountId?: string, confirm?: boolean }} [opts]
   */
  async function deleteAccount({ pool, accountId, confirm = false } = {}) {
    if (confirm !== true) {
      return {
        ok: false,
        code: 'CONFIRM_REQUIRED',
        error: 'Two-step confirmation is required before deleting a Vault account.'
      };
    }
    const meta = readMeta();
    const resolvedPool =
      pool === 'gui'
        ? 'gui'
        : pool === 'cli'
          ? 'cli'
          : meta.gui.accounts.some((a) => a.id === accountId)
            ? 'gui'
            : 'cli';
    const poolObj = resolvedPool === 'gui' ? meta.gui : meta.cli;
    const idx = poolObj.accounts.findIndex((a) => a.id === accountId);
    if (idx < 0) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Account not found in Vault' };
    }
    const target = poolObj.accounts[idx];
    const delRes =
      resolvedPool === 'gui'
        ? await keychain.deleteGuiVaultSlot({ slotId: target.slotId })
        : await keychain.deleteVaultSlot({ slotId: target.slotId });
    if (!delRes.ok) {
      return delRes;
    }
    poolObj.accounts.splice(idx, 1);
    if (poolObj.activeAccountId === accountId) {
      poolObj.activeAccountId = null;
    }
    writeMeta(meta);
    return { ok: true, pool: resolvedPool, deletedId: accountId };
  }

  function writeJobFile(job) {
    const tmpDir = path.join(os.tmpdir(), 'agy-plugin-accounts');
    fsMod.mkdirSync(tmpDir, { recursive: true });
    const jobFile = path.join(tmpDir, `job-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`);
    fsMod.writeFileSync(jobFile, JSON.stringify(job, null, 2), 'utf8');
    return jobFile;
  }

  async function prepareSwitchBaseGuard(confirm) {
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
        error: 'Account switch requires explicit user confirmation.'
      };
    }
    return { ok: true, session, settings: getSettings() };
  }

  /**
   * @param {{ accountId?: string, confirm?: boolean }} [opts]
   */
  async function switchCliAccount({ accountId, confirm = false } = {}) {
    const guard = await prepareSwitchBaseGuard(confirm);
    if (!guard.ok) return guard;

    if (guard.settings.requireCliCheck !== false) {
      const cliProcs = getActiveCliProcesses();
      if (cliProcs.length > 0) {
        return {
          ok: false,
          code: 'ACTIVE_CLI_PROCESS',
          count: cliProcs.length,
          pids: cliProcs.map((p) => p.pid),
          error: `Detected ${cliProcs.length} running agy CLI process(es). Stop them before switching CLI account.`
        };
      }
    }

    const meta = readMeta();
    const target = meta.cli.accounts.find((a) => a.id === accountId);
    if (!target) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Target CLI account not found in Vault' };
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

    // Best-effort auto-backup of current official CLI slot before overwriting
    const officialProbe = await keychain.probeOfficialSlot();
    let fromAccountId = meta.cli.activeAccountId;
    if (officialProbe.exists) {
      const saveRes = await saveCurrentAccount({ pool: 'cli' });
      if (!saveRes.ok && saveRes.code !== 'NO_ACTIVE_KEYCHAIN_CREDENTIAL' && saveRes.code !== 'IDENTITY_UNKNOWN') {
        return saveRes;
      }
      if (saveRes.ok) {
        fromAccountId = saveRes.account.id;
      }
    }

    const restoreRes = await keychain.restoreVaultToOfficial({ slotId: target.slotId });
    if (!restoreRes.ok) {
      return restoreRes;
    }

    const latestMeta = readMeta();
    const latestTarget = latestMeta.cli.accounts.find((a) => a.id === target.id) || target;
    latestTarget.lastSwitchedAt = new Date().toISOString();
    latestMeta.cli.activeAccountId = target.id;
    writeMeta(latestMeta);

    writeLastSwitch({
      ok: true,
      code: 'CLI_SWITCH_OK',
      mode: 'cli-switch',
      pool: 'cli',
      fromAccountId: fromAccountId || null,
      toAccountId: target.id,
      finishedAt: new Date().toISOString()
    });

    return {
      ok: true,
      mode: 'cli-switch',
      pool: 'cli',
      targetAccountId: target.id,
      targetEmail: target.email
    };
  }

  /**
   * @param {{ accountId?: string, confirm?: boolean }} [opts]
   */
  async function switchGuiAccount({ accountId, confirm = false } = {}) {
    const guard = await prepareSwitchBaseGuard(confirm);
    if (!guard.ok) return guard;

    const meta = readMeta();
    const target = meta.gui.accounts.find((a) => a.id === accountId);
    if (!target) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Target GUI account not found in Vault' };
    }
    const vaultProbe = await keychain.probeGuiVaultSlot(target.slotId);
    if (!vaultProbe.exists) {
      return {
        ok: false,
        code: 'VAULT_CREDENTIAL_MISSING',
        email: target.email,
        error: `GUI Keychain credential missing for ${target.email}`
      };
    }
    if (!hasGuiStorage({ dbPath, homeDir, fs: fsMod })) {
      return {
        ok: false,
        code: 'GUI_DB_MISSING',
        error: 'Antigravity GUI credential storage was not found.'
      };
    }

    // Auto-backup current GUI account if authenticated before switching away
    let fromAccountId = meta.gui.activeAccountId;
    let fromSlotId = null;
    const currentGui = readGuiIdentity({ dbPath, homeDir, fs: fsMod, runSqlite });
    if (currentGui.ok && currentGui.authenticated && currentGui.email) {
      const saveRes = await saveCurrentGuiAccount();
      if (!saveRes.ok && saveRes.code !== 'IDENTITY_UNKNOWN') {
        return saveRes;
      }
      if (saveRes.ok) {
        fromAccountId = saveRes.account.id;
        fromSlotId = saveRes.account.slotId;
      }
    }

    const pluginDataDir = storage.pluginDir || path.join(homeDir, '.agy-daddy', 'plugins-data', 'community.accounts');
    const job = {
      mode: 'gui-switch',
      fromAccountId,
      fromSlotId,
      toAccountId: target.id,
      toSlotId: target.slotId,
      dbPath,
      homeDir,
      appSupportDir: path.join(homeDir, 'Library', 'Application Support', 'Antigravity'),
      geminiDir: path.join(homeDir, '.gemini'),
      onboardingDir: path.join(pluginDataDir, 'onboarding'),
      resultFile: path.join(pluginDataDir, LAST_SWITCH_FILE),
      preserveOnboarding: guard.settings.preserveOnboardingPerAccount !== false,
      launcherCommand: guard.settings.launcherCommand || 'agy-daddy',
      appPath: guard.settings.antigravityAppPath || '/Applications/Antigravity.app',
      timeoutMs: (guard.settings.coldStopTimeoutSec || 15) * 1000
    };

    const activeGuiProcs = getActiveGuiProcesses();
    if (activeGuiProcs.length === 0) {
      // Antigravity is not running: update state.vscdb directly without launching Antigravity.app
      const offlineRes = await runOfflineColdSwitch(
        { ...job, skipStop: true, skipRelaunch: true },
        { fs: fsMod, keychain, runSqlite }
      );
      if (!offlineRes.ok) {
        return offlineRes;
      }
      const latestMeta = readMeta();
      const latestTarget = latestMeta.gui.accounts.find((a) => a.id === target.id) || target;
      latestTarget.lastSwitchedAt = new Date().toISOString();
      latestMeta.gui.activeAccountId = target.id;
      writeMeta(latestMeta);
      return {
        ok: true,
        mode: 'gui-switch-offline',
        pool: 'gui',
        targetAccountId: target.id,
        targetEmail: target.email,
        relaunched: false
      };
    }

    const latestMeta = readMeta();
    const latestTarget = latestMeta.gui.accounts.find((a) => a.id === target.id) || target;
    latestTarget.lastSwitchedAt = new Date().toISOString();
    latestMeta.gui.activeAccountId = target.id;
    writeMeta(latestMeta);

    // Antigravity is running: spawn detached cold-switch helper to stop -> swap -> relaunch
    const jobFile = writeJobFile(job);
    const spawnRes = spawnHelper(jobFile);
    return {
      ok: true,
      mode: 'gui-switch',
      pool: 'gui',
      targetAccountId: target.id,
      targetEmail: target.email,
      relaunched: true,
      helperPid: spawnRes?.pid || null
    };
  }

  /**
   * @param {{ pool?: 'cli' | 'gui', accountId?: string, confirm?: boolean }} [opts]
   */
  async function switchAccount({ pool = 'cli', accountId, confirm = false } = {}) {
    if (pool === 'gui') {
      return switchGuiAccount({ accountId, confirm });
    }
    return switchCliAccount({ accountId, confirm });
  }

  async function addNewGuiAccount(opts = {}) {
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

    const settings = getSettings();
    const addToken = !currentGuiAddToken ? { cancelled: false } : null;
    if (addToken) {
      currentGuiAddToken = addToken;
    }

    try {
      const loginPromise = isolatedGuiLoginRunner.run({
        appPath: settings.antigravityAppPath || '/Applications/Antigravity.app',
        timeoutMs: opts.timeoutMs
      });
      if (onStateChange) {
        void Promise.resolve().then(() => onStateChange());
      }
      const loginRes = await loginPromise;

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
          error: 'Unable to determine account email from isolated GUI login.'
        };
      }

      const meta = readMeta();
      const existingIdx = meta.gui.accounts.findIndex((a) => normalizeEmail(a.email) === resolvedEmail);
      const slotId = existingIdx >= 0 ? meta.gui.accounts[existingIdx].slotId : makeSlotId(resolvedEmail);
      const existing = existingIdx >= 0 ? meta.gui.accounts[existingIdx] : null;
      const label = (typeof opts.label === 'string' && opts.label.trim()) || existing?.label || resolvedEmail;

      if (addToken?.cancelled) {
        return {
          ok: false,
          code: 'ADD_ACCOUNT_CANCELLED',
          error: 'Add-account authentication was cancelled.'
        };
      }

      const writeRes = await keychain.writeGuiVaultSlot({
        slotId,
        secret: JSON.stringify(loginRes.snapshot),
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
        meta.gui.accounts[existingIdx] = record;
      } else {
        meta.gui.accounts.push(record);
      }
      // Preserve meta.gui.activeAccountId so the running primary GUI account stays active
      writeMeta(meta);

      return {
        ok: true,
        mode: 'gui-add-isolated',
        pool: 'gui',
        account: record,
        updated: existingIdx >= 0
      };
    } finally {
      if (addToken && currentGuiAddToken === addToken) {
        currentGuiAddToken = null;
      }
    }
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
    if (opts.pool === 'gui') {
      return addNewGuiAccount(opts);
    }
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
      const existingIdx = meta.cli.accounts.findIndex((a) => normalizeEmail(a.email) === resolvedEmail);
      const slotId = existingIdx >= 0 ? meta.cli.accounts[existingIdx].slotId : makeSlotId(resolvedEmail);
      const existing = existingIdx >= 0 ? meta.cli.accounts[existingIdx] : null;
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
        meta.cli.accounts[existingIdx] = record;
      } else {
        meta.cli.accounts.push(record);
      }
      // Preserve activeAccountId and never touch official ("gemini", "antigravity") slot
      writeMeta(meta);

      return {
        ok: true,
        mode: 'add-new',
        pool: 'cli',
        account: record,
        updated: existingIdx >= 0
      };
    } finally {
      if (addToken && currentAddToken === addToken) {
        currentAddToken = null;
      }
    }
  }

  function cancelAddAccount(opts = {}) {
    const requestedPool = opts?.pool;
    const cancelGui = () => {
      const res = isolatedGuiLoginRunner.cancel();
      if (currentGuiAddToken) {
        if (res?.ok) {
          currentGuiAddToken.cancelled = true;
        } else if (res?.code === 'NO_ACTIVE_ADD_ACCOUNT') {
          currentGuiAddToken.cancelled = true;
          return { ok: true, code: 'ADD_ACCOUNT_CANCELLED' };
        }
      }
      return res;
    };
    const cancelCli = () => {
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
    };

    if (requestedPool === 'gui') return cancelGui();
    if (requestedPool === 'cli') return cancelCli();
    if (isolatedGuiLoginRunner.isInProgress?.() || currentGuiAddToken) {
      return cancelGui();
    }
    return cancelCli();
  }

  return {
    getState,
    saveCurrentAccount,
    updateAccountLabel,
    deleteAccount,
    switchAccount,
    addNewAccount,
    cancelAddAccount,
    getActiveCliProcesses,
    getActiveGuiProcesses
  };
}

module.exports = {
  createAccountSwitcher,
  isAgyCliProcess,
  makeSlotId
};
