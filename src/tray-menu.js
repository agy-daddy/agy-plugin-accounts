'use strict';

const { t } = require('./i18n');

const fire = (fn, arg) => () => { void Promise.resolve(fn(arg)).catch(() => {}); };

function formatAccountItemLabel(acc, locale) {
  const email = acc.email || acc.id || 'unknown';
  const base = acc.label && acc.label !== email ? `${acc.label} (${email})` : email;
  return acc.vaultExists === false ? `${base}${t(locale, 'tray.vaultMissingSuffix')}` : base;
}

function buildPoolSubmenu(pool, accounts, isAdding, locale, handlers) {
  const isCli = pool === 'cli';
  const list = Array.isArray(accounts) ? accounts : [];
  const emptyItem = (id) => [{ id, type: 'normal', enabled: false, order: 100, label: t(locale, isCli ? 'tray.cliEmpty' : 'tray.guiEmpty') }];
  const switchItems = list.length === 0
    ? emptyItem(`${pool}-empty`)
    : list.map((acc, idx) => ({
        id: `${pool}-switch:${acc.id}`,
        type: 'checkbox',
        checked: Boolean(acc.isActive),
        order: 100 + idx * 10,
        label: formatAccountItemLabel(acc, locale),
        onClick: fire(handlers.onSwitchAccount, { pool, accountId: acc.id, confirm: true })
      }));
  const deleteItems = list.length === 0
    ? emptyItem(`${pool}-delete-empty`)
    : list.map((acc, idx) => ({
        id: `${pool}-delete:${acc.id}`,
        type: 'normal',
        order: 100 + idx * 10,
        label: t(locale, 'tray.deleteItem', { email: acc.email || acc.label || acc.id }),
        onClick: fire(handlers.onDeleteAccount, { pool, accountId: acc.id, confirm: true })
      }));

  return [
    ...switchItems,
    { id: `${pool}-sep`, type: 'separator', order: 1000 },
    { id: `${pool}-save`, type: 'normal', order: 1100, label: t(locale, isCli ? 'tray.saveCli' : 'tray.saveGui'), onClick: fire(handlers.onSaveCurrent, { pool }) },
    isAdding
      ? { id: `${pool}-cancel-add`, type: 'normal', order: 1200, label: t(locale, isCli ? 'tray.cancelCliAdd' : 'tray.cancelGuiAdd'), onClick: fire(handlers.onCancelAddAccount, isCli ? undefined : { pool: 'gui' }) }
      : { id: `${pool}-add`, type: 'normal', order: 1200, label: t(locale, isCli ? 'tray.addCli' : 'tray.addGui'), onClick: fire(handlers.onAddNewAccount, { pool }) },
    { id: `${pool}-delete-menu`, type: 'submenu', order: 1300, enabled: list.length > 0, label: t(locale, isCli ? 'tray.deleteCliMenu' : 'tray.deleteGuiMenu'), submenu: deleteItems }
  ];
}

function buildTrayMenuDef(state, handlers = {}, options = {}) {
  const locale = options.locale || 'zh-CN';
  const noop = () => {};
  const h = {
    onOpenPanel: handlers.onOpenPanel || noop,
    onSaveCurrent: handlers.onSaveCurrent || noop,
    onSwitchAccount: handlers.onSwitchAccount || noop,
    onAddNewAccount: handlers.onAddNewAccount || noop,
    onCancelAddAccount: handlers.onCancelAddAccount || noop,
    onDeleteAccount: handlers.onDeleteAccount || noop,
    onRefresh: handlers.onRefresh || noop
  };
  const cli = state?.cli || { activeSession: state?.activeSession || { authenticated: false, email: null }, accounts: state?.accounts || [] };
  const gui = state?.gui || { activeSession: { authenticated: false, email: null }, accounts: [] };
  const cliEmail = cli.activeSession?.authenticated && cli.activeSession?.email ? cli.activeSession.email : t(locale, 'tray.unauthenticated');
  const guiEmail = gui.activeSession?.authenticated && gui.activeSession?.email ? gui.activeSession.email : t(locale, 'tray.unauthenticated');
  const cliAccounts = Array.isArray(cli.accounts) ? cli.accounts : [];
  const guiAccounts = Array.isArray(gui.accounts) ? gui.accounts : [];

  return {
    id: 'accounts-root',
    type: 'submenu',
    position: 'plugins',
    order: 150,
    label: t(locale, 'tray.root'),
    tooltip: `CLI: ${cliEmail} | GUI: ${guiEmail}`,
    submenu: [
      { id: 'status-cli', type: 'normal', enabled: false, order: 100, label: t(locale, 'tray.statusCli', { status: cliEmail }) },
      { id: 'status-gui', type: 'normal', enabled: false, order: 200, label: t(locale, 'tray.statusGui', { status: guiEmail }) },
      { id: 'sep-status', type: 'separator', order: 300 },
      { id: 'open-panel', type: 'normal', order: 350, label: t(locale, 'tray.openPanel'), onClick: fire(h.onOpenPanel, { source: 'tray' }) },
      { id: 'sep-panel', type: 'separator', order: 375 },
      { id: 'cli-menu', type: 'submenu', order: 400, label: t(locale, 'tray.cliMenu', { count: cliAccounts.length }), submenu: buildPoolSubmenu('cli', cliAccounts, Boolean(state?.addingAccount), locale, h) },
      { id: 'gui-menu', type: 'submenu', order: 500, label: t(locale, 'tray.guiMenu', { count: guiAccounts.length }), submenu: buildPoolSubmenu('gui', guiAccounts, Boolean(state?.addingGuiAccount), locale, h) },
      { id: 'sep-actions', type: 'separator', order: 600 },
      { id: 'refresh', type: 'normal', order: 700, label: t(locale, 'tray.refresh'), onClick: fire(h.onRefresh) }
    ]
  };
}

module.exports = { buildTrayMenuDef };
