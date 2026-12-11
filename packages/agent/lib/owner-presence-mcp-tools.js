'use strict';

// The DECLARATION + behaviour of the read-only `memda_owner_presence` MCP tool.
//
// WHY IT LIVES HERE. mcp-contract.js (the tool registry) is at its file-size freeze, so each tool
// family keeps ONE thin row there and every declaration/line of behaviour lives in its own lib
// module — the same seam lib/landing-mcp-tools.js and lib/github-mcp-tools.js give their families.
//
// WHAT IT ANSWERS. "Which machine and surface is the owner using right now?" — the CTM
// `GET /api/owner-presence` body as seen by ONE machine: `summary` is the one-line answer,
// `active` the ranked top surface, `surfaces` the ranked list, `machines` what each registry member
// last reported, and `observedBy` names WHOSE view the body is.
//
// ADVISORY, BY CONSTRUCTION. This is a READ. Nothing on this surface blocks, refuses or
// reorders a delivery, an approval or a question; presence may only ever reorder, and a stale origin
// is labelled and kept. The body carries surface IDS, KINDS and AGES — never prompt text, a
// session title, a URL or an IP.
//
// THE TWO LEGS.
//   * No `machine`: read THIS machine's CTM `GET /api/owner-presence`. If that view has heard
//     nothing at all (no surfaces, and `machines` holds only this machine with a null input age),
//     ask the machine driving this session over the hub-bridge `presence.read` op (CTM routes it to
//     the connected hub, else its coordinator) and return THAT body — its `observedBy` names whose
//     view it is.
//   * `machine`: run `presence.read` for that member through the same relay and return its body.
//     `machine` is an instance id or a display name; CTM owns the resolution and every refusal code.
//
// OUTPUT = the route body VERBATIM, plus the standard Memda coverage gap list: one
// `{code:'machine_stale', detail, next:null}` per `coverage.stale` id, one
// `{code:'machine_never_heard', detail, next:null}` per `coverage.neverHeard` id and one
// `{code:'machine_replaced', detail, next:null}` per `coverage.replaced` id. Every
// `detail` names a machine by LABEL — the id a caller resolves rides the route's own data
// fields (`coverage.stale` / `neverHeard` / `replaced`), never the sentence. The three codes are
// TOOL-LOCAL: lib/linked-coverage.js's GAP_CODES is a frozen enum shared with the observation
// vocabulary (lib/mcp-usage-observation.js), and a presence gap is not a linked-source read — so the
// gaps are built here and never widen that enum. A flag-off body is returned untouched: CTM's
// disabled answer is deliberately the WHOLE answer ("no coverage and no observedBy"), so adding a
// gap list to it would invent a view that does not exist.
//
// CTM UNREACHABLE IS A TYPED ERROR RESULT, NEVER A GUESS: `{ok:false, error:{code, message}}`, whose
// `code` is `ctm_unreachable` for the local leg and CTM's own bridge code for the relay leg.
//
// DEPENDENCIES ARE INJECTED, DELIBERATELY. This file is under packages/agent/lib, whose dependency-ladder
// layer may not reach into the rest of memda (lint/dependency-rules.json), so it requires NOTHING
// from memda: the composition root (mcp-server/init/01.js) hands it
// `{ fetchLocal({timeoutMs}), readRemote({callerSessionId, machine}) }`, both thin adapters over
// memory/hub-bridge-client.js. The caller identity is the TRANSPORT's (the stdio proxy's injected
// `parent_agent_session_id`) — never a model-supplied authorization.

const TOOL_NAME = 'memda_owner_presence';

// The three tool-local gap codes. Kept as literals here, never merged into
// lib/linked-coverage.js's frozen GAP_CODES (see the header).
const STALE_GAP_CODE = 'machine_stale';
const NEVER_HEARD_GAP_CODE = 'machine_never_heard';
// A registry row whose box rotated its instance id (`identity_changed`)
// is a REPLACED machine, not a never-heard one — the gap names the machine it now answers as by label
// when the row observed a successor.
const REPLACED_GAP_CODE = 'machine_replaced';

const CTM_UNREACHABLE = 'ctm_unreachable';

// The identity field a future proxy injection writes (llm/worker-mcp-routing.js CALLER_IDENTITY_TOOLS);
// declared as a bounded, control-character-free string, exactly like the other families' internal
// identity. It is NOT part of this tool's inputSchema (the injected caller identity is never an
// argument a model may set) — it is read off `args` only when the transport put it there.
const PROXY_IDENTITY_MAX = 160;

const DESCRIPTION = 'Answer "which machine and surface is the owner using right now?". Reads the '
  + 'owner-presence view of THIS machine (or of one named `machine`) and reports it: `summary` is the '
  + 'one-line answer, `active` the ranked top surface, `surfaces` the ranked list, `machines` what each '
  + 'machine in the pool last reported and `observedBy` whose view the body is. ADVISORY: '
  + 'presence may reorder work, never block it — nothing on this surface refuses, delays or reorders a '
  + 'delivery, an approval or a question, and a stale origin is labelled rather than dropped. '
  + 'Read-only; no arguments are required. Pass `machine` to ask one pool member through the hub relay '
  + 'instead of this machine\'s own view.';

const MACHINE_ARG = Object.freeze({
  type: 'string',
  maxLength: PROXY_IDENTITY_MAX,
  // No control characters, so a display name or instance id can never smuggle a newline/escape into
  // the body a caller renders.
  pattern: '^[^\\u0000-\\u001f\\u007f]*$',
  description: 'Optional: a pool member to ask instead of this machine — a machine instance id or its display name. '
    + 'The read runs on the machine driving this session (the hub, else the coordinator) and answers THAT member\'s '
    + 'own view of the owner. Omit to read this machine\'s own view.',
});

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

// A read of presence state: read-only, idempotent, and closed-world (the pool's own machines, not an
// open third-party service) — the same shape `hub_machine_state` carries.
const ANNOTATIONS = Object.freeze({
  [TOOL_NAME]: Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
});

// The route body verbatim (every field optional here — a flag-off body carries neither
// `coverage` nor `observedBy`) PLUS the tool-local `coverage.gaps`, and `{ok:false, error}` for a fault.
// `additionalProperties: true` throughout: the envelope is additive and a future field is admitted,
// never rejected.
const OUTPUT_SCHEMAS = Object.freeze({
  [TOOL_NAME]: {
    type: 'object',
    additionalProperties: true,
    properties: {
      ok: { type: 'boolean' },
      disabled: { type: 'boolean' },
      at: { type: ['number', 'null'] },
      self: { type: ['object', 'null'], additionalProperties: true },
      active: { type: ['object', 'null'], additionalProperties: true },
      surfaces: { type: 'array', items: { type: 'object', additionalProperties: true } },
      machines: { type: 'array', items: { type: 'object', additionalProperties: true } },
      coverage: { type: 'object', additionalProperties: true },
      summary: { type: ['string', 'null'] },
      observedBy: { type: ['object', 'null'], additionalProperties: true },
      error: {
        type: 'object',
        additionalProperties: true,
        properties: { code: { type: 'string' }, message: { type: 'string' } },
      },
    },
  },
});

/**
 * + the landing family's resolver: the caller's own session id, from the transport-injected
 * identity first and the trusted execution context second. `args.session` is honoured for parity with
 * the other hub-bridge callers (it is not part of this tool's inputSchema, so a model cannot rely on
 * it — the injected field wins whenever the proxy wrote one).
 */
function callerSessionIdOf(args = {}, context = {}) {
  for (const value of [args.parent_agent_session_id, args.session, context && context.parentAgentSessionId, context && context.ctmSessionId]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/**
 * The fixed word for a
 * machine the body carries NO name for — the shared policy's `ANOTHER`, MIRRORED rather than imported
 * because this module requires nothing (the dependency-ladder purity rule, pinned by its own test).
 */
const ANOTHER_MACHINE = 'another machine';

/**
 * `instanceId -> displayName` from the rows the presence body ALREADY carries, so a
 * gap sentence names the machine instead of quoting its id. An id the body names nowhere is not in the
 * map (the caller then says `another machine`).
 */
function labelsOf(body) {
  const map = new Map();
  for (const row of Array.isArray(body && body.machines) ? body.machines : []) {
    const id = row && row.instanceId != null ? String(row.instanceId) : '';
    const name = row && row.displayName != null ? String(row.displayName).trim() : '';
    if (id && name && !map.has(id)) map.set(id, name);
  }
  return map;
}

/** The coverage gap list for a presence body — one row per stale id, one per never-heard id, plus
 * one per replaced id. */
function presenceGaps(body) {
  const coverage = body && typeof body.coverage === 'object' && body.coverage !== null ? body.coverage : {};
  const labels = labelsOf(body);
  // The subject: the label the body already carries, else the fixed word (never the id). The id
  // itself stays in `coverage.stale` / `coverage.neverHeard`, where a caller can read it.
  const labelOf = (id) => labels.get(String(id)) || ANOTHER_MACHINE;
  const subject = (id) => {
    const label = labels.get(String(id));
    return label ? `machine "${label}"` : ANOTHER_MACHINE;
  };
  const gaps = [];
  for (const id of Array.isArray(coverage.stale) ? coverage.stale : []) {
    gaps.push({
      code: STALE_GAP_CODE,
      detail: `${subject(id)} last reported presence older than the freshness window; its rows may be out of date.`,
      next: null,
    });
  }
  for (const id of Array.isArray(coverage.neverHeard) ? coverage.neverHeard : []) {
    gaps.push({
      code: NEVER_HEARD_GAP_CODE,
      detail: `${subject(id)} is in this machine's registry but no presence has ever been heard from it.`,
      next: null,
    });
  }
  // A replaced row's sentence names machines by LABEL, exactly like the
  // two loops above — the ids stay in `coverage.replaced` / `coverage.replacedDetail`, where a caller
  // resolves the successor. The successor is named by label too, and by the fixed word when the
  // body carries no row for it.
  const observedById = new Map(
    (Array.isArray(coverage.replacedDetail) ? coverage.replacedDetail : [])
      .map((row) => [String((row && row.instanceId) || ''), String((row && row.observedInstanceId) || '')]),
  );
  for (const id of Array.isArray(coverage.replaced) ? coverage.replaced : []) {
    const observed = observedById.get(String(id)) || '';
    gaps.push({
      code: REPLACED_GAP_CODE,
      detail: observed
        ? `${subject(id)} changed identity; it now answers as "${labelOf(observed)}"; its registry row is stale.`
        : `${subject(id)} changed identity; its registry row is stale and the new name is not yet known.`,
      next: null,
    });
  }
  return gaps;
}

/**
 * The route body verbatim plus `coverage.gaps`. Three bodies are returned as-is: the flag-off
 * body (CTM's disabled answer carries no coverage by design — see the header), and the typed error
 * result, which is not a view at all. Every other field is preserved untouched, so a caller can diff
 * the result against the route body.
 */
function withGaps(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  if (body.disabled === true || body.ok === false || body.error !== undefined) return body;
  const coverage = body.coverage && typeof body.coverage === 'object' && !Array.isArray(body.coverage) ? body.coverage : {};
  return { ...body, coverage: { ...coverage, gaps: presenceGaps(body) } };
}

/**
 * Has this machine heard nothing at all? True when the view holds no surfaces AND `machines`
 * carries only this machine itself with a null input age (the machine row's `lastOwnerInputAgeMs`,
 * null = "the owner has never typed here"). A machine row for ANOTHER member — or any owner input on
 * this one — means something was heard, so the local view stands.
 */
function heardNothing(body) {
  const surfaces = Array.isArray(body.surfaces) ? body.surfaces : [];
  if (surfaces.length > 0) return false;
  const selfId = body.self && body.self.instanceId != null ? String(body.self.instanceId) : '';
  const machines = Array.isArray(body.machines) ? body.machines : [];
  return machines.every((row) => row && String(row.instanceId == null ? '' : row.instanceId) === selfId
    && row.lastOwnerInputAgeMs == null);
}

/** The one typed error result: never a guess, never a thrown exception the caller cannot read. */
function errorResult(code, message) {
  return { ok: false, error: { code: String(code || CTM_UNREACHABLE), message: String(message || code || 'unavailable') } };
}

/** `deps.fetchLocal` — this machine's CTM `GET /api/owner-presence`, or null when unreachable. */
async function readLocal(deps) {
  if (!deps || typeof deps.fetchLocal !== 'function') {
    return errorResult(CTM_UNREACHABLE, 'owner presence: the local CTM client is not configured');
  }
  let body;
  try {
    body = await deps.fetchLocal({});
  } catch (error) {
    // REPORT via the typed code: a client fault is CTM-unreachable, never a fabricated view.
    return errorResult(CTM_UNREACHABLE, `ctm_api_unavailable: ${(error && error.message) || error}`);
  }
  if (!body || typeof body !== 'object') {
    return errorResult(CTM_UNREACHABLE, 'ctm_api_unavailable: CTM base URL not resolvable or the route did not answer');
  }
  if (body.ok !== true) {
    // CTM answered a fault (`presence_read_failed`) or a refusal (`forbidden`) — carry its own code.
    return errorResult(body.error || CTM_UNREACHABLE, `owner presence read failed: ${body.error || 'unknown'}`);
  }
  return body;
}

/**
 * `deps.readRemote` — the hub-bridge `presence.read` op, run on the machine driving this session (or
 * on `machine`, when named). Resolves the relayed body, or the typed error result for a refusal.
 * The relay needs a caller session (CTM refuses a read-tier op with no caller), so a missing one is
 * named HERE instead of paying an HTTP round trip for the same refusal.
 */
async function readRemote(deps, { callerSessionId, machine } = {}) {
  if (!deps || typeof deps.readRemote !== 'function') {
    return errorResult('hub_unreachable', 'owner presence: the hub relay client is not configured');
  }
  const caller = String(callerSessionId == null ? '' : callerSessionId).trim();
  if (!caller) {
    return errorResult('caller_unresolved', 'caller_unresolved: no caller session id — call this tool under a CTM session');
  }
  let reply;
  try {
    reply = await deps.readRemote({ callerSessionId: caller, machine: machine == null ? undefined : machine });
  } catch (error) {
    // REPORT via the typed code: a relay fault is `hub_unreachable`, the same named shape
    // memory/hub-bridge-client.js answers a transport failure with.
    return errorResult('hub_unreachable', `hub_unreachable: ${(error && error.message) || error}`);
  }
  if (!reply || typeof reply !== 'object' || reply.ok !== true) {
    // CTM's own code and message, verbatim (hub-bridge-client's body already names the refusal);
    // a body with neither still answers the named hub_unreachable rather than silence.
    const error = (reply && reply.error) || {};
    const code = String(error.code || 'hub_unreachable');
    const message = typeof error.message === 'string' && error.message
      ? error.message
      : (code === 'hub_unreachable' ? 'hub_unreachable: the presence read did not answer' : code);
    return errorResult(code, message);
  }
  const body = reply.result;
  if (!body || typeof body !== 'object') {
    return errorResult('hub_unreachable', 'hub_unreachable: the presence read returned an unexpected body');
  }
  return body;
}

// The MCP adapter: mcp-server.js's one dispatch row for this tool calls this.
async function execute(name, args = {}, context = {}, deps = null) {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const machine = typeof input.machine === 'string' ? input.machine.trim() : '';
  if (machine) return withGaps(await readRemote(deps, { callerSessionId: callerSessionIdOf(input, context), machine }));

  const local = await readLocal(deps);
  if (local.ok !== true) return local;
  if (local.disabled === true || !heardNothing(local)) return withGaps(local);

  // This machine has heard nothing — ask the machine driving this session instead, and answer
  // ITS view (its `observedBy` says so). A failed ask is a typed error, never this machine's silence
  // presented as the pool's answer.
  const relayed = await readRemote(deps, { callerSessionId: callerSessionIdOf(input, context) });
  if (relayed.ok !== true) return relayed;
  return withGaps(relayed);
}

module.exports = {
  TOOL_NAME,
  STALE_GAP_CODE,
  NEVER_HEARD_GAP_CODE,
  REPLACED_GAP_CODE,
  TOOLS,
  ANNOTATIONS,
  OUTPUT_SCHEMAS,
  callerSessionIdOf,
  presenceGaps,
  withGaps,
  heardNothing,
  execute,
};
