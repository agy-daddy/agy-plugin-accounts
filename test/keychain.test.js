'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createKeychainAdapter } = require('../src/keychain');
const {
  validateKeychainToken,
  formatInteractiveArg,
  encodeHexSecret,
  extractEmbeddedIdentity,
  isPrintableAscii,
  decodeSecurityPasswordOutput,
  classifySecurityFailure,
  parseChunkManifest,
  parseDumpKeychainSlots
} = require('../src/keychain/macos');

function createMockSecuritySpawn(store = new Map(), { maxLineLength = Infinity } = {}) {
  const invocations = [];
  const spawn = (bin, args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};

    let input = '';
    child.stdin.on('data', (chunk) => {
      input += String(chunk);
    });
    child.stdin.on('end', () => {
      invocations.push({ bin, args, input });
      const line = input.trim().split('\n')[0] || '';
      if (line.length > maxLineLength) {
        child.stdout.end();
        child.stderr.end('security: unknown command\n');
        child.emit('close', 1);
        return;
      }
      const serviceMatch = line.match(/-s\s+"((?:\\.|[^"])*)"/);
      const accountMatch = line.match(/-a\s+"((?:\\.|[^"])*)"/);
      const hexMatch = line.match(/-X\s+([0-9a-fA-F]+)/);
      const labelMatch = line.match(/-l\s+"((?:\\.|[^"])*)"/);
      const unescape = (s) => s.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      const service = serviceMatch ? unescape(serviceMatch[1]) : '';
      const account = accountMatch ? unescape(accountMatch[1]) : '';
      const key = `${service}\0${account}`;

      if (line.startsWith('default-keychain')) {
        child.stdout.end('    "/Users/test/Library/Keychains/login.keychain-db"\n');
        child.stderr.end();
        child.emit('close', 0);
        return;
      }

      if (line.startsWith('find-generic-password')) {
        if (!store.has(key)) {
          child.stderr.end('security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n');
          child.stdout.end();
          child.emit('close', 44);
          return;
        }
        const entry = store.get(key);
        if (/\s-w(?:\s|$)/.test(line)) {
          child.stdout.end(`${entry.secret}\n`);
        } else {
          child.stdout.end(`keychain: "login.keychain-db"\nattributes:\n    "labl"<blob>="${entry.label || ''}"\n`);
        }
        child.stderr.end();
        child.emit('close', 0);
        return;
      }

      if (line.startsWith('add-generic-password')) {
        const secret = hexMatch ? Buffer.from(hexMatch[1], 'hex').toString('utf8') : '';
        store.set(key, {
          secret,
          label: labelMatch ? unescape(labelMatch[1]) : ''
        });
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0);
        return;
      }

      if (line.startsWith('delete-generic-password')) {
        if (!store.has(key)) {
          child.stderr.end('security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n');
          child.stdout.end();
          child.emit('close', 44);
          return;
        }
        store.delete(key);
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0);
        return;
      }

      child.emit('close', 1);
    });

    return child;
  };
  return { spawn, invocations, store };
}

test('keychain argument validation and stdin-only hex transfer', () => {
  assert.throws(() => validateKeychainToken('', 'slotId'));
  assert.throws(() => validateKeychainToken('bad\nline', 'slotId'));
  assert.throws(() => validateKeychainToken('bad\0null', 'slotId'));
  assert.equal(formatInteractiveArg('a"b\\c'), '"a\\"b\\\\c"');

  const payload = JSON.stringify({ email: 'alice@example.com', refresh_token: 'rt_secret_123' });
  const hex = encodeHexSecret(payload);
  assert.equal(Buffer.from(hex, 'hex').toString('utf8'), payload);
});

test('extractEmbeddedIdentity parses JSON and JWT without exposing tokens', () => {
  const jwtPayload = Buffer.from(JSON.stringify({ email: 'Bob@Example.com', sub: 'sub_1' })).toString('base64url');
  const idToken = `header.${jwtPayload}.sig`;
  const id = extractEmbeddedIdentity(JSON.stringify({ id_token: idToken, refresh_token: 'secret_rt' }));
  assert.deepEqual(id, { email: 'bob@example.com', sub: 'sub_1' });
  assert.equal(Object.keys(id).includes('refresh_token'), false);
});

test('extractEmbeddedIdentity unpacks go-keyring-base64: prefix in memory without exposing tokens', () => {
  const jsonSecret = JSON.stringify({
    email: 'Carol@Example.com',
    sub: 'sub_carol',
    refresh_token: 'rt_secret_carol'
  });
  const prefixedJson = `go-keyring-base64:${Buffer.from(jsonSecret, 'utf8').toString('base64')}`;
  const idFromJson = extractEmbeddedIdentity(prefixedJson);
  assert.deepEqual(idFromJson, { email: 'carol@example.com', sub: 'sub_carol' });
  assert.equal(Object.keys(idFromJson).includes('refresh_token'), false);

  const jwtPayload = Buffer.from(JSON.stringify({ email: 'Dave@Example.com', sub: 'sub_dave' })).toString('base64url');
  const prefixedJwt = `go-keyring-base64:${Buffer.from(`h.${jwtPayload}.s`, 'utf8').toString('base64')}`;
  assert.deepEqual(extractEmbeddedIdentity(prefixedJwt), { email: 'dave@example.com', sub: 'sub_dave' });

  assert.deepEqual(extractEmbeddedIdentity('go-keyring-base64:'), { email: null, sub: null });
  assert.deepEqual(extractEmbeddedIdentity('go-keyring-base64:!!!invalid!!!'), { email: null, sub: null });

  const agyUnifiedPayload = `go-keyring-base64:${Buffer.from(JSON.stringify({
    token: { access_token: 'mock_at', refresh_token: 'mock_rt' },
    auth_method: 'oauth',
    unified: true,
    id_token_email: 'User@Example.com'
  }), 'utf8').toString('base64')}`;
  assert.deepEqual(extractEmbeddedIdentity(agyUnifiedPayload), { email: 'user@example.com', sub: null });
});

test('macOS keychain adapter probes without -w, guards identity mismatch, and never puts secrets in argv', async () => {
  const secretPayload = JSON.stringify({ email: 'alice@example.com', refresh_token: 'rt_alice_super_secret' });
  const store = new Map([
    ['gemini\0antigravity', { secret: secretPayload, label: 'antigravity' }]
  ]);
  const mock = createMockSecuritySpawn(store);
  const kc = createKeychainAdapter({ platform: 'darwin', spawn: mock.spawn });

  const probe = await kc.probeOfficialSlot();
  assert.equal(probe.exists, true);
  assert.equal(mock.invocations[0].args.includes('-w'), false);
  assert.equal(mock.invocations[0].input.includes(' -w'), false);

  // Identity mismatch must be blocked
  const mismatch = await kc.backupOfficialToVault({
    slotId: 'slot_bob',
    expectedEmail: 'bob@example.com'
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'IDENTITY_MISMATCH');

  // Matching identity succeeds via stdin -X hex
  const okBackup = await kc.backupOfficialToVault({
    slotId: 'slot_alice',
    expectedEmail: 'alice@example.com',
    label: 'Alice'
  });
  assert.equal(okBackup.ok, true);
  assert.equal(store.get('agy-daddy-accounts\0slot_alice')?.secret, secretPayload);
  for (const inv of mock.invocations) {
    assert.deepEqual(inv.args, ['-i']);
    assert.equal(inv.args.join(' ').includes('rt_alice_super_secret'), false);
    assert.equal(inv.input.includes('rt_alice_super_secret'), false);
  }
});

test('non-darwin platforms explicitly report unsupported without plaintext fallback', async () => {
  for (const platform of ['win32', 'linux']) {
    const kc = createKeychainAdapter({ platform });
    assert.equal(kc.supported, false);
    const res = await kc.backupOfficialToVault({ slotId: 'slot_1' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'KEYCHAIN_UNSUPPORTED_PLATFORM');
  }
});

test('macOS keychain adapter transparently gzips and chunks large GUI payloads under 4096-byte security -i limit', async () => {
  const store = new Map();
  const mock = createMockSecuritySpawn(store, { maxLineLength: 4096 });
  const kc = createKeychainAdapter({ platform: 'darwin', spawn: mock.spawn });

  // Build a ~12KB pseudo-random-like JSON payload so gzip output spans multiple chunks
  let seed = 1337;
  const randHex = (len) => {
    let out = '';
    for (let i = 0; i < len; i += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      out += ((seed >>> 24) & 0xf).toString(16);
    }
    return out;
  };
  const largePayload = JSON.stringify({
    version: 1,
    kind: 'antigravity-gui-snapshot',
    entries: {
      'antigravityUnifiedStateSync.oauthToken': `secret_gui_tok_${randHex(6000)}`,
      'antigravityAuthStatus': JSON.stringify({ email: 'alice@example.com', note: '中文测试', blob: randHex(6000) })
    }
  });
  assert.ok(Buffer.byteLength(largePayload, 'utf8') > 12000);

  const wRes = await kc.writeGuiVaultSlot({
    slotId: 'slot_gui_large',
    secret: largePayload,
    label: 'Alice GUI'
  });
  assert.equal(wRes.ok, true);

  for (const inv of mock.invocations) {
    assert.deepEqual(inv.args, ['-i']);
    assert.ok(inv.input.trim().split('\n')[0].length <= 4096);
    assert.equal(inv.input.includes('secret_gui_tok_'), false);
  }

  const chunkKeysBefore = [...store.keys()].filter((k) => k.includes('#chunk:'));
  assert.ok(chunkKeysBefore.length >= 2, `expected multiple chunks, got ${chunkKeysBefore.length}`);

  const rRes = await kc.readGuiVaultSlot({ slotId: 'slot_gui_large' });
  assert.equal(rRes.ok, true);
  assert.equal(rRes.secret, largePayload);

  // Overwriting with a small payload must remove stale chunks
  const smallPayload = JSON.stringify({ email: 'alice@example.com', small: true });
  const wSmall = await kc.writeGuiVaultSlot({
    slotId: 'slot_gui_large',
    secret: smallPayload,
    label: 'Alice GUI'
  });
  assert.equal(wSmall.ok, true);
  assert.equal([...store.keys()].filter((k) => k.includes('#chunk:')).length, 0);
  const rSmall = await kc.readGuiVaultSlot({ slotId: 'slot_gui_large' });
  assert.equal(rSmall.ok, true);
  assert.equal(rSmall.secret, smallPayload);

  // Write large again, verify missing chunk and delete cleanup
  assert.equal((await kc.writeGuiVaultSlot({ slotId: 'slot_gui_large', secret: largePayload, label: 'Alice GUI' })).ok, true);
  const firstChunkKey = [...store.keys()].find((k) => k.includes('#chunk:0'));
  assert.ok(firstChunkKey);
  const savedChunk = store.get(firstChunkKey);

  // Corrupt checksum path
  store.set(firstChunkKey, { ...savedChunk, secret: 'AAAA' });
  const corruptRes = await kc.readGuiVaultSlot({ slotId: 'slot_gui_large' });
  assert.equal(corruptRes.ok, false);
  assert.equal(corruptRes.code, 'KEYCHAIN_CHUNK_CORRUPT');

  // Missing chunk path
  store.delete(firstChunkKey);
  const missingRes = await kc.readGuiVaultSlot({ slotId: 'slot_gui_large' });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.code, 'KEYCHAIN_CHUNK_READ_FAILED');

  // Restore chunk then delete slot and confirm all chunks are removed
  store.set(firstChunkKey, savedChunk);
  const delRes = await kc.deleteGuiVaultSlot({ slotId: 'slot_gui_large' });
  assert.equal(delRes.ok, true);
  assert.equal([...store.keys()].filter((k) => k.includes('slot_gui_large')).length, 0);
});

test('small non-ASCII UTF-8 and newline GUI payloads stay ASCII-chunked and round-trip cleanly', async () => {
  const store = new Map();
  const mock = createMockSecuritySpawn(store, { maxLineLength: 4096 });
  const kc = createKeychainAdapter({ platform: 'darwin', spawn: mock.spawn });

  const payload = '{"email":"alice@example.com","name":"张三"}\nline2';
  assert.equal(isPrintableAscii(payload), false);

  const w = await kc.writeGuiVaultSlot({ slotId: 'slot_utf8', secret: payload, label: '张三' });
  assert.equal(w.ok, true);

  const storedManifest = store.get('agy-daddy-accounts-gui\0slot_utf8')?.secret || '';
  assert.ok(parseChunkManifest(storedManifest), 'non-ASCII vault payload must use pure-ASCII chunk envelope');

  const r = await kc.readGuiVaultSlot({ slotId: 'slot_utf8' });
  assert.equal(r.ok, true);
  assert.equal(r.secret, payload);
});

test('decodeSecurityPasswordOutput decodes macOS hex-escaped UTF-8 without touching plain strings', () => {
  const utf8Json = JSON.stringify({ email: 'a@b.com', name: '李四' });
  const hexEncoded = Buffer.from(utf8Json, 'utf8').toString('hex');
  assert.equal(decodeSecurityPasswordOutput(hexEncoded), utf8Json);
  assert.equal(decodeSecurityPasswordOutput('plain-ascii-token-1234'), 'plain-ascii-token-1234');
  assert.equal(decodeSecurityPasswordOutput('abcdef0123456789'), 'abcdef0123456789');
});

test('classifySecurityFailure, auto-unlock retry, cancel, and probeUnlockCapabilities behave consistently', async () => {
  assert.equal(classifySecurityFailure({ code: 36, stderr: 'User interaction is not allowed.' }), 'KEYCHAIN_LOCKED');
  assert.equal(classifySecurityFailure({ code: 1, stderr: 'A default keychain could not be found.' }), 'KEYCHAIN_NO_DEFAULT');
  assert.equal(classifySecurityFailure({ code: 44, stderr: 'The specified item could not be found.' }), 'KEYCHAIN_ITEM_NOT_FOUND');

  // Auto-unlock retry succeeds once after KEYCHAIN_LOCKED
  let locked = true;
  let unlockCalls = 0;
  const store = new Map([['agy-daddy-accounts\0slot_locked', { secret: 'tok_after_unlock', label: 'L' }]]);
  const baseMock = createMockSecuritySpawn(store);
  const lockingSpawn = (bin, args) => {
    if (locked) {
      locked = false;
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      child.stdin.on('data', () => {});
      child.stdin.on('end', () => {
        child.stdout.end();
        child.stderr.end('security: SecKeychainSearchCopyNext: User interaction is not allowed.\n');
        child.emit('close', 36);
      });
      return child;
    }
    return baseMock.spawn(bin, args);
  };
  const kc = createKeychainAdapter({
    platform: 'darwin',
    spawn: lockingSpawn,
    unlockHandler: async () => {
      unlockCalls += 1;
      return { ok: true, method: 'biometrics+keychain' };
    }
  });
  const readRes = await kc.readGuiVaultSlot({ slotId: 'slot_locked' }).catch(() => null);
  assert.equal(unlockCalls, 1);
  // slot_locked is in CLI service, so probe returns not found after unlock succeeds (not KEYCHAIN_LOCKED)
  assert.equal(readRes?.code, 'KEYCHAIN_ITEM_NOT_FOUND');

  // Cancelled unlock returns KEYCHAIN_AUTH_CANCELLED
  const kcCancel = createKeychainAdapter({
    platform: 'darwin',
    spawn: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      child.stdin.on('data', () => {});
      child.stdin.on('end', () => {
        child.stdout.end();
        child.stderr.end('security: User interaction is not allowed.\n');
        child.emit('close', 36);
      });
      return child;
    },
    unlockHandler: async () => ({ ok: false, code: 'KEYCHAIN_AUTH_CANCELLED', method: 'biometrics' })
  });
  const cancelRes = await kcCancel.writeGuiVaultSlot({ slotId: 'slot_c', secret: 'abc', label: 'C' });
  assert.equal(cancelRes.ok, false);
  assert.equal(cancelRes.code, 'KEYCHAIN_AUTH_CANCELLED');

  // probeUnlockCapabilities parses bioutil and degrades cleanly over SSH
  const kcProbe = createKeychainAdapter({
    platform: 'darwin',
    env: { PATH: '/usr/bin:/bin' },
    fs: { existsSync: () => true },
    spawnSync: () => ({ status: 0, stdout: 'Effective biometrics for unlock: 1\n' }),
    spawn: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      child.stdin.on('data', () => {});
      child.stdin.on('end', () => {
        child.stdout.end('    "/Users/test/Library/Keychains/login.keychain-db"\n');
        child.stderr.end();
        child.emit('close', 0);
      });
      return child;
    }
  });
  const caps = await kcProbe.probeUnlockCapabilities();
  assert.equal(caps.touchIdConfigured, true);
  assert.equal(caps.touchIdPromptSupported, true);
  assert.equal(caps.interactiveAvailable, true);
  assert.equal(caps.defaultKeychainPath, '/Users/test/Library/Keychains/login.keychain-db');
  assert.equal(caps.biometricDirectKeychainUnlock, false);

  const kcSsh = createKeychainAdapter({
    platform: 'darwin',
    env: { SSH_CONNECTION: '1.2.3.4 22 5.6.7.8 22' },
    fs: { existsSync: () => true },
    spawnSync: () => ({ status: 0, stdout: 'Effective biometrics for unlock: 1\n' }),
    spawn: baseMock.spawn
  });
  const sshCaps = await kcSsh.probeUnlockCapabilities();
  assert.equal(sshCaps.interactiveAvailable, false);
  assert.equal(sshCaps.touchIdPromptSupported, false);
  assert.equal(sshCaps.guiPasswordPromptSupported, false);
});

test('probeOfficialSlot distinguishes KEYCHAIN_NO_DEFAULT from missing credential', async () => {
  const spawnWithNoDefault = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    let input = '';
    child.stdin.on('data', (c) => { input += String(c); });
    child.stdin.on('end', () => {
      if (input.startsWith('default-keychain')) {
        child.stdout.end();
        child.stderr.end('security: SecKeychainCopyDefault: A default keychain could not be found.\n');
        child.emit('close', 1);
        return;
      }
      child.stdout.end();
      child.stderr.end('security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n');
      child.emit('close', 44);
    });
    return child;
  };
  const kcMissingDefault = createKeychainAdapter({ platform: 'darwin', spawn: spawnWithNoDefault });
  const probeNoDefault = await kcMissingDefault.probeOfficialSlot();
  assert.equal(probeNoDefault.exists, false);
  assert.equal(probeNoDefault.code, 'KEYCHAIN_NO_DEFAULT');

  const mockNormal = createMockSecuritySpawn(new Map());
  const kcNormal = createKeychainAdapter({ platform: 'darwin', spawn: mockNormal.spawn });
  const probeMissing = await kcNormal.probeOfficialSlot();
  assert.equal(probeMissing.exists, false);
  assert.equal(probeMissing.code, undefined);
});

test('writeGuiVaultSlot short-circuits on missing default keychain, skips identical chunk rewrites, and serializes concurrent writes', async () => {
  // 1. Short-circuit before add-generic-password when default-keychain is missing
  let addCalls = 0;
  const spawnNoDefault = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    let input = '';
    child.stdin.on('data', (c) => { input += String(c); });
    child.stdin.on('end', () => {
      if (input.startsWith('add-generic-password')) addCalls += 1;
      child.stdout.end();
      child.stderr.end('security: SecKeychainCopyDefault: A default keychain could not be found.\n');
      child.emit('close', 1);
    });
    return child;
  };
  const kcNoDef = createKeychainAdapter({ platform: 'darwin', spawn: spawnNoDefault });
  const noDefRes = await kcNoDef.writeGuiVaultSlot({ slotId: 'slot_nodef', secret: 'abc', label: 'N' });
  assert.equal(noDefRes.ok, false);
  assert.equal(noDefRes.code, 'KEYCHAIN_NO_DEFAULT');
  assert.equal(addCalls, 0);

  // 2. Skip identical large chunked rewrite when sha256 matches and chunks exist
  const store = new Map();
  const mock = createMockSecuritySpawn(store, { maxLineLength: 4096 });
  const kc = createKeychainAdapter({ platform: 'darwin', spawn: mock.spawn });
  let seed = 42;
  const randHex = (len) => {
    let out = '';
    for (let i = 0; i < len; i += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      out += ((seed >>> 24) & 0xf).toString(16);
    }
    return out;
  };
  const largePayload = JSON.stringify({ version: 2, blob: randHex(8000) });
  const firstWrite = await kc.writeGuiVaultSlot({ slotId: 'slot_skip', secret: largePayload, label: 'S' });
  assert.equal(firstWrite.ok, true);
  const writesAfterFirst = mock.invocations.filter((i) => i.input.startsWith('add-generic-password')).length;
  assert.ok(writesAfterFirst >= 2);

  const secondWrite = await kc.writeGuiVaultSlot({ slotId: 'slot_skip', secret: largePayload, label: 'S' });
  assert.equal(secondWrite.ok, true);
  assert.equal(secondWrite.skipped, true);
  const writesAfterSecond = mock.invocations.filter((i) => i.input.startsWith('add-generic-password')).length;
  assert.equal(writesAfterSecond, writesAfterFirst);

  // 3. Concurrent writes execute strictly sequentially without overlap
  let activeWrites = 0;
  let maxConcurrentWrites = 0;
  const baseMock = createMockSecuritySpawn(new Map());
  const trackingSpawn = (bin, args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    let input = '';
    child.stdin.on('data', (c) => { input += String(c); });
    child.stdin.on('end', () => {
      const isAdd = input.startsWith('add-generic-password');
      if (isAdd) {
        activeWrites += 1;
        if (activeWrites > maxConcurrentWrites) maxConcurrentWrites = activeWrites;
      }
      setTimeout(() => {
        if (isAdd) activeWrites -= 1;
        if (input.startsWith('default-keychain')) {
          child.stdout.end('    "/Users/test/Library/Keychains/login.keychain-db"\n');
          child.stderr.end();
          child.emit('close', 0);
        } else if (input.startsWith('find-generic-password')) {
          child.stdout.end();
          child.stderr.end('could not be found');
          child.emit('close', 44);
        } else {
          child.stdout.end();
          child.stderr.end();
          child.emit('close', 0);
        }
      }, isAdd ? 10 : 1);
    });
    return child;
  };
  void baseMock;
  const kcSerial = createKeychainAdapter({ platform: 'darwin', spawn: trackingSpawn });
  const results = await Promise.all([
    kcSerial.writeGuiVaultSlot({ slotId: 'slot_s1', secret: 'val_1', label: '1' }),
    kcSerial.writeGuiVaultSlot({ slotId: 'slot_s2', secret: 'val_2', label: '2' }),
    kcSerial.writeGuiVaultSlot({ slotId: 'slot_s3', secret: 'val_3', label: '3' })
  ]);
  assert.ok(results.every((r) => r.ok));
  assert.equal(maxConcurrentWrites, 1);
});

test('macOS keychain adapter prefers antigravity-unified, falls back to antigravity, and restores both slots', async () => {
  const unifiedSecret = JSON.stringify({ email: 'unified@example.com', refresh_token: 'rt_unified' });
  const legacySecret = JSON.stringify({ email: 'legacy@example.com', refresh_token: 'rt_legacy' });
  const store = new Map([
    ['gemini\0antigravity-unified', { secret: unifiedSecret, label: 'antigravity-unified' }],
    ['gemini\0antigravity', { secret: legacySecret, label: 'antigravity' }]
  ]);
  const mock = createMockSecuritySpawn(store);
  const kc = createKeychainAdapter({ platform: 'darwin', spawn: mock.spawn });

  const probe = await kc.probeOfficialSlot();
  assert.equal(probe.exists, true);
  assert.equal(probe.account, 'antigravity-unified');

  const id = await kc.probeOfficialIdentity();
  assert.equal(id.ok, true);
  assert.equal(id.email, 'unified@example.com');
  assert.equal(id.account, 'antigravity-unified');

  const backup = await kc.backupOfficialToVault({ slotId: 'slot_unified', label: 'Unified' });
  assert.equal(backup.ok, true);
  assert.equal(store.get('agy-daddy-accounts\0slot_unified')?.secret, unifiedSecret);

  // Restore writes to both antigravity-unified and antigravity
  store.delete('gemini\0antigravity-unified');
  store.delete('gemini\0antigravity');
  const restore = await kc.restoreVaultToOfficial({ slotId: 'slot_unified' });
  assert.equal(restore.ok, true);
  assert.equal(store.get('gemini\0antigravity-unified')?.secret, unifiedSecret);
  assert.equal(store.get('gemini\0antigravity')?.secret, unifiedSecret);

  // Delete removes both official slots
  const del = await kc.deleteOfficialSlot();
  assert.equal(del.ok, true);
  assert.equal(store.has('gemini\0antigravity-unified'), false);
  assert.equal(store.has('gemini\0antigravity'), false);
});

test('unlockKeychain short-circuits with KEYCHAIN_NO_DEFAULT without invoking swift or osascript', async () => {
  const spawnSyncCalls = [];
  const spawnNoDefault = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    child.stdin.on('data', () => {});
    child.stdin.on('end', () => {
      child.stdout.end();
      child.stderr.end('security: SecKeychainCopyDefault: A default keychain could not be found.\n');
      child.emit('close', 1);
    });
    return child;
  };
  const kc = createKeychainAdapter({
    platform: 'darwin',
    env: { PATH: '/usr/bin:/bin' },
    fs: { existsSync: () => true },
    spawn: spawnNoDefault,
    spawnSync: (bin, args) => {
      spawnSyncCalls.push({ bin, args });
      return { status: 0, stdout: 'Effective biometrics for unlock: 1\n' };
    }
  });
  const res = await kc.unlockKeychain();
  assert.equal(res.ok, false);
  assert.equal(res.code, 'KEYCHAIN_NO_DEFAULT');
  assert.equal(
    spawnSyncCalls.some((c) => /swift|osascript/.test(c.bin)),
    false,
    'Must not invoke swift or osascript when default keychain is missing'
  );
});

test('parseDumpKeychainSlots indexes only managed official and vault services', () => {
  const sample = [
    'keychain: "/Users/test/Library/Keychains/login.keychain-db"',
    'attributes:',
    '    "acct"<blob>="antigravity-unified"',
    '    "svce"<blob>="gemini"',
    'keychain: "/Users/test/Library/Keychains/login.keychain-db"',
    'attributes:',
    '    "acct"<blob>="slot_a"',
    '    "svce"<blob>="agy-daddy-accounts"',
    'keychain: "/Users/test/Library/Keychains/login.keychain-db"',
    'attributes:',
    '    "acct"<blob>="other"',
    '    "svce"<blob>="com.apple.something"'
  ].join('\n');
  const set = parseDumpKeychainSlots(sample);
  assert.equal(set.has('gemini\0antigravity-unified'), true);
  assert.equal(set.has('agy-daddy-accounts\0slot_a'), true);
  assert.equal(set.size, 2);
});
