'use strict';

const cp = require('node:child_process');
const { createAccountSwitcher } = require('./account-switcher');
const { GUI_ISOLATION_ENV, buildCleanLaunchEnv } = require('./cold-switch-helper');
const { buildTrayMenuDef } = require('./tray-menu');
const { extractLocaleFromState, normalizeLocale, normalizeDisplayTier, t } = require('./i18n');

const DEFAULT_SETTINGS = Object.freeze({
  showTopbarBadge: true,
  requireCliCheck: true,
  verifyIdentityBeforeBackup: true,
  preserveOnboardingPerAccount: true,
  launcherCommand: 'agy-daddy',
  antigravityAppPath: '/Applications/Antigravity.app',
  coldStopTimeoutSec: 15,
  accentPreset: 'neutral',
  accentCustomHex: ''
});

const PANEL_REQUEST_TTL_MS = 30000;
const DEFAULT_PANEL_EVENTS_TIMEOUT_MS = 25000;
const MIN_PANEL_EVENTS_TIMEOUT_MS = 50;
const MAX_PANEL_EVENTS_TIMEOUT_MS = 25000;
const RPC_TIMEOUT_MS = 8000;
const GET_USER_STATUS_BODY = Object.freeze({ metadata: { ideName: 'antigravity', extensionName: 'antigravity' } });

let disposers = [];

function sanitizeRpcErrorMessage(err) {
  return String(err?.message || err || 'RPC request failed')
    .replace(/(?:Bearer\s+)?eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_JWT]')
    .replace(/(?:token|secret|password|authorization)\s*[:=]\s*\S+/gi, '[REDACTED]')
    .slice(0, 160);
}

function classifyRpcDiagnostic(err) {
  const code = String(err?.code || '').toUpperCase();
  const msg = String(err?.message || '');
  const detail = sanitizeRpcErrorMessage(err);
  if (code.includes('TIMEOUT') || /timed?\s*out/i.test(msg)) {
    return { diagnosticCode: 'RPC_TIMEOUT', diagnosticDetail: detail, diagnosticMessage: `LanguageServer GetUserStatus timed out (${detail})` };
  }
  if (code === 'ECONNREFUSED' || /ECONNREFUSED|unavailable|not ready|discover/i.test(msg)) {
    return { diagnosticCode: 'RPC_UNAVAILABLE', diagnosticDetail: detail, diagnosticMessage: `LanguageServer is not ready yet (${detail})` };
  }
  return { diagnosticCode: 'RPC_FAILED', diagnosticDetail: detail, diagnosticMessage: `GetUserStatus request failed: ${detail}` };
}

function parseUserStatus(raw) {
  if (!raw || typeof raw !== 'object') return { email: null, tier: null, isRemoteSsh: false };
  const user = raw.userStatus || raw.user || raw;
  const email = user.email || user.userEmail || user.accountEmail || raw.email || null;
  const tier = normalizeDisplayTier(
    user.userTier?.name || user.userTier?.id || user.planStatus?.planInfo?.planName ||
    user.planStatus?.planInfo?.teamsTier || user.tier || user.plan || null
  );
  return { email, tier, isRemoteSsh: Boolean(raw.isRemoteSsh || raw.remoteAuthority) };
}

function focusOrLaunchAntigravity({
  settings = DEFAULT_SETTINGS,
  switcher = null,
  spawn = undefined,
  platform = process.platform,
  testMode = process.env.AGY_DADDY_TEST_MODE === '1'
} = {}) {
  if (testMode && !spawn) return { ok: true, skipped: true };
  const spawnFn = spawn || cp.spawn;
  const appPath = String(settings?.antigravityAppPath || '/Applications/Antigravity.app').trim() || '/Applications/Antigravity.app';
  const launcherCommand = String(settings?.launcherCommand || '').trim();
  const env = /** @type {NodeJS.ProcessEnv} */ (buildCleanLaunchEnv(process.env));
  const guiRunning = Boolean(switcher?.getActiveGuiProcesses?.().length > 0);
  const launch = (bin, args) => {
    const child = spawnFn(bin, args, { detached: true, stdio: 'ignore', env });
    child?.on?.('error', () => {});
    child?.unref?.();
  };

  try {
    if (guiRunning) {
      if (platform !== 'darwin') return { ok: true, action: 'focus-unsupported' };
      launch('open', ['-a', appPath]);
      return { ok: true, action: 'focus', appPath };
    }
    if (launcherCommand) {
      launch(launcherCommand, []);
      return { ok: true, action: 'launch', command: launcherCommand };
    }
    if (platform === 'darwin') {
      launch('open', ['--env', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1', '-a', appPath]);
      return { ok: true, action: 'launch', appPath };
    }
    return { ok: false, action: 'launch-unsupported' };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

async function activate(host) {
  const readSettings = () => ({ ...DEFAULT_SETTINGS, ...(host.settings?.get?.() || {}) });

  async function getSessionInfo() {
    if (!host.rpc?.call) {
      return { email: null, tier: null, isRemoteSsh: false, rpcOk: false, diagnosticCode: 'RPC_UNAVAILABLE', diagnosticDetail: 'Host RPC unavailable', diagnosticMessage: 'Host RPC capability is unavailable' };
    }
    try {
      const parsed = parseUserStatus(await host.rpc.call('GetUserStatus', GET_USER_STATUS_BODY, { timeoutMs: RPC_TIMEOUT_MS, retryOnTimeout: false }));
      return { ...parsed, rpcOk: true, diagnosticCode: parsed.email ? null : 'SESSION_UNAUTHENTICATED', diagnosticMessage: null };
    } catch (err) {
      return { email: null, tier: null, isRemoteSsh: false, rpcOk: false, ...classifyRpcDiagnostic(err) };
    }
  }

  let currentLocale = normalizeLocale(extractLocaleFromState(host.state?.get?.('state:host.locale@1'))) || 'zh-CN';
  let trayHandle = null;
  let postSwitchTimer = null;
  let disposed = false;
  let panelOpenSeq = 0;
  let lastPanelRequest = null;
  let lastPublishedState = null;
  const panelEventWaiters = new Set();

  const getActivePendingPanelRequest = () =>
    lastPanelRequest && Date.now() - lastPanelRequest.at <= PANEL_REQUEST_TTL_MS ? lastPanelRequest : null;

  const buildPanelEventsPayload = (request, extra = {}) => ({
    ok: true,
    channel: 'accounts-panel-events',
    seq: request ? request.seq : panelOpenSeq,
    request: request || null,
    ...(request && lastPublishedState ? { state: lastPublishedState } : {}),
    ...extra
  });

  function flushPanelWaiters(request) {
    for (const w of Array.from(panelEventWaiters)) {
      if (request.seq > w.afterSeq) {
        panelEventWaiters.delete(w);
        clearTimeout(w.timer);
        w.resolve(buildPanelEventsPayload(request));
      }
    }
  }

  function closeAllPanelWaiters() {
    for (const w of Array.from(panelEventWaiters)) {
      panelEventWaiters.delete(w);
      clearTimeout(w.timer);
      w.resolve(buildPanelEventsPayload(null, { closed: true }));
    }
  }

  function waitForPanelEvent(body = {}) {
    if (disposed) return Promise.resolve(buildPanelEventsPayload(null, { closed: true }));
    const afterSeq = Number.isFinite(Number(body?.afterSeq)) ? Number(body.afterSeq) : 0;
    const rawTimeout = Number(body?.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout)
      ? Math.max(MIN_PANEL_EVENTS_TIMEOUT_MS, Math.min(MAX_PANEL_EVENTS_TIMEOUT_MS, Math.floor(rawTimeout)))
      : DEFAULT_PANEL_EVENTS_TIMEOUT_MS;
    const pending = getActivePendingPanelRequest();
    if (pending && pending.seq > afterSeq) return Promise.resolve(buildPanelEventsPayload(pending));
    return new Promise((resolve) => {
      const waiter = { afterSeq, resolve, timer: null };
      waiter.timer = setTimeout(() => { panelEventWaiters.delete(waiter); resolve(buildPanelEventsPayload(null, { timeout: true })); }, timeoutMs);
      waiter.timer.unref?.();
      panelEventWaiters.add(waiter);
    });
  }

  const testKeychain = process.env.AGY_DADDY_TEST_MODE === '1'
    ? {
        platform: process.platform,
        supported: true,
        probeOfficialSlot: async () => ({ exists: false }),
        probeVaultSlot: async () => ({ exists: false }),
        probeGuiVaultSlot: async () => ({ exists: false }),
        probeOfficialIdentity: async () => ({ ok: false, code: 'KEYCHAIN_ITEM_NOT_FOUND' })
      }
    : undefined;

  const switcher = createAccountSwitcher({
    storage: host.storage,
    ...(testKeychain ? { keychain: testKeychain } : {}),
    getSettings: readSettings,
    getSessionInfo,
    onStateChange: () => { void publishState(); }
  });

  async function syncTrayMenu(state) {
    if (disposed || !host.tray?.registerMenuItem) return;
    const def = buildTrayMenuDef(state, {
      onOpenPanel: (p) => serviceMethods.openPanel({ source: 'tray', ...(p || {}) }),
      onSaveCurrent: (p) => serviceMethods.saveCurrent(p),
      onSwitchAccount: (p) => serviceMethods.switchAccount(p),
      onAddNewAccount: (p) => serviceMethods.addNewAccount(p),
      onCancelAddAccount: () => serviceMethods.cancelAddAccount(),
      onDeleteAccount: (p) => serviceMethods.deleteAccount(p),
      onRefresh: () => serviceMethods.getState()
    }, { locale: currentLocale });
    if (!trayHandle) trayHandle = await host.tray.registerMenuItem(def);
    else await trayHandle.update(def);
  }

  function schedulePostHelperRefresh(res) {
    if (!res?.helperPid || disposed) return;
    if (postSwitchTimer) clearTimeout(postSwitchTimer);
    postSwitchTimer = setTimeout(() => { postSwitchTimer = null; if (!disposed) void publishState().catch(() => {}); }, 3000);
  }

  async function publishState() {
    if (disposed) return null;
    const state = await switcher.getState();
    const enriched = { ...state, panelOpenSeq, pendingPanelRequest: getActivePendingPanelRequest() };
    lastPublishedState = enriched;
    host.state.set('state:accounts.vault@1', { ...enriched, settings: readSettings(), updatedAt: new Date().toISOString() });
    await syncTrayMenu(state).catch(() => {});
    return enriched;
  }

  const withRefresh = (fn, withPostHelper = false) => async (payload = {}) => {
    const res = await fn(payload);
    await publishState();
    if (withPostHelper) schedulePostHelperRefresh(res);
    return res;
  };

  const serviceMethods = {
    getState: () => publishState(),
    async openPanel(payload = {}) {
      const source = typeof payload?.source === 'string' && payload.source.trim() ? payload.source.trim() : 'command';
      const pool = payload?.pool === 'gui' || payload?.pool === 'cli' ? payload.pool : null;
      lastPanelRequest = { seq: ++panelOpenSeq, source, pool, at: Date.now() };
      const rendererWaiters = panelEventWaiters.size;
      flushPanelWaiters(lastPanelRequest);
      try { host.events?.emit?.('accounts:open-panel@1', lastPanelRequest); } catch {}
      if (source === 'tray') focusOrLaunchAntigravity({ settings: readSettings(), switcher });
      void publishState().catch(() => {});
      return { ok: true, opened: true, seq: lastPanelRequest.seq, source, rendererWaiters, message: t(currentLocale, 'feedback.panelOpened') };
    },
    saveCurrent: withRefresh((p) => switcher.saveCurrentAccount(p)),
    updateLabel: withRefresh((p) => switcher.updateAccountLabel(p)),
    deleteAccount: withRefresh((p) => switcher.deleteAccount(p)),
    switchAccount: withRefresh((p) => switcher.switchAccount(p), true),
    addNewAccount: withRefresh((p) => switcher.addNewAccount(p), true),
    cancelAddAccount: withRefresh((p) => switcher.cancelAddAccount(p))
  };

  let stopLaunchEnv = null;
  if (host.hooks?.register) {
    try {
      stopLaunchEnv = host.hooks.register('hostLaunchEnv', () => ({ ...GUI_ISOLATION_ENV }));
    } catch {}
  }

  const stopLocale = host.state?.subscribe?.('state:host.locale@1', (val) => {
    const next = extractLocaleFromState(val);
    if (next && next !== currentLocale) { currentLocale = next; void publishState().catch(() => {}); }
  });
  const stopSettings = host.settings?.onChange?.(() => { void publishState(); });
  const stopSvc = await host.services.provide('accounts', serviceMethods, { realm: 'node', version: '1.0.0' });
  const stopCmds = await Promise.all([
    host.commands.register('accounts.openPanel', async (opts) => serviceMethods.openPanel(opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : { source: 'settings' })),
    host.commands.register('accounts.saveCurrent', async (opts) => serviceMethods.saveCurrent(opts || {})),
    host.commands.register('accounts.refresh', async () => publishState()),
    host.commands.register('accounts.addNew', async (opts) => serviceMethods.addNewAccount(opts || {}))
  ]);

  /** @type {Array<[string, (body: any) => Promise<any>, Record<string, any>?]>} */
  const routeSpecs = [
    ['/state', () => serviceMethods.getState()],
    ['/open-panel', (b) => serviceMethods.openPanel(b || {})],
    ['/panel-events', (b) => waitForPanelEvent(b || {}), { timeoutMs: 30000 }],
    ['/save-current', (b) => serviceMethods.saveCurrent(b || {})],
    ['/update-label', (b) => serviceMethods.updateLabel(b || {})],
    ['/delete-account', (b) => serviceMethods.deleteAccount(b || {})],
    ['/switch-account', (b) => serviceMethods.switchAccount(b || {})],
    ['/add-new-account', (b) => serviceMethods.addNewAccount(b || {}), { timeoutMs: 210000 }],
    ['/add-cancel', (b) => serviceMethods.cancelAddAccount(b || {})]
  ];
  const stopRoutes = host.bridge?.registerRoute
    ? await Promise.all(routeSpecs.map(([p, h, o]) => host.bridge.registerRoute(p, h, o)))
    : [];

  await publishState();

  disposers.push(
    () => {
      disposed = true;
      closeAllPanelWaiters();
      if (postSwitchTimer) { clearTimeout(postSwitchTimer); postSwitchTimer = null; }
      if (trayHandle?.dispose) { void Promise.resolve(trayHandle.dispose()).catch(() => {}); trayHandle = null; }
    },
    stopLaunchEnv, stopLocale, stopSettings, stopSvc, ...stopCmds, ...stopRoutes
  );
}

async function deactivate() {
  for (const fn of disposers) { try { if (typeof fn === 'function') fn(); } catch {} }
  disposers = [];
}

module.exports = { activate, deactivate, parseUserStatus, sanitizeRpcErrorMessage, classifyRpcDiagnostic, focusOrLaunchAntigravity };
