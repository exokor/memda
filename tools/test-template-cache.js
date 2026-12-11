'use strict';

// Synchronous, process-safe publication for test SQLite templates.  A template is
// visible only after its complete directory and manifest have been renamed into
// place.  This deliberately uses no in-memory cache: test files are processes.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FORMAT = 1;
const WAIT_MS = 30_000;
const POLL_MS = 40;

function hashFile(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

function listFiles(inputs) {
  const result = [];
  for (const input of inputs) {
    if (!fs.existsSync(input)) continue;
    const stat = fs.statSync(input);
    if (stat.isFile()) result.push(input);
    else if (stat.isDirectory()) {
      for (const name of fs.readdirSync(input).sort()) result.push(...listFiles([path.join(input, name)]));
    }
  }
  return result.sort();
}

function fingerprint({ namespace, inputs, version = FORMAT }) {
  const hash = crypto.createHash('sha256');
  hash.update(`template-format:${version}\0namespace:${namespace}\0node-abi:${process.versions.modules}\0node:${process.version}\0`);
  try { hash.update(`sqlite:${require('better-sqlite3/package.json').version}\0`); } catch { hash.update('sqlite:unknown\0'); }
  for (const file of listFiles(inputs)) {
    hash.update(`${file}\0`);
    hash.update(fs.readFileSync(file));
  }
  return hash.digest('hex');
}

function manifestPath(dir) { return path.join(dir, 'manifest.json'); }
function safeName(name) { return typeof name === 'string' && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\'); }
function valid(dir, key, primary) {
  try {
    if (!safeName(primary)) return false;
    const manifest = JSON.parse(fs.readFileSync(manifestPath(dir), 'utf8'));
    if (manifest.format !== FORMAT || manifest.key !== key || !manifest.complete || manifest.primary !== primary || !Array.isArray(manifest.files)) return false;
    const names = new Set();
    for (const entry of manifest.files) {
      if (!entry || !safeName(entry.name) || names.has(entry.name) || !Number.isSafeInteger(entry.size) || typeof entry.sha256 !== 'string') return false;
      names.add(entry.name);
      const file = path.join(dir, entry.name);
      if (!fs.statSync(file).isFile() || fs.statSync(file).size !== entry.size || hashFile(file) !== entry.sha256) return false;
      if (entry.name.endsWith('-wal') || entry.name.endsWith('-shm')) return false;
    }
    // Files only, exactly as filesForManifest() lists them: a build may leave a directory beside the
    // database (db backups go to <db dir>/backups when the db sits outside the data dir), and
    // that directory is not template content.
    const actual = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && e.name !== 'manifest.json').map(e => e.name).sort();
    if (actual.some(name => name.endsWith('-wal') || name.endsWith('-shm')) || actual.length !== names.size || actual.some(name => !names.has(name))) return false;
    return names.has(primary);
  } catch { return false; }
}

function wait(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function readOwner(lock) {
  try { const owner = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')); return Number.isInteger(owner.pid) && owner.pid > 0 && typeof owner.nonce === 'string' ? owner : null; } catch { return null; }
}
function ownerState(lock) {
  const owner = readOwner(lock);
  if (!owner) return { state: 'unknown', owner: null };
  try { process.kill(owner.pid, 0); return { state: 'live', owner }; }
  catch (error) { return error?.code === 'ESRCH' ? { state: 'dead', owner } : { state: 'unknown', owner }; }
}
function releaseOwnedLock(lock, nonce) {
  const owner = readOwner(lock);
  if (!owner || owner.nonce !== nonce) return false;
  const tomb = `${lock}.release-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try { fs.renameSync(lock, tomb); } catch { return false; }
  const moved = readOwner(tomb);
  if (!moved || moved.nonce !== nonce) {
    try { if (!fs.existsSync(lock)) fs.renameSync(tomb, lock); } catch {}
    return false;
  }
  try { fs.rmSync(tomb, { recursive: true, force: true }); } catch {}
  return true;
}
function acquire(lock, isValid) {
  const deadline = Date.now() + WAIT_MS;
  while (true) {
    const nonce = crypto.randomBytes(16).toString('hex');
    try {
      fs.mkdirSync(lock);
      const stamp = path.join(lock, `owner.${nonce}.tmp`);
      fs.writeFileSync(stamp, JSON.stringify({ pid: process.pid, nonce, startedAt: Date.now() }), 'utf8');
      fs.renameSync(stamp, path.join(lock, 'owner.json'));
      return { owns: true, nonce };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (isValid()) return { owns: false };
      const observed = ownerState(lock);
      if (observed.state === 'dead') return { owns: false, orphaned: true, owner: observed.owner };
      // An unstamped/corrupt/permission-denied lock is never evidence of death.
      if (Date.now() >= deadline) throw new Error(`timed out waiting for template builder: ${lock}`);
      wait(POLL_MS);
    }
  }
}
function filesForManifest(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && e.name !== 'manifest.json').map(e => {
    const file = path.join(dir, e.name);
    return { name: e.name, size: fs.statSync(file).size, sha256: hashFile(file) };
  }).sort((a, b) => a.name.localeCompare(b.name));
}
function makeImmutable(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isFile()) fs.chmodSync(path.join(dir, entry.name), 0o444);
  // Keep the directory traversable and removable by the run-root owner; the
  // published database and manifest themselves are read-only.  Every reuse
  // revalidates their hashes, so a damaged cache is rebuilt rather than trusted.
}

// ensure({root, namespace, inputs, primary, build}) returns the immutable
// published directory. build(stage) must return only after all DB handles close.
function ensure({ root, namespace, inputs, primary, build }) {
  const key = fingerprint({ namespace, inputs });
  const base = path.join(root, namespace);
  const finalDir = path.join(base, key);
  if (valid(finalDir, key, primary)) return { dir: finalDir, key };
  fs.mkdirSync(base, { recursive: true });
  const lock = path.join(base, `.${key}.builder-lock`);
  const lockState = acquire(lock, () => valid(finalDir, key, primary));
  if (lockState.orphaned) return ensure({ root: path.join(root, `.recovery-${process.pid}`), namespace, inputs, primary, build });
  if (!lockState.owns) return { dir: finalDir, key };
  let stage;
  try {
    if (valid(finalDir, key, primary)) return { dir: finalDir, key };
    stage = fs.mkdtempSync(path.join(base, `.${key}.staging-${process.pid}-`));
    build(stage);
    const files = filesForManifest(stage);
    if (!files.some(file => file.name === primary) || files.some(file => file.name.endsWith('-wal') || file.name.endsWith('-shm'))) throw new Error(`incomplete template build: ${namespace}`);
    fs.writeFileSync(manifestPath(stage), JSON.stringify({ format: FORMAT, key, primary, complete: true, files }), 'utf8');
    if (!valid(stage, key, primary)) throw new Error(`template manifest validation failed: ${namespace}`);
    makeImmutable(stage);
    if (fs.existsSync(finalDir)) {
      const retired = path.join(base, `.${key}.retired-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
      fs.renameSync(finalDir, retired);
      try { fs.renameSync(stage, finalDir); stage = null; } finally { fs.rmSync(retired, { recursive: true, force: true }); }
    } else { fs.renameSync(stage, finalDir); stage = null; }
    return { dir: finalDir, key };
  } finally {
    if (stage) fs.rmSync(stage, { recursive: true, force: true });
    releaseOwnedLock(lock, lockState.nonce);
  }
}

module.exports = { ensure, fingerprint, valid };
