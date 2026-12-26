import {
  closeSync, ftruncateSync, mkdirSync, openSync,
  readFileSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export class LeaseLockError extends Error {
  constructor(code, options) {
    super(code, options);
    this.name = 'LeaseLockError';
    this.code = code;
  }
}

/**
 * Acquires an exclusive filesystem lease lock with optional background renewal and fencing.
 *
 * When `renew` is true, `work(assertHeld)` receives a fencing callback that verifies:
 *   1. The lock file still belongs to this worker's unique token, and
 *   2. The lease deadline has not expired (extending it once past half-life).
 *
 * If the worker pauses longer than the lease duration and another worker takes over,
 * `assertHeld()` immediately throws `LeaseLockError('sync_locked')` before any stale write lands.
 */
export async function withLeaseLock(stateFile, ttlMs, work, { renew = true, now = () => Date.now() } = {}) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new LeaseLockError('invalid_ttl');
  const file = stateFile + '.lock';
  const token = randomUUID();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });

  for (let attempts = 0; ; attempts++) {
    const deadline = now() + ttlMs;
    try {
      writeFileSync(file, JSON.stringify({ token, deadline }), { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let existing;
      try {
        existing = JSON.parse(readFileSync(file, 'utf8'));
      } catch (readError) {
        if (readError.code === 'ENOENT') continue;
        try {
          if (now() - statSync(file).mtimeMs < 60_000) throw new LeaseLockError('sync_locked');
        } catch (statError) {
          if (statError.code === 'ENOENT') continue;
          throw statError;
        }
      }
      if (existing && existing.deadline >= now()) throw new LeaseLockError('sync_locked');
      if (attempts > 3) throw new LeaseLockError('sync_locked');
      rmSync(file, { force: true });
    }
  }

  let timer;
  let lost;
  const assertHeld = () => {
    if (lost) throw lost;
    try {
      const fd = openSync(file, 'r+');
      try {
        const current = JSON.parse(readFileSync(fd, 'utf8'));
        const ts = now();
        if (current.token !== token || !(current.deadline >= ts)) {
          throw new LeaseLockError('sync_locked');
        }
        if (current.deadline - ts < ttlMs / 2) {
          const data = JSON.stringify({ ...current, deadline: ts + ttlMs });
          const bytes = Buffer.byteLength(data);
          ftruncateSync(fd, bytes);
          if (writeSync(fd, data, 0, 'utf8') !== bytes) {
            throw new LeaseLockError('sync_locked');
          }
        }
      } finally {
        closeSync(fd);
      }
    } catch (cause) {
      lost = cause instanceof LeaseLockError ? cause : new LeaseLockError('sync_locked', { cause });
      throw lost;
    }
  };

  try {
    if (!renew) return await work();
    timer = setInterval(() => {
      try { assertHeld(); } catch { clearInterval(timer); }
    }, Math.max(10, Math.floor(ttlMs / 3))).unref();
    return await work(assertHeld);
  } finally {
    clearInterval(timer);
    try {
      if (JSON.parse(readFileSync(file, 'utf8')).token === token) rmSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}
