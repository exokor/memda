#!/usr/bin/env node
'use strict';

// Portable commit identity for document status citations.
//
// The old check asked one question -- "is this object a commit in MY local object
// store?" -- which is true for history a branch-only clone never receives, and false
// for a genuinely portable citation. This module asks two questions that survive an
// independent `git clone --single-branch --no-tags`:
//
//   1. is the full object ID reachable from the checked-out HEAD? (Git defines the
//      transfer closure)
//   2. or is the exact commit payload checked in beside the docs, and does the
//      recomputed object ID ("commit <byteLength>\0" + payload) match it?
//
// Every read here is offline and side-effect free: no fetch, no new ref, no object
// written, no archive row created. Only captureCommitArchive writes, only when the
// caller asks for it (`--archive-commits`), and only through an exclusive sibling
// lock plus an atomic rename.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('./git-test-env');

const ARCHIVE_DIRNAME = 'docs';
const ARCHIVE_BASENAME = 'commit-provenance.json';
const ARCHIVE_VERSION = 1;
// A citation is a literal hexadecimal object-ID spelling: an abbreviation (>= Git's
// own four-character minimum) or a full SHA-1 (40) / SHA-256 (64) ID. `HEAD`, a
// branch name, `abc~1`, `abc^{commit}`, an embedded newline or a blob id is not a
// commit-ID citation and is rejected before any Git call is made.
const COMMIT_ID_SPELLING_RE = /^[0-9a-f]{4,64}$/;
const FULL_OBJECT_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const CANONICAL_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const SHA256_LENGTH = 64;
// A commit header line is `<key> SP <value>` with a `[a-z][a-z0-9-]*` key and folded
// continuations (leading SP). The grammar, plus a mandatory `tree` first line and
// author/committer, is what makes a payload structurally a commit; the recomputed
// object ID is still the identity proof, so an unusual but legal header (gpgsig,
// mergetag, encoding) is never a reason to reject a genuine commit.
const COMMIT_HEADER_KEY_RE = /^[a-z][a-z0-9-]*$/;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
// replacement objects rewrite what Git reports for an existing ID, and lazy
// fetch can pull objects over the network during a read. Both are disabled for every
// read below, so "reachable from HEAD" and the captured bytes are this repository's
// own objects -- never a rewrite, never a network side effect.
const GIT_READ_ENV = Object.freeze({ GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' });

function gitEnvironment() {
  return { ...sanitizedGitEnv(), ...GIT_READ_ENV };
}

function runGit(execFile, repoRoot, args, { input, binary = false } = {}) {
  const options = {
    cwd: repoRoot,
    env: gitEnvironment(),
    encoding: binary ? null : 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: GIT_MAX_BUFFER,
  };
  if (input !== undefined) options.input = input;
  const output = execFile('git', args, options);
  return binary ? output : String(output);
}

function archivePath(repoRoot) {
  return path.join(repoRoot, ARCHIVE_DIRNAME, ARCHIVE_BASENAME);
}

function isInside(rootReal, candidateReal) {
  const relative = path.relative(rootReal, candidateReal);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

// Git object identity: the observed length of the claimed object ID selects the hash
// algorithm (SHA-256 repositories use 64-character IDs throughout, including the
// tree/parent IDs inside the commit header).
function hashObjectPayload(payload, idLength) {
  const algorithm = idLength === SHA256_LENGTH ? 'sha256' : 'sha1';
  return crypto.createHash(algorithm)
    .update(Buffer.from(`commit ${payload.length}\0`, 'utf8'))
    .update(payload)
    .digest('hex');
}

function assertCommitPayload(payload, oid, label) {
  if (!Buffer.isBuffer(payload) || payload.length === 0) throw new Error(`${label}: empty commit payload`);
  const separator = payload.indexOf('\n\n', 0, 'utf8');
  if (separator < 0) throw new Error(`${label}: payload has no commit header/message separator`);
  const headerLines = payload.subarray(0, separator).toString('utf8').split('\n');
  const tree = /^tree ([0-9a-f]+)$/.exec(headerLines[0]);
  if (!tree || tree[1].length !== oid.length) {
    throw new Error(`${label}: commit headers must start with "tree <${oid.length}-character object ID>"`);
  }
  let sawAuthor = false;
  let sawCommitter = false;
  for (const line of headerLines.slice(1)) {
    if (line.startsWith(' ')) continue; // folded continuation of the previous header
    const space = line.indexOf(' ');
    const key = space < 0 ? '' : line.slice(0, space);
    const value = space < 0 ? '' : line.slice(space + 1);
    // A header is exactly `<key> SP <value>`: a bare key or an empty value is not a
    // legal commit header, while gpgsig/encoding/mergetag keep their folded forms.
    if (!COMMIT_HEADER_KEY_RE.test(key) || value.length === 0) {
      throw new Error(`${label}: malformed commit header ${JSON.stringify(line)}`);
    }
    if (key === 'parent' && !new RegExp(`^[0-9a-f]{${oid.length}}$`).test(value)) {
      throw new Error(`${label}: parent must be a ${oid.length}-character object ID`);
    }
    if (key === 'author') sawAuthor = true;
    if (key === 'committer') sawCommitter = true;
  }
  if (!sawAuthor || !sawCommitter) throw new Error(`${label}: commit headers must carry author and committer`);
  const recomputed = hashObjectPayload(payload, oid.length);
  if (recomputed !== oid) throw new Error(`${label}: recomputed object ID ${recomputed} does not match ${oid}`);
}

function parseCommitArchive(text, source) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`doc-commit-provenance: ${source} is not valid JSON (${error.message})`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`doc-commit-provenance: ${source} must be a JSON object`);
  }
  const topLevelKeys = Object.keys(parsed).sort();
  if (topLevelKeys.length !== 2 || topLevelKeys[0] !== 'commits' || topLevelKeys[1] !== 'version') {
    throw new Error(`doc-commit-provenance: ${source} must carry exactly version and commits`);
  }
  if (parsed.version !== ARCHIVE_VERSION) {
    throw new Error(`doc-commit-provenance: ${source} has unsupported version ${JSON.stringify(parsed.version)} (expected ${ARCHIVE_VERSION})`);
  }
  if (!Array.isArray(parsed.commits)) throw new Error(`doc-commit-provenance: ${source} commits must be an array`);
  const rows = new Map();
  let previous = null;
  parsed.commits.forEach((record, index) => {
    const label = `${source} commits[${index}]`;
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error(`${label} must be an object`);
    const keys = Object.keys(record).sort();
    if (keys.length !== 2 || keys[0] !== 'contentBase64' || keys[1] !== 'oid') {
      throw new Error(`${label} must carry exactly oid and contentBase64`);
    }
    const { oid, contentBase64 } = record;
    if (typeof oid !== 'string' || !FULL_OBJECT_ID_RE.test(oid)) {
      throw new Error(`${label}.oid must be a full lowercase 40- or 64-character object ID`);
    }
    // Strictly ascending full IDs: the writer sorts, so an archive that is not in order
    // was not produced by this generator and is refused rather than silently accepted.
    if (previous !== null && !(previous < oid)) {
      throw new Error(`${source} records must be strictly ascending by object ID: ${oid} does not follow ${previous}`);
    }
    if (typeof contentBase64 !== 'string' || !CANONICAL_BASE64_RE.test(contentBase64)) {
      throw new Error(`${label}.contentBase64 must be canonical base64`);
    }
    const payload = Buffer.from(contentBase64, 'base64');
    if (payload.toString('base64') !== contentBase64) throw new Error(`${label}.contentBase64 is not canonical base64`);
    if (rows.has(oid)) throw new Error(`${source} lists object ID ${oid} more than once`);
    assertCommitPayload(payload, oid, label);
    rows.set(oid, payload);
    previous = oid;
  });
  return rows;
}

// Read-only location check shared by the reader and the writer: a symlinked archive,
// or a docs directory that resolves outside the repository, is refused before
// anything is read or written through it.
function assertArchiveLocation(repoRoot) {
  const file = archivePath(repoRoot);
  const directory = path.dirname(file);
  let directoryStat = null;
  try {
    directoryStat = fs.lstatSync(directory);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (directoryStat && directoryStat.isSymbolicLink() && !isInside(fs.realpathSync(repoRoot), fs.realpathSync(directory))) {
    throw new Error(`doc-commit-provenance: ${directory} resolves outside the repository`);
  }
  let stat = null;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (stat && stat.isSymbolicLink()) throw new Error(`doc-commit-provenance: ${file} must not be a symbolic link`);
  if (stat && !stat.isFile()) throw new Error(`doc-commit-provenance: ${file} must be a regular file`);
}

/**
 * the checked-in archive as Map(full object ID -> exact raw commit payload
 * Buffer). An absent archive is an empty map; a present but malformed, corrupted or
 * mismatching archive is an error (never an empty-map fallback), so a tampered record
 * can never silently qualify a citation.
 */
function readCommitArchive(repoRoot) {
  const file = archivePath(repoRoot);
  assertArchiveLocation(repoRoot);
  if (!fs.existsSync(file)) return new Map();
  return parseCommitArchive(fs.readFileSync(file, 'utf8'), file);
}

// Refuses configured legacy graft files instead of traversing rewritten history: a
// graft rewires ancestry locally, which would make a non-portable citation look
// reachable from HEAD.
function assertNoGrafts(repoRoot, execFile) {
  if (String(process.env.GIT_GRAFT_FILE || '').length > 0) {
    throw new Error('doc-commit-provenance: GIT_GRAFT_FILE is configured; refusing to traverse local grafts (unset it and re-run)');
  }
  const reported = runGit(execFile, repoRoot, ['rev-parse', '--git-path', 'info/grafts']).trim();
  if (!reported) return;
  const graftFile = path.isAbsolute(reported) ? reported : path.resolve(repoRoot, reported);
  if (fs.existsSync(graftFile) && fs.readFileSync(graftFile).length > 0) {
    throw new Error(`doc-commit-provenance: legacy graft file ${graftFile} is non-empty; refusing to traverse local grafts`);
  }
}

// One traversal per corpus (never one per citation).
function headAncestryIds(repoRoot, execFile) {
  const ids = new Set();
  for (const line of runGit(execFile, repoRoot, ['rev-list', 'HEAD']).split('\n')) {
    const id = line.trim();
    if (!id) continue;
    if (!FULL_OBJECT_ID_RE.test(id)) throw new Error(`doc-commit-provenance: unexpected rev-list output ${JSON.stringify(id)}`);
    ids.add(id);
  }
  return ids;
}

// a shallow clone omits the very ancestry the reachability check relies on, so it
// needs an explicit full-history fetch -- this module never fetches, and never silently
// treats incomplete history as a missing citation. One probe per corpus.
function assertFullHistory(repoRoot, execFile) {
  const answer = runGit(execFile, repoRoot, ['rev-parse', '--is-shallow-repository']).trim();
  if (answer === 'true') {
    throw new Error('doc-commit-provenance: this is a shallow repository; run `git fetch --unshallow` for full history before validating or capturing commit citations');
  }
  if (answer !== 'false') {
    throw new Error(`doc-commit-provenance: unexpected --is-shallow-repository output ${JSON.stringify(answer)}`);
  }
}

// One batch per corpus: raw object type plus the full ID an abbreviation names, used
// only for diagnostics (a local object that is not portable is reported as a local
// object, never promoted to a portable citation).
function localObjectIdentities(spellings, repoRoot, execFile) {
  const identities = new Map();
  if (!spellings.length) return identities;
  const output = runGit(execFile, repoRoot, ['cat-file', '--batch-check=%(objecttype) %(objectname)'], {
    input: `${spellings.join('\n')}\n`,
  });
  const lines = output.split('\n');
  spellings.forEach((spelling, index) => {
    const tokens = (lines[index] || '').split(' ');
    if (tokens.length !== 2) {
      identities.set(spelling, { type: 'unknown' });
      return;
    }
    if (tokens[1] === 'missing' || tokens[1] === 'ambiguous') {
      identities.set(spelling, { type: tokens[1] });
      return;
    }
    identities.set(spelling, { type: tokens[0], oid: tokens[1] });
  });
  return identities;
}

function classifyCommitReference(spelling, { ancestry, portable, locals }) {
  const matches = portable.filter((oid) => oid.startsWith(spelling));
  if (matches.length > 1) return { oid: null, status: 'ambiguous' };
  if (matches.length === 1) return { oid: matches[0], status: ancestry.has(matches[0]) ? 'reachable' : 'archived' };
  const local = locals.get(spelling);
  if (!local || local.type === 'unknown' || local.type === 'missing') return { oid: null, status: 'missing' };
  // A blob, tree, annotated-tag object or locally ambiguous prefix is not a commit ID.
  if (local.type !== 'commit') return { oid: null, status: 'invalid' };
  return { oid: local.oid, status: 'unretained' };
}

/**
 * Map(input spelling -> { oid, status }), status in reachable | archived |
 * missing | unretained | ambiguous | invalid. Spellings keep their input order and
 * duplicates collapse. Prefix identity is decided on the deduplicated union of HEAD
 * ancestry and archived full IDs only -- an unrelated local object can neither add a
 * candidate nor create ambiguity.
 *
 * @param {string[]} shas
 * @param {string} repoRoot
 * @param {{execFile?:Function, archive?:Map<string,Buffer>}} [options]
 */
function resolveCommitReferences(shas, repoRoot, { execFile = execFileSync, archive = null } = {}) {
  const spellings = [...new Set((Array.isArray(shas) ? shas : []).map((sha) => String(sha).trim()).filter(Boolean))];
  const resolved = new Map();
  if (!spellings.length) return resolved;
  const candidates = [];
  for (const spelling of spellings) {
    if (COMMIT_ID_SPELLING_RE.test(spelling)) candidates.push(spelling);
    else resolved.set(spelling, { oid: null, status: 'invalid' });
  }
  if (candidates.length) {
    assertNoGrafts(repoRoot, execFile);
    assertFullHistory(repoRoot, execFile);
    const ancestry = headAncestryIds(repoRoot, execFile);
    const rows = archive || readCommitArchive(repoRoot);
    const portable = [...new Set([...ancestry, ...rows.keys()])].sort();
    const locals = localObjectIdentities(candidates, repoRoot, execFile);
    for (const spelling of candidates) resolved.set(spelling, classifyCommitReference(spelling, { ancestry, portable, locals }));
  }
  return new Map(spellings.map((spelling) => [spelling, resolved.get(spelling)]));
}

/**
 * Compatibility wrapper for the old boolean contract: true only for a reference that
 * resolves to a HEAD-reachable or archived commit. It uses the portable resolver
 * above -- there is no second, weaker checker.
 */
function commitReferencesExist(shas, repoRoot, { execFile = execFileSync } = {}) {
  const resolved = resolveCommitReferences(shas, repoRoot, { execFile });
  const exists = new Map();
  for (const [spelling, entry] of resolved) exists.set(spelling, entry.status === 'reachable' || entry.status === 'archived');
  return exists;
}

function serializeCommitArchive(rows) {
  const commits = [...rows.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([oid, payload]) => ({ oid, contentBase64: payload.toString('base64') }));
  return `${JSON.stringify({ version: ARCHIVE_VERSION, commits }, null, 2)}\n`;
}

function readCommitPayload(repoRoot, execFile, oid) {
  const raw = runGit(execFile, repoRoot, ['cat-file', 'commit', oid], { binary: true });
  const payload = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
  // capture the ORIGINAL bytes and independently re-derive the object ID, so a
  // replacement object or any other rewrite can never be archived under the original
  // ID.
  const recomputed = hashObjectPayload(payload, oid.length);
  if (recomputed !== oid) {
    throw new Error(`doc-commit-provenance: ${oid} read back as ${recomputed}; refusing to archive rewritten bytes`);
  }
  // A matching object ID proves the bytes are what they claim to be, not that they are a
  // commit: `git hash-object -t commit --literally` stores any payload under type commit.
  // Structure is therefore checked here, BEFORE any publication, so capture can never
  // replace a good archive with a payload a later read would reject.
  assertCommitPayload(payload, oid, `doc-commit-provenance: ${oid} is not a well-formed commit`);
  return payload;
}

function acquireArchiveLock(lockFile) {
  try {
    return fs.openSync(lockFile, 'wx', 0o644);
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new Error(`doc-commit-provenance: another writer holds ${lockFile}; refusing to publish (no automatic retry)`);
    }
    throw error;
  }
}

// Removes only this call's own temporary descriptor/path and lock (both were created
// exclusively with 'wx', so no other writer's file can be removed here) and returns
// every cleanup failure instead of swallowing it. Nulling each field first keeps a
// second call a no-op.
function releaseOwnedPaths(owned, lockFile) {
  const errors = [];
  const guard = (action) => {
    try {
      action();
    } catch (error) {
      if (error.code !== 'ENOENT') errors.push(error);
    }
  };
  // A still-owned temporary descriptor is closed first (cleared before the close so a
  // failed close is never retried), then the temporary pathname, then the lock.
  if (owned.temporaryDescriptor !== null) {
    const temporaryDescriptor = owned.temporaryDescriptor;
    owned.temporaryDescriptor = null;
    guard(() => fs.closeSync(temporaryDescriptor));
  }
  if (owned.temporary !== null) {
    const temporary = owned.temporary;
    owned.temporary = null;
    guard(() => fs.unlinkSync(temporary));
  }
  if (owned.descriptor !== null) {
    const descriptor = owned.descriptor;
    owned.descriptor = null;
    guard(() => fs.closeSync(descriptor));
    guard(() => fs.unlinkSync(lockFile));
  }
  return errors;
}

/**
 * capture every cited commit that is resolvable but not reachable from HEAD, from
 * the original raw Git bytes, and merge the records into docs/commit-provenance.json.
 * Missing, invalid or ambiguous inputs fail before publication and leave the previous
 * archive untouched. Publication is an exclusive sibling lock + reload/validate under
 * that lock + atomic rename; a repeated invocation with nothing new leaves the exact
 * file bytes unchanged.
 *
 * @param {string[]} shas
 * @param {string} repoRoot
 * @param {{execFile?:Function}} [options]
 * @returns {{archivePath:string, added:string[], changed:boolean}}
 */
function captureCommitArchive(shas, repoRoot, { execFile = execFileSync } = {}) {
  const file = archivePath(repoRoot);
  assertArchiveLocation(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lockFile = `${file}.lock`;
  const owned = { descriptor: null, temporary: null, temporaryDescriptor: null };
  let result = null;
  let failure = null;
  try {
    owned.descriptor = acquireArchiveLock(lockFile);
    const existing = readCommitArchive(repoRoot); // reload + validate under the lock
    const resolved = resolveCommitReferences(shas, repoRoot, { execFile, archive: existing });
    const blocked = [...resolved]
      .filter(([, entry]) => entry.status !== 'reachable' && entry.status !== 'archived' && entry.status !== 'unretained');
    if (blocked.length) {
      const details = blocked.map(([spelling, entry]) => {
        if (entry.status === 'missing') return `${spelling} does not exist in this repo`;
        if (entry.status === 'ambiguous') return `${spelling} is an ambiguous abbreviation`;
        return `${spelling} is not a commit ID`;
      });
      throw new Error(`doc-commit-provenance: cannot capture ${blocked.length} citation(s): ${details.join('; ')}`);
    }
    const rows = new Map(existing); // uncited earlier records survive incremental capture
    const added = [];
    for (const [spelling, entry] of resolved) {
      if (entry.status !== 'unretained') continue;
      rows.set(entry.oid, readCommitPayload(repoRoot, execFile, entry.oid));
      added.push(entry.oid);
    }
    const serialized = serializeCommitArchive(rows);
    const current = fs.existsSync(file) ? fs.readFileSync(file) : null;
    if (current && current.equals(Buffer.from(serialized, 'utf8'))) {
      result = { archivePath: file, added: [], changed: false };
    } else {
      const temporary = `${file}.${crypto.randomUUID()}.tmp`;
      // the exclusive open comes FIRST and only then does this call own the
      // pathname. Assigning ownership before the open would let a refusal (EEXIST --
      // a foreign file already at this name) make cleanup unlink a file this call
      // never created.
      const temporaryDescriptor = fs.openSync(temporary, 'wx', 0o644);
      owned.temporary = temporary;
      owned.temporaryDescriptor = temporaryDescriptor;
      fs.writeFileSync(temporaryDescriptor, serialized);
      // Ownership of the descriptor is dropped BEFORE the close: if closeSync reports
      // an error the descriptor may already be closed, and a retry would double-close.
      owned.temporaryDescriptor = null;
      fs.closeSync(temporaryDescriptor);
      // Rename only after a successful close; the pathname is still ours until then.
      fs.renameSync(temporary, file);
      owned.temporary = null;
      result = { archivePath: file, added, changed: true };
    }
  } catch (error) {
    failure = error;
  }
  // Cleanup runs on both paths and is never silent: a failed operation keeps its own
  // message as the leading text and carries the cleanup causes alongside it, so neither a
  // lost lock/temporary nor the original error is dropped.
  const cleanupErrors = releaseOwnedPaths(owned, lockFile);
  if (failure !== null) {
    if (!cleanupErrors.length) throw failure;
    throw new AggregateError(
      [failure, ...cleanupErrors],
      `${failure.message}; additionally archive lock/temporary cleanup failed: ${cleanupErrors.map((cause) => cause.message).join('; ')}`,
    );
  }
  if (cleanupErrors.length) {
    throw new AggregateError(
      cleanupErrors,
      `doc-commit-provenance: archive lock/temporary cleanup failed: ${cleanupErrors.map((cause) => cause.message).join('; ')}`,
    );
  }
  return result;
}

module.exports = {
  captureCommitArchive,
  commitReferencesExist,
  readCommitArchive,
  resolveCommitReferences,
};
