'use strict';

const { ACCOUNTS_STYLES } = require('./styles');
const {
  extractLocaleFromState,
  normalizeLocale,
  t,
  formatErrorCode,
  formatDiagnostic
} = require('./i18n');

const DEFAULT_SETTINGS = Object.freeze({
  showTopbarBadge: true
});

let disposers = [];

function createEl(doc, tag, className, text) {
  const el = doc.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

const ACCOUNT_ROUTE_MAP = Object.freeze({
  getState: '/state',
  saveCurrent: '/save-current',
  updateLabel: '/update-label',
  deleteAccount: '/delete-account',
  switchAccount: '/switch-account',
  addNewAccount: '/add-new-account',
  cancelAdd: '/add-cancel'
});

function normalizeStatePayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.value && typeof raw.value === 'object') return raw.value;
  if (Array.isArray(raw.accounts)) return raw;
  return null;
}

async function mount(ctx) {
  let settings = {
    ...DEFAULT_SETTINGS,
    ...(ctx.settings?.get?.() || {})
  };

  let vaultState = {
    supported: true,
    platform: 'darwin',
    isRemoteSsh: false,
    activeSession: { authenticated: false, email: null, tier: null },
    sessionDiagnostic: null,
    accounts: [],
    activeAccountId: null,
    activeCliCount: 0,
    lastSwitchResult: null
  };

  try {
    const initialRaw = await Promise.resolve(ctx.state?.get?.('state:accounts.vault@1'));
    const hydrated = normalizeStatePayload(initialRaw);
    if (hydrated) {
      vaultState = hydrated;
    }
  } catch {
    // Fallback to default state and live Bridge fetch below
  }

  let feedback = null; // { kind: 'ok'|'warn'|'error', key?: string, vars?: Record<string, any>, code?: string, params?: any, fallbackText?: string, text?: string }
  let pendingAction = null; // string | null
  let disposed = false;
  let confirmingSwitchId = null;
  let confirmingDeleteId = null;
  let editingLabelId = null;
  let editingLabelDraft = '';
  let popBodyEl = null;
  let stopUnit = null;
  let popoverHandle = null;
  let cachedHostLocale = '';
  let initialStateFetched = false;

  try {
    const initialLocaleRaw = await Promise.resolve(ctx.state?.get?.('state:host.locale@1'));
    const initialLocale = extractLocaleFromState(initialLocaleRaw);
    if (initialLocale) {
      cachedHostLocale = initialLocale;
    }
  } catch {
    // Fallback to ctx/document/zh-CN below
  }

  function resolveActiveLocale() {
    if (cachedHostLocale) return cachedHostLocale;
    const ctxAny = /** @type {any} */ (ctx);
    if (ctxAny.locale) return normalizeLocale(ctxAny.locale) || 'en';
    if (ctxAny.i18n?.locale) return normalizeLocale(ctxAny.i18n.locale) || 'en';
    const docLang = globalThis.document?.documentElement?.lang;
    if (docLang) return normalizeLocale(docLang) || 'en';
    return 'zh-CN';
  }

  function resolveFeedbackText(fb, locale) {
    if (!fb) return '';
    if (fb.code) {
      return formatErrorCode(locale, fb.code, fb.params, fb.fallbackText);
    }
    if (fb.key) {
      return t(locale, fb.key, fb.vars || {});
    }
    return fb.text || '';
  }

  const stopStyles = ctx.styles?.inject?.(ACCOUNTS_STYLES, {
    scope: 'shadow',
    id: 'accounts-vault-styles'
  });

  async function callAccounts(method, payload, { silent = false } = {}) {
    const route = ACCOUNT_ROUTE_MAP[method];
    if (!route || typeof ctx.bridge?.post !== 'function') {
      const code = !route ? 'UNKNOWN_ACTION' : 'BRIDGE_UNAVAILABLE';
      const params = !route ? { method } : {};
      const msg = formatErrorCode(resolveActiveLocale(), code, params);
      if (!silent) {
        feedback = { kind: 'error', code, params };
        renderBody();
      }
      return { ok: false, code, error: msg };
    }

    pendingAction = method;
    renderBody();
    try {
      const res = await ctx.bridge.post(route, payload || {});
      if (disposed) return res;
      if (method === 'getState' && res && typeof res === 'object' && Array.isArray(res.accounts) && res.ok !== false) {
        vaultState = res;
        if (feedback?.kind === 'error') {
          feedback = null;
        }
        syncUnit();
      } else if (res && res.ok === false) {
        if (!silent) {
          feedback = {
            kind: 'error',
            code: res.code || 'UNKNOWN',
            params: res,
            fallbackText: res.error || ''
          };
        }
      } else if (method === 'saveCurrent' && res?.ok) {
        feedback = { kind: 'ok', key: 'feedback.saved', vars: { email: res.account?.email || '' } };
      } else if (method === 'deleteAccount' && res?.ok) {
        feedback = { kind: 'ok', key: 'feedback.deleted' };
      } else if (method === 'updateLabel' && res?.ok) {
        feedback = { kind: 'ok', key: 'feedback.labelUpdated' };
      } else if (method === 'switchAccount' && res?.ok) {
        feedback = { kind: 'ok', key: 'feedback.coldSwitchStarted' };
      } else if (method === 'addNewAccount' && res?.ok) {
        feedback = { kind: 'ok', key: 'feedback.addedToVault', vars: { email: res.account?.email || '' } };
        void callAccounts('getState', null, { silent: true });
      } else if (method === 'cancelAdd' && res?.ok) {
        feedback = { kind: 'warn', key: 'feedback.addCancelled' };
      }
      return res;
    } catch (err) {
      if (disposed) return { ok: false, error: 'Plugin disposed' };
      const msg = err?.message || String(err);
      if (!silent) {
        feedback = { kind: 'error', key: 'error.UNKNOWN' };
      }
      return { ok: false, code: 'UNKNOWN', error: msg };
    } finally {
      pendingAction = null;
      if (!disposed) renderBody();
    }
  }

  function formatBadgeLabel() {
    const locale = resolveActiveLocale();
    if (vaultState?.isRemoteSsh) return t(locale, 'badge.sshReadonly');
    const email = vaultState?.activeSession?.email;
    if (!email) {
      const count = Array.isArray(vaultState?.accounts) ? vaultState.accounts.length : 0;
      return count > 0
        ? t(locale, 'badge.unauthenticatedCount', { count })
        : t(locale, 'badge.accounts');
    }
    const activeAcc = (vaultState.accounts || []).find((a) => a.email === email);
    const raw = activeAcc?.label || email.split('@')[0];
    return raw.length > 14 ? `${raw.slice(0, 12)}…` : raw;
  }

  function renderBody() {
    const bodyNode = popBodyEl;
    const doc = bodyNode?.ownerDocument || globalThis.document;
    if (!bodyNode || !doc?.createElement) return;
    bodyNode.innerHTML = '';

    const locale = resolveActiveLocale();
    const root = createEl(doc, 'div', 'agy-acc-root');
    const accounts = Array.isArray(vaultState?.accounts) ? vaultState.accounts : [];
    const activeEmail = vaultState?.activeSession?.email || null;
    const activeTier = vaultState?.activeSession?.tier || null;
    const sessionDiag = vaultState?.sessionDiagnostic || null;
    const isSsh = Boolean(vaultState?.isRemoteSsh);
    const isSupported = vaultState?.supported !== false;
    const isBusy = Boolean(pendingAction) || Boolean(vaultState?.addingAccount);
    const isAddingAccount = pendingAction === 'addNewAccount' || Boolean(vaultState?.addingAccount);
    const actionsDisabled = isSsh || !isSupported || isBusy;

    // 1. Remote SSH notice
    if (isSsh) {
      root.appendChild(
        createEl(
          doc,
          'div',
          'agy-acc-banner agy-acc-banner--warn',
          t(locale, 'ssh.unsupported')
        )
      );
    }

    // 2. Unsupported platform notice
    if (!isSupported) {
      root.appendChild(
        createEl(
          doc,
          'div',
          'agy-acc-banner agy-acc-banner--warn',
          t(locale, 'platform.unsupported', { platform: vaultState?.platform || 'unknown' })
        )
      );
    }

    // 3. Feedback banner
    const feedbackText = resolveFeedbackText(feedback, locale);
    if (feedbackText) {
      const cls =
        feedback.kind === 'error'
          ? 'agy-acc-banner agy-acc-banner--error'
          : feedback.kind === 'warn'
            ? 'agy-acc-banner agy-acc-banner--warn'
            : 'agy-acc-banner agy-acc-banner--ok';
      root.appendChild(createEl(doc, 'div', cls, feedbackText));
    }

    // 3b. Session diagnostic banner when unauthenticated
    if (!activeEmail && (sessionDiag?.code || sessionDiag?.message) && !isSsh && isSupported) {
      const isRpcErr = String(sessionDiag.code || '').startsWith('RPC_');
      const diagCls = isRpcErr ? 'agy-acc-banner agy-acc-banner--error' : 'agy-acc-banner agy-acc-banner--warn';
      const diagText = formatDiagnostic(locale, sessionDiag);
      root.appendChild(createEl(doc, 'div', diagCls, `[${sessionDiag.code || 'DIAG'}] ${diagText}`));
    }

    // 4. Last cold-switch result banner
    if (vaultState?.lastSwitchResult) {
      const last = vaultState.lastSwitchResult;
      const cls = last.ok ? 'agy-acc-banner agy-acc-banner--ok' : 'agy-acc-banner agy-acc-banner--error';
      const modeLabel = t(locale, last.mode === 'add-new' ? 'lastSwitch.mode.addNew' : 'lastSwitch.mode.switch');
      const msg = last.ok
        ? t(locale, 'lastSwitch.ok', { modeLabel })
        : t(locale, 'lastSwitch.failed', {
          code: last.code || 'ERROR',
          error: formatErrorCode(locale, last.code, last, last.error || '')
        });
      root.appendChild(createEl(doc, 'div', cls, msg));
    }

    // 5. Unauthenticated quick-switch bar
    if (!activeEmail && accounts.length > 0 && !actionsDisabled) {
      const quick = createEl(doc, 'div', 'agy-acc-card');
      quick.appendChild(createEl(doc, 'div', 'agy-acc-title', t(locale, 'quickSwitch.title')));
      const quickActions = createEl(doc, 'div', 'agy-acc-actions');
      for (const acc of accounts.slice(0, 3)) {
        const btn = createEl(
          doc,
          'button',
          'agy-acc-btn agy-acc-btn--primary',
          t(locale, 'quickSwitch.button', { name: acc.label || acc.email })
        );
        btn.type = 'button';
        btn.addEventListener('click', () => {
          confirmingSwitchId = acc.id;
          confirmingDeleteId = null;
          renderBody();
        });
        quickActions.appendChild(btn);
      }
      quick.appendChild(quickActions);
      root.appendChild(quick);
    }

    // 6. Active session card
    const currentCard = createEl(doc, 'div', 'agy-acc-card');
    const headerRow = createEl(doc, 'div', 'agy-acc-row-between');
    const infoCol = createEl(doc, 'div');
    const sessionTitle = activeEmail
      ? activeEmail
      : String(sessionDiag?.code || '').startsWith('RPC_')
        ? t(locale, 'session.checkFailed', { code: sessionDiag.code })
        : t(locale, 'session.unauthenticated');
    infoCol.appendChild(createEl(doc, 'div', 'agy-acc-title', sessionTitle));
    const subtitle = activeEmail && activeTier
      ? t(locale, 'session.subtitleWithTier', { tier: activeTier, count: accounts.length })
      : t(locale, 'session.subtitle', { count: accounts.length });
    infoCol.appendChild(createEl(doc, 'div', 'agy-acc-muted', subtitle));
    headerRow.appendChild(infoCol);

    const refreshBtn = createEl(
      doc,
      'button',
      'agy-acc-btn',
      pendingAction === 'getState' ? t(locale, 'action.refreshing') : t(locale, 'action.refresh')
    );
    refreshBtn.type = 'button';
    refreshBtn.disabled = isBusy;
    refreshBtn.addEventListener('click', () => {
      void callAccounts('getState');
    });
    headerRow.appendChild(refreshBtn);
    currentCard.appendChild(headerRow);

    const topActions = createEl(doc, 'div', 'agy-acc-actions');
    const saveBtn = createEl(
      doc,
      'button',
      'agy-acc-btn agy-acc-btn--primary',
      pendingAction === 'saveCurrent' ? t(locale, 'action.saving') : t(locale, 'action.saveCurrent')
    );
    saveBtn.type = 'button';
    saveBtn.disabled = actionsDisabled || !activeEmail;
    saveBtn.addEventListener('click', () => {
      void callAccounts('saveCurrent', {});
    });
    topActions.appendChild(saveBtn);

    const addBtn = createEl(
      doc,
      'button',
      'agy-acc-btn',
      isAddingAccount ? t(locale, 'action.addingNew') : t(locale, 'action.addNew')
    );
    addBtn.type = 'button';
    addBtn.disabled = actionsDisabled;
    addBtn.addEventListener('click', () => {
      confirmingSwitchId = null;
      confirmingDeleteId = null;
      void callAccounts('addNewAccount', {});
    });
    topActions.appendChild(addBtn);
    currentCard.appendChild(topActions);

    if (isAddingAccount) {
      const box = createEl(doc, 'div', 'agy-acc-confirm');
      box.appendChild(createEl(doc, 'div', null, t(locale, 'addNew.inProgress')));
      const row = createEl(doc, 'div', 'agy-acc-actions');
      const cancelBtn = createEl(doc, 'button', 'agy-acc-btn', t(locale, 'action.cancelAdd'));
      cancelBtn.type = 'button';
      cancelBtn.disabled = pendingAction === 'cancelAdd';
      cancelBtn.addEventListener('click', () => {
        if (typeof ctx.bridge?.post === 'function') {
          void ctx.bridge.post(ACCOUNT_ROUTE_MAP.cancelAdd, {}).then((res) => {
            if (!disposed && res?.ok) {
              feedback = { kind: 'warn', key: 'feedback.addCancelled' };
              renderBody();
            }
          }).catch(() => {});
        }
      });
      row.appendChild(cancelBtn);
      box.appendChild(row);
      currentCard.appendChild(box);
    }

    root.appendChild(currentCard);

    // 7. Vault account list
    const list = createEl(doc, 'div', 'agy-acc-list');
    if (accounts.length === 0) {
      list.appendChild(
        createEl(
          doc,
          'div',
          'agy-acc-empty',
          t(locale, 'vault.empty')
        )
      );
    } else {
      for (const acc of accounts) {
        const item = createEl(
          doc,
          'div',
          acc.isActive ? 'agy-acc-item agy-acc-item--active' : 'agy-acc-item'
        );

        const top = createEl(doc, 'div', 'agy-acc-row-between');
        const meta = createEl(doc, 'div');
        meta.appendChild(createEl(doc, 'div', 'agy-acc-title', acc.label || acc.email));
        meta.appendChild(createEl(doc, 'div', 'agy-acc-muted', acc.email));
        top.appendChild(meta);

        if (acc.isActive) {
          top.appendChild(createEl(doc, 'span', 'agy-acc-pill', t(locale, 'pill.active')));
        } else if (!acc.vaultExists) {
          top.appendChild(createEl(doc, 'span', 'agy-acc-pill', t(locale, 'pill.vaultMissing')));
        }
        item.appendChild(top);

        if (editingLabelId === acc.id) {
          const input = createEl(doc, 'input', 'agy-acc-input');
          input.type = 'text';
          input.value = editingLabelDraft;
          input.addEventListener('input', (e) => {
            editingLabelDraft = e.target.value;
          });
          item.appendChild(input);

          const editRow = createEl(doc, 'div', 'agy-acc-actions');
          const saveLblBtn = createEl(doc, 'button', 'agy-acc-btn agy-acc-btn--primary', t(locale, 'action.saveLabel'));
          saveLblBtn.type = 'button';
          saveLblBtn.addEventListener('click', () => {
            const draft = editingLabelDraft;
            editingLabelId = null;
            void callAccounts('updateLabel', { accountId: acc.id, label: draft });
          });
          const cancelLblBtn = createEl(doc, 'button', 'agy-acc-btn', t(locale, 'action.cancel'));
          cancelLblBtn.type = 'button';
          cancelLblBtn.addEventListener('click', () => {
            editingLabelId = null;
            renderBody();
          });
          editRow.appendChild(saveLblBtn);
          editRow.appendChild(cancelLblBtn);
          item.appendChild(editRow);
        } else {
          const itemActions = createEl(doc, 'div', 'agy-acc-actions');
          const switchBtn = createEl(doc, 'button', 'agy-acc-btn agy-acc-btn--primary', t(locale, 'action.switch'));
          switchBtn.type = 'button';
          switchBtn.disabled = actionsDisabled || acc.isActive || !acc.vaultExists;
          switchBtn.addEventListener('click', () => {
            confirmingSwitchId = acc.id;
            confirmingDeleteId = null;
            renderBody();
          });
          itemActions.appendChild(switchBtn);

          const editBtn = createEl(doc, 'button', 'agy-acc-btn', t(locale, 'action.editLabel'));
          editBtn.type = 'button';
          editBtn.addEventListener('click', () => {
            editingLabelId = acc.id;
            editingLabelDraft = acc.label || acc.email;
            renderBody();
          });
          itemActions.appendChild(editBtn);

          const delBtn = createEl(doc, 'button', 'agy-acc-btn agy-acc-btn--danger', t(locale, 'action.delete'));
          delBtn.type = 'button';
          delBtn.addEventListener('click', () => {
            confirmingDeleteId = acc.id;
            confirmingSwitchId = null;
            renderBody();
          });
          itemActions.appendChild(delBtn);
          item.appendChild(itemActions);
        }

        if (confirmingSwitchId === acc.id) {
          const box = createEl(doc, 'div', 'agy-acc-confirm');
          box.appendChild(createEl(doc, 'div', null, t(locale, 'confirm.switchDesc', { email: acc.email })));
          const row = createEl(doc, 'div', 'agy-acc-actions');
          const okBtn = createEl(doc, 'button', 'agy-acc-btn agy-acc-btn--primary', t(locale, 'action.confirmSwitch'));
          okBtn.type = 'button';
          okBtn.addEventListener('click', () => {
            confirmingSwitchId = null;
            void callAccounts('switchAccount', { accountId: acc.id, confirm: true });
          });
          const cancelBtn = createEl(doc, 'button', 'agy-acc-btn', t(locale, 'action.cancel'));
          cancelBtn.type = 'button';
          cancelBtn.addEventListener('click', () => {
            confirmingSwitchId = null;
            renderBody();
          });
          row.appendChild(okBtn);
          row.appendChild(cancelBtn);
          box.appendChild(row);
          item.appendChild(box);
        }

        if (confirmingDeleteId === acc.id) {
          const box = createEl(doc, 'div', 'agy-acc-confirm');
          box.appendChild(createEl(doc, 'div', null, t(locale, 'confirm.deleteDesc', { email: acc.email })));
          const row = createEl(doc, 'div', 'agy-acc-actions');
          const okBtn = createEl(doc, 'button', 'agy-acc-btn agy-acc-btn--danger', t(locale, 'action.confirmDelete'));
          okBtn.type = 'button';
          okBtn.addEventListener('click', () => {
            confirmingDeleteId = null;
            void callAccounts('deleteAccount', { accountId: acc.id, confirm: true });
          });
          const cancelBtn = createEl(doc, 'button', 'agy-acc-btn', t(locale, 'action.cancel'));
          cancelBtn.type = 'button';
          cancelBtn.addEventListener('click', () => {
            confirmingDeleteId = null;
            renderBody();
          });
          row.appendChild(okBtn);
          row.appendChild(cancelBtn);
          box.appendChild(row);
          item.appendChild(box);
        }

        list.appendChild(item);
      }
    }
    root.appendChild(list);

    bodyNode.appendChild(root);
  }

  function registerAccountsPopover() {
    return ctx.topbar.registerPopover({
      id: 'accounts-popover',
      anchorId: 'accounts-badge',
      title: t(resolveActiveLocale(), 'plugin.name'),
      render(bodyNode) {
        popBodyEl = bodyNode;
        renderBody();
        if (!initialStateFetched && typeof ctx.bridge?.post === 'function' && !pendingAction) {
          initialStateFetched = true;
          void callAccounts('getState');
        }
      }
    });
  }

  popoverHandle = registerAccountsPopover();

  function syncUnit() {
    if (!settings.showTopbarBadge) {
      if (typeof stopUnit === 'function') {
        try { stopUnit(); } catch {}
        stopUnit = null;
      }
      return;
    }
    const label = formatBadgeLabel();
    const tone = vaultState?.isRemoteSsh
      ? 'warn'
      : vaultState?.activeSession?.authenticated
        ? 'accent'
        : '';
    if (!stopUnit) {
      stopUnit = ctx.topbar.registerUnit({
        id: 'accounts-badge',
        order: 85,
        label,
        tone,
        onClick() {
          void popoverHandle?.toggle?.();
        }
      });
    } else {
      void ctx.topbar.updateUnit('accounts-badge', { label, tone }).catch?.(() => {});
    }
  }

  syncUnit();
  if (typeof ctx.bridge?.post === 'function') {
    void callAccounts('getState', null, { silent: false });
  }

  const applyLocaleValue = (val) => {
    if (disposed) return;
    const next = extractLocaleFromState(val);
    if (!next || next === cachedHostLocale) return;
    cachedHostLocale = next;
    try {
      popoverHandle?.dispose?.();
    } catch {}
    popoverHandle = registerAccountsPopover();
    syncUnit();
    renderBody();
  };
  const stopLocale = ctx.state?.subscribe?.('state:host.locale@1', applyLocaleValue);

  const stopState = ctx.state?.subscribe?.('state:accounts.vault@1', (nextState) => {
    if (nextState && typeof nextState === 'object') {
      vaultState = nextState;
      syncUnit();
      renderBody();
    }
  });

  const stopSettings = ctx.settings?.onChange?.((nextValues) => {
    settings = { ...DEFAULT_SETTINGS, ...(nextValues || {}) };
    syncUnit();
  });

  disposers.push(
    () => { disposed = true; },
    stopLocale,
    stopState,
    stopSettings,
    stopStyles,
    () => { if (typeof stopUnit === 'function') stopUnit(); stopUnit = null; },
    () => { popoverHandle?.dispose?.(); popoverHandle = null; },
    () => { popBodyEl = null; }
  );
}

function dispose() {
  for (const fn of disposers) {
    try { if (typeof fn === 'function') fn(); } catch {}
  }
  disposers = [];
}

module.exports = {
  mount,
  dispose
};
