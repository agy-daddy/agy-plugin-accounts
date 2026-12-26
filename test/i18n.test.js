'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  LOCALE_ZH_CN,
  LOCALE_EN,
  normalizeLocale,
  extractLocaleFromState,
  t,
  formatErrorCode,
  formatDiagnostic
} = require('../src/i18n');
const { buildTrayMenuDef } = require('../src/tray-menu');
const renderer = require('../src/renderer');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const HAS_CJK_RE = /[\u4e00-\u9fff]/;

function extractPlaceholders(str) {
  const set = new Set();
  for (const m of String(str).matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
    set.add(m[1]);
  }
  return Array.from(set).sort();
}

function createFakeDom() {
  function makeNode(tag) {
    const node = {
      tagName: String(tag || 'DIV').toUpperCase(),
      className: '',
      textContent: '',
      type: '',
      value: '',
      disabled: false,
      attributes: {},
      children: [],
      listeners: {},
      setAttribute(k, v) {
        this.attributes[k] = String(v);
      },
      getAttribute(k) {
        return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      addEventListener(evt, fn) {
        if (!this.listeners[evt]) this.listeners[evt] = [];
        this.listeners[evt].push(fn);
      },
      click() {
        for (const fn of this.listeners.click || []) fn({ target: this });
      },
      get innerHTML() {
        return this.children.map((c) => c.innerText).join('\n');
      },
      set innerHTML(val) {
        if (val === '') this.children = [];
      },
      get innerText() {
        if (this.children.length === 0) return this.textContent || '';
        return this.children.map((c) => c.innerText).join(' ');
      },
      findAll(predicate) {
        const out = [];
        if (predicate(this)) out.push(this);
        for (const c of this.children) out.push(...c.findAll(predicate));
        return out;
      },
      ownerDocument: null
    };
    return node;
  }

  const doc = {
    documentElement: { lang: '' },
    createElement(tag) {
      const node = makeNode(tag);
      node.ownerDocument = doc;
      return node;
    }
  };
  return doc;
}

test('locales/zh-CN.json and locales/en.json have 100% key parity, non-empty values, and matching placeholders', () => {
  const zhKeys = Object.keys(LOCALE_ZH_CN).sort();
  const enKeys = Object.keys(LOCALE_EN).sort();
  assert.deepEqual(enKeys, zhKeys, 'zh-CN and en dictionaries must have identical key sets');
  assert.ok(zhKeys.length >= 80, `Expected comprehensive dictionary, got ${zhKeys.length} keys`);

  for (const key of zhKeys) {
    assert.equal(typeof LOCALE_ZH_CN[key], 'string');
    assert.equal(typeof LOCALE_EN[key], 'string');
    assert.ok(LOCALE_ZH_CN[key].trim().length > 0, `zh-CN key "${key}" must not be empty`);
    assert.ok(LOCALE_EN[key].trim().length > 0, `en key "${key}" must not be empty`);
    assert.deepEqual(
      extractPlaceholders(LOCALE_EN[key]),
      extractPlaceholders(LOCALE_ZH_CN[key]),
      `Placeholder mismatch for key "${key}"`
    );
    assert.equal(HAS_CJK_RE.test(LOCALE_EN[key]), false, `en key "${key}" must not contain CJK characters`);
  }

  // Verify agy-plugin.json and settings.schema.json bilingual fields
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'agy-plugin.json'), 'utf8'));
  assert.ok(manifest.displayName['zh-CN'] && manifest.displayName.en);
  assert.ok(manifest.description['zh-CN'] && manifest.description.en);
  for (const cmd of manifest.contributes.commands) {
    assert.ok(cmd.title['zh-CN'] && cmd.title.en, `Command ${cmd.id} missing locale title`);
    assert.equal(HAS_CJK_RE.test(cmd.title.en), false, `Command ${cmd.id} en title leaked CJK`);
  }
  const schema = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'settings.schema.json'), 'utf8'));
  assert.ok(schema.title['zh-CN'] && schema.title.en);
  for (const f of schema.fields) {
    assert.ok(f.label['zh-CN'] && f.label.en, `Field ${f.key} missing locale label`);
    assert.ok(f.description['zh-CN'] && f.description.en, `Field ${f.key} missing locale description`);
    assert.equal(HAS_CJK_RE.test(f.label.en), false, `Field ${f.key} en label leaked CJK`);
  }
  for (const act of schema.actions || []) {
    assert.ok(act.label['zh-CN'] && act.label.en, `Action ${act.id} missing locale label`);
    assert.equal(HAS_CJK_RE.test(act.label.en), false, `Action ${act.id} en label leaked CJK`);
  }
});

test('normalizeLocale and extractLocaleFromState handle host locale formats', () => {
  assert.equal(normalizeLocale('zh-CN'), 'zh-CN');
  assert.equal(normalizeLocale('zh_Hans'), 'zh-CN');
  assert.equal(normalizeLocale('zh-TW'), 'zh-CN');
  assert.equal(normalizeLocale('en-US'), 'en');
  assert.equal(normalizeLocale('ja-JP'), 'en');
  assert.equal(normalizeLocale(''), '');

  assert.equal(extractLocaleFromState('en-GB'), 'en');
  assert.equal(extractLocaleFromState({ value: { locale: 'zh-CN' } }), 'zh-CN');
  assert.equal(extractLocaleFromState({ bcp47: 'en-US' }), 'en');
  assert.equal(extractLocaleFromState(null), '');
});

test('all backend error codes and diagnostic codes render cleanly in both zh-CN and en without unreplaced placeholders', () => {
  const errorCases = [
    ['ACTIVE_CLI_PROCESS', { count: 2, pids: [101, 102] }],
    ['IDENTITY_MISMATCH', { sessionEmail: 'a@example.com', keychainEmail: 'b@example.com' }],
    ['SSH_UNSUPPORTED', {}],
    ['KEYCHAIN_UNSUPPORTED_PLATFORM', { platform: 'win32' }],
    ['VAULT_CREDENTIAL_MISSING', { email: 'alice@example.com' }],
    ['PROCESS_EXIT_TIMEOUT', { remainingCount: 3, remainingPids: [1, 2, 3] }],
    ['NO_ACTIVE_KEYCHAIN_CREDENTIAL', {}],
    ['IDENTITY_UNKNOWN', {}],
    ['INVALID_LABEL', {}],
    ['ACCOUNT_NOT_FOUND', {}],
    ['CONFIRM_REQUIRED', {}],
    ['KEYCHAIN_ITEM_NOT_FOUND', {}],
    ['KEYCHAIN_EMPTY_SECRET', {}],
    ['KEYCHAIN_WRITE_FAILED', {}],
    ['KEYCHAIN_DELETE_FAILED', {}],
    ['KEYCHAIN_TIMEOUT', {}],
    ['KEYCHAIN_CLEAR_FAILED', {}],
    ['KEYCHAIN_SWAP_FAILED', {}],
    ['RELAUNCH_FAILED', {}],
    ['OFFICIAL_SLOT_MISSING', {}],
    ['OFFICIAL_SLOT_DRIFT_DETECTED', { beforeEmail: 'a@example.com', afterEmail: 'b@example.com' }],
    ['BRIDGE_UNAVAILABLE', {}]
  ];

  for (const [code, params] of errorCases) {
    const zh = formatErrorCode('zh-CN', code, params, 'RAW_EN_FALLBACK');
    const en = formatErrorCode('en', code, params, 'RAW_FALLBACK');
    assert.ok(zh.length > 0 && zh !== 'RAW_EN_FALLBACK', `zh-CN must map error code ${code}`);
    assert.ok(en.length > 0 && en !== 'RAW_FALLBACK', `en must map error code ${code}`);
    assert.equal(/\{[a-zA-Z0-9_]+\}/.test(zh), false, `Unreplaced placeholder in zh-CN for ${code}: ${zh}`);
    assert.equal(/\{[a-zA-Z0-9_]+\}/.test(en), false, `Unreplaced placeholder in en for ${code}: ${en}`);
    assert.equal(HAS_CJK_RE.test(en), false, `en error for ${code} must not contain CJK: ${en}`);
  }

  assert.match(formatErrorCode('zh-CN', 'ACTIVE_CLI_PROCESS', { count: 1 }), /1 个正在运行的 agy CLI 进程/);
  assert.match(formatErrorCode('en', 'ACTIVE_CLI_PROCESS', { count: 1 }), /Detected 1 running agy CLI process/);

  const diagCases = [
    { code: 'RPC_TIMEOUT', detail: 'timed out after 8000ms', message: 'timeout' },
    { code: 'RPC_UNAVAILABLE', detail: 'ECONNREFUSED 127.0.0.1:42000', message: 'unavailable' },
    { code: 'RPC_FAILED', detail: 'status 500', message: 'failed' },
    { code: 'OFFICIAL_SLOT_MISSING', message: 'missing' },
    { code: 'SESSION_UNAUTHENTICATED', message: 'unauthenticated' }
  ];

  for (const diag of diagCases) {
    const zh = formatDiagnostic('zh-CN', diag);
    const en = formatDiagnostic('en', diag);
    assert.ok(zh.length > 0);
    assert.ok(en.length > 0);
    assert.equal(/\{[a-zA-Z0-9_]+\}/.test(zh), false, `Unreplaced placeholder in zh-CN diag ${diag.code}`);
    assert.equal(/\{[a-zA-Z0-9_]+\}/.test(en), false, `Unreplaced placeholder in en diag ${diag.code}`);
    assert.equal(HAS_CJK_RE.test(en), false, `en diag for ${diag.code} must not contain CJK: ${en}`);
  }
});

test('tray menu dynamically renders zh-CN and en labels including open-panel without CJK leaks', () => {
  const mockState = {
    cli: {
      activeSession: { authenticated: true, email: 'alice@example.com' },
      accounts: [
        { id: 'acc_1', slotId: 'slot_1', email: 'alice@example.com', label: 'Alice', vaultExists: true, isActive: true }
      ]
    },
    gui: {
      activeSession: { authenticated: true, email: 'bob@example.com' },
      accounts: [
        { id: 'gui_1', slotId: 'slot_2', email: 'bob@example.com', label: 'Bob', vaultExists: true, isActive: true }
      ]
    },
    addingAccount: false
  };

  const zhDef = buildTrayMenuDef(mockState, {}, { locale: 'zh-CN' });
  assert.equal(zhDef.label, LOCALE_ZH_CN['tray.root']);
  assert.match(zhDef.submenu.find((i) => i.id === 'status-cli').label, /CLI 当前: alice@example\.com/);
  assert.match(zhDef.submenu.find((i) => i.id === 'status-gui').label, /GUI 当前: bob@example\.com/);
  assert.equal(zhDef.submenu.find((i) => i.id === 'open-panel').label, LOCALE_ZH_CN['tray.openPanel']);
  assert.match(zhDef.submenu.find((i) => i.id === 'cli-menu').label, /CLI 账号列表 \(1\)/);
  assert.match(zhDef.submenu.find((i) => i.id === 'gui-menu').label, /GUI 账号列表 \(1\)/);

  const enDef = buildTrayMenuDef(mockState, {}, { locale: 'en' });
  assert.equal(enDef.label, LOCALE_EN['tray.root']);
  assert.equal(enDef.submenu.find((i) => i.id === 'open-panel').label, LOCALE_EN['tray.openPanel']);
  const collectLabels = (node) => [node.label, ...(node.submenu || []).flatMap(collectLabels)].filter(Boolean);
  for (const lbl of collectLabels(enDef)) {
    assert.equal(HAS_CJK_RE.test(lbl), false, `English tray label leaked CJK: ${lbl}`);
  }
});

test('renderer displays dual-app overview, multiple accounts, localized per-app confirms, and keeps popover open across locale switches', async () => {
  const doc = createFakeDom();
  const bodyEl = doc.createElement('div');
  const localeSubs = new Set();
  const eventSubs = new Map();
  let popoverTitle = '';
  let reopenCount = 0;
  let popoverOpen = false;
  let lastOnToggle = null;

  const mockState = {
    supported: true,
    platform: 'darwin',
    isRemoteSsh: false,
    activeSession: { authenticated: true, email: 'alice@example.com', tier: 'PRO' },
    sessionDiagnostic: null,
    accounts: [
      { id: 'cli_1', slotId: 's_c1', email: 'alice@example.com', label: 'Alice Work', tier: 'PRO', vaultExists: true, isActive: true },
      { id: 'cli_2', slotId: 's_c2', email: 'bob@example.com', label: 'Bob Home', tier: 'STANDARD', vaultExists: true, isActive: false }
    ],
    cli: {
      officialSlotExists: true,
      activeSession: { authenticated: true, email: 'alice@example.com', tier: 'PRO' },
      sessionDiagnostic: null,
      accounts: [
        { id: 'cli_1', slotId: 's_c1', email: 'alice@example.com', label: 'Alice Work', tier: 'PRO', vaultExists: true, isActive: true },
        { id: 'cli_2', slotId: 's_c2', email: 'bob@example.com', label: 'Bob Home', tier: 'STANDARD', vaultExists: true, isActive: false }
      ],
      activeAccountId: 'cli_1'
    },
    gui: {
      dbExists: true,
      activeSession: { authenticated: true, email: 'bob@example.com', name: 'Bob Home', tier: 'STANDARD' },
      accounts: [
        { id: 'gui_1', slotId: 's_g1', email: 'alice@example.com', label: 'Alice Work', tier: 'PRO', vaultExists: true, isActive: false },
        { id: 'gui_2', slotId: 's_g2', email: 'bob@example.com', label: 'Bob Home', tier: 'STANDARD', vaultExists: true, isActive: true }
      ],
      activeAccountId: 'gui_2'
    },
    activeCliCount: 1,
    activeGuiCount: 1,
    addingAccount: false,
    lastSwitchResult: null
  };

  const ctx = {
    styles: { inject: () => () => {} },
    settings: { get: () => ({ showTopbarBadge: true }), onChange: () => () => {} },
    state: {
      get: (k) => Promise.resolve(k === 'state:host.locale@1' ? { locale: 'zh-CN' } : null),
      subscribe: (k, fn) => {
        if (k === 'state:host.locale@1') localeSubs.add(fn);
        return () => localeSubs.delete(fn);
      }
    },
    events: {
      on: (topic, fn) => {
        if (!eventSubs.has(topic)) eventSubs.set(topic, new Set());
        eventSubs.get(topic).add(fn);
        return () => eventSubs.get(topic)?.delete(fn);
      }
    },
    topbar: {
      registerUnit: () => () => {},
      updateUnit: async () => ({ ok: true }),
      registerPopover(def) {
        popoverTitle = def.title;
        lastOnToggle = def.onToggle || null;
        def.render(bodyEl);
        return {
          toggle(force) {
            popoverOpen = typeof force === 'boolean' ? force : !popoverOpen;
            if (popoverOpen) reopenCount += 1;
            if (lastOnToggle) lastOnToggle(popoverOpen);
            return popoverOpen;
          },
          dispose() {}
        };
      }
    },
    bridge: {
      async post(route) {
        if (route === '/state') return mockState;
        if (route === '/panel-events') return { ok: true, closed: true };
        if (route === '/switch-account') {
          return {
            ok: false,
            code: 'ACTIVE_CLI_PROCESS',
            count: 1,
            pids: [999],
            error: 'Detected 1 running agy CLI process(es).'
          };
        }
        return { ok: true };
      }
    }
  };

  await renderer.mount(ctx);
  try {
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(popoverTitle, LOCALE_ZH_CN['panel.title']);

    // Open via accounts:open-panel@1 event
    for (const fn of eventSubs.get('accounts:open-panel@1') || []) {
      fn({ seq: 1, source: 'settings' });
    }
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(popoverOpen, true);

    const zhText = bodyEl.innerText;
    assert.match(zhText, /各应用当前账户/);
    assert.match(zhText, /alice@example\.com/);
    assert.match(zhText, /bob@example\.com/);

    // Trigger CLI switch confirm -> ACTIVE_CLI_PROCESS localized error
    const swCliBtn = bodyEl.findAll((n) => n.getAttribute('data-action') === 'switch-cli')[0];
    assert.ok(swCliBtn);
    swCliBtn.click();
    const confirmCliBtn = bodyEl.findAll((n) => n.getAttribute('data-action') === 'confirm-switch-cli')[0];
    assert.ok(confirmCliBtn);
    confirmCliBtn.click();
    await new Promise((r) => setTimeout(r, 30));
    assert.match(bodyEl.innerText, /检测到 1 个正在运行的 agy CLI 进程/);

    // Switch locale to English while popover is open -> stays open & zero CJK leak
    const opensBefore = reopenCount;
    for (const fn of localeSubs) fn({ locale: 'en' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(popoverTitle, LOCALE_EN['panel.title']);
    assert.equal(popoverOpen, true);
    assert.ok(reopenCount > opensBefore, 'Popover must reopen when locale changes while open');
    const enText = bodyEl.innerText;
    assert.match(enText, /Active Accounts by App/);
    assert.match(enText, /Detected 1 running agy CLI process/);
    assert.equal(HAS_CJK_RE.test(enText), false, `English renderer text leaked CJK: ${enText}`);
    assert.equal(/\{[a-zA-Z0-9_]+\}/.test(enText), false, `Unreplaced placeholder in en renderer: ${enText}`);

    // Verify pure helper merges dual-pool accounts cleanly
    const merged = renderer.buildUnifiedAccountEntries(mockState);
    assert.equal(merged.length, 2);
    assert.ok(merged.every((e) => e.gui && e.cli));
  } finally {
    renderer.dispose();
  }
});

test('normalizeDisplayTier filters placeholders/unspecified enums and formats internal tier enums', () => {
  const { normalizeDisplayTier } = require('../src/i18n');
  assert.equal(normalizeDisplayTier(''), null);
  assert.equal(normalizeDisplayTier(null), null);
  assert.equal(normalizeDisplayTier('standard'), null);
  assert.equal(normalizeDisplayTier('STANDARD'), null);
  assert.equal(normalizeDisplayTier('TEAMS_TIER_UNSPECIFIED'), null);
  assert.equal(normalizeDisplayTier('UNKNOWN'), null);
  assert.equal(normalizeDisplayTier('TEAMS_TIER_PRO'), 'Pro');
  assert.equal(normalizeDisplayTier('TEAMS_TIER_ULTRA'), 'Ultra');
  assert.equal(normalizeDisplayTier('g1-ultra-tier'), 'Ultra');
  assert.equal(normalizeDisplayTier('g1-pro-tier'), 'Pro');
  assert.equal(normalizeDisplayTier('TEAMS_TIER_TEAMS'), 'Teams');
  assert.equal(normalizeDisplayTier('TEAMS_TIER_ENTERPRISE'), 'Enterprise');
  assert.equal(normalizeDisplayTier('TEAMS_TIER_FREE'), 'Free');
  assert.equal(normalizeDisplayTier('TEAMS_TIER_BUSINESS'), 'Business');
  assert.equal(normalizeDisplayTier('Google AI Ultra'), 'Google AI Ultra');
});

test('resolveAccentHex and settings.schema.json support neutral default, presets, and custom hex override', () => {
  const { resolveAccentHex } = require('../src/renderer');
  const schema = require('../settings.schema.json');
  const keys = schema.fields.map((f) => f.key);
  assert.ok(keys.includes('accentPreset'));
  assert.ok(keys.includes('accentCustomHex'));

  assert.equal(resolveAccentHex({}), null);
  assert.equal(resolveAccentHex({ accentPreset: 'neutral' }), null);
  assert.equal(resolveAccentHex({ accentPreset: 'blue' }), '#3b82f6');
  assert.equal(resolveAccentHex({ accentPreset: 'violet' }), '#8b5cf6');
  assert.equal(resolveAccentHex({ accentPreset: 'emerald' }), '#10b981');
  assert.equal(resolveAccentHex({ accentPreset: 'amber' }), '#f59e0b');
  assert.equal(resolveAccentHex({ accentPreset: 'blue', accentCustomHex: '#F0A' }), '#ff00aa');
  assert.equal(resolveAccentHex({ accentPreset: 'blue', accentCustomHex: '#123456' }), '#123456');
  assert.equal(resolveAccentHex({ accentPreset: 'emerald', accentCustomHex: 'invalid' }), '#10b981');
});
