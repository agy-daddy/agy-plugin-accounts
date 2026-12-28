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
const { focusOrLaunchAntigravity } = require('../src/node');

async function waitFor(predicate, timeoutMs = 4000) {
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

function findInTree(root, predicate) {
  if (!root) return null;
  if (predicate(root)) return root;
  for (const child of root.children || []) {
    const found = findInTree(child, predicate);
    if (found) return found;
  }
  return null;
}

function findAllInTree(root, predicate, out = []) {
  if (!root) return out;
  if (predicate(root)) out.push(root);
  for (const child of root.children || []) {
    findAllInTree(child, predicate, out);
  }
  return out;
}

function getAttr(node, key) {
  if (!node) return null;
  if (typeof node.getAttribute === 'function') return node.getAttribute(key);
  if (node.attributes && typeof node.attributes.get === 'function') return node.attributes.get(key) ?? null;
  if (node.attributes && typeof node.attributes === 'object') return node.attributes[key] ?? null;
  return null;
}

test('T2 manifest with topbar & renderer, settings schema with showTopbarBadge & open-accounts-panel, tray registration, and zero-leak dispose', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'agy-plugin.json'), 'utf8'));
  const schema = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'settings.schema.json'), 'utf8'));

  const mRes = validateManifest(manifest);
  assert.equal(mRes.ok, true, `Manifest validation errors: ${mRes.errors?.join('; ')}`);
  assert.equal(manifest.world, 'isolated');
  assert.equal(manifest.trustLevel, 'T2');
  assert.equal(manifest.defaultEnabled, false);
  assert.equal(manifest.renderer, './src/renderer.js');
  assert.deepEqual(manifest.requires?.anchors, ['topbar.rightCluster']);
  assert.deepEqual(manifest.contributes?.['topbar.units'], [{ id: 'accounts-badge', order: 85 }]);
  assert.deepEqual(manifest.contributes?.['topbar.popovers'], [
    { id: 'accounts-popover', anchorId: 'accounts-badge' }
  ]);
  assert.equal((manifest.permissions || []).includes('dom:read'), true);
  assert.equal((manifest.permissions || []).includes('dom:write'), true);
  assert.equal((manifest.permissions || []).includes('bridge:route'), true);
  assert.equal((manifest.permissions || []).includes('page:main-world'), false);
  assert.equal((manifest.permissions || []).some((p) => p.startsWith('net:')), false);

  const sRes = validateSettingsSchema(schema);
  assert.equal(sRes.ok, true, `Settings schema errors: ${sRes.errors?.join('; ')}`);
  const badgeField = (schema.fields || []).find((f) => f.key === 'showTopbarBadge');
  assert.ok(badgeField, 'showTopbarBadge field must exist');
  assert.equal(badgeField.type, 'boolean');
  assert.equal(badgeField.default, true);
  const openAction = (schema.actions || []).find((a) => a.id === 'open-accounts-panel');
  assert.ok(openAction, 'open-accounts-panel action must exist');
  assert.equal(openAction.command, 'accounts.openPanel');
  assert.deepEqual(openAction.args, [{ source: 'settings' }]);

  // Zero-Patch guard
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
    harness.rendererHost.configure({ bridgePort: port, hostToken: harness.bridge.hostToken });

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

    const openPanelItem = rootItem.submenu.find((i) => i.id === 'community.accounts:open-panel');
    assert.ok(openPanelItem, 'Tray menu must expose open-panel entry');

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

test('tray menu tree exposes open-panel, dual CLI/GUI lists, checkbox state, and non-blocking click handlers', async () => {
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
      onOpenPanel: (p) => calls.push(['openPanel', p]),
      onSaveCurrent: (p) => calls.push(['save', p]),
      onSwitchAccount: (p) => calls.push(['switch', p]),
      onAddNewAccount: (p) => calls.push(['add', p]),
      onDeleteAccount: (p) => calls.push(['delete', p]),
      onRefresh: () => calls.push(['refresh'])
    },
    { locale: 'zh-CN' }
  );

  assertTrayTreeConstraints(def);

  const openPanelItem = def.submenu.find((i) => i.id === 'open-panel');
  assert.ok(openPanelItem, 'open-panel menu item must exist');
  assert.equal(openPanelItem.order, 350);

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
  openPanelItem.onClick();
  cliItem2.onClick();
  guiItem2.onClick();
  cliMenu.submenu.find((i) => i.id === 'cli-save').onClick();
  guiMenu.submenu.find((i) => i.id === 'gui-add').onClick();
  guiMenu.submenu.find((i) => i.id === 'gui-delete-menu').submenu.find((i) => i.id === 'gui-delete:g2').onClick();
  def.submenu.find((i) => i.id === 'refresh').onClick();

  assert.deepEqual(calls, [
    ['openPanel', { source: 'tray' }],
    ['switch', { pool: 'cli', accountId: 'c2', confirm: true }],
    ['switch', { pool: 'gui', accountId: 'g2', confirm: true }],
    ['save', { pool: 'cli' }],
    ['add', { pool: 'gui' }],
    ['delete', { pool: 'gui', accountId: 'g2', confirm: true }],
    ['refresh']
  ]);
});

test('all three entries (topbar capsule, plugin settings, tray menu) open the same dual-app multi-account panel and switch per app', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'agy-plugin.json'), 'utf8'));
  const recordedSwitches = [];

  const mockDualPoolState = {
    supported: true,
    platform: 'darwin',
    isRemoteSsh: false,
    officialSlotExists: true,
    activeSession: { authenticated: true, email: 'bob@example.com', tier: 'PRO' },
    sessionDiagnostic: null,
    accounts: [
      { id: 'cli_a', slotId: 'slot_cli_a', email: 'alice@example.com', label: 'Alice Work', tier: 'PRO', vaultExists: true, isActive: false },
      { id: 'cli_b', slotId: 'slot_cli_b', email: 'bob@example.com', label: 'Bob Personal', tier: 'STANDARD', vaultExists: true, isActive: true }
    ],
    activeAccountId: 'cli_b',
    cli: {
      officialSlotExists: true,
      activeSession: { authenticated: true, email: 'bob@example.com', tier: 'STANDARD' },
      sessionDiagnostic: null,
      accounts: [
        { id: 'cli_a', slotId: 'slot_cli_a', email: 'alice@example.com', label: 'Alice Work', tier: 'PRO', vaultExists: true, isActive: false },
        { id: 'cli_b', slotId: 'slot_cli_b', email: 'bob@example.com', label: 'Bob Personal', tier: 'STANDARD', vaultExists: true, isActive: true }
      ],
      activeAccountId: 'cli_b'
    },
    gui: {
      dbExists: true,
      activeSession: { authenticated: true, email: 'alice@example.com', name: 'Alice Work', tier: 'PRO', hasAuthToken: true },
      accounts: [
        { id: 'gui_a', slotId: 'slot_gui_a', email: 'alice@example.com', label: 'Alice Work', tier: 'PRO', vaultExists: true, isActive: true },
        { id: 'gui_b', slotId: 'slot_gui_b', email: 'bob@example.com', label: 'Bob Personal', tier: 'STANDARD', vaultExists: true, isActive: false }
      ],
      activeAccountId: 'gui_a'
    },
    activeCliCount: 0,
    activeGuiCount: 1,
    addingAccount: false,
    lastSwitchResult: null
  };

  const interceptedFetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.endsWith('/plugins/community.accounts/state')) {
      const realResp = await globalThis.fetch(url, init);
      const realState = await realResp.json();
      return new Response(
        JSON.stringify({
          ...mockDualPoolState,
          panelOpenSeq: realState.panelOpenSeq || 0,
          pendingPanelRequest: realState.pendingPanelRequest || null
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr.endsWith('/plugins/community.accounts/panel-events')) {
      const realResp = await globalThis.fetch(url, init);
      const data = await realResp.json();
      return new Response(
        JSON.stringify(data.request ? { ...data, state: { ...mockDualPoolState, panelOpenSeq: data.seq || 0 } } : data),
        { status: realResp.status, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr.endsWith('/plugins/community.accounts/switch-account')) {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      recordedSwitches.push(body);
      if (body.pool === 'gui') {
        return new Response(
          JSON.stringify({
            ok: true,
            mode: 'gui-switch',
            pool: 'gui',
            targetAccountId: body.accountId,
            targetEmail: 'bob@example.com',
            relaunched: true
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          mode: 'cli-switch',
          pool: 'cli',
          targetAccountId: body.accountId,
          targetEmail: 'alice@example.com'
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return globalThis.fetch(url, init);
  };

  const harness = createMockHostHarness({
    fetch: interceptedFetch,
    onRpc: (method) => {
      if (method === 'GetUserStatus') {
        return { userStatus: { email: 'bob@example.com', userTier: { name: 'STANDARD' } } };
      }
      return {};
    }
  });

  try {
    const schema = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'settings.schema.json'), 'utf8'));
    const { port } = await harness.bridge.start(0);
    harness.rendererHost.configure({ bridgePort: port, hostToken: harness.bridge.hostToken });

    await harness.loadAndRunPlugin(PLUGIN_ROOT, {
      trustLevel: 'T2',
      grantedPermissions: manifest.permissions
    });

    harness.rendererHost.syncPluginStates({
      [manifest.id]: {
        id: manifest.id,
        displayName: manifest.displayName,
        version: manifest.version,
        trustLevel: 'T2',
        settingsSchema: schema,
        settingsValues: harness.getPluginSettings(manifest.id),
        commands: manifest.contributes.commands
      }
    });

    const hostEl = harness.mockDoc.getElementById('agy-daddy-host');
    assert.ok(hostEl && hostEl.shadowRoot, 'Host shadow root must exist');
    const shadow = hostEl.shadowRoot;

    const getBadge = () => findInTree(shadow, (n) => getAttr(n, 'data-agy-slot') === 'unit:community.accounts:accounts-badge');
    const getPopover = () => findInTree(shadow, (n) => getAttr(n, 'data-agy-popover') === 'community.accounts:accounts-popover');

    await waitFor(() => Boolean(getBadge() && getPopover()));
    const popover = getPopover();
    assert.equal(popover.hidden, true, 'Popover should start hidden');

    // Wait for initial /state render inside popover
    await waitFor(() => findAllInTree(popover, (n) => Boolean(getAttr(n, 'data-account-email'))).length === 2);

    // Entry 1: Topbar capsule toggles popover open and closed
    const badge = getBadge();
    badge.click();
    await waitFor(() => getPopover().hidden === false);
    badge.click();
    await waitFor(() => getPopover().hidden === true);

    // Entry 2: Plugin settings action button closes settings and opens the same popover
    await harness.rendererHost.openSettings({ tab: 'plugins', pluginId: 'community.accounts' });
    await waitFor(() => Boolean(findInTree(shadow, (n) => getAttr(n, 'data-schema-action') === 'open-accounts-panel')));
    const settingsBtn = findInTree(shadow, (n) => getAttr(n, 'data-schema-action') === 'open-accounts-panel');
    settingsBtn.click();
    await waitFor(() => getPopover().hidden === false);
    assert.equal(harness.rendererHost.getSettingsMode(), 'closed', 'Opening panel from settings must close the settings modal');

    // Close popover before testing Entry 3
    getBadge().click();
    await waitFor(() => getPopover().hidden === true);

    // Entry 3: Tray menu open-panel wakes renderer and opens the same popover
    await harness.trayManager.handleMenuClick('community.accounts:open-panel');
    await waitFor(() => getPopover().hidden === false);

    // Verify dual-app overview and multi-account cards render simultaneously
    assert.ok(findInTree(getPopover(), (n) => getAttr(n, 'data-app-card') === 'gui'), 'GUI overview card missing');
    assert.ok(findInTree(getPopover(), (n) => getAttr(n, 'data-app-card') === 'cli'), 'CLI overview card missing');
    const accountCards = findAllInTree(getPopover(), (n) => Boolean(getAttr(n, 'data-account-email')));
    assert.equal(accountCards.length, 2, 'Both accounts must be visible simultaneously');

    // Switch GUI on Bob card -> confirm -> sends { pool: 'gui', accountId: 'gui_b', confirm: true }
    const bobCard = accountCards.find((n) => getAttr(n, 'data-account-email') === 'bob@example.com');
    assert.ok(bobCard);
    const swGuiBtn = findInTree(bobCard, (n) => getAttr(n, 'data-action') === 'switch-gui');
    assert.ok(swGuiBtn);
    swGuiBtn.click();
    await waitFor(() => Boolean(findInTree(getPopover(), (n) => getAttr(n, 'data-action') === 'confirm-switch-gui')));
    findInTree(getPopover(), (n) => getAttr(n, 'data-action') === 'confirm-switch-gui').click();
    await waitFor(() => recordedSwitches.some((s) => s.pool === 'gui' && s.accountId === 'gui_b' && s.confirm === true));

    // Switch CLI on Alice card -> confirm -> sends { pool: 'cli', accountId: 'cli_a', confirm: true }
    await waitFor(() => {
      const freshAlice = findInTree(getPopover(), (n) => getAttr(n, 'data-account-email') === 'alice@example.com');
      return Boolean(freshAlice && findInTree(freshAlice, (n) => getAttr(n, 'data-action') === 'switch-cli'));
    });
    const aliceCard = findInTree(getPopover(), (n) => getAttr(n, 'data-account-email') === 'alice@example.com');
    const swCliBtn = findInTree(aliceCard, (n) => getAttr(n, 'data-action') === 'switch-cli');
    swCliBtn.click();
    await waitFor(() => Boolean(findInTree(getPopover(), (n) => getAttr(n, 'data-action') === 'confirm-switch-cli')));
    findInTree(getPopover(), (n) => getAttr(n, 'data-action') === 'confirm-switch-cli').click();
    await waitFor(() => recordedSwitches.some((s) => s.pool === 'cli' && s.accountId === 'cli_a' && s.confirm === true));

    // Hiding topbar badge removes the capsule, but settings & tray entries still open the panel
    await harness.updatePluginSettings('community.accounts', { showTopbarBadge: false });
    await waitFor(() => !getBadge());
    // Close panel via popover close button
    const closeBtn = findInTree(getPopover(), (n) => getAttr(n, 'data-popover-close') === 'community.accounts:accounts-popover');
    assert.ok(closeBtn);
    closeBtn.click();
    await waitFor(() => getPopover().hidden === true);

    await harness.trayManager.handleMenuClick('community.accounts:open-panel');
    await waitFor(() => getPopover().hidden === false);

    closeBtn.click();
    await waitFor(() => getPopover().hidden === true);
    await harness.rendererHost.openSettings({ tab: 'plugins', pluginId: 'community.accounts' });
    await waitFor(() => Boolean(findInTree(shadow, (n) => getAttr(n, 'data-schema-action') === 'open-accounts-panel')));
    findInTree(shadow, (n) => getAttr(n, 'data-schema-action') === 'open-accounts-panel').click();
    await waitFor(() => getPopover().hidden === false);

    await harness.unloadPlugin('community.accounts');
    harness.assertCleanDispose('community.accounts');
  } finally {
    await harness.cleanup();
  }
});

test('isolated-runtime + DynamicBridgeServer end-to-end Bridge contract covers all account routes including open-panel and panel-events', async () => {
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
    harness.rendererHost.configure({ bridgePort: port, hostToken: harness.bridge.hostToken });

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
    assert.equal(typeof stateRes.panelOpenSeq, 'number');

    // Long-poll wakeup test: start waiting, then trigger /open-panel
    const waitPromise = postRoute('/panel-events', { afterSeq: stateRes.panelOpenSeq, timeoutMs: 2500 });
    await new Promise((r) => setTimeout(r, 40));
    const openRes = await postRoute('/open-panel', { source: 'settings' });
    assert.equal(openRes.ok, true);
    assert.equal(openRes.opened, true);
    assert.ok(openRes.seq > stateRes.panelOpenSeq);
    const woken = await waitPromise;
    assert.equal(woken.ok, true);
    assert.equal(woken.channel, 'accounts-panel-events');
    assert.equal(woken.request?.seq, openRes.seq);
    assert.equal(woken.request?.source, 'settings');

    // Immediate pending return for an older afterSeq
    const immediate = await postRoute('/panel-events', { afterSeq: 0, timeoutMs: 500 });
    assert.equal(immediate.channel, 'accounts-panel-events');
    assert.equal(immediate.request?.seq, openRes.seq);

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

test('focusOrLaunchAntigravity skips real spawns in test mode and handles focus/launch cleanly with mock spawn', () => {
  const skipped = focusOrLaunchAntigravity({ testMode: true });
  assert.deepEqual(skipped, { ok: true, skipped: true });

  const calls = [];
  const mockSpawn = (cmd, args) => {
    calls.push({ cmd, args });
    return { unref() {}, on() {} };
  };

  const focusRes = focusOrLaunchAntigravity({
    platform: 'darwin',
    testMode: true,
    spawn: mockSpawn,
    settings: { antigravityAppPath: '/Applications/Antigravity.app', launcherCommand: 'agy-daddy' },
    switcher: { getActiveGuiProcesses: () => [{ pid: 123 }] }
  });
  assert.equal(focusRes.ok, true);
  assert.equal(focusRes.action, 'focus');
  assert.deepEqual(calls[0], { cmd: 'open', args: ['-a', '/Applications/Antigravity.app'] });

  const launchRes = focusOrLaunchAntigravity({
    platform: 'darwin',
    testMode: true,
    spawn: mockSpawn,
    settings: { antigravityAppPath: '/Applications/Antigravity.app', launcherCommand: 'agy-daddy' },
    switcher: { getActiveGuiProcesses: () => [] }
  });
  assert.equal(launchRes.ok, true);
  assert.equal(launchRes.action, 'launch');
  assert.deepEqual(calls[1], { cmd: 'agy-daddy', args: [] });

  const openLaunchRes = focusOrLaunchAntigravity({
    platform: 'darwin',
    testMode: true,
    spawn: mockSpawn,
    settings: { antigravityAppPath: '/Applications/Antigravity.app', launcherCommand: '' },
    switcher: { getActiveGuiProcesses: () => [] }
  });
  assert.equal(openLaunchRes.ok, true);
  assert.equal(openLaunchRes.action, 'launch');
  assert.deepEqual(calls[2], {
    cmd: 'open',
    args: ['--env', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1', '-a', '/Applications/Antigravity.app']
  });
});

test('activate registers hostLaunchEnv hook to isolate GUI token storage and tolerates missing host:launch-args permission', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'agy-plugin.json'), 'utf8'));
  assert.equal(manifest.permissions.includes('host:launch-args'), true);

  const harness = createMockHostHarness({
    onRpc: () => ({ userStatus: { email: 'alice@example.com' } })
  });
  try {
    await harness.loadAndRunPlugin(PLUGIN_ROOT, {
      trustLevel: 'T2',
      grantedPermissions: manifest.permissions
    });
    const hookResults = await harness.bus.runHooks('hostLaunchEnv', { appPath: '/Applications/Antigravity.app' });
    const merged = Object.assign({}, ...hookResults.map((h) => h.result || {}));
    assert.equal(merged.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
    await harness.unloadPlugin('community.accounts');
    harness.assertCleanDispose('community.accounts');
  } finally {
    await harness.cleanup();
  }

  // Also verify activate() tolerates HOOK_PERMISSION_DENIED if a host denies hostLaunchEnv
  const osMod = require('node:os');
  const { activate, deactivate } = require('../src/node');
  const tmpPluginDir = fs.mkdtempSync(path.join(osMod.tmpdir(), 'agy-accounts-hook-deny-'));
  try {
    await activate({
      storage: {
        pluginDir: tmpPluginDir,
        readJson: () => ({ exists: false, data: null }),
        writeJson: () => ({ ok: true })
      },
      settings: { get: () => ({}) },
      state: { get: () => 'zh-CN', set: () => {}, subscribe: () => () => {} },
      services: { provide: async () => () => {} },
      commands: { register: async () => () => {} },
      hooks: {
        register: () => { throw new Error('HOOK_PERMISSION_DENIED'); }
      }
    });
    await deactivate();
  } finally {
    fs.rmSync(tmpPluginDir, { recursive: true, force: true });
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
    harness.rendererHost.configure({ bridgePort: port, hostToken: harness.bridge.hostToken });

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

test('parseUserStatus prefers userTier.name over legacy planStatus.planInfo.teamsTier', () => {
  const { parseUserStatus } = require('../src/node');
  const parsed = parseUserStatus({
    userStatus: {
      email: 'ultra@example.com',
      userTier: { name: 'Google AI Ultra', id: 'g1-ultra-tier' },
      planStatus: { planInfo: { teamsTier: 'TEAMS_TIER_PRO' } }
    }
  });
  assert.equal(parsed.email, 'ultra@example.com');
  assert.equal(parsed.tier, 'Google AI Ultra');
});
