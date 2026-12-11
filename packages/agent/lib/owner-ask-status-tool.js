'use strict';

// The read-only `memda_owner_ask_status` MCP tool.
//
// WHY IT EXISTS. The incident was an agent telling the owner to "approve ask <uuid>" — a string
// the UI never prints — and having no way to learn the ask had already been decided. This tool reads an
// ask's state from CTM's ask ledger (`GET /api/owner-asks/status`) and can WAIT for the decision
// (`wait_s`), so an agent checks before it speaks to the owner instead of re-calling in a loop. It
// is READ-ONLY and confers no authority: who may approve an ask is unchanged ("No change to
// authority").
//
// WHY IT LIVES HERE. mcp-contract.js is size-frozen, so — like lib/owner-question-tools.js, lib/
// session-ask-tools.js and lib/program-grant-tools.js — this module carries the declaration (name,
// input/output schema) beside the handler, and the contract entry spreads a COPY of its TOOLS (gate 7.5:
// an unannotated tool is a module-load error; the annotation is declared in mcp-tool-annotations.js).
//
// THE CTM TRANSPORT IS REUSED, NEVER RE-HAND-ROLLED. mcp-server.js passes its own `ctmContextClient`
// (memory/ctm-context-client.js) exactly as it does for the owner-question family; this module requires
// nothing, so the loader/import contract sees no new module-graph edge here and the leaf property holds.

const TOOL_NAMES = Object.freeze(['memda_owner_ask_status']);

// `wait_s` is 0..600 (the status route clamps `waitMs` to 0..600000 ms on its own too).
const MAX_WAIT_S = 600;
// A floor for the HTTP timeout so a plain (wait_s=0) read is never cut short.
const DEFAULT_TIMEOUT_MS = 30000;
// The HTTP timeout must EXCEED the wait, so a decision that lands near the end of the hold still
// returns rather than being aborted mid-flight (the client aborts at `timeoutMs`).
const WAIT_HEADROOM_MS = 5000;

const TOOLS = Object.freeze([
  {
    name: 'memda_owner_ask_status',
    description: 'Read where an owner ask stands — its short ref, title, state (pending/decided/ended), '
      + 'whether the owner has seen it, and the decision if there is one — before you speak to the owner. '
      + 'Pass `wait_s` to hold the read open until the owner decides (0-600 s). Read-only: it never '
      + 'approves anything. Quote the ask as "<title>" (#<ref>) on <machine>; never a bare UUID.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: {
          type: 'string',
          description: 'The ask\'s 8-hex short ref (the "#<ref>" on the card and in the refusal text), '
            + 'or a full ask id pasted straight from a log.',
        },
        machine: {
          type: 'string',
          description: 'Optional machine (instance id or name) that owns the ask; omit to let CTM find '
            + 'it locally, on the hub\'s merged view, or by forwarding.',
        },
        wait_s: {
          type: 'number',
          minimum: 0,
          maximum: MAX_WAIT_S,
          description: `Hold the read open for the decision, in seconds (0-${MAX_WAIT_S}; default 0). `
            + 'Use this instead of re-calling while you wait for the owner.',
        },
      },
      required: ['ref'],
    },
  },
]);

// Point 2 of the registration list: mcp-tool-annotations.js spreads this into TOOL_ANNOTATIONS. Reading
// an ask's state is a closed-world, idempotent read of this pool's own ask ledger.
const ANNOTATIONS = Object.freeze({
  memda_owner_ask_status: Object.freeze({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }),
});

// Output shape. Every property is listed; `additionalProperties: true` keeps CTM additions additive.
const OUTPUT_SCHEMAS = Object.freeze({
  memda_owner_ask_status: {
    type: 'object',
    properties: {
      state: { type: 'string', enum: ['pending', 'decided', 'ended', 'unreachable'] },
      shortRef: { type: 'string' },
      kind: { type: 'string' },
      title: { type: 'string' },
      machine: { type: 'string' },
      machineName: { type: 'string' },
      openSinceIso: { type: 'string' },
      seen: {
        type: 'array',
        items: {
          type: 'object',
          properties: { hubName: { type: 'string' }, surface: { type: 'string' }, lastAtIso: { type: 'string' } },
          additionalProperties: true,
        },
      },
      unseenAlarm: { type: 'boolean' },
      outcome: {
        type: 'object',
        properties: {
          decision: { type: 'string' },
          by: { type: 'string' },
          hubName: { type: 'string' },
          atIso: { type: 'string' },
          ended: { type: 'string' },
        },
        additionalProperties: true,
      },
      hubsConnected: { type: 'number' },
      phoneAlerts: { type: 'string', enum: ['on', 'off'] },
      // Where the owner is right now, straight off CTM's status body — `null` when
      // presence names no fresh active surface ("owner surface unknown").
      ownerActiveOn: {
        type: ['object', 'null'],
        properties: {
          machine: { type: 'string' },
          machineName: { type: 'string' },
          kind: { type: 'string' },
          lastOwnerInputAt: { type: ['number', 'null'] },
        },
        additionalProperties: true,
      },
      next: { type: 'string' },
    },
    required: ['state', 'shortRef', 'title', 'machineName', 'next'],
    additionalProperties: true,
  },
});

function _text(value) {
  return value === undefined || value === null ? '' : String(value);
}

function _iso(ms) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : '';
}

/** A short, deterministic age label ("3 m", "1 h 5 m") — never a bare millisecond count. */
function _ageLabel(ms) {
  const total = Math.max(0, Math.floor(Number(ms) / 1000) || 0);
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes} m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} m` : `${hours} h`;
}

function _clampWaitS(value) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_WAIT_S, n);
}

/**
 * The owner-surface clause `next` carries — where the owner is right now, so an agent
 * can speak on the hub the owner actually uses. `undefined` means the CTM body predates this field (no
 * `ownerActiveOn` key), so nothing is appended and the sentence is byte-identical to before.
 */
function _ownerActiveClause(ownerActiveOn) {
  if (ownerActiveOn === undefined) return '';
  // The surface's owner-facing name only — `machine` is an id, and the rule keeps
  // it in machine-readable fields. CTM fills `machineName` from the label helper, so a nameless row
  // reads as "unknown" rather than naming the owner's surface by id. (This module is a require-free
  // leaf — mcp-contract.test pins the loader's read set — so the label is read from the payload.)
  const name = _text(ownerActiveOn && ownerActiveOn.machineName);
  if (!ownerActiveOn || !name) return ' Owner surface unknown — ask on every hub.';
  return ` The owner is active on ${name} (${_text(ownerActiveOn.kind) || 'unknown'}).`;
}

/** The one sentence an agent can say or act on, built from the ask's state. */
function _nextSentence({ state, machineName, title, shortRef, seen, outcome, ownerActiveOn }, nowMs) {
  const name = machineName || 'the machine';
  const ownerClause = _ownerActiveClause(ownerActiveOn);
  if (state === 'decided') {
    const decision = _text(outcome && outcome.decision) || 'allow';
    const at = _iso(outcome && outcome.at);
    const sentence = decision === 'deny'
      ? `Denied on ${name} at ${at} — do not retry; tell your lead.`
      : `Decided allow on ${name} at ${at} — retry your call; do not ask the owner again.`;
    return `${sentence}${ownerClause}`;
  }
  if (state === 'ended') {
    const reason = _text(outcome && outcome.ended) || 'left_set';
    return `Ended without a decision (${reason}) — retry your call to raise a new ask.${ownerClause}`;
  }
  const lastSeen = Array.isArray(seen) && seen.length ? seen[seen.length - 1] : null;
  if (lastSeen) {
    const where = _text(lastSeen.hubName) || 'a hub';
    const surface = _text(lastSeen.surface) || 'surface';
    const age = _ageLabel(nowMs - (Number(lastSeen.lastAt) || 0));
    return `Open; the owner saw it on ${where} (${surface}) ${age} ago — wait with wait_s; do not re-ask.${ownerClause}`;
  }
  return `Open and not yet seen on any surface — tell the owner: "${title}" (#${shortRef}) on ${name}.${ownerClause}`;
}

/** CTM's `ownerActiveOn` row normalized to the tool's own output shape, or null. */
function _normalizeOwnerActiveOn(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const at = Number(raw.lastOwnerInputAt);
  return {
    machine: _text(raw.machine),
    machineName: _text(raw.machineName),
    kind: _text(raw.kind),
    lastOwnerInputAt: Number.isFinite(at) && at > 0 ? at : null,
  };
}

/** One successful status read → the output object (with `next`). */
function _shapeAsk(body, nowMs) {
  const ask = (body && body.ask) || {};
  const machineName = _text(ask.machineName);
  const seen = (Array.isArray(ask.seen) ? ask.seen : []).map((s) => ({
    hubName: _text(s.hubName),
    surface: _text(s.surface),
    lastAt: Number(s.lastAt) || 0,
    lastAtIso: _iso(s.lastAt),
  }));
  const raw = ask.outcome || null;
  const outcome = raw
    ? {
      decision: _text(raw.decision),
      by: _text(raw.by),
      hubName: _text(raw.hub),
      at: Number(raw.at) || 0,
      atIso: _iso(raw.at),
      ...(raw.ended !== undefined ? { ended: _text(raw.ended) } : {}),
    }
    : undefined;
  const state = _text(ask.state) || 'pending';
  const subscriptions = body && body.push && Number(body.push.subscriptions);
  // A CTM that predates the field sends no `ownerActiveOn` key at all — then the field is
  // null and `next` gains no clause (byte-identical to before). A CTM that sends it (object or null)
  // makes the `next` sentence name the owner's surface, or say "owner surface unknown".
  const hasOwnerActive = Boolean(body) && Object.prototype.hasOwnProperty.call(body, 'ownerActiveOn');
  const ownerActiveOn = hasOwnerActive ? _normalizeOwnerActiveOn(body.ownerActiveOn) : null;
  return {
    state,
    shortRef: _text(ask.shortRef),
    kind: _text(ask.kind),
    title: _text(ask.title),
    machine: _text(ask.machine),
    machineName,
    openSinceIso: _iso(ask.raisedAt),
    seen,
    unseenAlarm: Boolean(ask.unseenAlarmAt),
    ...(outcome ? { outcome } : {}),
    hubsConnected: Math.max(0, Number(body && body.hubsConnected) || 0),
    phoneAlerts: Number.isFinite(subscriptions) && subscriptions > 0 ? 'on' : 'off',
    ownerActiveOn,
    next: _nextSentence({
      state, machineName, title: _text(ask.title), shortRef: _text(ask.shortRef), seen, outcome,
      ownerActiveOn: hasOwnerActive ? ownerActiveOn : undefined,
    }, nowMs),
  };
}

/** The `machine_unreachable` result: a real answer about an unreachable machine (never a thrown fault). */
function _unreachableResult(body, machineHint) {
  const last = (body && body.lastKnown) || null;
  const lastAsk = (last && last.ask) || {};
  // `machineHint` is whatever the caller passed as `machine=` — an id or a
  // name — so `next`, which is meant to be relayed to the owner, names the machine only when CTM's own
  // row carries a label. The hint stays in the machine-readable `machine` field below.
  const machineName = _text(lastAsk.machineName) || 'the machine';
  const state = _text(lastAsk.state) || 'unknown';
  return {
    state: 'unreachable',
    shortRef: _text(lastAsk.shortRef),
    kind: _text(lastAsk.kind),
    title: _text(lastAsk.title),
    machine: _text(lastAsk.machine) || _text(machineHint),
    machineName,
    openSinceIso: _iso(lastAsk.raisedAt),
    seen: [],
    unseenAlarm: false,
    hubsConnected: 0,
    phoneAlerts: 'off',
    // An unreachable machine's presence is unknown from here — never a guessed surface.
    ownerActiveOn: null,
    stale: Boolean(last && last.stale),
    next: `${machineName} unreachable; last known: ${state} — say it is unreachable; do not quote a card.${_ownerActiveClause(null)}`,
  };
}

/**
 * One `memda_owner_ask_status` call.
 *
 * @param {object} ctmContextClient the injected CTM context client (memory/ctm-context-client.js)
 * @param {{ref?: string, machine?: string, wait_s?: number}} [args]
 * @param {{now?: () => number}} [deps] injectable clock (a test pins the seen-age wording)
 * @returns {Promise<object>} the output object
 */
async function executeOwnerAskStatus(ctmContextClient, args = {}, deps = {}) {
  const ref = typeof args.ref === 'string' ? args.ref.trim() : _text(args.ref).trim();
  if (!ref) {
    const err = new Error('ref_required: pass the ask\'s 8-hex ref or its full id');
    err.code = 'ref_required';
    throw err;
  }
  const machine = typeof args.machine === 'string' ? args.machine.trim() : '';
  const waitMs = _clampWaitS(args.wait_s) * 1000;
  // The HTTP timeout must EXCEED the wait, so a decision near the end of the hold still returns.
  const timeoutMs = Math.max(DEFAULT_TIMEOUT_MS, waitMs + WAIT_HEADROOM_MS);
  let body;
  try {
    body = await ctmContextClient.ownerAskStatus({ ref, machine, waitMs, timeoutMs });
  } catch (err) {
    // CTM's code passes through verbatim. An unreachable machine is a first-class ANSWER (its own
    // `next` sentence), so it is shaped into a result; every other code is re-thrown untouched.
    const code = _text(err && err.code);
    if (code === 'machine_unreachable') return _unreachableResult(err && err.body, machine);
    throw err;
  }
  const now = typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
  return _shapeAsk(body, now);
}

/**
 * mcp-server.js's thin dispatch row: resolve the handler for `name` and run it against the injected CTM
 * client. Mirrors lib/owner-question-tools.js#runOwnerQuestionTool.
 */
function runOwnerAskStatusTool(name, args = {}, context = {}, ctmContextClient = null) {
  if (!TOOL_NAMES.includes(name)) throw new Error(`unknown owner-ask-status tool: ${name}`);
  if (!ctmContextClient || typeof ctmContextClient.ownerAskStatus !== 'function') {
    const err = new Error('ctm_client_unavailable: memda_owner_ask_status needs the injected CTM context client (mcp-server.js passes ctmContextClient)');
    err.code = 'ctm_client_unavailable';
    throw err;
  }
  return executeOwnerAskStatus(ctmContextClient, args, context);
}

module.exports = {
  TOOL_NAMES,
  TOOLS,
  ANNOTATIONS,
  OUTPUT_SCHEMAS,
  MAX_WAIT_S,
  DEFAULT_TIMEOUT_MS,
  WAIT_HEADROOM_MS,
  executeOwnerAskStatus,
  runOwnerAskStatusTool,
};
