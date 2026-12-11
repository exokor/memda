'use strict';

// The Memda-facing corpus route:
//
//   POST /api/session/source-corpus   { ctm_session_id, draft, budget_chars?, owner_turns?, owner_verify_text? }
//     200  { ok: true, passages, quantities, stats, gaps, remote }
//          …plus `owner_passages` when `owner_turns` is true
//          …plus `owner_text_found` when `owner_verify_text` is present
//     404  { ok: false, code: 'session_not_found' }   400 { ok: false, code: 'draft_required' }
//     400  { ok: false, code: 'owner_turns_invalid' }  (owner_turns present and not a boolean)
//     400  { ok: false, code: 'owner_verify_text_invalid' }             (present, not a string, or > 4000)
//     400  { ok: false, code: 'owner_verify_text_requires_owner_turns' } (present without owner_turns: true)
//
// `owner_turns: true` additionally
// returns `owner_passages` — the family ROOT session's plain user prompts, selected by the corpus's own
// retrieval in a separate pool. The flag defaults to false, and a false (or absent) flag leaves every
// byte of the response unchanged.
//
// `owner_verify_text` is the
// verbatim proof — a string of at most MAX_OWNER_TURN_CHARS characters, valid only with `owner_turns:
// true`. When present the response adds `owner_text_found`, true when the whitespace-normalised text is
// an exact substring of some root owner prompt's whitespace-normalised FULL text (before the 4000-char
// truncation the retrieval pool applies). Absent, the response and the scan are byte-identical to today.
//
// It authenticates with the SAME runtime bearer its siblings in lib/api/agent-memory.js use (loopback
// alone is not authorization, because a session id is a claim, not authentication), and it writes
// NOTHING: the response body is the only place source text leaves the worker.

const { resolveRuntimeGoalToken, equalToken } = require('../runtime-goal-api');
const defaultFamily = require('../source-corpus/family');
const defaultClient = require('../source-corpus/client');
// The one owner-prompt bound, shared with the scanner's truncation point.
const { MAX_OWNER_TURN_CHARS } = require('../source-corpus/scan');

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res, status, body) {
  if (res.headersSent || res.writableEnded || res.destroyed) return false;
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
  return true;
}

function bearerOf(req) {
  return String((req && req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '');
}

function requireRuntimeBearer(req, res) {
  const expected = resolveRuntimeGoalToken(process.env);
  const bearer = bearerOf(req);
  if (!expected || !bearer || !equalToken(bearer, expected)) {
    sendJson(res, 401, { ok: false, error: 'caller_unauthenticated' });
    return false;
  }
  return true;
}

// Bounded JSON body reader: resolves the parsed payload, or null after answering 400 (malformed JSON /
// over the cap). Never throws.
function readJsonBody(req, res) {
  return new Promise((resolve) => {
    const chunks = [];
    let bytes = 0;
    let done = false;
    const finish = (value) => { if (done) return; done = true; resolve(value); };
    req.on('data', (chunk) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      bytes += buf.length;
      if (bytes > MAX_BODY_BYTES) { sendJson(res, 400, { ok: false, error: 'body_too_large' }); finish(null); return; }
      chunks.push(buf);
    });
    req.on('aborted', () => finish(null));
    req.on('error', () => finish(null));
    req.on('end', () => {
      if (done) return;
      const body = Buffer.concat(chunks).toString('utf8');
      let payload;
      try { payload = body ? JSON.parse(body) : {}; }
      catch { sendJson(res, 400, { ok: false, error: 'malformed_json' }); finish(null); return; }
      finish(payload && typeof payload === 'object' ? payload : {});
    });
  });
}

function hasTable(db, name) {
  try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name); } catch { return false; }
}

function sessionKnown(db, ctmSessionId) {
  const id = String(ctmSessionId);
  if (hasTable(db, 'ctm_sessions')) {
    try { if (db.prepare('SELECT 1 FROM ctm_sessions WHERE id = ?').get(id)) return true; } catch { /* expected: a schema without this table */ }
  }
  if (hasTable(db, 'worker_sessions')) {
    try { if (db.prepare('SELECT 1 FROM worker_sessions WHERE ctm_session_id = ?').get(id)) return true; } catch { /* expected: a schema without this table */ }
  }
  return false;
}

// The ROOT session of the family — the session the owner actually typed into — comes from
// `resolveFamily`'s own parent-chain walk (lib/source-corpus/family.js, returned as `root`); a check run
// by a delegated worker therefore reads the root's owner prompts, never the worker's own.

// The CORE handle (fleet.js's `_coreHandle` shape): ctm_sessions, agent_sessions, worker_sessions and the
// ensure-only program tables are all core tables, so the base handle would answer "no such table" on a
// flipped install. Falls back to getDb() only when the module exports no domain resolver at all.
function databaseFor(deps) {
  if (deps.db) return deps.db;
  const dbModule = require('../../db');
  if (dbModule && typeof dbModule.getDomainDb === 'function') return dbModule.getDomainDb('core');
  return dbModule.getDb();
}

async function handleSourceCorpus(req, res, deps = {}) {
  if (!requireRuntimeBearer(req, res)) return true;
  const payload = await readJsonBody(req, res);
  if (payload === null) return true; // already answered 400

  const draft = payload.draft;
  if (typeof draft !== 'string' || draft.trim() === '') {
    sendJson(res, 400, { ok: false, code: 'draft_required' });
    return true;
  }
  // `owner_turns` is optional and boolean. Absent/false keeps today's response byte-identical;
  // anything present but not a boolean is a client error in the route's own code style. Checked with
  // the other request-shape fields, before the session lookup.
  if (payload.owner_turns !== undefined && typeof payload.owner_turns !== 'boolean') {
    sendJson(res, 400, { ok: false, code: 'owner_turns_invalid' });
    return true;
  }
  const ownerTurns = payload.owner_turns === true;
  // `owner_verify_text` is optional, a string of at most MAX_OWNER_TURN_CHARS, and is
  // only meaningful beside `owner_turns: true`. Checked here with the other request-shape fields, before
  // the session lookup; a malformed value, or one without its flag, is a client error in the route's own
  // code style. The flag precondition is tested first, so a value sent without
  // `owner_turns: true` is reported as the flag error whatever its type. Absent, everything below is
  // exactly the scan path.
  let ownerVerifyText;
  if (payload.owner_verify_text !== undefined) {
    if (!ownerTurns) {
      sendJson(res, 400, { ok: false, code: 'owner_verify_text_requires_owner_turns' });
      return true;
    }
    if (typeof payload.owner_verify_text !== 'string' || payload.owner_verify_text.length > MAX_OWNER_TURN_CHARS) {
      sendJson(res, 400, { ok: false, code: 'owner_verify_text_invalid' });
      return true;
    }
    ownerVerifyText = payload.owner_verify_text;
  }
  const ctmSessionId = typeof payload.ctm_session_id === 'string' ? payload.ctm_session_id.trim() : '';
  const db = databaseFor(deps);
  if (!ctmSessionId || !sessionKnown(db, ctmSessionId)) {
    sendJson(res, 404, { ok: false, code: 'session_not_found' });
    return true;
  }
  const budgetChars = Number.isFinite(payload.budget_chars) && payload.budget_chars > 0 ? payload.budget_chars : undefined;

  try {
    const family = await (deps.resolveFamily || defaultFamily.resolveFamily)(db, ctmSessionId, deps);
    // The family already walked the parent chain, so its `root` is the session the owner typed
    // into; a resolver that does not carry `root` (an older stub) falls back to the requested session.
    const rootCtmSessionId = ownerTurns ? (family.root || ctmSessionId) : '';
    const scanned = await (deps.scanFamily || defaultClient.scanFamily)(family, { draft, budgetChars, deadlineMs: deps.deadlineMs, scan: deps.scan, ownerTurns, rootCtmSessionId, ownerVerifyText });
    const body = {
      ok: true,
      passages: scanned.passages,
      quantities: scanned.quantities,
      stats: scanned.stats,
      gaps: scanned.gaps,
      remote: family.remote,
    };
    // Added only when asked, so a flag-false body has no `owner_passages` key at all.
    if (ownerTurns) body.owner_passages = Array.isArray(scanned.ownerPassages) ? scanned.ownerPassages : [];
    // The verbatim verdict rides only when the request carried `owner_verify_text`.
    if (ownerVerifyText !== undefined) body.owner_text_found = scanned.ownerTextFound === true;
    sendJson(res, 200, body);
  } catch (error) {
    // REPORT: a failed scan is a typed degradation, never a hung response. Reason code only.
    console.error('[source-corpus] scan failed (reason=source_corpus_failed)');
    sendJson(res, 503, { ok: false, code: 'corpus_unavailable' });
  }
  return true;
}

module.exports = { handleSourceCorpus, requireRuntimeBearer, sessionKnown, MAX_BODY_BYTES };
