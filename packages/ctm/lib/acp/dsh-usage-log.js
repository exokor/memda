'use strict';

// Step 2 — the DeepSeek Harness per-request usage rows.
//
// A dsh session talks to its model through CTM's model proxy with a per-session LEAD token minted by
// `prepareDshRoute` (lib/acp/dsh-route-patch.js). ACP carries no per-request token usage — the wire has
// `usage_update {used,size}` only (context occupancy, not billed tokens) — so CTM's usage ledger, which
// is fed by transcript ingest, never saw dsh spend. The proxy is the one place that sees every
// response's `usage` block, so it appends ONE row per completed request here.
//
// Contract (the seam with the ledger-side parser, lib/usage-ledger/dsh-parse.js — do NOT change it):
//
//   <dataDir>/dsh-usage/<ctmSessionId>.jsonl
//   {"ts":"<ISO-8601 UTC>","requestId":"…","model":"…","input_tokens":N,"output_tokens":N,
//    "cache_read_input_tokens":N,"cache_creation_input_tokens":N}
//
//   * one JSON object per line, UTF-8, `\n`-terminated;
//   * exactly those seven fields — never a token, key, header, prompt or response text;
//   * all four counts are non-negative integers, 0 when the upstream omitted one;
//   * directory 0700 (created on first write), file 0600;
//   * `ctmSessionId` is validated against `/^[A-Za-z0-9_-]{1,128}$/` BEFORE it becomes a file name, so
//     no caller value can traverse out of the directory.
//
// Async fs only (the main-thread lint forbids sync fs under lib/), one append per call, and appends are
// serialized per file through an in-process promise chain so two concurrent requests can never
// interleave partial lines.

const fs = require('node:fs');
const path = require('node:path');

// The exact file-name grammar. A `/`, `.` or NUL can never reach path.join.
const CTM_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const USAGE_DIR_NAME = 'dsh-usage';
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
// A bounded opaque string (the proxy's own request id, or the downstream id it was answered with).
const MAX_OPAQUE_LEN = 200;
// The row's wire model id is a deployment id; the proxy's grammar caps it well below this.
const MAX_MODEL_LEN = 200;

/** @type {Map<string, Promise<void>>} one serialization chain per absolute file path */
const _chains = new Map();

function _count(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n);
}

function _boundedString(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function _message(error) {
  return String((error && error.message) || error || '').slice(0, 200);
}

/**
 * The directory a dsh session's usage rows live in: `<dataDir>/dsh-usage`.
 * @param {string} dataDir
 * @returns {string}
 */
function dshUsageDir(dataDir) {
  return path.join(dataDir, USAGE_DIR_NAME);
}

/**
 * The ONE file a dsh session's usage rows live in: `<dataDir>/dsh-usage/<ctmSessionId>.jsonl`.
 * `ctmSessionId` must already have passed the file-name grammar.
 * @param {string} dataDir
 * @param {string} ctmSessionId
 * @returns {string}
 */
function dshUsagePath(dataDir, ctmSessionId) {
  return path.join(dshUsageDir(dataDir), `${ctmSessionId}.jsonl`);
}

/**
 * Build the exact contract row from a caller's (possibly richer) row object. Every field is
 * whitelisted and coerced here: an extra key on the input can never reach the file, and a missing or
 * malformed count becomes 0 rather than surfacing as `null`/`undefined`/NaN on the line.
 *
 * @param {object} row
 * @returns {{ts:string, requestId:string, model:string, input_tokens:number, output_tokens:number,
 *   cache_read_input_tokens:number, cache_creation_input_tokens:number}}
 */
function buildDshUsageRow(row) {
  const input = row && typeof row === 'object' && !Array.isArray(row) ? row : {};
  return {
    ts: typeof input.ts === 'string' && input.ts ? input.ts : new Date().toISOString(),
    requestId: _boundedString(input.requestId, MAX_OPAQUE_LEN),
    model: _boundedString(input.model, MAX_MODEL_LEN),
    input_tokens: _count(input.input_tokens),
    output_tokens: _count(input.output_tokens),
    cache_read_input_tokens: _count(input.cache_read_input_tokens),
    cache_creation_input_tokens: _count(input.cache_creation_input_tokens),
  };
}

// Serialize per file: the previous append for this path always settles before the next one starts, so
// two concurrent calls produce two whole lines in call order. The stored chain never rejects (the
// caller's own promise is `next`, below), so a failed append cannot poison the ones that follow.
function _serialize(filePath, task) {
  const previous = _chains.get(filePath) || Promise.resolve();
  const next = previous.then(task, task);
  const guard = next.then(() => {}, () => {});
  _chains.set(filePath, guard);
  guard.then(() => {
    if (_chains.get(filePath) === guard) _chains.delete(filePath);
  });
  return next;
}

async function _appendLine(filePath, line) {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true, mode: DIR_MODE });
  // `mode` applies only at CREATION (and is masked by umask), so re-assert both bits: the directory
  // holds a session's spend and the file is never group/world readable.
  await fs.promises.chmod(dir, DIR_MODE);
  await fs.promises.appendFile(filePath, line, { encoding: 'utf8', mode: FILE_MODE });
  await fs.promises.chmod(filePath, FILE_MODE);
}

/**
 * Append ONE contract row for a completed dsh lead request. Never throws: every failure is returned as
 * `{ok:false, reason}` so the proxy can report it without breaking a response that has already gone out.
 *
 * @param {{ dataDir: string, ctmSessionId: string, row: object }} opts
 * @returns {Promise<{ok:true}|{ok:false, reason:string, error?:string}>}
 */
function appendDshUsageRow({ dataDir, ctmSessionId, row } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) return Promise.resolve({ ok: false, reason: 'data_dir_required' });
  if (typeof ctmSessionId !== 'string' || !CTM_SESSION_ID_RE.test(ctmSessionId)) {
    // Refuse BEFORE the id is ever joined into a path: `../x`, an empty string, a 200-character id and
    // anything else outside the grammar write NOTHING.
    return Promise.resolve({ ok: false, reason: 'invalid_ctm_session_id' });
  }
  if (!row || typeof row !== 'object' || Array.isArray(row)) return Promise.resolve({ ok: false, reason: 'invalid_row' });
  const filePath = dshUsagePath(dataDir, ctmSessionId);
  const line = `${JSON.stringify(buildDshUsageRow(row))}\n`;
  return _serialize(filePath, async () => {
    try {
      await _appendLine(filePath, line);
      return { ok: true };
    } catch (error) {
      // REPORT: the caller surfaces the bounded reason through the proxy's own log line; the module
      // itself stays silent and never throws into a response path.
      return { ok: false, reason: 'write_failed', error: _message(error) };
    }
  });
}

module.exports = {
  CTM_SESSION_ID_RE,
  USAGE_DIR_NAME,
  dshUsageDir,
  dshUsagePath,
  buildDshUsageRow,
  appendDshUsageRow,
};
