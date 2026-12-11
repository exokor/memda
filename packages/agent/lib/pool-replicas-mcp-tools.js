'use strict';

// The `memda_pool_replicas` MCP tool: the typed "how fresh is box X's copy" answer, so an agent never
// hand-writes time SQL again (the 1969 confusion this avoids).
//
// WHY IT LIVES HERE. mcp-contract.js (the tool registry) is at its file-size freeze, so each tool
// family keeps ONE thin row there and every declaration lives in its own lib module — the same seam
// lib/owner-presence-mcp-tools.js gives its family.
//
// WHAT IT ANSWERS. The coordinator's `GET /api/pool/replicas` body (lib/api/pool-replicas.js) — one
// row per (box_uuid, db_name) — with each row's integer-ms freshness ALSO rendered as Pacific
// wall-clock text (raw ms AND a human string, never one instead of the other). A box that is
// offline still lists its five DBs; a db with no replica is `outcome: 'missing'` (never a fabricated zero).
//
// `machine` filters the rows by box NAME or box_uuid (the caller's `machine=<name>` convention);
// omitted, every box is listed.
//
// CTM UNREACHABLE IS A TYPED ERROR RESULT, NEVER A GUESS: `{ok:false, error:{code, message}}` with
// `ctm_unreachable` — the same named shape lib/owner-presence-mcp-tools.js answers a local CTM fault
// with.
//
// DEPENDENCIES ARE INJECTED, DELIBERATELY. This file is under packages/agent/lib, whose
// dependency-ladder layer may not reach into the rest of memda (lint/dependency-rules.json), so it
// requires NOTHING from memda: the composition root (mcp-server/init/01.js) hands it
// `{ fetchReplicas({ machine, timeoutMs }) }`, a thin adapter over the same hub-bridge transport the
// owner-presence local leg uses.

const TOOL_NAME = 'memda_pool_replicas';

// The read-family client deadline (the same 30000 the other local CTM reads use).
const DEFAULT_TIMEOUT_MS = 30000;

const CTM_UNREACHABLE = 'ctm_unreachable';

// A machine filter is a display name or a uuid — a bounded, control-character-free string, exactly
// like owner-presence's MACHINE_ARG, so it can never smuggle a newline/escape into the body.
const MACHINE_ARG = Object.freeze({
  type: 'string',
  maxLength: 160,
  pattern: '^[^\\u0000-\\u001f\\u007f]*$',
  description: 'Optional: restrict the list to one box, by its display name or its box_uuid. '
    + 'Omit to list every box the coordinator holds a replica for.',
});

const DESCRIPTION = 'Answer "how fresh is each box\'s copy of its databases?" — the coordinator\'s '
  + 'replica freshness ledger, one row per box and database: when the snapshot was taken (`as_of`, '
  + 'Pacific wall clock, plus the raw `as_of_ms`), when the coordinator applied it (`applied_at` / '
  + '`applied_at_ms`), how stale it is (`age_ms`) and the last pass\'s `outcome` (applied, unchanged, '
  + 'refused, failed) with its `error_code`. An offline box still lists all five of its databases; a '
  + 'database with no replica is `outcome: "missing"`. Read-only; pass `machine` (a box name or '
  + 'box_uuid) to list one box.';

// The MCP surface: { name, description, inputSchema }.
const TOOLS = Object.freeze([
  Object.freeze({
    name: TOOL_NAME,
    description: DESCRIPTION,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { machine: MACHINE_ARG },
    },
  }),
]);

// A read of replica ledger state: read-only, idempotent, and closed-world (the coordinator's own
// ledger, not an open third-party service) — the same shape `memda_owner_presence` carries.
const ANNOTATIONS = Object.freeze({
  [TOOL_NAME]: Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
});

// `additionalProperties: true` throughout: the envelope is additive and a future field is admitted,
// never rejected.
const ROW_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: true,
  properties: {
    box_uuid: { type: 'string' },
    box_name: { type: 'string' },
    db_name: { type: 'string' },
    db_uuid: { type: 'string' },
    generation: { type: 'number' },
    as_of_ms: { type: ['number', 'null'] },
    as_of: { type: ['string', 'null'] },
    applied_at_ms: { type: ['number', 'null'] },
    applied_at: { type: ['string', 'null'] },
    age_ms: { type: ['number', 'null'] },
    outcome: { type: 'string' },
    error_code: { type: 'string' },
    pages_sent: { type: 'number' },
    bytes_sent: { type: 'number' },
    page_count: { type: 'number' },
    page_size: { type: 'number' },
    file_present: { type: 'boolean' },
    file_bytes: { type: 'number' },
  },
});

const OUTPUT_SCHEMAS = Object.freeze({
  [TOOL_NAME]: {
    type: 'object',
    additionalProperties: true,
    properties: {
      ok: { type: 'boolean' },
      replicas: { type: 'array', items: ROW_SCHEMA },
      error: {
        type: 'object',
        additionalProperties: true,
        properties: { code: { type: 'string' }, message: { type: 'string' } },
      },
    },
  },
});

// The one zone (lib/program-tools.js PACIFIC_TZ), copied so this pure-data module stays
// dependency-free; the formatter below mirrors that file's `pacificResetText` shape exactly.
const PACIFIC_TZ = 'America/Los_Angeles';

/** An integer ms as Pacific wall clock ("Fri Nov 21, 8:00 AM"), or null for a missing timestamp. PURE. */
function pacificText(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return null;
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: PACIFIC_TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(new Date(n));
  } catch {
    return null; // expected: an unreadable timestamp renders as null, never a throw
  }
}

/** The one typed error result: never a guess, never a thrown exception the caller cannot read. */
function errorResult(code, message) {
  return { ok: false, error: { code: String(code || CTM_UNREACHABLE), message: String(message || code || 'unavailable') } };
}

function _numOrNull(value) {
  // A missing timestamp is `null`, NEVER 0: `Number(null)` is 0 and would surface an epoch, the
  // exact 1969 confusion this avoids. A genuine 0 still round-trips as 0.
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

/**
 * One route row, with the Pacific rendering added beside the raw ms. Field names mirror the
 * route's, so a caller can diff the result against the route body; `as_of`/`applied_at` are the
 * added ISO-in-PT strings (null when the ms is absent).
 */
function projectRow(row) {
  const r = row && typeof row === 'object' ? row : {};
  const asOfMs = _numOrNull(r.as_of_ms);
  const appliedMs = _numOrNull(r.applied_at_ms);
  return {
    box_uuid: String(r.box_uuid == null ? '' : r.box_uuid),
    box_name: String(r.box_name == null ? '' : r.box_name),
    db_name: String(r.db_name == null ? '' : r.db_name),
    db_uuid: String(r.db_uuid == null ? '' : r.db_uuid),
    generation: _numOrNull(r.generation) ?? 0,
    as_of_ms: asOfMs,
    as_of: pacificText(asOfMs),
    applied_at_ms: appliedMs,
    applied_at: pacificText(appliedMs),
    age_ms: _numOrNull(r.age_ms),
    outcome: String(r.outcome == null ? '' : r.outcome),
    error_code: String(r.error_code == null ? '' : r.error_code),
    pages_sent: _numOrNull(r.pages_sent) ?? 0,
    bytes_sent: _numOrNull(r.bytes_sent) ?? 0,
    page_count: _numOrNull(r.page_count) ?? 0,
    page_size: _numOrNull(r.page_size) ?? 0,
    file_present: r.file_present === true,
    file_bytes: _numOrNull(r.file_bytes) ?? 0,
  };
}

/** Does a row belong to the `machine` filter (a box display name OR a box_uuid)? An empty filter matches all. */
function matchesMachine(row, machine) {
  const wanted = String(machine == null ? '' : machine).trim();
  if (!wanted) return true;
  const r = row && typeof row === 'object' ? row : {};
  return String(r.box_name || '') === wanted || String(r.box_uuid || '') === wanted;
}

// The MCP adapter: mcp-server.js's one dispatch row for this tool calls this.
async function execute(name, args = {}, context = {}, deps = null) {
  void context;
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const machine = typeof input.machine === 'string' ? input.machine.trim() : '';
  const fetch = deps && typeof deps.fetchReplicas === 'function' ? deps.fetchReplicas : null;
  if (!fetch) return errorResult(CTM_UNREACHABLE, 'pool replicas: the local CTM client is not configured');
  let body;
  try {
    body = await fetch({ machine, timeoutMs: DEFAULT_TIMEOUT_MS });
  } catch (error) {
    // REPORT via the typed code: a client fault is CTM-unreachable, never a fabricated list.
    return errorResult(CTM_UNREACHABLE, `ctm_api_unavailable: ${(error && error.message) || error}`);
  }
  if (!body || typeof body !== 'object') {
    return errorResult(CTM_UNREACHABLE, 'ctm_api_unavailable: CTM base URL not resolvable or the route did not answer');
  }
  if (body.error !== undefined && !Array.isArray(body.replicas)) {
    // CTM answered a refusal or a fault with no rows — carry its own code.
    return errorResult(body.error, `pool replicas read failed: ${body.error}`);
  }
  const rows = Array.isArray(body.replicas) ? body.replicas : [];
  return { ok: true, replicas: rows.filter((row) => matchesMachine(row, machine)).map(projectRow) };
}

module.exports = {
  TOOL_NAME,
  DEFAULT_TIMEOUT_MS,
  TOOLS,
  ANNOTATIONS,
  OUTPUT_SCHEMAS,
  pacificText,
  projectRow,
  matchesMachine,
  execute,
};
