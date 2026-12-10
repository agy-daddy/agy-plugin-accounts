'use strict';

const { createAccountSwitcher } = require('./account-switcher');

const DEFAULT_SETTINGS = Object.freeze({
  showTopbarBadge: true,
  requireCliCheck: true,
  verifyIdentityBeforeBackup: true,
  preserveOnboardingPerAccount: true,
  launcherCommand: 'agy-daddy',
  antigravityAppPath: '/Applications/Antigravity.app',
  coldStopTimeoutSec: 15
});

let disposers = [];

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
    try {
      if (host.rpc?.call) {
        const res = await host.rpc.call('GetUserStatus', {});
        return parseUserStatus(res);
      }
    } catch {
      // Unauthenticated or RPC unavailable
    }
    return { email: null, tier: null, isRemoteSsh: false };
  }

  const switcher = createAccountSwitcher({
    storage: host.storage,
    getSettings: readSettings,
    getSessionInfo
  });

  async function publishState() {
    const state = await switcher.getState();
    host.state.set('state:accounts.vault@1', {
      ...state,
      settings: readSettings(),
      updatedAt: new Date().toISOString()
    });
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
      return res;
    },
    async addNewAccount(payload = {}) {
      const res = await switcher.addNewAccount(payload);
      await publishState();
      return res;
    }
  };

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

  await publishState();

  disposers.push(stopSettings, stopSvc, stopOpen, stopSave, stopRefresh, stopAddNew);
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
  parseUserStatus
};
