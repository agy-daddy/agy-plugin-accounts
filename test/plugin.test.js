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

function assertTrayTreeConstraints(node, depth = 0, seenIds = new Set()) {
  assert.ok(depth <= 3, `Tray menu depth ${depth} exceeded max 3 at ${node.id}`);
  assert.ok(typeof node.id === 'string' && node.id.trim(), 'Every tray item must have a non-empty id');
  assert.equal(seenIds.has(node.id), false, `Duplicate tray item id: ${node.id}`);
  seenIds.add(node.id);
  assert.ok(typeof node.order === 'number' && Number.isFinite(node.order), `Missing explicit order on ${node.id}`);
  if (node.type === 'submenu') {
    assert.ok(depth < 3, `Depth 3 item ${node.id} must be a leaf, not submenu`);
    assert.ok(Array.isArray(node.submenu));
    let prevOrder = -Infinity;
    for (const child of node.submenu) {
      assert.ok(child.order > prevOrder, `Sibling order must strictly increase: ${child.id} (${child.order} <= ${prevOrder})`);
      prevOrder = child.order;
      assertTrayTreeConstraints(child, depth + 1, seenIds);
    }
  }
}

test('T2 manifest without topbar, settings schema without showTopbarBadge, tray registration, and zero-leak dispose', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'agy-plugin.json'), 'utf8'));
  const schema = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'settings.schema.json'), 'utf8'));

  const mRes = validateManifest(manifest);
  assert.equal(mRes.ok, true, `Manifest validation errors: ${mRes.errors?.join('; ')}`);
  assert.equal(manifest.world, 'isolated');
  assert.equal(manifest.trustLevel, 'T2');
  assert.equal(manifest.defaultEnabled, false);
  assert.equal(manifest.renderer, undefined);
  assert.equal(manifest.requires?.anchors, undefined);
  assert.equal(manifest.contributes?.['topbar.units'], undefined);
  assert.equal(manifest.contributes?.['topbar.popovers'], undefined);
  assert.equal((manifest.permissions || []).includes('dom:read'), false);
  assert.equal((manifest.permissions || []).includes('dom:write'), false);
  assert.equal((manifest.permissions || []).includes('page:main-world'), false);
  assert.equal((manifest.permissions || []).includes('bridge:route'), true);

  const sRes = validateSettingsSchema(schema);
  assert.equal(sRes.ok, true, `Settings schema errors: ${sRes.errors?.join('; ')}`);
  assert.equal((schema.fields || []).some((f) => f.key === 'showTopbarBadge'), false);

  // Zero-Patch & theme guard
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
    assert.equal(src.includes('registerSection'), false, `${filePath} must not use registerSection`);
    assert.equal(src.includes('app.asar'), false, `${filePath} must not reference app.asar`);
  }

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

    await harness.loadAndRunPlugin(PLUGIN_ROOT, {
      trustLevel: 'T2',
      grantedPermissions: manifest.permissions
    });

    await waitFor(() => harness.trayManager.listPluginMenuItems('community.accounts').length === 1);
    const model = harness.trayManager.buildMenuModel();
    const rootItem = model.find((i) => i.id === 'community.accounts:accounts-root');
    assert.ok(rootItem, 'Tray menu must register accounts-root');
    assert.equal(rootItem.type, 'submenu');
    assertTrayTreeConstraints(rootItem);

    const statusCli = rootItem.submenu.find((i) => i.id === 'community.accounts:status-cli');
    assert.ok(statusCli);
    assert.equal(statusCli.enabled, false);
    assert.match(statusCli.label, /alice@example\.com/);

    assert.ok(
      rpcCalls.some(
        (c) => c.method === 'GetUserStatus' && c.body?.metadata?.ideName === 'antigravity' && c.body?.metadata?.extensionName === 'antigravity'
      ),
      'GetUserStatus must pass antigravity metadata'
    );

    await harness.unloadPlugin('community.accounts');
    assert.equal(harness.trayManager.listPluginMenuItems('community.accounts').length, 0);
    harness.assertCleanDispose('community.accounts');
  } finally {
    await harness.cleanup();
  }
});

test('tray menu tree exposes dual CLI/GUI lists, checkbox state, and non-blocking click handlers', async () => {
  const { buildTrayMenuDef } = require('../src/tray-menu');
  const calls = [];
  const state = {
    cli: {
      activeSession: { authenticated: true, email: 'cli-a@example.com' },
      accounts: [
        { id: 'c1', slotId: 's_c1', email: 'cli-a@example.com', label: 'CLI A', vaultExists: true, isActive: true },
        { id: 'c2', slotId: 's_c2', email: 'cli-b@example.com', label: 'CLI B', vaultExists: true, isActive: false }
      ]
    },
    gui: {
      activeSession: { authenticated: true, email: 'gui-a@example.com' },
      accounts: [
        { id: 'g1', slotId: 's_g1', email: 'gui-a@example.com', label: 'GUI A', vaultExists: true, isActive: true },
        { id: 'g2', slotId: 's_g2', email: 'gui-b@example.com', label: 'GUI B', vaultExists: true, isActive: false }
      ]
    },
    addingAccount: false
  };

  const def = buildTrayMenuDef(
    state,
    {
      onSaveCurrent: (p) => calls.push(['save', p]),
      onSwitchAccount: (p) => calls.push(['switch', p]),
      onAddNewAccount: (p) => calls.push(['add', p]),
      onDeleteAccount: (p) => calls.push(['delete', p]),
      onRefresh: () => calls.push(['refresh'])
    },
    { locale: 'zh-CN' }
  );

  assertTrayTreeConstraints(def);

  const cliMenu = def.submenu.find((i) => i.id === 'cli-menu');
  const guiMenu = def.submenu.find((i) => i.id === 'gui-menu');
  assert.ok(cliMenu && guiMenu);

  const cliItem1 = cliMenu.submenu.find((i) => i.id === 'cli-switch:c1');
  const cliItem2 = cliMenu.submenu.find((i) => i.id === 'cli-switch:c2');
  assert.equal(cliItem1.type, 'checkbox');
  assert.equal(cliItem1.checked, true);
  assert.equal(cliItem2.checked, false);

  const guiItem1 = guiMenu.submenu.find((i) => i.id === 'gui-switch:g1');
  const guiItem2 = guiMenu.submenu.find((i) => i.id === 'gui-switch:g2');
  assert.equal(guiItem1.type, 'checkbox');
  assert.equal(guiItem1.checked, true);
  assert.equal(guiItem2.checked, false);

  // Trigger clicks synchronously without blocking
  cliItem2.onClick();
  guiItem2.onClick();
  cliMenu.submenu.find((i) => i.id === 'cli-save').onClick();
  guiMenu.submenu.find((i) => i.id === 'gui-add').onClick();
  guiMenu.submenu.find((i) => i.id === 'gui-delete-menu').submenu.find((i) => i.id === 'gui-delete:g2').onClick();
  def.submenu.find((i) => i.id === 'refresh').onClick();

  assert.deepEqual(calls, [
    ['switch', { pool: 'cli', accountId: 'c2', confirm: true }],
    ['switch', { pool: 'gui', accountId: 'g2', confirm: true }],
    ['save', { pool: 'cli' }],
    ['add', { pool: 'gui' }],
    ['delete', { pool: 'gui', accountId: 'g2', confirm: true }],
    ['refresh']
  ]);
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
    assert.ok(stateRes.cli && stateRes.gui, 'State must include both cli and gui pools');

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

    const cancelRes = await postRoute('/add-cancel', {});
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.code, 'NO_ACTIVE_ADD_ACCOUNT');

    await harness.unloadPlugin('community.accounts');
    harness.assertCleanDispose('community.accounts');
  } finally {
    await harness.cleanup();
  }
});

test('GetUserStatus RPC failure returns redacted diagnostic in state without leaking JWT', async () => {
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

    const bridgeToken = harness.bridge.getPluginToken('community.accounts');
    const resp = await fetch(`http://127.0.0.1:${port}/plugins/community.accounts/state`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-AGY-Plugin-Token': bridgeToken
      },
      body: '{}'
    });
    const stateRes = await resp.json();
    if (stateRes.sessionDiagnostic) {
      assert.equal(stateRes.sessionDiagnostic.code, 'RPC_TIMEOUT');
      assert.equal(JSON.stringify(stateRes).includes(fakeJwt), false, 'Diagnostic state must never expose raw JWT');
    }

    await harness.unloadPlugin('community.accounts');
    harness.assertCleanDispose('community.accounts');
  } finally {
    await harness.cleanup();
  }
});
