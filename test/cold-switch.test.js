'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAccountSwitcher, isAgyCliProcess } = require('../src/account-switcher');
const { runColdSwitch, buildCleanLaunchEnv } = require('../src/cold-switch-helper');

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
    failNextRestore: false,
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
    async backupOfficialToVault({ slotId, expectedEmail }) {
      if (!map.has(officialKey)) return { ok: false, code: 'KEYCHAIN_ITEM_NOT_FOUND' };
      const raw = map.get(officialKey);
      const parsed = JSON.parse(raw);
      if (expectedEmail && parsed.email !== expectedEmail.toLowerCase()) {
        return { ok: false, code: 'IDENTITY_MISMATCH', error: 'Identity mismatch' };
      }
      map.set(`vault/${slotId}`, raw);
      return { ok: true, slotId, identity: { email: parsed.email } };
    },
    async restoreVaultToOfficial({ slotId }) {
      if (this.failNextRestore) {
        this.failNextRestore = false;
        return { ok: false, code: 'KEYCHAIN_WRITE_FAILED', error: 'Simulated write failure' };
      }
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

test('isAgyCliProcess distinguishes agy CLI from Antigravity.app and agy-daddy-host', () => {
  assert.equal(isAgyCliProcess({ pid: 10, comm: 'agy', args: 'agy chat' }), true);
  assert.equal(isAgyCliProcess({ pid: 11, comm: 'node', args: '/usr/local/bin/agy run' }), true);
  assert.equal(
    isAgyCliProcess({ pid: 12, comm: 'Antigravity', args: '/Applications/Antigravity.app/Contents/MacOS/Antigravity' }),
    false
  );
  assert.equal(isAgyCliProcess({ pid: 13, comm: 'node', args: 'agy-daddy-host/src/core/daemon.js' }), false);
});

test('accountSwitcher guards zero plaintext on disk, CLI process, identity mismatch, SSH, and two-step delete', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acc-test-'));
  try {
    const storage = createMemoryStorage(tmpDir);
    const kc = createMockKeychain({
      'gemini/antigravity': JSON.stringify({ email: 'alice@example.com', refresh_token: 'SECRET_ALICE_TOKEN' })
    });
    let session = { email: 'alice@example.com', tier: 'pro', isRemoteSsh: false };
    let procs = [];
    const spawnedJobs = [];

    const switcher = createAccountSwitcher({
      storage,
      keychain: kc,
      homeDir: tmpDir,
      listProcesses: () => procs,
      getSessionInfo: async () => session,
      getSettings: () => ({ requireCliCheck: true, verifyIdentityBeforeBackup: true }),
      spawnHelper: (jobFile) => {
        spawnedJobs.push(JSON.parse(fs.readFileSync(jobFile, 'utf8')));
        return { spawned: true, pid: 9999 };
      }
    });

    // Save Alice
    const saveRes = await switcher.saveCurrentAccount({ label: 'Work Alice' });
    assert.equal(saveRes.ok, true);
    for (const [, raw] of storage.dumpRaw()) {
      assert.equal(raw.includes('SECRET_ALICE_TOKEN'), false, 'Token must never be written to storage');
    }

    // Identity mismatch when session says Bob while keychain has Alice
    session = { email: 'bob@example.com', tier: 'pro', isRemoteSsh: false };
    const mismatchRes = await switcher.saveCurrentAccount({});
    assert.equal(mismatchRes.ok, false);
    assert.equal(mismatchRes.code, 'IDENTITY_MISMATCH');

    // Restore session to Alice, test CLI process block on switchAccount
    session = { email: 'alice@example.com', tier: 'pro', isRemoteSsh: false };
    procs = [{ pid: 4242, comm: 'agy', args: 'agy chat' }];
    const cliBlocked = await switcher.switchAccount({ accountId: saveRes.account.id, confirm: true });
    assert.equal(cliBlocked.ok, false);
    assert.equal(cliBlocked.code, 'ACTIVE_CLI_PROCESS');

    // Clear CLI proc, switchAccount (CLI pool) restores official slot directly without spawning cold-switch helper
    procs = [];
    const switchRes = await switcher.switchAccount({ accountId: saveRes.account.id, confirm: true });
    assert.equal(switchRes.ok, true);
    assert.equal(switchRes.mode, 'cli-switch');
    assert.equal(spawnedJobs.length, 0);
    assert.ok(kc._map.has(`vault/${saveRes.account.slotId}`));

    // SSH guard
    session = { email: 'alice@example.com', isRemoteSsh: true };
    const sshRes = await switcher.switchAccount({ accountId: saveRes.account.id, confirm: true });
    assert.equal(sshRes.ok, false);
    assert.equal(sshRes.code, 'SSH_UNSUPPORTED');

    // Two-step delete guard
    session = { email: 'alice@example.com', isRemoteSsh: false };
    const delNoConfirm = await switcher.deleteAccount({ accountId: saveRes.account.id, confirm: false });
    assert.equal(delNoConfirm.ok, false);
    assert.equal(delNoConfirm.code, 'CONFIRM_REQUIRED');

    const delOk = await switcher.deleteAccount({ accountId: saveRes.account.id, confirm: true });
    assert.equal(delOk.ok, true);
    assert.equal(kc._map.has(`vault/${saveRes.account.slotId}`), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runColdSwitch stops processes, cleans locks/residues, preserves installation_id & conversations, and rolls back on swap failure', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cold-test-'));
  try {
    const appSupportDir = path.join(tmpDir, 'AppSupport');
    const geminiDir = path.join(tmpDir, 'gemini');
    const onboardingDir = path.join(tmpDir, 'onboarding');
    const resultFile = path.join(tmpDir, 'last-switch.json');

    fs.mkdirSync(path.join(appSupportDir, 'User', 'globalStorage'), { recursive: true });
    fs.mkdirSync(path.join(geminiDir, 'antigravity', 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(appSupportDir, 'SingletonLock'), 'lock');
    fs.writeFileSync(path.join(appSupportDir, 'installation_id'), 'keep-me-123');
    fs.writeFileSync(path.join(geminiDir, 'antigravity', 'credential-user-scope'), 'stale');
    fs.writeFileSync(path.join(geminiDir, 'jetski-standalone-oauth-token'), 'stale-token');
    fs.writeFileSync(path.join(geminiDir, 'antigravity', 'conversations', 'conv1.json'), '{}');
    fs.writeFileSync(
      path.join(appSupportDir, 'User', 'globalStorage', 'onboarding-state.json'),
      JSON.stringify({ onboardingCompleted: true, secretLeakShouldBeStripped: 'nope' })
    );

    const kc = createMockKeychain({
      'gemini/antigravity': JSON.stringify({ email: 'alice@example.com', refresh_token: 'RT_ALICE' }),
      'vault/slot_alice': JSON.stringify({ email: 'alice@example.com', refresh_token: 'RT_ALICE' }),
      'vault/slot_bob': JSON.stringify({ email: 'bob@example.com', refresh_token: 'RT_BOB' })
    });

    let running = [
      { pid: 5001, comm: 'Antigravity', args: '/Applications/Antigravity.app/Contents/MacOS/Antigravity' },
      { pid: 5002, comm: 'language_server', args: '/Applications/Antigravity.app/Contents/Resources/language_server' }
    ];
    const killed = [];
    let relaunchedEnv = null;

    const okRes = await runColdSwitch(
      {
        mode: 'switch',
        fromAccountId: 'acc_alice',
        fromSlotId: 'slot_alice',
        toAccountId: 'acc_bob',
        toSlotId: 'slot_bob',
        homeDir: tmpDir,
        appSupportDir,
        geminiDir,
        onboardingDir,
        resultFile,
        launcherCommand: 'agy-daddy',
        timeoutMs: 2000,
        pollMs: 10
      },
      {
        keychain: kc,
        listProcesses: () => running,
        killProcess: (pid, sig) => {
          killed.push({ pid, sig });
          running = running.filter((p) => p.pid !== pid);
        },
        sleep: async () => {},
        env: { PATH: '/usr/bin', NODE_OPTIONS: '--inspect', ELECTRON_RUN_AS_NODE: '1', DYLD_INSERT_LIBRARIES: '/bad' },
        relaunch: ({ cleanEnv }) => {
          relaunchedEnv = cleanEnv;
          return { ok: true, method: 'launcher' };
        }
      }
    );

    assert.equal(okRes.ok, true);
    assert.equal(killed.length, 2);
    assert.equal(fs.existsSync(path.join(appSupportDir, 'SingletonLock')), false);
    assert.equal(fs.existsSync(path.join(geminiDir, 'antigravity', 'credential-user-scope')), false);
    assert.equal(fs.existsSync(path.join(geminiDir, 'jetski-standalone-oauth-token')), false);
    assert.equal(fs.readFileSync(path.join(appSupportDir, 'installation_id'), 'utf8'), 'keep-me-123');
    assert.equal(fs.existsSync(path.join(geminiDir, 'antigravity', 'conversations', 'conv1.json')), true);

    // Onboarding backup stripped non-allowed keys
    const savedOnb = JSON.parse(fs.readFileSync(path.join(onboardingDir, 'acc_alice.json'), 'utf8'));
    assert.deepEqual(savedOnb, { onboardingCompleted: true });

    // Clean env stripped dangerous NODE_/ELECTRON_/DYLD_ vars
    assert.equal(relaunchedEnv.NODE_OPTIONS, undefined);
    assert.equal(relaunchedEnv.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(relaunchedEnv.DYLD_INSERT_LIBRARIES, undefined);
    assert.equal(relaunchedEnv.PATH, '/usr/bin');

    // Test rollback on swap failure
    kc.failNextRestore = true;
    const failRes = await runColdSwitch(
      {
        mode: 'switch',
        fromAccountId: 'acc_bob',
        fromSlotId: 'slot_bob',
        toAccountId: 'acc_alice',
        toSlotId: 'slot_alice',
        homeDir: tmpDir,
        appSupportDir,
        geminiDir,
        onboardingDir,
        resultFile,
        timeoutMs: 1000,
        pollMs: 10
      },
      {
        keychain: kc,
        listProcesses: () => [],
        killProcess: () => {},
        relaunch: () => ({ ok: true })
      }
    );
    assert.equal(failRes.ok, false);
    assert.equal(failRes.rolledBack, true);
    assert.equal(buildCleanLaunchEnv({ NODE_ENV: 'prod', NODE_OPTIONS: '--x' }).NODE_OPTIONS, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
