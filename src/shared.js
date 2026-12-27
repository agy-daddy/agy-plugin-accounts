'use strict';

const fs = require('node:fs');
const cp = require('node:child_process');

const PS_CACHE_TTL_MS = 1200;
let cachedPsAt = 0;
/** @type {Array<{ pid: number, comm: string, args: string }> | null} */
let cachedPsList = null;
/** @type {Promise<Array<{ pid: number, comm: string, args: string }>> | null} */
let inFlightPs = null;

/**
 * @param {unknown} email
 * @returns {string | null}
 */
function normalizeEmail(email) {
  if (typeof email !== 'string') return null;
  const clean = email.trim().toLowerCase();
  return clean && clean.includes('@') ? clean : null;
}

/**
 * @param {unknown} token
 * @returns {Record<string, any> | null}
 */
function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const parsed = JSON.parse(Buffer.from(b64 + pad, 'base64').toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * @param {any} fsMod
 * @param {string} filePath
 */
function isExecutableFile(fsMod, filePath) {
  try {
    if (!fsMod.statSync(filePath).isFile()) return false;
    fsMod.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} stdout
 */
function parsePsOutput(stdout) {
  const items = [];
  for (const rawLine of String(stdout || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(\S+)\s*(.*)$/);
    if (match) items.push({ pid: Number(match[1]), comm: match[2], args: match[3] || '' });
  }
  return items;
}

function listProcessesSync() {
  const res = cp.spawnSync('ps', ['-axo', 'pid=,comm=,args='], { encoding: 'utf8', timeout: 5000 });
  return res.status === 0 && res.stdout ? parsePsOutput(res.stdout) : [];
}

/**
 * Non-blocking cached process snapshot to avoid blocking the Node event loop
 * and prevent duplicate `ps` spawns for CLI + GUI counts in the same refresh cycle.
 */
function listProcessesAsync() {
  const now = Date.now();
  if (cachedPsList && now - cachedPsAt < PS_CACHE_TTL_MS) {
    return Promise.resolve(cachedPsList);
  }
  if (inFlightPs) return inFlightPs;
  inFlightPs = new Promise((resolve) => {
    cp.execFile('ps', ['-axo', 'pid=,comm=,args='], { encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      inFlightPs = null;
      const list = !err && stdout ? parsePsOutput(stdout) : [];
      cachedPsList = list;
      cachedPsAt = Date.now();
      resolve(list);
    });
  });
  return inFlightPs;
}

/**
 * @param {string} code
 * @param {string} error
 * @param {Record<string, any>} [extra]
 * @returns {any}
 */
function fail(code, error, extra) {
  return extra ? { ok: false, code, error, ...extra } : { ok: false, code, error };
}

module.exports = {
  normalizeEmail,
  decodeJwtPayload,
  isExecutableFile,
  parsePsOutput,
  listProcessesSync,
  listProcessesAsync,
  fail
};
