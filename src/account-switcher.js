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
const { getDefaultStateDbPath, hasGuiStorage, readGuiIdentity, readGuiSnapshot } = require('./gui-state-store');
const { normalizeEmail, listProcessesSync, listProcessesAsync, fail } = require('./shared');

const VAULT_META_FILE = 'vault-meta.json';
const LAST_SWITCH_FILE = 'last-switch.json';

function isAgyCliProcess(proc) {
  if (!proc) return false;
  const comm = String(proc.comm || '');
  const args = String(proc.args || '');
  if (/agy-daddy-host|plugin-worker|Antigravity\.app|cold-switch-helper/i.test(`${comm} ${args}`)) return false;
  return /(?:^|\/)agy(?:\s|$)/i.test(comm) || /\bagy\s+(?:chat|run|exec|login|auth|status)\b/i.test(args);
}

function makeSlotId(email) {
  const hash = crypto.createHash('sha256').update(String(email)).digest('hex').slice(0, 12);
  const safePrefix = String(email).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 24);
  return `slot_${safePrefix}_${hash}`;
}

function sanitizeAccountList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((a) => a && typeof a === 'object' && typeof a.id === 'string' && typeof a.slotId === 'string')
    .map((a) => ({
      id: a.id,
      slotId: a.slotId,
      email: a.email,
      label: a.label || a.email,
      tier: a.tier || 'standard',
      savedAt: a.savedAt || null,
      lastSwitchedAt: a.lastSwitchedAt || null
    }));
}

function defaultSpawnHelper(jobFilePath) {
  const child = cp.spawn(process.execPath, [path.join(__dirname, 'cold-switch-helper.js'), '--job-file', jobFilePath], {
    detached: true,
    stdio: 'ignore'
  });
  child.unref();
  return { spawned: true, pid: child.pid || null };
}

function createAccountSwitcher(options = {}) {
  const storage = options.storage;
  const keychain = options.keychain || createKeychainAdapter();
  const customListProcesses = typeof options.listProcesses === 'function' ? options.listProcesses : null;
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
  /** @type {Promise<any> | null} */
  let inFlightState = null;

  const readMeta = () => {
    const res = storage.readJson(VAULT_META_FILE, { version: 2, cli: { accounts: [], activeAccountId: null }, gui: { accounts: [], activeAccountId: null } });
    const data = res?.data && typeof res.data === 'object' ? res.data : {};
    if (data.cli && typeof data.cli === 'object') {
      return {
        version: 2,
        cli: { accounts: sanitizeAccountList(data.cli.accounts), activeAccountId: typeof data.cli.activeAccountId === 'string' ? data.cli.activeAccountId : null },
        gui: { accounts: sanitizeAccountList(data.gui?.accounts), activeAccountId: typeof data.gui?.activeAccountId === 'string' ? data.gui.activeAccountId : null }
      };
    }
    return {
      version: 2,
      cli: { accounts: sanitizeAccountList(data.accounts), activeAccountId: typeof data.activeAccountId === 'string' ? data.activeAccountId : null },
      gui: { accounts: [], activeAccountId: null }
    };
  };

  const writeMeta = (meta) => storage.writeJson(VAULT_META_FILE, {
    version: 2,
    cli: { accounts: sanitizeAccountList(meta.cli?.accounts), activeAccountId: meta.cli?.activeAccountId || null },
    gui: { accounts: sanitizeAccountList(meta.gui?.accounts), activeAccountId: meta.gui?.activeAccountId || null }
  });

  const readLastSwitch = () => { const r = storage.readJson(LAST_SWITCH_FILE, null); return r?.exists && r?.data ? r.data : null; };
  const writeLastSwitch = (p) => storage.writeJson(LAST_SWITCH_FILE, p);
  const getProcsSync = () => { try { return (customListProcesses || listProcessesSync)(); } catch { return []; } };
  const getProcsAsync = async () => { try { return customListProcesses ? customListProcesses() : await listProcessesAsync(); } catch { return []; } };
  const getActiveCliProcesses = () => getProcsSync().filter(isAgyCliProcess);
  const getActiveGuiProcesses = () => getProcsSync().filter((p) => isAntigravityRuntimeProcess(p, process.pid));
  const isRemoteSshSession = (s) => Boolean(s?.isRemoteSsh || process.env.SSH_CONNECTION || process.env.SSH_TTY);

  async function guardBase(requireConfirm, confirm) {
    if (!keychain.supported) return fail('KEYCHAIN_UNSUPPORTED_PLATFORM', `Keychain is not supported on ${keychain.platform}`, { platform: keychain.platform });
    const session = await getSessionInfo();
    if (isRemoteSshSession(session)) return fail('SSH_UNSUPPORTED', 'Zero-Patch mode does not support in-place account switching over built-in Remote SSH.');
    if (requireConfirm && confirm !== true) return fail('CONFIRM_REQUIRED', 'Account switch requires explicit user confirmation.');
    return { ok: true, session, settings: getSettings() };
  }

  function upsertAccount(meta, pool, { email, slotId, idPrefix, label, tier, setActive }) {
    const bucket = meta[pool];
    const idx = bucket.accounts.findIndex((a) => normalizeEmail(a.email) === email);
    const existing = idx >= 0 ? bucket.accounts[idx] : null;
    const record = {
      id: existing ? existing.id : `${idPrefix}_${crypto.randomBytes(6).toString('hex')}`,
      slotId: existing ? existing.slotId : slotId,
      email,
      label: (typeof label === 'string' && label.trim()) || existing?.label || email,
      tier: tier || existing?.tier || 'standard',
      savedAt: new Date().toISOString(),
      lastSwitchedAt: existing?.lastSwitchedAt || null
    };
    if (idx >= 0) bucket.accounts[idx] = record;
    else bucket.accounts.push(record);
    if (setActive) bucket.activeAccountId = record.id;
    writeMeta(meta);
    return { record, updated: idx >= 0 };
  }

  async function computeState() {
    const meta = readMeta();
    const guiIdentity = readGuiIdentity({ dbPath, homeDir, fs: fsMod, runSqlite });
    const guiActiveEmail = normalizeEmail(guiIdentity.email);

    // Parallelize independent IO: RPC session, keychain slot probe, and single non-blocking `ps`
    const [session, officialProbe, allProcs] = await Promise.all([
      getSessionInfo(),
      keychain.probeOfficialSlot(),
      getProcsAsync()
    ]);

    const rpcEmail = normalizeEmail(session?.email);
    const rpcTier = normalizeDisplayTier(session?.tier);
    if (rpcEmail && rpcTier) {
      let dirty = false;
      for (const acc of [...meta.cli.accounts, ...meta.gui.accounts]) {
        if (normalizeEmail(acc.email) === rpcEmail && acc.tier !== rpcTier) { acc.tier = rpcTier; dirty = true; }
      }
      if (dirty) writeMeta(meta);
    }

    // CLI identity truth comes from the official CLI keychain slot; only fall back to rpcEmail when keychain has no email.
    let keychainCliEmail = null;
    if (keychain.supported && officialProbe?.exists && typeof keychain.probeOfficialIdentity === 'function') {
      const idRes = await keychain.probeOfficialIdentity().catch(() => null);
      if (idRes?.ok && idRes.email) keychainCliEmail = normalizeEmail(idRes.email);
    }
    const cliActiveEmail = keychainCliEmail || rpcEmail || null;

    const [enrichedCliAccounts, enrichedGuiAccounts] = await Promise.all([
      Promise.all(meta.cli.accounts.map(async (acc) => ({
        ...acc,
        vaultExists: Boolean((await keychain.probeVaultSlot(acc.slotId))?.exists),
        isActive: Boolean(cliActiveEmail && normalizeEmail(acc.email) === cliActiveEmail)
      }))),
      Promise.all(meta.gui.accounts.map(async (acc) => ({
        ...acc,
        vaultExists: Boolean((await keychain.probeGuiVaultSlot(acc.slotId))?.exists),
        isActive: Boolean(guiActiveEmail && normalizeEmail(acc.email) === guiActiveEmail)
      })))
    ]);

    let sessionDiagnostic = null;
    if (session?.rpcOk === false && !cliActiveEmail) {
      sessionDiagnostic = {
        code: session.diagnosticCode || 'RPC_FAILED',
        detail: session.diagnosticDetail || null,
        message: session.diagnosticMessage || 'Failed to connect to LanguageServer'
      };
    } else if (!cliActiveEmail && keychain.supported && !officialProbe?.exists) {
      sessionDiagnostic = { code: 'OFFICIAL_SLOT_MISSING', message: 'Official keychain credential slot (gemini / antigravity) was not found' };
    } else if (!cliActiveEmail && keychain.supported && officialProbe?.exists) {
      sessionDiagnostic = { code: session?.diagnosticCode || 'SESSION_UNAUTHENTICATED', message: 'Official keychain slot exists, but no account email was found' };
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
      tier: normalizeDisplayTier(guiIdentity.tier) || (rpcEmail && guiActiveEmail && rpcEmail === guiActiveEmail ? rpcTier : null),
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
      cli: { officialSlotExists: Boolean(officialProbe?.exists), activeSession: cliActiveSession, sessionDiagnostic, accounts: enrichedCliAccounts, activeAccountId: meta.cli.activeAccountId },
      gui: { dbExists: Boolean(guiIdentity.dbExists), activeSession: guiActiveSession, accounts: enrichedGuiAccounts, activeAccountId: meta.gui.activeAccountId },
      activeCliCount: allProcs.filter(isAgyCliProcess).length,
      activeGuiCount: allProcs.filter((p) => isAntigravityRuntimeProcess(p, process.pid)).length,
      addingAccount: Boolean(isolatedLoginRunner.isInProgress?.()),
      addingGuiAccount: Boolean(isolatedGuiLoginRunner.isInProgress?.()),
      lastSwitchResult: readLastSwitch()
    };
  }

  function getState() {
    if (inFlightState) return inFlightState;
    inFlightState = computeState().finally(() => { inFlightState = null; });
    return inFlightState;
  }

  async function saveCurrentGuiAccount({ label = null } = {}) {
    const guard = await guardBase(false, false);
    if (!guard.ok) return guard;
    const snapRes = readGuiSnapshot({ dbPath, homeDir, fs: fsMod, runSqlite });
    if (!snapRes.ok) return snapRes;
    const resolvedEmail = normalizeEmail(snapRes.identity?.email);
    if (!resolvedEmail) return fail('IDENTITY_UNKNOWN', 'Unable to determine GUI account email.');

    const meta = readMeta();
    const existing = meta.gui.accounts.find((a) => normalizeEmail(a.email) === resolvedEmail);
    const slotId = existing ? existing.slotId : makeSlotId(resolvedEmail);
    const fallbackLabel = (typeof label === 'string' && label.trim()) || snapRes.identity?.name || resolvedEmail;
    const writeRes = await keychain.writeGuiVaultSlot({ slotId, secret: JSON.stringify(snapRes.snapshot), label: fallbackLabel });
    if (!writeRes.ok) return writeRes;

    const rpcEmail = normalizeEmail(guard.session?.email);
    const tier = normalizeDisplayTier(snapRes.identity?.tier) || (rpcEmail === resolvedEmail ? normalizeDisplayTier(guard.session?.tier) : null);
    const { record } = upsertAccount(meta, 'gui', { email: resolvedEmail, slotId, idPrefix: 'gui', label: label || existing?.label || fallbackLabel, tier, setActive: true });
    return { ok: true, pool: 'gui', account: record };
  }

  async function saveCurrentAccount({ pool = 'cli', label = null } = {}) {
    if (pool === 'gui') return saveCurrentGuiAccount({ label });
    const guard = await guardBase(false, false);
    if (!guard.ok) return guard;

    const officialProbe = await keychain.probeOfficialSlot();
    if (!officialProbe.exists) {
      if (officialProbe.code === 'KEYCHAIN_NO_DEFAULT') return fail('KEYCHAIN_NO_DEFAULT', 'No default system keychain was found.');
      if (officialProbe.code === 'KEYCHAIN_LOCKED') return fail('KEYCHAIN_LOCKED', 'System keychain is locked.');
      return fail('NO_ACTIVE_KEYCHAIN_CREDENTIAL', 'No active Antigravity credential found in system keychain.');
    }

    const rpcEmail = guard.session?.rpcOk !== false ? normalizeEmail(guard.session?.email) : null;
    const idRes = await keychain.probeOfficialIdentity();
    const keychainEmail = normalizeEmail(idRes?.email);
    const guiEmail = normalizeEmail(readGuiIdentity({ dbPath, homeDir, fs: fsMod, runSqlite }).email);
    // In dual-pool mode, GetUserStatus RPC belongs to the running Antigravity GUI; never let a different
    // GUI account email block saving the genuinely signed-in CLI keychain account.
    const isDualPoolDifferentGuiRpc = Boolean(rpcEmail && guiEmail && rpcEmail === guiEmail && keychainEmail && keychainEmail !== rpcEmail);
    const resolvedEmail = isDualPoolDifferentGuiRpc ? keychainEmail : (rpcEmail || keychainEmail || null);
    if (!resolvedEmail) return fail('IDENTITY_UNKNOWN', 'Unable to determine account email from session or keychain.');

    const expectedEmail = !isDualPoolDifferentGuiRpc && guard.settings.verifyIdentityBeforeBackup !== false && rpcEmail ? rpcEmail : null;
    const meta = readMeta();
    const existing = meta.cli.accounts.find((a) => normalizeEmail(a.email) === resolvedEmail);
    const slotId = existing ? existing.slotId : makeSlotId(resolvedEmail);
    const backupRes = await keychain.backupOfficialToVault({ slotId, expectedEmail, label: label || resolvedEmail });
    if (!backupRes.ok) return backupRes;

    const matchedTier = normalizeEmail(guard.session?.email) === resolvedEmail ? normalizeDisplayTier(guard.session?.tier) : null;
    const { record } = upsertAccount(meta, 'cli', { email: resolvedEmail, slotId, idPrefix: 'acc', label, tier: matchedTier, setActive: true });
    return { ok: true, pool: 'cli', account: record };
  }

  function updateAccountLabel({ pool, accountId, label, syncEmail = false }) {
    const cleanLabel = typeof label === 'string' ? label.trim() : '';
    if (!cleanLabel) return fail('INVALID_LABEL', 'Label must not be empty');
    const meta = readMeta();
    const targetPool = pool === 'gui' ? meta.gui : pool === 'cli' ? meta.cli : (meta.cli.accounts.some((a) => a.id === accountId) ? meta.cli : meta.gui);
    const otherPool = targetPool === meta.gui ? meta.cli : meta.gui;
    const target = targetPool.accounts.find((a) => a.id === accountId);
    if (!target) return fail('ACCOUNT_NOT_FOUND', 'Account not found in Vault');
    target.label = cleanLabel;
    if (syncEmail === true) {
      const targetEmail = normalizeEmail(target.email);
      if (targetEmail) {
        for (const other of otherPool.accounts) {
          if (normalizeEmail(other.email) === targetEmail) other.label = cleanLabel;
        }
      }
    }
    writeMeta(meta);
    return { ok: true, account: target };
  }

  /** @param {any} [opts] */
  async function deleteAccount({ pool, accountId, confirm = false } = {}) {
    if (confirm !== true) return fail('CONFIRM_REQUIRED', 'Two-step confirmation is required before deleting a Vault account.');
    const meta = readMeta();
    const resolvedPool = pool === 'gui' ? 'gui' : pool === 'cli' ? 'cli' : (meta.gui.accounts.some((a) => a.id === accountId) ? 'gui' : 'cli');
    const poolObj = meta[resolvedPool];
    const idx = poolObj.accounts.findIndex((a) => a.id === accountId);
    if (idx < 0) return fail('ACCOUNT_NOT_FOUND', 'Account not found in Vault');
    const delRes = resolvedPool === 'gui'
      ? await keychain.deleteGuiVaultSlot({ slotId: poolObj.accounts[idx].slotId })
      : await keychain.deleteVaultSlot({ slotId: poolObj.accounts[idx].slotId });
    if (!delRes.ok) return delRes;
    poolObj.accounts.splice(idx, 1);
    if (poolObj.activeAccountId === accountId) poolObj.activeAccountId = null;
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

  /** @param {any} [opts] */
  async function switchCliAccount({ accountId, confirm = false } = {}) {
    const guard = await guardBase(true, confirm);
    if (!guard.ok) return guard;
    if (guard.settings.requireCliCheck !== false) {
      const cliProcs = getActiveCliProcesses();
      if (cliProcs.length > 0) {
        return fail('ACTIVE_CLI_PROCESS', `Detected ${cliProcs.length} running agy CLI process(es). Stop them before switching CLI account.`, {
          count: cliProcs.length,
          pids: cliProcs.map((p) => p.pid)
        });
      }
    }
    const meta = readMeta();
    const target = meta.cli.accounts.find((a) => a.id === accountId);
    if (!target) return fail('ACCOUNT_NOT_FOUND', 'Target CLI account not found in Vault');
    if (!(await keychain.probeVaultSlot(target.slotId)).exists) {
      return fail('VAULT_CREDENTIAL_MISSING', `Keychain credential missing for ${target.email}`, { email: target.email });
    }

    let fromAccountId = meta.cli.activeAccountId;
    if ((await keychain.probeOfficialSlot()).exists) {
      const saveRes = await saveCurrentAccount({ pool: 'cli' });
      if (!saveRes.ok && saveRes.code !== 'NO_ACTIVE_KEYCHAIN_CREDENTIAL' && saveRes.code !== 'IDENTITY_UNKNOWN') return saveRes;
      if (saveRes.ok) fromAccountId = saveRes.account.id;
    }

    const restoreRes = await keychain.restoreVaultToOfficial({ slotId: target.slotId });
    if (!restoreRes.ok) return restoreRes;

    const latest = readMeta();
    const latestTarget = latest.cli.accounts.find((a) => a.id === target.id) || target;
    latestTarget.lastSwitchedAt = new Date().toISOString();
    latest.cli.activeAccountId = target.id;
    writeMeta(latest);
    writeLastSwitch({ ok: true, code: 'CLI_SWITCH_OK', mode: 'cli-switch', pool: 'cli', fromAccountId: fromAccountId || null, toAccountId: target.id, finishedAt: new Date().toISOString() });
    return { ok: true, mode: 'cli-switch', pool: 'cli', targetAccountId: target.id, targetEmail: target.email };
  }

  /** @param {any} [opts] */
  async function switchGuiAccount({ accountId, confirm = false } = {}) {
    const guard = await guardBase(true, confirm);
    if (!guard.ok) return guard;
    const meta = readMeta();
    const target = meta.gui.accounts.find((a) => a.id === accountId);
    if (!target) return fail('ACCOUNT_NOT_FOUND', 'Target GUI account not found in Vault');
    if (!(await keychain.probeGuiVaultSlot(target.slotId)).exists) {
      return fail('VAULT_CREDENTIAL_MISSING', `GUI Keychain credential missing for ${target.email}`, { email: target.email });
    }
    if (!hasGuiStorage({ dbPath, homeDir, fs: fsMod })) return fail('GUI_DB_MISSING', 'Antigravity GUI credential storage was not found.');

    let fromAccountId = meta.gui.activeAccountId;
    let fromSlotId = null;
    const currentGui = readGuiIdentity({ dbPath, homeDir, fs: fsMod, runSqlite });
    if (currentGui.ok && currentGui.authenticated && currentGui.email) {
      const saveRes = await saveCurrentGuiAccount();
      if (!saveRes.ok && saveRes.code !== 'IDENTITY_UNKNOWN') return saveRes;
      if (saveRes.ok) { fromAccountId = saveRes.account.id; fromSlotId = saveRes.account.slotId; }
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

    const markGuiSwitched = () => {
      const latest = readMeta();
      const latestTarget = latest.gui.accounts.find((a) => a.id === target.id) || target;
      latestTarget.lastSwitchedAt = new Date().toISOString();
      latest.gui.activeAccountId = target.id;
      writeMeta(latest);
    };

    if (getActiveGuiProcesses().length === 0) {
      const offlineRes = await runOfflineColdSwitch({ ...job, skipStop: true, skipRelaunch: true }, { fs: fsMod, keychain, runSqlite });
      if (!offlineRes.ok) return offlineRes;
      markGuiSwitched();
      return { ok: true, mode: 'gui-switch-offline', pool: 'gui', targetAccountId: target.id, targetEmail: target.email, relaunched: false };
    }

    markGuiSwitched();
    const spawnRes = spawnHelper(writeJobFile(job));
    return { ok: true, mode: 'gui-switch', pool: 'gui', targetAccountId: target.id, targetEmail: target.email, relaunched: true, helperPid: spawnRes?.pid || null };
  }

  async function probeOfficialSnapshot() {
    const exists = Boolean((await keychain.probeOfficialSlot())?.exists);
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

  async function saveIsolatedAdd(pool, opts, loginRes, addToken) {
    if (addToken?.cancelled) return fail('ADD_ACCOUNT_CANCELLED', 'Add-account authentication was cancelled.');
    const resolvedEmail = normalizeEmail(loginRes.identity?.email);
    if (!resolvedEmail) return fail('IDENTITY_UNKNOWN', `Unable to determine account email from isolated ${pool === 'gui' ? 'GUI ' : ''}login.`);
    const meta = readMeta();
    const existing = meta[pool].accounts.find((a) => normalizeEmail(a.email) === resolvedEmail);
    const slotId = existing ? existing.slotId : makeSlotId(resolvedEmail);
    const label = (typeof opts.label === 'string' && opts.label.trim()) || existing?.label || resolvedEmail;
    if (addToken?.cancelled) return fail('ADD_ACCOUNT_CANCELLED', 'Add-account authentication was cancelled.');
    const writeRes = pool === 'gui'
      ? await keychain.writeGuiVaultSlot({ slotId, secret: JSON.stringify(loginRes.snapshot), label })
      : await keychain.writeVaultSlot({ slotId, secret: loginRes.secret, label });
    if (!writeRes.ok) return writeRes;
    const { record, updated } = upsertAccount(meta, pool, { email: resolvedEmail, slotId, idPrefix: 'acc', label, tier: existing?.tier || 'standard', setActive: false });
    return { ok: true, mode: pool === 'gui' ? 'gui-add-isolated' : 'add-new', pool, account: record, updated };
  }

  async function addNewGuiAccount(opts = {}) {
    const guard = await guardBase(false, false);
    if (!guard.ok) return guard;
    const addToken = !currentGuiAddToken ? { cancelled: false } : null;
    if (addToken) currentGuiAddToken = addToken;
    try {
      const loginPromise = isolatedGuiLoginRunner.run({ appPath: guard.settings.antigravityAppPath || '/Applications/Antigravity.app', timeoutMs: opts.timeoutMs });
      if (onStateChange) void Promise.resolve().then(() => onStateChange());
      const loginRes = await loginPromise;
      return loginRes.ok ? saveIsolatedAdd('gui', opts, loginRes, addToken) : loginRes;
    } finally {
      if (addToken && currentGuiAddToken === addToken) currentGuiAddToken = null;
    }
  }

  async function addNewAccount(opts = {}) {
    if (opts.pool === 'gui') return addNewGuiAccount(opts);
    const guard = await guardBase(false, false);
    if (!guard.ok) return guard;
    const before = await probeOfficialSnapshot();
    const addToken = !currentAddToken ? { cancelled: false } : null;
    if (addToken) currentAddToken = addToken;
    try {
      const loginPromise = isolatedLoginRunner.run({ timeoutMs: opts.timeoutMs });
      if (onStateChange) void Promise.resolve().then(() => onStateChange());
      const loginRes = await loginPromise;
      const after = await probeOfficialSnapshot();
      const drifted = before.exists !== after.exists || (before.exists && ((before.email && after.email && before.email !== after.email) || (before.sub && after.sub && before.sub !== after.sub)));
      if (drifted) {
        return fail('OFFICIAL_SLOT_DRIFT_DETECTED', 'Official keychain slot changed during isolated agy login; aborted to prevent credential inconsistency.', {
          beforeExists: before.exists, afterExists: after.exists, beforeEmail: before.email, afterEmail: after.email, causeCode: loginRes.ok ? null : (loginRes.code || null)
        });
      }
      return loginRes.ok ? saveIsolatedAdd('cli', opts, loginRes, addToken) : loginRes;
    } finally {
      if (addToken && currentAddToken === addToken) currentAddToken = null;
    }
  }

  function cancelAddAccount(opts = {}) {
    const cancelPool = (runner, token) => {
      const res = runner.cancel();
      if (token) {
        if (res?.ok) token.cancelled = true;
        else if (res?.code === 'NO_ACTIVE_ADD_ACCOUNT') { token.cancelled = true; return { ok: true, code: 'ADD_ACCOUNT_CANCELLED' }; }
      }
      return res;
    };
    if (opts?.pool === 'gui') return cancelPool(isolatedGuiLoginRunner, currentGuiAddToken);
    if (opts?.pool === 'cli') return cancelPool(isolatedLoginRunner, currentAddToken);
    return (isolatedGuiLoginRunner.isInProgress?.() || currentGuiAddToken)
      ? cancelPool(isolatedGuiLoginRunner, currentGuiAddToken)
      : cancelPool(isolatedLoginRunner, currentAddToken);
  }

  return {
    getState,
    saveCurrentAccount,
    updateAccountLabel,
    deleteAccount,
    /** @param {any} [opts] */
    switchAccount: ({ pool = 'cli', accountId, confirm = false } = {}) =>
      pool === 'gui' ? switchGuiAccount({ accountId, confirm }) : switchCliAccount({ accountId, confirm }),
    addNewAccount,
    cancelAddAccount,
    getActiveCliProcesses,
    getActiveGuiProcesses
  };
}

module.exports = { createAccountSwitcher, isAgyCliProcess, makeSlotId };
