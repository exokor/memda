'use strict';

// One cached extraction path, identified by the actual supplied/effective text.
// A sourcePath is a namespace hint, never authority for a different input string.
// Positive fallback results belong to composed content, not to the raw HTML key.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('../../../../tools/source-slice.js');

const CACHE_VERSION = 2;
const processCache = new Map();
const contentCache = new Map();
const CONTENT_CACHE_MAX = 8;
let sidecar = null;
let sidecarTarget = null;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

function contentRecord(source) {
  let record = contentCache.get(source);
  if (!record) {
    record = { identity: digest(source), masked: undefined };
    if (contentCache.size >= CONTENT_CACHE_MAX) contentCache.delete(contentCache.keys().next().value);
    contentCache.set(source, record);
  }
  return record;
}

function loadSidecar() {
  // Persistent acceleration is scoped to the runner's owned test world. An
  // unscoped caller still gets memory caching, never a shared os.tmpdir cache.
  const target = process.env.CTM_TEST_TMP_ROOT
    ? path.join(process.env.CTM_TEST_TMP_ROOT, 'ctm-source-slice-cache.json') : null;
  if (!target) return null;
  if (target !== sidecarTarget) {
    sidecarTarget = target;
    try {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      sidecar = parsed?.version === CACHE_VERSION && parsed.entries && typeof parsed.entries === 'object'
        && !Array.isArray(parsed.entries) ? parsed : null;
    } catch { sidecar = null; }
    if (!sidecar) sidecar = { version: CACHE_VERSION, entries: {} };
  }
  return sidecar;
}

function writeSidecar() {
  const temporary = `${sidecarTarget}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(sidecarTarget), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(sidecar), { mode: 0o600 });
    fs.renameSync(temporary, sidecarTarget);
  } catch {
    try { fs.unlinkSync(temporary); } catch { /* cache failure only costs a recompute */ }
  }
}

function validEntry(entry, identity, source) {
  const result = entry?.result;
  return entry?.identity === identity && result && Number.isSafeInteger(result.start)
    && Number.isSafeInteger(result.end) && result.start >= 0 && result.end > result.start
    && result.end <= source.length && typeof result.text === 'string'
    && result.text === source.slice(result.start, result.end);
}

function extractContent(source, name, { kind, occurrence, namespace, maskedSource }) {
  if (typeof source !== 'string') throw new TypeError('extractFunctionSource: source must be a string');
  if (maskedSource !== undefined && (typeof maskedSource !== 'string' || maskedSource.length !== source.length)) {
    throw new TypeError('extractFunctionSource: maskedSource must be a string with the same length as source');
  }
  if (typeof name !== 'string' || !name) throw new TypeError('extractFunctionSource: name must be a nonempty string');
  if (!['function', 'method', 'arrow'].includes(kind) || !Number.isSafeInteger(occurrence) || occurrence < 1) {
    throw new TypeError('extractFunctionSource: invalid kind or occurrence');
  }
  const content = contentRecord(source);
  const identity = JSON.stringify([CACHE_VERSION, namespace, content.identity, kind, name, occurrence,
    maskedSource === undefined ? null : digest(maskedSource)]);
  const memory = processCache.get(identity);
  if (validEntry(memory, identity, source)) return memory.result;
  const persisted = namespace ? loadSidecar() : null;
  const disk = persisted?.entries[identity];
  if (validEntry(disk, identity, source)) {
    processCache.set(identity, disk);
    return disk.result;
  }
  if (maskedSource === undefined) {
    if (content.masked === undefined) content.masked = core.maskStringsAndComments(source);
    maskedSource = content.masked;
  }
  const result = core.extractFunctionSource(source, name, { kind, occurrence, maskedSource });
  const entry = { identity, result };
  if (!validEntry(entry, identity, source)) throw new Error('extractFunctionSource: invalid source slice');
  processCache.set(identity, entry);
  if (persisted) { persisted.entries[identity] = entry; writeSidecar(); }
  return result;
}

const DASHBOARD_ENTRY = 'packages/ctm/public/index.html';

function isDashboardHtml(source) {
  return typeof source === 'string' && source.includes('<!DOCTYPE html>')
    && source.includes('<title>Coding Task Manager</title>');
}

// The checkout the test process runs in: the nearest ancestor of the cwd that carries split
// manifests (lint/split-manifests/), or null.
function consumerRoot() {
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'lint', 'split-manifests'))) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

// The fallback has two arms, both keyed on the supplied
// text, never on a path argument.
//   1. dashboard HTML  -> the composed client source, exactly as before. Always: index.html's
//      split manifest (kind "html-inline") holds only the moved tail block, not the runtime
//      modules its <script src> tags name, so readLogicalSource(index.html) is NOT the composed
//      client source. readDashboardClientSource already consumes that same html-inline split (its
//      INDEX_PART_TAG_RE), so composing directly is both sufficient and correct; the manifest arm
//      below is for other split entries only. (dashboard-client-source.js retires only once
//      readLogicalSource(index.html) equals the composed source.)
//   2. everything else -> if the input's sha256 equals a split entry file's CURRENT bytes
//      (tools/logical-source.js's manifest index), retry against that entry's logical source.
// The composed / logical result is cached under ITS OWN content identity (see the file header:
// positive fallback results belong to composed content, not to the raw HTML key).
// `root` is the repo root the manifest index is read from; it defaults to the real repo root,
// and exists so fixture tests can point the fallback at a temp tree (no in-tree writes).
function extractFunctionSource(source, name, opts = {}) {
  const { kind = 'function', occurrence = 1, sourcePath, maskedSource, root } = opts;
  const namespace = sourcePath ? path.resolve(sourcePath) : '';
  try { return extractContent(source, name, { kind, occurrence, namespace, maskedSource }); }
  catch (error) {
    if (typeof source !== 'string' || !/not found$/.test(error.message)) throw error;
    // eslint-disable-next-line global-require
    const { entryDigests, readLogicalSource, repoRoot } = require('../../../../tools/logical-source.js');
    // A repository that consumes this one as its core (the private repo runs its own split
    // entries' tests through this helper) has its own manifest index: when no root is passed and
    // the index here has no entry for the text, the caller's checkout is searched as well.
    let manifestRoot = root || repoRoot();
    let entry = isDashboardHtml(source)
      ? DASHBOARD_ENTRY
      : entryDigests({ root: manifestRoot }).get(digest(source));
    if (!entry && !root) {
      const consumer = consumerRoot();
      if (consumer && path.resolve(consumer) !== path.resolve(manifestRoot)) {
        entry = entryDigests({ root: consumer }).get(digest(source));
        if (entry) manifestRoot = consumer;
      }
    }
    if (!entry) throw error;
    let composed;
    if (entry === DASHBOARD_ENTRY) {
      const { readDashboardClientSource } = require('../../bin/dashboard-client-source');
      composed = readDashboardClientSource(path.resolve(__dirname, '../..'));
    } else {
      composed = readLogicalSource(entry, { root: manifestRoot });
    }
    return extractContent(composed, name, { kind, occurrence, namespace, maskedSource: undefined });
  }
}

// The split-aware reader (`--retarget-tests`):
// the ONE reader a rewritten test calls instead of `fs.readFileSync(<entry>, 'utf8')`. When the
// entry has a split manifest the manifest's files are concatenated (tools/logical-source.js); before
// a split -- and for every other file -- it returns the plain file text, so the rewrite is a no-op
// until the split actually lands.
//
// The retarget pass hands the ORIGINAL read expression to `require('node:path').resolve(...)`, so the
// entry may arrive as an ABSOLUTE filename; the manifest index and tools/logical-source.js are keyed by
// repository-relative POSIX paths, so an absolute entry is normalized against the resolved root
// first. A repository-relative entry keeps working exactly as before.
function readLogicalSource(entryPath, opts = {}) {
  // eslint-disable-next-line global-require
  const logical = require('../../../../tools/logical-source.js');
  const root = opts.root || logical.repoRoot();
  const entryRelPath = path.isAbsolute(entryPath) ? path.relative(root, entryPath).split(path.sep).join('/') : entryPath;
  const absolute = path.resolve(root, entryRelPath);
  if (logical.manifestFor(entryRelPath, { root })) {
    return logical.readLogicalSource(entryRelPath, { root });
  }
  const raw = fs.readFileSync(absolute, 'utf8');
  // Split entries (tools/split-file.js) carry no manifest: the LOADER IS THE MANIFEST, and
  // the moved code lives in the files its top-level `require('./...')` calls name. A caller that
  // evaluates the text (`vm.runInNewContext`) must see that moved code -- handing it the loader's
  // own wiring is what made a sandbox die with "require is not defined". Modules with no split
  // manifest but a different layout fall through unchanged.
  // eslint-disable-next-line global-require
  const { isSplitLoader, readSplitSource } = require('../../lib/split-logical-source.js');
  return isSplitLoader(raw) ? readSplitSource(absolute) : raw;
}

module.exports = { extractFunctionSource, readLogicalSource, maskStringsAndComments: core.maskStringsAndComments };
