'use strict';

// Memda's daily
// routing fold (`packages/agent/memory/routing-rules.js`) computes every lead-policy CELL move — a (pair_key,
// cell) promotion to `calibrated` or demotion to `demoted` — and POSTs the whole fold here. CTM fans
// each move out to the EM of every program whose outcome ledger (`program_lane_outcomes`) holds a row
// for that (pair_key, cell): ONE `lead_policy.cell_move` program event per (program, move).
//
//   POST /api/programs/lead-policy/cell-moves
//   body { moves: [{ key, pairKey, cell, from, to, counts: {n, bad, upper95, lower95, breakeven} }] }
//   answer { ok: true, enqueued, programs: [...], skipped }
//
// The event is INFORMATION ONLY. It is classed `ride` by
// lib/program/delivery-class.js and rendered by lib/program/events-render.js, so it never wakes the EM
// for an action it does not have.
//
// AUTH. The caller class is the one Memda's own CTM client uses for its loopback writes: the runtime
// bearer (`packages/agent/memory/ctm-context-client` `_ctmDelegateCall` -> `Authorization: Bearer
// CTM_TOKEN|MEMDA_CTM_TOKEN|CTM_API_TOKEN`). Like lib/api/outcome-facts.js, the route carries NO
// lib/auth-rules row and proves the bearer IN the handler (`requireRuntimeBearer`), so an
// unauthenticated caller is refused even on the box and a browser page served by another local origin
// cannot reach it. A remote caller is refused earlier by the wall's null-rule fallback (403
// `auth_rule_missing`).
//
// `register()` is called UNCONFIGURED by tools/generate-route-golden.js, so it must not touch deps.

const { registerApiRoutes } = require('../api-router');
const { resolveRuntimeGoalToken, equalToken } = require('../runtime-goal-api');
// The ONE cell vocabulary. Reused, never re-spelled: a second copy of these sets could drift
// from the fold that produces the moves.
const { NATURES, RISKS, CELL_STATES } = require('../lane-policy/lead-policy');
const { WORK_TYPES } = require('../lane-review/review-level');
// The CLOSED
// source/reason vocabularies the fold produces, imported from the ONE shared home so this wire validation
// can never spell a value the fold does not.
const { REASONS, BASELINE_SOURCES, B_SOURCES } = require('@memda/shared/lead-policy-roi');
// The CLOSED rule-state vocabulary a MEASURED move's `from`/`to` are checked against
// imported from the ONE shared home (`computeRule`'s own states), so this wire validation can never spell
// a state the fold does not produce.
const { RULE_STATES } = require('@memda/shared/routing-rule-compute');

const CELL_MOVE_KIND = 'lead_policy.cell_move';
// The measured move's WIRE discriminator — Memda's fold tags each measured move
// `kind:'measured'` on the same POST. Its program-event kind is its own (`lead_policy.measured_move`)
// the notice is INFORMATION ONLY, with its own message template, so it does not reuse the cell move's
// line (whose payload it does not carry).
const MEASURED_WIRE_KIND = 'measured';
const MEASURED_MOVE_KIND = 'lead_policy.measured_move';
const PAIR_KEY_RE = /^p_[0-9a-f]{12}$/;
const MAX_MOVES = 200;
// The ROI fields a fold may add to a move. They are OPTIONAL — a post without them (an older
// producer) lands exactly as before — but when present each number must be finite and each source/reason
// must come from its closed vocabulary.
const ROI_NUMBER_FIELDS = Object.freeze(['econ_mean', 'strong_baseline', 'savings_per_lane', 'b']);
const ROI_SOURCE_FIELDS = Object.freeze([['baseline_source', BASELINE_SOURCES], ['b_source', B_SOURCES]]);
// A re-post of the same (program, pair_key, to) inside this window enqueues nothing new (the
// fold itself is idempotent, so this is the safety net for a replayed POST, not the primary dedupe).
const DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;
const CALLER_UNAUTHENTICATED_NEXT_STEP = 'This route needs the CTM runtime bearer; call it through the Memda routing-rules job, not directly.';

let _deps = null;

function configure(deps = {}) {
  _deps = deps;
  return module.exports;
}

function sendJson(res, status, body) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
  return true;
}

function readBody(req) {
  if (_deps && typeof _deps.readJsonRequestBody === 'function') return _deps.readJsonRequestBody(req);
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch (error) { reject(Object.assign(error, { code: 'invalid_json' })); }
    });
    req.on('error', reject);
  });
}

function nowMs() {
  const value = _deps && typeof _deps.now === 'function' ? _deps.now() : Date.now();
  return Number.isFinite(Number(value)) ? Number(value) : Date.now();
}

function coreDb() {
  if (!_deps) return null;
  if (typeof _deps.getCoreDb === 'function') return _deps.getCoreDb();
  return _deps.db || null;
}

/** The runtime bearer Memda sends, checked in the handler (never a remote caller). */
function requireRuntimeBearer(req, res) {
  const expected = (_deps && _deps.token) || resolveRuntimeGoalToken(process.env);
  const bearer = String((req && req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '');
  if (!equalToken(bearer, expected)) {
    sendJson(res, 401, { error: 'caller_unauthenticated', next_step: CALLER_UNAUTHENTICATED_NEXT_STEP });
    return false;
  }
  return true;
}

function invalidRequest(res, field, message) {
  return sendJson(res, 400, { ok: false, error: 'invalid_request', field, message: message || `invalid ${field}` });
}

/** A finite, non-negative number from `counts`, or null when it is absent/unusable. */
function countOf(counts, name) {
  const value = Number(counts == null ? NaN : counts[name]);
  return Number.isFinite(value) ? value : null;
}

/**
 * Validate ONE move. Returns `{ ok:true, move }` or `{ ok:false, field, message }`. Every field is
 * named in the 400, so the fold's producer can point at the offending cell rather than the whole post.
 *
 * The MOVE KIND is the switch. A move that carries no `kind` is a lead-policy CELL move
 * and is validated exactly as before; `kind:'measured'` is validated as a measured
 * move; any other present value is refused, naming `moves[i].kind`.
 */
function validateMove(move, at) {
  if (!move || typeof move !== 'object' || Array.isArray(move)) return { ok: false, field: `moves[${at}]`, message: `moves[${at}] must be an object` };
  const kind = move.kind;
  if (kind === MEASURED_WIRE_KIND) return validateMeasuredMove(move, at);
  if (kind !== undefined && kind !== null && kind !== '') {
    return { ok: false, field: `moves[${at}].kind`, message: `moves[${at}].kind must be "${MEASURED_WIRE_KIND}" when present` };
  }
  return validateCellMove(move, at);
}

/** The lead-policy CELL move — the shape this route has always taken. */
function validateCellMove(move, at) {
  if (typeof move.key !== 'string' || !move.key.trim()) return { ok: false, field: `moves[${at}].key`, message: `moves[${at}].key must be a non-empty string` };
  const pairKey = String(move.pairKey == null ? '' : move.pairKey);
  if (!PAIR_KEY_RE.test(pairKey)) return { ok: false, field: `moves[${at}].pairKey`, message: `moves[${at}].pairKey must match ${PAIR_KEY_RE}` };

  const cell = String(move.cell == null ? '' : move.cell);
  const parts = cell.split('/');
  if (parts.length !== 3 || !parts[0] || !NATURES.includes(parts[1]) || !RISKS.includes(parts[2])) {
    return { ok: false, field: `moves[${at}].cell`, message: `moves[${at}].cell must be <work_type>/<nature>/<risk>` };
  }
  if (parts[0] !== '*' && !WORK_TYPES.includes(parts[0])) {
    return { ok: false, field: `moves[${at}].cell`, message: `moves[${at}].cell names an unknown work_type "${parts[0]}"` };
  }

  const from = String(move.from == null ? '' : move.from);
  if (!CELL_STATES.includes(from)) return { ok: false, field: `moves[${at}].from`, message: `moves[${at}].from is not a cell state` };
  const to = String(move.to == null ? '' : move.to);
  if (!CELL_STATES.includes(to)) return { ok: false, field: `moves[${at}].to`, message: `moves[${at}].to is not a cell state` };

  const counts = move.counts;
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return { ok: false, field: `moves[${at}].counts`, message: `moves[${at}].counts is required` };
  for (const name of ['n', 'bad', 'upper95', 'lower95', 'breakeven']) {
    if (countOf(counts, name) === null) return { ok: false, field: `moves[${at}].counts.${name}`, message: `moves[${at}].counts.${name} must be a number` };
  }

  // The ROI fields. A present number must be finite (a `null` — "not measured" — is fine)
  // a present source/reason must come from its closed vocabulary. The 400 names the exact field.
  for (const name of ROI_NUMBER_FIELDS) {
    const value = move[name];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { ok: false, field: `moves[${at}].${name}`, message: `moves[${at}].${name} must be a finite number` };
    }
  }
  for (const [name, allowed] of ROI_SOURCE_FIELDS) {
    if (move[name] === undefined) continue;
    if (!allowed.includes(move[name])) {
      return { ok: false, field: `moves[${at}].${name}`, message: `moves[${at}].${name} must be one of ${allowed.join('|')}` };
    }
  }
  if (move.reasons !== undefined) {
    if (!Array.isArray(move.reasons) || move.reasons.some((reason) => !REASONS.includes(reason))) {
      return { ok: false, field: `moves[${at}].reasons`, message: `moves[${at}].reasons must be a list of ${REASONS.join('|')}` };
    }
  }

  return {
    ok: true,
    move: { key: move.key, pairKey, cell, from, to, counts, ...roiFieldsOf(move) },
  };
}

/** The present ROI fields of a move, copied verbatim (nothing absent is invented). */
function roiFieldsOf(move) {
  const out = {};
  for (const name of ROI_NUMBER_FIELDS) if (move[name] !== undefined && move[name] !== null) out[name] = move[name];
  for (const [name] of ROI_SOURCE_FIELDS) if (typeof move[name] === 'string') out[name] = move[name];
  if (Array.isArray(move.reasons)) out.reasons = move.reasons.slice();
  return out;
}

/** A bounded, non-empty string, or null. */
function _optText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** A finite number in `[min, max]`, or `fallback` when absent — never a fabricated value. */
function _numberOr(value, min, max, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) return NaN;
  return value;
}

/**
 * Validate ONE MEASURED move. Every field is named in the 400. The rule's key
 * role, job and condition are non-empty strings; `from`/`to` come from the CLOSED rule-state set and must
 * differ; `prefer` is a model id; `incumbent` is optional
 * `{model, route}`; the P-value is a probability in [0,1]; `n_judgeable` is a non-negative count;
 * `cost_ratio` is a non-negative ratio or null. Nothing absent is invented.
 */
function validateMeasuredMove(move, at) {
  const field = (name) => `moves[${at}].${name}`;
  for (const name of ['key', 'role', 'job', 'condition']) {
    if (!_optText(move[name])) return { ok: false, field: field(name), message: `${field(name)} must be a non-empty string` };
  }
  const from = String(move.from == null ? '' : move.from);
  if (!RULE_STATES.includes(from)) return { ok: false, field: field('from'), message: `${field('from')} is not a rule state` };
  const to = String(move.to == null ? '' : move.to);
  if (!RULE_STATES.includes(to)) return { ok: false, field: field('to'), message: `${field('to')} is not a rule state` };
  if (from === to) return { ok: false, field: field('to'), message: `${field('to')} must differ from ${field('from')}` };
  const prefer = _optText(move.prefer);
  if (move.prefer !== undefined && move.prefer !== null && prefer === null) {
    return { ok: false, field: field('prefer'), message: `${field('prefer')} must be a non-empty string` };
  }
  const incumbent = normaliseIncumbent(move.incumbent, at);
  if (incumbent === false) return { ok: false, field: field('incumbent'), message: `${field('incumbent')} must be {model, route}` };
  const p = _numberOr(move.pNonInferior, 0, 1, null);
  if (Number.isNaN(p)) return { ok: false, field: field('pNonInferior'), message: `${field('pNonInferior')} must be a probability in [0,1]` };
  const n = _numberOr(move.n_judgeable, 0, Infinity, 0);
  if (Number.isNaN(n)) return { ok: false, field: field('n_judgeable'), message: `${field('n_judgeable')} must be a non-negative number` };
  const cost = _numberOr(move.cost_ratio, 0, Infinity, null);
  if (Number.isNaN(cost)) return { ok: false, field: field('cost_ratio'), message: `${field('cost_ratio')} must be a non-negative number or null` };
  return {
    ok: true,
    move: {
      kind: MEASURED_WIRE_KIND,
      key: move.key.trim(),
      role: move.role.trim(),
      job: move.job.trim(),
      condition: move.condition.trim(),
      from,
      to,
      prefer,
      incumbent,
      pNonInferior: p,
      n_judgeable: n,
      cost_ratio: cost,
    },
  };
}

/** `{model, route}` or null; a malformed incumbent (a non-object) returns `false` so the caller can 400. */
function normaliseIncumbent(value, at) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const model = _optText(value.model);
  if (!model) return false;
  return { model, route: _optText(value.route) || '' };
}

function validateBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, field: 'body', message: 'the request body must be an object' };
  const { moves } = body;
  if (!Array.isArray(moves)) return { ok: false, field: 'moves', message: 'moves must be an array' };
  if (moves.length === 0) return { ok: false, field: 'moves', message: 'moves must not be empty' };
  if (moves.length > MAX_MOVES) return { ok: false, field: 'moves', message: `moves must hold at most ${MAX_MOVES} entries (got ${moves.length})` };
  const out = [];
  for (let i = 0; i < moves.length; i += 1) {
    const checked = validateMove(moves[i], i);
    if (!checked.ok) return checked;
    out.push(checked.move);
  }
  return { ok: true, moves: out };
}

/**
 * The programs that hold at least one ledger row for this move: the exact cell for a concrete move, or
 * any `<work_type>/<nature>/<risk>` for a parent (`*`) move. `{programId, em}` per program.
 */
function programsForMove(db, move) {
  const parts = move.cell.split('/');
  const parent = parts[0] === '*';
  const cellClause = parent ? 'o.nature = ? AND o.risk = ?' : 'o.cell = ?';
  const params = parent ? [move.pairKey, parts[1], parts[2]] : [move.pairKey, move.cell];
  return db.prepare(
    `SELECT DISTINCT l.program_id AS program_id, p.em_ctm_session_id AS em
       FROM program_lane_outcomes o
       JOIN program_lanes l ON l.ticket_id = o.ticket_id
       LEFT JOIN programs p ON p.id = l.program_id
      WHERE o.pair_key = ? AND ${cellClause}`,
  ).all(...params);
}

/** Has this (program, pair_key, to) already been enqueued inside the dedupe window? */
function alreadyEnqueued(db, programId, target, move, at) {
  try {
    return Boolean(db.prepare(
      "SELECT 1 FROM program_events WHERE program_id = ? AND target_ctm_session_id = ? AND kind = ?"
      + " AND json_extract(payload_json, '$.pair_key') = ? AND json_extract(payload_json, '$.to') = ?"
      + ' AND created_at_ms > ? LIMIT 1',
    ).get(programId, target, CELL_MOVE_KIND, move.pairKey, move.to, at - DEDUPE_WINDOW_MS));
  } catch {
    return false; // expected: no program_events table yet — nothing can have been enqueued
  }
}

/**
 * The EM-facing payload: `bound` is the bound the transition is read against (lower for a demotion).
 * The ROI numbers the fold sent ride the payload too — `b` prefers the fold's own
 * break-even field, and each ROI field is added ONLY when the move carried it, so an older/manual post
 * renders byte-for-byte as before.
 */
function movePayload(move) {
  const counts = move.counts;
  const bound = move.to === 'demoted' ? countOf(counts, 'lower95') : countOf(counts, 'upper95');
  const payload = {
    cell: move.cell,
    pair_key: move.pairKey,
    n: countOf(counts, 'n'),
    bad: countOf(counts, 'bad'),
    bound,
    b: countOf(move, 'b') === null ? countOf(counts, 'breakeven') : countOf(move, 'b'),
    from: move.from,
    to: move.to,
  };
  for (const name of ROI_NUMBER_FIELDS) {
    if (name !== 'b' && move[name] !== undefined) payload[name] = move[name];
  }
  for (const [name] of ROI_SOURCE_FIELDS) if (move[name] !== undefined) payload[name] = move[name];
  if (Array.isArray(move.reasons)) payload.reasons = move.reasons.slice();
  return payload;
}

/**
 * Enqueue ONE event through the store mutation (`programEventEnqueue`), never a second writer. The
 * mutate owns the `program_events` row shape and its kind check (lib/program/events/parts/03-create-event.js
 * rejects an unknown kind), so a bad kind fails loudly instead of landing a raw row. There is
 * deliberately NO raw-INSERT fallback: if the caller wired no mutation the post reports `store_unavailable`.
 */
function enqueueMove(mutate, move, programId, target, at) {
  const payload = movePayload(move);
  mutate('programEventEnqueue', {
    programId,
    targetCtmSessionId: target,
    kind: CELL_MOVE_KIND,
    payloadJson: JSON.stringify(payload),
    nextRetryAtMs: at,
    createdAtMs: at,
  });
}

/**
 * The programs whose ledger holds a row for the moved rule's JOB — the rule's
 * cell — and their EM session. The measured move names no
 * `pair_key`, so this is the cell column alone: every program that ran work in the moved cell sees the
 * move. A job that is not a cell (a worker `task_class`) matches no row and reaches no EM.
 */
function programsForMeasuredMove(db, move) {
  return db.prepare(
    `SELECT DISTINCT l.program_id AS program_id, p.em_ctm_session_id AS em
       FROM program_lane_outcomes o
       JOIN program_lanes l ON l.ticket_id = o.ticket_id
       LEFT JOIN programs p ON p.id = l.program_id
      WHERE o.cell = ?`,
  ).all(String(move.job || ''));
}

/** Has this (program, measured move batch) already been enqueued inside the dedupe window? */
function alreadyEnqueuedMeasured(db, programId, target, text, at) {
  try {
    return Boolean(db.prepare(
      "SELECT 1 FROM program_events WHERE program_id = ? AND target_ctm_session_id = ? AND kind = ?"
      + " AND json_extract(payload_json, '$.text') = ? AND created_at_ms > ? LIMIT 1",
    ).get(programId, target, MEASURED_MOVE_KIND, text, at - DEDUPE_WINDOW_MS));
  } catch {
    return false; // expected: no program_events table yet — nothing can have been enqueued
  }
}

/** A two-decimal reading, or `n/a` when the fold measured none (never a fabricated 0). */
function _twoDp(value) {
  return value === null || value === undefined || !Number.isFinite(Number(value)) ? 'n/a' : Number(value).toFixed(2);
}

/** The ONE line a measured move renders — the rule label, the state change, P(NI), n
 * and the cost ratio. The model id is the fold's own DATA value: this file invents no name. */
function measuredMoveLine(move) {
  const label = `${move.role}/${move.job}/${move.condition}`;
  const cost = move.cost_ratio === null || move.cost_ratio === undefined ? 'n/a' : `x${_twoDp(move.cost_ratio)}`;
  return `Measured routing rule ${label}: ${move.from} -> ${move.to} (prefer ${move.prefer || 'n/a'}, `
    + `P(NI) ${_twoDp(move.pNonInferior)}, n ${move.n_judgeable}, cost ${cost}).`;
}

/**
 * The EM-facing payload of a whole measured BATCH — its own message template
 * one line per moved rule, plus the structured rules for a reader that wants the fields. The
 * text is composed HERE (never in the renderer), so the notice names the rule key, `from → to`, P(NI), n
 * and the cost ratio exactly as the fold sent them.
 */
function measuredPayload(moves) {
  const rules = moves.map((move) => ({
    rule_key: move.key,
    role: move.role,
    job: move.job,
    condition: move.condition,
    from: move.from,
    to: move.to,
    prefer: move.prefer,
    incumbent: move.incumbent,
    p_non_inferior: move.pNonInferior,
    n_judgeable: move.n_judgeable,
    cost_ratio: move.cost_ratio,
  }));
  return { kind: MEASURED_WIRE_KIND, rules, text: moves.map(measuredMoveLine).join('\n') };
}

/** Enqueue ONE measured notice through the store mutation, exactly as a cell move does. */
function enqueueMeasured(mutate, payload, programId, target, at) {
  mutate('programEventEnqueue', {
    programId,
    targetCtmSessionId: target,
    kind: MEASURED_MOVE_KIND,
    payloadJson: JSON.stringify(payload),
    nextRetryAtMs: at,
    createdAtMs: at,
  });
}

async function handleCellMoves(req, res) {
  if (!requireRuntimeBearer(req, res)) return undefined;

  let body;
  try {
    body = await readBody(req);
  } catch {
    return invalidRequest(res, 'body', 'the request body must be valid JSON');
  }

  const checked = validateBody(body);
  if (!checked.ok) return invalidRequest(res, checked.field, checked.message);
  const moves = checked.moves;

  const db = coreDb();
  const mutate = _deps && _deps.mutate;
  if (!db || typeof db.prepare !== 'function' || typeof mutate !== 'function') {
    return sendJson(res, 503, { ok: false, error: 'store_unavailable', message: 'the program store is not reachable' });
  }

  const at = nowMs();
  const programs = new Set();
  const skippedPrograms = new Set();
  let enqueued = 0;

  // The CELL moves — one event per (program, move), exactly as before (a kindless move is a cell
  // move, so this set is the same one the route has always processed).
  for (const move of moves.filter((entry) => entry.kind !== MEASURED_WIRE_KIND)) {
    let rows;
    try {
      rows = programsForMove(db, move);
    } catch {
      // REPORT: one move's ledger read must never fail the whole post.
      continue;
    }
    for (const row of rows) {
      const programId = String(row.program_id || '');
      const target = String(row.em || '');
      if (!programId || !target) {
        if (programId) skippedPrograms.add(programId);
        continue; // no live EM session — skipped, never an event with an empty target
      }
      if (alreadyEnqueued(db, programId, target, move, at)) continue;
      try {
        enqueueMove(mutate, move, programId, target, at);
      } catch {
        // REPORT: a refused enqueue for one program never fails the rest of the fold.
        continue;
      }
      enqueued += 1;
      programs.add(programId);
    }
  }

  // The MEASURED moves — ONE event per program for the whole batch (never one
  // per rule), fanning out to the EM of every program whose ledger holds a row for the moved cell, with
  // the same 24 h dedupe window as a cell move.
  const measuredByProgram = new Map();
  for (const move of moves.filter((entry) => entry.kind === MEASURED_WIRE_KIND)) {
    let rows;
    try {
      rows = programsForMeasuredMove(db, move);
    } catch {
      // REPORT: one move's ledger read must never fail the whole post.
      continue;
    }
    for (const row of rows) {
      const programId = String(row.program_id || '');
      const target = String(row.em || '');
      if (!programId || !target) {
        if (programId) skippedPrograms.add(programId);
        continue; // no live EM session — skipped, never an event with an empty target
      }
      if (!measuredByProgram.has(programId)) measuredByProgram.set(programId, { target, moves: [] });
      measuredByProgram.get(programId).moves.push(move);
    }
  }
  for (const [programId, entry] of measuredByProgram) {
    const payload = measuredPayload(entry.moves);
    if (alreadyEnqueuedMeasured(db, programId, entry.target, payload.text, at)) continue;
    try {
      enqueueMeasured(mutate, payload, programId, entry.target, at);
    } catch {
      // REPORT: a refused enqueue for one program never fails the rest of the fold.
      continue;
    }
    enqueued += 1;
    programs.add(programId);
  }

  return sendJson(res, 200, {
    ok: true,
    enqueued,
    programs: [...programs].sort(),
    skipped: [...skippedPrograms].sort(),
  });
}

function register() {
  registerApiRoutes('lead-policy-cell-moves', [
    {
      phase: 'api',
      method: 'POST',
      path: '/api/programs/lead-policy/cell-moves',
      handler: (req, res) => handleCellMoves(req, res),
    },
  ]);
}

module.exports = {
  configure,
  register,
  // Exported for the route's own tests (an in-process handler call — no port, no server).
  handleCellMoves,
  validateBody,
  CELL_MOVE_KIND,
  MEASURED_WIRE_KIND,
  MEASURED_MOVE_KIND,
  MAX_MOVES,
  DEDUPE_WINDOW_MS,
};
