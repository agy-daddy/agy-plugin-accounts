'use strict';

const cp = require('node:child_process');
const { createAccountSwitcher } = require('./account-switcher');
const { buildCleanLaunchEnv } = require('./cold-switch-helper');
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
const DEFAULT_PANEL_EVENTS_TIMEOUT_MS = 6500;
const MIN_PANEL_EVENTS_TIMEOUT_MS = 50;
const MAX_PANEL_EVENTS_TIMEOUT_MS = 25000;

const RPC_TIMEOUT_MS = 8000;
const GET_USER_STATUS_BODY = Object.freeze({
  metadata: {
    ideName: 'antigravity',
    extensionName: 'antigravity'
  }
});

let disposers = [];

function sanitizeRpcErrorMessage(err) {
  const raw = String(err?.message || err || 'RPC request failed');
  return raw
    .replace(/(?:Bearer\s+)?eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_JWT]')
    .replace(/(?:token|secret|password|authorization)\s*[:=]\s*\S+/gi, '[REDACTED]')
    .slice(0, 160);
}

function classifyRpcDiagnostic(err) {
  const code = String(err?.code || '').toUpperCase();
  const msg = String(err?.message || '');
  const detail = sanitizeRpcErrorMessage(err);
  if (code.includes('TIMEOUT') || /timed?\s*out/i.test(msg)) {
    return {
      diagnosticCode: 'RPC_TIMEOUT',
      diagnosticDetail: detail,
      diagnosticMessage: `LanguageServer GetUserStatus timed out (${detail})`
    };
  }
  if (code === 'ECONNREFUSED' || /ECONNREFUSED|unavailable|not ready|discover/i.test(msg)) {
    return {
      diagnosticCode: 'RPC_UNAVAILABLE',
      diagnosticDetail: detail,
      diagnosticMessage: `LanguageServer is not ready yet (${detail})`
    };
  }
  return {
    diagnosticCode: 'RPC_FAILED',
    diagnosticDetail: detail,
    diagnosticMessage: `GetUserStatus request failed: ${detail}`
  };
}

function parseUserStatus(raw) {
  if (!raw || typeof raw !== 'object') {
    return { email: null, tier: null, isRemoteSsh: false };
  }
  const user = raw.userStatus || raw.user || raw;
  const email =
    user.email ||
    user.userEmail ||
    user.accountEmail ||
    raw.email ||
    null;
  const tier = normalizeDisplayTier(
    user.userTier?.name ||
    user.userTier?.id ||
    user.planStatus?.planInfo?.planName ||
    user.planStatus?.planInfo?.teamsTier ||
    user.tier ||
    user.plan ||
    null
  );
  const isRemoteSsh = Boolean(raw.isRemoteSsh || raw.remoteAuthority);
  return { email, tier, isRemoteSsh };
}

/**
 * @param {{
 *   settings?: Record<string, any>,
 *   switcher?: { getActiveGuiProcesses?: () => any[] } | null,
 *   spawn?: typeof cp.spawn,
 *   platform?: string,
 *   testMode?: boolean
 * }} [opts]
 */
function focusOrLaunchAntigravity({
  settings = DEFAULT_SETTINGS,
  switcher = null,
  spawn = undefined,
  platform = process.platform,
  testMode = process.env.AGY_DADDY_TEST_MODE === '1'
} = {}) {
  if (testMode && !spawn) {
    return { ok: true, skipped: true };
  }
  const spawnFn = spawn || cp.spawn;
  const appPath = String(settings?.antigravityAppPath || '/Applications/Antigravity.app').trim() || '/Applications/Antigravity.app';
  const launcherCommand = String(settings?.launcherCommand || '').trim();
  const cleanEnv = /** @type {NodeJS.ProcessEnv} */ (buildCleanLaunchEnv(process.env));
  const guiRunning = Boolean(switcher?.getActiveGuiProcesses?.().length > 0);

  try {
    if (guiRunning) {
      if (platform !== 'darwin') {
        return { ok: true, action: 'focus-unsupported' };
      }
      const child = spawnFn('open', ['-a', appPath], {
        detached: true,
        stdio: 'ignore',
        env: cleanEnv
      });
      child?.on?.('error', () => {});
      child?.unref?.();
      return { ok: true, action: 'focus', appPath };
    }
    if (launcherCommand) {
      const child = spawnFn(launcherCommand, [], {
        detached: true,
        stdio: 'ignore',
        env: cleanEnv
      });
      child?.on?.('error', () => {});
      child?.unref?.();
      return { ok: true, action: 'launch', command: launcherCommand };
    }
    if (platform === 'darwin') {
      const child = spawnFn('open', ['-a', appPath], {
        detached: true,
        stdio: 'ignore',
        env: cleanEnv
      });
      child?.on?.('error', () => {});
      child?.unref?.();
      return { ok: true, action: 'launch', appPath };
    }
    return { ok: false, action: 'launch-unsupported' };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

async function activate(host) {
  function readSettings() {
    return {
      ...DEFAULT_SETTINGS,
      ...(host.settings?.get?.() || {})
    };
  }

  async function getSessionInfo() {
    if (!host.rpc?.call) {
      return {
        email: null,
        tier: null,
        isRemoteSsh: false,
        rpcOk: false,
        diagnosticCode: 'RPC_UNAVAILABLE',
        diagnosticDetail: 'Host RPC unavailable',
        diagnosticMessage: 'Host RPC capability is unavailable'
      };
    }
    try {
      const res = await host.rpc.call('GetUserStatus', GET_USER_STATUS_BODY, {
        timeoutMs: RPC_TIMEOUT_MS,
        retryOnTimeout: false
      });
      const parsed = parseUserStatus(res);
      return {
        ...parsed,
        rpcOk: true,
        diagnosticCode: parsed.email ? null : 'SESSION_UNAUTHENTICATED',
        diagnosticMessage: null
      };
    } catch (err) {
      const diag = classifyRpcDiagnostic(err);
      return {
        email: null,
        tier: null,
        isRemoteSsh: false,
        rpcOk: false,
        ...diag
      };
    }
  }

  let currentLocale = normalizeLocale(
    extractLocaleFromState(host.state?.get?.('state:host.locale@1'))
  ) || 'zh-CN';
  let trayHandle = null;
  let postSwitchTimer = null;
  let disposed = false;
  let panelOpenSeq = 0;
  let lastPanelRequest = null;
  let lastPublishedState = null;
  const panelEventWaiters = new Set();

  function getActivePendingPanelRequest() {
    if (!lastPanelRequest) return null;
    if (Date.now() - lastPanelRequest.at > PANEL_REQUEST_TTL_MS) return null;
    return lastPanelRequest;
  }

  function buildPanelEventsPayload(request, extra = {}) {
    return {
      ok: true,
      channel: 'accounts-panel-events',
      seq: request ? request.seq : panelOpenSeq,
      request: request || null,
      ...(request && lastPublishedState ? { state: lastPublishedState } : {}),
      ...extra
    };
  }

  function flushPanelWaiters(request) {
    for (const waiter of Array.from(panelEventWaiters)) {
      if (request.seq > waiter.afterSeq) {
        panelEventWaiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(buildPanelEventsPayload(request));
      }
    }
  }

  function closeAllPanelWaiters() {
    for (const waiter of Array.from(panelEventWaiters)) {
      panelEventWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(buildPanelEventsPayload(null, { closed: true }));
    }
  }

  function waitForPanelEvent(body = {}) {
    if (disposed) {
      return Promise.resolve(buildPanelEventsPayload(null, { closed: true }));
    }
    const rawAfterSeq = Number(body?.afterSeq);
    const afterSeq = Number.isFinite(rawAfterSeq) ? rawAfterSeq : 0;
    const rawTimeout = Number(body?.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout)
      ? Math.max(MIN_PANEL_EVENTS_TIMEOUT_MS, Math.min(MAX_PANEL_EVENTS_TIMEOUT_MS, Math.floor(rawTimeout)))
      : DEFAULT_PANEL_EVENTS_TIMEOUT_MS;
    const pending = getActivePendingPanelRequest();
    if (pending && pending.seq > afterSeq) {
      return Promise.resolve(buildPanelEventsPayload(pending));
    }
    return new Promise((resolve) => {
      const waiter = { afterSeq, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        panelEventWaiters.delete(waiter);
        resolve(buildPanelEventsPayload(null, { timeout: true }));
      }, timeoutMs);
      waiter.timer.unref?.();
      panelEventWaiters.add(waiter);
    });
  }

  const switcher = createAccountSwitcher({
    storage: host.storage,
    getSettings: readSettings,
    getSessionInfo,
    onStateChange: () => {
      void publishState();
    }
  });

  function buildCurrentTrayDef(state) {
    return buildTrayMenuDef(
      state,
      {
        onOpenPanel: (payload) => serviceMethods.openPanel({ source: 'tray', ...(payload || {}) }),
        onSaveCurrent: (payload) => serviceMethods.saveCurrent(payload),
        onSwitchAccount: (payload) => serviceMethods.switchAccount(payload),
        onAddNewAccount: (payload) => serviceMethods.addNewAccount(payload),
        onCancelAddAccount: () => serviceMethods.cancelAddAccount(),
        onDeleteAccount: (payload) => serviceMethods.deleteAccount(payload),
        onRefresh: () => serviceMethods.getState()
      },
      { locale: currentLocale }
    );
  }

  async function syncTrayMenu(state) {
    if (disposed || !host.tray?.registerMenuItem) return;
    const def = buildCurrentTrayDef(state);
    if (!trayHandle) {
      trayHandle = await host.tray.registerMenuItem(def);
    } else {
      await trayHandle.update(def);
    }
  }

  function schedulePostHelperRefresh(res) {
    if (!res?.helperPid || disposed) return;
    if (postSwitchTimer) {
      clearTimeout(postSwitchTimer);
    }
    postSwitchTimer = setTimeout(() => {
      postSwitchTimer = null;
      if (!disposed) {
        void publishState().catch(() => {});
      }
    }, 3000);
  }

  async function publishState() {
    if (disposed) return null;
    const state = await switcher.getState();
    const enrichedState = {
      ...state,
      panelOpenSeq,
      pendingPanelRequest: getActivePendingPanelRequest()
    };
    lastPublishedState = enrichedState;
    host.state.set('state:accounts.vault@1', {
      ...enrichedState,
      settings: readSettings(),
      updatedAt: new Date().toISOString()
    });
    await syncTrayMenu(state).catch(() => {});
    return enrichedState;
  }

  const serviceMethods = {
    async getState() {
      return publishState();
    },
    async openPanel(payload = {}) {
      const source = typeof payload?.source === 'string' && payload.source.trim()
        ? payload.source.trim()
        : 'command';
      const pool = payload?.pool === 'gui' || payload?.pool === 'cli' ? payload.pool : null;
      panelOpenSeq += 1;
      lastPanelRequest = {
        seq: panelOpenSeq,
        source,
        pool,
        at: Date.now()
      };
      const rendererWaiters = panelEventWaiters.size;
      flushPanelWaiters(lastPanelRequest);
      try {
        host.events?.emit?.('accounts:open-panel@1', lastPanelRequest);
      } catch {}
      if (source === 'tray') {
        focusOrLaunchAntigravity({ settings: readSettings(), switcher });
      }
      void publishState().catch(() => {});
      return {
        ok: true,
        opened: true,
        seq: lastPanelRequest.seq,
        source: lastPanelRequest.source,
        rendererWaiters,
        message: t(currentLocale, 'feedback.panelOpened')
      };
    },
    async saveCurrent(payload = {}) {
      const res = await switcher.saveCurrentAccount(payload);
      await publishState();
      return res;
    },
    async updateLabel(payload = {}) {
      const res = switcher.updateAccountLabel(payload);
      await publishState();
      return res;
    },
    async deleteAccount(payload = {}) {
      const res = await switcher.deleteAccount(payload);
      await publishState();
      return res;
    },
    async switchAccount(payload = {}) {
      const res = await switcher.switchAccount(payload);
      await publishState();
      schedulePostHelperRefresh(res);
      return res;
    },
    async addNewAccount(payload = {}) {
      const res = await switcher.addNewAccount(payload);
      await publishState();
      schedulePostHelperRefresh(res);
      return res;
    },
    async cancelAddAccount(payload = {}) {
      const res = switcher.cancelAddAccount(payload);
      await publishState();
      return res;
    }
  };

  const stopLocale = host.state?.subscribe?.('state:host.locale@1', (nextLocaleState) => {
    const next = extractLocaleFromState(nextLocaleState);
    if (next && next !== currentLocale) {
      currentLocale = next;
      void publishState().catch(() => {});
    }
  });

  const stopSettings = host.settings?.onChange?.(() => {
    void publishState();
  });
  const stopSvc = await host.services.provide('accounts', serviceMethods, {
    realm: 'node',
    version: '1.0.0'
  });
  const stopOpen = await host.commands.register('accounts.openPanel', async (opts) => {
    const payload = opts && typeof opts === 'object' && !Array.isArray(opts)
      ? opts
      : { source: 'settings' };
    return serviceMethods.openPanel(payload);
  });
  const stopSave = await host.commands.register('accounts.saveCurrent', async (opts) => {
    return serviceMethods.saveCurrent(opts || {});
  });
  const stopRefresh = await host.commands.register('accounts.refresh', async () => {
    return publishState();
  });
  const stopAddNew = await host.commands.register('accounts.addNew', async (opts) => {
    return serviceMethods.addNewAccount(opts || {});
  });

  const routeSpecs = [
    ['/state', async () => await serviceMethods.getState()],
    ['/open-panel', async (body) => await serviceMethods.openPanel(body || {})],
    ['/panel-events', async (body) => await waitForPanelEvent(body || {}), { timeoutMs: 30000 }],
    ['/save-current', async (body) => await serviceMethods.saveCurrent(body || {})],
    ['/update-label', async (body) => await serviceMethods.updateLabel(body || {})],
    ['/delete-account', async (body) => await serviceMethods.deleteAccount(body || {})],
    ['/switch-account', async (body) => await serviceMethods.switchAccount(body || {})],
    ['/add-new-account', async (body) => await serviceMethods.addNewAccount(body || {}), { timeoutMs: 210000 }],
    ['/add-cancel', async (body) => await serviceMethods.cancelAddAccount(body || {})]
  ];
  const stopRoutes = [];
  if (host.bridge?.registerRoute) {
    for (const [subPath, handler, routeOpts] of routeSpecs) {
      stopRoutes.push(await host.bridge.registerRoute(subPath, handler, routeOpts));
    }
  }

  await publishState();

  disposers.push(
    () => {
      disposed = true;
      closeAllPanelWaiters();
      if (postSwitchTimer) {
        clearTimeout(postSwitchTimer);
        postSwitchTimer = null;
      }
      if (trayHandle?.dispose) {
        void Promise.resolve(trayHandle.dispose()).catch(() => {});
        trayHandle = null;
      }
    },
    stopLocale,
    stopSettings,
    stopSvc,
    stopOpen,
    stopSave,
    stopRefresh,
    stopAddNew,
    ...stopRoutes
  );
}

async function deactivate() {
  for (const fn of disposers) {
    try { if (typeof fn === 'function') fn(); } catch {}
  }
  disposers = [];
}

module.exports = {
  activate,
  deactivate,
  parseUserStatus,
  sanitizeRpcErrorMessage,
  classifyRpcDiagnostic,
  focusOrLaunchAntigravity
};
