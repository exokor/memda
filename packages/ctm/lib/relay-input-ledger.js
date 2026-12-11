'use strict';

// The HUB-side input ledger — the record of every relayed `input` frame the hub handed to a socket, so a
// keystroke survives the link being abandoned.
//
// The failure mode: keystrokes typed into a box session through another machine's page were
// lost when that machine's network address moved and the viewer link stopped answering, so the
// delivery probe (lib/relay-upstream-health.js) force-reconnected it. The keystroke frames already
// written were never re-sent — `_sendUpstream` returned `true` and kept no record (silent-drop site #1), and `_onHello`
// replayed only `pendingSends` (frames queued while the link was still dialing). The keys were lost.
//
// The mechanism: one ledger per link. Every relayed `input` frame is stamped with
// `relayInput = { lineage, seq }` (seq monotonic per ledger, never reset across reconnects). A frame is
// confirmed when the delivery probe's pong — which rides the SAME ordered byte stream as the data written
// before its ping — arrives for the probe that was armed at or after its seq. On
// the next `_onHello` the still-unconfirmed entries are re-sent in seq order with their ORIGINAL
// `relayInput`; re-stamping must never happen, or seq order would break and the box would drop the
// replay as duplicates.
//
// This module ALSO owns the three things the held-keys feature needs from the hub side —
//   * `atMono` on every entry: a hub MONOTONIC stamp beside the wall clock `at`, so `ageMs =
//     monoNow - atMono` is immune to an NTP step on the hub during the outage (no wall clock crosses the
//     link; the box places the key from a duration, see lib/relay-held-order.js).
//   * `heldForSession`: the exact held characters for ONE session — `{seq, data}`, seq order,
//     bounded by `maxBytes`, never the frame or its byte count, so a rollup/log can never carry payload.
//   * `refuseSeq`: free exactly ONE seq as refused (a box `relay_superseded` verdict), never as
//     confirmed, emitting the existing `onRefuse` path so every viewer's count moves.
//   * `openRun`/`closeRun`: one outage = one held run. The run opens when the link leaves the
//     healthy state and closes when the link is healthy again (the first post-replay pong, or a hello that
//     leaves nothing held); frames stamped while it is open (live or replayed) carry `held`/`heldRunId`.
//
// Why a module and not the relay: lib/remote-machine-link.js sits exactly at its 1500-line ceiling
// (tools/file-size-lint.js), so all ledger logic lives here and the relay keeps folded one-line call sites.
// The module is PURE (an injected clock and a `onRefuse` sink) and never requires the relay back, so
// lib/** stays acyclic (the same shape as lib/remote-machine-link-input-dropped.js).

const RELAY_INPUT_LEDGER_MAX_FRAMES = 256;
const RELAY_INPUT_LEDGER_MAX_BYTES = 262144; // (256 KiB)
const RELAY_INPUT_REPLAY_MAX_AGE_MS = 60000; // (matches lib/remote-link-usage.js IDLE_CLOSE_MS: keys older than the link's own idle life are refused, never typed late)
const RELAY_HELD_KEYS_MAX_BYTES_DEFAULT = 512; // `heldForSession`'s byte budget when the caller names none
const RELAY_HELD_RTT_DEFAULT_MS = 1000; // `rttMs` when the hub has measured no probe round trip yet
// how much refused text the ledger retains for the page's not-delivered list — the queue BETWEEN
// the page and the hub, handed over once (see `refusedForSession`) and age-pruned, so these are a
// pathological-stream backstop, not the normal working set (which is bounded by the refusal rate).
// Generous next to the 512-byte frame view, bounded so a refusal stream can never grow hub memory.
const REFUSED_LEDGER_MAX_FRAMES = 4096;
const REFUSED_LEDGER_MAX_BYTES = 65536;

/**
 * Default ON in source: ONLY the literal `'0'` turns it off (the same polarity as the sibling
 * `probeEnabled` in lib/relay-upstream-health.js). Read through an `env` argument, so no raw
 * `process.env.CTM_*` member read lives outside lib/env-flags.js (tools/flag-lint.js).
 */
function relayInputReplayEnabled(env = process.env) { return String((env && env.CTM_RELAY_INPUT_REPLAY) ?? '') !== '0'; }

/** The session a relayed frame names — the onRefuse entries carry it; the wire has `id`. */
function _sessionIdOf(frame) {
  const raw = frame && (frame.id || frame.sessionId);
  return raw == null ? '' : String(raw).slice(0, 200);
}

/** The ledger entry identity handed to `onRefuse`: never the whole frame (a sink must not hold payloads). */
function _refOf(entry) { return { seq: entry.seq, sessionId: entry.sessionId, bytes: entry.bytes }; }

/**
 * . One ledger per link.
 *
 * @param {{ lineage: string, now?: () => number, monoNow?: () => number, runIdPrefix?: string,
 *           onRefuse?: (entries: Array<{seq:number, sessionId:string, bytes:number}>,
 *                       reason: 'relay_link_lost'|'relay_replay_overflow'|'relay_box_no_dedupe'|string) => void,
 *           onEvent?: (kind: 'stamped'|'confirmed'|'replayed'|'refused', sessionId: string, n: number,
 *                      reason?: string) => void }} opts
 *        `now` is the hub WALL clock; `monoNow` is the hub MONOTONIC clock
 *        that BOTH `ageMs` and the 60 s replay-expiry are measured on — an NTP step on the hub
 *        during an outage must not expire keys that are only milliseconds old. When no `monoNow` is
 *        injected the wall clock is used for it too, so every earlier caller (and test) keeps today's
 *        behaviour exactly; the relay always injects a real `performance.now()`-based clock.
 *        `runIdPrefix` is `${BOOT_NONCE}:${machineId}` — the ledger appends its own run counter.
 *        `onEvent` is the rollup seam: it observes the DELTA of whatever this ledger did
 *        (one call per stamp / freed entry / replayed entry / refused entry) so lib/relay-input-rollup.js
 *        can write a per-minute row without the ledger knowing what a rollup is. A sink fault is swallowed.
 * @returns {{
 *   lineage: string,
 *   stamp: (frame: object) => object,
 *   prepare: (frame: object, heldCapable?: boolean) => object,
 *   markForProbe: () => number,
 *   confirmThrough: (seq: number) => number,
 *   takeReplay: () => object[],
 *   refuseAll: (reason: string) => number,
 *   refuseSeq: (seq: number, reason: string) => boolean,
 *   discardSession: (sessionId: string) => number,
 *   oldestHeldAgeMs: (sessionId: string) => number,
 *   heldForSession: (sessionId: string, opts?: { maxBytes?: number }) => { keys: Array<{seq:number, data:string}>, total: number, truncated: boolean },
 *   refusedForSession: (sessionId: string, opts?: { maxBytes?: number, consume?: boolean }) => { keys: Array<{seq:number, data:string}>, total: number, truncated: boolean },
 *   openRun: () => string,
 *   closeRun: () => void,
 *   isRunOpen: () => boolean,
 *   currentRunId: () => string,
 *   noteRtt: (rttMs: number) => void,
 *   stats: () => { held:number, bytes:number, stamped:number, confirmed:number, replayed:number, refused:number, discarded:number },
 * }}
 */
function createRelayInputLedger({ lineage, now = Date.now, monoNow, runIdPrefix = '', onRefuse = () => {}, onEvent = () => {} } = {}) {
  const line = typeof lineage === 'string' ? lineage.slice(0, 200) : '';
  const runPrefix = typeof runIdPrefix === 'string' ? runIdPrefix.slice(0, 200) : '';
  // Durations (ageMs AND the 60 s replay-expiry) ride the MONOTONIC clock; with no explicit
  // `monoNow` the wall clock is used, so an existing caller's behaviour is unchanged (only the relay,
  // which injects a real monotonic clock, gets step-immune durations).
  const mono = typeof monoNow === 'function' ? monoNow : now;
  /** @type {Array<{seq:number, frame:object, sessionId:string, at:number, atMono:number, runId:string, bytes:number}>} seq order */
  let entries = [];
  let heldBytes = 0;
  let nextSeq = 1;
  const stats = { held: 0, bytes: 0, stamped: 0, confirmed: 0, replayed: 0, refused: 0, discarded: 0 };
  // One outage = one held run. `runOpen` tracks the outage; `runCounter` mints a unique id
  // per hub boot and machine (`${runPrefix}:${runCounter}`), never reused after a reconnect.
  let runOpen = false;
  let runCounter = 0;
  let heldRunId = '';
  // the latest measured probe RTT for this link, or null (→ RELAY_HELD_RTT_DEFAULT_MS).
  let lastRttMs = null;

  function _sync() { stats.held = entries.length; stats.bytes = heldBytes; }

  /** One delta observation for the rollup; a sink fault never breaks delivery. */
  function _emit(kind, sessionId, reason) {
    try { onEvent(kind, sessionId || '', 1, reason); } catch { /* expected: a rollup sink fault must never break relayed delivery */ }
  }

  /**
   * The refused entries' own text, kept for the page's "N keys not delivered — retype"
   * list. It lives HERE (page memory is built from it, never from a log) and is bounded by COUNT, BYTES
   * and AGE, oldest evicted, so a link that refuses a paste cannot grow without limit and a refused
   * password does not sit in hub memory indefinitely.
   * The entry stores the DATA string only — never `entry.frame`, never `entry.bytes`.
   */
  const refusedEntries = [];
  let refusedBytes = 0;

  /**
   * Drop refused text older than the ledger's own 60 s age bound (`RELAY_INPUT_REPLAY_MAX_AGE_MS`
   * the same constant the replay expiry uses), measured on the MONOTONIC clock so an NTP step on the hub
   * can neither expire text early nor keep it alive. Entries are appended in refusal order, so their
   * `atMono` never decreases: only a prefix can be stale. No timer — this runs before every read and
   * before every write.
   */
  function _pruneRefused() {
    if (!refusedEntries.length) return;
    const t = mono();
    let stale = 0;
    while (stale < refusedEntries.length && t - refusedEntries[stale].atMono > RELAY_INPUT_REPLAY_MAX_AGE_MS) {
      refusedBytes -= Buffer.byteLength(refusedEntries[stale].data, 'utf8');
      stale += 1;
    }
    if (stale) refusedEntries.splice(0, stale);
  }

  function _rememberRefused(entry) {
    _pruneRefused();
    const data = String((entry.frame && entry.frame.data) || '');
    refusedEntries.push({ seq: entry.seq, sessionId: entry.sessionId, data, atMono: mono() });
    refusedBytes += Buffer.byteLength(data, 'utf8');
    while (refusedEntries.length > REFUSED_LEDGER_MAX_FRAMES
      || (refusedBytes > REFUSED_LEDGER_MAX_BYTES && refusedEntries.length > 1)) {
      const dropped = refusedEntries.shift();
      refusedBytes -= Buffer.byteLength(dropped.data, 'utf8');
    }
  }

  /** Drop exactly the entries a consuming read handed out (identity, not seq — a seq can repeat per session). */
  function _forgetRefused(taken) {
    if (!taken.length) return;
    const drop = new Set(taken);
    for (let i = refusedEntries.length - 1; i >= 0; i -= 1) {
      if (!drop.has(refusedEntries[i])) continue;
      refusedBytes -= Buffer.byteLength(refusedEntries[i].data, 'utf8');
      refusedEntries.splice(i, 1);
    }
  }

  function _refuse(entries, reason) {
    if (!entries.length) return;
    stats.refused += entries.length;
    for (const entry of entries) { _emit('refused', entry.sessionId, reason); _rememberRefused(entry); }
    try { onRefuse(entries.map(_refOf), reason); } catch { /* expected: a refusal sink fault must never break relayed delivery */ }
  }

  /** evict the OLDEST entry while either bound is exceeded; an evicted entry is refused, never sent. */
  function _enforceBounds() {
    const evicted = [];
    while (entries.length > RELAY_INPUT_LEDGER_MAX_FRAMES
      || (heldBytes > RELAY_INPUT_LEDGER_MAX_BYTES && entries.length > 1)) {
      const entry = entries.shift();
      heldBytes -= entry.bytes;
      evicted.push(entry);
    }
    if (evicted.length) _refuse(evicted, 'relay_replay_overflow');
  }

  function _entryBySeq(seq) {
    for (const entry of entries) if (entry.seq === seq) return entry;
    return null;
  }

  /** the RTT a held frame carries — the latest probe pong, or the conservative default. */
  function _rttForSend() {
    return Number.isFinite(lastRttMs) ? lastRttMs : RELAY_HELD_RTT_DEFAULT_MS;
  }

  /** `input` frames only; a frame already carrying `relayInput` (a replay) keeps its seq — never re-stamped. */
  function stamp(frame) {
    if (!frame || typeof frame !== 'object' || frame.type !== 'input') return frame;
    const existing = frame.relayInput;
    if (existing && typeof existing === 'object' && Number.isInteger(existing.seq) && existing.seq >= 1) return frame;
    const seq = nextSeq;
    nextSeq += 1;
    const stamped = { ...frame, relayInput: { lineage: line, seq } };
    let bytes = 0;
    try { bytes = Buffer.byteLength(JSON.stringify(stamped), 'utf8'); } catch { bytes = 0; /* expected: a frame that cannot be re-serialized is recorded at 0 bytes, still tracked */ }
    entries.push({ seq, frame: stamped, sessionId: _sessionIdOf(stamped), at: now(), atMono: mono(), runId: runOpen ? heldRunId : '', bytes });
    heldBytes += bytes;
    stats.stamped += 1;
    _emit('stamped', _sessionIdOf(stamped));
    _enforceBounds();
    _sync();
    return stamped;
  }

  /**
   * The ONE call `_sendUpstream` makes — `stamp` a frame, then, toward a box
   * that advertised `relayHeldOrder: 1`, ADD the held fields to the COPY that goes on the wire (the entry
   * keeps its bare `relayInput`, so a later replay recomputes `ageMs`). A frame whose entry is not a member
   * of the current run (stamped while healthy, or a non-input frame) is returned unchanged, so an older box
   * and every healthy-link keystroke take the byte-identical envelope.
   */
  function prepare(frame, heldCapable) {
    const stamped = stamp(frame);
    if (!heldCapable || !stamped || typeof stamped !== 'object') return stamped;
    const ri = stamped.relayInput;
    if (!ri || !Number.isInteger(ri.seq)) return stamped;
    const entry = _entryBySeq(ri.seq);
    if (!entry || !entry.runId) return stamped;
    return { ...stamped, relayInput: { ...ri, held: true, heldRunId: entry.runId, ageMs: Math.max(0, Math.round(mono() - entry.atMono)), rttMs: _rttForSend() } };
  }

  /** The ledger's last stamped seq — recorded on the probe at arm time (`probe.markSeq`). */
  function markForProbe() { return nextSeq - 1; }

  /** Free every entry with `seq <= markSeq` (the pong is the receipt for them). Returns the count. */
  function confirmThrough(seq) {
    const bound = Number(seq) || 0;
    let freed = 0;
    while (entries.length && entries[0].seq <= bound) {
      const entry = entries.shift();
      heldBytes -= entry.bytes;
      freed += 1;
      _emit('confirmed', entry.sessionId);
    }
    if (freed) { stats.confirmed += freed; _sync(); }
    return freed;
  }

  /**
   * The unconfirmed frames in seq order, minus the ones older than the age limit (refused
   * `relay_link_lost` and removed, so a refused entry is never sent later). Entries that ARE returned
   * stay in the ledger: the replay goes back out through `_sendUpstream`, which re-arms the probe, so a
   * replayed frame is confirmed by the next pong or replayed again on the next hello.
   *
   * Expiry rides the entry's MONOTONIC stamp (`atMono`), never the wall `at` — mixing the
   * two (`performance.now()` vs `Date.now()`) makes `t - at` hugely negative so NOTHING ever expires. While
   * a run is open, every replayed entry JOINS that run — "keys in flight at the moment the link went silent
   * belong to the outage they are replayed after" — so the replay carries held fields.
   */
  function takeReplay() {
    const t = mono();
    const out = [];
    const keep = [];
    const expired = [];
    for (const entry of entries) {
      if (t - entry.atMono > RELAY_INPUT_REPLAY_MAX_AGE_MS) expired.push(entry);
      else { if (runOpen) entry.runId = heldRunId; out.push(entry.frame); keep.push(entry); _emit('replayed', entry.sessionId); }
    }
    if (expired.length) {
      entries = keep;
      heldBytes = keep.reduce((sum, entry) => sum + entry.bytes, 0);
      _refuse(expired, 'relay_link_lost');
    }
    stats.replayed += out.length;
    _sync();
    return out;
  }

  /** Refuse every held entry (`link.closed`, or a box hello without `relayInputDedupe`). */
  function refuseAll(reason) {
    const gone = entries;
    entries = [];
    heldBytes = 0;
    _refuse(gone, reason || 'relay_link_lost');
    _sync();
    return gone.length;
  }

  /**
   * Remove exactly ONE seq as REFUSED — a box `relay_superseded` verdict for a held frame
   * emitting the existing `onRefuse` path so every viewing socket's count moves through the same coalesced
   * `input-dropped` route. It is never counted as confirmed (`stats.confirmed` is untouched): the box did
   * not apply it. An unknown or already-freed seq is a no-op and returns false.
   */
  function refuseSeq(seq, reason) {
    const wanted = Number(seq);
    if (!Number.isInteger(wanted)) return false;
    const index = entries.findIndex((entry) => entry.seq === wanted);
    if (index === -1) return false;
    const [entry] = entries.splice(index, 1);
    heldBytes -= entry.bytes;
    _refuse([entry], reason || 'relay_superseded');
    _sync();
    return true;
  }

  /**
   * Remove EVERY held entry whose
   * session matches — the page's own "Discard" for this session — and return the count removed.
   *
   * NOT a refusal: it never calls `onRefuse` and never retains refused text, because a deliberate
   * discard is not "not delivered". The page is told the count through the frame that answers the
   * discard (`discardedKeys`), so no red "retype" line follows. The box never sees this: the entries
   * were never sent, and the seq gap it leaves is accepted (lib/relay-input-dedupe.js:20-22), so the
   * next replayed seq can never stall the box's dedupe. An unknown or empty id is a no-op returning 0.
   * Entries of every OTHER session are kept, in their original seq order.
   */
  function discardSession(sessionId) {
    const id = sessionId == null ? '' : String(sessionId);
    if (!id) return 0;
    const keep = [];
    const gone = [];
    for (const entry of entries) {
      if (entry.sessionId === id) gone.push(entry);
      else keep.push(entry);
    }
    if (!gone.length) return 0;
    entries = keep;
    for (const entry of gone) heldBytes -= entry.bytes;
    stats.discarded += gone.length;
    _sync();
    return gone.length;
  }

  /**
   * The MONO age of the OLDEST held entry for ONE session — the hub's own countdown
   * source (the page ticks it down locally between frames). 0 when the session holds nothing. Durations
   * ride the monotonic clock for the same reason `takeReplay` expiry does: an NTP step on the hub must
   * not make a fresh key look stale (or a stale one fresh).
   */
  function oldestHeldAgeMs(sessionId) {
    const id = sessionId == null ? '' : String(sessionId);
    if (!id) return 0;
    let oldest = null;
    for (const entry of entries) {
      if (entry.sessionId !== id) continue;
      if (oldest === null || entry.atMono < oldest) oldest = entry.atMono;
    }
    if (oldest === null) return 0;
    return Math.max(0, Math.round(mono() - oldest));
  }

  /**
   * The refused keys' own characters for ONE session, newest-last `{seq, data}`, bounded
   * by `maxBytes` (truncated flag set once the sum exceeds it) exactly like `heldForSession`. `total`
   * counts every refused entry this ledger still keeps for the session, returned or not. Never a frame,
   * never a byte count — the caller builds page text from it and must not log it.
   *
   * `opts.consume` is the hand-over: the text being RETURNED is dropped from the ledger, so the same
   * characters can never ride a later frame. Entries the byte bound left out
   * are NOT dropped — they were never handed to anyone and stay for the next frame. Stale text is
   * pruned before the read, so a refusal older than the age bound is neither returned nor counted.
   */
  function refusedForSession(sessionId, opts = {}) {
    _pruneRefused();
    const id = sessionId == null ? '' : String(sessionId);
    const maxBytes = Number.isFinite(Number(opts.maxBytes)) ? Number(opts.maxBytes) : RELAY_HELD_KEYS_MAX_BYTES_DEFAULT;
    const consume = opts.consume === true;
    const keys = [];
    const taken = [];
    let total = 0;
    let bytes = 0;
    let truncated = false;
    for (const entry of refusedEntries) {
      if (entry.sessionId !== id) continue;
      total += 1;
      if (truncated) continue;
      keys.push({ seq: entry.seq, data: entry.data });
      if (consume) taken.push(entry);
      bytes += Buffer.byteLength(entry.data, 'utf8');
      if (bytes > maxBytes) truncated = true;
    }
    if (consume) _forgetRefused(taken);
    return { keys, total, truncated };
  }

  /**
   * The exact held characters for ONE session: `{seq, data}`, in seq order (oldest first)
   * stopping once the summed UTF-8 byte length exceeds `maxBytes` (then `truncated: true`). `total` is the
   * count of matching entries in the ledger, not just the returned ones. It NEVER returns `entry.frame` or
   * `entry.bytes`; a caller must not log `data` (rollups/diagnostics get counts only).
   */
  function heldForSession(sessionId, opts = {}) {
    const id = sessionId == null ? '' : String(sessionId);
    const maxBytes = Number.isFinite(Number(opts.maxBytes)) ? Number(opts.maxBytes) : RELAY_HELD_KEYS_MAX_BYTES_DEFAULT;
    const keys = [];
    let total = 0;
    let bytes = 0;
    let truncated = false;
    for (const entry of entries) {
      if (entry.sessionId !== id) continue;
      total += 1;
      if (truncated) continue;
      const data = String((entry.frame && entry.frame.data) || '');
      keys.push({ seq: entry.seq, data });
      bytes += Buffer.byteLength(data, 'utf8');
      if (bytes > maxBytes) truncated = true;
    }
    return { keys, total, truncated };
  }

  /** Open the outage run (idempotent). Returns its id. */
  function openRun() {
    if (!runOpen) {
      runOpen = true;
      runCounter += 1;
      heldRunId = runPrefix ? `${runPrefix}:${runCounter}` : `${runCounter}`;
    }
    return heldRunId;
  }

  /** Close the outage run — the link is healthy again. Idempotent. */
  function closeRun() { runOpen = false; }

  function isRunOpen() { return runOpen; }
  function currentRunId() { return runOpen ? heldRunId : ''; }

  /** Record the latest probe-pong RTT, so a held frame carries a real round trip. */
  function noteRtt(rttMs) {
    const n = Number(rttMs);
    if (Number.isFinite(n) && n >= 0) lastRttMs = n;
  }

  return { lineage: line, stamp, prepare, markForProbe, confirmThrough, takeReplay, refuseAll, refuseSeq, discardSession, oldestHeldAgeMs, heldForSession, refusedForSession, openRun, closeRun, isRunOpen, currentRunId, noteRtt, stats: () => ({ ...stats }) };
}

module.exports = {
  createRelayInputLedger,
  relayInputReplayEnabled,
  RELAY_INPUT_LEDGER_MAX_FRAMES,
  RELAY_INPUT_LEDGER_MAX_BYTES,
  RELAY_INPUT_REPLAY_MAX_AGE_MS,
  RELAY_HELD_KEYS_MAX_BYTES_DEFAULT,
  RELAY_HELD_RTT_DEFAULT_MS,
};
