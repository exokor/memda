'use strict';

// CTM's half
// of the phone socket ledger.
//
// The phone appends one entry to a 64-entry ring on every close it initiates or observes and sends
// the unsent entries ONCE in a `client-socket-report` frame right after its next `hello`
// (public/m/reconnect-policy.js owns the ring, public/m/app.js the wiring). This module keeps the
// last 256 entries CTM has received and counts every entry by trigger × transport, which is what
// answers whether the reconnect the user sees is the designed hidden-close: the counts are
// LIFETIME totals, so a busy phone cannot be aged out of the picture by the ring cap.
//
// Two rules make the data trustworthy:
//   * the PHONE'S values are untrusted input — every field is validated and clamped here, and an
//     unknown trigger is counted as `other` rather than dropped, so a shape change is visible
//     instead of silent;
//   * `transport` is NOT read from the frame. CTM derives it from the socket's own ingress
//     provenance (relay mark / managed-tunnel classification / everything else = lan), so the
//     phone's advisory guess can never disagree with what CTM knows about the connection.
//
// Process-local, in-memory, bounded (256 entries): diagnostics-only telemetry, never persisted and
// never a control input.

// The process-wide plugin-ingress mark (lib/plugin-ingress.js writes it at accept time; read
// through the global symbol registry so this module never needs a plugin-host import).
const INGRESS_PLUGIN = Symbol.for('ctm.ingress.plugin');

const RING_CAPACITY = 256;
// The phone's ring is 64 entries; a report is never trusted to be small.
const MAX_ENTRIES_PER_REPORT = 256;
const MAX_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CLOSE_CODE = 4999;
const REASON_MAX_LENGTH = 200;

// The closed set of causes. Mirrors public/m/reconnect-policy.js's SOCKET_LEDGER_TRIGGERS — keep
// the two in lockstep (a phone that learns a new trigger without CTM counting it lands in `other`,
// which is exactly the signal that this list is stale).
const TRIGGERS = new Set([
  'pong_dead', 'socket_closed', 'socket_error', 'hidden', 'restart_1012',
  'auth', 'instance', 'lease', 'replaced', 'offline', 'other',
]);
const TRANSPORTS = new Set(['relay', 'tunnel', 'lan']);

/** @type {Array<object>} newest last; the ring never exceeds RING_CAPACITY. */
const ring = [];
/** @type {Map<string, Map<string, number>>} trigger -> transport -> lifetime count. */
const triggers = new Map();
let reportsReceived = 0;
let entriesReceived = 0;

function normalizeTrigger(value) {
  const trigger = typeof value === 'string' ? value : '';
  return TRIGGERS.has(trigger) ? trigger : 'other';
}

function normalizeDuration(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.min(MAX_DURATION_MS, Math.round(number));
}

function normalizeStamp(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.round(number);
}

function normalizeCode(value) {
  const code = Math.trunc(Number(value));
  if (!Number.isFinite(code) || code < 0) return 0;
  return Math.min(MAX_CLOSE_CODE, code);
}

// The socket behind a ws (Node's `ws` keeps it on `_socket`; test doubles may expose `socket` or
// BE the socket). Never throws on a missing/hostile object.
function underlyingSocket(source) {
  if (!source || typeof source !== 'object') return null;
  return source._socket || source.socket || source;
}

// `relay` when the upgrade arrived on the relay plugin's ingress listener, `tunnel` when the
// request classified as a managed tunnel (ws.tunnelClass, server/parts/27-state-sync.js), else
// `lan`. Total: a socket CTM cannot classify is `lan`, the on-box/LAN/tailnet default.
function deriveTransport(source) {
  if (!source || typeof source !== 'object') return 'lan';
  try {
    const socket = underlyingSocket(source);
    if (socket && socket[INGRESS_PLUGIN] && socket[INGRESS_PLUGIN].pluginId === 'relay') return 'relay';
    return source.tunnelClass && source.tunnelClass.kind === 'tunnel' ? 'tunnel' : 'lan';
  } catch {
    /* expected: a proxy- or getter-backed socket may throw on the symbol / tunnelClass read — a
       socket this module cannot classify is `lan`, the on-box/LAN/tailnet default. */
    return 'lan';
  }
}

function normalizeEntry(entry, { clientId, transport, receivedAt }) {
  const source = entry && typeof entry === 'object' ? entry : {};
  return {
    at: normalizeStamp(source.at, receivedAt),
    code: normalizeCode(source.code),
    reason: typeof source.reason === 'string' ? source.reason.slice(0, REASON_MAX_LENGTH) : '',
    trigger: normalizeTrigger(source.trigger),
    openMs: normalizeDuration(source.openMs),
    lastInboundAgoMs: normalizeDuration(source.lastInboundAgoMs),
    srttMs: normalizeDuration(source.srttMs),
    transport,
    clientId: clientId || '',
    receivedAt,
  };
}

function countFor(trigger, transport) {
  let byTransport = triggers.get(trigger);
  if (!byTransport) {
    byTransport = new Map();
    triggers.set(trigger, byTransport);
  }
  byTransport.set(transport, (byTransport.get(transport) || 0) + 1);
}

/**
 * Record the entries of one `client-socket-report` frame.
 * @param {unknown} entries the frame's `entries` array (untrusted)
 * @param {{ clientId?: string, transport?: string }} context the server-derived provenance
 * @returns {{ recorded: number, skipped: number }}
 */
function record(entries, context = {}) {
  const receivedAt = Date.now();
  const transport = TRANSPORTS.has(context.transport) ? context.transport : deriveTransport(context.source);
  const clientId = typeof context.clientId === 'string' ? context.clientId.slice(0, 128) : '';
  const list = Array.isArray(entries) ? entries : [];
  const accepted = list.length > MAX_ENTRIES_PER_REPORT ? list.slice(-MAX_ENTRIES_PER_REPORT) : list;
  let recorded = 0;
  for (const entry of accepted) {
    if (!entry || typeof entry !== 'object') continue;
    const normalized = normalizeEntry(entry, { clientId, transport, receivedAt });
    ring.push(normalized);
    while (ring.length > RING_CAPACITY) ring.shift();
    countFor(normalized.trigger, normalized.transport);
    recorded += 1;
  }
  reportsReceived += 1;
  entriesReceived += recorded;
  // `skipped` counts everything the frame offered that the ring did not take: non-object entries
  // AND the overflow past MAX_ENTRIES_PER_REPORT (a client is never trusted to bound its own list).
  return { recorded, skipped: list.length - recorded };
}

/** `{ [trigger]: { [transport]: n } }` — lifetime totals, every trigger seen (even at 0 elsewhere). */
function counts() {
  const out = {};
  for (const [trigger, byTransport] of triggers) {
    const row = {};
    for (const transport of TRANSPORTS) {
      const value = byTransport.get(transport) || 0;
      if (value) row[transport] = value;
    }
    out[trigger] = row;
  }
  return out;
}

/** The newest `n` entries (oldest first), copies so a reader can never mutate the ring. */
function recent(n = 20) {
  const size = Math.max(0, Math.floor(Number(n) || 0));
  if (!size) return [];
  return ring.slice(-size).map((entry) => ({ ...entry }));
}

function totals() {
  return { reports: reportsReceived, entries: entriesReceived, retained: ring.length, capacity: RING_CAPACITY };
}

/** Test-only: forget everything. */
function reset() {
  ring.length = 0;
  triggers.clear();
  reportsReceived = 0;
  entriesReceived = 0;
}

module.exports = {
  record, counts, recent, totals, reset, deriveTransport,
  RING_CAPACITY, MAX_ENTRIES_PER_REPORT, MAX_CLOSE_CODE, REASON_MAX_LENGTH, TRIGGERS, TRANSPORTS,
};
