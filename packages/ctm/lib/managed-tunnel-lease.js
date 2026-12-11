'use strict';

const crypto = require('node:crypto');

const TOKEN = Symbol('managed tunnel lease');
const activeTokens = new WeakMap();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOCK_WAIT_MS = 5000;
const LOCK_POLL_MS = 25;

function defaultProbeOwner(pid) {
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err) {
    if (err && err.code === 'ESRCH') return 'dead';
    if (err && err.code === 'EPERM') return 'alive';
    return 'unknown';
  }
}

function createManagedTunnelLease({ fs, path, setupDir, boolFlag, probeOwner = defaultProbeOwner }) {
  function lockPath(options = {}) { return path.resolve(setupDir(options), 'managed-tunnel.lock'); }
  function guardPath(file, nonce) { return `${file}.${nonce}.reclaim`; }
  function inodeOf(stat) { return stat && { dev: stat.dev, ino: stat.ino }; }
  async function sameInode(file, inode) {
    if (!inode) return false;
    try {
      const stat = await fs.promises.lstat(file);
      return stat.dev === inode.dev && stat.ino === inode.ino;
    } catch (err) {
      if (err.code === 'ENOENT') return false;
      throw err;
    }
  }
  async function unlinkOwnedPath(file, inode) {
    if (!await sameInode(file, inode)) return false;
    await fs.promises.unlink(file);
    return true;
  }

  async function readLease(file) {
    let raw;
    try { raw = await fs.promises.readFile(file, 'utf8'); } catch (err) { return { error: err }; }
    try {
      const value = JSON.parse(raw);
      if (!value || value.version !== 1 || !UUID_RE.test(value.nonce) || !Number.isInteger(value.pid) || value.pid <= 0
        || (value.uid !== undefined && !Number.isInteger(value.uid)) || !Number.isFinite(value.at)) return { invalid: true, raw };
      return { value, raw };
    } catch { /* expected: malformed lease content stays busy and is never reclaimed */ return { invalid: true, raw }; }
  }

  async function tryCreate(file, options) {
    const dir = path.dirname(file);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    try { await fs.promises.chmod(dir, 0o700); } catch (err) { if (err.code !== 'ENOSYS') throw err; }
    const nonce = crypto.randomUUID();
    const record = { version: 1, nonce, pid: process.pid, ...(typeof process.getuid === 'function' ? { uid: process.getuid() } : {}), at: (options.now || Date.now)() };
    const tmp = path.join(dir, `.managed-tunnel.${crypto.randomUUID()}.tmp`);
    let handle;
    let inode;
    let linked = false;
    try {
      handle = await fs.promises.open(tmp, 'wx', 0o600);
      inode = inodeOf(await handle.stat());
      await handle.writeFile(JSON.stringify(record));
      await handle.sync();
      await handle.close(); handle = undefined;
      await fs.promises.link(tmp, file);
      linked = true;
      try {
        await fs.promises.unlink(tmp);
        return { ...record, inode };
      } catch (cleanupError) {
        try { await unlinkOwnedPath(tmp, inode); } catch { /* expected: preserve cleanupError; only a matching temp inode may be removed */ }
        let rolledBack = false;
        try { rolledBack = await unlinkOwnedPath(file, inode); } catch { /* expected: below, retain only a target still proven to be our inode */ }
        if (rolledBack) throw cleanupError;
        let targetStillOurs = false;
        let tempStillOurs = false;
        try { targetStillOurs = await sameInode(file, inode); } catch { /* expected: unreadable identity cannot authorize callback admission */ }
        try { tempStillOurs = await sameInode(tmp, inode); } catch { /* expected: unreadable identity cannot authorize temp cleanup */ }
        if (targetStillOurs) return { ...record, inode, ...(tempStillOurs ? { tempPath: tmp, tempInode: inode } : {}) };
        throw cleanupError;
      }
    } catch (err) {
      if (handle !== undefined) { try { await handle.close(); } catch { /* expected: preserve the original acquisition error after best-effort close */ } }
      if (!linked) { try { await unlinkOwnedPath(tmp, inode); } catch { /* expected: preserve the original acquisition error; remove only our temp inode */ } }
      throw err;
    }
  }

  async function reclaim(file, observed, options) {
    const target = observed.value;
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (!Number.isInteger(target.uid) || target.uid !== currentUid || probeOwner(target.pid) !== 'dead') return false;
    const guard = guardPath(file, target.nonce);
    const guardToken = crypto.randomUUID();
    let handle;
    let guardInode;
    try {
      handle = await fs.promises.open(guard, 'wx', 0o600);
      guardInode = inodeOf(await handle.stat());
      await handle.writeFile(guardToken);
      await handle.sync();
      await handle.close(); handle = undefined;
    } catch (err) {
      if (handle !== undefined) { try { await handle.close(); } catch { /* expected: preserve the guard publication error after best-effort close */ } }
      try { await unlinkOwnedPath(guard, guardInode); } catch { /* expected: preserve publication error; a foreign or unverified guard stays busy */ }
      if (err.code === 'EEXIST') return false;
      throw err;
    }
    // A crashed reclaim guard intentionally blocks future cleanup; there is no safe age-based guard stealing.
    try {
      const reread = await readLease(file);
      if (!reread.value || reread.value.nonce !== target.nonce || reread.value.pid !== target.pid
        || probeOwner(reread.value.pid) !== 'dead') return false;
      await fs.promises.unlink(file);
      return true;
    } finally {
      try {
        if (await fs.promises.readFile(guard, 'utf8') === guardToken) await unlinkOwnedPath(guard, guardInode);
      } catch { /* expected: preserve reclaim result; unreadable/replaced guard remains conservative and untouched */ }
    }
  }

  async function withManagedTunnelLease(options = {}, callback) {
    if (!boolFlag('CTM_DEVTUNNEL_SINGLETON', true)) return callback(options);
    const file = lockPath(options);
    const waitMs = Number(options.lockWaitMs ?? LOCK_WAIT_MS);
    const pollMs = Number(options.lockPollMs ?? LOCK_POLL_MS);
    if (!Number.isFinite(waitMs) || waitMs < 0 || !Number.isFinite(pollMs) || pollMs <= 0) {
      const invalid = new TypeError('Managed tunnel lease wait must be finite and nonnegative; poll must be finite and positive.');
      invalid.code = 'CTM_TUNNEL_LOCK_OPTIONS';
      throw invalid;
    }
    const incoming = options[TOKEN];
    const ownership = incoming && activeTokens.get(incoming);
    if (ownership && ownership.path === file && ownership.active) {
      const current = await readLease(file);
      const currentPath = lockPath(options);
      if (activeTokens.get(incoming) === ownership && ownership.active
        && ownership.path === currentPath && currentPath === file
        && current.value && current.value.nonce === ownership.nonce) return callback(options);
    }

    const now = options.now || Date.now;
    const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const started = now();
    let record;
    while (!record) {
      const observed = await readLease(file);
      if (observed.error && observed.error.code === 'ENOENT') {
        try { record = await tryCreate(file, options); }
        catch (err) {
          if (err.code !== 'EEXIST') throw err;
        }
      } else if (observed.value && await reclaim(file, observed, options)) {
        continue;
      }
      if (record) break;
      const remaining = waitMs - Math.max(0, now() - started);
      if (remaining <= 0) {
        const timeout = new Error('Timed out waiting for managed tunnel ownership; retry after the current tunnel operation completes.');
        timeout.code = 'CTM_TUNNEL_LOCK_TIMEOUT';
        throw timeout;
      }
      await sleep(Math.min(pollMs, remaining));
    }
    const token = Object.freeze({});
    const entry = { path: file, nonce: record.nonce, active: true };
    activeTokens.set(token, entry);
    const leasedOptions = { ...options, [TOKEN]: token };
    try { return await callback(leasedOptions); }
    finally {
      entry.active = false;
      try {
        const current = await readLease(file);
        if (current.value && current.value.nonce === record.nonce && await sameInode(file, record.inode)) await fs.promises.unlink(file);
      } catch { /* expected: do not mask callback result/error or unlink an unreadable/replaced owner */ }
      if (record.tempPath) { try { await unlinkOwnedPath(record.tempPath, record.tempInode); } catch { /* expected: do not mask callback result/error; remove only the retained temp inode */ } }
    }
  }

  return { withManagedTunnelLease };
}

function busyResult(shape) {
  return { ok: false, ...shape, error_code: 'devtunnel_connector_busy', error: 'Another Microsoft Dev Tunnel operation is in progress. Retry shortly.' };
}

function bindManagedTunnelApis(withLease, implementations) {
  const run = (shape, work) => withLease(work.options, work.invoke).catch((err) => {
    if (err?.code !== 'CTM_TUNNEL_LOCK_TIMEOUT') throw err;
    return busyResult(shape);
  });
  return {
    applyMicrosoftDevTunnelSetup: (input = {}, options = {}) => run({}, { options, invoke: (leased) => implementations.apply(input, leased) }),
    restoreMicrosoftDevTunnelHost: (options = {}) => run({ restored: false }, { options, invoke: (leased) => implementations.restore(leased) }),
    checkMicrosoftDevTunnelAvailability: (options = {}) => run({ checked: true, recovered: false }, { options, invoke: (leased) => implementations.check(leased) }),
    stopMicrosoftDevTunnel: (options = {}) => run({ stopped: false }, { options, invoke: (leased) => implementations.stop(leased) }),
    resetMicrosoftDevTunnelPrivateAccess: (input = {}, options = {}) => run({}, { options, invoke: (leased) => implementations.reset(input, leased) }),
  };
}

module.exports = { createManagedTunnelLease, bindManagedTunnelApis };
