'use strict';

const { ACCOUNTS_STYLES } = require('./styles');
const {
  extractLocaleFromState,
  normalizeLocale,
  normalizeDisplayTier,
  t,
  formatErrorCode,
  formatDiagnostic
} = require('./i18n');

const DEFAULT_SETTINGS = Object.freeze({
  showTopbarBadge: true,
  accentPreset: 'neutral',
  accentCustomHex: ''
});

const ACCENT_PRESET_HEX = Object.freeze({
  neutral: null,
  blue: '#3b82f6',
  violet: '#8b5cf6',
  emerald: '#10b981',
  amber: '#f59e0b'
});

/**
 * Normalize a #RGB or #RRGGBB hex color string.
 * @param {unknown} raw
 * @returns {string | null}
 */
function normalizeAccentHex(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(clean)) return clean.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(clean)) {
    const r = clean[1];
    const g = clean[2];
    const b = clean[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return null;
}

/**
 * Convert a normalized #RRGGBB color into rgba().
 * @param {string} hex
 * @param {number} alpha
 * @returns {string}
 */
function hexToRgba(hex, alpha) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * Resolve the active accent hex color from plugin settings (null = calm neutral default).
 * @param {Record<string, any> | null | undefined} currentSettings
 * @returns {string | null}
 */
function resolveAccentHex(currentSettings) {
  if (!currentSettings || typeof currentSettings !== 'object') return null;
  const custom = normalizeAccentHex(currentSettings.accentCustomHex);
  if (custom) return custom;
  const preset = typeof currentSettings.accentPreset === 'string'
    ? currentSettings.accentPreset.trim().toLowerCase()
    : 'neutral';
  if (Object.prototype.hasOwnProperty.call(ACCENT_PRESET_HEX, preset)) {
    return ACCENT_PRESET_HEX[preset];
  }
  return null;
}

/**
 * Apply configured accent CSS variables onto the panel root element.
 * @param {any} rootEl
 * @param {Record<string, any> | null | undefined} currentSettings
 */
function applyAccentTokens(rootEl, currentSettings) {
  const setProp = rootEl?.style?.setProperty;
  if (typeof setProp !== 'function') return;
  const accentHex = resolveAccentHex(currentSettings);
  if (!accentHex) return;
  rootEl.style.setProperty('--agy-acc-accent', accentHex);
  rootEl.style.setProperty('--agy-acc-accent-border', hexToRgba(accentHex, 0.45));
  rootEl.style.setProperty('--agy-acc-accent-bg', hexToRgba(accentHex, 0.14));
  rootEl.style.setProperty('--agy-acc-accent-bg-soft', hexToRgba(accentHex, 0.05));
}

const ACCOUNTS_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/>' +
  '<circle cx="9" cy="7" r="4"/>' +
  '<path d="M22 21v-2a4 4 0 0 0-3-3.87"/>' +
  '<path d="M16 3.13a4 4 0 0 1 0 7.75"/>' +
  '</svg>';

const ACCOUNT_ROUTE_MAP = Object.freeze({
  getState: '/state',
  openPanel: '/open-panel',
  saveCurrent: '/save-current',
  updateLabel: '/update-label',
  deleteAccount: '/delete-account',
  switchAccount: '/switch-account',
  addNewAccount: '/add-new-account',
  cancelAdd: '/add-cancel'
});

const PANEL_EVENTS_ROUTE = '/panel-events';
const PANEL_EVENTS_TIMEOUT_MS = 6500;
const PANEL_POLL_FAST_GUARD_MS = 250;
const PANEL_POLL_BACKOFF_MIN_MS = 400;
const PANEL_POLL_BACKOFF_MAX_MS = 5000;

let disposers = [];

/**
 * @param {any} email
 * @returns {string}
 */
function normalizeEmailKey(email) {
  if (typeof email !== 'string') return '';
  return email.trim().toLowerCase();
}

/**
 * @param {any} doc
 * @param {string} tag
 * @param {string | null} [className]
 * @param {string | number | null} [text]
 * @param {Record<string, string>} [attrs]
 */
function createEl(doc, tag, className, text, attrs) {
  const el = doc.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  if (attrs && typeof el.setAttribute === 'function') {
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) {
        el.setAttribute(k, String(v));
      }
    }
  }
  return el;
}

/**
 * @param {any} raw
 * @returns {any | null}
 */
function normalizeStatePayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.value && typeof raw.value === 'object') return raw.value;
  if (raw.gui || raw.cli || Array.isArray(raw.accounts)) return raw;
  return null;
}

/**
 * @param {any} vaultState
 */
function getPoolSnapshots(vaultState) {
  const cli = vaultState?.cli && typeof vaultState.cli === 'object'
    ? vaultState.cli
    : {
        officialSlotExists: Boolean(vaultState?.officialSlotExists),
        activeSession: vaultState?.activeSession || { authenticated: false, email: null, tier: null },
        sessionDiagnostic: vaultState?.sessionDiagnostic || null,
        accounts: Array.isArray(vaultState?.accounts) ? vaultState.accounts : [],
        activeAccountId: vaultState?.activeAccountId || null
      };
  const gui = vaultState?.gui && typeof vaultState.gui === 'object'
    ? vaultState.gui
    : {
        dbExists: true,
        activeSession: { authenticated: false, email: null, name: null, tier: null },
        accounts: [],
        activeAccountId: null
      };
  return { cli, gui };
}

/**
 * Merge GUI and CLI pools by normalized email so users can view all accounts
 * side-by-side and switch each application independently.
 * @param {any} vaultState
 */
function buildUnifiedAccountEntries(vaultState) {
  const { cli, gui } = getPoolSnapshots(vaultState);
  const guiActiveEmail = gui.activeSession?.authenticated ? normalizeEmailKey(gui.activeSession.email) : '';
  const cliActiveEmail = cli.activeSession?.authenticated ? normalizeEmailKey(cli.activeSession.email) : '';

  /** @type {Map<string, any>} */
  const map = new Map();
  let order = 0;

  function ensureEntry(rawEmail) {
    const email = normalizeEmailKey(rawEmail);
    if (!email) return null;
    if (!map.has(email)) {
      map.set(email, {
        email,
        label: email,
        tier: null,
        gui: null,
        cli: null,
        isGuiActive: email === guiActiveEmail,
        isCliActive: email === cliActiveEmail,
        isAnyActive: email === guiActiveEmail || email === cliActiveEmail,
        sortTs: 0,
        order: order++
      });
    }
    return map.get(email);
  }

  function applyRecord(pool, acc) {
    if (!acc || typeof acc !== 'object') return;
    const entry = ensureEntry(acc.email);
    if (!entry) return;
    const active = pool === 'gui'
      ? Boolean(acc.isActive || (guiActiveEmail && entry.email === guiActiveEmail))
      : Boolean(acc.isActive || (cliActiveEmail && entry.email === cliActiveEmail));
    entry[pool] = {
      ...acc,
      pool,
      email: entry.email,
      vaultExists: acc.vaultExists !== false,
      isActive: active
    };
    if (pool === 'gui' && active) entry.isGuiActive = true;
    if (pool === 'cli' && active) entry.isCliActive = true;
    entry.isAnyActive = Boolean(entry.isGuiActive || entry.isCliActive);
    const hasCustomLabel = typeof acc.label === 'string' && acc.label.trim() && normalizeEmailKey(acc.label) !== entry.email;
    if (hasCustomLabel && (normalizeEmailKey(entry.label) === entry.email || pool === 'gui')) {
      entry.label = acc.label.trim();
    } else if (normalizeEmailKey(entry.label) === entry.email && typeof acc.label === 'string' && acc.label.trim()) {
      entry.label = acc.label.trim();
    }
    const normTier = normalizeDisplayTier(acc.tier);
    if (normTier && (!entry.tier || pool === 'gui')) {
      entry.tier = normTier;
    }
    const ts = Date.parse(acc.lastSwitchedAt || acc.savedAt || '') || 0;
    if (ts > entry.sortTs) entry.sortTs = ts;
  }

  for (const acc of Array.isArray(gui.accounts) ? gui.accounts : []) {
    applyRecord('gui', acc);
  }
  for (const acc of Array.isArray(cli.accounts) ? cli.accounts : []) {
    applyRecord('cli', acc);
  }

  if (guiActiveEmail) {
    const e = ensureEntry(guiActiveEmail);
    if (e) {
      e.isGuiActive = true;
      e.isAnyActive = true;
      if (normalizeEmailKey(e.label) === e.email && typeof gui.activeSession?.name === 'string' && gui.activeSession.name.trim()) {
        e.label = gui.activeSession.name.trim();
      }
      const guiTier = normalizeDisplayTier(gui.activeSession?.tier);
      if (!e.tier && guiTier) e.tier = guiTier;
    }
  }
  if (cliActiveEmail) {
    const e = ensureEntry(cliActiveEmail);
    if (e) {
      e.isCliActive = true;
      e.isAnyActive = true;
      const cliTier = normalizeDisplayTier(cli.activeSession?.tier);
      if (!e.tier && cliTier) e.tier = cliTier;
    }
  }

  return Array.from(map.values()).sort((a, b) => {
    if (a.isAnyActive !== b.isAnyActive) return a.isAnyActive ? -1 : 1;
    if (b.sortTs !== a.sortTs) return b.sortTs - a.sortTs;
    return a.order - b.order;
  });
}

/**
 * @param {string} email
 * @param {any} acc
 * @param {string} [fallbackName]
 */
function formatShortAccountName(email, acc, fallbackName) {
  const cleanEmail = String(email || '').trim();
  const label = typeof acc?.label === 'string' && acc.label.trim() ? acc.label.trim() : '';
  const raw = label || (typeof fallbackName === 'string' && fallbackName.trim() ? fallbackName.trim() : '') || cleanEmail.split('@')[0] || '';
  return raw.length > 14 ? `${raw.slice(0, 12)}…` : raw;
}

/**
 * @param {any} last
 */
function getLastSwitchModeKey(last) {
  const mode = String(last?.mode || '');
  if (mode === 'gui-switch' || mode === 'gui-switch-offline') return 'lastSwitch.mode.guiSwitch';
  if (mode === 'gui-add-new') return 'lastSwitch.mode.guiAddNew';
  if (mode === 'cli-switch') return 'lastSwitch.mode.cliSwitch';
  if (mode === 'add-new') return 'lastSwitch.mode.addNew';
  return 'lastSwitch.mode.switch';
}

/**
 * @param {any} ctx
 */
async function mount(ctx) {
  let settings = {
    ...DEFAULT_SETTINGS,
    ...(ctx.settings?.get?.() || {})
  };

  /** @type {any} */
  let vaultState = {
    supported: true,
    platform: 'darwin',
    isRemoteSsh: false,
    officialSlotExists: false,
    activeSession: { authenticated: false, email: null, tier: null },
    sessionDiagnostic: null,
    accounts: [],
    activeAccountId: null,
    cli: {
      officialSlotExists: false,
      activeSession: { authenticated: false, email: null, tier: null },
      sessionDiagnostic: null,
      accounts: [],
      activeAccountId: null
    },
    gui: {
      dbExists: true,
      activeSession: { authenticated: false, email: null, name: null, tier: null },
      accounts: [],
      activeAccountId: null
    },
    activeCliCount: 0,
    activeGuiCount: 0,
    addingAccount: false,
    lastSwitchResult: null,
    panelOpenSeq: 0,
    pendingPanelRequest: null
  };

  try {
    const initialRaw = await Promise.resolve(ctx.state?.get?.('state:accounts.vault@1'));
    const hydrated = normalizeStatePayload(initialRaw);
    if (hydrated) {
      vaultState = hydrated;
    }
  } catch {
    // Fallback to live Bridge fetch below
  }

  /** @type {any} */
  let feedback = null;
  /** @type {string | null} */
  let pendingAction = null;
  let disposed = false;
  let isPopoverOpen = false;
  /** @type {'all' | 'gui' | 'cli'} */
  let activeFilter = 'all';
  /** @type {{ pool: 'gui' | 'cli', accountId: string } | null} */
  let confirmingSwitch = null;
  /** @type {{ pool: 'gui' | 'cli', accountId: string } | null} */
  let confirmingDelete = null;
  let confirmingGuiAdd = false;
  /** @type {string | null} */
  let editingLabelEmail = null;
  let editingLabelDraft = '';
  /** @type {any} */
  let popBodyEl = null;
  /** @type {(() => void) | null} */
  let stopUnit = null;
  /** @type {any} */
  let popoverHandle = null;
  let cachedHostLocale = '';
  let initialStateChecked = false;
  let lastHandledPanelSeq = 0;
  let panelPollSeq = 0;
  /** @type {AbortController | null} */
  let pollAbortController = null;
  /** @type {any} */
  let panelPollTimer = null;

  try {
    const initialLocaleRaw = await Promise.resolve(ctx.state?.get?.('state:host.locale@1'));
    const initialLocale = extractLocaleFromState(initialLocaleRaw);
    if (initialLocale) {
      cachedHostLocale = initialLocale;
    }
  } catch {
    // Fallback below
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

  /**
   * @param {any} fb
   * @param {string} locale
   */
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

  /**
   * @param {string} pool
   * @param {string} locale
   */
  function getAppShortLabel(pool, locale) {
    return t(locale, pool === 'gui' ? 'app.guiShort' : 'app.cliShort');
  }

  /**
   * @param {any} rawState
   * @param {{ fromInitialFetch?: boolean }} [opts]
   */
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

  const stopStyles = ctx.styles?.inject?.(ACCOUNTS_STYLES, {
    scope: 'shadow',
    id: 'accounts-vault-styles'
  });

  /**
   * @param {string} method
   * @param {any} [payload]
   * @param {{ silent?: boolean, fromInitialFetch?: boolean }} [opts]
   */
  async function callAccounts(method, payload, opts = {}) {
    const silent = Boolean(opts.silent);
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

    const reqPayload = payload && typeof payload === 'object' ? payload : {};
    if (!silent) {
      pendingAction = method;
      renderBody();
    }
    try {
      const res = await ctx.bridge.post(route, reqPayload);
      if (disposed) return res;
      if (method === 'getState' && res && typeof res === 'object' && res.ok !== false && normalizeStatePayload(res)) {
        if (!silent && feedback?.kind === 'error') {
          feedback = null;
        }
        applyStateUpdate(res, { fromInitialFetch: opts.fromInitialFetch });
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
        const pool = res.pool || reqPayload.pool || 'cli';
        const locale = resolveActiveLocale();
        feedback = {
          kind: 'ok',
          key: 'feedback.savedApp',
          vars: { app: getAppShortLabel(pool, locale), email: res.account?.email || '' }
        };
        void callAccounts('getState', null, { silent: true });
      } else if (method === 'deleteAccount' && res?.ok) {
        const pool = res.pool || reqPayload.pool || 'cli';
        const locale = resolveActiveLocale();
        feedback = {
          kind: 'ok',
          key: 'feedback.deletedApp',
          vars: { app: getAppShortLabel(pool, locale) }
        };
        void callAccounts('getState', null, { silent: true });
      } else if (method === 'updateLabel' && res?.ok) {
        feedback = { kind: 'ok', key: 'feedback.labelUpdated' };
        void callAccounts('getState', null, { silent: true });
      } else if (method === 'switchAccount' && res?.ok) {
        const pool = res.pool || reqPayload.pool || 'cli';
        const email = res.targetEmail || '';
        if (pool === 'cli') {
          feedback = { kind: 'ok', key: 'feedback.cliSwitched', vars: { email } };
          void callAccounts('getState', null, { silent: true });
        } else if (res.mode === 'gui-switch-offline') {
          feedback = { kind: 'ok', key: 'feedback.guiSwitchedOffline', vars: { email } };
          void callAccounts('getState', null, { silent: true });
        } else {
          feedback = { kind: 'ok', key: 'feedback.guiSwitchStarted', vars: { email } };
        }
      } else if (method === 'addNewAccount' && res?.ok) {
        const pool = res.pool || reqPayload.pool || 'cli';
        if (res.account?.email) {
          feedback = { kind: 'ok', key: 'feedback.addedToVault', vars: { email: res.account.email } };
          void callAccounts('getState', null, { silent: true });
        } else if (pool === 'gui' && res.relaunched) {
          feedback = { kind: 'ok', key: 'feedback.guiAddStarted' };
        } else {
          feedback = { kind: 'ok', key: 'feedback.addedToVault', vars: { email: '' } };
          void callAccounts('getState', null, { silent: true });
        }
      } else if (method === 'cancelAdd' && res?.ok) {
        feedback = { kind: 'warn', key: 'feedback.addCancelled' };
        void callAccounts('getState', null, { silent: true });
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
      if (!silent) {
        pendingAction = null;
      }
      if (!disposed) renderBody();
    }
  }

  /**
   * @param {any} request
   */
  async function openPanelFromSignal(request) {
    if (disposed) return;
    const seq = Number(request?.seq) || 0;
    if (seq > 0 && seq <= lastHandledPanelSeq) return;
    if (seq > 0) {
      lastHandledPanelSeq = seq;
      panelPollSeq = Math.max(panelPollSeq, seq);
    }
    try {
      await Promise.resolve(ctx.hostDom?.closeNativeSettings?.()).catch(() => {});
    } catch {}
    if (disposed) return;
    try {
      const toggleRes = await Promise.resolve(popoverHandle?.toggle?.(true));
      if (typeof toggleRes === 'boolean') {
        isPopoverOpen = toggleRes;
      } else if (toggleRes && typeof toggleRes === 'object' && 'open' in toggleRes) {
        isPopoverOpen = Boolean(toggleRes.open);
      } else {
        isPopoverOpen = true;
      }
    } catch {
      isPopoverOpen = true;
    }
    renderBody();
    if (typeof ctx.bridge?.post === 'function' && pendingAction !== 'getState') {
      void callAccounts('getState', null, { silent: true });
    }
  }

  function formatBadgePresentation() {
    const locale = resolveActiveLocale();
    const { cli, gui } = getPoolSnapshots(vaultState);
    const entries = buildUnifiedAccountEntries(vaultState);
    const count = entries.length;
    const guiEmail = gui.activeSession?.authenticated && gui.activeSession?.email
      ? gui.activeSession.email
      : t(locale, 'tray.unauthenticated');
    const cliEmail = cli.activeSession?.authenticated && cli.activeSession?.email
      ? cli.activeSession.email
      : t(locale, 'tray.unauthenticated');
    const title = t(locale, 'badge.tooltip', { gui: guiEmail, cli: cliEmail });

    if (vaultState?.isRemoteSsh) {
      return {
        label: t(locale, 'badge.sshReadonly'),
        badge: count > 0 ? String(count) : null,
        tone: 'warn',
        title
      };
    }

    const label = t(locale, 'badge.accounts');

    return {
      label,
      badge: count > 0 ? String(count) : null,
      tone: '',
      title
    };
  }

  /**
   * @param {any} doc
   * @param {'gui' | 'cli'} pool
   * @param {any} poolState
   * @param {string} locale
   * @param {boolean} actionsDisabled
   * @param {boolean} isAddingCli
   * @param {boolean} isAddingGui
   */
  function buildAppOverviewCard(doc, pool, poolState, locale, actionsDisabled, isAddingCli, isAddingGui) {
    const card = createEl(doc, 'div', 'agy-acc-app-card', null, { 'data-app-card': pool });
    const isGui = pool === 'gui';
    const activeEmail = poolState?.activeSession?.authenticated && poolState?.activeSession?.email
      ? String(poolState.activeSession.email)
      : '';
    const savedCount = Array.isArray(poolState?.accounts) ? poolState.accounts.length : 0;
    const isDbMissing = isGui && poolState?.dbExists === false;
    const cliRunningCount = !isGui ? Number(vaultState?.activeCliCount) || 0 : 0;

    const head = createEl(doc, 'div', 'agy-acc-app-head');
    const titleWrap = createEl(doc, 'div', 'agy-acc-app-title-wrap');
    titleWrap.appendChild(
      createEl(
        doc,
        'span',
        `agy-acc-app-badge agy-acc-app-badge--${pool}`,
        t(locale, isGui ? 'app.guiShort' : 'app.cliShort')
      )
    );
    titleWrap.appendChild(
      createEl(doc, 'span', 'agy-acc-app-name', t(locale, isGui ? 'app.gui' : 'app.cli'))
    );
    head.appendChild(titleWrap);
    head.appendChild(
      createEl(doc, 'span', `agy-acc-dot ${activeEmail ? 'agy-acc-dot--on' : 'agy-acc-dot--off'}`)
    );
    card.appendChild(head);

    card.appendChild(
      createEl(
        doc,
        'div',
        'agy-acc-app-email',
        activeEmail || t(locale, 'session.unauthenticated'),
        activeEmail ? { title: activeEmail } : undefined
      )
    );

    const metaParts = [t(locale, 'app.savedCount', { count: savedCount })];
    let metaClass = 'agy-acc-app-meta';
    if (isDbMissing) {
      metaParts.push(t(locale, 'app.dbMissing'));
      metaClass = 'agy-acc-app-meta agy-acc-app-meta--warn';
    } else if (cliRunningCount > 0) {
      metaParts.push(t(locale, 'app.cliRunningCount', { count: cliRunningCount }));
      metaClass = 'agy-acc-app-meta agy-acc-app-meta--warn';
    }
    card.appendChild(createEl(doc, 'div', metaClass, metaParts.join(' · ')));

    const acts = createEl(doc, 'div', 'agy-acc-app-actions');
    const saveBtn = createEl(
      doc,
      'button',
      'agy-acc-btn agy-acc-btn--compact agy-acc-btn--primary',
      pendingAction === 'saveCurrent' ? t(locale, 'action.saving') : t(locale, isGui ? 'action.saveGui' : 'action.saveCli'),
      { 'data-action': `save-${pool}` }
    );
    saveBtn.type = 'button';
    saveBtn.disabled = actionsDisabled || !activeEmail || isDbMissing;
    saveBtn.addEventListener('click', () => {
      void callAccounts('saveCurrent', { pool });
    });
    acts.appendChild(saveBtn);

    if (isGui && isAddingGui) {
      const cancelBtn = createEl(
        doc,
        'button',
        'agy-acc-btn agy-acc-btn--compact agy-acc-btn--danger',
        t(locale, 'action.cancelAdd'),
        { 'data-action': 'cancel-add-gui' }
      );
      cancelBtn.type = 'button';
      cancelBtn.disabled = pendingAction === 'cancelAdd';
      cancelBtn.addEventListener('click', () => {
        void callAccounts('cancelAdd', { pool: 'gui' });
      });
      acts.appendChild(cancelBtn);
    } else if (!isGui && isAddingCli) {
      const cancelBtn = createEl(
        doc,
        'button',
        'agy-acc-btn agy-acc-btn--compact agy-acc-btn--danger',
        t(locale, 'action.cancelAdd'),
        { 'data-action': 'cancel-add-cli' }
      );
      cancelBtn.type = 'button';
      cancelBtn.disabled = pendingAction === 'cancelAdd';
      cancelBtn.addEventListener('click', () => {
        void callAccounts('cancelAdd', { pool: 'cli' });
      });
      acts.appendChild(cancelBtn);
    } else {
      const addBtn = createEl(
        doc,
        'button',
        'agy-acc-btn agy-acc-btn--compact',
        t(locale, isGui ? 'action.addGui' : 'action.addCli'),
        { 'data-action': `add-${pool}` }
      );
      addBtn.type = 'button';
      addBtn.disabled = actionsDisabled;
      addBtn.addEventListener('click', () => {
        confirmingSwitch = null;
        confirmingDelete = null;
        confirmingGuiAdd = false;
        void callAccounts('addNewAccount', { pool });
      });
      acts.appendChild(addBtn);
    }

    card.appendChild(acts);
    return card;
  }

  /**
   * @param {any} doc
   * @param {'gui' | 'cli'} pool
   * @param {any} entry
   * @param {string} locale
   * @param {boolean} actionsDisabled
   * @param {boolean} isDbMissing
   */
  function buildAccountAppRow(doc, pool, entry, locale, actionsDisabled, isDbMissing) {
    const isGui = pool === 'gui';
    const record = isGui ? entry.gui : entry.cli;
    const isActive = isGui ? Boolean(entry.isGuiActive) : Boolean(entry.isCliActive);
    const appShort = t(locale, isGui ? 'app.guiShort' : 'app.cliShort');

    const rowCls = !record && !isActive ? 'agy-acc-app-row agy-acc-app-row--empty' : 'agy-acc-app-row';
    const row = createEl(doc, 'div', rowCls, null, { 'data-app-row': pool });
    const info = createEl(doc, 'div', 'agy-acc-app-row-info');
    info.appendChild(createEl(doc, 'span', `agy-acc-app-badge agy-acc-app-badge--${pool}`, appShort));

    if (isActive) {
      info.appendChild(createEl(doc, 'span', 'agy-acc-dot agy-acc-dot--on'));
      info.appendChild(createEl(doc, 'span', 'agy-acc-pill agy-acc-pill--active', t(locale, 'pill.active')));
    }
    if (record) {
      if (record.vaultExists === false) {
        info.appendChild(createEl(doc, 'span', 'agy-acc-pill agy-acc-pill--warn', t(locale, 'pill.vaultMissing')));
      } else if (!isActive) {
        info.appendChild(createEl(doc, 'span', 'agy-acc-muted', t(locale, 'app.ready')));
      }
    } else {
      info.appendChild(createEl(doc, 'span', 'agy-acc-muted', t(locale, 'app.noSnapshot')));
    }
    row.appendChild(info);

    const rowActions = createEl(doc, 'div', 'agy-acc-app-row-actions');
    if (record && !isActive) {
      const swBtn = createEl(
        doc,
        'button',
        'agy-acc-btn agy-acc-btn--compact',
        t(locale, isGui ? 'action.switchGui' : 'action.switchCli'),
        { 'data-action': `switch-${pool}` }
      );
      swBtn.type = 'button';
      swBtn.disabled = actionsDisabled || record.vaultExists === false || isDbMissing;
      swBtn.addEventListener('click', () => {
        confirmingSwitch = { pool, accountId: record.id };
        confirmingDelete = null;
        confirmingGuiAdd = false;
        renderBody();
      });
      rowActions.appendChild(swBtn);
    }

    if (isActive && !record) {
      const saveBtn = createEl(
        doc,
        'button',
        'agy-acc-btn agy-acc-btn--compact agy-acc-btn--primary',
        t(locale, isGui ? 'action.saveGui' : 'action.saveCli'),
        { 'data-action': `save-row-${pool}` }
      );
      saveBtn.type = 'button';
      saveBtn.disabled = actionsDisabled || isDbMissing;
      saveBtn.addEventListener('click', () => {
        void callAccounts('saveCurrent', { pool });
      });
      rowActions.appendChild(saveBtn);
    }

    if (record) {
      const delBtn = createEl(
        doc,
        'button',
        'agy-acc-btn agy-acc-btn--compact agy-acc-btn--ghost-danger',
        t(locale, 'action.delete'),
        { 'data-action': `delete-${pool}` }
      );
      delBtn.type = 'button';
      delBtn.disabled = actionsDisabled;
      delBtn.addEventListener('click', () => {
        confirmingDelete = { pool, accountId: record.id };
        confirmingSwitch = null;
        confirmingGuiAdd = false;
        renderBody();
      });
      rowActions.appendChild(delBtn);
    }

    row.appendChild(rowActions);
    return row;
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
    const visibleEntries =
      activeFilter === 'gui' ? guiEntries : activeFilter === 'cli' ? cliEntries : allEntries;

    const cliActiveEmail = cli.activeSession?.authenticated && cli.activeSession?.email
      ? cli.activeSession.email
      : null;
    const sessionDiag = cli.sessionDiagnostic || vaultState?.sessionDiagnostic || null;
    const isSsh = Boolean(vaultState?.isRemoteSsh);
    const isSupported = vaultState?.supported !== false;
    const isAddingCli = Boolean(vaultState?.addingAccount);
    const isAddingGui = Boolean(vaultState?.addingGuiAccount);
    const isBusy = Boolean(pendingAction) || isAddingCli || isAddingGui;
    const actionsDisabled = isSsh || !isSupported || isBusy;
    const isGuiDbMissing = gui.dbExists === false;

    const root = createEl(doc, 'div', 'agy-acc-root');
    const effectiveSettings = {
      ...DEFAULT_SETTINGS,
      ...(vaultState?.settings || {}),
      ...(settings || {})
    };
    applyAccentTokens(root, effectiveSettings);

    // 1. Remote SSH notice
    if (isSsh) {
      root.appendChild(
        createEl(doc, 'div', 'agy-acc-banner agy-acc-banner--warn', t(locale, 'ssh.unsupported'))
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

    // 3b. CLI diagnostic banner when CLI unauthenticated
    if (!cliActiveEmail && (sessionDiag?.code || sessionDiag?.message) && !isSsh && isSupported) {
      const isRpcErr = String(sessionDiag.code || '').startsWith('RPC_');
      const diagCls = isRpcErr ? 'agy-acc-banner agy-acc-banner--error' : 'agy-acc-banner agy-acc-banner--warn';
      const diagText = formatDiagnostic(locale, sessionDiag);
      root.appendChild(createEl(doc, 'div', diagCls, `[${sessionDiag.code || 'DIAG'}] ${diagText}`));
    }

    // 4. Last switch result banner
    if (vaultState?.lastSwitchResult) {
      const last = vaultState.lastSwitchResult;
      const cls = last.ok ? 'agy-acc-banner agy-acc-banner--ok' : 'agy-acc-banner agy-acc-banner--error';
      const modeLabel = t(locale, getLastSwitchModeKey(last));
      const msg = last.ok
        ? t(locale, 'lastSwitch.ok', { modeLabel })
        : t(locale, 'lastSwitch.failed', {
            code: last.code || 'ERROR',
            error: formatErrorCode(locale, last.code, last, last.error || '')
          });
      root.appendChild(createEl(doc, 'div', cls, msg));
    }

    // 5. CLI isolated login in progress banner
    if (isAddingCli || isAddingGui) {
      const activePool = isAddingGui ? 'gui' : 'cli';
      const box = createEl(doc, 'div', 'agy-acc-confirm');
      box.appendChild(createEl(doc, 'div', null, t(locale, isAddingGui ? 'addGui.inProgress' : 'addNew.inProgress')));
      const row = createEl(doc, 'div', 'agy-acc-actions');
      const cancelAddBtn = createEl(
        doc,
        'button',
        'agy-acc-btn agy-acc-btn--danger',
        t(locale, 'action.cancelAdd'),
        { 'data-action': 'cancel-add-banner' }
      );
      cancelAddBtn.type = 'button';
      cancelAddBtn.disabled = pendingAction === 'cancelAdd';
      cancelAddBtn.addEventListener('click', () => {
        void callAccounts('cancelAdd', { pool: activePool });
      });
      row.appendChild(cancelAddBtn);
      box.appendChild(row);
      root.appendChild(box);
    }

    // 6. GUI add-new confirmation box
    if (confirmingGuiAdd) {
      const box = createEl(doc, 'div', 'agy-acc-confirm');
      box.appendChild(createEl(doc, 'div', null, t(locale, 'confirm.addGuiDesc')));
      const row = createEl(doc, 'div', 'agy-acc-actions');
      const okBtn = createEl(
        doc,
        'button',
        'agy-acc-btn agy-acc-btn--primary',
        t(locale, 'action.confirmAddGui'),
        { 'data-action': 'confirm-add-gui' }
      );
      okBtn.type = 'button';
      okBtn.disabled = actionsDisabled;
      okBtn.addEventListener('click', () => {
        confirmingGuiAdd = false;
        void callAccounts('addNewAccount', { pool: 'gui' });
      });
      const cancelBtn = createEl(doc, 'button', 'agy-acc-btn', t(locale, 'action.cancel'));
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', () => {
        confirmingGuiAdd = false;
        renderBody();
      });
      row.appendChild(okBtn);
      row.appendChild(cancelBtn);
      box.appendChild(row);
      root.appendChild(box);
    }

    // 7. Per-app active account overview section
    const overviewSection = createEl(doc, 'div', 'agy-acc-section', null, { 'data-section': 'apps-overview' });
    const overviewHead = createEl(doc, 'div', 'agy-acc-section-head');
    overviewHead.appendChild(createEl(doc, 'span', 'agy-acc-section-title', t(locale, 'panel.appsOverview')));
    const refreshBtn = createEl(
      doc,
      'button',
      'agy-acc-btn agy-acc-btn--compact',
      pendingAction === 'getState' ? t(locale, 'action.refreshing') : t(locale, 'action.refresh'),
      { 'data-action': 'refresh' }
    );
    refreshBtn.type = 'button';
    refreshBtn.disabled = isBusy;
    refreshBtn.addEventListener('click', () => {
      void callAccounts('getState', null, { silent: false });
    });
    overviewHead.appendChild(refreshBtn);
    overviewSection.appendChild(overviewHead);

    const appsGrid = createEl(doc, 'div', 'agy-acc-apps-grid');
    appsGrid.appendChild(buildAppOverviewCard(doc, 'gui', gui, locale, actionsDisabled, isAddingCli, isAddingGui));
    appsGrid.appendChild(buildAppOverviewCard(doc, 'cli', cli, locale, actionsDisabled, isAddingCli, isAddingGui));
    overviewSection.appendChild(appsGrid);
    root.appendChild(overviewSection);

    // 8. Multi-account list with per-app switching
    const listSection = createEl(doc, 'div', 'agy-acc-section', null, { 'data-section': 'accounts-list' });
    const listHead = createEl(doc, 'div', 'agy-acc-section-head');
    listHead.appendChild(
      createEl(doc, 'span', 'agy-acc-section-title', t(locale, 'panel.accountsTitle', { count: allEntries.length }))
    );

    const filterBar = createEl(doc, 'div', 'agy-acc-filter-bar');
    /** @type {Array<{ id: 'all' | 'gui' | 'cli', label: string }>} */
    const filters = [
      { id: 'all', label: t(locale, 'panel.filterAll', { count: allEntries.length }) },
      { id: 'gui', label: t(locale, 'panel.filterGui', { count: guiEntries.length }) },
      { id: 'cli', label: t(locale, 'panel.filterCli', { count: cliEntries.length }) }
    ];
    for (const f of filters) {
      const fBtn = createEl(
        doc,
        'button',
        `agy-acc-filter-btn ${activeFilter === f.id ? 'agy-acc-filter-btn--active' : ''}`,
        f.label,
        { 'data-filter': f.id }
      );
      fBtn.type = 'button';
      fBtn.addEventListener('click', () => {
        activeFilter = f.id;
        renderBody();
      });
      filterBar.appendChild(fBtn);
    }
    listHead.appendChild(filterBar);
    listSection.appendChild(listHead);

    const list = createEl(doc, 'div', 'agy-acc-list');
    if (visibleEntries.length === 0) {
      const emptyCard = createEl(doc, 'div', 'agy-acc-card');
      emptyCard.appendChild(createEl(doc, 'div', 'agy-acc-empty', t(locale, 'vault.empty')));
      list.appendChild(emptyCard);
    } else {
      for (const entry of visibleEntries) {
        const itemCls = entry.isAnyActive ? 'agy-acc-item agy-acc-item--active' : 'agy-acc-item';
        const item = createEl(doc, 'div', itemCls, null, { 'data-account-email': entry.email });

        const topRow = createEl(doc, 'div', 'agy-acc-row-between');
        const titleGroup = createEl(doc, 'div', 'agy-acc-title-group');
        const titleLine = createEl(doc, 'div', 'agy-acc-title-line');
        titleLine.appendChild(createEl(doc, 'span', 'agy-acc-title', entry.label || entry.email));
        const displayTier = normalizeDisplayTier(entry.tier);
        if (displayTier) {
          titleLine.appendChild(createEl(doc, 'span', 'agy-acc-pill', displayTier));
        }
        titleGroup.appendChild(titleLine);
        if (entry.label && normalizeEmailKey(entry.label) !== entry.email) {
          titleGroup.appendChild(createEl(doc, 'div', 'agy-acc-muted', entry.email));
        }
        topRow.appendChild(titleGroup);

        const editableRecord = entry.gui || entry.cli;
        if (editableRecord) {
          const editBtn = createEl(
            doc,
            'button',
            'agy-acc-btn agy-acc-btn--compact',
            t(locale, 'action.editLabel'),
            { 'data-action': 'edit-label' }
          );
          editBtn.type = 'button';
          editBtn.disabled = actionsDisabled;
          editBtn.addEventListener('click', () => {
            editingLabelEmail = entry.email;
            editingLabelDraft = entry.label || entry.email;
            confirmingSwitch = null;
            confirmingDelete = null;
            renderBody();
          });
          topRow.appendChild(editBtn);
        }
        item.appendChild(topRow);

        if (editingLabelEmail === entry.email && editableRecord) {
          const input = createEl(doc, 'input', 'agy-acc-input');
          input.type = 'text';
          input.value = editingLabelDraft;
          input.addEventListener('input', (ev) => {
            editingLabelDraft = ev?.target?.value ?? '';
          });
          const editRow = createEl(doc, 'div', 'agy-acc-actions');
          const saveLabelBtn = createEl(doc, 'button', 'agy-acc-btn agy-acc-btn--primary', t(locale, 'action.saveLabel'));
          saveLabelBtn.type = 'button';
          saveLabelBtn.addEventListener('click', () => {
            const label = editingLabelDraft.trim();
            if (!label) return;
            editingLabelEmail = null;
            void callAccounts('updateLabel', {
              pool: entry.gui ? 'gui' : 'cli',
              accountId: editableRecord.id,
              label,
              syncEmail: true
            });
          });
          const cancelEditBtn = createEl(doc, 'button', 'agy-acc-btn', t(locale, 'action.cancel'));
          cancelEditBtn.type = 'button';
          cancelEditBtn.addEventListener('click', () => {
            editingLabelEmail = null;
            renderBody();
          });
          editRow.appendChild(saveLabelBtn);
          editRow.appendChild(cancelEditBtn);
          item.appendChild(input);
          item.appendChild(editRow);
        }

        const appRows = createEl(doc, 'div', 'agy-acc-app-rows');
        appRows.appendChild(buildAccountAppRow(doc, 'gui', entry, locale, actionsDisabled, isGuiDbMissing));
        appRows.appendChild(buildAccountAppRow(doc, 'cli', entry, locale, actionsDisabled, false));
        item.appendChild(appRows);

        // Inline confirm switch (GUI or CLI)
        const switchTarget =
          confirmingSwitch &&
          ((confirmingSwitch.pool === 'gui' && entry.gui?.id === confirmingSwitch.accountId) ||
            (confirmingSwitch.pool === 'cli' && entry.cli?.id === confirmingSwitch.accountId))
            ? confirmingSwitch
            : null;
        if (switchTarget) {
          const isGuiSwitch = switchTarget.pool === 'gui';
          const descKey = isGuiSwitch
            ? (Number(vaultState?.activeGuiCount) > 0 ? 'confirm.switchGuiDesc' : 'confirm.switchGuiOfflineDesc')
            : 'confirm.switchCliDesc';
          const box = createEl(doc, 'div', 'agy-acc-confirm');
          box.appendChild(createEl(doc, 'div', null, t(locale, descKey, { email: entry.email })));
          const row = createEl(doc, 'div', 'agy-acc-actions');
          const okBtn = createEl(
            doc,
            'button',
            'agy-acc-btn agy-acc-btn--primary',
            t(locale, isGuiSwitch ? 'action.confirmSwitchGui' : 'action.confirmSwitchCli'),
            { 'data-action': `confirm-switch-${switchTarget.pool}` }
          );
          okBtn.type = 'button';
          okBtn.addEventListener('click', () => {
            const payload = { pool: switchTarget.pool, accountId: switchTarget.accountId, confirm: true };
            confirmingSwitch = null;
            void callAccounts('switchAccount', payload);
          });
          const cancelBtn = createEl(doc, 'button', 'agy-acc-btn', t(locale, 'action.cancel'));
          cancelBtn.type = 'button';
          cancelBtn.addEventListener('click', () => {
            confirmingSwitch = null;
            renderBody();
          });
          row.appendChild(okBtn);
          row.appendChild(cancelBtn);
          box.appendChild(row);
          item.appendChild(box);
        }

        // Inline confirm delete (GUI or CLI)
        const deleteTarget =
          confirmingDelete &&
          ((confirmingDelete.pool === 'gui' && entry.gui?.id === confirmingDelete.accountId) ||
            (confirmingDelete.pool === 'cli' && entry.cli?.id === confirmingDelete.accountId))
            ? confirmingDelete
            : null;
        if (deleteTarget) {
          const appName = t(locale, deleteTarget.pool === 'gui' ? 'app.gui' : 'app.cli');
          const box = createEl(doc, 'div', 'agy-acc-confirm');
          box.appendChild(createEl(doc, 'div', null, t(locale, 'confirm.deleteAppDesc', { email: entry.email, app: appName })));
          const row = createEl(doc, 'div', 'agy-acc-actions');
          const okBtn = createEl(
            doc,
            'button',
            'agy-acc-btn agy-acc-btn--danger',
            t(locale, 'action.confirmDelete'),
            { 'data-action': `confirm-delete-${deleteTarget.pool}` }
          );
          okBtn.type = 'button';
          okBtn.addEventListener('click', () => {
            const payload = { pool: deleteTarget.pool, accountId: deleteTarget.accountId, confirm: true };
            confirmingDelete = null;
            void callAccounts('deleteAccount', payload);
          });
          const cancelBtn = createEl(doc, 'button', 'agy-acc-btn', t(locale, 'action.cancel'));
          cancelBtn.type = 'button';
          cancelBtn.addEventListener('click', () => {
            confirmingDelete = null;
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

    listSection.appendChild(list);
    root.appendChild(listSection);
    bodyNode.appendChild(root);
  }

  function registerAccountsPopover() {
    return ctx.topbar.registerPopover({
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
  }

  popoverHandle = registerAccountsPopover();

  function syncUnit() {
    if (settings.showTopbarBadge === false) {
      if (typeof stopUnit === 'function') {
        try { stopUnit(); } catch {}
        stopUnit = null;
      }
      return;
    }
    const { label, badge, tone, title } = formatBadgePresentation();
    if (!stopUnit) {
      stopUnit = ctx.topbar.registerUnit({
        id: 'accounts-badge',
        order: 85,
        iconSvg: ACCOUNTS_ICON_SVG,
        label,
        badge,
        tone,
        title,
        onClick() {
          void popoverHandle?.toggle?.();
        }
      });
    } else {
      void Promise.resolve(
        ctx.topbar.updateUnit('accounts-badge', {
          iconSvg: ACCOUNTS_ICON_SVG,
          label,
          badge,
          tone,
          title
        })
      ).catch(() => {});
    }
  }

  /**
   * @param {number} ms
   */
  function waitTracked(ms) {
    return new Promise((resolve) => {
      if (disposed) {
        resolve(undefined);
        return;
      }
      panelPollTimer = setTimeout(() => {
        panelPollTimer = null;
        resolve(undefined);
      }, ms);
    });
  }

  async function startPanelEventsLoop() {
    if (typeof ctx.bridge?.post !== 'function') return;
    let backoffMs = PANEL_POLL_BACKOFF_MIN_MS;
    while (!disposed) {
      const startedAt = Date.now();
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      pollAbortController = ctrl;
      try {
        const res = await ctx.bridge.post(
          PANEL_EVENTS_ROUTE,
          { afterSeq: panelPollSeq, timeoutMs: PANEL_EVENTS_TIMEOUT_MS },
          ctrl ? { signal: ctrl.signal } : undefined
        );
        if (disposed) break;
        if (!res || typeof res !== 'object' || res.channel !== 'accounts-panel-events') {
          break;
        }
        backoffMs = PANEL_POLL_BACKOFF_MIN_MS;
        if (res.closed) {
          break;
        }
        if (res.state) {
          applyStateUpdate(res.state);
        }
        const reqSeq = Number(res.request?.seq) || 0;
        if (res.request && reqSeq > lastHandledPanelSeq) {
          panelPollSeq = Math.max(panelPollSeq, reqSeq);
          await openPanelFromSignal(res.request);
        } else if (!res.request && Number(res.seq) > panelPollSeq && Number(res.seq) <= lastHandledPanelSeq) {
          panelPollSeq = Number(res.seq);
        }
        if (!res.request && Date.now() - startedAt < 100) {
          await waitTracked(PANEL_POLL_FAST_GUARD_MS);
        }
      } catch {
        if (disposed) break;
        await waitTracked(backoffMs);
        backoffMs = Math.min(PANEL_POLL_BACKOFF_MAX_MS, backoffMs * 2);
      } finally {
        if (pollAbortController === ctrl) {
          pollAbortController = null;
        }
      }
    }
  }

  syncUnit();

  const stopEvents = ctx.events?.on?.('accounts:open-panel@1', (/** @type {any} */ payload) => {
    void openPanelFromSignal(payload);
  });

  const applyLocaleValue = (/** @type {any} */ val) => {
    if (disposed) return;
    const next = extractLocaleFromState(val);
    if (!next || next === cachedHostLocale) return;
    cachedHostLocale = next;
    const wasOpen = isPopoverOpen;
    try {
      popoverHandle?.dispose?.();
    } catch {}
    popoverHandle = registerAccountsPopover();
    if (wasOpen) {
      void Promise.resolve(popoverHandle?.toggle?.(true)).catch(() => {});
    }
    syncUnit();
    renderBody();
  };
  const stopLocale = ctx.state?.subscribe?.('state:host.locale@1', applyLocaleValue);

  const stopState = ctx.state?.subscribe?.('state:accounts.vault@1', (/** @type {any} */ nextState) => {
    if (disposed) return;
    if (nextState && typeof nextState === 'object') {
      applyStateUpdate(nextState);
    }
  });

  const stopSettings = ctx.settings?.onChange?.((/** @type {any} */ nextValues) => {
    settings = { ...DEFAULT_SETTINGS, ...(nextValues || {}) };
    syncUnit();
    if (!disposed && popBodyEl) {
      renderBody();
    }
  });

  disposers.push(
    () => {
      disposed = true;
      if (panelPollTimer) {
        clearTimeout(panelPollTimer);
        panelPollTimer = null;
      }
      if (pollAbortController) {
        try { pollAbortController.abort(); } catch {}
        pollAbortController = null;
      }
    },
    stopEvents,
    stopLocale,
    stopState,
    stopSettings,
    stopStyles,
    () => { if (typeof stopUnit === 'function') stopUnit(); stopUnit = null; },
    () => { popoverHandle?.dispose?.(); popoverHandle = null; },
    () => { popBodyEl = null; }
  );

  if (typeof ctx.bridge?.post === 'function') {
    initialStateChecked = true;
    void callAccounts('getState', null, { silent: false, fromInitialFetch: true });
    if (!disposed) {
      void startPanelEventsLoop();
    }
  }
}

function dispose() {
  for (const fn of disposers) {
    try { if (typeof fn === 'function') fn(); } catch {}
  }
  disposers = [];
}

module.exports = {
  mount,
  dispose,
  buildUnifiedAccountEntries,
  normalizeStatePayload,
  resolveAccentHex
};
