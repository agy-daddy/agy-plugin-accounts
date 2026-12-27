'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const { createAccountSwitcher } = require('../src/account-switcher');
const { runColdSwitch } = require('../src/cold-switch-helper');
const { buildTrayMenuDef } = require('../src/tray-menu');
const {
  GUI_AUTH_KEYS,
  GUI_ONBOARDING_KEY,
  getJetskiGuiAuthPaths,
  readGuiIdentity,
  readGuiSnapshot,
  writeGuiSnapshot,
  clearGuiAuth,
  readGuiIdentityFromDb,
  readGuiSnapshotFromDb,
  writeGuiSnapshotToDb,
  clearGuiAuthInDb
} = require('../src/gui-state-store');

function createMemoryStorage(pluginDir) {
  const files = new Map();
  return {
    pluginDir,
    readJson(name, fallback = null) {
      if (!files.has(name)) return { exists: false, data: fallback };
      return { exists: true, data: JSON.parse(files.get(name)) };
    },
    writeJson(name, data) {
      files.set(name, JSON.stringify(data, null, 2));
      return { ok: true };
    },
    dumpRaw() {
      return Array.from(files.entries());
    }
  };
}

function createDualPoolMockKeychain(initial = {}) {
  const map = new Map(Object.entries(initial));
  const extractEmail = (raw) => {
    try {
      const parsed = JSON.parse(String(raw).replace(/^go-keyring-base64:/, ''));
      return parsed.email || null;
    } catch {
      return null;
    }
  };
  return {
    platform: 'darwin',
    supported: true,
    _map: map,
    async probeOfficialSlot() {
      return { exists: map.has('gemini/antigravity') };
    },
    async probeOfficialIdentity() {
      const s = map.get('gemini/antigravity');
      return s ? { ok: true, email: extractEmail(s), sub: null } : { ok: false, code: 'KEYCHAIN_ITEM_NOT_FOUND' };
    },
    async probeVaultSlot(slotId) {
      return { exists: map.has(`cli/${slotId}`) };
    },
    async backupOfficialToVault({ slotId, expectedEmail }) {
      const secret = map.get('gemini/antigravity');
      if (!secret) return { ok: false, code: 'NO_ACTIVE_KEYCHAIN_CREDENTIAL' };
      const email = extractEmail(secret);
      if (expectedEmail && email && email !== expectedEmail) return { ok: false, code: 'IDENTITY_MISMATCH' };
      map.set(`cli/${slotId}`, secret);
      return { ok: true, slotId, identity: { email } };
    },
    async restoreVaultToOfficial({ slotId }) {
      const secret = map.get(`cli/${slotId}`);
      if (!secret) return { ok: false, code: 'KEYCHAIN_ITEM_NOT_FOUND' };
      map.set('gemini/antigravity', secret);
      return { ok: true, slotId };
    },
    async deleteVaultSlot({ slotId }) {
      map.delete(`cli/${slotId}`);
      return { ok: true };
    },
    async probeGuiVaultSlot(slotId) {
      return { exists: map.has(`gui/${slotId}`) };
    },
    async writeGuiVaultSlot({ slotId, secret }) {
      map.set(`gui/${slotId}`, secret);
      return { ok: true, slotId };
    },
    async readGuiVaultSlot({ slotId }) {
      const secret = map.get(`gui/${slotId}`);
      return secret ? { ok: true, secret } : { ok: false, code: 'KEYCHAIN_ITEM_NOT_FOUND' };
    },
    async deleteGuiVaultSlot({ slotId }) {
      map.delete(`gui/${slotId}`);
      return { ok: true };
    }
  };
}

function initTestStateDb(dbPath, rows = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  cp.execFileSync('/usr/bin/sqlite3', [
    dbPath,
    'PRAGMA journal_mode=WAL; CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);'
  ]);
  for (const [k, v] of Object.entries(rows)) {
    const kHex = Buffer.from(k, 'utf8').toString('hex');
    const vHex = Buffer.from(v, 'utf8').toString('hex');
    cp.execFileSync('/usr/bin/sqlite3', [
      dbPath,
      `INSERT OR REPLACE INTO ItemTable (key, value) VALUES (CAST(X'${kHex}' AS TEXT), CAST(X'${vHex}' AS TEXT));`
    ]);
  }
}

function readAllDbRows(dbPath) {
  const out = cp.execFileSync('/usr/bin/sqlite3', [dbPath, 'SELECT key, hex(CAST(value AS BLOB)) FROM ItemTable;'], {
    encoding: 'utf8'
  });
  const map = new Map();
  for (const line of out.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf('|');
    if (sep < 0) continue;
    map.set(trimmed.slice(0, sep), Buffer.from(trimmed.slice(sep + 1), 'hex').toString('utf8'));
  }
  return map;
}

test('SQLite gui-state-store: transaction write, special chars / SQLi safety, rollback, WAL checkpoint, and preserved keys', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gui-sqlite-'));
  try {
    const dbPath = path.join(tmpDir, 'state.vscdb');
    const trickyToken = `ya29.secret'; DROP TABLE ItemTable; -- "\n|unicode_测试`;
    initTestStateDb(dbPath, {
      'antigravityAuthStatus': JSON.stringify({
        email: 'alice@example.com',
        name: 'Alice',
        apiKey: 'SECRET_API_KEY_ALICE',
        userStatus: { userTier: { name: 'PRO' } }
      }),
      'antigravityUnifiedStateSync.oauthToken': trickyToken,
      'installation_id': 'keep-install-id',
      'conversations': '{"c1":true}',
      'brain': '{"b1":true}',
      'trajectorySummaries': '{"t1":true}',
      'antigravityUserSettings.allUserSettings': '{"theme":"dark"}'
    });

    // 1. Read non-sensitive identity (must NOT expose apiKey or oauthToken)
    const idRes = readGuiIdentityFromDb(dbPath);
    assert.equal(idRes.ok, true);
    assert.equal(idRes.authenticated, true);
    assert.equal(idRes.email, 'alice@example.com');
    assert.equal(idRes.tier, 'PRO');
    assert.equal(idRes.hasAuthToken, true);
    assert.equal(JSON.stringify(idRes).includes('SECRET_API_KEY_ALICE'), false);
    assert.equal(JSON.stringify(idRes).includes('ya29.secret'), false);

    // 2. Read snapshot and verify tricky characters survive lossless round-trip
    const snapRes = readGuiSnapshotFromDb(dbPath);
    assert.equal(snapRes.ok, true);
    assert.equal(snapRes.snapshot.entries['antigravityUnifiedStateSync.oauthToken'], trickyToken);

    // 3. Rollback on SQL failure preserves existing rows
    const failRes = writeGuiSnapshotToDb(dbPath, snapRes.snapshot, {
      runSqlite: (p, sql) => {
        // Inject a failing statement before COMMIT
        const brokenSql = sql.replace('COMMIT;', 'SELECT nonexistent_fn(); COMMIT;');
        const res = cp.spawnSync('/usr/bin/sqlite3', ['-bail', '-batch', p], { input: brokenSql, encoding: 'utf8' });
        return res.status === 0 ? { ok: true, stdout: res.stdout } : { ok: false, code: 'SQLITE_QUERY_FAILED', error: res.stderr };
      }
    });
    assert.equal(failRes.ok, false);
    const afterFail = readAllDbRows(dbPath);
    assert.equal(afterFail.get('antigravityUnifiedStateSync.oauthToken'), trickyToken);
    assert.equal(afterFail.get('installation_id'), 'keep-install-id');

    // 4. Clear auth keys and verify shared data is untouched
    const clearRes = clearGuiAuthInDb(dbPath);
    assert.equal(clearRes.ok, true);
    const afterClear = readAllDbRows(dbPath);
    for (const k of [...GUI_AUTH_KEYS, GUI_ONBOARDING_KEY]) {
      assert.equal(afterClear.has(k), false, `Auth key ${k} must be cleared`);
    }
    assert.equal(afterClear.get('installation_id'), 'keep-install-id');
    assert.equal(afterClear.get('conversations'), '{"c1":true}');
    assert.equal(afterClear.get('brain'), '{"b1":true}');
    assert.equal(afterClear.get('trajectorySummaries'), '{"t1":true}');
    assert.equal(afterClear.get('antigravityUserSettings.allUserSettings'), '{"theme":"dark"}');

    // 5. Restore snapshot and verify trickyToken & preserved keys
    const writeRes = writeGuiSnapshotToDb(dbPath, snapRes.snapshot);
    assert.equal(writeRes.ok, true);
    const afterRestore = readAllDbRows(dbPath);
    assert.equal(afterRestore.get('antigravityUnifiedStateSync.oauthToken'), trickyToken);
    assert.equal(afterRestore.get('conversations'), '{"c1":true}');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Antigravity 2.x Jetski GUI credentials take priority over legacy state.vscdb and switch atomically with 0600 mode', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gui-jetski-v2-'));
  try {
    const dbPath = path.join(tmpDir, 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'state.vscdb');
    initTestStateDb(dbPath, {
      'antigravityAuthStatus': JSON.stringify({
        email: 'stale-legacy@example.com',
        name: 'Stale Legacy'
      })
    });

    const paths = getJetskiGuiAuthPaths({ homeDir: tmpDir });
    fs.mkdirSync(path.dirname(paths.jetskiUnified), { recursive: true });
    fs.mkdirSync(path.dirname(paths.antigravityOauth), { recursive: true });
    fs.mkdirSync(path.dirname(paths.credentialUserScope), { recursive: true });

    const makeJwt = (payload) => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;
    const writeJetskiUser = (email, name, tok) => {
      fs.writeFileSync(paths.jetskiUnified, JSON.stringify({
        token: { access_token: tok },
        auth_method: 'consumer',
        unified: true,
        id_token_email: email
      }), { encoding: 'utf8', mode: 0o600 });
      fs.writeFileSync(paths.antigravityOauth, JSON.stringify({
        token: { access_token: tok },
        auth_method: 'consumer',
        id_token_email: email,
        id_token: makeJwt({ email, name })
      }), { encoding: 'utf8', mode: 0o600 });
      fs.writeFileSync(paths.googleAccounts, JSON.stringify({ active: email, old: [] }), { encoding: 'utf8', mode: 0o600 });
      fs.writeFileSync(paths.credentialUserScope, `scope-${tok}`, { encoding: 'utf8', mode: 0o600 });
    };

    // Write Account A (newer Jetski 2.x format) while legacy state.vscdb still holds stale-legacy@example.com
    writeJetskiUser('user-a@example.com', 'User A', 'SECRET_JETSKI_A');
    const idA = readGuiIdentity({ dbPath, homeDir: tmpDir });
    assert.equal(idA.storageMode, 'jetski-v2');
    assert.equal(idA.authenticated, true);
    assert.equal(idA.email, 'user-a@example.com');
    assert.equal(idA.name, 'User A');
    assert.equal(idA.hasAuthToken, true);

    const kc = createDualPoolMockKeychain();
    const storage = createMemoryStorage(path.join(tmpDir, 'plugin-data'));
    const switcher = createAccountSwitcher({
      storage,
      keychain: kc,
      homeDir: tmpDir,
      dbPath,
      listProcesses: () => [],
      getSessionInfo: async () => ({ email: null, isRemoteSsh: false })
    });

    const saveA = await switcher.saveCurrentAccount({ pool: 'gui' });
    assert.equal(saveA.ok, true);
    assert.equal(saveA.account.email, 'user-a@example.com');

    // Switch to Account B on disk, save it, then switch offline back to Account A
    writeJetskiUser('user-b@example.com', 'User B', 'SECRET_JETSKI_B');
    const saveB = await switcher.saveCurrentAccount({ pool: 'gui' });
    assert.equal(saveB.ok, true);
    assert.equal(saveB.account.email, 'user-b@example.com');

    const swRes = await switcher.switchAccount({ pool: 'gui', accountId: saveA.account.id, confirm: true });
    assert.equal(swRes.ok, true);
    assert.equal(swRes.mode, 'gui-switch-offline');

    const afterId = readGuiIdentity({ dbPath, homeDir: tmpDir });
    assert.equal(afterId.email, 'user-a@example.com');
    assert.equal(fs.statSync(paths.jetskiUnified).mode & 0o777, 0o600);
    assert.equal(fs.statSync(paths.antigravityOauth).mode & 0o777, 0o600);

    // Ensure snapshot round-trip and clearGuiAuth clean Jetski 2.x files cleanly
    const snapA = readGuiSnapshot({ dbPath, homeDir: tmpDir });
    assert.equal(snapA.snapshot.version, 2);
    assert.equal((await writeGuiSnapshot(snapA.snapshot, { dbPath, homeDir: tmpDir })).ok, true);

    const clearRes = clearGuiAuth({ dbPath, homeDir: tmpDir });
    assert.equal(clearRes.ok, true);
    assert.equal(fs.existsSync(paths.jetskiUnified), false);
    assert.equal(fs.existsSync(paths.antigravityOauth), false);
    assert.equal(fs.existsSync(paths.googleAccounts), false);
    assert.equal(fs.existsSync(paths.credentialUserScope), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Dual-pool migration, offline CLI switch (no GUI stop), offline GUI switch (no relaunch), and zero plaintext', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dual-pool-'));
  try {
    const dbPath = path.join(tmpDir, 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'state.vscdb');
    const storage = createMemoryStorage(path.join(tmpDir, 'plugin-data'));

    // Seed legacy single-pool vault-meta.json
    storage.writeJson('vault-meta.json', {
      accounts: [
        { id: 'acc_legacy', slotId: 'slot_legacy', email: 'cli-a@example.com', label: 'Legacy CLI', savedAt: '2026-01-01T00:00:00Z' }
      ],
      activeAccountId: 'acc_legacy'
    });

    const kc = createDualPoolMockKeychain({
      'gemini/antigravity': JSON.stringify({ email: 'cli-b@example.com', refresh_token: 'SECRET_CLI_B' }),
      'cli/slot_legacy': JSON.stringify({ email: 'cli-a@example.com', refresh_token: 'SECRET_CLI_A' })
    });

    initTestStateDb(dbPath, {
      'antigravityAuthStatus': JSON.stringify({ email: 'gui-a@example.com', name: 'GUI A', apiKey: 'SECRET_GUI_A_KEY' }),
      'antigravityUnifiedStateSync.oauthToken': 'SECRET_GUI_A_OAUTH',
      'conversations': 'keep_conv'
    });

    // Save GUI B snapshot into GUI vault
    const guiBSnap = {
      version: 1,
      kind: 'antigravity-gui-snapshot',
      entries: {
        'antigravityAuthStatus': JSON.stringify({ email: 'gui-b@example.com', name: 'GUI B', apiKey: 'SECRET_GUI_B_KEY' }),
        'antigravityUnifiedStateSync.oauthToken': 'SECRET_GUI_B_OAUTH'
      }
    };
    await kc.writeGuiVaultSlot({ slotId: 'slot_gui_b', secret: JSON.stringify(guiBSnap) });

    const procs = [];
    const spawnedJobs = [];

    const switcher = createAccountSwitcher({
      storage,
      keychain: kc,
      homeDir: tmpDir,
      dbPath,
      listProcesses: () => procs,
      // Simulate offline: GetUserStatus RPC unavailable
      getSessionInfo: async () => ({
        email: null,
        rpcOk: false,
        diagnosticCode: 'RPC_UNAVAILABLE',
        diagnosticMessage: 'Offline'
      }),
      getSettings: () => ({ requireCliCheck: true, verifyIdentityBeforeBackup: true }),
      spawnHelper: (jobFile) => {
        spawnedJobs.push(JSON.parse(fs.readFileSync(jobFile, 'utf8')));
        return { spawned: true, pid: 8888 };
      }
    });

    // 1. Offline getState: migrates legacy meta, detects CLI & GUI emails without RPC
    const state1 = await switcher.getState();
    assert.equal(state1.cli.accounts.length, 1);
    assert.equal(state1.cli.activeSession.email, 'cli-b@example.com');
    assert.equal(state1.gui.activeSession.email, 'gui-a@example.com');

    // 2. Offline saveCurrentAccount for CLI & GUI
    const saveCli = await switcher.saveCurrentAccount({ pool: 'cli' });
    assert.equal(saveCli.ok, true);
    const saveGui = await switcher.saveCurrentAccount({ pool: 'gui' });
    assert.equal(saveGui.ok, true);

    // Manually register GUI B in meta via save + switch test (or saveCurrentAccount after swapping DB)
    writeGuiSnapshotToDb(dbPath, guiBSnap);
    const saveGuiB = await switcher.saveCurrentAccount({ pool: 'gui', label: 'GUI B' });
    assert.equal(saveGuiB.ok, true);
    // Switch DB back to GUI A
    const guiASwitch = await switcher.switchAccount({ pool: 'gui', accountId: saveGui.account.id, confirm: true });
    assert.equal(guiASwitch.ok, true);
    assert.equal(guiASwitch.mode, 'gui-switch-offline');
    assert.equal(guiASwitch.relaunched, false, 'Offline GUI switch must NOT launch Antigravity');
    assert.equal(spawnedJobs.length, 0);
    assert.equal(readGuiIdentityFromDb(dbPath).email, 'gui-a@example.com');

    // 3. Switch CLI to Legacy A without cold-stopping GUI
    const cliSwitch = await switcher.switchAccount({ pool: 'cli', accountId: 'acc_legacy', confirm: true });
    assert.equal(cliSwitch.ok, true);
    assert.equal(cliSwitch.mode, 'cli-switch');
    assert.equal(spawnedJobs.length, 0);
    assert.match(kc._map.get('gemini/antigravity'), /cli-a@example\.com/);

    // 4. Online GUI switch (Antigravity running + agy CLI running): must NOT block on agy CLI, must spawn helper
    procs.push(
      { pid: 1001, comm: 'agy', args: 'agy chat' },
      { pid: 2002, comm: 'Antigravity', args: '/Applications/Antigravity.app/Contents/MacOS/Electron' }
    );
    const onlineGuiSwitch = await switcher.switchAccount({ pool: 'gui', accountId: saveGuiB.account.id, confirm: true });
    assert.equal(onlineGuiSwitch.ok, true);
    assert.equal(onlineGuiSwitch.mode, 'gui-switch');
    assert.equal(onlineGuiSwitch.relaunched, true);
    assert.equal(spawnedJobs.length, 1);
    assert.equal(spawnedJobs[0].mode, 'gui-switch');

    // Execute the helper job against mock process list to verify stop -> swap -> relaunch
    let guiAlive = true;
    let relaunched = false;
    const helperRes = await runColdSwitch(spawnedJobs[0], {
      keychain: kc,
      listProcesses: () => (guiAlive ? [{ pid: 2002, comm: 'Antigravity', args: '/Applications/Antigravity.app/Contents/MacOS/Electron' }] : []),
      killProcess: () => { guiAlive = false; },
      sleep: async () => {},
      relaunch: () => { relaunched = true; return { ok: true, method: 'mock' }; }
    });
    assert.equal(helperRes.ok, true);
    assert.equal(relaunched, true);
    assert.equal(readGuiIdentityFromDb(dbPath).email, 'gui-b@example.com');

    // 5. Assert zero plaintext tokens anywhere in storage, jobFile, or tray menu
    const finalState = await switcher.getState();
    const trayDef = buildTrayMenuDef(finalState);
    const dump = JSON.stringify({
      storage: storage.dumpRaw(),
      jobs: spawnedJobs,
      state: finalState,
      tray: trayDef
    });
    for (const secret of ['SECRET_CLI_A', 'SECRET_CLI_B', 'SECRET_GUI_A_KEY', 'SECRET_GUI_A_OAUTH', 'SECRET_GUI_B_KEY', 'SECRET_GUI_B_OAUTH']) {
      assert.equal(dump.includes(secret), false, `Secret ${secret} leaked into disk/state/tray`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Antigravity 2.x Jetski GUI credentials take priority over legacy state.vscdb and switch atomically with 0600 mode', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gui-jetski-v2-'));
  try {
    const dbPath = path.join(tmpDir, 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'state.vscdb');
    initTestStateDb(dbPath, {
      'antigravityAuthStatus': JSON.stringify({
        email: 'stale-legacy@example.com',
        name: 'Stale Legacy'
      })
    });

    const paths = getJetskiGuiAuthPaths({ homeDir: tmpDir });
    fs.mkdirSync(path.dirname(paths.jetskiUnified), { recursive: true });
    fs.mkdirSync(path.dirname(paths.antigravityOauth), { recursive: true });
    fs.mkdirSync(path.dirname(paths.credentialUserScope), { recursive: true });

    const makeJwt = (payload) => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;
    const writeJetskiUser = (email, name, tok) => {
      fs.writeFileSync(paths.jetskiUnified, JSON.stringify({
        token: { access_token: tok },
        auth_method: 'consumer',
        unified: true,
        id_token_email: email
      }), { encoding: 'utf8', mode: 0o600 });
      fs.writeFileSync(paths.antigravityOauth, JSON.stringify({
        token: { access_token: tok },
        auth_method: 'consumer',
        id_token_email: email,
        id_token: makeJwt({ email, name })
      }), { encoding: 'utf8', mode: 0o600 });
      fs.writeFileSync(paths.googleAccounts, JSON.stringify({ active: email, old: [] }), { encoding: 'utf8', mode: 0o600 });
      fs.writeFileSync(paths.credentialUserScope, `scope-${tok}`, { encoding: 'utf8', mode: 0o600 });
    };

    // Write Account A (newer Jetski 2.x format) while legacy state.vscdb still holds stale-legacy@example.com
    writeJetskiUser('user-a@example.com', 'User A', 'SECRET_JETSKI_A');
    const idA = readGuiIdentity({ dbPath, homeDir: tmpDir });
    assert.equal(idA.storageMode, 'jetski-v2');
    assert.equal(idA.authenticated, true);
    assert.equal(idA.email, 'user-a@example.com');
    assert.equal(idA.name, 'User A');
    assert.equal(idA.hasAuthToken, true);

    const kc = createDualPoolMockKeychain();
    const storage = createMemoryStorage(path.join(tmpDir, 'plugin-data'));
    const switcher = createAccountSwitcher({
      storage,
      keychain: kc,
      homeDir: tmpDir,
      dbPath,
      listProcesses: () => [],
      getSessionInfo: async () => ({ email: null, isRemoteSsh: false })
    });

    const saveA = await switcher.saveCurrentAccount({ pool: 'gui' });
    assert.equal(saveA.ok, true);
    assert.equal(saveA.account.email, 'user-a@example.com');

    // Switch to Account B on disk, save it, then switch offline back to Account A
    writeJetskiUser('user-b@example.com', 'User B', 'SECRET_JETSKI_B');
    const saveB = await switcher.saveCurrentAccount({ pool: 'gui' });
    assert.equal(saveB.ok, true);
    assert.equal(saveB.account.email, 'user-b@example.com');

    const swRes = await switcher.switchAccount({ pool: 'gui', accountId: saveA.account.id, confirm: true });
    assert.equal(swRes.ok, true);
    assert.equal(swRes.mode, 'gui-switch-offline');

    const afterId = readGuiIdentity({ dbPath, homeDir: tmpDir });
    assert.equal(afterId.email, 'user-a@example.com');
    assert.equal(fs.statSync(paths.jetskiUnified).mode & 0o777, 0o600);
    assert.equal(fs.statSync(paths.antigravityOauth).mode & 0o777, 0o600);

    // Ensure snapshot round-trip and clearGuiAuth clean Jetski 2.x files cleanly
    const snapA = readGuiSnapshot({ dbPath, homeDir: tmpDir });
    assert.equal(snapA.snapshot.version, 2);
    assert.equal((await writeGuiSnapshot(snapA.snapshot, { dbPath, homeDir: tmpDir })).ok, true);

    const clearRes = clearGuiAuth({ dbPath, homeDir: tmpDir });
    assert.equal(clearRes.ok, true);
    assert.equal(fs.existsSync(paths.jetskiUnified), false);
    assert.equal(fs.existsSync(paths.antigravityOauth), false);
    assert.equal(fs.existsSync(paths.googleAccounts), false);
    assert.equal(fs.existsSync(paths.credentialUserScope), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('dual-pool different accounts: CLI getState & saveCurrentAccount use CLI keychain identity instead of GUI GetUserStatus RPC', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dual-diff-acc-'));
  try {
    const geminiDir = path.join(tmpDir, '.gemini');
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.writeFileSync(
      path.join(geminiDir, 'jetski-standalone-oauth-token-unified'),
      JSON.stringify({ token: { access_token: 'GUI_AT', refresh_token: 'GUI_RT' }, unified: true, id_token_email: 'gui-owner@example.com' })
    );

    const storage = createMemoryStorage(tmpDir);
    const kc = createDualPoolMockKeychain({
      'gemini/antigravity': JSON.stringify({ email: 'cli-worker@example.com', refresh_token: 'CLI_RT' })
    });

    let sessionCalls = 0;
    const switcher = createAccountSwitcher({
      storage,
      keychain: kc,
      homeDir: tmpDir,
      listProcesses: () => [],
      getSettings: () => ({ requireCliCheck: true, verifyIdentityBeforeBackup: true }),
      // Host GetUserStatus RPC belongs to the running Antigravity GUI (gui-owner@example.com)
      getSessionInfo: async () => {
        sessionCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return { email: 'gui-owner@example.com', tier: 'Google AI Ultra', isRemoteSsh: false, rpcOk: true };
      }
    });

    // Concurrent getState() calls share single-flight promise
    const [state, state2] = await Promise.all([switcher.getState(), switcher.getState()]);
    assert.equal(sessionCalls, 1, 'Concurrent getState() calls must coalesce into single flight');
    assert.equal(state.gui.activeSession.email, 'gui-owner@example.com');
    assert.equal(state.gui.activeSession.tier, 'Google AI Ultra');
    assert.equal(state.cli.activeSession.email, 'cli-worker@example.com', 'CLI must display real CLI keychain email, not GUI RPC email');
    assert.equal(state2.cli.activeSession.email, 'cli-worker@example.com');

    const saveCli = await switcher.saveCurrentAccount({ pool: 'cli' });
    assert.equal(saveCli.ok, true, 'Saving CLI account in dual-pool different-account state must not fail with IDENTITY_MISMATCH');
    assert.equal(saveCli.account.email, 'cli-worker@example.com');
    assert.ok(kc._map.has(`cli/${saveCli.account.slotId}`));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
