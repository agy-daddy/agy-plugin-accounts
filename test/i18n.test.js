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
      children: [],
      listeners: {},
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
  assert.ok(zhKeys.length >= 45, `Expected comprehensive dictionary, got ${zhKeys.length} keys`);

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
  }
  const schema = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'settings.schema.json'), 'utf8'));
  assert.ok(schema.title['zh-CN'] && schema.title.en);
  for (const f of schema.fields) {
    assert.ok(f.label['zh-CN'] && f.label.en, `Field ${f.key} missing locale label`);
    assert.ok(f.description['zh-CN'] && f.description.en, `Field ${f.key} missing locale description`);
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

  // Verify specific count interpolation for ACTIVE_CLI_PROCESS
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

test('renderer dynamically switches badge, popover title, body, and ACTIVE_CLI_PROCESS banner via state:host.locale@1', async () => {
  const doc = createFakeDom();
  const prevDoc = globalThis.document;
  globalThis.document = doc;

  const stateMap = new Map([
    ['state:host.locale@1', { locale: 'zh-CN' }]
  ]);
  const stateSubs = new Map();
  let unitLabel = '';
  let popoverTitle = '';
  let popoverRegisterCount = 0;
  let popoverDisposeCount = 0;
  let popBody = doc.createElement('div');

  const mockState = {
    supported: true,
    platform: 'darwin',
    isRemoteSsh: false,
    activeSession: { authenticated: true, email: 'alice@example.com', tier: 'PRO' },
    sessionDiagnostic: null,
    accounts: [
      { id: 'acc_1', slotId: 'slot_1', email: 'alice@example.com', label: 'Alice', vaultExists: true, isActive: true },
      { id: 'acc_2', slotId: 'slot_2', email: 'bob@example.com', label: 'Bob', vaultExists: true, isActive: false }
    ],
    activeAccountId: 'acc_1',
    activeCliCount: 1,
    lastSwitchResult: null
  };

  const ctx = {
    styles: { inject: () => () => {} },
    settings: { get: () => ({ showTopbarBadge: true }), onChange: () => () => {} },
    state: {
      // Simulate isolated-runtime async Promise return from ctx.state.get
      get: (k) => Promise.resolve(stateMap.get(k)),
      subscribe: (k, fn) => {
        if (!stateSubs.has(k)) stateSubs.set(k, new Set());
        stateSubs.get(k).add(fn);
        return () => stateSubs.get(k)?.delete(fn);
      }
    },
    topbar: {
      registerUnit: (def) => {
        unitLabel = def.label;
        return () => {};
      },
      updateUnit: async (_id, patch) => {
        if (patch.label !== undefined) unitLabel = patch.label;
      },
      // Real host contract: registerPopover returns only { toggle, dispose } (no setTitle)
      registerPopover: (def) => {
        popoverRegisterCount += 1;
        popoverTitle = def.title;
        popBody = doc.createElement('div');
        def.render(popBody);
        return {
          toggle() {},
          dispose() {
            popoverDisposeCount += 1;
          }
        };
      }
    },
    bridge: {
      post: async (route) => {
        if (route === '/state') return mockState;
        if (route === '/switch-account') {
          return {
            ok: false,
            code: 'ACTIVE_CLI_PROCESS',
            count: 1,
            pids: [9999],
            error: 'Detected 1 running agy CLI process(es). Stop them before cold switching.'
          };
        }
        return { ok: true };
      }
    }
  };

  try {
    await renderer.mount(ctx);
    await new Promise((r) => setTimeout(r, 20));

    // Initial zh-CN state
    assert.equal(popoverRegisterCount, 1);
    assert.equal(popoverTitle, LOCALE_ZH_CN['plugin.name']);
    assert.equal(unitLabel, 'Alice');
    assert.match(popBody.innerText, /保存当前账号/);
    assert.match(popBody.innerText, /添加新账号/);

    // Trigger ACTIVE_CLI_PROCESS error in zh-CN: must NOT expose raw English "Detected 1 running"
    const switchBtn = popBody.findAll((n) => n.tagName === 'BUTTON' && n.textContent === '切换')[0];
    assert.ok(switchBtn);
    switchBtn.click();
    const confirmBtn = popBody.findAll((n) => n.tagName === 'BUTTON' && n.textContent === '确认冷切换')[0];
    assert.ok(confirmBtn);
    confirmBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    assert.match(popBody.innerText, /检测到 1 个正在运行的 agy CLI 进程/);
    assert.equal(popBody.innerText.includes('Detected 1 running agy CLI process'), false);

    // Switch host locale to en via state:host.locale@1 (disposes and re-registers popover)
    stateMap.set('state:host.locale@1', { locale: 'en' });
    for (const fn of stateSubs.get('state:host.locale@1') || []) {
      fn({ locale: 'en' });
    }
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(popoverDisposeCount, 1);
    assert.equal(popoverRegisterCount, 2);
    assert.equal(popoverTitle, LOCALE_EN['plugin.name']);
    assert.match(popBody.innerText, /Save Current/);
    assert.match(popBody.innerText, /Add New Account/);
    assert.match(popBody.innerText, /Detected 1 running agy CLI process/);
    assert.equal(HAS_CJK_RE.test(popBody.innerText), false, `English mode leaked CJK text: ${popBody.innerText}`);

    // Switch to unauthenticated state in English and check badge
    mockState.activeSession = { authenticated: false, email: null, tier: null };
    for (const fn of stateSubs.get('state:accounts.vault@1') || []) {
      fn(mockState);
    }
    assert.equal(unitLabel, 'Signed Out (2)');
    assert.equal(HAS_CJK_RE.test(unitLabel), false);
    assert.equal(HAS_CJK_RE.test(popBody.innerText), false, `English signed-out mode leaked CJK: ${popBody.innerText}`);

    // Switch back to zh-CN
    stateMap.set('state:host.locale@1', { locale: 'zh-CN' });
    for (const fn of stateSubs.get('state:host.locale@1') || []) {
      fn({ locale: 'zh-CN' });
    }
    assert.equal(popoverTitle, LOCALE_ZH_CN['plugin.name']);
    assert.equal(unitLabel, '未登录 (2)');
    assert.match(popBody.innerText, /当前未登录/);
  } finally {
    renderer.dispose();
    globalThis.document = prevDoc;
  }
});
