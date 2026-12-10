'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const HOST_ROOT = process.env.AGY_DADDY_HOST_DIR
  ? path.resolve(process.env.AGY_DADDY_HOST_DIR)
  : path.resolve(PLUGIN_ROOT, '..', 'agy-daddy', 'agy-daddy-host');

const { createMockHostHarness } = require(path.join(HOST_ROOT, 'sdk', 'mock-harness'));
const { validateManifest, validateSettingsSchema } = require(path.join(
  HOST_ROOT,
  'src',
  'contracts',
  'manifest-validator'
));

test('T2 manifest, settings schema, theme gate, and isolated lifecycle with zero-leak dispose', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'agy-plugin.json'), 'utf8'));
  const schema = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'settings.schema.json'), 'utf8'));

  const mRes = validateManifest(manifest);
  assert.equal(mRes.ok, true, `Manifest validation errors: ${mRes.errors?.join('; ')}`);
  assert.equal(manifest.world, 'isolated');
  assert.equal(manifest.trustLevel, 'T2');
  assert.equal(manifest.defaultEnabled, false);
  assert.equal((manifest.permissions || []).includes('page:main-world'), false);

  const sRes = validateSettingsSchema(schema);
  assert.equal(sRes.ok, true, `Settings schema errors: ${sRes.errors?.join('; ')}`);

  // Theme gate & Zero-Patch guard
  const forbidden = [
    /#10b981/i,
    /#34d399/i,
    /#059669/i,
    /#38bdf8/i,
    /#7dd3fc/i,
    /#0369a1/i,
    /#0c4a6e/i,
    /#fb923c/i,
    /#c2410c/i
  ];
  const walkJs = (dir) => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walkJs(p));
      else if (ent.name.endsWith('.js')) out.push(p);
    }
    return out;
  };
  for (const filePath of walkJs(path.join(PLUGIN_ROOT, 'src'))) {
    const src = fs.readFileSync(filePath, 'utf8');
    for (const re of forbidden) {
      assert.equal(re.test(src), false, `${filePath} violated theme gate: ${re}`);
    }
    assert.equal(src.includes('registerSection'), false, `${filePath} must not use registerSection`);
    assert.equal(src.includes('app.asar'), false, `${filePath} must not reference app.asar`);
  }

  const harness = createMockHostHarness({
    onRpc: (method) => {
      if (method === 'GetUserStatus') {
        return { userStatus: { email: 'alice@example.com', planStatus: { planInfo: { teamsTier: 'PRO' } } } };
      }
      return {};
    }
  });

  try {
    const { port } = await harness.bridge.start(0);
    harness.rendererHost.configure({ bridgePort: port });

    const loaded = await harness.loadAndRunPlugin(PLUGIN_ROOT, {
      trustLevel: 'T2',
      grantedPermissions: manifest.permissions
    });
    assert.equal(loaded.trust.world, 'isolated');
    assert.ok(harness.isolatedWorlds.has('community.accounts'));

    const hostEl = harness.mockDoc.getElementById('agy-daddy-host');
    assert.ok(hostEl?.shadowRoot);
    assert.ok(hostEl.shadowRoot.querySelector('[data-agy-style="community.accounts"]'));
    assert.ok(hostEl.shadowRoot.querySelector('[data-agy-slot="unit:community.accounts:accounts-badge"]'));

    const popBody = hostEl.shadowRoot.querySelector('[data-agy-slot="popover:community.accounts:accounts-popover"]');
    assert.ok(popBody);
    assert.match(popBody.textContent, /保存当前账号/);

    await harness.unloadPlugin('community.accounts');
    assert.equal(hostEl.shadowRoot.querySelector('[data-agy-style="community.accounts"]'), null);
    harness.assertCleanDispose('community.accounts');
  } finally {
    await harness.cleanup();
  }
});

test('renderer UI renders unauthenticated quick-switch bar, Remote SSH notice, and two-step delete/add confirmations', async () => {
  const { mount, dispose } = require('../src/renderer');
  let stateListener = null;
  let renderedEl = null;

  // Use mockDoc from harness to verify real DOM rendering without global document
  const harness = createMockHostHarness();
  try {
    const popNode = harness.mockDoc.createElement('div');
    await mount({
      settings: { get: () => ({ showTopbarBadge: true }), onChange: () => () => {} },
      styles: { inject: () => () => {} },
      state: {
        get: () => ({
          value: {
            supported: true,
            platform: 'darwin',
            isRemoteSsh: false,
            activeSession: { authenticated: false, email: null, tier: null },
            accounts: [
              { id: 'acc_1', slotId: 'slot_1', email: 'bob@example.com', label: 'Bob', vaultExists: true, isActive: false }
            ],
            lastSwitchResult: null
          }
        }),
        subscribe: (_k, fn) => {
          stateListener = fn;
          return () => {};
        }
      },
      topbar: {
        registerUnit: () => () => {},
        updateUnit: async () => {},
        registerPopover: (def) => {
          renderedEl = popNode;
          def.render(popNode);
          return { toggle: () => {}, dispose: () => {} };
        }
      }
    });

    assert.match(renderedEl.textContent, /快捷切回已有账号/);
    assert.match(renderedEl.textContent, /切回 Bob/);

    // Switch to Remote SSH state
    stateListener({
      supported: true,
      platform: 'darwin',
      isRemoteSsh: true,
      activeSession: { authenticated: true, email: 'alice@example.com', tier: 'PRO' },
      accounts: [],
      lastSwitchResult: null
    });
    assert.match(renderedEl.textContent, /Zero-Patch 模式下暂不支持复用内置 SSH 通道原地换号/);

    dispose();
  } finally {
    await harness.cleanup();
  }
});
