'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createAccountSwitcher } = require('../src/account-switcher');
const {
  resolveAgyBinary,
  buildIsolatedEnv,
  prepareIsolatedKeychain,
  createIsolatedAgyLoginRunner
} = require('../src/isolated-agy-login');
const { createIsolatedGuiLoginRunner } = require('../src/isolated-gui-login');
const { formatErrorCode } = require('../src/i18n');

function createMemoryStorage(pluginDir) {
  const files = new Map();
  return {
    pluginDir,
    readJson(name, fallback) {
      if (!files.has(name)) return { ok: true, exists: false, data: fallback };
      return { ok: true, exists: true, data: JSON.parse(files.get(name)) };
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

function createMockKeychain(initialMap = {}) {
  const officialKey = 'gemini/antigravity';
  const map = new Map(Object.entries(initialMap));
  return {
    platform: 'darwin',
    supported: true,
    async probeOfficialSlot() {
      return { exists: map.has(officialKey) };
    },
    async probeVaultSlot(slotId) {
      return { exists: map.has(`vault/${slotId}`) };
    },
    async probeOfficialIdentity() {
      if (!map.has(officialKey)) return { ok: false, code: 'KEYCHAIN_ITEM_NOT_FOUND' };
      const parsed = JSON.parse(map.get(officialKey));
      return { ok: true, email: parsed.email, sub: parsed.sub || null };
    },
    async backupOfficialToVault({ slotId }) {
      if (!map.has(officialKey)) return { ok: false, code: 'KEYCHAIN_ITEM_NOT_FOUND' };
      map.set(`vault/${slotId}`, map.get(officialKey));
      return { ok: true, slotId };
    },
    async writeVaultSlot({ slotId, secret }) {
      map.set(`vault/${slotId}`, secret);
      return { ok: true, slotId };
    },
    async restoreVaultToOfficial({ slotId }) {
      if (!map.has(`vault/${slotId}`)) return { ok: false, code: 'KEYCHAIN_ITEM_NOT_FOUND' };
      map.set(officialKey, map.get(`vault/${slotId}`));
      return { ok: true, slotId };
    },
    async deleteOfficialSlot() {
      map.delete(officialKey);
      return { ok: true };
    },
    async deleteVaultSlot({ slotId }) {
      map.delete(`vault/${slotId}`);
      return { ok: true };
    },
    _map: map
  };
}

function makeFakeTokenPayload(email, refreshToken = 'MOCK_REFRESH_TOKEN') {
  return JSON.stringify({
    email,
    access_token: `MOCK_ACCESS_${email}`,
    refresh_token: refreshToken,
    expiry: '2026-12-31T00:00:00Z'
  });
}

test('addNewAccount decouples from cold-switch guard, ignores active agy CLI, preserves official slot and activeAccountId', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-add-new-decouple-'));
  try {
    const storage = createMemoryStorage(tmpDir);
    const officialInitial = makeFakeTokenPayload('alice@example.com', 'ALICE_REFRESH_SECRET');
    const kc = createMockKeychain({ 'gemini/antigravity': officialInitial });
    let procs = [{ pid: 4242, comm: 'agy', args: 'agy chat' }];
    const spawnedJobs = [];

    const switcher = createAccountSwitcher({
      storage,
      keychain: kc,
      homeDir: tmpDir,
      listProcesses: () => procs,
      getSessionInfo: async () => ({ email: 'alice@example.com', tier: 'PRO', isRemoteSsh: false }),
      getSettings: () => ({ requireCliCheck: true }),
      spawnHelper: (jobFile) => {
        spawnedJobs.push(jobFile);
        return { spawned: true, pid: 9999 };
      },
      isolatedLoginRunner: {
        isInProgress: () => false,
        cancel: () => ({ ok: false, code: 'NO_ACTIVE_ADD_ACCOUNT' }),
        async run() {
          const secret = `go-keyring-base64:${Buffer.from(makeFakeTokenPayload('bob@example.com', 'BOB_REFRESH_SECRET'), 'utf8').toString('base64')}`;
          return {
            ok: true,
            secret,
            identity: { email: 'bob@example.com', sub: 'sub-bob' }
          };
        }
      }
    });

    // Save Alice first so activeAccountId is Alice
    const saveAlice = await switcher.saveCurrentAccount({ label: 'Alice Work' });
    assert.equal(saveAlice.ok, true);
    const aliceId = saveAlice.account.id;

    // Add Bob while agy CLI is running
    const addBob = await switcher.addNewAccount();
    assert.equal(addBob.ok, true);
    assert.equal(addBob.mode, 'add-new');
    assert.equal(addBob.account.email, 'bob@example.com');
    assert.equal(spawnedJobs.length, 0, 'addNewAccount must NOT spawn cold-switch helper');
    assert.equal(kc._map.get('gemini/antigravity'), officialInitial, 'Official slot must remain untouched');
    assert.ok(kc._map.has(`vault/${addBob.account.slotId}`), 'New account credential must be written to Vault');

    const state = await switcher.getState();
    assert.equal(state.activeAccountId, aliceId, 'activeAccountId must remain Alice');

    // Verify no plaintext token in storage
    for (const [, raw] of storage.dumpRaw()) {
      assert.equal(raw.includes('BOB_REFRESH_SECRET'), false);
      assert.equal(raw.includes('ALICE_REFRESH_SECRET'), false);
    }

    // switchAccount MUST still enforce ACTIVE_CLI_PROCESS guard
    const blockedSwitch = await switcher.switchAccount({ accountId: addBob.account.id, confirm: true });
    assert.equal(blockedSwitch.ok, false);
    assert.equal(blockedSwitch.code, 'ACTIVE_CLI_PROCESS');
    assert.equal(blockedSwitch.count, 1);

    // Once CLI process stops, switchAccount (CLI pool) restores directly without cold-switch helper
    procs = [];
    const okSwitch = await switcher.switchAccount({ accountId: addBob.account.id, confirm: true });
    assert.equal(okSwitch.ok, true);
    assert.equal(okSwitch.mode, 'cli-switch');
    assert.equal(spawnedJobs.length, 0);
    assert.equal(kc._map.get('gemini/antigravity'), kc._map.get(`vault/${addBob.account.slotId}`));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('addNewAccount deduplicates by email and preserves custom label', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-add-dedup-'));
  try {
    const storage = createMemoryStorage(tmpDir);
    const kc = createMockKeychain({ 'gemini/antigravity': makeFakeTokenPayload('alice@example.com') });
    let tokenVersion = 1;

    const switcher = createAccountSwitcher({
      storage,
      keychain: kc,
      homeDir: tmpDir,
      getSessionInfo: async () => ({ email: 'alice@example.com', tier: 'PRO', isRemoteSsh: false }),
      isolatedLoginRunner: {
        isInProgress: () => false,
        cancel: () => ({ ok: false }),
        async run() {
          const payload = makeFakeTokenPayload('Bob@Example.com', `BOB_TOKEN_V${tokenVersion++}`);
          return {
            ok: true,
            secret: `go-keyring-base64:${Buffer.from(payload, 'utf8').toString('base64')}`,
            identity: { email: 'bob@example.com', sub: null }
          };
        }
      }
    });

    const first = await switcher.addNewAccount();
    assert.equal(first.ok, true);
    const upd = switcher.updateAccountLabel({ accountId: first.account.id, label: 'Bob Custom Label' });
    assert.equal(upd.ok, true);

    const second = await switcher.addNewAccount();
    assert.equal(second.ok, true);
    assert.equal(second.updated, true);
    assert.equal(second.account.id, first.account.id);
    assert.equal(second.account.label, 'Bob Custom Label', 'Custom label must be preserved on re-auth');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isolated-agy-login lifecycle: env isolation, missing CLI, concurrency, cancel, timeout, and zero temp dir leak', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-iso-lifecycle-'));
  try {
    // 1. Missing binary -> AGY_CLI_NOT_FOUND
    const missingRes = resolveAgyBinary({
      pathEnv: path.join(tmpRoot, 'empty-bin'),
      homeDir: tmpRoot
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.code, 'AGY_CLI_NOT_FOUND');

    // 2. Isolated env preserves proxy and isolates HOME / XDG_*
    const isolatedEnv = buildIsolatedEnv('/tmp/iso-xyz', {
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      HOME: '/Users/real-user',
      XDG_CONFIG_HOME: '/Users/real-user/.config'
    });
    assert.equal(isolatedEnv.HOME, '/tmp/iso-xyz');
    assert.equal(isolatedEnv.XDG_CONFIG_HOME, '/tmp/iso-xyz/.config');
    assert.equal(isolatedEnv.XDG_DATA_HOME, '/tmp/iso-xyz/.local/share');
    assert.equal(isolatedEnv.XDG_CACHE_HOME, '/tmp/iso-xyz/.cache');
    assert.equal(isolatedEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
    assert.equal(isolatedEnv.HTTPS_PROXY, 'http://127.0.0.1:7890');

    // 3. Success from isolated cliFileTokenStorage + cleanup
    const createdHomes = [];
    const runnerSuccess = createIsolatedAgyLoginRunner({
      agyBin: '/mock/bin/agy',
      skipBinaryCheck: true,
      tmpDir: tmpRoot,
      baseEnv: { PATH: '/usr/bin', HTTPS_PROXY: 'http://127.0.0.1:7890' },
      spawn(bin, args, opts) {
        assert.equal(bin, '/mock/bin/agy');
        assert.deepEqual(args, ['login']);
        assert.equal(opts.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
        assert.ok(opts.env.HOME.startsWith(tmpRoot));
        createdHomes.push(opts.env.HOME);

        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        setTimeout(() => {
          const cliDir = path.join(opts.env.HOME, '.gemini', 'antigravity-cli');
          fs.mkdirSync(cliDir, { recursive: true });
          fs.writeFileSync(
            path.join(cliDir, 'stored_token.json'),
            makeFakeTokenPayload('charlie@example.com', 'CHARLIE_SECRET_TOKEN'),
            'utf8'
          );
          child.emit('close', 0);
        }, 15);
        return child;
      }
    });

    const okRes = await runnerSuccess.run();
    assert.equal(okRes.ok, true);
    assert.equal(okRes.identity.email, 'charlie@example.com');
    assert.ok(okRes.secret.startsWith('go-keyring-base64:'));
    assert.equal(fs.existsSync(createdHomes[0]), false, 'isolatedHome must be deleted after success');

    // 4. Concurrency + manual cancellation + cleanup
    let spawnedChild = null;
    const cancelHomes = [];
    const runnerCancel = createIsolatedAgyLoginRunner({
      agyBin: '/mock/bin/agy',
      skipBinaryCheck: true,
      tmpDir: tmpRoot,
      killGraceMs: 50,
      spawn(_bin, _args, opts) {
        cancelHomes.push(opts.env.HOME);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.killedSignals = [];
        child.kill = (sig) => {
          child.killedSignals.push(sig);
          setTimeout(() => child.emit('close', null), 10);
        };
        spawnedChild = child;
        return child;
      }
    });

    const firstPromise = runnerCancel.run();
    await new Promise((r) => setTimeout(r, 10));
    const concurrentRes = await runnerCancel.run();
    assert.equal(concurrentRes.ok, false);
    assert.equal(concurrentRes.code, 'ADD_ACCOUNT_IN_PROGRESS');

    const cancelCall = runnerCancel.cancel();
    assert.equal(cancelCall.ok, true);
    const cancelOutcome = await firstPromise;
    assert.equal(cancelOutcome.ok, false);
    assert.equal(cancelOutcome.code, 'ADD_ACCOUNT_CANCELLED');
    assert.deepEqual(spawnedChild.killedSignals, ['SIGTERM']);
    assert.equal(fs.existsSync(cancelHomes[0]), false, 'isolatedHome must be deleted after cancel');

    // 5. Timeout + cleanup
    const timeoutHomes = [];
    const runnerTimeout = createIsolatedAgyLoginRunner({
      agyBin: '/mock/bin/agy',
      skipBinaryCheck: true,
      tmpDir: tmpRoot,
      timeoutMs: 30,
      killGraceMs: 50,
      spawn(_bin, _args, opts) {
        timeoutHomes.push(opts.env.HOME);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {
          setTimeout(() => child.emit('close', null), 10);
        };
        return child;
      }
    });

    const timeoutOutcome = await runnerTimeout.run();
    assert.equal(timeoutOutcome.ok, false);
    assert.equal(timeoutOutcome.code, 'ADD_ACCOUNT_TIMEOUT');
    assert.equal(fs.existsSync(timeoutHomes[0]), false, 'isolatedHome must be deleted after timeout');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('security and compliance guard: zero new network permissions, zero runtime deps, localized error codes', () => {
  const root = path.resolve(__dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'agy-plugin.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

  assert.equal(pkg.dependencies, undefined, 'package.json must keep zero runtime dependencies');
  const perms = manifest.permissions || [];
  assert.equal(perms.some((p) => p.startsWith('net:')), false, 'agy-plugin.json must not add net:* permissions');

  const codes = [
    ['AGY_CLI_NOT_FOUND', {}],
    ['ADD_ACCOUNT_IN_PROGRESS', {}],
    ['ADD_ACCOUNT_CANCELLED', {}],
    ['ADD_ACCOUNT_TIMEOUT', {}],
    ['ISOLATED_LOGIN_FAILED', { exitCode: 1 }],
    ['ISOLATED_CREDENTIAL_MISSING', {}],
    ['OFFICIAL_SLOT_DRIFT_DETECTED', {}],
    ['NO_ACTIVE_ADD_ACCOUNT', {}]
  ];
  for (const [code, params] of codes) {
    for (const locale of ['zh-CN', 'en']) {
      const msg = formatErrorCode(locale, code, params);
      assert.ok(msg && !msg.includes('{'), `Localized error ${code} (${locale}) must format cleanly: ${msg}`);
    }
  }
});

test('addNewAccount detects official slot drift across missing->present, A->B (ok & ISOLATED_CREDENTIAL_MISSING), sub change, and present->missing', async () => {
  const scenarios = [
    {
      name: 'missing -> present',
      initialOfficial: null,
      mutateOfficial(map) {
        map.set('gemini/antigravity', makeFakeTokenPayload('hijack@example.com', 'HIJACK_SECRET'));
      },
      loginResult: {
        ok: true,
        secret: `go-keyring-base64:${Buffer.from(makeFakeTokenPayload('bob@example.com', 'BOB_SECRET'), 'utf8').toString('base64')}`,
        identity: { email: 'bob@example.com', sub: 'sub-bob' }
      },
      expected: {
        beforeExists: false,
        afterExists: true,
        beforeEmail: null,
        afterEmail: 'hijack@example.com',
        causeCode: null
      }
    },
    {
      name: 'A -> B on loginRes.ok === true',
      initialOfficial: makeFakeTokenPayload('alice@example.com', 'ALICE_SECRET'),
      mutateOfficial(map) {
        map.set('gemini/antigravity', makeFakeTokenPayload('bob@example.com', 'BOB_SECRET'));
      },
      loginResult: {
        ok: true,
        secret: `go-keyring-base64:${Buffer.from(makeFakeTokenPayload('bob@example.com', 'BOB_SECRET'), 'utf8').toString('base64')}`,
        identity: { email: 'bob@example.com', sub: 'sub-bob' }
      },
      expected: {
        beforeExists: true,
        afterExists: true,
        beforeEmail: 'alice@example.com',
        afterEmail: 'bob@example.com',
        causeCode: null
      }
    },
    {
      name: 'A -> B on ISOLATED_CREDENTIAL_MISSING',
      initialOfficial: makeFakeTokenPayload('alice@example.com', 'ALICE_SECRET'),
      mutateOfficial(map) {
        map.set('gemini/antigravity', makeFakeTokenPayload('bob@example.com', 'BOB_SECRET'));
      },
      loginResult: {
        ok: false,
        code: 'ISOLATED_CREDENTIAL_MISSING',
        error: 'Isolated agy login completed, but no valid credential with email was found.'
      },
      expected: {
        beforeExists: true,
        afterExists: true,
        beforeEmail: 'alice@example.com',
        afterEmail: 'bob@example.com',
        causeCode: 'ISOLATED_CREDENTIAL_MISSING'
      }
    },
    {
      name: 'present -> missing',
      initialOfficial: makeFakeTokenPayload('alice@example.com', 'ALICE_SECRET'),
      mutateOfficial(map) {
        map.delete('gemini/antigravity');
      },
      loginResult: {
        ok: true,
        secret: `go-keyring-base64:${Buffer.from(makeFakeTokenPayload('bob@example.com', 'BOB_SECRET'), 'utf8').toString('base64')}`,
        identity: { email: 'bob@example.com', sub: 'sub-bob' }
      },
      expected: {
        beforeExists: true,
        afterExists: false,
        beforeEmail: 'alice@example.com',
        afterEmail: null,
        causeCode: null
      }
    }
  ];

  for (const sc of scenarios) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drift-guard-'));
    try {
      const storage = createMemoryStorage(tmpDir);
      const initialMap = sc.initialOfficial ? { 'gemini/antigravity': sc.initialOfficial } : {};
      const kc = createMockKeychain(initialMap);
      let writeVaultCalls = 0;
      const origWriteVault = kc.writeVaultSlot.bind(kc);
      kc.writeVaultSlot = async (opts) => {
        writeVaultCalls += 1;
        return origWriteVault(opts);
      };

      const switcher = createAccountSwitcher({
        storage,
        keychain: kc,
        homeDir: tmpDir,
        getSessionInfo: async () => ({ email: 'alice@example.com', tier: 'PRO', isRemoteSsh: false }),
        isolatedLoginRunner: {
          isInProgress: () => false,
          cancel: () => ({ ok: false, code: 'NO_ACTIVE_ADD_ACCOUNT' }),
          async run() {
            sc.mutateOfficial(kc._map);
            return sc.loginResult;
          }
        }
      });

      const res = await switcher.addNewAccount();
      assert.equal(res.ok, false, `${sc.name}: must fail`);
      assert.equal(res.code, 'OFFICIAL_SLOT_DRIFT_DETECTED', `${sc.name}: must return OFFICIAL_SLOT_DRIFT_DETECTED`);
      assert.equal(res.beforeExists, sc.expected.beforeExists, `${sc.name}: beforeExists`);
      assert.equal(res.afterExists, sc.expected.afterExists, `${sc.name}: afterExists`);
      assert.equal(res.beforeEmail, sc.expected.beforeEmail, `${sc.name}: beforeEmail`);
      assert.equal(res.afterEmail, sc.expected.afterEmail, `${sc.name}: afterEmail`);
      assert.equal(res.causeCode, sc.expected.causeCode, `${sc.name}: causeCode`);
      assert.equal(writeVaultCalls, 0, `${sc.name}: must not write Vault`);
      assert.equal(storage.readJson('vault-meta.json', null).exists, false, `${sc.name}: must not write vault-meta.json`);
      const serialized = JSON.stringify(res);
      assert.equal(serialized.includes('SECRET'), false, `${sc.name}: must not leak any token`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // Same email with missing sub on one side must NOT false-positive
  const tmpNoFalsePos = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drift-sub-'));
  try {
    const storage = createMemoryStorage(tmpNoFalsePos);
    const kc = createMockKeychain({
      'gemini/antigravity': JSON.stringify({ email: 'alice@example.com', sub: 'sub-1', refresh_token: 'R1' })
    });
    const switcher = createAccountSwitcher({
      storage,
      keychain: kc,
      homeDir: tmpNoFalsePos,
      getSessionInfo: async () => ({ email: 'alice@example.com', tier: 'PRO', isRemoteSsh: false }),
      isolatedLoginRunner: {
        isInProgress: () => false,
        cancel: () => ({ ok: false, code: 'NO_ACTIVE_ADD_ACCOUNT' }),
        async run() {
          kc._map.set('gemini/antigravity', JSON.stringify({ email: 'alice@example.com', refresh_token: 'R1' }));
          return {
            ok: true,
            secret: `go-keyring-base64:${Buffer.from(makeFakeTokenPayload('bob@example.com', 'BOB_SECRET'), 'utf8').toString('base64')}`,
            identity: { email: 'bob@example.com', sub: 'sub-bob' }
          };
        }
      }
    });
    const okRes = await switcher.addNewAccount();
    assert.equal(okRes.ok, true);
    assert.equal(okRes.account.email, 'bob@example.com');
  } finally {
    fs.rmSync(tmpNoFalsePos, { recursive: true, force: true });
  }
});

test('addNewAccount cancellation race during credential extraction aborts Vault write and cleans temp dir', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cancel-extract-'));
  try {
    const storage = createMemoryStorage(tmpRoot);
    const kc = createMockKeychain({
      'gemini/antigravity': makeFakeTokenPayload('alice@example.com', 'ALICE_SECRET')
    });
    let writeVaultCalls = 0;
    const origWriteVault = kc.writeVaultSlot.bind(kc);
    kc.writeVaultSlot = async (opts) => {
      writeVaultCalls += 1;
      return origWriteVault(opts);
    };

    const createdHomes = [];
    let extractionStartedResolve;
    const extractionStarted = new Promise((resolve) => {
      extractionStartedResolve = resolve;
    });

    const runner = createIsolatedAgyLoginRunner({
      agyBin: '/mock/bin/agy',
      securityBin: '/mock/bin/security',
      skipBinaryCheck: true,
      tmpDir: tmpRoot,
      spawn(_bin, _args, opts) {
        createdHomes.push(opts.env.HOME);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        setTimeout(() => {
          const kcDir = path.join(opts.env.HOME, 'Library', 'Keychains');
          fs.mkdirSync(kcDir, { recursive: true });
          fs.writeFileSync(path.join(kcDir, 'login.keychain-db'), 'mock', 'utf8');
          child.emit('close', 0);
        }, 10);
        return child;
      },
      securitySpawn() {
        extractionStartedResolve();
        const secChild = new EventEmitter();
        secChild.stdin = { write() {}, end() {} };
        secChild.stdout = new EventEmitter();
        secChild.stderr = new EventEmitter();
        secChild.kill = () => {};
        setTimeout(() => {
          secChild.stdout.emit('data', `${makeFakeTokenPayload('bob@example.com', 'BOB_SECRET')}\n`);
          secChild.emit('close', 0);
        }, 45);
        return secChild;
      }
    });

    const switcher = createAccountSwitcher({
      storage,
      keychain: kc,
      homeDir: tmpRoot,
      getSessionInfo: async () => ({ email: 'alice@example.com', tier: 'PRO', isRemoteSsh: false }),
      isolatedLoginRunner: runner
    });

    const saveAlice = await switcher.saveCurrentAccount({ label: 'Alice' });
    assert.equal(saveAlice.ok, true);
    const metaBefore = storage.readJson('vault-meta.json', null).data;

    const addPromise = switcher.addNewAccount();
    await extractionStarted;

    const cancelRes = switcher.cancelAddAccount();
    assert.deepEqual(cancelRes, { ok: true, code: 'ADD_ACCOUNT_CANCELLED' });

    const addRes = await addPromise;
    assert.equal(addRes.ok, false);
    assert.equal(addRes.code, 'ADD_ACCOUNT_CANCELLED');
    assert.equal(writeVaultCalls, 0, 'writeVaultSlot must not be called after cancellation during extraction');
    assert.deepEqual(storage.readJson('vault-meta.json', null).data, metaBefore, 'vault-meta.json must remain unchanged');
    assert.equal(fs.existsSync(createdHomes[0]), false, 'isolatedHome must be cleaned up');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('createIsolatedGuiLoginRunner launches isolated window, captures Jetski 2.x snapshot, handles cancel & window close', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-iso-gui-runner-'));
  try {
    const createdHomes = [];
    const killedSignals = [];
    const runner = createIsolatedGuiLoginRunner({
      appPath: '/Applications/Antigravity.app',
      skipBinaryCheck: true,
      tmpDir: tmpRoot,
      pollIntervalMs: 15,
      stabilityMs: 25,
      platform: 'darwin',
      baseEnv: { PATH: '/usr/bin' },
      spawn(bin, args, opts) {
        assert.equal(bin, '/Applications/Antigravity.app/Contents/MacOS/Antigravity');
        assert.ok(args.some((a) => a.startsWith('--user-data-dir=')));
        assert.ok(args.includes('--no-first-run'));
        assert.ok(args.includes('--use-mock-keychain'));
        assert.equal(opts.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
        assert.equal(opts.detached, true);
        createdHomes.push(opts.env.HOME);

        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.killed = false;
        child.kill = (sig) => {
          killedSignals.push(sig);
          child.killed = true;
          setImmediate(() => child.emit('close', 0));
        };

        setTimeout(() => {
          const geminiDir = path.join(opts.env.HOME, '.gemini');
          const agyDir = path.join(geminiDir, 'antigravity');
          const appSupportDir = path.join(opts.env.HOME, 'Library', 'Application Support', 'Antigravity');
          fs.mkdirSync(agyDir, { recursive: true });
          fs.mkdirSync(appSupportDir, { recursive: true });
          fs.writeFileSync(
            path.join(geminiDir, 'jetski-standalone-oauth-token-unified'),
            JSON.stringify({ token: { access_token: 'MOCK_AT', refresh_token: 'MOCK_RT' }, auth_method: 'consumer', unified: true, id_token_email: 'gui2@example.com' })
          );
          fs.writeFileSync(
            path.join(agyDir, 'antigravity-oauth-token'),
            JSON.stringify({ token: { access_token: 'MOCK_AT2', refresh_token: 'MOCK_RT2' }, auth_method: 'consumer', id_token_email: 'gui2@example.com' })
          );
          fs.writeFileSync(
            path.join(geminiDir, 'google_accounts.json'),
            JSON.stringify({ active: 'gui2@example.com', old: [] })
          );
          fs.writeFileSync(path.join(appSupportDir, 'credential-user-scope'), 'scope_mock_123456');
        }, 20);
        return child;
      }
    });

    const okRes = await runner.run();
    assert.equal(okRes.ok, true);
    assert.equal(okRes.identity.email, 'gui2@example.com');
    assert.equal(okRes.snapshot.kind, 'antigravity-gui-snapshot-v2');
    assert.ok(okRes.snapshot.files.jetskiUnified);
    assert.ok(okRes.snapshot.files.antigravityOauth);
    assert.equal(okRes.snapshot.files.credentialUserScope, 'scope_mock_123456');
    assert.ok(killedSignals.includes('SIGTERM'));
    assert.equal(fs.existsSync(createdHomes[0]), false, 'isolatedHome must be cleaned up');

    // Window closed before signing in -> ADD_ACCOUNT_CANCELLED
    let closedHome = null;
    const runnerClosed = createIsolatedGuiLoginRunner({
      appPath: '/Applications/Antigravity.app',
      skipBinaryCheck: true,
      tmpDir: tmpRoot,
      pollIntervalMs: 15,
      stabilityMs: 25,
      spawn(bin, args, opts) {
        closedHome = opts.env.HOME;
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        setTimeout(() => child.emit('close', 0), 20);
        return child;
      }
    });
    const closedRes = await runnerClosed.run();
    assert.equal(closedRes.ok, false);
    assert.equal(closedRes.code, 'ADD_ACCOUNT_CANCELLED');
    assert.equal(fs.existsSync(closedHome), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('accountSwitcher addNewAccount({ pool: "gui" }) uses isolated runner without cold-switch or overwriting activeAccountId', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gui-add-iso-switcher-'));
  try {
    const storage = createMemoryStorage(tmpDir);
    const guiVault = new Map();
    const kc = {
      ...createMockKeychain({}),
      async probeGuiVaultSlot(slotId) {
        return { exists: guiVault.has(slotId) };
      },
      async writeGuiVaultSlot({ slotId, secret }) {
        guiVault.set(slotId, secret);
        return { ok: true, slotId };
      }
    };
    const spawnedJobs = [];
    const switcher = createAccountSwitcher({
      storage,
      keychain: kc,
      homeDir: tmpDir,
      getSessionInfo: async () => ({ email: null, isRemoteSsh: false }),
      spawnHelper: (jobFile) => {
        spawnedJobs.push(jobFile);
        return { spawned: true, pid: 1234 };
      },
      isolatedGuiLoginRunner: {
        isInProgress: () => false,
        cancel: () => ({ ok: false, code: 'NO_ACTIVE_ADD_ACCOUNT' }),
        async run() {
          return {
            ok: true,
            identity: { email: 'new-gui@example.com', name: 'New Gui' },
            snapshot: {
              version: 2,
              kind: 'antigravity-gui-snapshot-v2',
              files: {
                jetskiUnified: '{"id_token_email":"new-gui@example.com"}',
                antigravityOauth: '{"id_token_email":"new-gui@example.com"}',
                googleAccounts: '{"active":"new-gui@example.com","old":[]}',
                credentialUserScope: 'scope_12345678901'
              }
            }
          };
        }
      }
    });

    // Seed an existing active GUI account
    storage.writeJson('vault-meta.json', {
      version: 2,
      cli: { accounts: [], activeAccountId: null },
      gui: {
        accounts: [
          {
            id: 'acc_existing',
            slotId: 'slot_existing',
            email: 'primary@example.com',
            label: 'Primary'
          }
        ],
        activeAccountId: 'acc_existing'
      }
    });

    const addRes = await switcher.addNewAccount({ pool: 'gui', label: 'Work GUI' });
    assert.equal(addRes.ok, true);
    assert.equal(addRes.mode, 'gui-add-isolated');
    assert.equal(addRes.pool, 'gui');
    assert.equal(addRes.account.email, 'new-gui@example.com');
    assert.equal(addRes.account.label, 'Work GUI');
    assert.equal(spawnedJobs.length, 0, 'Must NOT spawn cold-switch helper');
    assert.equal(guiVault.has(addRes.account.slotId), true);

    const meta = storage.readJson('vault-meta.json', null).data;
    assert.equal(meta.gui.activeAccountId, 'acc_existing', 'Must preserve active GUI account id');
    assert.equal(meta.gui.accounts.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createIsolatedGuiLoginRunner captures isolated macOS keychain antigravity-unified when disk token file is absent', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-iso-gui-kc-'));
  try {
    const payload = JSON.stringify({
      token: { access_token: 'MOCK_AT_KC', refresh_token: 'MOCK_RT_KC' },
      auth_method: 'consumer',
      unified: true,
      id_token_email: 'kc-gui@example.com'
    });
    const encoded = `go-keyring-base64:${Buffer.from(payload, 'utf8').toString('base64')}`;
    const createdHomes = [];
    let kcWritten = false;

    const runner = createIsolatedGuiLoginRunner({
      appPath: '/Applications/Antigravity.app',
      securityBin: '/mock/bin/security',
      skipBinaryCheck: true,
      tmpDir: tmpRoot,
      pollIntervalMs: 15,
      stabilityMs: 25,
      platform: 'darwin',
      baseEnv: { PATH: '/usr/bin' },
      spawn(bin, args, opts) {
        createdHomes.push(opts.env.HOME);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.killed = false;
        child.kill = () => {
          child.killed = true;
          setImmediate(() => child.emit('close', 0));
        };
        setTimeout(() => {
          const appSupportDir = path.join(opts.env.HOME, 'Library', 'Application Support', 'Antigravity');
          fs.mkdirSync(appSupportDir, { recursive: true });
          fs.writeFileSync(path.join(appSupportDir, 'credential-user-scope'), 'scope_kc_12345678');
          kcWritten = true;
        }, 20);
        return child;
      },
      securitySpawn(bin, args, opts) {
        const { PassThrough } = require('node:stream');
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        let input = '';
        child.stdin.on('data', (c) => { input += String(c); });
        child.stdin.on('end', () => {
          void opts;
          if (kcWritten && input.includes('find-generic-password') && input.includes('antigravity-unified')) {
            child.stdout.end(`${encoded}\n`);
            child.stderr.end();
            child.emit('close', 0);
            return;
          }
          child.stdout.end();
          child.stderr.end();
          child.emit('close', 0);
        });
        return child;
      }
    });

    const res = await runner.run();
    assert.equal(res.ok, true);
    assert.equal(res.identity.email, 'kc-gui@example.com');
    assert.equal(res.snapshot.kind, 'antigravity-gui-snapshot-v2');
    assert.equal(res.snapshot.keychainUnifiedSecret, encoded);
    assert.equal(res.snapshot.files.credentialUserScope, 'scope_kc_12345678');
    assert.equal(fs.existsSync(createdHomes[0]), false, 'isolatedHome must be cleaned up');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('getState and saveCurrentAccount sync real tier from GetUserStatus when email matches', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tier-sync-'));
  try {
    const geminiDir = path.join(tmpDir, '.gemini');
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.writeFileSync(
      path.join(geminiDir, 'jetski-standalone-oauth-token-unified'),
      JSON.stringify({
        token: { access_token: 'AT', refresh_token: 'RT' },
        auth_method: 'consumer',
        unified: true,
        id_token_email: 'pro-user@example.com'
      })
    );

    const storage = createMemoryStorage(tmpDir);
    storage.writeJson('vault-meta.json', {
      version: 2,
      cli: {
        accounts: [
          { id: 'cli_1', slotId: 'slot_c1', email: 'pro-user@example.com', label: 'Pro CLI', tier: 'standard' },
          { id: 'cli_2', slotId: 'slot_c2', email: 'other@example.com', label: 'Other CLI', tier: 'standard' }
        ],
        activeAccountId: 'cli_1'
      },
      gui: {
        accounts: [
          { id: 'gui_1', slotId: 'slot_g1', email: 'pro-user@example.com', label: 'Pro GUI', tier: 'standard' },
          { id: 'gui_2', slotId: 'slot_g2', email: 'other@example.com', label: 'Other GUI', tier: 'standard' }
        ],
        activeAccountId: 'gui_1'
      }
    });

    const guiVault = new Map();
    const kc = {
      ...createMockKeychain({}),
      async probeGuiVaultSlot(slotId) { return { exists: guiVault.has(slotId) }; },
      async writeGuiVaultSlot({ slotId, secret }) { guiVault.set(slotId, secret); return { ok: true, slotId }; }
    };

    let currentTier = 'PRO';
    const switcher = createAccountSwitcher({
      storage,
      keychain: kc,
      homeDir: tmpDir,
      getSessionInfo: async () => ({ email: 'pro-user@example.com', tier: currentTier, isRemoteSsh: false })
    });

    const state = await switcher.getState();
    assert.equal(state.gui.activeSession.tier, 'PRO');
    assert.equal(state.cli.activeSession.tier, 'PRO');
    assert.equal(state.cli.accounts.find((a) => a.id === 'cli_1').tier, 'PRO');
    assert.equal(state.gui.accounts.find((a) => a.id === 'gui_1').tier, 'PRO');
    assert.equal(state.cli.accounts.find((a) => a.id === 'cli_2').tier, 'standard');
    assert.equal(state.gui.accounts.find((a) => a.id === 'gui_2').tier, 'standard');

    // Saving GUI account also persists matched RPC tier
    currentTier = 'ULTRA';
    const saveRes = await switcher.saveCurrentAccount({ pool: 'gui' });
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.account.tier, 'ULTRA');
    const persisted = storage.readJson('vault-meta.json', null).data;
    assert.equal(persisted.gui.accounts.find((a) => a.id === 'gui_1').tier, 'ULTRA');
    assert.equal(persisted.gui.accounts.find((a) => a.id === 'gui_2').tier, 'standard');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isolated CLI and GUI login pre-create isolated login.keychain-db without ever mutating macOS user keychain preferences', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-iso-file-storage-'));
  try {
    // prepareIsolatedKeychain creates only the throwaway login.keychain-db under isolatedHome
    // and MUST NEVER call list-keychains, default-keychain, or delete-keychain (which mutate host plist).
    const prepCalls = [];
    const prepRes = await prepareIsolatedKeychain(tmpRoot, {
      platform: 'darwin',
      securityBin: '/mock/bin/security',
      securitySpawn(bin, args, opts) {
        const child = new EventEmitter();
        const { PassThrough } = require('node:stream');
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        let input = '';
        child.stdin.on('data', (c) => { input += String(c); });
        child.stdin.on('end', () => {
          prepCalls.push({ bin, args, envHome: opts?.env?.HOME, input });
          child.stdout.end();
          child.stderr.end();
          child.emit('close', 0);
        });
        return child;
      }
    });
    assert.equal(prepRes.ok, true);
    assert.equal(prepRes.strategy, 'isolated-login-keychain');
    assert.ok(prepRes.kcPath.endsWith(path.join('Library', 'Keychains', 'login.keychain-db')));
    assert.equal(prepCalls.length, 1);
    assert.match(prepCalls[0].input, /create-keychain -p "[^"]+" ".*login\.keychain-db"/);
    assert.match(prepCalls[0].input, /set-keychain-settings ".*login\.keychain-db"/);
    assert.equal(/list-keychains|default-keychain|delete-keychain/.test(prepCalls[0].input), false);

    // Non-darwin platforms skip keychain creation cleanly
    const linuxPrep = await prepareIsolatedKeychain(tmpRoot, { platform: 'linux' });
    assert.deepEqual(linuxPrep, { ok: true, skipped: true, strategy: 'file-token-storage' });

    const securityCalls = [];
    const createdHomes = [];
    const payload = JSON.stringify({
      token: { access_token: 'MOCK_AT_UNI', refresh_token: 'UNIFIED_REFRESH_TOKEN' },
      auth_method: 'oauth',
      unified: true,
      id_token_email: 'unified-user@example.com'
    });
    const expectedEncoded = `go-keyring-base64:${Buffer.from(payload, 'utf8').toString('base64')}`;

    const runner = createIsolatedAgyLoginRunner({
      agyBin: '/mock/bin/agy',
      securityBin: '/mock/bin/security',
      skipBinaryCheck: true,
      tmpDir: tmpRoot,
      platform: 'darwin',
      baseEnv: { PATH: '/usr/bin' },
      spawn(bin, args, opts) {
        assert.equal(bin, '/mock/bin/agy');
        assert.deepEqual(args, ['login']);
        assert.equal(opts.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
        createdHomes.push(opts.env.HOME);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        setTimeout(() => {
          const cliDir = path.join(opts.env.HOME, '.gemini', 'antigravity-cli');
          fs.mkdirSync(cliDir, { recursive: true });
          fs.writeFileSync(path.join(cliDir, 'antigravity-oauth-token-unified'), payload, 'utf8');
          child.emit('close', 0);
        }, 5);
        return child;
      },
      securitySpawn(bin, args, opts) {
        const child = new EventEmitter();
        const { PassThrough } = require('node:stream');
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        let input = '';
        child.stdin.on('data', (c) => { input += String(c); });
        child.stdin.on('end', () => {
          securityCalls.push({ bin, args, envHome: opts?.env?.HOME, input });
          child.stdout.end();
          child.stderr.end();
          child.emit('close', 0);
        });
        return child;
      }
    });

    const res = await runner.run();
    assert.equal(res.ok, true);
    assert.equal(res.identity.email, 'unified-user@example.com');
    assert.equal(res.secret, expectedEncoded);
    assert.equal(securityCalls.length, 1, 'CLI isolated login should only pre-create the throwaway login.keychain-db');
    assert.match(securityCalls[0].input, /create-keychain/);
    assert.match(securityCalls[0].input, /set-keychain-settings/);
    assert.equal(/list-keychains|default-keychain|delete-keychain/.test(securityCalls[0].input), false);
    assert.equal(fs.existsSync(createdHomes[0]), false, 'isolatedHome must be cleaned up');

    // GUI isolated runner also pre-creates throwaway login.keychain-db + passes --use-mock-keychain + AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
    const guiSecurityCalls = [];
    const guiRunner = createIsolatedGuiLoginRunner({
      appPath: '/Applications/Antigravity.app',
      securityBin: '/mock/bin/security',
      skipBinaryCheck: true,
      tmpDir: tmpRoot,
      pollIntervalMs: 15,
      stabilityMs: 25,
      platform: 'darwin',
      baseEnv: { PATH: '/usr/bin' },
      spawn(_bin, args, opts) {
        assert.ok(args.includes('--use-mock-keychain'));
        assert.equal(opts.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.killed = false;
        child.kill = () => {
          child.killed = true;
          setImmediate(() => child.emit('close', 0));
        };
        setTimeout(() => {
          const cliDir = path.join(opts.env.HOME, '.gemini', 'antigravity-cli');
          const appSupportDir = path.join(opts.env.HOME, 'Library', 'Application Support', 'Antigravity');
          fs.mkdirSync(cliDir, { recursive: true });
          fs.mkdirSync(appSupportDir, { recursive: true });
          fs.writeFileSync(path.join(cliDir, 'antigravity-oauth-token-unified'), payload, 'utf8');
          fs.writeFileSync(path.join(appSupportDir, 'credential-user-scope'), 'scope_file_mode_123');
        }, 15);
        return child;
      },
      securitySpawn(bin, args) {
        const child = new EventEmitter();
        const { PassThrough } = require('node:stream');
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        let input = '';
        child.stdin.on('data', (c) => { input += String(c); });
        child.stdin.on('end', () => {
          guiSecurityCalls.push({ bin, args, input });
          child.stdout.end();
          child.stderr.end();
          child.emit('close', 0);
        });
        return child;
      }
    });

    const guiRes = await guiRunner.run();
    assert.equal(guiRes.ok, true);
    assert.equal(guiRes.identity.email, 'unified-user@example.com');
    assert.equal(guiRes.snapshot.keychainUnifiedSecret, expectedEncoded);
    assert.equal(guiRes.snapshot.files.credentialUserScope, 'scope_file_mode_123');
    assert.ok(guiSecurityCalls.some((c) => /create-keychain/.test(c.input) && /set-keychain-settings/.test(c.input)));
    for (const call of guiSecurityCalls) {
      assert.equal(/list-keychains|default-keychain|delete-keychain/.test(call.input), false);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('createIsolatedGuiLoginRunner escalates to SIGKILL on timeout when child ignores SIGTERM before cleaning isolatedHome', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-iso-gui-sigkill-'));
  try {
    const signals = [];
    let homeAtSigkill = false;
    let isolatedHome = null;

    const runner = createIsolatedGuiLoginRunner({
      appPath: '/Applications/Antigravity.app',
      skipBinaryCheck: true,
      tmpDir: tmpRoot,
      timeoutMs: 25,
      pollIntervalMs: 10,
      killGraceMs: 30,
      platform: 'linux',
      spawn(_bin, _args, opts) {
        isolatedHome = opts.env.HOME;
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.killed = false;
        child.kill = (sig) => {
          signals.push(sig);
          if (sig === 'SIGKILL') {
            homeAtSigkill = fs.existsSync(isolatedHome);
            child.killed = true;
            setImmediate(() => child.emit('close', null));
          }
          // Intentionally ignore SIGTERM to simulate a blocked GUI process
        };
        return child;
      }
    });

    const res = await runner.run();
    assert.equal(res.ok, false);
    assert.equal(res.code, 'ADD_ACCOUNT_TIMEOUT');
    assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(homeAtSigkill, true, 'isolatedHome must remain intact until child actually exits');
    assert.equal(fs.existsSync(isolatedHome), false, 'isolatedHome must be removed after child exits');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
