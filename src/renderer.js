'use strict';

const { ACCOUNTS_STYLES } = require('./styles');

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
  addNewAccount: '/add-new-account'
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

  let feedback = null; // { kind: 'ok'|'warn'|'error', text: string }
  let pendingAction = null; // string | null
  let disposed = false;
  let confirmingSwitchId = null;
  let confirmingDeleteId = null;
  let confirmingAddNew = false;
  let editingLabelId = null;
  let editingLabelDraft = '';
  let popBodyEl = null;
  let stopUnit = null;
  let popoverHandle = null;

  const stopStyles = ctx.styles?.inject?.(ACCOUNTS_STYLES, {
    scope: 'shadow',
    id: 'accounts-vault-styles'
  });

  async function callAccounts(method, payload, { silent = false } = {}) {
    const route = ACCOUNT_ROUTE_MAP[method];
    if (!route || typeof ctx.bridge?.post !== 'function') {
      const msg = !route ? `未知账号操作: ${method}` : '宿主 Bridge 通道不可用';
      if (!silent) {
        feedback = { kind: 'error', text: msg };
        renderBody();
      }
      return { ok: false, code: 'BRIDGE_UNAVAILABLE', error: msg };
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
        if (!silent) feedback = { kind: 'error', text: res.error || res.code || '操作失败' };
      } else if (method === 'saveCurrent' && res?.ok) {
        feedback = { kind: 'ok', text: `已保存快照：${res.account?.email || ''}` };
      } else if (method === 'deleteAccount' && res?.ok) {
        feedback = { kind: 'ok', text: '已从系统钥匙串 Vault 移除快照' };
      } else if (method === 'updateLabel' && res?.ok) {
        feedback = { kind: 'ok', text: '备注已更新' };
      } else if ((method === 'switchAccount' || method === 'addNewAccount') && res?.ok) {
        feedback = { kind: 'ok', text: '冷切换工作进程已启动，正在安全重启客户端…' };
      }
      return res;
    } catch (err) {
      if (disposed) return { ok: false, error: 'Plugin disposed' };
      const msg = err?.message || String(err);
      if (!silent) {
        feedback = { kind: 'error', text: msg };
      }
      return { ok: false, error: msg };
    } finally {
      pendingAction = null;
      if (!disposed) renderBody();
    }
  }

  function formatBadgeLabel() {
    if (vaultState?.isRemoteSsh) return 'SSH (只读)';
    const email = vaultState?.activeSession?.email;
    if (!email) {
      const count = Array.isArray(vaultState?.accounts) ? vaultState.accounts.length : 0;
      return count > 0 ? `未登录 (${count})` : '多账号';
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

    const root = createEl(doc, 'div', 'agy-acc-root');
    const accounts = Array.isArray(vaultState?.accounts) ? vaultState.accounts : [];
    const activeEmail = vaultState?.activeSession?.email || null;
    const activeTier = vaultState?.activeSession?.tier || null;
    const sessionDiag = vaultState?.sessionDiagnostic || null;
    const isSsh = Boolean(vaultState?.isRemoteSsh);
    const isSupported = vaultState?.supported !== false;
    const isBusy = Boolean(pendingAction);
    const actionsDisabled = isSsh || !isSupported || isBusy;

    // 1. Remote SSH notice
    if (isSsh) {
      root.appendChild(
        createEl(
          doc,
          'div',
          'agy-acc-banner agy-acc-banner--warn',
          'Zero-Patch 模式下暂不支持复用内置 SSH 通道原地换号'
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
          `当前平台 (${vaultState?.platform || 'unknown'}) 暂不支持系统钥匙串 Vault，插件拒绝明文降级。`
        )
      );
    }

    // 3. Feedback banner
    if (feedback?.text) {
      const cls =
        feedback.kind === 'error'
          ? 'agy-acc-banner agy-acc-banner--error'
          : feedback.kind === 'warn'
            ? 'agy-acc-banner agy-acc-banner--warn'
            : 'agy-acc-banner agy-acc-banner--ok';
      root.appendChild(createEl(doc, 'div', cls, feedback.text));
    }

    // 3b. Session diagnostic banner when unauthenticated
    if (!activeEmail && sessionDiag?.message && !isSsh && isSupported) {
      const isRpcErr = String(sessionDiag.code || '').startsWith('RPC_');
      const diagCls = isRpcErr ? 'agy-acc-banner agy-acc-banner--error' : 'agy-acc-banner agy-acc-banner--warn';
      root.appendChild(createEl(doc, 'div', diagCls, `[${sessionDiag.code || 'DIAG'}] ${sessionDiag.message}`));
    }

    // 4. Last cold-switch result banner
    if (vaultState?.lastSwitchResult) {
      const last = vaultState.lastSwitchResult;
      const cls = last.ok ? 'agy-acc-banner agy-acc-banner--ok' : 'agy-acc-banner agy-acc-banner--error';
      const msg = last.ok
        ? `上次冷切成功 (${last.mode === 'add-new' ? '添加新账号' : '切换账号'})`
        : `上次冷切失败 [${last.code || 'ERROR'}]: ${last.error || ''}`;
      root.appendChild(createEl(doc, 'div', cls, msg));
    }

    // 5. Unauthenticated quick-switch bar
    if (!activeEmail && accounts.length > 0 && !actionsDisabled) {
      const quick = createEl(doc, 'div', 'agy-acc-card');
      quick.appendChild(createEl(doc, 'div', 'agy-acc-title', '当前未登录 · 快捷切回已有账号'));
      const quickActions = createEl(doc, 'div', 'agy-acc-actions');
      for (const acc of accounts.slice(0, 3)) {
        const btn = createEl(
          doc,
          'button',
          'agy-acc-btn agy-acc-btn--primary',
          `切回 ${acc.label || acc.email}`
        );
        btn.type = 'button';
        btn.addEventListener('click', () => {
          confirmingSwitchId = acc.id;
          confirmingDeleteId = null;
          confirmingAddNew = false;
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
        ? `登录态检测失败 (${sessionDiag.code})`
        : '当前未登录';
    infoCol.appendChild(createEl(doc, 'div', 'agy-acc-title', sessionTitle));
    const subtitle = activeEmail && activeTier
      ? `${activeTier} · 系统钥匙串 Vault · 已存 ${accounts.length} 个账号`
      : `系统钥匙串 Vault · 已存 ${accounts.length} 个账号`;
    infoCol.appendChild(createEl(doc, 'div', 'agy-acc-muted', subtitle));
    headerRow.appendChild(infoCol);

    const refreshBtn = createEl(
      doc,
      'button',
      'agy-acc-btn',
      pendingAction === 'getState' ? '刷新中…' : '刷新'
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
      pendingAction === 'saveCurrent' ? '保存中…' : '保存当前账号'
    );
    saveBtn.type = 'button';
    saveBtn.disabled = actionsDisabled || !activeEmail;
    saveBtn.addEventListener('click', () => {
      void callAccounts('saveCurrent', {});
    });
    topActions.appendChild(saveBtn);

    const addBtn = createEl(doc, 'button', 'agy-acc-btn', '添加新账号');
    addBtn.type = 'button';
    addBtn.disabled = actionsDisabled;
    addBtn.addEventListener('click', () => {
      confirmingAddNew = !confirmingAddNew;
      confirmingSwitchId = null;
      confirmingDeleteId = null;
      renderBody();
    });
    topActions.appendChild(addBtn);
    currentCard.appendChild(topActions);

    if (confirmingAddNew) {
      const box = createEl(doc, 'div', 'agy-acc-confirm');
      box.appendChild(
        createEl(
          doc,
          'div',
          null,
          '将先自动备份当前账号（不吊销原 Refresh Token），随后冷停客户端进入新号登录。'
        )
      );
      const row = createEl(doc, 'div', 'agy-acc-actions');
      const okBtn = createEl(doc, 'button', 'agy-acc-btn agy-acc-btn--primary', '确认冷切添加');
      okBtn.type = 'button';
      okBtn.addEventListener('click', () => {
        confirmingAddNew = false;
        void callAccounts('addNewAccount', { confirm: true });
      });
      const cancelBtn = createEl(doc, 'button', 'agy-acc-btn', '取消');
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', () => {
        confirmingAddNew = false;
        renderBody();
      });
      row.appendChild(okBtn);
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
          '暂无已保存快照。登录后点击「保存当前账号」即可存入系统钥匙串（零明文落盘）。'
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
          top.appendChild(createEl(doc, 'span', 'agy-acc-pill', '当前'));
        } else if (!acc.vaultExists) {
          top.appendChild(createEl(doc, 'span', 'agy-acc-pill', '钥匙串缺失'));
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
          const saveLblBtn = createEl(doc, 'button', 'agy-acc-btn agy-acc-btn--primary', '保存备注');
          saveLblBtn.type = 'button';
          saveLblBtn.addEventListener('click', () => {
            const draft = editingLabelDraft;
            editingLabelId = null;
            void callAccounts('updateLabel', { accountId: acc.id, label: draft });
          });
          const cancelLblBtn = createEl(doc, 'button', 'agy-acc-btn', '取消');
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
          const switchBtn = createEl(doc, 'button', 'agy-acc-btn agy-acc-btn--primary', '切换');
          switchBtn.type = 'button';
          switchBtn.disabled = actionsDisabled || acc.isActive || !acc.vaultExists;
          switchBtn.addEventListener('click', () => {
            confirmingSwitchId = acc.id;
            confirmingDeleteId = null;
            confirmingAddNew = false;
            renderBody();
          });
          itemActions.appendChild(switchBtn);

          const editBtn = createEl(doc, 'button', 'agy-acc-btn', '备注');
          editBtn.type = 'button';
          editBtn.addEventListener('click', () => {
            editingLabelId = acc.id;
            editingLabelDraft = acc.label || acc.email;
            renderBody();
          });
          itemActions.appendChild(editBtn);

          const delBtn = createEl(doc, 'button', 'agy-acc-btn agy-acc-btn--danger', '删除');
          delBtn.type = 'button';
          delBtn.addEventListener('click', () => {
            confirmingDeleteId = acc.id;
            confirmingSwitchId = null;
            confirmingAddNew = false;
            renderBody();
          });
          itemActions.appendChild(delBtn);
          item.appendChild(itemActions);
        }

        if (confirmingSwitchId === acc.id) {
          const box = createEl(doc, 'div', 'agy-acc-confirm');
          box.appendChild(createEl(doc, 'div', null, `确认冷切换至 ${acc.email}？将关闭并重启客户端。`));
          const row = createEl(doc, 'div', 'agy-acc-actions');
          const okBtn = createEl(doc, 'button', 'agy-acc-btn agy-acc-btn--primary', '确认冷切');
          okBtn.type = 'button';
          okBtn.addEventListener('click', () => {
            confirmingSwitchId = null;
            void callAccounts('switchAccount', { accountId: acc.id, confirm: true });
          });
          const cancelBtn = createEl(doc, 'button', 'agy-acc-btn', '取消');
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
          box.appendChild(createEl(doc, 'div', null, `确认从系统钥匙串永久删除 ${acc.email} 的快照？`));
          const row = createEl(doc, 'div', 'agy-acc-actions');
          const okBtn = createEl(doc, 'button', 'agy-acc-btn agy-acc-btn--danger', '确认删除');
          okBtn.type = 'button';
          okBtn.addEventListener('click', () => {
            confirmingDeleteId = null;
            void callAccounts('deleteAccount', { accountId: acc.id, confirm: true });
          });
          const cancelBtn = createEl(doc, 'button', 'agy-acc-btn', '取消');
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

  popoverHandle = ctx.topbar.registerPopover({
    id: 'accounts-popover',
    anchorId: 'accounts-badge',
    title: '多账号冷切换 (Keychain Vault)',
    render(bodyNode) {
      popBodyEl = bodyNode;
      renderBody();
      if (typeof ctx.bridge?.post === 'function' && !pendingAction) {
        void callAccounts('getState');
      }
    }
  });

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
