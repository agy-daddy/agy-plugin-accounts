'use strict';

const { createAccountSwitcher } = require('./account-switcher');
const { buildTrayMenuDef } = require('./tray-menu');
const { extractLocaleFromState, normalizeLocale } = require('./i18n');

const DEFAULT_SETTINGS = Object.freeze({
  requireCliCheck: true,
  verifyIdentityBeforeBackup: true,
  preserveOnboardingPerAccount: true,
  launcherCommand: 'agy-daddy',
  antigravityAppPath: '/Applications/Antigravity.app',
  coldStopTimeoutSec: 15
});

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
  const tier =
    user.planStatus?.planInfo?.teamsTier ||
    user.userTier?.name ||
    user.userTier?.id ||
    user.tier ||
    user.plan ||
    null;
  const isRemoteSsh = Boolean(raw.isRemoteSsh || raw.remoteAuthority);
  return { email, tier, isRemoteSsh };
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
    host.state.set('state:accounts.vault@1', {
      ...state,
      settings: readSettings(),
      updatedAt: new Date().toISOString()
    });
    await syncTrayMenu(state).catch(() => {});
    return state;
  }

  const serviceMethods = {
    async getState() {
      return publishState();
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
    async cancelAddAccount() {
      const res = switcher.cancelAddAccount();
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
  const stopOpen = await host.commands.register('accounts.openPanel', async () => {
    return publishState();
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
    ['/save-current', async (body) => await serviceMethods.saveCurrent(body || {})],
    ['/update-label', async (body) => await serviceMethods.updateLabel(body || {})],
    ['/delete-account', async (body) => await serviceMethods.deleteAccount(body || {})],
    ['/switch-account', async (body) => await serviceMethods.switchAccount(body || {})],
    ['/add-new-account', async (body) => await serviceMethods.addNewAccount(body || {})],
    ['/add-cancel', async () => await serviceMethods.cancelAddAccount()]
  ];
  const stopRoutes = [];
  if (host.bridge?.registerRoute) {
    for (const [subPath, handler] of routeSpecs) {
      stopRoutes.push(await host.bridge.registerRoute(subPath, handler));
    }
  }

  await publishState();

  disposers.push(
    () => {
      disposed = true;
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
  classifyRpcDiagnostic
};
