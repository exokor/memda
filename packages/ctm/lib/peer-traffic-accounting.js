'use strict';

// The bounded, payload-free counter the fleet reads
// before anyone is allowed to claim an optimization.
//
// The contract is deliberately small and total:
//
//   * counter identity is peer + domain + direction, so a report can say WHICH conversation grew —
//     "control to box-7", "ctm-replica from box-2" — instead of one opaque total;
//   * `jsonBytes` counts APPLICATION bytes the caller already measured. Framing/TLS overhead is not
//     measured here at all, so `transportBytes` is `null`, never an inferred 0;
//   * the closed vocabularies (domain, direction, kind) are validated before any mutation, so a
//     typo cannot invent a private counter bucket;
//   * the peer map is bounded by a fixed finite `maxPeers`; the oldest-inserted peer is evicted for
//     the next new peer and its counters are folded into ONE overflow row, so totals are conserved
//     rather than silently dropped;
//   * nothing here stores payloads, URLs or logs — only ids and numbers, and a snapshot returns
//     copies of its own state, so a caller cannot mutate the accounting.
//
// The in-memory counter above has no timers and no IO (`now` is injected; tests fake it). The
// PERSISTED per-peer × stream × direction ledger further down (`createPeerTrafficLedger` +
// `noteBytes`/`rollup`/`hourlySeries`) is the store that answers "which peer and which
// stream moved these bytes" across restarts; its fs/timers are injected the same way, and it never
// blocks or fails a request. Both live here so there is exactly ONE traffic-accounting module.
//
// ONE PROCESS-WIDE SINGLETON (`getProcessAccounting`). The explicit `createPeerTrafficAccounting`
// factory stays the DI seam for tests and for a caller that wants its own private counter; the
// singleton exists so an ordinary module (a route, a link, a transport) can note traffic without
// being handed an instance through every constructor. It is created LAZILY on first use, on the
// factory defaults (maxPeers 64, real clock), and it is NEVER replaced — `resetProcessTrafficForTests`
// empties the SAME object in place so any reference a caller already holds stays valid. The
// `*ProcessTraffic` wrappers are transport-safe: a malformed note is caught and dropped as a
// diagnostic (returning `false`) instead of throwing into a sender's hot path.

const fs = require('node:fs');
const path = require('node:path');
const { callbackify } = require('node:util');
// A worker-thread process gets its OWN copy of this module. Its ledger records nothing
// locally and never writes the file — it broadcasts each note to the main-thread process ledger.
const { isMainThread, BroadcastChannel } = require('node:worker_threads');
const { getDataDir } = require('./data-dir');
const flags = require('./env-flags');
// The platform seam: the atomic-replace rule (`renameReplace`) and the owner-only file mode. Reaching
// both through packages/shared/platform keeps this file off the raw rename / mode-literal counts the
// platform-seam lint watches (the same cure lib/daily-backup-ledger.js uses).
const { renameReplace } = require('@memda/shared/platform/fs-replace.js');
const { OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');

// The closed domain vocabulary. Adding a domain is a protocol change (a new counter identity), never
// a caller's private extension.
const DOMAINS = Object.freeze([
  'control',
  'health',
  'catalog',
  'terminal',
  'history',
  'assets',
  'ctm-replica',
  'brain-replica',
  'conversation-replica',
  'join',
]);
const DIRECTIONS = Object.freeze(['sent', 'received']);
// What a frame was: an ordinary data frame, subscription-ish markers, and bulk shapes that the
// multi-hub design needs to tell apart (a `full` that keeps repeating is exactly the quadratic bug).
const KINDS = Object.freeze(['data', 'full', 'delta', 'checkpoint', 'elided', 'resync']);

const DOMAIN_SET = new Set(DOMAINS);
const DIRECTION_SET = new Set(DIRECTIONS);
const KIND_SET = new Set(KINDS);

const DEFAULT_MAX_PEERS = 64;
// Same id bound the mesh/registry use (lib/hub-bridge-mesh.js `_string(value, 200)`): an id is a
// machine instance id, never a URL or a payload, and an over-long one is a bug worth surfacing.
const MAX_PEER_ID_LENGTH = 200;

function _zeroKinds() {
  return { data: 0, full: 0, delta: 0, checkpoint: 0, elided: 0, resync: 0 };
}

function _zeroCell() {
  return { jsonBytes: 0, frames: 0, kinds: _zeroKinds() };
}

function _copyKinds(kinds) {
  const copy = {};
  for (const kind of KINDS) copy[kind] = kinds[kind];
  return copy;
}

function _copyCell(cell) {
  return { jsonBytes: cell.jsonBytes, frames: cell.frames, kinds: _copyKinds(cell.kinds) };
}

function _addCell(target, source) {
  target.jsonBytes += source.jsonBytes;
  target.frames += source.frames;
  for (const kind of KINDS) target.kinds[kind] += source.kinds[kind];
}

function _closed(value, allowed, label) {
  if (typeof value !== 'string' || !allowed.has(value)) {
    throw new TypeError(`peer-traffic-accounting: ${label} must be one of ${[...allowed].join(', ')}`);
  }
  return value;
}

function _count(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`peer-traffic-accounting: ${label} must be a non-negative finite number`);
  }
  return value;
}

function _peerId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id) throw new TypeError('peer-traffic-accounting: peerId must be a non-empty string');
  if (id.length > MAX_PEER_ID_LENGTH) {
    throw new TypeError(`peer-traffic-accounting: peerId must be at most ${MAX_PEER_ID_LENGTH} characters`);
  }
  return id;
}

/**
 * createPeerTrafficAccounting({ now = Date.now, maxPeers = 64 } = {}) -> { note, snapshot, reset }
 *
 *   note({ peerId, domain, direction, jsonBytes = 0, frames = 1, kind = 'data' })
 *     Validates first, mutates second: a refused note changes nothing at all.
 *   snapshot()
 *     `{ startedAt, observedAt, scope: 'this-process', coverage: 'partial', peers: [...], overflow,
 *     transportBytes: null }` — every nested object is a fresh copy of internal state.
 *   reset()
 *     Empties peers and overflow and moves `startedAt` to the current `now()`.
 */
function createPeerTrafficAccounting(options = {}) {
  const opts = options || {};
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const maxPeers = opts.maxPeers === undefined ? DEFAULT_MAX_PEERS : opts.maxPeers;
  if (!Number.isInteger(maxPeers) || maxPeers < 1) {
    throw new TypeError('peer-traffic-accounting: maxPeers must be a positive integer');
  }

  // Insertion-ordered peer map: iteration order IS the eviction order (oldest first).
  let peers = new Map();
  let overflow = { peers: 0, ..._zeroCell() };
  let startedAt = now();

  function evictOldestIfFull() {
    if (peers.size < maxPeers) return;
    const oldestId = peers.keys().next().value;
    const oldest = peers.get(oldestId);
    peers.delete(oldestId);
    overflow.peers += 1;
    for (const byDirection of oldest.domains.values()) {
      _addCell(overflow, byDirection.sent);
      _addCell(overflow, byDirection.received);
    }
  }

  function note(entry) {
    const input = entry === undefined || entry === null ? {} : entry;
    if (typeof input !== 'object') throw new TypeError('peer-traffic-accounting: note expects an object');
    const peerId = _peerId(input.peerId);
    const domain = _closed(input.domain, DOMAIN_SET, 'domain');
    const direction = _closed(input.direction, DIRECTION_SET, 'direction');
    const kind = input.kind === undefined ? 'data' : _closed(input.kind, KIND_SET, 'kind');
    const jsonBytes = _count(input.jsonBytes === undefined ? 0 : input.jsonBytes, 'jsonBytes');
    const frames = _count(input.frames === undefined ? 1 : input.frames, 'frames');

    let peer = peers.get(peerId);
    if (!peer) {
      evictOldestIfFull();
      peer = { peerId, domains: new Map() };
      peers.set(peerId, peer);
    }
    let byDirection = peer.domains.get(domain);
    if (!byDirection) {
      byDirection = { sent: _zeroCell(), received: _zeroCell() };
      peer.domains.set(domain, byDirection);
    }
    const cell = byDirection[direction];
    cell.jsonBytes += jsonBytes;
    cell.frames += frames;
    cell.kinds[kind] += frames;
  }

  function snapshot() {
    const outPeers = [];
    for (const peer of peers.values()) {
      const byDomain = {};
      const totals = _zeroCell();
      for (const [domain, byDirection] of peer.domains) {
        byDomain[domain] = { sent: _copyCell(byDirection.sent), received: _copyCell(byDirection.received) };
        _addCell(totals, byDirection.sent);
        _addCell(totals, byDirection.received);
      }
      outPeers.push({ peerId: peer.peerId, jsonBytes: totals.jsonBytes, frames: totals.frames, kinds: totals.kinds, byDomain });
    }
    return {
      startedAt,
      observedAt: now(),
      scope: 'this-process',
      coverage: 'partial',
      peers: outPeers,
      overflow: { peers: overflow.peers, jsonBytes: overflow.jsonBytes, frames: overflow.frames, kinds: _copyKinds(overflow.kinds) },
      transportBytes: null,
    };
  }

  function reset() {
    peers = new Map();
    overflow = { peers: 0, ..._zeroCell() };
    startedAt = now();
  }

  return { note, snapshot, reset };
}

// The process-wide instance. `null` until first use; `resetProcessTrafficForTests` never re-assigns
// it, only empties it.
let processAccounting = null;

/**
 * getProcessAccounting() -> the ONE process-wide counter.
 *
 * Lazily created on the factory defaults (`maxPeers` = DEFAULT_MAX_PEERS, the real clock) and
 * returned by identity on every later call.
 */
function getProcessAccounting() {
  if (!processAccounting) processAccounting = createPeerTrafficAccounting();
  return processAccounting;
}

/**
 * noteProcessTraffic(entry) -> boolean
 *
 * Delegates to the process counter's `note`. Diagnostics, never a transport failure: a malformed or
 * refused entry is caught and dropped (returns `false`), so production send paths can note
 * unconditionally. It never throws, never logs, never retries and never partially applies a refused
 * entry (the underlying `note` validates before it mutates).
 */
function noteProcessTraffic(entry) {
  try {
    getProcessAccounting().note(entry);
    return true;
  } catch {
    return false;
  }
}

/** snapshotProcessTraffic() -> a fresh COPY of the process counter's current state. */
function snapshotProcessTraffic() {
  return getProcessAccounting().snapshot();
}

/**
 * resetProcessTrafficForTests() -> the SAME process counter, emptied.
 *
 * Test seam only: it resets the existing instance in place (references stay stable) rather than
 * building a new one, so accounting identity is preserved across a reset.
 */
function resetProcessTrafficForTests() {
  getProcessAccounting().reset();
  return processAccounting;
}

// ==============================================================================================
// Relay traffic: the PERSISTED per-peer × stream × direction byte ledger.
//
// "Which peer and which stream moved these bytes?" was unanswerable: the `[peer-request]` line is
// log-only, lib/peer-tunnel.js's `countBytes` default is null and production wires no deps, and
// relay-ingress socket bytes were never counted at all. This ledger keys every byte by
// `(hourUtc, peerId, stream, direction)`:
//
//   * stream = the dial `purpose` for an HTTP dial (lib/peer-transport `_purposeOf`),
//     `'tunnel'` for a peer tunnel close, and `'ingress:<routeClass>'` for a relay-ingress socket
//     (`routeClass` = lib/transport-security `classifyTunnelRequest().kind`, or `'ws'` for an
//     upgrade).
//   * direction = `'in'` | `'out'`, from CTM's point of view. A tunnel close reports ONE
//     bidirectional total and is recorded under `'in'` by convention (the wiring comment says so).
//
// The ledger NEVER blocks or fails a request. Recording is a synchronous O(1) in-memory add;
// persistence is a coalesced background flush (one write per LEDGER_FLUSH_MS) that (a) AWAITS the
// boot load so a flush can never erase the file, (b) writes atomically through a per-pid temp file +
// rename, and (c) swallows every fault into a throttle-once-per-hour report — the dial/tunnel/socket
// that noted the bytes has already completed by the time a write can fail.
//
// The hour map is bounded: LEDGER_MAX_KEYS_PER_HOUR distinct `(peerId, stream, direction)` triples
// per hour; once an hour is full, every further triple folds into the ONE reserved
// `(_other, _other, direction)` row, so totals are conserved rather than dropped.
// ==============================================================================================

const LEDGER_FLUSH_MS = 60_000;
const LEDGER_RETENTION_DAYS = 35;
const LEDGER_MAX_KEYS_PER_HOUR = 512;
// The reserved fold target once an hour reaches the cap (the bounded-memory rule). '_other' is the
// brief's overflow stream name; the peer id is folded too so a peer-cardinality burst can never
// re-inflate the map past the cap.
const LEDGER_OVERFLOW_STREAM = '_other';
const LEDGER_OVERFLOW_PEER = '_other';
const LEDGER_DIRECTIONS = Object.freeze(['in', 'out']);
const LEDGER_DIRECTION_SET = new Set(LEDGER_DIRECTIONS);
// The fourth key part — HOW the bytes travelled. `lan` = a pinned private-LAN
// dial, `relay` = a dial to one of the peer's relay origins, `direct` = any other dial the transport
// made itself, `unknown` = a note that named no `via` (every row written before the `via` key existed). The vocabulary is closed:
// an absent or unrecognised value is recorded as `unknown`, never invented.
const LEDGER_VIAS = Object.freeze(['lan', 'relay', 'direct', 'unknown']);
const LEDGER_VIA_SET = new Set(LEDGER_VIAS);
const LEDGER_DEFAULT_VIA = 'unknown';
const LEDGER_RETENTION_MS = LEDGER_RETENTION_DAYS * 24 * 3600_000;
// The rollup dimensions a caller may group by (direction and via are ALWAYS keys, per the API contract).
const ROLLUP_DIMENSIONS = Object.freeze(['hourUtc', 'peerId', 'stream', 'direction', 'via']);
const ROLLUP_DIMENSION_SET = new Set(ROLLUP_DIMENSIONS);
const LEDGER_STREAM_MAX_LENGTH = 64;
const HOUR_KEY_RE = /^\d{4}-\d{2}-\d{2}T\d{2}$/;
// The in-memory relay ring — 12 buckets of 5 minutes (≤ 60 min), fed by every
// `via:'relay'` note, so a caller can ask "how much relay traffic just moved" without a file read.
const RELAY_BUCKET_MS = 300_000;
const RELAY_RING_BUCKETS = 12;
// Composite map key: peerId \u0000 stream \u0000 direction \u0000 via. Every part is stripped of
// control characters (including NUL) before it is joined, so the split is always lossless.
const LEDGER_KEY_SEP = '\u0000';

function ledgerHourKey(ms) {
  const at = Number.isFinite(ms) ? ms : Date.now();
  return new Date(at).toISOString().slice(0, 13);
}

// Strip control characters and cap the length. A peer/stream id is an identifier, never a payload.
function _ledgerToken(value, max) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .slice(0, max);
}

function _ledgerComposite(peerId, stream, direction, via) {
  return `${peerId}${LEDGER_KEY_SEP}${stream}${LEDGER_KEY_SEP}${direction}${LEDGER_KEY_SEP}${via}`;
}

// Split ONE stored composite key into its four parts, folding every legacy 3-part key
// (`peerId␀stream␀direction`, written before the `via` axis) to `via:'unknown'`. Returns
// null for anything that is not a 3- or 4-part key with a known direction.
function _splitLedgerKey(rawKey) {
  const parts = String(rawKey).split(LEDGER_KEY_SEP);
  if (parts.length !== 3 && parts.length !== 4) return null;
  const [peerId, stream, direction] = parts;
  const rawVia = parts.length === 4 ? parts[3] : LEDGER_DEFAULT_VIA;
  if (!LEDGER_DIRECTION_SET.has(direction)) return null;
  return { peerId, stream, direction, via: LEDGER_VIA_SET.has(rawVia) ? rawVia : LEDGER_DEFAULT_VIA };
}

function _ledgerPruneHours(hours, nowMs) {
  const cutoffKey = ledgerHourKey(Number(nowMs) - LEDGER_RETENTION_MS);
  for (const key of [...hours.keys()]) {
    if (!HOUR_KEY_RE.test(key) || key < cutoffKey) hours.delete(key);
  }
}

/**
 * createPeerTrafficLedger({ filePath, enabled = true, now, writeFile, readFile, mkdir, rename,
 * setIntervalFn, clearIntervalFn, warn }) -> { enabled, noteBytes, rollup, hourlySeries, flush,
 * stop, ready }
 *
 * DI seams mirror lib/tunnel-egress-ledger.js: fs/timer functions are injected so tests never touch
 * the real filesystem or timers; the boot load is ASYNC (a sync fs API on the main thread is
 * lint-forbidden) and `ready` resolves once the persisted file has been MERGED into this boot's
 * state (a count recorded before the load finished is added to, never overwritten).
 */
function createPeerTrafficLedger(options = {}) {
  const opts = options || {};
  // A non-main-thread instance is a pure relay: it never opens the persistence file and never arms a
  // flush timer, so a worker can never race the main process's write.
  const filePath = isMainThread ? (opts.filePath || null) : null;
  const enabled = opts.enabled !== false;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const writeFile = typeof opts.writeFile === 'function' ? opts.writeFile : (...args) => fs.promises.writeFile(...args);
  const readFile = typeof opts.readFile === 'function' ? opts.readFile : (...args) => fs.promises.readFile(...args);
  const mkdir = typeof opts.mkdir === 'function' ? opts.mkdir : (...args) => fs.promises.mkdir(...args);
  const rename = typeof opts.rename === 'function' ? opts.rename : fs.promises.rename.bind(fs.promises);
  const setIntervalFn = typeof opts.setIntervalFn === 'function' ? opts.setIntervalFn : setInterval;
  const clearIntervalFn = typeof opts.clearIntervalFn === 'function' ? opts.clearIntervalFn : clearInterval;
  const warn = typeof opts.warn === 'function' ? opts.warn : console.warn;

  // hourKey -> Map<compositeKey, { bytes, count }>
  const hours = new Map();
  let dirty = false;
  let flushInFlight = null;
  const flushTimer = enabled && filePath
    ? setIntervalFn(() => { void _flush(); }, LEDGER_FLUSH_MS)
    : null;
  if (flushTimer && typeof flushTimer.unref === 'function') flushTimer.unref();

  // Report a fault at most once per (hour, message). A persistence layer that throws on every
  // flush of the same hour produces exactly one line, not one per tick.
  const reported = new Set();
  function report(message) {
    const text = String(message || 'peer traffic ledger error');
    const token = `${ledgerHourKey(now())}${LEDGER_KEY_SEP}${text}`;
    if (reported.has(token)) return;
    reported.add(token);
    try {
      warn(`[peer-traffic-ledger] ${text}`);
    } catch {
      // expected: a throwing warn sink must not break the request that triggered the report
    }
  }

  function _cell(hourKey, peerId, stream, direction, via) {
    let hour = hours.get(hourKey);
    if (!hour) {
      hour = new Map();
      hours.set(hourKey, hour);
    }
    const key = _ledgerComposite(peerId, stream, direction, via);
    const existing = hour.get(key);
    if (existing) return existing;
    // The cap counts distinct rows. The last (directions × vias) slots are reserved for the overflow
    // rows, so the map can never exceed LEDGER_MAX_KEYS_PER_HOUR entries.
    if (hour.size >= LEDGER_MAX_KEYS_PER_HOUR - LEDGER_DIRECTIONS.length * LEDGER_VIAS.length) {
      const overflowKey = _ledgerComposite(LEDGER_OVERFLOW_PEER, LEDGER_OVERFLOW_STREAM, direction, via);
      const overflow = hour.get(overflowKey);
      if (overflow) return overflow;
      const created = { bytes: 0, count: 0 };
      hour.set(overflowKey, created);
      return created;
    }
    const created = { bytes: 0, count: 0 };
    hour.set(key, created);
    return created;
  }

  // The 5-minute relay ring. bucketIndex -> bytes; a write drops every bucket older than
  // the ring so it can never grow past RELAY_RING_BUCKETS entries.
  const relayRing = new Map();
  function _relayRingAdd(nowMs, bytes) {
    if (!bytes) return;
    const index = Math.floor(nowMs / RELAY_BUCKET_MS);
    relayRing.set(index, (relayRing.get(index) || 0) + bytes);
    const oldest = index - (RELAY_RING_BUCKETS - 1);
    for (const key of [...relayRing.keys()]) {
      if (key < oldest) relayRing.delete(key);
    }
  }

  // Async boot load. Runs once at construction; a flush awaits it. Missing file -> empty, no warn;
  // corrupt file -> the unparseable bytes are discarded with ONE report while this boot's live counts
  // survive. MERGE (never replace): a count recorded before the load resolved lands on the same cell.
  const ready = (async () => {
    if (typeof readFile !== 'function' || !filePath) return;
    let raw = null;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch {
      raw = null; // expected: the first boot has no ledger file yet
    }
    if (raw === null) return;
    try {
      const parsed = JSON.parse(raw);
      const loaded = parsed && typeof parsed === 'object' && parsed.hours && typeof parsed.hours === 'object'
        ? parsed.hours
        : null;
      if (!loaded) throw new Error('ledger file has no hours map');
      for (const [hourKey, entries] of Object.entries(loaded)) {
        if (!HOUR_KEY_RE.test(hourKey) || !entries || typeof entries !== 'object') continue;
        let hour = hours.get(hourKey);
        if (!hour) {
          hour = new Map();
          hours.set(hourKey, hour);
        }
        for (const [rawKey, pair] of Object.entries(entries)) {
          if (!Array.isArray(pair) || pair.length < 2) continue;
          // A legacy 3-part key loads as `via:'unknown'`; the loaded map is re-keyed to the 4-part
          // form, so the next flush writes the new spelling.
          const parts = _splitLedgerKey(rawKey);
          if (!parts) continue;
          const bytes = Number(pair[0]);
          const count = Number(pair[1]);
          if (!Number.isFinite(bytes) || bytes < 0 || !Number.isFinite(count) || count < 0) continue;
          const key = _ledgerComposite(parts.peerId, parts.stream, parts.direction, parts.via);
          if (!hour.has(key) && hour.size >= LEDGER_MAX_KEYS_PER_HOUR) continue; // never grow past the cap on load
          const cell = hour.get(key) || { bytes: 0, count: 0 };
          cell.bytes += bytes;
          cell.count += count;
          hour.set(key, cell);
        }
      }
      _ledgerPruneHours(hours, now());
    } catch (err) {
      report(`discarding corrupt peer traffic ledger ${filePath}: ${(err && err.message) || err}`);
    }
  })();

  // Sync, O(1), never throws. Validates first (a refused note changes nothing); a non-`in`/`out`
  // direction or a negative byte count is refused. Returns true when the bytes were recorded.
  function noteBytes(entry) {
    if (!enabled) return false;
    try {
      const input = entry === undefined || entry === null ? {} : entry;
      if (typeof input !== 'object') return false;
      const peerId = _ledgerToken(input.peerId, MAX_PEER_ID_LENGTH).trim();
      const stream = _ledgerToken(input.stream, LEDGER_STREAM_MAX_LENGTH).trim();
      const direction = input.direction;
      if (!peerId || !stream || !LEDGER_DIRECTION_SET.has(direction)) return false;
      // A closed vocabulary. An absent or unrecognised `via` is recorded as `unknown`, never
      // invented — the same fail-soft shape the rest of this recorder uses.
      const via = LEDGER_VIA_SET.has(input.via) ? input.via : LEDGER_DEFAULT_VIA;
      const bytes = Number(input.bytes === undefined ? 0 : input.bytes);
      const count = Number(input.count === undefined ? 1 : input.count);
      if (!Number.isFinite(bytes) || bytes < 0) return false;
      if (!Number.isFinite(count) || count < 0) return false;
      if (!bytes && !count) return false;
      const nowMs = Number.isFinite(input.nowMs) ? input.nowMs : now();
      // A worker thread records nothing locally — its validated note travels to the
      // main-thread process ledger over the broadcast channel, which is the only writer. Validating
      // BEFORE the post keeps the two sides' accept/refuse rules identical.
      if (!isMainThread) return _postWorkerNote({ peerId, stream, direction, via, bytes, count, nowMs });
      const cell = _cell(ledgerHourKey(nowMs), peerId, stream, direction, via);
      cell.bytes += bytes;
      cell.count += count;
      if (via === 'relay') _relayRingAdd(nowMs, bytes); // The fast relay signal, ring only
      dirty = true;
      return true;
    } catch {
      return false; // expected: recording is diagnostics; a malformed entry is dropped, never thrown
    }
  }

  function _windowKeys(sinceMs, untilMs) {
    const fromKey = Number.isFinite(sinceMs) ? ledgerHourKey(sinceMs) : '';
    const toKey = Number.isFinite(untilMs) ? ledgerHourKey(untilMs) : ledgerHourKey(now());
    return { fromKey, toKey };
  }

  function rollup(input = {}) {
    const opts2 = input || {};
    const requested = Array.isArray(opts2.by) && opts2.by.length ? opts2.by : ['peerId', 'stream'];
    const dims = requested.filter((dim) => ROLLUP_DIMENSION_SET.has(dim));
    if (!dims.length) dims.push('peerId', 'stream');
    const untilMs = Number.isFinite(opts2.untilMs) ? opts2.untilMs : now();
    const { fromKey, toKey } = _windowKeys(opts2.sinceMs, untilMs);
    const groups = new Map();
    for (const [hourKey, hour] of hours) {
      if (fromKey && hourKey < fromKey) continue;
      if (hourKey > toKey) continue;
      for (const [key, cell] of hour) {
        const [peerId, stream, direction, via] = key.split(LEDGER_KEY_SEP);
        const values = { hourUtc: hourKey, peerId, stream, direction, via };
        // `direction` and `via` are ALWAYS keys (the API contract), so a row can never blend a
        // relay leg into a LAN one.
        const row = { direction, via, bytes: 0, count: 0 };
        const parts = [];
        for (const dim of dims) {
          if (dim === 'direction' || dim === 'via') continue;
          row[dim] = values[dim];
          parts.push(values[dim]);
        }
        parts.push(direction, via);
        const groupKey = parts.join('\u0001');
        let group = groups.get(groupKey);
        if (!group) {
          group = row;
          groups.set(groupKey, group);
        }
        group.bytes += cell.bytes;
        group.count += cell.count;
      }
    }
    return [...groups.values()].sort((a, b) => (
      String(a.hourUtc || '').localeCompare(String(b.hourUtc || ''))
      || String(a.peerId || '').localeCompare(String(b.peerId || ''))
      || String(a.stream || '').localeCompare(String(b.stream || ''))
      || String(a.direction || '').localeCompare(String(b.direction || ''))
      || String(a.via || '').localeCompare(String(b.via || ''))
    ));
  }

  // Dense hourly series over the trailing `days`: one row per hour (zeros included so a chart has no
  // gaps), with `bytes` = both directions summed and the per-direction split beside it.
  // A row also carries `via`, one row per via that moved bytes that hour; an hour with no data is a
  // single zero row with `via: null` (a vias-unaware caller sums the rows, so the shape stays a
  // superset of the old one).
  function hourlySeries(input = {}) {
    const opts2 = input || {};
    const nowMs = Number.isFinite(opts2.nowMs) ? opts2.nowMs : now();
    const days = Number.isFinite(opts2.days) && opts2.days > 0 ? Math.floor(opts2.days) : 7;
    const wantedPeer = opts2.peerId === undefined || opts2.peerId === null ? null : String(opts2.peerId);
    const endHourMs = Math.floor(nowMs / 3600_000) * 3600_000;
    const rows = [];
    for (let at = endHourMs - days * 24 * 3600_000; at <= endHourMs; at += 3600_000) {
      const hourKey = ledgerHourKey(at);
      const hour = hours.get(hourKey);
      // via -> running totals; insertion order keeps the first-seen via first, then the rows are
      // sorted by via so the output is stable.
      const buckets = new Map();
      if (hour) {
        for (const [key, cell] of hour) {
          const [peerId, , direction, via] = key.split(LEDGER_KEY_SEP);
          if (wantedPeer !== null && peerId !== wantedPeer) continue;
          let bucket = buckets.get(via);
          if (!bucket) {
            bucket = { bytesIn: 0, bytesOut: 0 };
            buckets.set(via, bucket);
          }
          if (direction === 'in') bucket.bytesIn += cell.bytes;
          else bucket.bytesOut += cell.bytes;
        }
      }
      if (!buckets.size) {
        rows.push({ hourUtc: hourKey, via: null, bytes: 0, bytesIn: 0, bytesOut: 0 });
        continue;
      }
      for (const via of [...buckets.keys()].sort()) {
        const bucket = buckets.get(via);
        rows.push({
          hourUtc: hourKey,
          via,
          bytes: bucket.bytesIn + bucket.bytesOut,
          bytesIn: bucket.bytesIn,
          bytesOut: bucket.bytesOut,
        });
      }
    }
    return rows;
  }

  // The relay-only hourly view. Same dense shape as hourlySeries, but only `via:'relay'` bytes
  // are counted, and the per-direction fields are named `in`/`out` per the reader contract.
  function relaySeries(input = {}) {
    const opts2 = input || {};
    const nowMs = Number.isFinite(opts2.nowMs) ? opts2.nowMs : now();
    const days = Number.isFinite(opts2.days) && opts2.days > 0 ? Math.floor(opts2.days) : 7;
    const endHourMs = Math.floor(nowMs / 3600_000) * 3600_000;
    const rows = [];
    for (let at = endHourMs - days * 24 * 3600_000; at <= endHourMs; at += 3600_000) {
      const hourKey = ledgerHourKey(at);
      const hour = hours.get(hourKey);
      let inBytes = 0;
      let outBytes = 0;
      if (hour) {
        for (const [key, cell] of hour) {
          const [, , direction, via] = key.split(LEDGER_KEY_SEP);
          if (via !== 'relay') continue;
          if (direction === 'in') inBytes += cell.bytes;
          else outBytes += cell.bytes;
        }
      }
      rows.push({ hourUtc: hourKey, in: inBytes, out: outBytes, bytes: inBytes + outBytes });
    }
    return rows;
  }

  // The fast relay signal — the bytes noted with via:'relay' over the trailing
  // `windowMs` (defaults to the whole ring, capped at 60 min by its size), read from the in-memory
  // ring alone so a caller never pays a file read.
  function recentRelayBytes(input = {}) {
    const opts2 = input || {};
    const nowMs = Number.isFinite(opts2.nowMs) ? opts2.nowMs : now();
    const windowMs = Number.isFinite(opts2.windowMs) && opts2.windowMs > 0 ? opts2.windowMs : RELAY_BUCKET_MS * RELAY_RING_BUCKETS;
    const cutoff = nowMs - windowMs;
    // A bucket index b holds [b*BUCKET, (b+1)*BUCKET); a bucket counts when its window overlaps the
    // requested span at all, so a partial bucket at the edge is included rather than dropped.
    let total = 0;
    for (const [index, bytes] of relayRing) {
      if ((index + 1) * RELAY_BUCKET_MS <= cutoff) continue;
      total += bytes;
    }
    return total;
  }

  function _flush() {
    if (flushInFlight) return flushInFlight;
    if (!dirty) return Promise.resolve();
    // Taken: clear dirty synchronously so a change recorded while the write is in flight re-arms it
    // for the next tick. A failed write re-arms dirty in the catch below.
    dirty = false;
    flushInFlight = (async () => {
      try {
        await ready; // never write before the boot load has merged the file
        _ledgerPruneHours(hours, now());
        const out = {};
        for (const [hourKey, hour] of hours) {
          const entries = {};
          for (const [key, cell] of hour) entries[key] = [cell.bytes, cell.count];
          out[hourKey] = entries;
        }
        const body = `${JSON.stringify({ version: 1, hours: out }, null, 2)}\n`;
        const tmpPath = filePath ? `${filePath}.tmp-${process.pid}` : null;
        if (typeof mkdir === 'function' && filePath) await mkdir(path.dirname(String(filePath)), { recursive: true });
        if (typeof writeFile === 'function' && tmpPath) await writeFile(tmpPath, body, { mode: OWNER_FILE_MODE });
        // Through the platform seam (win32 retries a sharing-violation replace); the injected rename is
        // promise-style, so adapt it to the callback shape renameReplace calls.
        if (typeof rename === 'function' && tmpPath) await renameReplace(tmpPath, filePath, { fs: { rename: callbackify(rename) } });
      } catch (err) {
        dirty = true; // failed write -> the next tick retries
        report(`failed to write peer traffic ledger: ${(err && err.message) || err}`);
      } finally {
        flushInFlight = null;
      }
    })();
    return flushInFlight;
  }

  async function flush() {
    if (flushInFlight) return flushInFlight;
    return _flush();
  }

  function stop() {
    if (flushTimer && typeof clearIntervalFn === 'function') clearIntervalFn(flushTimer);
  }

  return { enabled, noteBytes, rollup, hourlySeries, relaySeries, recentRelayBytes, flush, stop, ready };
}

// The broadcast channel a worker-thread ledger posts its notes on. Created LAZILY and
// cached per module instance; `unref()`'d so a worker that only notes traffic is not kept alive by
// the channel alone. The name is a constant so the main-thread subscriber and every worker agree.
const PEER_TRAFFIC_CHANNEL = 'ctm:peer-traffic';
let workerTrafficChannel = null;

// Post ONE note from a non-main-thread ledger. Structured-clone-safe payload only; a non-cloneable
// entry (or a channel fault) is refused, never thrown — accounting is diagnostics.
function _postWorkerNote(entry) {
  try {
    if (!workerTrafficChannel) {
      workerTrafficChannel = new BroadcastChannel(PEER_TRAFFIC_CHANNEL);
      if (typeof workerTrafficChannel.unref === 'function') workerTrafficChannel.unref();
    }
    workerTrafficChannel.postMessage({ t: 'note', entry });
    return true;
  } catch {
    return false; // expected: an uncloneable entry or a dead channel drops the note, never throws
  }
}

// The process-wide ledger. Created LAZILY on first use so a process that never notes traffic never
// opens the file or arms the flush timer; the flag is read at creation (`CTM_PEER_TRAFFIC_LEDGER`,
// default ON — `0`/false/no/off disables recording).
let processLedger = null;
// The main-thread end of the worker->process note channel. Opened once, on the
// FIRST process-ledger use, and `unref()`'d so it never keeps the process alive by itself.
let processTrafficChannel = null;

// Subscribe the process ledger to worker notes. Only the main thread subscribes: a worker's own
// module instance posts instead (its factory never records locally), so there is no echo and exactly
// one writer per process.
function _subscribeProcessChannel(ledger) {
  if (!isMainThread || processTrafficChannel) return;
  try {
    processTrafficChannel = new BroadcastChannel(PEER_TRAFFIC_CHANNEL);
    if (typeof processTrafficChannel.unref === 'function') processTrafficChannel.unref();
    processTrafficChannel.onmessage = (event) => {
      const data = event && event.data;
      if (!data || data.t !== 'note') return;
      try {
        ledger.noteBytes(data.entry);
      } catch {
        // expected: a malformed worker note is dropped; it must never break the channel or the process
      }
    };
  } catch {
    processTrafficChannel = null; // expected: no broadcast support -> worker notes are simply not relayed
  }
}

function getProcessLedger() {
  if (!processLedger) {
    processLedger = createPeerTrafficLedger({
      filePath: path.join(getDataDir(), 'peer-traffic-ledger.json'),
      enabled: flags.boolFlag('CTM_PEER_TRAFFIC_LEDGER', true),
    });
    _subscribeProcessChannel(processLedger);
  }
  return processLedger;
}

/**
 * noteBytes({ peerId, stream, direction, bytes, count = 1, nowMs = Date.now() }) -> boolean
 *
 * The module-level recorder every wiring site calls. Synchronous, O(1), and it NEVER throws —
 * a malformed entry or a disabled ledger returns `false` and the caller's request proceeds.
 */
function noteBytes(entry) {
  try {
    return getProcessLedger().noteBytes(entry);
  } catch {
    return false; // expected: accounting is diagnostics; a fault must never fail the request
  }
}

/** rollup({ sinceMs, untilMs, by }) -> [{ hourUtc?, peerId?, stream?, direction, bytes, count }] */
function rollup(options) {
  try {
    return getProcessLedger().rollup(options);
  } catch {
    return []; // expected: an unreadable ledger is an empty report, never a thrown route
  }
}

/** hourlySeries({ peerId = null, days = 7, nowMs = Date.now() }) -> [{ hourUtc, bytes, bytesIn, bytesOut }] */
function hourlySeries(options) {
  try {
    return getProcessLedger().hourlySeries(options);
  } catch {
    return []; // expected: an unreadable ledger is an empty series, never a thrown route
  }
}

/** relaySeries({ days = 7, nowMs = Date.now() }) -> [{ hourUtc, in, out, bytes }], relay legs only. */
function relaySeries(options) {
  try {
    return getProcessLedger().relaySeries(options);
  } catch {
    return []; // expected: an unreadable ledger is an empty series, never a thrown route
  }
}

/** recentRelayBytes({ windowMs, nowMs }) -> the relay bytes in the in-memory ring inside the window. */
function recentRelayBytes(options) {
  try {
    return getProcessLedger().recentRelayBytes(options);
  } catch {
    return 0; // expected: an unreadable ring is zero, never a thrown route
  }
}

/** The process ledger's boot load (a route may await it so a cold read sees the persisted file). */
function ledgerReady() {
  return getProcessLedger().ready;
}

/** Test seam: install a private ledger (or `null` to drop back to the lazy singleton). */
function _setPeerTrafficLedgerForTests(ledger) {
  processLedger = ledger || null;
}

/** Test seam: stop and forget the process ledger so the next use rebuilds it. */
function _resetPeerTrafficLedgerForTests() {
  if (processLedger && typeof processLedger.stop === 'function') processLedger.stop();
  processLedger = null;
  if (processTrafficChannel && typeof processTrafficChannel.close === 'function') {
    try {
      processTrafficChannel.close();
    } catch {
      // expected: a channel already closing must not fail a test reset
    }
  }
  processTrafficChannel = null;
}

module.exports = {
  createPeerTrafficAccounting,
  getProcessAccounting,
  noteProcessTraffic,
  snapshotProcessTraffic,
  resetProcessTrafficForTests,
  DOMAINS,
  DIRECTIONS,
  KINDS,
  DEFAULT_MAX_PEERS,
  // Persisted ledger
  createPeerTrafficLedger,
  noteBytes,
  rollup,
  hourlySeries,
  relaySeries,
  recentRelayBytes,
  ledgerReady,
  PEER_TRAFFIC_CHANNEL,
  _setPeerTrafficLedgerForTests,
  _resetPeerTrafficLedgerForTests,
  LEDGER_FLUSH_MS,
  LEDGER_RETENTION_DAYS,
  LEDGER_MAX_KEYS_PER_HOUR,
  LEDGER_DIRECTIONS,
  LEDGER_VIAS,
  RELAY_BUCKET_MS,
  RELAY_RING_BUCKETS,
  LEDGER_OVERFLOW_STREAM,
};
