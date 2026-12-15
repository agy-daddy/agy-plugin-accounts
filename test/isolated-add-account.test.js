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
  createIsolatedAgyLoginRunner
} = require('../src/isolated-agy-login');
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
    ['NO_ACTIVE_ADD_ACCOUNT', {}]
  ];
  for (const [code, params] of codes) {
    for (const locale of ['zh-CN', 'en']) {
      const msg = formatErrorCode(locale, code, params);
      assert.ok(msg && !msg.includes('{'), `Localized error ${code} (${locale}) must format cleanly: ${msg}`);
    }
  }
});
