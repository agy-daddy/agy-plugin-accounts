'use strict';

const { ACCOUNTS_STYLES } = require('./styles');
const { extractLocaleFromState, normalizeLocale, normalizeDisplayTier, t, formatErrorCode, formatDiagnostic } = require('./i18n');

const DEFAULT_SETTINGS = Object.freeze({ showTopbarBadge: true, accentPreset: 'neutral', accentCustomHex: '' });
const ACCENT_PRESET_HEX = Object.freeze({ neutral: null, blue: '#3b82f6', violet: '#8b5cf6', emerald: '#10b981', amber: '#f59e0b' });
const ACCOUNTS_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/>' +
  '<path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>';

const ACCOUNT_ROUTE_MAP = Object.freeze({
  getState: '/state', openPanel: '/open-panel', saveCurrent: '/save-current', updateLabel: '/update-label',
  deleteAccount: '/delete-account', switchAccount: '/switch-account', addNewAccount: '/add-new-account', cancelAdd: '/add-cancel'
});
const PANEL_EVENTS_ROUTE = '/panel-events';
const PANEL_EVENTS_TIMEOUT_MS = 25000;
const PANEL_POLL_FAST_GUARD_MS = 250;
const PANEL_POLL_BACKOFF_MIN_MS = 400;
const PANEL_POLL_BACKOFF_MAX_MS = 5000;

let disposers = [];

/** @param {unknown} raw @returns {string | null} */
function normalizeAccentHex(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(clean)) return clean.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(clean)) return `#${clean[1]}${clean[1]}${clean[2]}${clean[2]}${clean[3]}${clean[3]}`.toLowerCase();
  return null;
}

const hexToRgba = (hex, a) => { const n = parseInt(hex.slice(1), 16); return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`; };

/** @param {Record<string, any> | null | undefined} currentSettings @returns {string | null} */
function resolveAccentHex(currentSettings) {
  if (!currentSettings || typeof currentSettings !== 'object') return null;
  const custom = normalizeAccentHex(currentSettings.accentCustomHex);
  if (custom) return custom;
  const preset = typeof currentSettings.accentPreset === 'string' ? currentSettings.accentPreset.trim().toLowerCase() : 'neutral';
  return Object.prototype.hasOwnProperty.call(ACCENT_PRESET_HEX, preset) ? ACCENT_PRESET_HEX[preset] : null;
}

function applyAccentTokens(rootEl, currentSettings) {
  if (typeof rootEl?.style?.setProperty !== 'function') return;
  const hex = resolveAccentHex(currentSettings);
  if (!hex) return;
  rootEl.style.setProperty('--agy-acc-accent', hex);
  rootEl.style.setProperty('--agy-acc-accent-border', hexToRgba(hex, 0.45));
  rootEl.style.setProperty('--agy-acc-accent-bg', hexToRgba(hex, 0.14));
  rootEl.style.setProperty('--agy-acc-accent-bg-soft', hexToRgba(hex, 0.05));
}

const normalizeEmailKey = (email) => (typeof email === 'string' ? email.trim().toLowerCase() : '');

/** @param {any} doc @param {string} tag @param {string | null} [cls] @param {string | number | null} [text] @param {Record<string, string>} [attrs] @param {any[]} [children] */
function createEl(doc, tag, cls, text, attrs, children) {
  const el = doc.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined && text !== null) el.textContent = String(text);
  if (attrs && typeof el.setAttribute === 'function') {
    for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) el.setAttribute(k, String(v));
  }
  if (children) for (const ch of children) if (ch) el.appendChild(ch);
  return el;
}

/** @param {any} doc @param {string} cls @param {string} text @param {() => void} onClick @param {{ disabled?: boolean, action?: string, attrs?: Record<string, string> }} [opts] */
function createBtn(doc, cls, text, onClick, opts = {}) {
  const attrs = opts.action ? { 'data-action': opts.action, ...(opts.attrs || {}) } : opts.attrs;
  const btn = createEl(doc, 'button', cls, text, attrs);
  btn.type = 'button';
  if (opts.disabled) btn.disabled = true;
  btn.addEventListener('click', onClick);
  return btn;
}

/** @param {any} raw @returns {any | null} */
function normalizeStatePayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.value && typeof raw.value === 'object') return raw.value;
  return (raw.gui || raw.cli || Array.isArray(raw.accounts)) ? raw : null;
}

function getPoolSnapshots(vaultState) {
  const cli = vaultState?.cli && typeof vaultState.cli === 'object'
    ? vaultState.cli
    : { officialSlotExists: Boolean(vaultState?.officialSlotExists), activeSession: vaultState?.activeSession || { authenticated: false, email: null, tier: null }, sessionDiagnostic: vaultState?.sessionDiagnostic || null, accounts: Array.isArray(vaultState?.accounts) ? vaultState.accounts : [], activeAccountId: vaultState?.activeAccountId || null };
  const gui = vaultState?.gui && typeof vaultState.gui === 'object'
    ? vaultState.gui
    : { dbExists: true, activeSession: { authenticated: false, email: null, name: null, tier: null }, accounts: [], activeAccountId: null };
  return { cli, gui };
}

function buildUnifiedAccountEntries(vaultState) {
  const { cli, gui } = getPoolSnapshots(vaultState);
  const guiActiveEmail = gui.activeSession?.authenticated ? normalizeEmailKey(gui.activeSession.email) : '';
  const cliActiveEmail = cli.activeSession?.authenticated ? normalizeEmailKey(cli.activeSession.email) : '';
  /** @type {Map<string, any>} */
  const map = new Map();
  let order = 0;

  const ensureEntry = (rawEmail) => {
    const email = normalizeEmailKey(rawEmail);
    if (!email) return null;
    if (!map.has(email)) {
      map.set(email, {
        email, label: email, tier: null, gui: null, cli: null,
        isGuiActive: email === guiActiveEmail, isCliActive: email === cliActiveEmail,
        isAnyActive: email === guiActiveEmail || email === cliActiveEmail, sortTs: 0, order: order++
      });
    }
    return map.get(email);
  };

  const applyRecord = (pool, acc) => {
    if (!acc || typeof acc !== 'object') return;
    const entry = ensureEntry(acc.email);
    if (!entry) return;
    const isGui = pool === 'gui';
    const active = Boolean(acc.isActive || ((isGui ? guiActiveEmail : cliActiveEmail) === entry.email));
    entry[pool] = { ...acc, pool, email: entry.email, vaultExists: acc.vaultExists !== false, isActive: active };
    if (isGui && active) entry.isGuiActive = true;
    if (!isGui && active) entry.isCliActive = true;
    entry.isAnyActive = Boolean(entry.isGuiActive || entry.isCliActive);
    const trimmedLabel = typeof acc.label === 'string' ? acc.label.trim() : '';
    const hasCustom = trimmedLabel && normalizeEmailKey(trimmedLabel) !== entry.email;
    if (trimmedLabel && ((hasCustom && (normalizeEmailKey(entry.label) === entry.email || isGui)) || normalizeEmailKey(entry.label) === entry.email)) {
      entry.label = trimmedLabel;
    }
    const normTier = normalizeDisplayTier(acc.tier);
    if (normTier && (!entry.tier || isGui)) entry.tier = normTier;
    const ts = Date.parse(acc.lastSwitchedAt || acc.savedAt || '') || 0;
    if (ts > entry.sortTs) entry.sortTs = ts;
  };

  for (const acc of Array.isArray(gui.accounts) ? gui.accounts : []) applyRecord('gui', acc);
  for (const acc of Array.isArray(cli.accounts) ? cli.accounts : []) applyRecord('cli', acc);

  if (guiActiveEmail) {
    const e = ensureEntry(guiActiveEmail);
    if (e) {
      e.isGuiActive = e.isAnyActive = true;
      if (normalizeEmailKey(e.label) === e.email && typeof gui.activeSession?.name === 'string' && gui.activeSession.name.trim()) e.label = gui.activeSession.name.trim();
      const gt = normalizeDisplayTier(gui.activeSession?.tier);
      if (!e.tier && gt) e.tier = gt;
    }
  }
  if (cliActiveEmail) {
    const e = ensureEntry(cliActiveEmail);
    if (e) {
      e.isCliActive = e.isAnyActive = true;
      const ct = normalizeDisplayTier(cli.activeSession?.tier);
      if (!e.tier && ct) e.tier = ct;
    }
  }

  return Array.from(map.values()).sort((a, b) =>
    (a.isAnyActive !== b.isAnyActive ? (a.isAnyActive ? -1 : 1) : (b.sortTs !== a.sortTs ? b.sortTs - a.sortTs : a.order - b.order))
  );
}

const matchConfirmTarget = (target, entry) =>
  target && ((target.pool === 'gui' && entry.gui?.id === target.accountId) || (target.pool === 'cli' && entry.cli?.id === target.accountId))
    ? target
    : null;

const LAST_SWITCH_MODE_KEYS = {
  'gui-switch': 'lastSwitch.mode.guiSwitch', 'gui-switch-offline': 'lastSwitch.mode.guiSwitch',
  'gui-add-new': 'lastSwitch.mode.guiAddNew', 'cli-switch': 'lastSwitch.mode.cliSwitch', 'add-new': 'lastSwitch.mode.addNew'
};

/** @param {any} ctx */
async function mount(ctx) {
  let settings = { ...DEFAULT_SETTINGS, ...(ctx.settings?.get?.() || {}) };
  /** @type {any} */
  let vaultState = {
    supported: true, platform: 'darwin', isRemoteSsh: false, officialSlotExists: false,
    activeSession: { authenticated: false, email: null, tier: null }, sessionDiagnostic: null, accounts: [], activeAccountId: null,
    cli: { officialSlotExists: false, activeSession: { authenticated: false, email: null, tier: null }, sessionDiagnostic: null, accounts: [], activeAccountId: null },
    gui: { dbExists: true, activeSession: { authenticated: false, email: null, name: null, tier: null }, accounts: [], activeAccountId: null },
    activeCliCount: 0, activeGuiCount: 0, addingAccount: false, lastSwitchResult: null, panelOpenSeq: 0, pendingPanelRequest: null
  };

  try {
    const hydrated = normalizeStatePayload(await Promise.resolve(ctx.state?.get?.('state:accounts.vault@1')));
    if (hydrated) vaultState = hydrated;
  } catch {}

  let feedback = null;
  let pendingAction = null;
  /** @type {'gui' | 'cli' | null} */
  let pendingAddPool = null;
  let disposed = false;
  let isPopoverOpen = false;
  /** @type {'all' | 'gui' | 'cli'} */
  let activeFilter = 'all';
  /** @type {{ pool: 'gui' | 'cli', accountId: string } | null} */
  let confirmingSwitch = null;
  /** @type {{ pool: 'gui' | 'cli', accountId: string } | null} */
  let confirmingDelete = null;
  let confirmingGuiAdd = false;
  let editingLabelEmail = null;
  let editingLabelDraft = '';
  let popBodyEl = null;
  let stopUnit = null;
  let popoverHandle = null;
  let cachedHostLocale = '';
  let initialStateChecked = false;
  let lastHandledPanelSeq = 0;
  let panelPollSeq = 0;
  let pollAbortController = null;
  let panelPollTimer = null;

  try {
    const initLoc = extractLocaleFromState(await Promise.resolve(ctx.state?.get?.('state:host.locale@1')));
    if (initLoc) cachedHostLocale = initLoc;
  } catch {}

  const resolveActiveLocale = () => {
    if (cachedHostLocale) return cachedHostLocale;
    const c = /** @type {any} */ (ctx);
    if (c.locale) return normalizeLocale(c.locale) || 'en';
    if (c.i18n?.locale) return normalizeLocale(c.i18n.locale) || 'en';
    const docLang = globalThis.document?.documentElement?.lang;
    return docLang ? (normalizeLocale(docLang) || 'en') : 'zh-CN';
  };
  const resolveFeedbackText = (fb, locale) =>
    !fb ? '' : fb.code ? formatErrorCode(locale, fb.code, fb.params, fb.fallbackText) : fb.key ? t(locale, fb.key, fb.vars || {}) : (fb.text || '');
  const getAppShortLabel = (pool, locale) => t(locale, pool === 'gui' ? 'app.guiShort' : 'app.cliShort');

  function applyStateUpdate(rawState, opts = {}) {
    const normalized = normalizeStatePayload(rawState);
    if (!normalized) return;
    vaultState = normalized;
    if (opts.fromInitialFetch) {
      const pendingReq = normalized.pendingPanelRequest;
      if (pendingReq && typeof pendingReq === 'object' && Number(pendingReq.seq) > lastHandledPanelSeq) {
        void openPanelFromSignal(pendingReq);
      } else {
        const initSeq = Number(normalized.panelOpenSeq) || 0;
        lastHandledPanelSeq = Math.max(lastHandledPanelSeq, initSeq);
        panelPollSeq = Math.max(panelPollSeq, initSeq);
      }
    }
    syncUnit();
    renderBody();
  }

  const stopStyles = ctx.styles?.inject?.(ACCOUNTS_STYLES, { scope: 'shadow', id: 'accounts-vault-styles' });

  async function callAccounts(method, payload, opts = {}) {
    const silent = Boolean(opts.silent);
    const route = ACCOUNT_ROUTE_MAP[method];
    if (!route || typeof ctx.bridge?.post !== 'function') {
      const code = !route ? 'UNKNOWN_ACTION' : 'BRIDGE_UNAVAILABLE';
      const params = !route ? { method } : {};
      if (!silent) { feedback = { kind: 'error', code, params }; renderBody(); }
      return { ok: false, code, error: formatErrorCode(resolveActiveLocale(), code, params) };
    }

    const reqPayload = payload && typeof payload === 'object' ? payload : {};
    if (!silent) {
      pendingAction = method;
      if (method === 'addNewAccount') pendingAddPool = reqPayload.pool === 'gui' ? 'gui' : 'cli';
      renderBody();
    }
    try {
      const res = await ctx.bridge.post(route, reqPayload);
      if (disposed) return res;
      const locale = resolveActiveLocale();
      if (method === 'getState' && res && typeof res === 'object' && res.ok !== false && normalizeStatePayload(res)) {
        if (!silent && feedback?.kind === 'error') feedback = null;
        applyStateUpdate(res, { fromInitialFetch: opts.fromInitialFetch });
      } else if (res && res.ok === false) {
        if (!silent) feedback = { kind: 'error', code: res.code || 'UNKNOWN', params: res, fallbackText: res.error || '' };
      } else if (res?.ok) {
        const pool = res.pool || reqPayload.pool || 'cli';
        const app = getAppShortLabel(pool, locale);
        const email = res.targetEmail || res.account?.email || '';
        const handlers = {
          saveCurrent: () => ({ fb: { kind: 'ok', key: 'feedback.savedApp', vars: { app, email } }, refresh: true }),
          deleteAccount: () => ({ fb: { kind: 'ok', key: 'feedback.deletedApp', vars: { app } }, refresh: true }),
          updateLabel: () => ({ fb: { kind: 'ok', key: 'feedback.labelUpdated' }, refresh: true }),
          switchAccount: () => pool === 'cli'
            ? { fb: { kind: 'ok', key: 'feedback.cliSwitched', vars: { email } }, refresh: true }
            : res.mode === 'gui-switch-offline'
              ? { fb: { kind: 'ok', key: 'feedback.guiSwitchedOffline', vars: { email } }, refresh: true }
              : { fb: { kind: 'ok', key: 'feedback.guiSwitchStarted', vars: { email } }, refresh: false },
          addNewAccount: () => !res.account?.email && pool === 'gui' && res.relaunched
            ? { fb: { kind: 'ok', key: 'feedback.guiAddStarted' }, refresh: false }
            : { fb: { kind: 'ok', key: 'feedback.addedToVault', vars: { email } }, refresh: true },
          cancelAdd: () => ({ fb: { kind: 'warn', key: 'feedback.addCancelled' }, refresh: true })
        };
        const out = handlers[method]?.();
        if (out) {
          feedback = out.fb;
          if (out.refresh) void callAccounts('getState', null, { silent: true });
        }
      }
      return res;
    } catch (err) {
      if (disposed) return { ok: false, error: 'Plugin disposed' };
      if (!silent) feedback = { kind: 'error', key: 'error.UNKNOWN' };
      return { ok: false, code: 'UNKNOWN', error: err?.message || String(err) };
    } finally {
      if (!silent) {
        if (method === 'addNewAccount') pendingAddPool = null;
        pendingAction = null;
      }
      if (!disposed) renderBody();
    }
  }

  async function openPanelFromSignal(request) {
    if (disposed) return;
    const seq = Number(request?.seq) || 0;
    if (seq > 0 && seq <= lastHandledPanelSeq) return;
    if (seq > 0) { lastHandledPanelSeq = seq; panelPollSeq = Math.max(panelPollSeq, seq); }
    try { await Promise.resolve(ctx.hostDom?.closeNativeSettings?.()).catch(() => {}); } catch {}
    if (disposed) return;
    try {
      const r = await Promise.resolve(popoverHandle?.toggle?.(true));
      isPopoverOpen = typeof r === 'boolean' ? r : (r && typeof r === 'object' && 'open' in r ? Boolean(r.open) : true);
    } catch { isPopoverOpen = true; }
    renderBody();
    if (typeof ctx.bridge?.post === 'function' && pendingAction !== 'getState') void callAccounts('getState', null, { silent: true });
  }

  function formatBadgePresentation() {
    const locale = resolveActiveLocale();
    const { cli, gui } = getPoolSnapshots(vaultState);
    const count = buildUnifiedAccountEntries(vaultState).length;
    const fallback = t(locale, 'tray.unauthenticated');
    const title = t(locale, 'badge.tooltip', {
      gui: gui.activeSession?.authenticated && gui.activeSession?.email ? gui.activeSession.email : fallback,
      cli: cli.activeSession?.authenticated && cli.activeSession?.email ? cli.activeSession.email : fallback
    });
    return {
      label: t(locale, vaultState?.isRemoteSsh ? 'badge.sshReadonly' : 'badge.accounts'),
      badge: count > 0 ? String(count) : null,
      tone: vaultState?.isRemoteSsh ? 'warn' : '',
      title
    };
  }

  function buildConfirmBox(doc, desc, okLabel, okCls, okAction, onOk, onCancel, okDisabled, locale) {
    return createEl(doc, 'div', 'agy-acc-confirm', null, undefined, [
      createEl(doc, 'div', null, desc),
      createEl(doc, 'div', 'agy-acc-actions', null, undefined, [
        createBtn(doc, okCls, okLabel, onOk, { disabled: okDisabled, action: okAction }),
        onCancel ? createBtn(doc, 'agy-acc-btn', t(locale, 'action.cancel'), onCancel) : null
      ])
    ]);
  }

  function buildAppOverviewCard(doc, pool, poolState, locale, actionsDisabled, isAddingCli, isAddingGui) {
    const isGui = pool === 'gui';
    const activeEmail = poolState?.activeSession?.authenticated && poolState?.activeSession?.email ? String(poolState.activeSession.email) : '';
    const savedCount = Array.isArray(poolState?.accounts) ? poolState.accounts.length : 0;
    const isDbMissing = isGui && poolState?.dbExists === false;
    const cliRunning = !isGui ? Number(vaultState?.activeCliCount) || 0 : 0;
    const metaParts = [t(locale, 'app.savedCount', { count: savedCount })];
    const warnMeta = isDbMissing || cliRunning > 0;
    if (isDbMissing) metaParts.push(t(locale, 'app.dbMissing'));
    else if (cliRunning > 0) metaParts.push(t(locale, 'app.cliRunningCount', { count: cliRunning }));

    return createEl(doc, 'div', 'agy-acc-app-card', null, { 'data-app-card': pool }, [
      createEl(doc, 'div', 'agy-acc-app-head', null, undefined, [
        createEl(doc, 'div', 'agy-acc-app-title-wrap', null, undefined, [
          createEl(doc, 'span', `agy-acc-app-badge agy-acc-app-badge--${pool}`, t(locale, isGui ? 'app.guiShort' : 'app.cliShort')),
          createEl(doc, 'span', 'agy-acc-app-name', t(locale, isGui ? 'app.gui' : 'app.cli'))
        ]),
        createEl(doc, 'span', `agy-acc-dot ${activeEmail ? 'agy-acc-dot--on' : 'agy-acc-dot--off'}`)
      ]),
      createEl(doc, 'div', 'agy-acc-app-email', activeEmail || t(locale, 'session.unauthenticated'), activeEmail ? { title: activeEmail } : undefined),
      createEl(doc, 'div', warnMeta ? 'agy-acc-app-meta agy-acc-app-meta--warn' : 'agy-acc-app-meta', metaParts.join(' · ')),
      createEl(doc, 'div', 'agy-acc-app-actions', null, undefined, [
        createBtn(doc, 'agy-acc-btn agy-acc-btn--compact agy-acc-btn--primary', pendingAction === 'saveCurrent' ? t(locale, 'action.saving') : t(locale, isGui ? 'action.saveGui' : 'action.saveCli'), () => { void callAccounts('saveCurrent', { pool }); }, { disabled: actionsDisabled || !activeEmail || isDbMissing, action: `save-${pool}` }),
        (isGui ? isAddingGui : isAddingCli)
          ? createBtn(doc, 'agy-acc-btn agy-acc-btn--compact agy-acc-btn--danger', t(locale, 'action.cancelAdd'), () => { void callAccounts('cancelAdd', { pool }); }, { disabled: pendingAction === 'cancelAdd', action: `cancel-add-${pool}` })
          : createBtn(doc, 'agy-acc-btn agy-acc-btn--compact', t(locale, isGui ? 'action.addGui' : 'action.addCli'), () => { confirmingSwitch = confirmingDelete = null; confirmingGuiAdd = false; void callAccounts('addNewAccount', { pool }); }, { disabled: actionsDisabled, action: `add-${pool}` })
      ])
    ]);
  }

  function buildAccountAppRow(doc, pool, entry, locale, actionsDisabled, isDbMissing) {
    const isGui = pool === 'gui';
    const record = isGui ? entry.gui : entry.cli;
    const isActive = Boolean(isGui ? entry.isGuiActive : entry.isCliActive);
    return createEl(doc, 'div', !record && !isActive ? 'agy-acc-app-row agy-acc-app-row--empty' : 'agy-acc-app-row', null, { 'data-app-row': pool }, [
      createEl(doc, 'div', 'agy-acc-app-row-info', null, undefined, [
        createEl(doc, 'span', `agy-acc-app-badge agy-acc-app-badge--${pool}`, t(locale, isGui ? 'app.guiShort' : 'app.cliShort')),
        isActive ? createEl(doc, 'span', 'agy-acc-dot agy-acc-dot--on') : null,
        isActive ? createEl(doc, 'span', 'agy-acc-pill agy-acc-pill--active', t(locale, 'pill.active')) : null,
        record
          ? (record.vaultExists === false ? createEl(doc, 'span', 'agy-acc-pill agy-acc-pill--warn', t(locale, 'pill.vaultMissing')) : (!isActive ? createEl(doc, 'span', 'agy-acc-muted', t(locale, 'app.ready')) : null))
          : createEl(doc, 'span', 'agy-acc-muted', t(locale, 'app.noSnapshot'))
      ]),
      createEl(doc, 'div', 'agy-acc-app-row-actions', null, undefined, [
        record && !isActive ? createBtn(doc, 'agy-acc-btn agy-acc-btn--compact', t(locale, isGui ? 'action.switchGui' : 'action.switchCli'), () => { confirmingSwitch = { pool, accountId: record.id }; confirmingDelete = null; confirmingGuiAdd = false; renderBody(); }, { disabled: actionsDisabled || record.vaultExists === false || isDbMissing, action: `switch-${pool}` }) : null,
        isActive && !record ? createBtn(doc, 'agy-acc-btn agy-acc-btn--compact agy-acc-btn--primary', t(locale, isGui ? 'action.saveGui' : 'action.saveCli'), () => { void callAccounts('saveCurrent', { pool }); }, { disabled: actionsDisabled || isDbMissing, action: `save-row-${pool}` }) : null,
        record ? createBtn(doc, 'agy-acc-btn agy-acc-btn--compact agy-acc-btn--ghost-danger', t(locale, 'action.delete'), () => { confirmingDelete = { pool, accountId: record.id }; confirmingSwitch = null; confirmingGuiAdd = false; renderBody(); }, { disabled: actionsDisabled, action: `delete-${pool}` }) : null
      ])
    ]);
  }

  function renderBody() {
    const bodyNode = popBodyEl;
    const doc = bodyNode?.ownerDocument || globalThis.document;
    if (!bodyNode || !doc?.createElement) return;
    bodyNode.innerHTML = '';

    const locale = resolveActiveLocale();
    const { cli, gui } = getPoolSnapshots(vaultState);
    const allEntries = buildUnifiedAccountEntries(vaultState);
    const guiEntries = allEntries.filter((e) => Boolean(e.gui || e.isGuiActive));
    const cliEntries = allEntries.filter((e) => Boolean(e.cli || e.isCliActive));
    const visibleEntries = activeFilter === 'gui' ? guiEntries : activeFilter === 'cli' ? cliEntries : allEntries;

    const cliActiveEmail = cli.activeSession?.authenticated && cli.activeSession?.email ? cli.activeSession.email : null;
    const sessionDiag = cli.sessionDiagnostic || vaultState?.sessionDiagnostic || null;
    const isSsh = Boolean(vaultState?.isRemoteSsh);
    const isSupported = vaultState?.supported !== false;
    const isAddingCli = Boolean(vaultState?.addingAccount || (pendingAction === 'addNewAccount' && pendingAddPool === 'cli'));
    const isAddingGui = Boolean(vaultState?.addingGuiAccount || (pendingAction === 'addNewAccount' && pendingAddPool === 'gui'));
    const isBusy = Boolean(pendingAction) || isAddingCli || isAddingGui;
    const actionsDisabled = isSsh || !isSupported || isBusy;
    const isGuiDbMissing = gui.dbExists === false;

    const root = createEl(doc, 'div', 'agy-acc-root');
    const addBanner = (variant, text) => root.appendChild(createEl(doc, 'div', `agy-acc-banner agy-acc-banner--${variant}`, text));
    applyAccentTokens(root, { ...DEFAULT_SETTINGS, ...(vaultState?.settings || {}), ...(settings || {}) });

    if (isSsh) addBanner('warn', t(locale, 'ssh.unsupported'));
    if (!isSupported) addBanner('warn', t(locale, 'platform.unsupported', { platform: vaultState?.platform || 'unknown' }));
    const feedbackText = resolveFeedbackText(feedback, locale);
    if (feedbackText) addBanner(feedback.kind === 'error' ? 'error' : feedback.kind === 'warn' ? 'warn' : 'ok', feedbackText);
    if (!cliActiveEmail && (sessionDiag?.code || sessionDiag?.message) && !isSsh && isSupported) {
      addBanner(String(sessionDiag.code || '').startsWith('RPC_') ? 'error' : 'warn', `[${sessionDiag.code || 'DIAG'}] ${formatDiagnostic(locale, sessionDiag)}`);
    }
    if (vaultState?.lastSwitchResult) {
      const last = vaultState.lastSwitchResult;
      const modeLabel = t(locale, LAST_SWITCH_MODE_KEYS[String(last.mode || '')] || 'lastSwitch.mode.switch');
      addBanner(last.ok ? 'ok' : 'error', last.ok ? t(locale, 'lastSwitch.ok', { modeLabel }) : t(locale, 'lastSwitch.failed', { code: last.code || 'ERROR', error: formatErrorCode(locale, last.code, last, last.error || '') }));
    }
    if (isAddingCli || isAddingGui) {
      root.appendChild(buildConfirmBox(
        doc, t(locale, isAddingGui ? 'addGui.inProgress' : 'addNew.inProgress'), t(locale, 'action.cancelAdd'),
        'agy-acc-btn agy-acc-btn--danger', 'cancel-add-banner',
        () => { void callAccounts('cancelAdd', { pool: isAddingGui ? 'gui' : 'cli' }); }, null, pendingAction === 'cancelAdd', locale
      ));
    }
    if (confirmingGuiAdd) {
      root.appendChild(buildConfirmBox(
        doc, t(locale, 'confirm.addGuiDesc'), t(locale, 'action.confirmAddGui'),
        'agy-acc-btn agy-acc-btn--primary', 'confirm-add-gui',
        () => { confirmingGuiAdd = false; void callAccounts('addNewAccount', { pool: 'gui' }); },
        () => { confirmingGuiAdd = false; renderBody(); }, actionsDisabled, locale
      ));
    }

    root.appendChild(createEl(doc, 'div', 'agy-acc-section', null, { 'data-section': 'apps-overview' }, [
      createEl(doc, 'div', 'agy-acc-section-head', null, undefined, [
        createEl(doc, 'span', 'agy-acc-section-title', t(locale, 'panel.appsOverview')),
        createBtn(doc, 'agy-acc-btn agy-acc-btn--compact', pendingAction === 'getState' ? t(locale, 'action.refreshing') : t(locale, 'action.refresh'), () => { void callAccounts('getState', null, { silent: false }); }, { disabled: isBusy, action: 'refresh' })
      ]),
      createEl(doc, 'div', 'agy-acc-apps-grid', null, undefined, [
        buildAppOverviewCard(doc, 'gui', gui, locale, actionsDisabled, isAddingCli, isAddingGui),
        buildAppOverviewCard(doc, 'cli', cli, locale, actionsDisabled, isAddingCli, isAddingGui)
      ])
    ]));

    /** @type {Array<['all' | 'gui' | 'cli', string]>} */
    const filters = [
      ['all', t(locale, 'panel.filterAll', { count: allEntries.length })],
      ['gui', t(locale, 'panel.filterGui', { count: guiEntries.length })],
      ['cli', t(locale, 'panel.filterCli', { count: cliEntries.length })]
    ];
    const listChildren = visibleEntries.length === 0
      ? [createEl(doc, 'div', 'agy-acc-card', null, undefined, [createEl(doc, 'div', 'agy-acc-empty', t(locale, 'vault.empty'))])]
      : visibleEntries.map((entry) => {
          const editable = entry.gui || entry.cli;
          const displayTier = normalizeDisplayTier(entry.tier);
          const swTarget = matchConfirmTarget(confirmingSwitch, entry);
          const delTarget = matchConfirmTarget(confirmingDelete, entry);
          let editNodes = [];
          if (editingLabelEmail === entry.email && editable) {
            const input = createEl(doc, 'input', 'agy-acc-input');
            input.type = 'text';
            input.value = editingLabelDraft;
            input.addEventListener('input', (ev) => { editingLabelDraft = ev?.target?.value ?? ''; });
            editNodes = [
              input,
              createEl(doc, 'div', 'agy-acc-actions', null, undefined, [
                createBtn(doc, 'agy-acc-btn agy-acc-btn--primary', t(locale, 'action.saveLabel'), () => {
                  const label = editingLabelDraft.trim();
                  if (!label) return;
                  editingLabelEmail = null;
                  void callAccounts('updateLabel', { pool: entry.gui ? 'gui' : 'cli', accountId: editable.id, label, syncEmail: true });
                }),
                createBtn(doc, 'agy-acc-btn', t(locale, 'action.cancel'), () => { editingLabelEmail = null; renderBody(); })
              ])
            ];
          }
          return createEl(doc, 'div', entry.isAnyActive ? 'agy-acc-item agy-acc-item--active' : 'agy-acc-item', null, { 'data-account-email': entry.email }, [
            createEl(doc, 'div', 'agy-acc-row-between', null, undefined, [
              createEl(doc, 'div', 'agy-acc-title-group', null, undefined, [
                createEl(doc, 'div', 'agy-acc-title-line', null, undefined, [
                  createEl(doc, 'span', 'agy-acc-title', entry.label || entry.email),
                  displayTier ? createEl(doc, 'span', 'agy-acc-pill', displayTier) : null
                ]),
                entry.label && normalizeEmailKey(entry.label) !== entry.email ? createEl(doc, 'div', 'agy-acc-muted', entry.email) : null
              ]),
              editable ? createBtn(doc, 'agy-acc-btn agy-acc-btn--compact', t(locale, 'action.editLabel'), () => {
                editingLabelEmail = entry.email; editingLabelDraft = entry.label || entry.email; confirmingSwitch = confirmingDelete = null; renderBody();
              }, { disabled: actionsDisabled, action: 'edit-label' }) : null
            ]),
            ...editNodes,
            createEl(doc, 'div', 'agy-acc-app-rows', null, undefined, [
              buildAccountAppRow(doc, 'gui', entry, locale, actionsDisabled, isGuiDbMissing),
              buildAccountAppRow(doc, 'cli', entry, locale, actionsDisabled, false)
            ]),
            swTarget ? buildConfirmBox(
              doc,
              t(locale, swTarget.pool === 'gui' ? (Number(vaultState?.activeGuiCount) > 0 ? 'confirm.switchGuiDesc' : 'confirm.switchGuiOfflineDesc') : 'confirm.switchCliDesc', { email: entry.email }),
              t(locale, swTarget.pool === 'gui' ? 'action.confirmSwitchGui' : 'action.confirmSwitchCli'),
              'agy-acc-btn agy-acc-btn--primary', `confirm-switch-${swTarget.pool}`,
              () => { const p = { pool: swTarget.pool, accountId: swTarget.accountId, confirm: true }; confirmingSwitch = null; void callAccounts('switchAccount', p); },
              () => { confirmingSwitch = null; renderBody(); }, false, locale
            ) : null,
            delTarget ? buildConfirmBox(
              doc,
              t(locale, 'confirm.deleteAppDesc', { email: entry.email, app: t(locale, delTarget.pool === 'gui' ? 'app.gui' : 'app.cli') }),
              t(locale, 'action.confirmDelete'), 'agy-acc-btn agy-acc-btn--danger', `confirm-delete-${delTarget.pool}`,
              () => { const p = { pool: delTarget.pool, accountId: delTarget.accountId, confirm: true }; confirmingDelete = null; void callAccounts('deleteAccount', p); },
              () => { confirmingDelete = null; renderBody(); }, false, locale
            ) : null
          ]);
        });

    root.appendChild(createEl(doc, 'div', 'agy-acc-section', null, { 'data-section': 'accounts-list' }, [
      createEl(doc, 'div', 'agy-acc-section-head', null, undefined, [
        createEl(doc, 'span', 'agy-acc-section-title', t(locale, 'panel.accountsTitle', { count: allEntries.length })),
        createEl(doc, 'div', 'agy-acc-filter-bar', null, undefined, filters.map(([id, label]) =>
          createBtn(doc, `agy-acc-filter-btn ${activeFilter === id ? 'agy-acc-filter-btn--active' : ''}`, label, () => { activeFilter = id; renderBody(); }, { attrs: { 'data-filter': id } })
        ))
      ]),
      createEl(doc, 'div', 'agy-acc-list', null, undefined, listChildren)
    ]));
    bodyNode.appendChild(root);
  }

  const registerAccountsPopover = () => ctx.topbar.registerPopover({
    id: 'accounts-popover',
    anchorId: 'accounts-badge',
    title: t(resolveActiveLocale(), 'panel.title'),
    render(bodyNode) {
      popBodyEl = bodyNode;
      renderBody();
      if (!initialStateChecked && typeof ctx.bridge?.post === 'function' && !pendingAction) {
        initialStateChecked = true;
        void callAccounts('getState', null, { silent: false, fromInitialFetch: true });
      }
    },
    onToggle(open) {
      isPopoverOpen = Boolean(open);
      if (isPopoverOpen && typeof ctx.bridge?.post === 'function' && pendingAction !== 'getState') {
        void callAccounts('getState', null, { silent: true });
      }
    }
  });

  popoverHandle = registerAccountsPopover();

  function syncUnit() {
    if (settings.showTopbarBadge === false) {
      if (typeof stopUnit === 'function') { try { stopUnit(); } catch {} stopUnit = null; }
      return;
    }
    const { label, badge, tone, title } = formatBadgePresentation();
    if (!stopUnit) {
      stopUnit = ctx.topbar.registerUnit({ id: 'accounts-badge', order: 85, iconSvg: ACCOUNTS_ICON_SVG, label, badge, tone, title, onClick: () => { void popoverHandle?.toggle?.(); } });
    } else {
      void Promise.resolve(ctx.topbar.updateUnit('accounts-badge', { iconSvg: ACCOUNTS_ICON_SVG, label, badge, tone, title })).catch(() => {});
    }
  }

  const waitTracked = (ms) => new Promise((resolve) => {
    if (disposed) return resolve(undefined);
    panelPollTimer = setTimeout(() => { panelPollTimer = null; resolve(undefined); }, ms);
  });

  async function startPanelEventsLoop() {
    if (typeof ctx.bridge?.post !== 'function') return;
    let backoffMs = PANEL_POLL_BACKOFF_MIN_MS;
    while (!disposed) {
      const startedAt = Date.now();
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      pollAbortController = ctrl;
      try {
        const res = await ctx.bridge.post(PANEL_EVENTS_ROUTE, { afterSeq: panelPollSeq, timeoutMs: PANEL_EVENTS_TIMEOUT_MS }, ctrl ? { signal: ctrl.signal } : undefined);
        if (disposed || !res || typeof res !== 'object' || res.channel !== 'accounts-panel-events' || res.closed) break;
        backoffMs = PANEL_POLL_BACKOFF_MIN_MS;
        if (res.state) applyStateUpdate(res.state);
        const reqSeq = Number(res.request?.seq) || 0;
        if (res.request && reqSeq > lastHandledPanelSeq) {
          panelPollSeq = Math.max(panelPollSeq, reqSeq);
          await openPanelFromSignal(res.request);
        } else if (!res.request && Number(res.seq) > panelPollSeq && Number(res.seq) <= lastHandledPanelSeq) {
          panelPollSeq = Number(res.seq);
        }
        if (!res.request && Date.now() - startedAt < 100) await waitTracked(PANEL_POLL_FAST_GUARD_MS);
      } catch {
        if (disposed) break;
        await waitTracked(backoffMs);
        backoffMs = Math.min(PANEL_POLL_BACKOFF_MAX_MS, backoffMs * 2);
      } finally {
        if (pollAbortController === ctrl) pollAbortController = null;
      }
    }
  }

  syncUnit();
  const stopEvents = ctx.events?.on?.('accounts:open-panel@1', (payload) => { void openPanelFromSignal(payload); });
  const stopLocale = ctx.state?.subscribe?.('state:host.locale@1', (val) => {
    if (disposed) return;
    const next = extractLocaleFromState(val);
    if (!next || next === cachedHostLocale) return;
    cachedHostLocale = next;
    const wasOpen = isPopoverOpen;
    try { popoverHandle?.dispose?.(); } catch {}
    popoverHandle = registerAccountsPopover();
    if (wasOpen) void Promise.resolve(popoverHandle?.toggle?.(true)).catch(() => {});
    syncUnit();
    renderBody();
  });
  const stopState = ctx.state?.subscribe?.('state:accounts.vault@1', (nextState) => {
    if (!disposed && nextState && typeof nextState === 'object') applyStateUpdate(nextState);
  });
  const stopSettings = ctx.settings?.onChange?.((nextValues) => {
    settings = { ...DEFAULT_SETTINGS, ...(nextValues || {}) };
    syncUnit();
    if (!disposed && popBodyEl) renderBody();
  });

  disposers.push(
    () => {
      disposed = true;
      if (panelPollTimer) { clearTimeout(panelPollTimer); panelPollTimer = null; }
      if (pollAbortController) { try { pollAbortController.abort(); } catch {} pollAbortController = null; }
    },
    stopEvents, stopLocale, stopState, stopSettings, stopStyles,
    () => { if (typeof stopUnit === 'function') stopUnit(); stopUnit = null; },
    () => { popoverHandle?.dispose?.(); popoverHandle = null; },
    () => { popBodyEl = null; }
  );

  if (typeof ctx.bridge?.post === 'function') {
    initialStateChecked = true;
    void callAccounts('getState', null, { silent: false, fromInitialFetch: true });
    if (!disposed) void startPanelEventsLoop();
  }
}

function dispose() {
  for (const fn of disposers) { try { if (typeof fn === 'function') fn(); } catch {} }
  disposers = [];
}

module.exports = { mount, dispose, buildUnifiedAccountEntries, normalizeStatePayload, resolveAccentHex };
