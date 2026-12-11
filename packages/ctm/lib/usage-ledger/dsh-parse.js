'use strict';

// DeepSeek Harness (`dsh`) usage-row parser for the usage ledger (design
// (`dsh`) usage-row parser for the usage ledger .
//
// ONE source of dsh spend is the model proxy's per-request file
// `<dataDir>/dsh-usage/<ctmSessionId>.jsonl` (written by lib/acp/dsh-usage-log.js; that contract is
// -- this parser reads it, it never redefines it). One JSON object per line
//
//   {"ts":"<ISO-8601 UTC>","requestId":"<id>","model":"<wire model id>","input_tokens":N,
//    "output_tokens":N,"cache_read_input_tokens":N,"cache_creation_input_tokens":N}
//
// A line that is not JSON, or is JSON that is not an object, carries no call: the reader counts it
// (usage_files.skipped_lines) and keeps going. Nothing a malformed line says is ever guessed at.
//
// Pure by construction: it takes an already-parsed JSON object per line and returns facts. No fs, no
// DB, no try/catch (the caller owns the read loop and the JSON.parse), exactly like codex-parse.js.
//
// Unlike a Claude/Codex transcript this file is APPEND-ONLY and holds nothing but calls, so there is
// no turn, prompt, spawn, delegation or agent fact to derive from it:
//   * `prompt_id` is NULL. The file states spend, not conversation; inventing a prompt identity from
//     a request id would claim an attribution the source cannot support.
//   * `agent_id` is '' -- the ledger's convention for the SESSION's main agent (the same spelling
//     claude-parse.js uses for a root transcript). dsh has no sub-agents of its own.
//
// Identity: `requestId` IS the call's identity (the contract says so), so the call key is
// `dsh:<requestId>` and the same id written twice is ONE call. The id is also stored beside the key
// as `request_id`, the evidence column every provider's call row carries.

// The directory whose `*.jsonl` files are dsh usage rows (ingest.js decides the provider by it).
const DSH_USAGE_DIR_NAME = 'dsh-usage';
const DSH_CALL_KEY_PREFIX = 'dsh:';

/**
 * The CTM session id a dsh usage file belongs to: its own file name without the extension (the
 * frozen contract of lib/acp/dsh-usage-log.js -- the name IS the id, never a directory lookup).
 *
 * @param {string} filePath
 * @returns {string|null}
 */
function dshFileSessionId(filePath) {
  const clean = String(filePath || '').replace(/\\/g, '/');
  const base = clean.slice(clean.lastIndexOf('/') + 1);
  const match = /^(.+)\.jsonl$/.exec(base);
  return match ? match[1] : null;
}

// Non-negative integer token count. A missing, malformed or negative value is 0 -- the columns are
// NOT NULL integers where 0 already means "the provider reported nothing", never a separate state.
function count(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

// The call's identity. An absent or non-string `requestId` names no call the proxy could have
// written twice under one id, so the LINE OFFSET stands in: it is stable for a given append-only
// file, so a re-read of the same bytes keys identically instead of minting a second call.
function callKeyFor(requestId, lineOffset) {
  const id = typeof requestId === 'string' ? requestId : (typeof requestId === 'number' && Number.isFinite(requestId) ? String(requestId) : '');
  return id === '' ? `${DSH_CALL_KEY_PREFIX}line:${lineOffset}` : `${DSH_CALL_KEY_PREFIX}${id}`;
}

// The call-row shape the store accepts, field for field the shape codex-parse.js hands it.
//   * `input` is the UNCACHED input: the Anthropic Messages API (what dsh speaks) reports
//     `input_tokens` WITHOUT the cache read/creation halves, so nothing is subtracted here (Codex's
//     OpenAI-shaped totals, which DO include the cached prefix, are the case that subtracts).
//   * `cache_write_1h` is 0: the contract carries one cache-creation count, and the 5-minute bucket
//     is the only one that backs it.
function callRowFromRow(record, { callKey, requestId, sessionId, lineOffset }) {
  return {
    call_key: callKey,
    provider: 'dsh',
    session_id: sessionId,
    // '' is the session's MAIN agent (the ledger convention, see claude-parse.js).
    agent_id: '',
    // No prompt attribution is derivable from a usage row alone (see the header).
    prompt_id: null,
    ts: Date.parse(record.ts) || 0,
    model: typeof record.model === 'string' && record.model !== '' ? record.model : null,
    input: count(record.input_tokens),
    output: count(record.output_tokens),
    cache_read: count(record.cache_read_input_tokens),
    cache_write_5m: count(record.cache_creation_input_tokens),
    cache_write_1h: 0,
    reasoning: 0,
    // A dsh row IS the final reading of its own request: the proxy writes it once, when the request
    // completed, so the counts are never a lower bound on a response still being streamed.
    output_final: 1,
    basis: 'record',
    request_id: requestId,
    line_offset: lineOffset,
  };
}

/**
 * @param {{sessionId?: string|null, state?: object|null}} [options]
 *   `sessionId` is the CTM session id every call of this file belongs to (its file name).
 *   `state` is the checkpoint's parse state. This parser derives nothing across lines, so the state
 *   is carried only to keep the checkpoint shape identical to the other parsers'.
 */
function createDshFileParser({ sessionId = null, state = null } = {}) {
  const persisted = state && typeof state === 'object' ? state : {};
  let calls = [];
  // The ids this pass has already emitted: a repeated requestId is ONE call, not two rows the store
  // would then have to collapse. Cleared per drain (the batch is the dedup window); a duplicate that
  // straddles a slice boundary still collapses in the store, whose call_key is the durable identity.
  let seen = new Set();

  function line(record, lineOffset) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return;
    const offset = Number(lineOffset) || 0;
    const callKey = callKeyFor(record.requestId, offset);
    if (seen.has(callKey)) return;
    seen.add(callKey);
    calls.push(callRowFromRow(record, {
      callKey,
      requestId: typeof record.requestId === 'string' ? record.requestId : (typeof record.requestId === 'number' && Number.isFinite(record.requestId) ? String(record.requestId) : null),
      sessionId,
      lineOffset: offset,
    }));
  }

  function drain() {
    const out = {
      calls,
      // dsh states spend only: no prompt, spawn, alias, delegation, attempt or agent fact exists in
      // this source, and an empty array is the honest answer for each (never a fabricated one).
      prompts: [],
      aliases: [],
      spawns: [],
      delegations: [],
      attempts: [],
      agents: [],
      reported: null,
      state: persisted,
    };
    calls = [];
    seen = new Set();
    return out;
  }

  return { line, drain };
}

module.exports = {
  createDshFileParser,
  dshFileSessionId,
  callKeyFor,
  DSH_USAGE_DIR_NAME,
  DSH_CALL_KEY_PREFIX,
};
