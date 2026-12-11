'use strict';

// The production filesystem boundary. The canonical resolver remains data-only;
// legacy ordinary-asset fallback is never used to capture a typed generation.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { hasClassicEntryMarker, parseClassicEntry, createClassicAssetResolver } = require('./classic-script-asset');

function captureError(code, message, cause) {
  const error = new Error(`${code}: ${message}`, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

function publicComponents(requestPath) {
  if (typeof requestPath !== 'string' || !requestPath.startsWith('/')
    || /[\\%?#\0]/.test(requestPath) || path.posix.normalize(requestPath) !== requestPath) {
    throw captureError('BC-PATH', 'expected a normalized public asset URL');
  }
  const components = requestPath.slice(1).split('/');
  if (components.some(component => !component || component === '.' || component === '..')) {
    throw captureError('BC-PATH', 'classic asset path must stay inside publicRoot');
  }
  return components;
}

async function checkedPath(root, components, checkMode) {
  let absolute = root;
  const rootStat = await fs.promises.lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw captureError('BC-PATH', 'classic publicRoot must be a real directory');
  for (const [index, component] of components.entries()) {
    absolute = path.join(absolute, component);
    const stat = await fs.promises.lstat(absolute);
    if (stat.isSymbolicLink() || (index < components.length - 1 ? !stat.isDirectory() : !stat.isFile())) {
      throw captureError('BC-PATH', `classic asset has a nonregular or symlink component: ${absolute}`);
    }
    if (index === components.length - 1) {
      checkFile(stat, checkMode);
      return { absolute, stat };
    }
  }
  throw captureError('BC-PATH', 'missing classic asset file');
}

function checkFile(stat, checkMode) {
  if (!stat.isFile()) throw captureError('BC-PATH', 'classic asset must be a regular file');
  if (checkMode && (stat.mode & 0o111) !== 0) {
    throw captureError('BC-MODE', 'classic asset physical mode must be 100644');
  }
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino
    && left.size === right.size && left.mode === right.mode
    && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

async function readCurrentAsset(root, requestPath, checkMode = true, recordStat) {
  try {
    const components = publicComponents(requestPath);
    const before = await checkedPath(root, components, false);
    const handle = await fs.promises.open(before.absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      checkFile(opened, false);
      if (!sameFile(before.stat, opened)) throw captureError('BC-CAPTURE', 'classic asset changed before capture');
      if (recordStat) recordStat(opened);
      checkFile(opened, checkMode);
      const bytes = Buffer.from(await handle.readFile());
      const after = await handle.stat();
      const current = await checkedPath(root, components, checkMode);
      if (!sameFile(opened, after) || !sameFile(after, current.stat) || bytes.length !== after.size) {
        throw captureError('BC-CAPTURE', 'classic asset changed during capture');
      }
      return bytes;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error && /^BC-/.test(error.code)) throw error;
    const code = error && error.code === 'ENOENT' ? 'BC-MISSING' : 'BC-READ';
    throw captureError(code, `cannot capture current classic asset: ${requestPath}`, error);
  }
}

function createClassicBootCapture({ publicRoot, files, identity }) {
  const classicPaths = Object.freeze(Array.from(files.keys()).filter(url => hasClassicEntryMarker(files.get(url))));
  const metadata = new Map();
  let checkedIdentity = null;
  let captureFailure = null;

  async function qualify() {
    const required = new Set();
    for (const url of classicPaths) {
      const descriptor = parseClassicEntry(files.get(url), { requestPath: url });
      required.add(url);
      for (const member of descriptor.members) required.add(member.url);
    }
    // One checked handle at a time, only for boot typed entries and their
    // declared members. This starts now, never from getClassic or a request.
    for (const url of required) {
      const original = files.get(url);
      if (!original) throw captureError('BC-MISSING', `missing classic boot asset: ${url}`);
      const bytes = await readCurrentAsset(publicRoot, url, true, stat => {
        // Diagnostic custody is actual opened-handle metadata, including a
        // failing mode. It never grants serving without classicReady success.
        metadata.set(url, Object.freeze({
          mode: stat.mode & 0o111 ? '100755' : '100644', permissions: stat.mode & 0o7777,
          regular: stat.isFile(), checkedComponents: false, sha256: null,
        }));
      });
      if (!bytes.equals(original)) throw captureError('BC-CAPTURE', `classic boot bytes changed before qualification: ${url}`);
      metadata.set(url, Object.freeze({
        ...metadata.get(url), checkedComponents: true, sha256: createHash('sha256').update(bytes).digest('hex'),
      }));
    }
    const resolver = createClassicAssetResolver({ readBootAsset: url => files.get(url), bootIdentity: identity });
    for (const url of classicPaths) await resolver.resolve(url, files.get(url));
    // Mode is a fixed contract only AFTER every actual handle proved non-executable Git mode100644,
    // regularity, path custody and equality with the owned original snapshot.
    checkedIdentity = createHash('sha256').update(identity)
      .update('\0classic-checked-v1:regular:git100644:no-symlink').digest('hex');
    return checkedIdentity;
  }

  const classicReady = qualify();
  // Retain the original rejected promise for explicit readiness/request
  // observers, while preventing an unobserved boot failure from becoming an
  // unhandled rejection before the first typed request. Never retry or recover.
  classicReady.catch(error => { captureFailure = error; });
  return Object.freeze({
    classicReady,
    get classicIdentity() { return checkedIdentity; },
    classicPaths,
    hasClassicEntry(requestPath) { return classicPaths.includes(requestPath); },
    getClassicMetadata(requestPath) { return metadata.get(requestPath) || null; },
    async getClassic(requestPath) {
      if (captureFailure) throw captureFailure;
      await classicReady;
      const bytes = files.get(requestPath);
      return bytes ? Buffer.from(bytes) : null;
    },
  });
}

function createClassicStaticCapture({ publicRoot, boot, liveReload = false } = {}) {
  const root = typeof publicRoot === 'string' ? path.resolve(publicRoot) : null;
  const knownEntries = new Set(boot?.classicPaths || []);
  const readBoot = async requestPath => {
    if (typeof boot?.getClassic !== 'function' || typeof boot.classicReady?.then !== 'function') {
      throw captureError('BC-MISSING', 'typed static responses require checked boot capture');
    }
    await boot.classicReady;
    if (!boot.classicIdentity) throw captureError('BC-MISSING', 'classic boot qualification has no checked identity');
    return boot.getClassic(requestPath);
  };
  let resolver = null;
  async function checkedResolver() {
    if (typeof boot?.classicReady?.then !== 'function') throw captureError('BC-MISSING', 'missing initiated classic boot capture');
    await boot.classicReady;
    if (!boot.classicIdentity) throw captureError('BC-MISSING', 'missing checked classic boot identity');
    if (!resolver) resolver = createClassicAssetResolver({
      readAsset: requestPath => {
        if (!root) throw captureError('BC-MISSING', 'typed live capture requires publicRoot');
        return readCurrentAsset(root, requestPath);
      },
      readBootAsset: readBoot, bootIdentity: boot.classicIdentity, liveReload,
    });
    return resolver;
  }

  async function resolve(requestPath, physicalData) {
    let typed = knownEntries.has(requestPath) || hasClassicEntryMarker(physicalData);
    if (liveReload && !typed && root && typeof requestPath === 'string' && requestPath.endsWith('.js')) {
      // An ordinary boot file may have become typed without advancing mtime.
      // Probe only for routing; ordinary failures keep the legacy fallback.
      let candidate = null;
      try {
        candidate = await readCurrentAsset(root, requestPath, false);
      } catch (error) {
        // HANDLE: no known typed owner; ordinary missing/unreadable/symlink
        // assets retain the legacy resolver's already-selected response.
        if (!error || !/^BC-/.test(error.code)) throw error;
      }
      typed = hasClassicEntryMarker(candidate);
    }
    if (!typed) return { data: physicalData, bootEntry: undefined, role: 'physical' };
    knownEntries.add(requestPath);
    if (!liveReload) {
      const entry = await readBoot(requestPath);
      if (!entry) throw captureError('BC-MISSING', `missing classic boot entry: ${requestPath}`);
      return (await checkedResolver()).resolve(requestPath, entry);
    }
    if (!root) throw captureError('BC-MISSING', 'typed live capture requires publicRoot');
    const entry = await readCurrentAsset(root, requestPath);
    if (!parseClassicEntry(entry, { requestPath })) {
      throw captureError('BC-DESCRIPTOR', `known classic entry was replaced by ordinary bytes: ${requestPath}`);
    }
    return (await checkedResolver()).resolve(requestPath, entry);
  }

  return { resolve };
}

module.exports = { createClassicStaticCapture, createClassicBootCapture };
