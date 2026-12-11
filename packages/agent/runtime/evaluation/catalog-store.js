'use strict';

/**
 * Generated (private) evaluation catalog store: session-generated cases live
 * apart from the reviewed public catalogs, with atomic private
 * writes.
 *
 * The reviewed public catalogs under `runtime/benchmarks` are SHIPPED ASSETS and
 * stay immutable: session harvesting/appending must never write generated user
 * sessions into them. Generated cases live beside the frozen Memda data
 * directory instead, at:
 *
 *   <dataDir>/evaluation/benchmarks/coding-agent.json
 *   <dataDir>/evaluation/benchmarks/coding-agent-real.json
 *
 * Readers of the coding-agent suite get the merged view (reviewed public seeds
 * first, then generated private additions); writers persist only the private
 * additions. `coding-agent-real` is private-only — it has no public seed.
 *
 * Importing this module performs no filesystem, database or network work: the
 * data directory is resolved lazily on every call, so a missing or unwritable
 * data directory cannot break `require()`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const writeFileAtomic = require('write-file-atomic');
const { strFlag } = require('../../lib/env-flags');

// Reviewed public catalog authority: a sibling directory of this module.
const PUBLIC_CATALOG_DIR = path.join(__dirname, '..', 'benchmarks');

const CODING_AGENT_SUITE = 'coding-agent';
const CODING_AGENT_REAL_SUITE = 'coding-agent-real';

// Only these suites have a generated private store. Every other suite id is a
// caller bug, not a new file to create.
const WRITABLE_SUITES = Object.freeze([CODING_AGENT_SUITE, CODING_AGENT_REAL_SUITE]);

// Same brain data-directory authority as packages/agent/brain.js (`MEMDA_DATA_DIR`
// override, else ~/.memda/data). Read through the shared flag parser so this is
// not yet another ad-hoc truthiness/env read.
const DATA_DIR_FLAG = 'MEMDA_DATA_DIR';
const PRIVATE_CATALOG_SEGMENTS = Object.freeze(['evaluation', 'benchmarks']);

// Fixed, non-secret error family. Messages never embed catalog content (case
// ids, prompts, diffs, file paths, credentials) — they are safe to surface
// through an HTTP error response.
const ERROR_NAME = 'PrivateCatalogStoreError';
const CODES = Object.freeze({
  SUITE_INVALID: 'PRIVATE_CATALOG_SUITE_INVALID',
  READ_FAILED: 'PRIVATE_CATALOG_READ_FAILED',
  MALFORMED: 'PRIVATE_CATALOG_MALFORMED',
  NOT_ARRAY: 'PRIVATE_CATALOG_NOT_ARRAY',
  INVALID_CASE: 'PRIVATE_CATALOG_INVALID_CASE',
  DUPLICATE_ID: 'PRIVATE_CATALOG_DUPLICATE_ID',
  PUBLIC_CONFLICT: 'PRIVATE_CATALOG_PUBLIC_CONFLICT',
  WRITE_FAILED: 'PRIVATE_CATALOG_WRITE_FAILED',
  DANGLING_SYMLINK: 'PRIVATE_CATALOG_DANGLING_SYMLINK',
});

// Fixed, content-free messages. These are safe to surface through an HTTP error
// response: no catalog snippet, prompt, credential, case id or file path is
// ever embedded.
const MESSAGES = Object.freeze({
  PRIVATE_CATALOG_SUITE_INVALID: 'generated evaluation catalog: unsupported suite id',
  PRIVATE_CATALOG_READ_FAILED: 'generated evaluation catalog: read failed',
  PRIVATE_CATALOG_MALFORMED: 'generated evaluation catalog: malformed JSON',
  PRIVATE_CATALOG_NOT_ARRAY: 'generated evaluation catalog: expected a JSON array',
  PRIVATE_CATALOG_INVALID_CASE: 'generated evaluation catalog: case entry needs a non-empty string id',
  PRIVATE_CATALOG_DUPLICATE_ID: 'generated evaluation catalog: duplicate case id',
  PRIVATE_CATALOG_PUBLIC_CONFLICT: 'generated evaluation catalog: case id conflicts with the reviewed public catalog',
  PRIVATE_CATALOG_WRITE_FAILED: 'generated evaluation catalog: atomic replacement failed',
  PRIVATE_CATALOG_DANGLING_SYMLINK: 'generated evaluation catalog: refusing to replace a dangling symlink',
});

class PrivateCatalogStoreError extends Error {
  constructor(code) {
    super(MESSAGES[code] || 'generated evaluation catalog: error');
    this.name = ERROR_NAME;
    this.code = code;
  }
}

const CODE_FAMILY = Object.freeze(Object.values(CODES));

function fail(code) {
  return new PrivateCatalogStoreError(code);
}

/**
 * True for this store's own typed failures, so existing broad catalog
 * read/parse catches can re-throw them instead of degrading to "no cases".
 */
function isPrivateCatalogError(error) {
  return !!error && error.name === ERROR_NAME && CODE_FAMILY.includes(error.code);
}

function isWritableSuite(suite) {
  return typeof suite === 'string' && WRITABLE_SUITES.includes(suite);
}

function assertWritableSuite(suite) {
  if (!isWritableSuite(suite)) throw fail(CODES.SUITE_INVALID);
}

/**
 * Same data-directory authority as packages/agent/brain.js:
 * `process.env.MEMDA_DATA_DIR || path.join(os.homedir(), '.memda', 'data')`
 * (os.homedir(), not $HOME — unset under launchd). The value is used VERBATIM
 * when non-empty — never trimmed — because the shared storage contract is byte
 * equality with what the environment holds; a leading/trailing space is a
 * legitimate path character. `dataDir` (the caller/test seam) is the same
 * string, and `''`/`undefined` fall through to the env, then to home. Only the
 * final path resolution is applied.
 */
function resolveDataDir(dataDir) {
  const explicit = typeof dataDir === 'string' && dataDir ? dataDir : '';
  const configured = explicit || strFlag(DATA_DIR_FLAG, '');
  const base = configured || path.join(os.homedir(), '.memda', 'data');
  return path.resolve(base);
}

/**
 * Absolute path of a suite's generated private catalog.
 *
 * @param {string} suite - `coding-agent` or `coding-agent-real`
 * @param {{ dataDir?: string }} [options]
 * @returns {string}
 */
function privateCatalogPath(suite, { dataDir } = {}) {
  assertWritableSuite(suite);
  return path.join(resolveDataDir(dataDir), ...PRIVATE_CATALOG_SEGMENTS, `${suite}.json`);
}

// An explicit caller path (a test's temp catalog, or a CLI `--catalog`) wins
// over the data-directory default. `null`/empty means "no override". Like the
// data-directory authority, the caller's bytes are preserved exactly — never
// trimmed — so the file this store reads and writes is always the file the
// caller named (a trailing space is a legitimate filename character, and
// trimming here would silently retarget the opposite sibling).
function resolveCatalogFile(suite, { dataDir, catalogPath } = {}) {
  if (typeof catalogPath === 'string' && catalogPath) return path.resolve(catalogPath);
  return privateCatalogPath(suite, { dataDir });
}

function isSectionRow(entry) {
  return !!entry && typeof entry === 'object' && !Array.isArray(entry) && entry._comment !== undefined;
}

// Parse + validate one catalog array. Section markers (`_comment`) are
// metadata, not cases, and are dropped. Everything else must be a data object
// with a non-empty string id and no duplicate ids.
function parseCaseArray(parsed) {
  if (!Array.isArray(parsed)) throw fail(CODES.NOT_ARRAY);
  const cases = [];
  const seen = new Set();
  for (const entry of parsed) {
    if (isSectionRow(entry)) continue;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw fail(CODES.INVALID_CASE);
    if (typeof entry.id !== 'string' || !entry.id.trim()) throw fail(CODES.INVALID_CASE);
    if (seen.has(entry.id)) throw fail(CODES.DUPLICATE_ID);
    seen.add(entry.id);
    cases.push(entry);
  }
  return cases;
}

// A catalog file's absence is the documented "no generated cases yet" state.
// Every other failure (malformed JSON, wrong shape, permissions, I/O) is typed
// and refuses. It is never silently read as "empty", because a later append
// would then overwrite a catalog this process could not understand.
function readCatalogFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw fail(CODES.READ_FAILED);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw fail(CODES.MALFORMED);
  }
  return parseCaseArray(parsed);
}

function publicCatalogFile(publicCatalogDir) {
  // Same rule as every other caller-supplied path: exact non-empty bytes.
  const dir = typeof publicCatalogDir === 'string' && publicCatalogDir
    ? path.resolve(publicCatalogDir)
    : PUBLIC_CATALOG_DIR;
  return path.join(dir, `${CODING_AGENT_SUITE}.json`);
}

/**
 * Reviewed public coding-agent seed cases. A missing or unreadable public
 * catalog is a real failure (it is a shipped asset) — it is never reported as
 * "no cases".
 */
function loadPublicSeedCases(publicCatalogDir) {
  const filePath = publicCatalogFile(publicCatalogDir);
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    throw fail(CODES.READ_FAILED);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw fail(CODES.MALFORMED);
  }
  return parseCaseArray(parsed);
}

/**
 * Generated private cases for one suite, freshly parsed per call.
 * A missing file is `[]`.
 *
 * @param {string} suite - `coding-agent` or `coding-agent-real`
 * @param {{ dataDir?: string, catalogPath?: string }} [options]
 * @returns {object[]}
 */
function loadPrivateCatalog(suite, options = {}) {
  assertWritableSuite(suite);
  return readCatalogFile(resolveCatalogFile(suite, options));
}

/**
 * Merged coding-agent view: reviewed public seeds first, then generated private
 * additions. A private id that collides with a reviewed public id is refused
 * rather than silently shadowing the public expectation.
 *
 * @param {{ dataDir?: string, publicCatalogDir?: string, catalogPath?: string }} [options]
 * @returns {object[]}
 */
function loadCodingAgentCatalog(options = {}) {
  const seed = loadPublicSeedCases(options.publicCatalogDir);
  const ids = new Set(seed.map((entry) => entry.id));
  const privateCases = loadPrivateCatalog(CODING_AGENT_SUITE, options);
  for (const entry of privateCases) {
    if (ids.has(entry.id)) throw fail(CODES.PUBLIC_CONFLICT);
    ids.add(entry.id);
  }
  return seed.concat(privateCases);
}

function normalizeIncomingCases(cases) {
  if (!Array.isArray(cases)) throw fail(CODES.NOT_ARRAY);
  const seen = new Set();
  for (const entry of cases) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw fail(CODES.INVALID_CASE);
    if (typeof entry.id !== 'string' || !entry.id.trim()) throw fail(CODES.INVALID_CASE);
    if (seen.has(entry.id)) throw fail(CODES.DUPLICATE_ID);
    seen.add(entry.id);
  }
  return cases;
}

// Atomic private replacement. New parents are 0700, the file is 0600,
// and the data is fsynced before the rename. An existing symlink is resolved
// explicitly first so the link's target is updated; a dangling link refuses
// instead of replacing the link with a regular file.
function atomicReplace(filePath, contents) {
  const directory = path.dirname(filePath);
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  } catch {
    throw fail(CODES.WRITE_FAILED);
  }

  let target = filePath;
  let linkStat = null;
  try {
    linkStat = fs.lstatSync(filePath);
  } catch { /* expected: lstat throws ENOENT for the normal "first generated case" state, where
    the private catalog file does not exist yet. `target` then stays the plain path and the writer
    below creates it as a regular 0600 file — the same outcome as the missing-ordinary-file case. */ }

  if (linkStat && linkStat.isSymbolicLink()) {
    try {
      target = fs.realpathSync(filePath);
    } catch {
      throw fail(CODES.DANGLING_SYMLINK);
    }
  }

  try {
    writeFileAtomic.sync(target, contents, { fsync: true, mode: 0o600 });
  } catch {
    throw fail(CODES.WRITE_FAILED);
  }
}

/**
 * Append generated cases to a suite's private store.
 *
 * - `coding-agent`: new ids are deduplicated against the current private file,
 *   an id that matches a reviewed public seed case is refused, and `total` is
 *   the merged (public + private) count.
 * - `coding-agent-real`: private-only; `total` is the private count.
 *
 * New ids already present in the private file are skipped, not duplicated, and
 * every other field of every persisted case is preserved verbatim. Nothing is
 * written when no case is added, and a failed write leaves the prior catalog
 * bytes in place.
 *
 * A public-seed id collision is refused whether it arrives in `cases` or is
 * already present in the stored private file (checked before any append, so an
 * empty `cases` array still reports a corrupted store and changes no bytes).
 *
 * @param {string} suite
 * @param {object[]} cases
 * @param {{ dataDir?: string, catalogPath?: string, publicCatalogDir?: string }} [options]
 * @returns {{ added: number, total: number }}
 */
function appendGeneratedCases(suite, cases, options = {}) {
  assertWritableSuite(suite);
  const incoming = normalizeIncomingCases(cases);
  const filePath = resolveCatalogFile(suite, options);
  const current = readCatalogFile(filePath);
  const currentIds = new Set(current.map((entry) => entry.id));

  // The reviewed public seeds are the durable expectations for coding-agent, so
  // a generated id that collides with one is refused outright.
  const publicIds = suite === CODING_AGENT_SUITE
    ? new Set(loadPublicSeedCases(options.publicCatalogDir).map((entry) => entry.id))
    : null;

  // A collision that is already ON DISK is just as unusable as a new one —
  // and it is the more dangerous case, because the merged reader would refuse
  // the whole catalog forever after. Check it before any append, including the
  // no-op/empty-incoming path, so a corrupted store reports itself instead of
  // silently absorbing the next write. Bytes are left exactly as found.
  if (publicIds) {
    for (const entry of current) {
      if (publicIds.has(entry.id)) throw fail(CODES.PUBLIC_CONFLICT);
    }
  }

  const added = [];
  for (const entry of incoming) {
    if (publicIds && publicIds.has(entry.id)) throw fail(CODES.PUBLIC_CONFLICT);
    if (currentIds.has(entry.id)) continue;
    currentIds.add(entry.id);
    added.push(entry);
  }

  if (added.length > 0) {
    atomicReplace(filePath, JSON.stringify(current.concat(added), null, 2) + '\n');
  }

  const privateTotal = current.length + added.length;
  const total = publicIds ? publicIds.size + privateTotal : privateTotal;
  return { added: added.length, total };
}

module.exports = {
  privateCatalogPath,
  loadPrivateCatalog,
  loadCodingAgentCatalog,
  appendGeneratedCases,
  isPrivateCatalogError,
};
