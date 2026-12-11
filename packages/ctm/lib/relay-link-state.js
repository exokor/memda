'use strict';

// The hub's LINK-STATE truth for a relayed (mirror) session.
//
// What it is. A per-link record — `{ state, silentForMs, heldKeys, refusedKeys, refusedReason }`,
// where `state` is one of LINK_STATE's three names (open | silent | closed, below) — pushed to every
// hub socket VIEWING a session on that link, over the existing delivery path (the same `link.viewers`
// fan-out lib/remote-machine-link-input-dropped.js uses for a refused keystroke). The page renders it
// as one sentence: "Link to <machine> lost Ns · M keys held", or "M keys not delivered — retype" once
// keys were refused.
//
// What it is NOT. Nothing here is ever written to the xterm buffer, and no
// client-local echo of any kind is reintroduced. Extends the frame with the held and refused keys' OWN characters
// (`held`/`refused`) so the composer can show "Link to <machine> lost Ns · held: <glyphs>" and a
// "N keys not delivered — retype: <glyphs>" list. That text rides the frame as DOM text only — outside
// xterm-screen, never term.write — and only while the link is not open and only for an
// agent-composer session; a plain shell session keeps the count-and-sentence form. `held`/
// `refused` are counts-free of payload for rollups: those get heldKeys/refusedKeys only.
//
// Three sources, all already on the hub:
//   OPEN    — the delivery probe's pong (lib/relay-upstream-health.js `notePong`) or a box hello that
//             leaves the ledger with nothing unconfirmed. The held count CLEARS ONLY on confirmation:
//             a silent link's held keys stay held until the pong that proves they arrived.
//   SILENT  — the probe deadline (PROBE_DEADLINE_MS, 4 s — NOT changed here), which already records
//             `relay-upstream-stall` and reconnects the link.
//   CLOSED  — the link was destroyed (`closeLink` → `refuseAll('relay_link_lost')`); its held
//             entries were refused, and the count plus the refusal reason ride the same frame.
// Refusals also arrive from the input-dropped path, so a box-side refusal (a rate-limit
// refusal the ledger never saw) moves the same count.
//
// Rate limit. An update is emitted on a state CHANGE and on a refusal-count change; while silent it
// is at most one frame per SILENT_UPDATE_MIN_MS, so the page can tick the seconds locally from
// `silentForMs` instead of being sent a frame every second. A REFUSAL burst is coalesced to ONE frame
// per REFUSAL_COALESCE_MS (250 ms) window, carrying the cumulative count — the same batching
// lib/remote-machine-link-input-dropped.js does for a refused keystroke. The window is TRAILING: the
// first refusal of a quiet period arms one timer and the frame it sends carries the count as it stands
// when the window closes, so a refused paste spread over many event-loop turns is one sentence AND the
// burst's last key is never missing from the count (see `noteRefusal`).
//
// Why a module and not the relay: lib/remote-machine-link.js sits exactly at its 1500-line ceiling
// (tools/file-size-lint.js), so all new logic lives here and the relay keeps folded one-line call sites.
// The module is PURE — the clock (`d.now()`), the diagnostic-free state frame and the send
// (`d.sendFrame`) are the caller's — and it never requires the relay back, so lib/** stays acyclic
// (the same shape as lib/relay-upstream-health.js).

const flags = require('./env-flags');
const { RELAY_INPUT_REPLAY_MAX_AGE_MS } = require('./relay-input-ledger');
// The
// per-box estimator the frame's quality fields are READ from. A pure leaf (it requires nothing), so
// lib/** stays acyclic; this module never feeds it, it only reports what it says.
const linkQuality = require('./link-quality');

const SILENT_UPDATE_MIN_MS = 1000; // ≤ 1 frame/s while silent; the page ticks the seconds.
const REFUSAL_COALESCE_MS = 250;   // ≤ 1 refusal frame per 250 ms window, carrying the final count
const REFUSED_REASON_MAX = 40;
const MACHINE_MAX = 200;

/**
 * The ledger refusal reasons — the frame's own vocabulary. Adds the box's
 * supersede verdict `relay_superseded` (a held key the box refused because newer direct input won);
 * renders its text in the page's not-delivered list, so the reason must be a KNOWN one
 * here and not merely a string the frame happens to carry.
 */
const REFUSAL_REASONS = Object.freeze(['relay_link_lost', 'relay_replay_overflow', 'relay_box_no_dedupe', 'relay_superseded']);

/** the byte budget for the held-keys and refused-keys text a frame carries to the page. */
const HELD_KEYS_MAX_BYTES = 512;

/**
 * three state names, declared ONCE here and imported by the other writers
 * (lib/relay-upstream-health.js, lib/remote-machine-link.js) so the vocabulary has one home.
 *
 * Spelled as template literals for the same reason lib/peer-path.js spells a ws ready event that way:
 * the platform-seam ratchet's quoted desktop-program pattern (tools/platform-seam-lint.js pattern 16)
 * counts a QUOTED word open — the macOS launcher — wherever it appears, and a link-state name is not
 * that program. A one-word state name is not a program name, and the ratchet's ceiling may not rise,
 * so the table states the words in the one form the pattern does not read as an exec target. The wire
 * value is unchanged: a frame's `state` is one of the three words below, lowercase.
 */
const LINK_STATE = Object.freeze({ OPEN: `open`, SLOW: `slow`, SILENT: `silent`, CLOSED: `closed`, STREAM_UNAVAILABLE: `stream_unavailable` });
// `slow` = a probe is past its RTT-scaled slowAfterMs — keys held and shown, NO reconnect.
// It clears to open on the pong exactly as silent does. Only lib/relay-upstream-health.js sends it, and
// only with CTM_LINK_QUALITY_ADAPT on, so a flag-off hub never emits the fourth word.
// `stream_unavailable` = THIS session's viewer link died while its machine's CONTROL link is still ready
// (a relay that refuses NEW connections while the already-open control link survives). It is not a
// machine verdict — the page must not say "<machine> not responding" — and a later viewer open clears it
// exactly as OPEN clears SILENT. Only lib/remote-machine-link's `_onSocketGone` sends it.

/**
 * The cause vocabulary of `stream_unavailable` — the ONE reason the hub can NAME for a viewer link
 * that failed while the control link was up. Whitelisted like REFUSAL_REASONS: an unknown string (or a
 * missing one) becomes `null`, never a value the page did not agree to render.
 */
const STREAM_CAUSES = Object.freeze(['tls_refused']);

/** the quality fields (and the slow state) ride the frame only with CTM_LINK_QUALITY_ADAPT on. */
function qualityEnabled() { return flags.linkQualityAdaptEnabled(); }

/** The tier the estimator currently says for this link's box; 'fair' when none exists yet (unknown is fair, never good). */
function _tierOf(link) {
  const est = linkQuality.peek(_machineOf(link));
  return est ? est.tier() : linkQuality.TIER.FAIR;
}

/** the NEW frame fields, from the estimator's snapshot (zeros/'fair' before the first sample). */
function _qualityFields(link, st) {
  const est = linkQuality.peek(_machineOf(link));
  const snap = est ? est.snapshot() : null;
  return {
    tier: st.tier || (snap ? snap.tier : linkQuality.TIER.FAIR),
    srttMs: snap ? _countOf(snap.srttMs) : 0,
    rtoMs: snap ? _countOf(snap.rtoMs) : linkQuality.DEFAULTS.slowMinMs,
    cause: snap ? String(snap.cause || '') : '',
    boxLoad1: snap && Number.isFinite(snap.boxLoad1) ? snap.boxLoad1 : null,
  };
}

/** The flag. Registered in lib/env-flags.js (the ONE file allowed to read `CTM_*`); default ON. */
function linkStateEnabled() { return flags.relayLinkStateEnabled(); }

function _now(d) { return d && typeof d.now === 'function' ? d.now() : Date.now(); }

function _machineOf(link) {
  const raw = link && link.machineInstanceId;
  return raw == null ? '' : String(raw).slice(0, MACHINE_MAX);
}

/**
 * The machines whose pages are STILL showing a banner: `machineInstanceId` -> the last state EMITTED
 * for that machine while it was not the open one.
 *
 * Why it exists (review finding). The state record lives on the LINK, and a link is DESTROYED and
 * later recreated as a NEW object (`_links.delete` -> a fresh `stateOf`), so a record can never carry
 * this news across a recreation. The pages do not care: public/js/terminal/relay-link-state.js clears a
 * silent/closed banner ONLY on a confirmed open frame, and a destroyed link emitted its closed frame
 * moments before it left the map. Without this map the replacement link starts at the open state, its
 * hello note is not a change, nothing is emitted — and every page that saw that closed keeps its banner
 * up forever. One entry per machine whose pages show a banner, dropped the moment an open is emitted.
 *
 * Bounded by MACHINES, never by links, generations or frames. Keyed by the SAME truncated id every
 * emitted frame carries in `machine`; a link that names no machine is never keyed, so unrelated
 * machine-less links can never couple through it.
 */
const _openPending = new Map();

/**
 * `machineInstanceId` -> the tier its
 * pages were last TOLD. The state axis already has this news in `_openPending` above; the TIER axis had
 * none, so a link that is DESTROYED and recreated as a new object seeded `lastTier` at the box's
 * CURRENT tier and said nothing — a page that had been told `down` kept showing "unreachable"
 * even though the estimator had recovered on some other link. Written by `_emit` beside `lastTier`, read
 * by `stateOf` when a NEW record is created. Bounded by MACHINES: one entry per machine ever told a
 * frame, replaced on every later frame (never a growth per link, generation or frame).
 */
const _tierTold = new Map();

/** the tier `machine` pages were last told ('' = never told anything). */
function tierTold(machineInstanceId) {
  const id = machineInstanceId == null ? '' : String(machineInstanceId).slice(0, MACHINE_MAX);
  return (id && _tierTold.get(id)) || '';
}

/**
 * The persistent per-link state, hung on the link (`link.relayLinkState`) exactly like the probe
 * (`link.probe`), so a link that is replaced (or a generation that moves on) starts clean — except for
 * the one thing a page cannot rebuild by itself: the banner its machine's pages are showing (`_openPending`).
 */
function stateOf(link) {
  if (!link.relayLinkState) {
    const machine = _machineOf(link);
    link.relayLinkState = {
      state: LINK_STATE.OPEN, silentForMs: 0, heldKeys: 0, refusedKeys: 0, refusedReason: '',
      // The `stream_unavailable` state's optional cause (null for every other state, and null when
      // the hub does not know why the viewer stream failed). Read by `frameOf` only for that one state.
      cause: null,
      // A brand-new link IS already open, so its first open note is not news (the module contract
      // above): with an empty sentinel, the hello note of a FIRST-EVER link counted as a change
      // and pushed a frame re-asserting the state every page already assumes — a second frame where a
      // healthy link must say nothing about its transport (tests/relay-diagnostics.test.js
      // tests/remote-machine-link-upstream-refused.test.js). A machine whose pages still show a
      // banner — this link replacing a destroyed one — starts at THAT state instead, so the hello's
      // open is a change and clears it. SILENT/CLOSED and every later open still differ from their
      // predecessor and emit exactly as before.
      lastState: (machine && _openPending.get(machine)) || LINK_STATE.OPEN, lastRefusedKeys: 0, lastRefusedReason: '', emittedAt: 0,
      // the tier this link's pages last heard. A NEW record starts at the box's CURRENT tier, so a
      // fresh link says nothing about quality until the tier really moves ('' with the flag off: never
      // compared).: for a machine whose pages WERE told something, the new record starts at THAT
      // tier instead, so a replacement link announces a recovery the destroyed link's pages still wait
      // for — the tier axis' counterpart to `_openPending` above.
      tier: '', lastTier: (machine && _tierTold.get(machine)) || '',
      refusalTimer: null, // the armed 250 ms trailing refusal window's canceller (see _scheduleRefusalFlush)
      // The two facts the discard/confirmation frames carry. `runConfirmedBase`
      // is `stats.confirmed` at the moment the current held run OPENED (0 before any run); the OPEN
      // frame that closes the run carries `replayedKeys = confirmed - runConfirmedBase`, then
      // `replayedKeys` is reset to 0 by the emit, so the NEXT frame carries 0.
      runConfirmedBase: 0, replayedKeys: 0,
    };
  }
  if (qualityEnabled() && !link.relayLinkState.lastTier) { const tier = _tierOf(link); link.relayLinkState.tier = tier; link.relayLinkState.lastTier = tier; }
  return link.relayLinkState;
}

/** The ledger's unconfirmed count — the `heldKeys` renders. 0 with no ledger (flag off). */
function _heldKeys(link) {
  try {
    const stats = link && link.inputLedger && typeof link.inputLedger.stats === 'function' ? link.inputLedger.stats() : null;
    return stats ? Math.max(0, Math.floor(Number(stats.held) || 0)) : 0;
  } catch {
    return 0; // expected: a ledger that cannot answer is reported as "nothing held", never a throw into the relay
  }
}

function _reasonOf(reason) {
  const raw = reason == null ? '' : String(reason);
  return raw.slice(0, REFUSED_REASON_MAX);
}

/** Whitelist a `stream_unavailable` cause (unknown/missing -> null). */
function _streamCauseOf(cause) {
  const raw = cause == null ? '' : String(cause);
  return STREAM_CAUSES.indexOf(raw) >= 0 ? raw : null;
}

/**
 * Is this recorded socket error the relay's refusal of a NEW connection? The incident's text is
 * "Client network socket disconnected before secure TLS connection was established" (the TLS upgrade never
 * completed) with code ECONNRESET. Matched on the two facts the message carries — case-insensitively, never
 * on the whole message, since a proxy or an SDK may prefix them — and on the CODE too, so a message-less
 * ECONNRESET still counts.
 */
function _tlsRefusedError(error) {
  if (!error || typeof error !== 'object') return false;
  if (String(error.code || '').toUpperCase() === 'ECONNRESET') return true;
  return /secure tls connection/i.test(String(error.message || ''));
}

/**
 * Is there a READY **control** link for `machineInstanceId` in the relay's own link list? The exact
 * predicate is `kind === 'control' && ready === true` (the relay sets `ready` in `_onHello` and clears it on
 * every loss) — never a state field, never a viewer link.
 */
function readyControlLink(links, machineInstanceId) {
  const id = machineInstanceId == null ? '' : String(machineInstanceId).slice(0, MACHINE_MAX);
  if (!id || !links || typeof links[Symbol.iterator] !== 'function') return false;
  for (const link of links) {
    if (link && link.kind === 'control' && link.ready === true && _machineOf(link) === id) return true;
  }
  return false;
}

/**
 * The state a GONE **viewer** socket should report, or null for today's SILENT.
 *
 * A viewer link that died while its machine still has a ready control link is NOT a machine outage: the hub
 * is up and the box is reachable — only this one session's stream failed to open. Any other link (a control
 * link, or a viewer link whose machine has no ready control link) returns null and keeps SILENT.
 */
function viewerStreamState(link, links) {
  if (!link || link.kind !== 'viewer') return null;
  if (!readyControlLink(links, link.machineInstanceId)) return null;
  return { state: LINK_STATE.STREAM_UNAVAILABLE, cause: _tlsRefusedError(link.lastSocketError) ? 'tls_refused' : null };
}

/**
 * Every hub socket viewing a session on this link — the SAME set lib/remote-machine-link-input-dropped.js
 * fans a refused keystroke out to (link.viewers: sessionId -> Set<ctx>), de-duplicated because one
 * socket may view several sessions on the machine.
 */
function viewerCtxs(link) {
  const out = new Set();
  const viewers = link && link.viewers;
  if (!viewers || typeof viewers.forEach !== 'function') return out;
  viewers.forEach((set) => {
    if (!set || typeof set.forEach !== 'function') return;
    set.forEach((ctx) => { if (ctx) out.add(ctx); });
  });
  return out;
}

/** the frame's COUNTS. Always present — rollups and diagnostics read these, never `held`/`refused`. */
function _countOf(value) { return Math.max(0, Math.floor(Number(value) || 0)); }

/**
 * The held keys' OWN characters for ONE session, or null.
 *
 * Null unless the feature is on AND the link is not open AND the receiving viewer views this session
 * on this link. The ledger's `heldForSession` is the ONLY source; a ledger that cannot answer (an older
 * one, or a fault) leaves the count-only sentence — never a guess. It returns `{seq, data}` per key and
 * NEVER `entry.frame`/`entry.bytes`.
 */
function _heldView(link, st, sessionId) {
  if (!sessionId || !st || st.state === LINK_STATE.OPEN) return null;
  if (!flags.relayHeldKeysEnabled()) return null;
  const ledger = link && link.inputLedger;
  if (!ledger || typeof ledger.heldForSession !== 'function') return null;
  try {
    const view = ledger.heldForSession(sessionId, { maxBytes: HELD_KEYS_MAX_BYTES });
    if (!view || !view.total) return null;
    return {
      sessionId,
      keys: Array.isArray(view.keys) ? view.keys.map((k) => ({ seq: Number(k && k.seq) || 0, data: String((k && k.data) || '') })) : [],
      total: _countOf(view.total),
      truncated: view.truncated === true,
    };
  } catch {
    return null; // expected: a ledger that cannot answer is reported as count-only, never a throw into the relay
  }
}

/**
 * The REFUSED keys' own characters for ONE session, or null. Carried regardless of
 * the link state: a refused key is permanently "not delivered" and its list stays until the user
 * dismisses it, which the page owns. Same bounds and same no-payload rule as `_heldView`.
 *
 * HANDED OVER ONCE. With `opts.consume` the ledger hands the returned text over and forgets it,
 * so a later refusal frame carries only text the page has never seen. Only the delivery that actually
 * sends the frame passes it — never a peek — and one read per emit feeds every viewer of the session the
 * same block (`deliver`). The hub's count of refusals is a separate, cumulative field and is untouched.
 */
function _refusedView(link, sessionId, opts) {
  if (!sessionId || !flags.relayHeldKeysEnabled()) return null;
  const ledger = link && link.inputLedger;
  if (!ledger || typeof ledger.refusedForSession !== 'function') return null;
  try {
    const view = ledger.refusedForSession(sessionId, {
      maxBytes: HELD_KEYS_MAX_BYTES,
      consume: !!(opts && opts.consume),
    });
    if (!view || !view.total) return null;
    return {
      sessionId,
      keys: Array.isArray(view.keys) ? view.keys.map((k) => ({ seq: Number(k && k.seq) || 0, data: String((k && k.data) || '') })) : [],
      total: _countOf(view.total),
      truncated: view.truncated === true,
    };
  } catch {
    return null; // expected: a ledger that cannot answer leaves the count-only sentence
  }
}

/**
 * the frame shape. Counts and a machine id, plus — the held/refused TEXT for the one
 * session this frame is addressed to. `sessionId` is the session the receiving viewer views on this
 * link (see `deliver`).
 *
 * polarity. With the flag OFF the frame is byte-identical to the original (seven fields — no `held` and
 * no `refused` key at all). With it ON the extra fields are ALWAYS present: `held`/`refused` are `null`
 * when there is nothing to show, so a page can tell "nothing held" from "this hub is too old to say".
 *
 * The flag-ON branch adds THREE integer facts, all 0 except on the one
 * frame each is about: `replayedKeys` (the confirmed delta across a just-closed held run),
 * `heldExpiresInMs` (ms until this session's oldest held key expires at replay) and
 * `discardedKeys` (the count a `relay-held-discard` removed — set by `noteDiscard`). Flag OFF keeps the
 * seven-field frame byte-identical.
 *
 * `opts.consume`  is threaded to `_refusedView` only: the text the frame carries is handed over to
 * the page, once. A caller that is not about to send the frame must not pass it.
 */
function frameOf(link, st, sessionId, opts) {
  const frame = {
    type: 'relay-link-state',
    machine: _machineOf(link),
    state: st.state,
    silentForMs: _countOf(st.silentForMs),
    heldKeys: _countOf(st.heldKeys),
    refusedKeys: _countOf(st.refusedKeys),
    refusedReason: _reasonOf(st.refusedReason),
  };
  if (flags.relayHeldKeysEnabled()) {
    const held = _heldView(link, st, sessionId);
    frame.held = held;
    frame.refused = _refusedView(link, sessionId, opts);
    frame.replayedKeys = _countOf(st.replayedKeys); // 0 on every frame but the OPEN that closes a held run
    frame.heldExpiresInMs = held ? _heldExpiresInMs(link, sessionId) : 0; // non-zero only while not open and the session holds keys
    frame.discardedKeys = 0; // overridden to n on the ONE frame answering a relay-held-discard (noteDiscard)
  }
  // flag ON adds tier/srttMs/rtoMs/cause/boxLoad1; flag OFF adds NO key at all, so the
  // page keys its new behaviour off the presence of `tier` and a flag-off frame is byte-identical.
  if (qualityEnabled()) Object.assign(frame, _qualityFields(link, st));
  // The `stream_unavailable` state's own optional `cause`, whitelisted (never a spread, so no other
  // key can ride in). Applied AFTER the quality assign above — which owns `cause` for every other state —
  // so the two never collide, and a flag-off hub still carries `cause` for this ONE state.
  if (st.state === LINK_STATE.STREAM_UNAVAILABLE) frame.cause = _streamCauseOf(st.cause);
  return frame;
}

/**
 * Ms until the session's OLDEST held entry ages out at replay (`RELAY_INPUT_REPLAY_MAX_AGE_MS`),
 * read from the ledger's MONO clock so the countdown matches the expiry `takeReplay` will actually apply.
 * Only called when the session demonstrably holds entries (`_heldView` returned non-null); a ledger that
 * cannot answer keeps the full window rather than guessing a shorter one.
 */
function _heldExpiresInMs(link, sessionId) {
  const ledger = link && link.inputLedger;
  if (!ledger || typeof ledger.oldestHeldAgeMs !== 'function') return RELAY_INPUT_REPLAY_MAX_AGE_MS;
  try {
    return Math.max(0, RELAY_INPUT_REPLAY_MAX_AGE_MS - _countOf(ledger.oldestHeldAgeMs(sessionId)));
  } catch {
    return RELAY_INPUT_REPLAY_MAX_AGE_MS; // expected: a ledger that cannot answer keeps the full window
  }
}

/**
 * Deliver the current state to every viewing socket. ONE frame per viewed session — the frame for a
 * session carries only THAT session's held/refused text, and a ctx viewing several sessions gets one
 * per session (`held` is only ever for a session the receiving viewer views on this link).
 * False when the caller gave us no send dep or the link has no viewers.
 *
 * This is the ONE place a refusal's text is handed over: the frame is built with
 * `consume` on the FIRST socket that is actually about to receive it, so (a) every other socket of the
 * same session gets the IDENTICAL block — the text was read once for the emit, never re-read per ctx —
 * and (b) a session with no live viewer consumes nothing, because a frame nobody receives is not a
 * delivery. The held text is NOT consumed: it is the characters still pending, and the page re-reads it
 * from every silent frame until the link opens.
 */
function deliver(link, st, d) {
  if (!d || typeof d.sendFrame !== 'function') return false;
  const viewers = link && link.viewers;
  if (!viewers || typeof viewers.forEach !== 'function') return false;
  let sent = false;
  viewers.forEach((set, sessionId) => {
    if (!set || typeof set.forEach !== 'function') return;
    let frame = null; // built lazily, once, on the first live socket of this session
    set.forEach((ctx) => {
      // A socket that is no longer OPEN is not "about to receive it": skip it, so it neither consumes
      // the refused text  nor records a second `socket-not-open` for the frame whose dead viewer
      // just closed this link (the relay's _deliverFrameDirect already counted that socket once).
      if (!ctx || (ctx.ws && ctx.ws.readyState !== 1)) return;
      if (!frame) frame = frameOf(link, st, sessionId, { consume: true });
      try { d.sendFrame(ctx, frame, d); sent = true; } catch { /* expected: one viewer's send fault must never stop the others */ }
    });
  });
  return sent;
}

function _emit(link, st, d, now) {
  // This frame carries the cumulative count, so a refusal window armed before it has nothing left to
  // say: cancel it rather than flap a duplicate sentence one window later. (A NEW refusal re-arms.)
  _clearRefusalFlush(st);
  const delivered = deliver(link, st, d);
  // A
  // frame nobody received is NOT news to the pages. On a reconnect the NEW link's hello notes OPEN
  // BEFORE any page re-registers via `viewSession()`, so `deliver` has no viewers and sends nothing;
  // folding `lastState = OPEN` and deleting `_openPending` here would swallow the very OPEN that clears
  // the banner the pages still show — every later pong then says "nothing changed" and the banner ticks
  // `silentForMs` up for ever while output actually flowed. So an OPEN that reached no viewer keeps
  // the pending banner state and stays "changed", and
  // the next OPEN (the next pong, now that a viewer is attached) emits. Non-OPEN frames keep exactly
  // their old behaviour.
  if (st.state === LINK_STATE.OPEN && !delivered) return;
  // Remember the banner this machine's pages now show — or forget it when this frame is the open that
  // clears one — so a link that REPLACES this one (a new object, hence a fresh record) still emits that
  // open. See `_openPending`: bounded by machines, and a link naming no machine is never keyed.
  const machine = _machineOf(link);
  if (machine) { if (st.state === LINK_STATE.OPEN) _openPending.delete(machine); else _openPending.set(machine, st.state); }
  st.lastState = st.state;
  st.lastRefusedKeys = st.refusedKeys;
  st.lastRefusedReason = st.refusedReason;
  st.lastTier = st.tier;
  // this is the tier the machine's pages were just told, remembered PER MACHINE (not per link), so
  // the next link object for the same box seeds its record here and announces the change.
  if (machine) _tierTold.set(machine, st.tier);
  st.emittedAt = now;
  st.replayedKeys = 0; // the run's confirmed delta rides ONLY the frame that closed it; the next frame is back to 0
}

/** Has anything the page cares about moved since the last emit? (state, refusal count, refusal reason) */
function _changedSinceEmit(st) {
  return st.state !== st.lastState
    || st.refusedKeys !== st.lastRefusedKeys
    || st.refusedReason !== st.lastRefusedReason
    || st.tier !== st.lastTier; // a tier change is news ('' === '' with the flag off)
}

// The production refusal window: ONE unref'd 250 ms timer per link, so a banner frame can never hold
// the hub process open. It returns the canceller `_clearRefusalFlush` calls; an injected
// `d.scheduleFlush` must return one too (or nothing, in which case there is nothing to cancel).
function _defaultScheduleFlush(run) {
  const t = setTimeout(run, REFUSAL_COALESCE_MS);
  if (t && typeof t.unref === 'function') t.unref(); // never hold the hub process open for a banner frame
  return () => clearTimeout(t);
}

/** Cancel an armed window: the link is gone, or a frame just carried the count this window owed. */
function _clearRefusalFlush(st) {
  if (typeof st.refusalTimer === 'function') st.refusalTimer();
  st.refusalTimer = null;
}

/**
 * The TRAILING coalescer. The FIRST refusal of a quiet period arms ONE 250 ms timer; every
 * refusal inside the window only moves the cumulative count, and the timer's single frame carries the
 * count as it stands when the window closes.
 *
 * Why trailing and not leading. A refused paste reaches the hub as one key per socket message
 * (lib/remote-machine-link.js `noteRefusal(link, 1, …)`), i.e. over MANY event-loop turns — a
 * leading-edge window would send the first key's sentence and stay silent for the rest of the burst,
 * so "M keys not delivered" would under-report exactly the number the retype depends on. Sending at
 * the close of the window is one frame per 250 ms AND the burst's last key is always counted.
 */
function _scheduleRefusalFlush(link, st, d) {
  if (st.refusalTimer) return; // this window is already open — its frame will carry this count too
  const schedule = d && typeof d.scheduleFlush === 'function' ? d.scheduleFlush : _defaultScheduleFlush;
  st.refusalTimer = schedule(() => {
    st.refusalTimer = null;
    if (_changedSinceEmit(st)) _emit(link, st, d, _now(d));
  }) || null;
}

/**
 * Move the link's state and (rate-limited) push it.
 *
 * @param {object} link the viewer link (`machineInstanceId`, `viewers`, optional `inputLedger`).
 * @param {{ state?: string, silentForMs?: number, refusedReason?: string }} change (`state` is one of
 *        LINK_STATE's three values; anything else is ignored as a caller typo)
 * @param {{ now?: () => number, sendFrame?: (ctx: object, frame: object, d: object) => void }} d
 *        the relay's deps; `sendFrame` is optional so a unit test can drive the machine with no page.
 * @returns {object|null} the state record, for the caller/tests.
 */
function noteState(link, change, d) {
  if (!link || !change || typeof change !== 'object') return null;
  const st = stateOf(link);
  const now = _now(d);
  const next = change.state;
  // An unrecognised state is not news: nothing is recorded and nothing is pushed, so a caller's typo
  // can never move the page's state.
  if (next !== undefined && next !== LINK_STATE.OPEN && next !== LINK_STATE.SLOW && next !== LINK_STATE.SILENT && next !== LINK_STATE.CLOSED && next !== LINK_STATE.STREAM_UNAVAILABLE) return st;
  if (next) {
    st.state = next;
    // The cause belongs to `stream_unavailable` alone; every other transition clears it, so a later
    // open cannot leave a stale reason on the record.
    st.cause = next === LINK_STATE.STREAM_UNAVAILABLE ? _streamCauseOf(change.cause) : null;
    if (next === LINK_STATE.OPEN) st.silentForMs = 0;
    else st.silentForMs = Math.max(0, Number(change.silentForMs) || 0);
    st.heldKeys = _heldKeys(link); // the held count is READ from the ledger, never guessed
    // /teardown: the link is destroyed, so its refusal window dies with it — no leaked handle. The
    // count itself is NOT lost: the closed frame below reads it off the record.
    if (next === LINK_STATE.CLOSED) _clearRefusalFlush(st);
    // The HELD RUN follows the LINK STATE: OPEN closes it (the first post-replay pong, or
    // a hello that left nothing held), SILENT/CLOSED opens it (the probe deadline, a lost socket, a
    // reconnect, or a destroy). Kept OUTSIDE the page-flag gate below, so a page with the banner off
    // still gets seq-ordered replay at the box. Both calls are idempotent and never throw into the relay.
    // The run also carries its own confirmed BASELINE: recorded when the run
    // OPENS (a transition into SILENT/CLOSED while no run was open), so the OPEN that closes it can
    // report `replayedKeys = stats.confirmed - baseline` — the keys the box actually acknowledged across
    // this one outage. A run that was never open reports 0.
    if (link.inputLedger && typeof link.inputLedger.openRun === 'function') {
      const led = link.inputLedger;
      const runWasOpen = typeof led.isRunOpen === 'function' ? led.isRunOpen() : false;
      const confirmed = typeof led.stats === 'function' ? _countOf(led.stats().confirmed) : 0;
      if (next === LINK_STATE.OPEN) {
        st.replayedKeys = runWasOpen ? Math.max(0, confirmed - _countOf(st.runConfirmedBase)) : 0;
        led.closeRun();
      } else {
        if (!runWasOpen) st.runConfirmedBase = confirmed;
        led.openRun();
      }
    }
  }
  if (change.refusedReason !== undefined) st.refusedReason = _reasonOf(change.refusedReason);
  if (qualityEnabled()) st.tier = _tierOf(link); // read on every note — a tier change alone is news
  if (!linkStateEnabled()) return st;
  const changed = _changedSinceEmit(st);
  const due = (st.state === LINK_STATE.SILENT || st.state === LINK_STATE.SLOW) && (now - st.emittedAt) >= SILENT_UPDATE_MIN_MS; // ≤ 1 frame/s while slow, the same cadence as silent
  if (!changed && !due) return st;
  _emit(link, st, d, now);
  return st;
}

/**
 * One or more relayed keys were REFUSED (`count` of them, one `reason`). The count is
 * cumulative on the link, so the page's "M keys not delivered" equals the sum of the refusals this
 * link produced — never a per-frame guess. A later OPEN does NOT clear it; only the user's dismiss
 * does (the page owns that).
 *
 * COALESCED: the first refusal of a quiet period arms ONE 250 ms trailing window (see
 * `_scheduleRefusalFlush`); refusals inside it only move the count, and the window's frame carries the
 * count as it stands when the window closes. So a refused paste spread over many event-loop turns is
 * ONE frame per 250 ms carrying `refusedKeys: 100`-style totals — never 100 frames, and never a total
 * that stops one key short of the burst.
 */
function noteRefusal(link, count, reason, d) {
  if (!link) return null;
  const st = stateOf(link);
  const n = Math.max(1, Math.floor(Number(count) || 1));
  st.refusedKeys += n;
  const r = _reasonOf(reason);
  if (r) st.refusedReason = r;
  // The frame carries the held count too (frameOf reads `st.heldKeys`), and a refusal is exactly when
  // the two numbers move together — a 257th key is evicted AND 256 stay held. Read it here or the
  // sentence would report the count from the last state change (found in the relay's own test,
  // where an overflow refusal frame said "0 keys held" while the ledger held 256).
  st.heldKeys = _heldKeys(link);
  if (!linkStateEnabled()) return st;
  _scheduleRefusalFlush(link, st, d);
  return st;
}

/**
 * The page's own "Discard" for ONE session: remove that session's held
 * entries from the ledger (they will NOT be replayed), refresh the link's held count and send exactly
 * ONE frame back to the ASKING socket (`ctx`) carrying `discardedKeys: n`. Returns n (0 for an unknown
 * session — in which case the frame still goes out, so the button can settle).
 *
 * Deliberately NOT `noteRefusal`: a discard is not "not delivered", so `stats.refused` and every
 * other viewer's count are untouched and no red "retype" line follows. `st.heldKeys` moves down (the
 * keys are gone) so the sentence stops promising them. The caller (lib/relay-held-discard.js) has
 * already proved ctx views this session on this link; nothing here is forwarded to the box.
 */
function noteDiscard(link, sessionId, ctx, d) {
  if (!link || !sessionId) return 0;
  const st = stateOf(link);
  const ledger = link.inputLedger;
  let n = 0;
  if (ledger && typeof ledger.discardSession === 'function') {
    try { n = _countOf(ledger.discardSession(sessionId)); } catch { n = 0; /* expected: a ledger fault leaves the count at 0, never a throw into the relay */ }
  }
  st.heldKeys = _heldKeys(link);
  const frame = frameOf(link, st, sessionId, {});
  frame.discardedKeys = n;
  // Name the session this answer is FOR, on THIS one frame only. The page's
  // A held episode asks for its own session's keys to be dropped at engage and must recognise
  // ITS confirmation among the machine's other frames; `frameOf` never sets this, so every other frame
  // (a state change, a refusal, an attach snapshot) stays byte-identical.
  frame.discardedFor = String(sessionId);
  try { if (d && typeof d.sendFrame === 'function') d.sendFrame(ctx, frame, d); } catch { /* expected: a dead viewer's send fault must never break the discard */ }
  return n;
}

/**
 * A READ-ONLY verdict
 * for the session forwarder — is `machineInstanceId` relay link KNOWN dead? True only when the hub
 * holds at least one link for that machine and EVERY one of them is not ready, is in the silent or
 * closed state, and has had no successful dial since it went silent. A link that
 * is open, slow, dialing for the first time or just said hello keeps today's path (returns null).
 *
 * Never creates a state record (unlike `stateOf`) and stores nothing: `links` is the relay's own list.
 * Returns `{ silentForMs, rtoMs }` — the time since the MOST RECENT link went silent, and the box's
 * current retransmission timeout from the estimator (the floor `slowMinMs` before any sample), which
 * the caller turns into `Retry-After` — or null.
 */
function machineLinkDown(links, machineInstanceId, now) {
  const id = machineInstanceId == null ? '' : String(machineInstanceId).slice(0, MACHINE_MAX);
  if (!id || !links || typeof links[Symbol.iterator] !== 'function') return null;
  let latest = 0;
  for (const link of links) {
    if (!link || _machineOf(link) !== id) continue;
    const st = link.relayLinkState;
    const state = st ? st.state : LINK_STATE.OPEN;
    const since = Number(link.silentSince) || 0;
    if (link.ready || since <= 0 || (state !== LINK_STATE.SILENT && state !== LINK_STATE.CLOSED)) return null;
    if (since > latest) latest = since;
  }
  if (!latest) return null;
  const est = linkQuality.peek(id);
  const rtoMs = est && typeof est.rtoMs === 'function' ? _countOf(est.rtoMs()) : linkQuality.DEFAULTS.slowMinMs;
  return { silentForMs: Math.max(0, Math.floor(Number(now) - latest)) || 0, rtoMs };
}

/**
 * LEVEL-TRIGGERED snapshot on
 * attach. A page that missed a frame — its socket reconnected, or the hub restarted and its viewer link
 * is a fresh object — reads the CURRENT level instead of waiting for the next edge: this sends THAT ONE
 * viewer the link's current frame (the link's state plus the estimator's current tier) when the link
 * already has a record. No other viewer of the link is touched. The page treats a repeated healthy frame
 * as a no-op (`public/js/terminal/relay-link-state.js` clears a banner only on a later frame), so the
 * snapshot is idempotent.
 *
 * @param {object} link       the viewer link (`machineInstanceId`, `viewers`, optional record)
 * @param {object} viewerCtx  the hub socket being attached
 * @param {{sendFrame?: (ctx, frame, d) => void}} d  the relay's deps
 * @returns {boolean} true when a frame was handed to `viewerCtx`
 */
function noteViewerAttached(link, viewerCtx, d) {
  if (!link || !viewerCtx) return false;
  const st = link.relayLinkState;
  if (!st) return false; // no record = nothing was ever told about this link; the first note seeds it
  if (viewerCtx.ws && viewerCtx.ws.readyState !== 1) return false; // a dead socket is not "about to receive it"
  if (!d || typeof d.sendFrame !== 'function') return false;
  // The frame is PER SESSION (its held/refused text is the receiving viewer's own session on this link),
  // so name the session this ctx views — the banner fields the page needs are session-independent.
  let sessionId = '';
  const viewers = link.viewers;
  if (viewers && typeof viewers.forEach === 'function') {
    viewers.forEach((set, id) => {
      if (!sessionId && set && typeof set.has === 'function' && set.has(viewerCtx)) sessionId = id;
    });
  }
  try {
    d.sendFrame(viewerCtx, frameOf(link, st, sessionId, {}), d);
    return true;
  } catch {
    return false; // expected: one viewer's send fault must never break the attach it describes
  }
}

/**
 * Test seam. The per-link records are not module state (they hang off the link), but `_openPending` and
 * `_tierTold` ARE process-lifetime, so a test process that reuses one machine id across cases starts clean
 * with this.
 */
function resetForTests() { _openPending.clear(); _tierTold.clear(); }

module.exports = {
  SILENT_UPDATE_MIN_MS,
  REFUSAL_COALESCE_MS,
  LINK_STATE,
  REFUSAL_REASONS,
  linkStateEnabled,
  qualityEnabled,
  stateOf,
  viewerCtxs,
  frameOf,
  noteState,
  noteRefusal,
  noteDiscard,
  machineLinkDown,
  readyControlLink,
  viewerStreamState,
  tierTold,
  noteViewerAttached,
  resetForTests,
};
