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
  extractEmbeddedIdentity
} = require('../src/keychain/macos');

function createMockSecuritySpawn(store = new Map()) {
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
      const serviceMatch = line.match(/-s\s+"((?:\\.|[^"])*)"/);
      const accountMatch = line.match(/-a\s+"((?:\\.|[^"])*)"/);
      const hexMatch = line.match(/-X\s+([0-9a-fA-F]+)/);
      const labelMatch = line.match(/-l\s+"((?:\\.|[^"])*)"/);
      const unescape = (s) => s.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      const service = serviceMatch ? unescape(serviceMatch[1]) : '';
      const account = accountMatch ? unescape(accountMatch[1]) : '';
      const key = `${service}\0${account}`;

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
