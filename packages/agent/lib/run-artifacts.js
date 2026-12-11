'use strict';

// Run artifacts — where skill/job failure detail lives.
//
// The brain's storage-minimization contract keeps error bodies
// and captured output OUT of DB rows: `skill_executions` stores fixed aggregates
// only (status, duration_ms, model, error_class, artifact_path) and its `error` /
// decision_reason columns stay NULL — asserted by
// tests-integration/skill-exec-decision-reason.test.js. This module is the file side
// of that split.
//
// Layout: <Memda data dir>/run-artifacts/<kind>/<id>.log, dir 0700, file 0600,
// written atomically (tmp + rename). The whole file is capped at 64 KiB; when the
// output does not fit, its FRONT is dropped (the tail is what names the failure).
//
// Layout note: this file may not require brain.js or loops/brain-write (the lib
// layer rule in lint/dependency-rules.json); base-directory resolution therefore
// goes through the shared env-flags parser, exactly like brain.js's DATA_DIR does.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { strFlag } = require('./env-flags');

const RUN_ARTIFACTS_DIRNAME = 'run-artifacts';
const MAX_ARTIFACT_BYTES = 65536;
const OUTPUT_MARKER = '\n--- output (tail) ---\n';
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const KINDS = new Set(['skill', 'job']);
// A freshly written artifact must survive at least this long, so a retention pass
// racing the writer's writeRunArtifact → insertSkillExecution pair cannot reclaim
// a file whose row has not landed yet.
const DEFAULT_MIN_AGE_MS = 60 * 60 * 1000;

function memdaDataDir() {
  const configured = strFlag('MEMDA_DATA_DIR', '');
  return configured || path.join(os.homedir(), '.memda', 'data');
}

function runArtifactsRoot() {
  return path.join(memdaDataDir(), RUN_ARTIFACTS_DIRNAME);
}

// Trim a byte slice back to a UTF-8 boundary so a cap never emits a broken
// character. Only the leading continuation bytes (0b10xxxxxx) can be orphaned by
// a tail-slice; a trailing partial sequence is harmless once decoded.
function trimToUtf8Boundary(buf) {
  let start = 0;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return start === 0 ? buf : buf.subarray(start);
}

function composeArtifactBody({ error = '', output = '' } = {}) {
  const errBuf = Buffer.from(String(error ?? ''), 'utf8');
  if (errBuf.length >= MAX_ARTIFACT_BYTES) return errBuf.subarray(0, MAX_ARTIFACT_BYTES);
  const outBuf = Buffer.from(String(output ?? ''), 'utf8');
  if (outBuf.length === 0) return errBuf;
  const budget = MAX_ARTIFACT_BYTES - errBuf.length - Buffer.byteLength(OUTPUT_MARKER, 'utf8');
  const tail = outBuf.length > budget ? trimToUtf8Boundary(outBuf.subarray(outBuf.length - Math.max(budget, 0))) : outBuf;
  return Buffer.concat([errBuf, Buffer.from(OUTPUT_MARKER, 'utf8'), tail]);
}

/**
 * Write one run artifact and return its absolute path.
 * Throws only on a bad `kind`/`id` or an unusable data dir — callers treat a
 * failure here as non-fatal to the run itself (REPORT disposition).
 */
function writeRunArtifact({ kind, id, error = '', output = '' } = {}) {
  if (!KINDS.has(kind)) throw new Error(`run-artifacts: kind must be one of ${[...KINDS].join('|')} (got ${JSON.stringify(kind)})`);
  const artifactId = String(id ?? '');
  if (!ID_PATTERN.test(artifactId)) {
    throw new Error(`run-artifacts: id must match ${ID_PATTERN} (got ${JSON.stringify(id)})`);
  }
  const dir = path.join(runArtifactsRoot(), kind);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* expected: best-effort mode tighten on filesystems without POSIX modes */ }
  const target = path.join(dir, `${artifactId}.log`);
  const tmp = path.join(dir, `.${artifactId}.${process.pid}.${Date.now().toString(36)}.tmp`);
  fs.writeFileSync(tmp, composeArtifactBody({ error, output }), { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch { /* expected: best-effort mode tighten (umask may have widened it) */ }
  fs.renameSync(tmp, target);
  return target;
}

/**
 * Read back an artifact. Returns null when the file is missing; throws when the
 * path resolves outside `<data dir>/run-artifacts` (traversal guard).
 */
function readRunArtifact(artifactPath) {
  const root = path.resolve(runArtifactsRoot());
  const resolved = path.resolve(String(artifactPath ?? ''));
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`run-artifacts: refusing to read outside ${root}: ${artifactPath}`);
  }
  if (!fs.existsSync(resolved)) return null;
  return fs.readFileSync(resolved, 'utf8');
}

/**
 * Delete every `<kind>` artifact whose id is not in `keepIds`. Returns the count deleted.
 *
 * `minAgeMs` guards the write-then-insert ordering at every failure site: the
 * writer calls writeRunArtifact FIRST and insertSkillExecution SECOND, so a
 * retention pass landing in between would see a referenced-on-disk file with no
 * row yet and reclaim a live artifact. Skipping files younger than the guard
 * closes that window — the next sweep collects anything genuinely orphaned.
 * `minAgeMs <= 0` disables the guard entirely (no age filter).
 */
function pruneRunArtifacts({ kind, keepIds, minAgeMs = DEFAULT_MIN_AGE_MS } = {}) {
  if (!KINDS.has(kind)) throw new Error(`run-artifacts: kind must be one of ${[...KINDS].join('|')} (got ${JSON.stringify(kind)})`);
  const keep = keepIds instanceof Set ? keepIds : new Set(keepIds || []);
  const dir = path.join(runArtifactsRoot(), kind);
  if (!fs.existsSync(dir)) return 0;
  const minAge = Number(minAgeMs) || 0;
  const cutoff = minAge > 0 ? Date.now() - minAge : Infinity;
  let deleted = 0;
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.endsWith('.log')) continue;
    if (keep.has(entry.slice(0, -'.log'.length))) continue;
    const full = path.join(dir, entry);
    let mtimeMs;
    try { mtimeMs = fs.statSync(full).mtimeMs; } catch { continue; /* expected: file vanished between readdir and stat (concurrent prune) — nothing to reclaim */ }
    if (mtimeMs > cutoff) continue;
    try { fs.unlinkSync(full); deleted += 1; } catch { /* expected: concurrent prune/writer race — the next sweep retries */ }
  }
  return deleted;
}

// One small pure classifier, so every failure site agrees on the class vocabulary.
// Order matters: a message can match several patterns (an auth failure inside a
// timed-out probe, say); the list below is the precedence the redesign's Jobs view
// groups by.
const ERROR_CLASS_RULES = [
  ['readonly_db', /readonly database/i],
  ['timeout', /timed? ?out|ETIMEDOUT/i],
  ['auth', /401|403|invalid_auth|not_authed|token|team_access_not_granted/i],
  ['rate_limited', /429|rate.?limit/i],
];

/** Classify a skill/job failure into the shared error-class vocabulary. */
function classifySkillError(errOrMessage) {
  const text = typeof errOrMessage === 'string'
    ? errOrMessage
    : String((errOrMessage && (errOrMessage.message || errOrMessage.error)) || errOrMessage || '');
  for (const [name, pattern] of ERROR_CLASS_RULES) {
    if (pattern.test(text)) return name;
  }
  return 'internal';
}

module.exports = {
  MAX_ARTIFACT_BYTES,
  OUTPUT_MARKER,
  runArtifactsRoot,
  writeRunArtifact,
  readRunArtifact,
  pruneRunArtifacts,
  classifySkillError,
};
