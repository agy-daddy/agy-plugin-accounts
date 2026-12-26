'use strict';

const { t } = require('./i18n');

function formatAccountItemLabel(acc, locale) {
  const email = acc.email || acc.id || 'unknown';
  const base = acc.label && acc.label !== email ? `${acc.label} (${email})` : email;
  return acc.vaultExists === false ? `${base}${t(locale, 'tray.vaultMissingSuffix')}` : base;
}

function buildPoolAccountItems(pool, accounts, locale, onSwitch) {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    return [
      {
        id: `${pool}-empty`,
        type: 'normal',
        enabled: false,
        order: 100,
        label: t(locale, pool === 'cli' ? 'tray.cliEmpty' : 'tray.guiEmpty')
      }
    ];
  }
  return accounts.map((acc, idx) => ({
    id: `${pool}-switch:${acc.id}`,
    type: 'checkbox',
    checked: Boolean(acc.isActive),
    order: 100 + idx * 10,
    label: formatAccountItemLabel(acc, locale),
    onClick: () => {
      void Promise.resolve(onSwitch({ pool, accountId: acc.id, confirm: true })).catch(() => {});
    }
  }));
}

function buildPoolDeleteSubmenu(pool, accounts, locale, onDelete) {
  const list = Array.isArray(accounts) ? accounts : [];
  if (list.length === 0) {
    return [
      {
        id: `${pool}-delete-empty`,
        type: 'normal',
        enabled: false,
        order: 100,
        label: t(locale, pool === 'cli' ? 'tray.cliEmpty' : 'tray.guiEmpty')
      }
    ];
  }
  return list.map((acc, idx) => ({
    id: `${pool}-delete:${acc.id}`,
    type: 'normal',
    order: 100 + idx * 10,
    label: t(locale, 'tray.deleteItem', { email: acc.email || acc.label || acc.id }),
    onClick: () => {
      void Promise.resolve(onDelete({ pool, accountId: acc.id, confirm: true })).catch(() => {});
    }
  }));
}

/**
 * Build the tray menu definition tree for agy-daddy-host.
 * Enforces:
 * - max depth <= 3 (accounts-root=0 -> pool-menu=1 -> delete-menu=2 -> leaf=3)
 * - explicit increasing order on all siblings
 * - unique local id on every item
 * - non-blocking onClick handlers (never exceed 10s callbackTimeoutMs)
 * - zero secrets in labels or tooltips
 */
function buildTrayMenuDef(state, handlers = {}, options = {}) {
  const locale = options.locale || 'zh-CN';
  const cli = state?.cli || {
    activeSession: state?.activeSession || { authenticated: false, email: null },
    accounts: state?.accounts || []
  };
  const gui = state?.gui || {
    activeSession: { authenticated: false, email: null },
    accounts: []
  };

  const cliEmail = cli.activeSession?.authenticated && cli.activeSession?.email
    ? cli.activeSession.email
    : t(locale, 'tray.unauthenticated');
  const guiEmail = gui.activeSession?.authenticated && gui.activeSession?.email
    ? gui.activeSession.email
    : t(locale, 'tray.unauthenticated');

  const onOpenPanel = handlers.onOpenPanel || (() => {});
  const onSaveCurrent = handlers.onSaveCurrent || (() => {});
  const onSwitchAccount = handlers.onSwitchAccount || (() => {});
  const onAddNewAccount = handlers.onAddNewAccount || (() => {});
  const onCancelAddAccount = handlers.onCancelAddAccount || (() => {});
  const onDeleteAccount = handlers.onDeleteAccount || (() => {});
  const onRefresh = handlers.onRefresh || (() => {});

  const cliAccounts = Array.isArray(cli.accounts) ? cli.accounts : [];
  const guiAccounts = Array.isArray(gui.accounts) ? gui.accounts : [];

  const cliSubmenu = [
    ...buildPoolAccountItems('cli', cliAccounts, locale, onSwitchAccount),
    { id: 'cli-sep', type: 'separator', order: 1000 },
    {
      id: 'cli-save',
      type: 'normal',
      order: 1100,
      label: t(locale, 'tray.saveCli'),
      onClick: () => {
        void Promise.resolve(onSaveCurrent({ pool: 'cli' })).catch(() => {});
      }
    },
    state?.addingAccount
      ? {
          id: 'cli-cancel-add',
          type: 'normal',
          order: 1200,
          label: t(locale, 'tray.cancelCliAdd'),
          onClick: () => {
            void Promise.resolve(onCancelAddAccount()).catch(() => {});
          }
        }
      : {
          id: 'cli-add',
          type: 'normal',
          order: 1200,
          label: t(locale, 'tray.addCli'),
          onClick: () => {
            void Promise.resolve(onAddNewAccount({ pool: 'cli' })).catch(() => {});
          }
        },
    {
      id: 'cli-delete-menu',
      type: 'submenu',
      order: 1300,
      enabled: cliAccounts.length > 0,
      label: t(locale, 'tray.deleteCliMenu'),
      submenu: buildPoolDeleteSubmenu('cli', cliAccounts, locale, onDeleteAccount)
    }
  ];

  const guiSubmenu = [
    ...buildPoolAccountItems('gui', guiAccounts, locale, onSwitchAccount),
    { id: 'gui-sep', type: 'separator', order: 1000 },
    {
      id: 'gui-save',
      type: 'normal',
      order: 1100,
      label: t(locale, 'tray.saveGui'),
      onClick: () => {
        void Promise.resolve(onSaveCurrent({ pool: 'gui' })).catch(() => {});
      }
    },
    state?.addingGuiAccount
      ? {
          id: 'gui-cancel-add',
          type: 'normal',
          order: 1200,
          label: t(locale, 'tray.cancelGuiAdd'),
          onClick: () => {
            void Promise.resolve(onCancelAddAccount({ pool: 'gui' })).catch(() => {});
          }
        }
      : {
          id: 'gui-add',
          type: 'normal',
          order: 1200,
          label: t(locale, 'tray.addGui'),
          onClick: () => {
            void Promise.resolve(onAddNewAccount({ pool: 'gui' })).catch(() => {});
          }
        },
    {
      id: 'gui-delete-menu',
      type: 'submenu',
      order: 1300,
      enabled: guiAccounts.length > 0,
      label: t(locale, 'tray.deleteGuiMenu'),
      submenu: buildPoolDeleteSubmenu('gui', guiAccounts, locale, onDeleteAccount)
    }
  ];

  return {
    id: 'accounts-root',
    type: 'submenu',
    position: 'plugins',
    order: 150,
    label: t(locale, 'tray.root'),
    tooltip: `CLI: ${cliEmail} | GUI: ${guiEmail}`,
    submenu: [
      {
        id: 'status-cli',
        type: 'normal',
        enabled: false,
        order: 100,
        label: t(locale, 'tray.statusCli', { status: cliEmail })
      },
      {
        id: 'status-gui',
        type: 'normal',
        enabled: false,
        order: 200,
        label: t(locale, 'tray.statusGui', { status: guiEmail })
      },
      { id: 'sep-status', type: 'separator', order: 300 },
      {
        id: 'open-panel',
        type: 'normal',
        order: 350,
        label: t(locale, 'tray.openPanel'),
        onClick: () => {
          void Promise.resolve(onOpenPanel({ source: 'tray' })).catch(() => {});
        }
      },
      { id: 'sep-panel', type: 'separator', order: 375 },
      {
        id: 'cli-menu',
        type: 'submenu',
        order: 400,
        label: t(locale, 'tray.cliMenu', { count: cliAccounts.length }),
        submenu: cliSubmenu
      },
      {
        id: 'gui-menu',
        type: 'submenu',
        order: 500,
        label: t(locale, 'tray.guiMenu', { count: guiAccounts.length }),
        submenu: guiSubmenu
      },
      { id: 'sep-actions', type: 'separator', order: 600 },
      {
        id: 'refresh',
        type: 'normal',
        order: 700,
        label: t(locale, 'tray.refresh'),
        onClick: () => {
          void Promise.resolve(onRefresh()).catch(() => {});
        }
      }
    ]
  };
}

module.exports = {
  buildTrayMenuDef
};
