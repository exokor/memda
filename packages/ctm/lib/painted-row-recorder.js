'use strict';
// Painted-row recorder.
//
// Fullscreen agent apps (Claude Code fullscreen, Codex) never scroll the terminal: they repaint rows in place by
// cursor addressing, so no terminal keeps the rows that leave the top of the screen. The session host keeps a
// headless mirror of every session's terminal; this module compares successive mirror screens and keeps every row
// that left the top, only when it can prove where the row went (a "zone": a run of rows equal to rows of the
// previous adopted screen at one common offset). Otherwise it holds, or seals the stretch and opens a new one.
//
// Stretches: a restart never discards rows. The live stretch is SEALED (immutable) and a new one opens, placed
// after the previous one; the document is the union of all stretches in one index space (the newest stretch that holds an index
// wins). The new stretch is JOINED to an earlier one by exact unique row runs (lib/row-join.js, the rule the reader's findJoin uses;
// paragraph keys across a width change) and rebased onto it; when no join is proven it stays where it was placed and the boundary is
// a labelled break. `epoch` counts the rebases that moved indexes a viewer may hold.
// Seal / break reasons (the break label the client draws, public/js/history-segments.js SEAM_TEXT.gapBreak): first, cols, nothing, holds, leave (the app left the
// alternate screen), close (the session host tore the mirror down: recorder.close()), restart (the durable log held a stretch with no seal: the host died inside it).
//
// Revision rules: a row the app repaints above its top is a revision of the document, never a hold; the strongest zone wins
// the top search; an unmoved zone adopts; rows fixed above a moved zone are pinned, at most PINNED_MAX; a shift with a changed top
// is a shift; the log is a Map by integer index, negative included. Holds: a true tie, or an in-place change until the next
// sample confirms it (the same rows above the zone twice: a real status row; else the paint is still in progress).
//
// Durable log: with `opts.store` (a SessionLog) every row record and every stretch operation is appended to
// the session's log, the log is loaded when the recorder is created and its stretches are adopted as sealed ones (the live stretch is re-placed after
// them and joined by the same rule as any seal. Without a store the recorder is memory-only and behaves exactly as before.
//
// Diagnostics: 0 (the default) keeps nothing. Above 0 the recorder keeps the newest `traceMax` sample decisions
// (`trace`: which branch decided, which rows it wrote and which branch gave each of those rows its index) and always counts the rows
// record wrote whose screen row was blank (`stats.blankRecorded`). Neither changes one decision the recorder makes.
//
// Store trace: a recorder with a store writes its first STORE_TRACE_FRAMES samples to that store as `{ op: 'trace'... }`
// records (lib/painted-row-store.js `trace`), always on, no flag. Every record is taken AFTER the sample's decision, holds no row
// text -- rows are 8-hex-digit FNV-1a hashes of their plain text -- and says whether the store's load had finished (`ready`), so a
// resume whose first frames arrive before the load resolves is still captured from its first frame. Nothing here changes a decision.
//
// Pure: no timer, no provider knowledge, no glyph, no regular expression. A screen is
//   { cols, rows: string[] (the visible text of each row, trailing blanks removed: the same row painted in another
// colour, or with trailing spaces, is the same row), blank: boolean[], ansi(r) -> string (what was painted) }.
// `screenOfTerm` and `observeMirror` at the end are the only functions that touch a terminal.
// Restart captures leave the process in one committable form only: `tokenizeCapture` replaces every distinct row text
// by a token (the recorder compares rows for equality and nothing else, so its behaviour is unchanged); `_seedForReplay`
// loads that form back into a fresh recorder and is for tests/helpers/painted-replay.js only.
const MIN_ZONE_ROWS = 3;
const MIN_ZONE_NONBLANK = 2;
const TOP_SEARCH_ROWS = 3;
const HOLD_MAX = 8;
const OFFSET_MIN_ROWS = 4;    // whole-screen offset: rows it must explain
const OFFSET_MIN_LEAD = 2;    // and how many times the runner-up it must explain
const HEADER_ROWS = 1;        // Rows the app pins on top that are not transcript rows (Codex prompt header)
const PINNED_MAX = 2;         // Rows fixed above a moved zone that are pinned at most
const REVISION_EVENTS_MAX = 64; // the revision events revisedSince can answer for
const JOIN_MIN_RUN = 5;       // Rows the anchors of a proven join must cover in total (one 3-row run is not enough across a seal)
const JOIN_LOOKBACK = 3;      // Sealed stretches back a new stretch may join (the nearest proven one wins)
const JOIN_ATTEMPTS = 3;      // Join attempts per stretch (the first at the seal, then each time its document grew by a screen height); plus uncounted retries when the screen gains JOIN_MIN_RUN content rows
const SEALED_RESIDENT_MAX = 20000; // rows held by sealed stretches; the oldest stretches are evicted whole beyond it (without a store they are gone)
const SEALED_RESIDENT_STORED = 4000; // With a persisting store the newest rows across stretches are resident, the rest are on disk and read reaches them there
const SIG_STEP = 2 ** 20;     // A row evicted from the live stretch is remembered as crc32(text) * SIG_STEP + version
const SEALED_STRETCHES_MAX = 256;  // ... and the number of sealed stretches (each keeps its last screen for joining)
const GAP = '\u0000gap ';     // the text of a row an anchor side does not hold: equal to no real row
const RESTART_LOG_MAX = 8;
const RESTART_CAPTURE_MAX = 4; // restarts whose exact inputs are kept for offline replay
const STORE_TRACE_FRAMES = 12; // The first samples of every recorder with a store

// A row with its SGR/ANSI sequences removed and its trailing whitespace trimmed. The rows the recorder is fed are the visible
// text of a screen already (trailing blanks removed), so this is a belt-and-braces pass over painted bytes; two rows that differ only
// in styling hash the same, and no row text ever reaches the store trace.
function plainRow(text) {
  const s = String(text === undefined || text === null ? '' : text);
  let out = ''; let at = 0;
  for (;;) {
    const esc = s.indexOf('\u001b', at);
    if (esc < 0) { out += s.slice(at); break; }
    out += s.slice(at, esc);
    const kind = s[esc + 1];
    let next = esc + 1;
    if (kind === '[') {                                                      // CSI: parameters and intermediates, then one final byte
      next = esc + 2;
      while (next < s.length && (s[next] < '@' || s[next] > '~')) next += 1;
      next += 1;                                                             // the final byte (or one past a truncated sequence)
    } else if (kind === ']') {                                               // OSC: runs to BEL or ST
      next = esc + 2;
      while (next < s.length && s[next] !== '\u0007' && !(s[next] === '\u001b' && s[next + 1] === '\\')) next += 1;
      next += s[next] === '\u0007' ? 1 : 2;
    } else if (kind !== undefined) next = esc + 2;                           // a two-character escape
    at = Math.min(Math.max(next, esc + 1), s.length);
  }
  return out.trimEnd();
}

// One row as the store trace keeps it: FNV-1a 32-bit over the UTF-8 bytes of the plain text, 8 lowercase hex digits.
function hashRow(text) {
  const bytes = Buffer.from(plainRow(text), 'utf8');
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) { h ^= bytes[i]; h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// The committable form of a restart capture: row text -> 'r<n>' (n = first occurrence, per capture), blank rows
// stay ''. ansi and timestamps are dropped (ansi is only served, never compared). `blank` is kept per screen only when it
// is NOT derivable from the row text (captures taken while rows were digests carry blank flags on non-empty rows, and
// the recorder counts non-blank rows); the replay derives it as `row === ''` otherwise. `agent` and `date` are filled by
// bin/painted-captures-export.js; the recorder does not know them.
function tokenizeCapture(capture) {
  const tokens = new Map();
  const tok = (text) => {
    if (String(text).trim() === '') return '';
    if (!tokens.has(text)) tokens.set(text, `r${tokens.size + 1}`);
    return tokens.get(text);
  };
  const screen = (s, withKind) => {
    const out = withKind ? { kind: s.kind, cols: s.cols, rows: s.rows.map(tok) } : { cols: s.cols, rows: s.rows.map(tok) };
    if (Array.isArray(s.blank) && s.rows.some((row, r) => Boolean(s.blank[r]) !== (String(row).trim() === ''))) out.blank = s.blank.map(Boolean);
    return out;
  };
  const c = capture;
  return {
    v: 1, agent: null, date: null, reason: c.reason, holdKind: c.holdKind, seg: c.seg, top: c.top, pinned: c.pinned, base: c.base, floor: c.floor,
    ref: { ...screen(c.ref, false), index: c.ref.index.slice() },
    logTail: c.logTail.map((e) => ({ i: e.i, d: tok(e.d) })),
    samples: c.samples.map((smp) => screen(smp, true)),
    distinctRows: tokens.size,
  };
}

const zlib = require('zlib');

function createPaintedRowRecorder(options) {
  const opts = options || {};
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const join = opts.join || require('./row-join');
  const store = opts.store || null;       // The session's durable log (lib/painted-row-store.js), or null
  const reportStore = typeof opts.report === 'function' ? opts.report : () => {};
  let storeReady = !store; // the log has been loaded and adopted (a recorder without a store is ready at once)
  let maxRows = Math.max(0, Number(opts.maxRows) || 0);
  const traceMax = Math.max(0, Math.floor(Number(opts.traceMax) || 0)); // diagnostics: one `trace` entry per observe, the newest `traceMax` kept (0 = off, nothing at all is retained)
  const traceRing = [];    // ... { n, at, src, sync, branch, k, start, run, fromLower, topBefore, top, pinned, rows, recorded }, oldest first
  let traceWrites = null;  // ... the rows record wrote during the observe in progress, or null when neither the ring nor the store trace is on
  let storeTraceLeft = STORE_TRACE_FRAMES; // The samples left to trace into the store, counted from creation (a resume's first frames can arrive before the load resolves)
  let epoch = 1;           // Counts the rebases that changed what an index means; a viewer holding another epoch holds nothing of this one
  let stretchCounter = 0;  // the highest stretch number handed out; only grows
  let liveN = 0;           // the live stretch's number
  let liveJoinedTo = null; // the sealed stretch the live one was joined to, or null (unjoined)
  let joinAttempts = 0;    // Join attempts the live stretch has made
  let attemptSize = 0;     // rows its log held at the last attempt
  let attemptShown = 0;    // non-blank content rows the live screen showed at the last join attempt
  const cold = [];         // Sealed stretches evicted from memory that are on disk { n, lo, hi, top, floor, end, supersededFrom, joinedTo, count }, oldest first
  const sealed = [];       // The sealed stretches, oldest first { n, cols, rows, lo, hi, top, floor, end, ref, reason, sealedAt, supersededFrom, joinedTo }
  let sealedRows = 0;      // the rows the sealed stretches hold
  const breaks = [];       // the boundaries no join proved { n: the stretch that opened it, at, reason }, sorted by `at`
  let floorVer = 0;        // bumped whenever the ranges the document floor depends on change
  let floorAt = null;      // the document floor computed for (top, floorVer)
  let ref = null;          // { cols, rows, blank, ansi[], index[], since[] } of the last adopted sample
  let pinned = 0;          // rows the app pins above its content
  let top = 0;             // document index of the first content row on screen
  let lo = 0;              // Lowest document index the log holds
  let hi = 0;              // Highest document index the log holds + 1 (indexes may be negative)
  let bot = 0;             // Document index one past the screen's last row = top + H - pinned (the screen BOTTOM edge; H = ref.rows.length)
  let botMax = null;       // The high-water mark of `bot` within the live stretch (null = not measured yet); below = max(0, botMax - bot)
  let botH = null;         // The screen height `botMax` was measured at; a height change (a resize) resets the mark, so it can never overcount
  let floor = -Infinity;   // rows at or below a lost row are not servable
  let log = new Map();     // index -> { a: ansi, d: digest, t: first painted (ms), v: version (1 on first write) }
  let coldLive = null;     // { lo, hi } the live stretch's rows evicted from `log` (depth is a memory bound): they are in its file, still part of the document
  let coldSig = new Map(); // ... index -> crc32(d) * SIG_STEP + v of each evicted row, so a repaint of one is told from a revision without reading the file
  let holds = 0;
  let heldScrollChain = 0; // (instrumentation only): how many held samples in the open chain scrolled the previous held sample
  let refOrdered = true;   // ref.index is strictly increasing over its non-null entries from `pinned` down
  let pendingInPlace = null; // The rows above the unmoved zone of the last in-place hold, until the next sample confirms them
  let lastDecision = null;   // the last observe's decision, shapes only (tests and diagnostics)
  let held = [];           // the rejected samples since the last adopted screen, oldest first (capture input only)
  let revMin = null;       // the lowest index revised by the observe in progress
  let revisedFrom = null;  // ... by the latest observe
  let revisionSeq = 0;     // monotone from 1: one per observe that revised a row
  const revisions = [];    // the last REVISION_EVENTS_MAX events { seq, from }
  const captured = [];     // the last RESTART_CAPTURE_MAX restart captures, newest last (real rows: read through capture(n) only)
  let capturedTotal = 0;
  const restartLog = [];   // the last RESTART_LOG_MAX restarts, newest last (shapes only, never row text)
  const stats = {
    samples: 0, still: 0, up: 0, down: 0, holds: 0, ambiguous: 0, stretches: 1, lost: 0, disorder: 0,
    headerPins: 0, pinReleased: 0, revised: 0, revisedRows: 0, inPlace: 0, shiftTopChanged: 0, pinnedByMove: 0, superseded: 0, evicted: 0, heldScroll: 0,
    blankRecorded: {},   // Rows record wrote (first write or revision) whose screen row was blank, counted by the `via` that set the row's index
    restarts: { first: 0, cols: 0, nothing: 0, holds: 0, leave: 0 },
    holdKinds: { ambiguous: 0, inPlace: 0 },
    joins: { anchored: 0, paragraph: 0, none: 0 },
  };
  openStretch(0);
  const loadedPromise = store ? Promise.resolve().then(() => store.load()).then(onLoaded).catch((error) => { storeReady = true; reportStore('painted-rows:load', error); /* REPORT: the recorder carries on memory-only from what it holds */ }) : Promise.resolve();

  // Strictly increasing over the non-null entries from row `from` down (one pass).
  function increasingFrom(index, from) {
    let prev = -Infinity;
    for (let r = from; r < index.length; r += 1) {
      const v = index[r];
      if (v === null) continue;
      if (!(v > prev)) return false;
      prev = v;
    }
    return true;
  }

  // `via[r]` is the branch that gave row r its index: 'zone', 'inPlace', 'aboveMoved', 'aboveRevealed'
  // 'lowerZone', 'below', 'pinned', 'first'. Nothing in the recorder reads it; it is what trace reports.
  // `carry[r]` is the { d, a } text the index of row r was last SHOWN with when the new screen paints row r blank: the top
  // edge clips a content row for the frame before it leaves, and the row keeps the text it was shown with. null = nothing to keep.
  // (Re)measure the screen BOTTOM edge, `bot = top + H - pinned`, and fold it into the
  // high-water mark `botMax`. `below` (= max(0, botMax - bot)) is the rows the app holds below its screen, measured at the bottom
  // so a pin change moves `top` and `bot` together and cannot move the count (the old `hi - top` measured from the top of the log
  // and was off by `pinned`). `h` is the reference screen's row count: a change means a resize, and a fresh mark -- carrying one
  // across a height change could overcount. `botMax === null` (a fresh stretch) starts the mark here too.
  function noteBottom(h) {
    bot = top + h - pinned;
    if (botMax === null || botH !== h) { botMax = bot; botH = h; } else if (bot > botMax) botMax = bot;
  }

  function adopt(screen, index, since, via, carry) {
    const ansi = new Array(screen.rows.length);
    for (let r = 0; r < ansi.length; r += 1) ansi[r] = screen.ansi(r);
    ref = { cols: screen.cols, rows: screen.rows.slice(), blank: screen.blank.slice(), ansi, index, since, via, carry: carry || screen.rows.map(() => null) };
    refOrdered = increasingFrom(index, pinned);
    noteBottom(ref.rows.length);
  }

  // What the screen that forced a restart looked like next to the reference: = same row, . blank in both,
  // ^ equal to a reference row elsewhere, x unknown. Counts and symbols only.
  function shapeOf(screen) {
    if (!ref) return null;
    const known = new Set(ref.rows); const H = screen.rows.length; let map = ''; let sameAt0 = 0; let changedTop = -1;
    for (let r = 0; r < H; r += 1) {
      const same = r < ref.rows.length && screen.rows[r] === ref.rows[r];
      if (same) { sameAt0 += 1; if (changedTop < 0) changedTop = r; }
      map += (r < ref.rows.length && screen.blank[r] && ref.blank[r]) ? '.' : same ? '=' : known.has(screen.rows[r]) ? '^' : 'x';
    }
    return { rows: H, refRows: ref.rows.length, sameAt0, changedTop: changedTop < 0 ? H : changedTop, map };
  }

  function sampleOf(screen, kind) {
    const ansi = new Array(screen.rows.length);
    for (let r = 0; r < ansi.length; r += 1) ansi[r] = screen.ansi(r);
    return { kind, at: now(), cols: screen.cols, rows: screen.rows.slice(), blank: screen.blank.slice(), ansi };
  }

  // The recorder's exact inputs at a restart that discards a log it could not explain: the reference screen, the
  // recorded rows just above `top`, and every rejected sample. Taken before any state is reset.
  function capture(screen, reason, holdKind) {
    const logTail = [];
    for (let i = Math.max(lo, top - ref.rows.length); i < top; i += 1) { const kept = log.get(i); if (kept) logTail.push({ i, d: kept.d, a: kept.a }); }
    captured.push({
      reason, holdKind: reason === 'holds' ? (holdKind || null) : null, at: now(), seg: epoch, top, pinned, base: lo, floor: state().floor,
      ref: { cols: ref.cols, rows: ref.rows.slice(), blank: ref.blank.slice(), ansi: ref.ansi.slice(), index: ref.index.slice(), carry: ref.carry ? ref.carry.slice() : null },
      logTail, samples: reason === 'holds' ? held.slice() : [...held, sampleOf(screen, reason)],
    });
    capturedTotal += 1;
    if (captured.length > RESTART_CAPTURE_MAX) captured.shift();
  }

  // Test-only (tests/helpers/painted-replay.js): load a tokenised fixture as the state this recorder had at the restart,
  // so the fixture's samples can be fed to observe() again. Expands the fixture form: blank = the stored flags, else row is ''; ansi = the row.
  function _seedForReplay(fixture) {
    const c = fixture;
    epoch = c.seg; sealed.length = 0; sealedRows = 0; breaks.length = 0; openStretch(c.top);
    top = c.top; pinned = c.pinned; floor = c.floor;
    lo = c.logTail.length ? c.logTail[0].i : c.top; hi = c.logTail.length ? c.logTail[c.logTail.length - 1].i + 1 : c.top;
    for (const e of c.logTail) log.set(e.i, { a: e.d, d: e.d, t: 0, v: 1 });
    ref = { cols: c.ref.cols, rows: c.ref.rows.slice(), blank: c.ref.blank ? c.ref.blank.slice() : c.ref.rows.map((row) => row === ''), ansi: c.ref.rows.slice(), index: c.ref.index.slice(), since: c.ref.rows.map(() => 0), via: c.ref.rows.map(() => 'first'), carry: c.ref.rows.map(() => null) };
    refOrdered = increasingFrom(ref.index, pinned);
    noteBottom(ref.rows.length);   // On restore, the mark starts at the restored bottom -- never invent a larger one
  }

  // A new live stretch whose first row is document index `base`: nothing of the old one is carried, and nothing is discarded (see sealLive).
  function openStretch(base) {
    stretchCounter += 1; liveN = stretchCounter; liveJoinedTo = null; joinAttempts = 0; attemptSize = 0; attemptShown = 0;
    ref = null; pinned = 0; top = base; lo = base; hi = base; floor = -Infinity; log = new Map(); coldLive = null; coldSig = new Map(); holds = 0; heldScrollChain = 0; held = []; pendingInPlace = null; refOrdered = true;
    bot = base; botMax = null; botH = null;   // A new stretch carries no mark (conservative reset); the next adopt measures it
    floorVer += 1; stats.stretches = sealed.length + 1;
  }

  // The counters a restarted host numbers its stretches and epochs after (never before the load: the numbers are provisional until then).
  function persistMeta() {
    if (store && storeReady) store.meta({ nextStretch: stretchCounter + 1, nextEpoch: epoch + 1 });
  }

  // The live stretch has its first screen: its file header can say how wide it is and where it starts.
  function persistOpen() {
    if (store) store.openStretch(liveN, { cols: ref.cols, epoch, startedAt: now(), base: top });
  }

  // A row of the live stretch, in the log and on disk.
  function setRow(index, entry) {
    log.set(index, entry);
    if (store) store.row(liveN, index, entry);
  }

  // The live stretch becomes immutable; its last screen (the reference) is kept for joining. It is not copied: the live
  // reference is replaced by the next adoption and never mutated afterwards.
  function sealLive(reason) {
    const entry = { n: liveN, cols: ref.cols, rows: log, lo: coldLive ? Math.min(coldLive.lo, lo) : lo, hi, top, floor, end: Math.max(hi, top), ref: { ...ref, pinned }, reason, sealedAt: now(), supersededFrom: null, joinedTo: liveJoinedTo, coldHi: coldLive ? coldLive.hi : null };
    sealed.push(entry);
    sealedRows += log.size;
    if (store) store.seal(entry.n, { hi: entry.hi, top: entry.top, end: entry.end, floor: entry.floor, reason, at: entry.sealedAt, ref: { cols: ref.cols, rows: ref.rows, index: ref.index, pinned } });
    enforceResidency();
    floorVer += 1;
  }

  // The sealed stretches beyond the resident bound leave memory, oldest first, whole. With a store they are on disk (cold) and read() reaches them there; without one they are gone (counted).
  const persisting = () => Boolean(store && store.persisting());
  const residentMax = () => (persisting() ? SEALED_RESIDENT_STORED : SEALED_RESIDENT_MAX);
  // The rows a sealed stretch holds for the document: in memory, and its part evicted before it sealed (on disk).
  const heldBy = (s) => s.rows.size + (typeof s.coldHi === 'number' ? Math.max(0, s.coldHi - s.lo) : 0);
  function enforceResidency() {
    while (sealed.length > 1 && (sealedRows > residentMax() || sealed.length > SEALED_STRETCHES_MAX)) {
      const old = sealed.shift(); sealedRows -= old.rows.size;
      if (persisting()) {
        if (heldBy(old)) cold.push({ n: old.n, lo: old.lo, hi: old.hi, top: old.top, floor: old.floor, end: old.end, supersededFrom: old.supersededFrom, joinedTo: old.joinedTo, count: heldBy(old) });
        while (cold.length > SEALED_STRETCHES_MAX) cold.shift();
      } else if (!isSuperseded(old)) stats.evicted += old.rows.size;
      for (let i = breaks.length - 1; i >= 0; i -= 1) {
        const at = breaks[i].at;
        if (!sealed.some((s) => !isSuperseded(s) && heldBy(s) > 0 && s.lo < at) && !cold.some((c) => !isSuperseded(c) && c.count > 0 && c.lo < at)) breaks.splice(i, 1);   // a boundary with nothing held below it
      }
    }
  }

  // The stretch whose rows the document no longer holds at all (a join proved a newer stretch replaced it).
  const isSuperseded = (s) => s.supersededFrom !== null && s.supersededFrom <= s.lo;

  // A restart seals the live stretch, opens a new one placed right after it, and attempts a join to an earlier stretch at once.
  function sealStretch(screen, reason, holdKind) {
    const t = now();
    // (a seal does not repaint): the sealing screen is normally the one the recorder already held (a width change re-wraps rows, it does not repaint them), so each
    // row keeps the time the recorder FIRST saw that same text at that same row -- through the held samples (newest first), then the reference screen -- and only a row
    // no run reaches (a row this screen really painted) gets the seal time. Read `held`/`ref` HERE: both are reset below.
    const firstSeen = screen.rows.map((_, r) => {
      let since = t;
      for (let i = held.length - 1; i >= 0; i -= 1) { if (held[i].rows[r] !== screen.rows[r]) return since; since = held[i].at; }
      return ref && r < ref.rows.length && ref.rows[r] === screen.rows[r] ? ref.since[r] : since;
    });
    if ((reason === 'holds' || reason === 'nothing' || reason === 'cols') && ref) capture(screen, reason, holdKind);
    stats.restarts[reason] += 1;
    restartLog.push({ reason, at: now(), cols: screen.cols, refCols: ref ? ref.cols : 0, epoch, top, pinned, recorded: state().recorded, holdKind: reason === 'holds' ? (holdKind || null) : null, heldScroll: reason === 'holds' ? heldScrollChain : 0, shape: shapeOf(screen) });
    if (restartLog.length > RESTART_LOG_MAX) restartLog.shift();
    if (ref) { sealLive(reason); openStretch(sealed[sealed.length - 1].end); persistMeta(); }
    adopt(screen, screen.rows.map((_, r) => top + r), firstSeen, screen.rows.map(() => 'first'));      // provisional placement: right after the previous stretch
    persistOpen();
    if (sealed.length) attemptJoin(); else joinAttempts = JOIN_ATTEMPTS;
  }

  // instrumentation only (never a verdict): did this held sample cleanly scroll the previous held sample (a strict top zone with a
  // non-zero offset among the first TOP_SEARCH_ROWS rows)? A jump that is not explained against the adopted reference often still is
  // against the previous held paint: a run of consecutive `inPlace` holds of this shape is the signature this instrumentation exists to see. Counted, never acted on.
  function heldScrolled(screen) {
    if (!held.length) return false;
    const against = { rows: held[held.length - 1].rows };
    for (let r = 0; r <= TOP_SEARCH_ROWS && r < screen.rows.length; r += 1) {
      const candidate = zoneAt(screen, r, true, undefined, against);
      if (candidate && !candidate.ambiguous && candidate.k !== 0) return true;
    }
    return false;
  }

  function hold(screen, kind) {
    if (heldScrolled(screen)) { stats.heldScroll += 1; heldScrollChain += 1; }
    holds += 1; stats.holds += 1; stats.holdKinds[kind] += 1;
    held.push(sampleOf(screen, kind));
    if (holds > HOLD_MAX) sealStretch(screen, 'holds', kind);
  }

  // The one offset that explains the most non-blank rows of the screen from row `from` down (each row compared
  // with every non-blank reference row equal to it), when it explains at least OFFSET_MIN_ROWS rows and
  // OFFSET_MIN_LEAD times the runner-up, and is not 0. Otherwise null. Settles repeating rows, which tie row by row.
  function wholeScreenOffset(screen, from) {
    const N = screen.rows; const R = ref.rows; const where = new Map(); const votes = new Map();
    for (let q = 0; q < R.length; q += 1) {
      if (ref.blank[q]) continue;
      if (!where.has(R[q])) where.set(R[q], []);
      where.get(R[q]).push(q);
    }
    for (let r = from; r < N.length; r += 1) {
      if (screen.blank[r]) continue;
      for (const q of where.get(N[r]) || []) votes.set(q - r, (votes.get(q - r) || 0) + 1);
    }
    let best = null; let bestVotes = 0; let runnerUp = 0;
    for (const [k, n] of votes) {
      if (n > bestVotes) { runnerUp = bestVotes; bestVotes = n; best = k; } else if (n > runnerUp) runnerUp = n;
    }
    return (best !== null && best !== 0 && bestVotes >= OFFSET_MIN_ROWS && bestVotes >= OFFSET_MIN_LEAD * runnerUp) ? best : null;
  }

  // The non-blank screen rows equal to the reference row `k` below them: how much of the screen the offset `k` explains.
  function explainedBy(screen, k) {
    let n = 0;
    for (let r = 0; r < screen.rows.length; r += 1) { const q = r + k; if (!screen.blank[r] && q >= 0 && q < ref.rows.length && screen.rows[r] === ref.rows[q]) n += 1; }
    return n;
  }

  // The offset that explains the longest run of rows starting at row r (only `offset` when given). `strict`: two
  // offsets that explain equally many non-blank rows are ambiguous.
  function zoneAt(screen, r, strict, offset, against) {
    const N = screen.rows; const R = (against || ref).rows; const H = N.length; const HR = R.length;
    let best = null; let tie = false;
    for (let k = -(H - 1); k < HR; k += 1) {
      if (r + k < 0 || r + k >= HR) continue;
      if (offset !== null && offset !== undefined && k !== offset) continue;
      let run = 0; let nonBlank = 0;
      for (let j = r; j < H && j + k < HR && N[j] === R[j + k]; j += 1) { run += 1; if (!screen.blank[j]) nonBlank += 1; }
      if (run < MIN_ZONE_ROWS || nonBlank < MIN_ZONE_NONBLANK) continue;
      if (!best || nonBlank > best.nonBlank) { best = { k, run, nonBlank }; tie = false; }
      else if (nonBlank === best.nonBlank) { tie = true; if (Math.abs(k) < Math.abs(best.k)) best = { k, run, nonBlank }; }
    }
    if (strict && tie) return { ambiguous: true };
    return best;
  }

  function put(index, entry) {
    if (log.size === 0) { lo = index; hi = index + 1; floorVer += 1; } else { if (index < lo) { lo = index; floorVer += 1; } if (index >= hi) { hi = index + 1; floorVer += 1; } }
    setRow(index, entry);
  }

  function noteRevision(index) { stats.revisedRows += 1; revMin = revMin === null ? index : Math.min(revMin, index); }

  // A row the live stretch writes at an index a sealed stretch holds with another text replaces it in the document: a revision.
  function putChecked(index, entry) {
    const was = sealedAt(index);
    if (was && was.d !== entry.d) noteRevision(index);
    put(index, entry);
  }

  // (diagnostics only): one row record just wrote -- into the trace of the sample in flight, and into the permanent
  // per-`via` count of blank rows. `r` is the row's position in the reference screen. `carried` is the { d, a } text the
  // row kept instead of the blank it was painted with: a carried row is not a blank row. Changes nothing about the write itself.
  function noteWrite(index, r, t, carried) {
    const via = ref.via ? ref.via[r] : null;
    const blank = !carried && Boolean(ref.blank[r]);
    if (blank) stats.blankRecorded[String(via)] = (stats.blankRecorded[String(via)] || 0) + 1;
    if (traceWrites) {
      const write = { index, d: carried ? carried.d : ref.rows[r], t, via: via === undefined ? null : via, blank };
      if (carried) write.carried = true;
      traceWrites.push(write);
    }
  }

  // The row that leaves the top is the truth at that moment: a different text at an index the log holds is a revision.
  // A row the screen paints blank but that carries the text it was shown with is recorded with that text (and its ansi).
  function record(index) {
    const kept = log.get(index);
    const r = ref.index.indexOf(index);
    if (r < 0) { if (!kept && !isColdLive(index)) { stats.lost += 1; floor = Math.max(floor, index + 1); } return; }   // never seen
    const carried = ref.carry ? ref.carry[r] : null;
    const text = carried ? carried.d : ref.rows[r]; const ansi = carried ? carried.a : ref.ansi[r];
    if (!kept) {
      const t = now();
      if (coldRepaint(index, text, ansi, t)) { noteWrite(index, r, t, carried); return; }
      putChecked(index, { a: ansi, d: text, t: ref.since[r], v: 1 }); noteWrite(index, r, ref.since[r], carried); return;
    }
    if (kept.d !== text) { const t = now(); setRow(index, { a: ansi, d: text, t, v: kept.v + 1 }); noteRevision(index); noteWrite(index, r, t, carried); }
  }

  const sigOf = (entry) => zlib.crc32(entry.d) * SIG_STEP + Math.min(entry.v, SIG_STEP - 1);
  const isColdLive = (index) => Boolean(coldLive) && index >= coldLive.lo && index < coldLive.hi && !log.has(index);

  // The app paints a row that was evicted from memory. The text its file holds (known by its signature) is not a change; another text is a revision
  // the new version goes to the file and back into memory (the document range is unchanged, coldLive covers the gap). -> true when the row was an evicted one.
  function coldRepaint(index, text, ansi, t) {
    if (!isColdLive(index) || !coldSig.has(index)) return false;
    const sig = coldSig.get(index); const v = sig % SIG_STEP;
    if (sig - v === zlib.crc32(text) * SIG_STEP) return true;
    coldSig.delete(index);
    lo = log.size ? Math.min(lo, index) : index; hi = Math.max(hi, index + 1); floorVer += 1;
    setRow(index, { a: ansi, d: text, t, v: v + 1 }); noteRevision(index);
    return true;
  }

  // Depth is a memory bound. With a persisting store the live stretch keeps its newest `maxRows` rows in memory and the rest stay in its file, still part of
  // the document (coldLive); without one they are discarded. Before the log is loaded nothing leaves memory (the stretch numbers are provisional until then).
  function trim() {
    if (!maxRows || !storeReady) return;
    const keepFrom = Math.max(lo, top - maxRows);
    if (keepFrom <= lo) return;
    const keep = persisting();
    for (let i = lo; i < keepFrom; i += 1) {
      const entry = log.get(i);
      if (!entry) continue;
      if (keep) coldSig.set(i, sigOf(entry));
      log.delete(i);
    }
    if (keep) { const range = { lo: coldLive ? Math.min(coldLive.lo, lo) : lo, hi: Math.max(coldLive ? coldLive.hi : -Infinity, Math.min(keepFrom, hi)) }; coldLive = range.hi > range.lo ? range : null; }
    lo = keepFrom;
    if (hi < lo) hi = lo;
    floorVer += 1;
  }

  // The live stretch moves by `shift` (a rebase): its evicted part moves with it.
  function shiftCold(shift) {
    if (!coldLive) return;
    coldLive = { lo: coldLive.lo + shift, hi: coldLive.hi + shift };
    const moved = new Map();
    for (const [index, sig] of coldSig) moved.set(index + shift, sig);
    coldSig = moved;
  }

  const decide = (branch, o = {}) => { lastDecision = { branch, k: null, start: null, fromLower: false, pinned, nextTop: null, revised: 0, ...o }; };

  // (diagnostics only, `opts.traceMax`): one trace entry per sample, whatever branch returned -- pushed at the END of the
  // call, so a hold, a seal, a both-ways alarm and an adoption all answer the same question ("which path decided this screen?").
  // Off by default: with traceMax 0 not one row text is retained anywhere. `meta` = { src, sync } from the sampling point.
  // A recorder with a store writes its first STORE_TRACE_FRAMES samples the same way -- AFTER the decision, so the trace can
  // never move one -- as `{ op: 'trace' }` records of shapes and row hashes only (no flag, always on).
  function observe(screen, meta) {
    const ring = traceMax > 0;
    const storeTrace = Boolean(store) && storeTraceLeft > 0;
    if (storeTrace) storeTraceLeft -= 1;
    if (!ring && !storeTrace) return observeSample(screen);
    const topBefore = top; const m = meta || {};
    traceWrites = [];
    try { return observeSample(screen); } finally {
      const recorded = traceWrites; traceWrites = null;
      const d = lastDecision || {};
      if (ring) {
        traceRing.push({
          n: stats.samples, at: now(), src: m.src ?? null, sync: m.sync ?? null, branch: d.branch ?? null, k: d.k ?? null, start: d.start ?? null,
          run: d.run ?? null, fromLower: Boolean(d.fromLower), topBefore, top, pinned, rows: screen.rows.slice(), recorded,
        });
        if (traceRing.length > traceMax) traceRing.shift();
      }
      if (storeTrace) {
        store.trace(liveN, {
          op: 'trace', n: stats.samples, at: now(), ready: storeReady, src: m.src ?? null, sync: m.sync ?? null, cols: screen.cols,
          branch: d.branch ?? null, k: d.k ?? null, start: d.start ?? null, run: d.run ?? null, fromLower: Boolean(d.fromLower),
          topBefore, top, pinned, joined: liveJoinedTo !== null, breaks: breaks.length, sealed: sealed.length,
          h: screen.rows.map(hashRow), rec: recorded.map((w) => [w.index, hashRow(w.d)]),
        });
      }
    }
  }

  function observeSample(screen) {
    stats.samples += 1; revMin = null; revisedFrom = null;
    if (!ref) { decide('nothing'); sealStretch(screen, 'first'); return state(); }
    const N = screen.rows; const H = N.length;
    let same = H === ref.rows.length;                  // a height change is explained by zones like any other screen
    for (let r = 0; same && r < H; r += 1) if (N[r] !== ref.rows[r]) same = false;
    if (same) {
      if (pendingInPlace) { holds = 0; heldScrollChain = 0; held = []; pendingInPlace = null; }          // the screen is back to the adopted one: the held paint was transient
      stats.still += 1; decide('still'); return state();
    }    // unchanged rows at any width: nothing was re-wrapped
    if (ref.cols !== screen.cols) { decide('cols'); sealStretch(screen, 'cols'); return state(); }   // a width change re-wraps rows, a log never mixes widths: seal at once (a repaint nudge never reaches here: headless-term-service gates the bracket)

    let keepPinned = pinned;
    for (let r = 0; r < pinned; r += 1) if (r >= H || N[r] !== ref.rows[r]) { keepPinned = 0; break; }

    let settled; const wholeOffset = () => (settled === undefined ? (settled = wholeScreenOffset(screen, keepPinned)) : settled);
    const usable = (c, r) => { for (let j = r; j < r + c.run; j += 1) if (ref.index[j + c.k] !== null) return true; return false; };   // a zone on pinned reference rows only proves nothing
    let zone = null; let start = -1; let tied = false; let headerPin = false; let fromLower = false;
    let ambiguousTop = false;
    for (let r = keepPinned; r <= keepPinned + TOP_SEARCH_ROWS && r < H; r += 1) {      // the strongest unambiguous zone wins, ties go to the smaller row
      const candidate = zoneAt(screen, r, true);
      if (!candidate) continue;
      if (candidate.ambiguous) { ambiguousTop = true; continue; }
      if (!usable(candidate, r)) continue;
      candidate.explained = explainedBy(screen, candidate.k);
      if (!zone || candidate.explained > zone.explained) { zone = candidate; start = r; }
    }
    if (!zone && ambiguousTop) {
      const offset = wholeOffset();
      if (offset === null) { stats.ambiguous += 1; decide('ambiguous'); hold(screen, 'ambiguous'); return state(); }
      tied = true;                                                                    // the whole screen names one offset: the tie is settled by it
      for (let r = keepPinned; r <= keepPinned + TOP_SEARCH_ROWS && r < H && !zone; r += 1) {
        const candidate = zoneAt(screen, r, false, offset);
        if (candidate && usable(candidate, r)) { zone = candidate; start = r; }
      }
    }
    if (!zone) {
      // no zone near the top: the nearest zone further down, at the offset the whole screen names when it names one
      const offset = wholeOffset();
      const findLower = (only) => {
        for (let r = keepPinned + TOP_SEARCH_ROWS + 1; r < H - MIN_ZONE_ROWS; r += 1) { const c = zoneAt(screen, r, false, only); if (c && usable(c, r)) return { c, r }; }
        return null;
      };
      let found = findLower(offset);
      if (!found && offset !== null) {                                                // named, but nothing stands at it
        if (tied) { stats.ambiguous += 1; decide('ambiguous'); hold(screen, 'ambiguous'); return state(); }
        found = findLower(null);
      }
      if (!found) { decide('nothing'); sealStretch(screen, 'nothing'); return state(); }                  // nothing in common
      zone = found.c; start = found.r; fromLower = true;
    }
    if (zone.k !== 0 && ref.index[start + zone.k] === null && pinned > 0 && ref.index[pinned] !== null && zone.run >= MIN_ZONE_ROWS + 2) {
      // the zone starts on a row counted as pinned, so that row is content (a false pin): give the pinned rows the indexes their place implies
      for (let q = pinned - 1; q >= 0; q -= 1) ref.index[q] = ref.index[q + 1] - 1;
      keepPinned = 0;
    }

    const index = new Array(H).fill(null); const since = new Array(H).fill(0); const via = new Array(H).fill(null); const carry = new Array(H).fill(null); const t = now();
    for (let r = start; r < start + zone.run; r += 1) { index[r] = ref.index[r + zone.k]; since[r] = ref.since[r + zone.k]; via[r] = 'zone'; carry[r] = (ref.carry && ref.carry[r + zone.k]) || null; }
    // A proven zone is contiguous document rows. A reference index that breaks the run was inherited from a stale lower zone of a
    // half-painted or footer screen; copied as it is, the repeat travels up with the content and, leaving the top, drops rows from the document.
    for (let r = start + 1; r < start + zone.run; r += 1) if (index[r - 1] !== null && index[r] !== null && index[r] !== index[r - 1] + 1) index[r] = index[r - 1] + 1;
    if (zone.k !== 0) {                                                               // zone rows that match pinned reference rows are content: indexes by continuity from the first row that has one
      let q = start; while (q < start + zone.run && index[q] === null) q += 1;
      for (let r = q - 1; r >= start; r -= 1) index[r] = index[r + 1] - 1;
    }
    // In-place confirmation: rows above a zone that differ from what the reference or the log holds are held once. The next sample
    // adopts them when the rows above its zone are the held sample's rows (the change persisted: a real status row or revision); else it is held
    // again (the paint is still in progress). The held sample again carries nothing new: it neither confirms nor counts.
    const confirmChange = (from, to) => {
      if (pendingInPlace && pendingInPlace.rows.length === H && pendingInPlace.rows.every((row, r) => row === N[r])) { decide('inPlace', { k: zone.k, start }); return false; }
      let confirmed = Boolean(pendingInPlace) && pendingInPlace.k === zone.k && pendingInPlace.rows.length >= to;
      for (let r = from; confirmed && r < to; r += 1) if (N[r] !== pendingInPlace.rows[r]) confirmed = false;
      if (confirmed) return true;
      pendingInPlace = { rows: N.slice(), k: zone.k }; decide('inPlace', { k: zone.k, start }); hold(screen, 'inPlace');
      return false;
    };
    let nextPinned = keepPinned;
    if (zone.k === 0) {
      // An unmoved zone adopts. The rows above it were repainted in place; content rows keep their indexes.
      let differing = 0; let changedContent = 0;
      for (let r = keepPinned; r < start; r += 1) {
        if (N[r] === ref.rows[r]) continue;
        differing += 1;
        if (r >= pinned) changedContent += 1;
      }
      // Exactly the first row above the unmoved zone differs from the reference: a pinned header that appeared (the reference row 0 was content)
      headerPin = start > keepPinned && keepPinned === 0 && pinned === 0 && ref.index[0] !== null && differing === HEADER_ROWS && N[0] !== ref.rows[0];
      if (changedContent > 0 && !confirmChange(keepPinned, start)) return state();
      // a pinned header repainted in place (only pinned rows changed) stays pinned
      // the pinned rows' texts changed to the document rows that were directly below the pin: content took the pinned slots, the pin is released
      let released = false;
      if (!headerPin && keepPinned < pinned && changedContent === 0 && pinned < H && ref.index[pinned] !== null) {
        released = true;
        for (let r = keepPinned; released && r < pinned; r += 1) if (N[r] !== ref.rows[pinned + r - keepPinned]) released = false;
      }
      if (released) stats.pinReleased += 1;
      nextPinned = headerPin ? HEADER_ROWS : (released ? keepPinned : (changedContent === 0 ? Math.min(pinned, H) : keepPinned));
      for (let r = 0; r < start; r += 1) {
        const changed = N[r] !== ref.rows[r];
        if (changed && !(headerPin && r === 0)) stats.inPlace += 1;
        if (r < nextPinned) continue;
        via[r] = 'inPlace';
        if (released && r >= keepPinned && r < pinned) { index[r] = ref.index[pinned + r - keepPinned]; since[r] = ref.since[pinned + r - keepPinned]; continue; }   // the row that was below the pin, now in its slot
        index[r] = ref.index[r] !== null ? ref.index[r] : (index[r + 1] === null ? null : index[r + 1] - 1);
        since[r] = changed ? t : ref.since[r];
        carry[r] = (!changed && index[r] === ref.index[r]) ? ((ref.carry && ref.carry[r]) || null) : null;   // an unchanged row keeps the text it was shown with; a changed row was confirmed in place
      }
    } else if (start > keepPinned) {
      // The leading rows that did not move while the zone below them did are pinned (at most PINNED_MAX)
      let leading = 0; while (leading < start && N[leading] === ref.rows[leading] && (leading > 0 || !screen.blank[0])) leading += 1;   // a blank row that stays proves nothing, a blank spacer below a stayed row is part of the header
      // a zone that moved UP right below the top rows while those rows changed: the app painted its own rows (a header) over the content that scrolled
      const covered = zone.k > 0 && !fromLower && start <= PINNED_MAX && !screen.blank[0];
      const pinnedByMove = Math.min(covered ? start : leading, PINNED_MAX);
      nextPinned = Math.max(keepPinned, pinnedByMove);
      if (pinnedByMove > keepPinned) stats.pinnedByMove += 1;
      if (zone.k > 0 && fromLower) stats.shiftTopChanged += 1;
      if (zone.k < 0) {                                                                // revealed rows that differ from the log are revisions; they must persist one sample
        let revises = false;
        for (let r = nextPinned; !revises && r < start; r += 1) { const kept = log.get(index[start] - (start - r)); if (kept && kept.d !== N[r]) revises = true; }
        if (revises && !confirmChange(nextPinned, start)) return state();
      }
      // Only the first row differs from the log, the rows below it up to the zone are proven: a pinned header, not a revision
      let headerRow0 = false;
      if (zone.k < 0 && nextPinned === 0 && keepPinned === 0 && pinned <= HEADER_ROWS && start > HEADER_ROWS) {
        const above = index[start] - start; const row0 = log.get(above);
        headerRow0 = Boolean(row0) && row0.d !== N[0];
        for (let r = 1; headerRow0 && r < start; r += 1) { const kept = log.get(above + r); if (kept && kept.d !== N[r]) headerRow0 = false; }
      }
      for (let r = start - 1; r >= nextPinned; r -= 1) {                               // rows above the zone are on screen at their place by continuity
        index[r] = index[r + 1] - 1;
        via[r] = zone.k > 0 ? 'aboveMoved' : 'aboveRevealed';
        const kept = log.get(index[r]);
        if (zone.k > 0) {
          // (the top edge clips): Claude paints a content row blank on screen row 0 for the frame before it leaves; the row's text is the one
          // it was shown with. A blank row above a moved zone whose source row showed TEXT keeps that text (and its first-paint time); a non-blank
          // row is adopted as before, and a row blank in both with nothing kept before is a real spacer.
          const q = r + zone.k;
          const src = q < ref.rows.length && ref.index[q] === index[r] ? q : -1;
          if (src >= 0 && screen.blank[r] && (!ref.blank[src] || (ref.carry && ref.carry[src]))) {
            carry[r] = (ref.carry && ref.carry[src]) || { d: ref.rows[src], a: ref.ansi[src] };
            since[r] = ref.since[src];
          } else {
            carry[r] = (src >= 0 && N[r] === ref.rows[src] && ref.carry && ref.carry[src]) || null;
            since[r] = t;
          }
          continue;
        }
        // The app shows rows above the zone again; a different text where the log holds a row is a revision, never a hold
        if (r === 0 && headerRow0) { headerPin = true; continue; }
        since[r] = kept ? kept.t : t;
        if (kept) {
          if (kept.d !== N[r]) { setRow(index[r], { a: screen.ansi(r), d: N[r], t, v: kept.v + 1 }); since[r] = t; noteRevision(index[r]); }
        } else if (coldRepaint(index[r], N[r], screen.ansi(r), t)) { /* an evicted row shown again: handled */ } else if (index[r] < lo) putChecked(index[r], { a: screen.ansi(r), d: N[r], t, v: 1 });   // the document extends downward
      }
      if (headerPin) nextPinned = HEADER_ROWS;
    }
    if (headerPin) { stats.headerPins += 1; index[0] = null; since[0] = 0; via[0] = 'pinned'; }
    let seen = -Infinity;
    for (let r = start; r < start + zone.run; r += 1) if (index[r] !== null && index[r] > seen) seen = index[r];
    let r = start + zone.run;
    while (r < H) {
      const lower = zoneAt(screen, r, false);
      if (lower && ref.index[r + lower.k] !== null) {
        const stale = ref.index[r + lower.k] <= seen;
        for (let j = r; j < r + lower.run; j += 1) {
          const inherited = ref.index[j + lower.k];
          index[j] = (stale && inherited !== null) ? inherited : index[j - 1] + 1;
          since[j] = inherited !== null ? ref.since[j + lower.k] : t;
          via[j] = 'lowerZone';
          if (!stale && inherited !== null && inherited > seen) seen = inherited;
        }
        r += lower.run;
      } else { index[r] = index[r - 1] + 1; since[r] = t; via[r] = 'below'; r += 1; }
    }
    for (let r = 0; r < H; r += 1) if (via[r] === null) via[r] = 'pinned';           // a row that stayed null (pinned / a header) has no index to be recorded at
    if (refOrdered && !increasingFrom(index, nextPinned)) { stats.disorder += 1; }   // instrumentation only (counted, no capture)
    const nextTop = index[nextPinned];
    for (let d = top; d < nextTop; d += 1) record(d);
    if (nextTop > top) stats.up += 1; else if (nextTop < top) stats.down += 1; else stats.still += 1;
    top = nextTop; pinned = nextPinned; holds = 0; heldScrollChain = 0; held = []; pendingInPlace = null;
    adopt(screen, index, since, via, carry);
    trim();
    decide('adopt', { k: zone.k, start, run: zone.run, fromLower, pinned: nextPinned, nextTop, revised: revMin !== null ? 1 : 0 });
    if (revMin !== null) { stats.revised += 1; pushRevision(revMin); }
    if (liveJoinedTo === null && joinAttempts > 0 && joinAttempts < JOIN_ATTEMPTS && log.size - attemptSize >= H) attemptJoin();   // the document grew by a screen since the last attempt
    else if (liveJoinedTo === null && joinAttempts > 0 && shownRows() - attemptShown >= JOIN_MIN_RUN) attemptJoin(false);   // an unjoined stretch whose screen gained JOIN_MIN_RUN content rows since the last attempt tries again (a resume's first frame can be the footer alone)
    return state();
  }

  // The app left the alternate screen: the live stretch is sealed; the next screen opens a stretch after it (and joins it when it can prove it).
  function leave() {
    if (!ref) return;
    stats.restarts.leave += 1;
    sealLive('leave'); openStretch(sealed[sealed.length - 1].end); persistMeta();
  }

  // A revision event: a viewer drops every row it holds at or above `from`.
  function pushRevision(from) {
    revisionSeq += 1; revisedFrom = revisedFrom === null ? from : Math.min(revisedFrom, from);
    revisions.push({ seq: revisionSeq, from });
    if (revisions.length > REVISION_EVENTS_MAX) revisions.shift();
  }

  // The text and document index of the rows of one stretch that anchor a join: its own rows in [from, to) (at most the newest `depth`),
  // then the rows its last screen shows (content rows only). `rows`: index -> { d }. A row the stretch does not hold is a GAP (equal to nothing).
  function sideOf(rows, from, to, depth, shown, pinnedRows) {
    const texts = []; const indexes = [];
    for (let i = Math.max(from, to - depth); i < to; i += 1) { const kept = rows.get(i); texts.push(kept ? kept.d : GAP + i); indexes.push(i); }
    for (let r = pinnedRows; r < shown.rows.length; r += 1) if (shown.index[r] !== null) { texts.push(shown.rows[r]); indexes.push(shown.index[r]); }
    return { texts, indexes };
  }

  // How many bottom screen rows two same-height screens show unchanged at the same rows (0 when none, or when every row is: the same screen came back).
  // Another width: equal after trimEnd, or both a horizontal rule (re-drawn to the new width).
  function sharedFooterRows(a, b, paragraph) {
    const H = a.rows.length;
    if (H !== b.rows.length) return 0;
    const rule = (row) => /^[\s─━═=-]*$/.test(row) && new Set(row.replace(/\s/g, '')).size === 1;
    let n = 0;
    while (n < H) {
      const x = a.rows[H - 1 - n]; const y = b.rows[H - 1 - n];
      if (!(paragraph ? x.trimEnd() === y.trimEnd() || (rule(x) && rule(y)) : x === y)) break;
      n += 1;
    }
    return n === H ? 0 : n;
  }

  // Replace the texts of a side's rows that show the bottom `n` screen rows of `shown` with values no row equals (distinct per side).
  function maskRows(side, shown, pinnedRows, n, tag) {
    const texts = side.texts.slice();
    let at = texts.length;
    for (let r = shown.rows.length - 1; r >= shown.rows.length - n && r >= pinnedRows; r -= 1) if (shown.index[r] !== null) { at -= 1; texts[at] = `\u0000footer ${tag}${r}`; }
    return { texts, indexes: side.indexes };
  }

  // Do the anchors of `cand` (a sealed stretch) and of the live stretch prove they are one document? -> { shift, iA, paragraph } | null.
  // Exact runs between the same widths, paragraph keys between different widths. Proven: at least one anchor and JOIN_MIN_RUN rows in all.
  // A stretch that has just opened has not seen its own pinned rows yet: when the candidate's last screen pinned rows and either this screen shows the same
  // text (some of it non-blank) in them, or the candidate was sealed by a width change and this screen's rows there are all non-blank (the app truncates a
  // pinned prompt to the width, so the text differs), they are pinned here too (a header is not a document row), so a screen that comes back lands at shift 0.
  // A wrong guess is released by the pin rule (pinReleased).
  function proveJoin(cand, liveSide, H) {
    let side = sideOf(cand.rows, Math.max(cand.lo, cand.floor), Math.min(cand.hi, cand.top), 2 * H, cand.ref, cand.ref.pinned);
    const paragraph = cand.cols !== ref.cols;
    const g = cand.ref.pinned;
    const topRows = ref.rows.slice(0, g);
    const sameApp = cand.reason === 'cols' && topRows.every((row) => row.trim());                      // a resize: the app and its header are the same (the header text is truncated to the width, so it never equals the old one)
    const cameBack = !paragraph && cand.ref.rows.slice(0, g).every((row, r) => ref.rows[r] === row) && topRows.some((row) => row.trim());
    let guess = 0;
    if (!log.size && pinned === 0 && g > 0 && g < ref.rows.length && (sameApp || cameBack)) guess = g;
    const liveShown = guess ? { rows: ref.rows, index: ref.rows.map((_, r) => (r < guess ? null : top + r - guess)) } : ref;
    let live = guess ? sideOf(log, top, top, 0, liveShown, guess) : liveSide;
    const footer = sharedFooterRows(cand.ref, ref, paragraph);                                   // The fixed footer is app chrome: it anchors neither side
    if (footer) { side = maskRows(side, cand.ref, cand.ref.pinned, footer, 'a'); live = maskRows(live, liveShown, guess || pinned, footer, 'b'); }
    const chain = join.anchorChain(side.texts, live.texts, { paragraph });
    if (chain.anchors.length < 1 || chain.runTotal < JOIN_MIN_RUN) return null;
    const first = chain.anchors[0];
    return { shift: side.indexes[first.pA] - live.indexes[first.pB], iA: side.indexes[first.pA], paragraph, guess };
  }

  // Try the previous sealed stretch, then up to JOIN_LOOKBACK - 1 before it, skipping no one; the nearest proven candidate wins. Stretches between the
  // candidate and the live one are superseded whole when each holds fewer than a screen of rows (else they are real content and only the previous stretch is tried).
  // No proof at the first attempt: the stretch stays where it was placed and the boundary is a labelled break. An uncounted attempt spends
  // neither a break nor one of JOIN_ATTEMPTS: it is the same proof over the screen the stretch has since gained.
  const shownRows = () => { let n = 0; for (let r = pinned; r < ref.rows.length; r += 1) if (!ref.blank[r]) n += 1; return n; };
  function attemptJoin(counted = true) {
    if (counted) joinAttempts += 1;
    attemptSize = log.size; attemptShown = shownRows();
    const H = ref.rows.length;
    const liveSide = sideOf(log, Math.max(lo, floor), Math.min(hi, top), Infinity, ref, pinned);
    for (let back = 0; back < Math.min(JOIN_LOOKBACK, sealed.length); back += 1) {
      const at = sealed.length - 1 - back; const cand = sealed[at];
      if (back > 0 && (isSuperseded(sealed[at + 1]) ? false : heldBy(sealed[at + 1]) >= H)) break;
      if (isSuperseded(cand)) continue;
      const proof = proveJoin(cand, liveSide, H);
      if (proof) { applyJoin(cand, proof, sealed.slice(at + 1)); return; }
    }
    if (counted && joinAttempts === 1) {
      const prev = sealed[sealed.length - 1];
      stats.joins.none += 1;
      breaks.push({ n: liveN, at: prev.end, reason: prev.reason });
      breaks.sort((x, y) => x.at - y.at);
      if (store) store.breakAt(liveN, prev.end, prev.reason);
    }
  }

  // Rebase the live stretch onto the candidate (every index moves by `shift`), keep the rows that left in the gap, supersede the interims.
  function applyJoin(cand, proof, interims) {
    const { shift } = proof; const oldTop = top;
    if (proof.guess) {                                                                // the pinned rows the proof assumed
      pinned = proof.guess;
      for (let r = 0; r < ref.index.length; r += 1) ref.index[r] = r < pinned ? null : top + r - pinned;
      refOrdered = increasingFrom(ref.index, pinned);
      noteBottom(ref.rows.length);   // The guess moved `pinned` under the same screen, so re-measure the bottom
    }
    let droppedFrom = Infinity;                                                       // the lowest row the document no longer holds because an interim went
    for (const s of interims) if (!isSuperseded(s)) {
      stats.superseded += heldBy(s); s.supersededFrom = s.lo;
      if (store) store.supersede(s.n, s.supersededFrom);
      if (heldBy(s)) droppedFrom = Math.min(droppedFrom, s.lo);
      if (breaks.some((b) => b.n === s.n) && store) store.unbreak(s.n);
      for (let i = breaks.length - 1; i >= 0; i -= 1) if (breaks[i].n === s.n) breaks.splice(i, 1);
    }
    if (breaks.some((b) => b.n === liveN) && store) store.unbreak(liveN);
    for (let i = breaks.length - 1; i >= 0; i -= 1) if (breaks[i].n === liveN) breaks.splice(i, 1);   // a later attempt replaces the break
    if (store) store.rebase(liveN, { shift, epoch: shift !== 0 ? epoch + 1 : epoch, joinedTo: cand.n });   // before any row of the move: what is on disk now is pre-shift
    if (shift !== 0) {
      const moved = new Map();
      for (const [index, entry] of log) moved.set(index + shift, entry);
      log = moved; lo += shift; hi += shift; top += shift; floor += shift; shiftCold(shift); bot += shift; if (botMax !== null) botMax += shift;   // The screen bottom moves with `top` (the mark with it)
      for (let r = 0; r < ref.index.length; r += 1) if (ref.index[r] !== null) ref.index[r] += shift;
    }
    const from = Math.min(proof.iA, oldTop, top, coldLive ? coldLive.lo : log.size ? lo : Infinity);          // where the live rows now stand over the document: a viewer drops what it holds from here
    const shown = cand.ref;                                                          // rows that left during the gap: the newer screen proves they scrolled off
    for (let r = shown.pinned; r < shown.rows.length; r += 1) {
      const index = shown.index[r];
      if (index !== null && index >= cand.hi && index < top && !log.has(index) && !isColdLive(index)) put(index, { a: shown.ansi[r], d: shown.rows[r], t: shown.since[r], v: 1 });
    }
    cand.supersededFrom = cand.supersededFrom === null ? proof.iA : Math.min(cand.supersededFrom, proof.iA);
    if (store) store.supersede(cand.n, cand.supersededFrom);
    liveJoinedTo = cand.n;
    stats.joins[proof.paragraph ? 'paragraph' : 'anchored'] += 1;
    if (shift !== 0) { epoch += 1; pushRevision(Math.min(from, droppedFrom)); }
    else if (droppedFrom < Infinity) pushRevision(droppedFrom);
    floorVer += 1;
    persistMeta();
  }

  // The lowest index such that every index in [it, top) is held by some stretch (and not below the live stretch's lost-row floor): walks down from top
  // over the stretches' ranges. Cached per (top, floorVer).
  function docFloor() {
    if (!sealed.length && !cold.length) return Math.min(top, Math.max(floor, coldLive ? Math.min(coldLive.lo, lo) : lo));
    if (!floorAt || floorAt.top !== top || floorAt.ver !== floorVer) {
      const ranges = [];
      if (log.size) ranges.push([lo, hi]);
      if (coldLive) ranges.push([coldLive.lo, coldLive.hi]);
      for (const s of sealed) {
        const to = Math.min(s.hi, s.supersededFrom === null ? Infinity : s.supersededFrom); const from = Math.max(s.lo, s.floor);
        if (heldBy(s) && from < to) ranges.push([from, to]);
      }
      for (const c of cold) {
        const to = Math.min(c.hi, c.supersededFrom === null ? Infinity : c.supersededFrom); const from = Math.max(c.lo, c.floor);
        if (c.count && from < to) ranges.push([from, to]);
      }
      let cur = top; let moved = true;
      while (moved) { moved = false; for (const range of ranges) if (range[0] < cur && range[1] >= cur) { cur = range[0]; moved = true; } }
      floorAt = { top, ver: floorVer, value: cur };
    }
    return Math.min(top, Math.max(floor, floorAt.value));
  }

  // The row the newest sealed stretch that still counts for `index` holds there, or null.
  function sealedAt(index) {
    for (let i = sealed.length - 1; i >= 0; i -= 1) {
      const s = sealed[i];
      if (s.supersededFrom !== null && index >= s.supersededFrom) continue;
      const entry = s.rows.get(index);
      if (entry) return entry;
    }
    return null;
  }

  // The row the document holds at `index`: the live stretch's, else the newest sealed stretch's that still counts for it.
  function rowAt(index) { return log.get(index) || sealedAt(index); }

  // The floor never exceeds top: after a move back down (or rows revealed above the stretch start) nothing below top is servable.
  // `below` = how many rows the app holds BELOW its screen, measured at the screen BOTTOM (`bot`) so a pin change cannot move it.
  // `top` is the first content row, so it moves when the pin count changes; the screen's bottom edge does not.
  // Clock-free tests: `samples` (the same monotone count as `stats.samples`, +1 on EVERY observe at the top of
  // observeSample -- a sample that changes nothing counts too) and `hold` ride this object, so they travel wherever the recorder's
  // state travels (the frame's `painted` field, mirror-status). `hold` describes the samples the recorder has REJECTED and not
  // committed -- the same fact as the `held` flag beside it (non-null exactly when `held` is true: the samples since the last
  // adopted screen, cleared by an adoption and by the seal that opens the next stretch). `kind` is the last rejection's kind
  // ('ambiguous' | 'inPlace'), `rows` how many samples are outstanding, `top` the index they would have been adopted at. A reader
  // can then wait on "this write has been sampled" (and on the hold it produced) instead of sleeping a window.
  function state() {
    const f = docFloor();
    const heldLast = holds > 0 && held.length ? held[held.length - 1] : null;
    return { epoch, top, pinned, floor: f, recorded: top - f, held: holds > 0, hold: heldLast ? { kind: heldLast.kind || null, rows: held.length, top } : null, samples: stats.samples, revision: revisionSeq, revisedFrom, breaks: breaks.map((b) => ({ at: b.at, reason: b.reason })), below: botMax === null ? 0 : Math.max(0, botMax - bot) }; // Rows below the screen bottom edge (0 at rest, after a seal or a jump)
  }

  // The lowest index revised by an observe after revision `seq`; null when none. When the bounded event list no longer reaches back to
  // `seq` everything may have changed: the floor.
  function revisedSince(seq) {
    const given = Math.max(0, Math.floor(Number(seq) || 0));
    if (given >= revisionSeq) return null;
    if (!revisions.length || revisions[0].seq > given + 1) return state().floor;
    let from = null;
    for (const event of revisions) if (event.seq > given && (from === null || event.from < from)) from = event.from;
    return from;
  }

  // The file range that holds `index` for the document when memory does not: the live stretch's evicted rows, a sealed stretch's rows evicted before
  // it sealed, then the evicted stretches, newest first. -> { n, lo, hi } | null.
  function coldAt(index) {
    if (isColdLive(index)) return { n: liveN, lo: coldLive.lo, hi: coldLive.hi };
    for (let i = sealed.length - 1; i >= 0; i -= 1) {
      const s = sealed[i];
      if (typeof s.coldHi !== 'number' || (s.supersededFrom !== null && index >= s.supersededFrom)) continue;
      if (index >= s.lo && index < s.coldHi && index >= s.floor && !s.rows.has(index)) return { n: s.n, lo: s.lo, hi: s.coldHi };
    }
    for (let i = cold.length - 1; i >= 0; i -= 1) {
      const c = cold[i];
      if (c.supersededFrom !== null && index >= c.supersededFrom) continue;
      if (index >= c.lo && index < c.hi && index >= c.floor) return c;
    }
    return null;
  }

  // The rest of a read that reached rows only the disk holds: one file read per evicted stretch it touches.
  async function readCold(current, start, end, rows, from) {
    const files = new Map();
    for (let d = from; d < end; d += 1) {
      let kept = rowAt(d);
      if (!kept) {
        const c = coldAt(d);
        if (!c) break;
        if (!files.has(c.n)) {
          try { files.set(c.n, await store.readRows(c.n, c.lo, c.hi)); } catch (error) { reportStore('painted-rows:read', error); files.set(c.n, new Map()); /* HANDLE+REPORT: the rows the file cannot give are missing; the read ends there like any other gap */ }
        }
        kept = files.get(c.n).get(d);
      }
      if (!kept) break;
      rows.push(kept.a);
    }
    return { ...current, from: start, rows };
  }

  // `wantEpoch` is the viewer's epoch. Plain object; a Promise only when the rows asked for are on disk.
  function read(wantEpoch, from, count) {
    const current = state();
    if (Number(wantEpoch) !== epoch) return { ...current, from: current.top, rows: [] };
    const start = Math.max(current.floor, Math.floor(Number(from) || 0));
    const end = Math.min(current.top, start + Math.max(0, Math.floor(Number(count) || 0)));
    const rows = [];
    for (let d = start; d < end; d += 1) {
      const kept = rowAt(d);
      if (kept) { rows.push(kept.a); continue; }
      if (store && coldAt(d)) return readCold(current, start, end, rows, d);
      break;
    }
    return { ...current, from: start, rows };
  }

  // The first index first painted later than `ms`, or null when every known row is older.
  // A blank row carries the time of the last sample that re-stamped its slot, not its first paint, so both loops skip blanks.
  function firstIndexPaintedAfter(ms) {
    const limit = Number(ms) || 0; const current = state();
    for (let d = current.floor; d < current.top; d += 1) { const kept = rowAt(d); if (kept && kept.t > limit && String(kept.d).trim() !== '') return d; }
    if (ref) for (let r = pinned; r < ref.rows.length; r += 1) if ((!ref.blank[r] || (ref.carry && ref.carry[r])) && ref.index[r] !== null && ref.index[r] >= current.top && ref.since[r] > limit) return ref.index[r];   // A carried row is on screen with text, not a blank
    return null;
  }

  function setMaxRows(n) { maxRows = Math.max(0, Number(n) || 0); trim(); }

  // The stretch numbers of a recorder that started counting before the log was loaded are provisional (1, 2, ...): they move up by what the log holds.
  function renumber(by) {
    if (!by) return;
    stretchCounter += by; liveN += by;
    if (liveJoinedTo !== null) liveJoinedTo += by;
    for (const s of sealed) { s.n += by; if (s.joinedTo !== null) s.joinedTo += by; }
    for (const b of breaks) b.n += by;
  }

  // Moves a stretch's rows and every index it holds by `shift` (the rows a sealed stretch holds are immutable, so its Map is replaced).
  function moveSealed(s, shift) {
    const moved = new Map();
    for (const [index, entry] of s.rows) moved.set(index + shift, entry);
    if (typeof s.coldHi === 'number') s.coldHi += shift;
    s.rows = moved; s.lo += shift; s.hi += shift; s.top += shift; s.end += shift; s.floor += shift;
    if (s.supersededFrom !== null) s.supersededFrom += shift;
    s.ref = { ...s.ref, index: s.ref.index.map((i) => (i === null ? null : i + shift)) };
  }

  // Install sealed stretches a previous recorder (or the log) left, ahead of anything sealed since this recorder was created, and continue after the last one.
  // The live stretch is re-placed after them (a rebase: every index it holds moves, so the epoch does) and joined to them by the same rule as any seal.
  function adoptSealed(stretches, adoptedEpoch, adoptedBreaks) {
    const provisional = sealed.splice(0); sealedRows = 0;
    const liveHasContent = ref !== null || log.size > 0 || provisional.length > 0;
    if (!liveHasContent) { breaks.length = 0; cold.length = 0; }
    if (adoptedEpoch !== undefined) epoch = adoptedEpoch;
    for (const s of stretches) { sealed.push(s); sealedRows += s.rows.size; stretchCounter = Math.max(stretchCounter, s.n); }
    const loadedEnd = stretches.length ? stretches[stretches.length - 1].end : 0;
    if (adoptedBreaks) { for (const b of adoptedBreaks) breaks.push(b); breaks.sort((x, y) => x.at - y.at); }
    if (!liveHasContent) {                                                            // nothing observed yet: the live stretch simply starts after the last adopted one
      if (liveN <= stretchCounter && stretches.some((s) => s.n === liveN)) openStretch(loadedEnd);   // its number is taken (stretches adopted without renumbering): take the next
      else { top = loadedEnd; lo = loadedEnd; hi = loadedEnd; floorVer += 1; stats.stretches = sealed.length + 1; }
      enforceResidency();
      return;
    }
    const shift = loadedEnd;                                                          // the recorder's own stretches were placed from index 0
    if (shift !== 0) {
      const nextEpoch = epoch + 1;
      for (const s of provisional) { moveSealed(s, shift); if (store) store.rebase(s.n, { shift, epoch: nextEpoch, joinedTo: s.joinedTo }); }
      for (const b of breaks) if (provisional.some((s) => s.n === b.n) || b.n === liveN) b.at += shift;
      const moved = new Map();
      for (const [index, entry] of log) moved.set(index + shift, entry);
      log = moved; lo += shift; hi += shift; top += shift; floor += shift; shiftCold(shift); bot += shift; if (botMax !== null) botMax += shift;   // The screen bottom moves with `top` (the mark with it)
      if (ref) for (let r = 0; r < ref.index.length; r += 1) if (ref.index[r] !== null) ref.index[r] += shift;
      if (store && ref) store.rebase(liveN, { shift, epoch: nextEpoch, joinedTo: liveJoinedTo });
      epoch = nextEpoch; pushRevision(loadedEnd);
    }
    for (const s of provisional) { sealed.push(s); sealedRows += s.rows.size; }
    enforceResidency();
    floorVer += 1; stats.stretches = sealed.length + 1;
    if (stretches.length && ref && liveJoinedTo === null) { joinAttempts = 0; attemptSize = 0; attemptJoin(); }
  }

  // The log has been read: number after it, adopt what it holds, write the counters.
  function onLoaded(result) {
    storeReady = true;
    renumber(result.stretchBase);
    adoptSealed(result.stretches, Math.max(epoch, result.nextEpoch), result.breaks);
    if (result.stretches.length) persistMeta();               // a session with nothing on disk leaves nothing there until it seals something
  }

  // Test-only: install sealed stretches as a previous recorder left them (tests/painted-row-recorder.test.js) and continue after the last one.
  function _adoptSealed(stretches, adoptedEpoch) { adoptSealed(stretches, adoptedEpoch, []); }
  // Test-only: the sealed stretches (the objects the recorder joins against).
  const _sealed = () => sealed.slice();

  // The session's mirror is torn down: the live stretch ends here (sealed with its last screen, so a recorder that loads the log can join it), the log is flushed and closed.
  async function close() {
    if (!store) return;
    try { await loadedPromise; if (ref && store.persisting()) { sealLive('close'); persistMeta(); } } finally { await store.close(); }
  }

  return { observe, leave, _adoptSealed, _sealed, captures: () => ({ total: capturedTotal, kept: captured.length }), capture: (n) => captured[n] || null, exportCapture: (n, { tokens } = {}) => (captured[n] ? (tokens ? tokenizeCapture(captured[n]) : captured[n]) : null), _seedForReplay, _lastDecision: () => (lastDecision ? { ...lastDecision } : null), trace: () => traceRing.slice(), state, read, revisedSince, firstIndexPaintedAfter, setMaxRows, stats: () => ({ ...stats, blankRecorded: { ...stats.blankRecorded }, restarts: { ...stats.restarts }, holdKinds: { ...stats.holdKinds }, joins: { ...stats.joins }, restartLog: restartLog.map((e) => ({ ...e, shape: e.shape && { ...e.shape } })), holdsOpen: holds, resident: { max: residentMax(), rows: log.size + sealedRows }, store: store ? { ...store.stats(), ready: storeReady, cold: cold.length } : null }), loaded: () => loadedPromise, close, flush: () => (store ? store.flush() : Promise.resolve()) };
}

// The recorder's screen: ALL rows of a headless terminal's active buffer viewport (from buffer.baseY).
// `rowOf(line, cols, prior) -> { ansi, digest, cache }` is the service's cached row serializer; `cache` is
// { key, rows, blank, text } owned by the caller (`text` is optional). A fullscreen app that scrolls moves every row by a few positions
// between samples, so a row is first looked up in the previous screen at the same position and then within
// SHIFT_SEARCH_ROWS of it (`sameRow(line, priorCache) -> boolean` is a cheap packed-cell compare that never
// serializes); an unchanged row costs one compare, only a really changed row is serialized.
// `blank[r]` is about visible text only.
const SHIFT_SEARCH_ROWS = 8;

function priorIndexOf(line, r, prior, hint, sameRow) {
  if (prior[r] && sameRow(line, prior[r])) return r;
  const tried = new Set([r]);
  const candidates = [r + hint];
  for (let d = 1; d <= SHIFT_SEARCH_ROWS; d += 1) candidates.push(r + d, r - d);
  for (const j of candidates) {
    if (tried.has(j) || j < 0 || j >= prior.length) continue;
    tried.add(j);
    if (prior[j] && sameRow(line, prior[j])) return j;
  }
  return -1;
}

function screenOfTerm(term, cache, rowOf, sameRow) {
  const buffer = term.buffer.active;
  const cols = Number(term.cols) || 0;
  const height = Number(term.rows) || 0;
  const key = `${cols}:${height}:${buffer.type}`;
  if (cache.key !== key) { cache.key = key; cache.rows = []; cache.blank = []; cache.text = []; }
  const prior = cache.rows; const priorBlank = cache.blank; const priorText = cache.text || [];
  const nextCache = new Array(height); const nextBlank = new Array(height); const nextText = new Array(height);
  const rows = new Array(height); const blank = new Array(height); const ansi = new Array(height);
  let hint = 0;
  for (let r = 0; r < height; r += 1) {
    const line = buffer.getLine(buffer.baseY + r);
    const from = typeof sameRow === 'function' ? priorIndexOf(line, r, prior, hint, sameRow) : r;
    if (from >= 0 && from !== r) hint = from - r;
    const row = rowOf(line, cols, from >= 0 ? prior[from] : prior[r]);
    ansi[r] = row.ansi; nextCache[r] = row.cache;
    const unchanged = from >= 0 && row.cache !== null && row.cache === prior[from] && priorBlank[from] !== undefined && priorText[from] !== undefined;
    rows[r] = unchanged ? priorText[from] : (line ? line.translateToString(true).trimEnd() : '');
    blank[r] = unchanged ? priorBlank[from] : !rows[r].trim();
    nextBlank[r] = blank[r]; nextText[r] = rows[r];
  }
  cache.rows = nextCache; cache.blank = nextBlank; cache.text = nextText;
  return { cols, rows, blank, ansi: (r) => ansi[r] };
}

// The one function both sampling points call (after a completed mirror write; on a live viewport extraction).
// Never throws into its caller: a throw is counted, reported ONCE through opts.report, and the recorder is
// dropped (entry.painted = null) so the mirror never pays for it again.
// opts: { synchronizedOutputOpen, src, syncActual, rowOf, sameRow, report }
// `src` and `syncActual` are diagnostics only: they reach the recorder's sample trace, never a decision.
function observeMirror(entry, opts) {
  const painted = entry && entry.painted;
  if (!painted) return;
  try {
    if (entry.term.buffer.active.type !== 'alternate') { painted.leave(); return; }
    if (opts.synchronizedOutputOpen === true) return;             // the app is mid-frame
    if (!entry.paintedRowCache) entry.paintedRowCache = { key: '', rows: [], blank: [] };
    painted.observe(screenOfTerm(entry.term, entry.paintedRowCache, opts.rowOf, opts.sameRow), { src: opts.src ?? null, sync: opts.syncActual ?? null });
  } catch (error) {
    entry.paintedErrors = (Number(entry.paintedErrors) || 0) + 1;
    entry.painted = null;
    try { opts.report(error); } catch { /* expected: reporting must never throw into the mirror write path */ }
  }
}

// The `mirror-status` view: recorder state + counters, or only the error count once the recorder was dropped.
function paintedStatus(entry) {
  const errors = Number(entry.paintedErrors) || 0;
  if (!entry.painted) return { errors };
  const { epoch, top, pinned, floor, recorded, held, revision, breaks } = entry.painted.state();
  const { samples, still, up, down, holds, ambiguous, stretches, lost, disorder, headerPins, pinReleased, revised, revisedRows, inPlace, shiftTopChanged, pinnedByMove, superseded, evicted, heldScroll, blankRecorded, restarts, holdKinds, joins, restartLog, resident, store } = entry.painted.stats();
  return { epoch, top, pinned, floor, recorded, held, revision, breaks, samples, still, up, down, holds, ambiguous, stretches, lost, disorder, headerPins, pinReleased, revised, revisedRows, inPlace, shiftTopChanged, pinnedByMove, superseded, evicted, heldScroll, blankRecorded, restarts, holdKinds, joins, restartLog, resident, store, errors };
}

module.exports = {
  // `hashRow` is exported for the offline reader of the store trace: the
  // census must hash a folded store row with the SAME function the recorder hashed the sample with, never a copy of it.
  createPaintedRowRecorder, tokenizeCapture, screenOfTerm, observeMirror, paintedStatus, hashRow,
  HEADER_ROWS, PINNED_MAX, MIN_ZONE_ROWS, MIN_ZONE_NONBLANK, TOP_SEARCH_ROWS, HOLD_MAX, OFFSET_MIN_ROWS, OFFSET_MIN_LEAD,
};
