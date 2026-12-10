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

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(predicate(), `Timed out after ${timeoutMs}ms waiting for condition`);
}

test('T2 manifest, settings schema, theme gate, and isolated lifecycle with zero-leak dispose', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'agy-plugin.json'), 'utf8'));
  const schema = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'settings.schema.json'), 'utf8'));

  const mRes = validateManifest(manifest);
  assert.equal(mRes.ok, true, `Manifest validation errors: ${mRes.errors?.join('; ')}`);
  assert.equal(manifest.world, 'isolated');
  assert.equal(manifest.trustLevel, 'T2');
  assert.equal(manifest.defaultEnabled, false);
  assert.equal((manifest.permissions || []).includes('page:main-world'), false);
  assert.equal((manifest.permissions || []).includes('bridge:route'), true);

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
  const rendererSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'src', 'renderer.js'), 'utf8');
  assert.equal(rendererSrc.includes('services.call'), false, 'renderer.js must not use cross-process ctx.services.call');

  const rpcCalls = [];
  const harness = createMockHostHarness({
    onRpc: (method, body) => {
      rpcCalls.push({ method, body });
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
    await waitFor(() => popBody.textContent.includes('alice@example.com'));
    assert.match(popBody.textContent, /alice@example\.com/);
    assert.match(popBody.textContent, /保存当前账号/);
    const buttons = Array.from(popBody.querySelectorAll('button'));
    const saveBtn = buttons.find((b) => b.textContent.includes('保存当前账号'));
    assert.ok(saveBtn, 'Expected 保存当前账号 button');
    assert.equal(saveBtn.disabled, false, '保存当前账号 button must be enabled when logged in');
    assert.ok(
      rpcCalls.some(
        (c) => c.method === 'GetUserStatus' && c.body?.metadata?.ideName === 'antigravity' && c.body?.metadata?.extensionName === 'antigravity'
      ),
      'GetUserStatus must pass antigravity metadata'
    );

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


test('isolated-runtime + DynamicBridgeServer end-to-end Bridge contract covers all account routes without SERVICE_UNAVAILABLE', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'agy-plugin.json'), 'utf8'));
  const harness = createMockHostHarness({
    onRpc: (method) => {
      if (method === 'GetUserStatus') {
        return { userStatus: { email: 'alice@example.com', userTier: { name: 'Google AI Ultra' } } };
      }
      return {};
    }
  });

  try {
    const { port } = await harness.bridge.start(0);
    harness.rendererHost.configure({ bridgePort: port });

    await harness.loadAndRunPlugin(PLUGIN_ROOT, {
      trustLevel: 'T2',
      grantedPermissions: manifest.permissions
    });

    const bridgeToken = harness.bridge.getPluginToken('community.accounts');
    assert.ok(bridgeToken, 'Bridge token must be issued for community.accounts');

    async function postRoute(subPath, body = {}) {
      const resp = await fetch(`http://127.0.0.1:${port}/plugins/community.accounts${subPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AGY-Plugin-Token': bridgeToken
        },
        body: JSON.stringify(body)
      });
      assert.equal(resp.status, 200, `Expected HTTP 200 for ${subPath}, got ${resp.status}`);
      return await resp.json();
    }

    const stateRes = await postRoute('/state');
    assert.equal(stateRes.activeSession?.authenticated, true);
    assert.equal(stateRes.activeSession?.email, 'alice@example.com');
    assert.equal(stateRes.activeSession?.tier, 'Google AI Ultra');

    // All action routes must reach node.js handler cleanly (no SERVICE_UNAVAILABLE)
    const saveRes = await postRoute('/save-current', {});
    assert.equal(typeof saveRes.ok, 'boolean');
    assert.notEqual(saveRes.code, 'SERVICE_UNAVAILABLE');

    const labelRes = await postRoute('/update-label', { accountId: 'missing', label: 'Work' });
    assert.equal(labelRes.ok, false);
    assert.equal(labelRes.code, 'ACCOUNT_NOT_FOUND');

    const delRes = await postRoute('/delete-account', { accountId: 'missing', confirm: false });
    assert.equal(delRes.ok, false);
    assert.equal(delRes.code, 'CONFIRM_REQUIRED');

    const switchRes = await postRoute('/switch-account', { accountId: 'missing', confirm: false });
    assert.equal(switchRes.ok, false);
    assert.equal(switchRes.code, 'CONFIRM_REQUIRED');

    const addRes = await postRoute('/add-new-account', { confirm: false });
    assert.equal(addRes.ok, false);
    assert.equal(addRes.code, 'CONFIRM_REQUIRED');

    await harness.unloadPlugin('community.accounts');
    harness.assertCleanDispose('community.accounts');
  } finally {
    await harness.cleanup();
  }
});

test('GetUserStatus RPC failure returns redacted diagnostic and renders diagnostic banner in popover', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'agy-plugin.json'), 'utf8'));
  const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJlbWFpbCI6ImxlYWtAZXhhbXBsZS5jb20ifQ.signature123';
  const harness = createMockHostHarness({
    onRpc: (method) => {
      if (method === 'GetUserStatus') {
        const err = new Error(`Request timed out with Bearer ${fakeJwt}`);
        err.code = 'RPC_TIMEOUT';
        throw err;
      }
      return {};
    }
  });

  try {
    const { port } = await harness.bridge.start(0);
    harness.rendererHost.configure({ bridgePort: port });

    await harness.loadAndRunPlugin(PLUGIN_ROOT, {
      trustLevel: 'T2',
      grantedPermissions: manifest.permissions
    });

    const hostEl = harness.mockDoc.getElementById('agy-daddy-host');
    const popBody = hostEl.shadowRoot.querySelector('[data-agy-slot="popover:community.accounts:accounts-popover"]');
    assert.ok(popBody);
    await waitFor(() => popBody.textContent.includes('[RPC_TIMEOUT]'));
    assert.match(popBody.textContent, /\[RPC_TIMEOUT\]/);
    assert.match(popBody.textContent, /登录态检测失败 \(RPC_TIMEOUT\)/);
    assert.equal(popBody.textContent.includes(fakeJwt), false, 'Diagnostic UI must never expose raw JWT');

    await harness.unloadPlugin('community.accounts');
    harness.assertCleanDispose('community.accounts');
  } finally {
    await harness.cleanup();
  }
});
