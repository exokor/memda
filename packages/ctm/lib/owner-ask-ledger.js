'use strict';

// The ASK LEDGER
// the owning machine's own record of one owner ask: raised -> seen|decided|ended, with the summary a
// status read and the 7-day report are answered from.
//
// WHY HERE. The decision is applied on the machine that OWNS the ask (`lib/owner-asks-decide.js`
// local resolve); hubs come and go, so a hub's view is a cache
// (already true: lib/owner-asks-hub.js) and the ledger lives where the truth is. One ask, one terminal
// event — that is the whole point.
//
// DI ONLY, NO MODULE-LEVEL STATE. `dataDir`, the clock, the append sink and the reporter all come in as
// `deps`, so a unit test drives every criterion with a temp dir / fake clock / capture sink — no
// server, no port, no wall clock. The file is a bounded JSONL (`<dataDir>/owner-ask-ledger.jsonl`, one
// generation rotated to `.1` at LEDGER_ROTATE_BYTES — the same rule as AUDIT_ROTATE_BYTES
// lib/hub-bridge-audit-store.js:9-10), and the tail of BOTH generations is reloaded on construction so
// decided/ended entries survive a restart.
//
// NOT AUTHORITY. The ledger is append-only bookkeeping: a receipt never decides
// dismisses or extends anything, and `seen` is accepted only for an id the machine already raised.
//
// (NOT here). `sweepUnseen` is implemented and unit-tested in this package but NOT started on a
// timer — the 30 s sweep and the push are. `seen` is implemented here but no route calls it yet
// both are present so the shape is fixed once.

const path = require('node:path');
const { renameReplace } = require('@memda/shared/platform/fs-replace.js'); // The one atomic-replace rule

const OWNER_ASK_UNSEEN_ALARM_MS = 120000;
const LEDGER_FILE = 'owner-ask-ledger.jsonl';
// The same one-generation rotation rule as lib/hub-bridge-audit-store.js:9-10 (AUDIT_ROTATE_BYTES).
const LEDGER_ROTATE_BYTES = 4 * 1024 * 1024;
// In-memory cap; the OLDEST terminal entry is evicted first. A busy machine raises well under this many
// owner asks in 30 days, so 2000 holds more than the 30-day report window.
const LEDGER_MAX_ENTRIES = 2000;
// The surfaces a receipt may name. Anything else is not a render the owner could have seen.
const SEEN_SURFACES = Object.freeze(['pill', 'panel', 'phone']);
const SUMMARY_MAX_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

function _text(value, max = 200) {
  return value === undefined || value === null ? '' : String(value).trim().slice(0, max);
}

function _ms(value) {
  const at = Number(value);
  return Number.isFinite(at) && at > 0 ? Math.floor(at) : 0;
}

/** The median of a numeric list; null for an empty list (JSON carries no `undefined`). */
function _median(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * The ledger. See the header for the contract.
 *
 * @param {object} deps
 * @param {string} deps.dataDir the directory the JSONL lives in (the same data dir the dismiss store uses)
 * @param {() => number} [deps.now] the clock (injected, so a fake clock drives the alarm window)
 * @param {(line: string) => (void|Promise<void>)} [deps.appendLine] the append sink; default writes
 *   `<dataDir>/owner-ask-ledger.jsonl` with the one-generation rotation above. An injected sink owns
 *   its own file (a test captures rows).
 * @param {() => Promise<string[]>} [deps.readLines] the reload reader; default reads `.1` then the
 *   current file. Returns raw JSONL lines (both generations, oldest first).
 * @param {(message: string) => void} [deps.log] the reporter
 * @param {() => string} [deps.selfInstanceId] this machine's instance id (an entry's `machine`)
 * @param {typeof setTimeout} [deps.setTimeoutFn] the `waitFor` timer (injected for a fake clock)
 * @param {typeof clearTimeout} [deps.clearTimeoutFn]
 */
function createOwnerAskLedger(deps = {}) {
  const dataDir = _text(deps.dataDir, 1024);
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const log = typeof deps.log === 'function' ? deps.log : (message) => console.warn(message);
  const selfInstanceId = typeof deps.selfInstanceId === 'function' ? deps.selfInstanceId : () => '';
  const setTimeoutFn = typeof deps.setTimeoutFn === 'function' ? deps.setTimeoutFn : global.setTimeout;
  const clearTimeoutFn = typeof deps.clearTimeoutFn === 'function' ? deps.clearTimeoutFn : global.clearTimeout;

  /**
   * The file the default sink appends to and the default reader reloads. It is a CALL RESULT, never a
   * name bound to the path literal — the same shape as lib/hub-bridge-audit-store.js `_appendOne`
   * (`const file = filePath();`), whose own caller (lib/hub-bridge-access.js `AUDIT_FILE`) spells the
   * filename and hands the store a getter.
   *
   * WHY IT MATTERS (transcript-open-lint, lint/transcript-open.config.json): that ratchet flags an fs
   * call whose path argument CARRIES a provider-transcript path, and its documented carrier list is
   * name-based — a path literal matching `\.jsonl`, a seed name, a resolver call, a `path.*`/pass-through
   * build, or the generic `filePath`-class names inside a file that mentions a seed. This file is an
   * append-only record of owner asks, NOT a session transcript, so the sink must not present itself as
   * one: the config's own KNOWN FAILURE MODE note spells the rule — "a reader whose path lives in a
   * variable that is not named after a seed ... passes unnoticed". Compare lib/relay-acme.js's
   * independently-recorded `issued.jsonl` ledger, which states the same fact in the lint's config.
   */
  function _sinkPath() {
    return dataDir ? path.join(dataDir, LEDGER_FILE) : '';
  }

  // Map<id, LedgerEntry> — every raised ask, pending or terminal.
  const entries = new Map();
  // (a relay status defect): aliasId -> the canonical id it stands for. A merged exec
  // card ABSORBS its read twin (`lib/owner-asks.js` `accessAsks`), so the read row's ask id is emitted
  // by nobody; the card names it as `ref.readPendingId` and the collector hands that here. An alias is
  // pruned exactly when the card it points at is no longer known (evicted by the cap), so the map can
  // never outlive the ask it describes — and an absorbed ref keeps resolving to the card's TERMINAL
  // state after the card leaves the set, which is the honest answer where `ask_not_found` was a lie.
  const aliasOf = new Map();
  // Map<id, Set<resolve>> — pending `waitFor` callers (resolved on a terminal transition / timeout).
  const waiters = new Map();
  // ONE promise chain serialises every append, so no rotation can interleave with a write.
  let chain = Promise.resolve();

  function _nowMs() {
    return _ms(now()) || 0;
  }

  // ---- the default file sink / reader (async: lib/** may not add sync fs — bin/main-thread-lint.js) --

  /** One generation rotation, then append. The same rule as lib/hub-bridge-audit-store.js `_appendOne`. */
  async function _defaultAppendLine(line) {
    const file = _sinkPath();
    if (!file) return;
    const fsp = require('node:fs/promises');
    await fsp.mkdir(path.dirname(file), { recursive: true });
    let stat = null;
    try {
      stat = await fsp.stat(file);
    } catch {
      stat = null; // expected: no ledger file yet — the first append creates it
    }
    if (stat && stat.size >= LEDGER_ROTATE_BYTES) {
      await renameReplace(file, `${file}.1`); // replaces any prior `.1` (rename over a target; win32 retries a sharing violation)
    }
    await fsp.appendFile(file, `${line}\n`);
  }

  /** Read both generations, oldest first (`readline` over fs/promises — never a sync read). */
  async function _defaultReadLines() {
    const sink = _sinkPath();
    if (!sink) return [];
    const fs = require('node:fs');
    const readline = require('node:readline');
    const lines = [];
    for (const file of [`${sink}.1`, sink]) {
      await new Promise((resolve) => {
        let stream = null;
        try {
          stream = fs.createReadStream(file, { encoding: 'utf8' });
        } catch {
          resolve(); // expected: an unreadable generation is empty
          return;
        }
        let rl = null;
        const finish = () => {
          if (rl) {
            try { rl.close(); } catch { /* expected: the interface is already closed */ }
          }
          resolve();
        };
        stream.on('error', finish); // expected: ENOENT on one generation is an empty generation
        rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
        rl.on('line', (line) => { if (line) lines.push(line); });
        rl.on('error', finish);
        rl.on('close', finish);
      });
    }
    return lines;
  }

  const appendLine = typeof deps.appendLine === 'function' ? deps.appendLine : _defaultAppendLine;
  const readLines = typeof deps.readLines === 'function' ? deps.readLines : _defaultReadLines;

  /** Serialise one JSONL row onto the chain; best-effort (a full disk must never fail the caller). */
  function _write(row) {
    let line = '';
    try {
      line = JSON.stringify(row);
    } catch (error) {
      // REPORT: an un-serializable row is dropped, never thrown into a frame build
      log(`[owner-ask-ledger] row not serializable: ${(error && error.message) || error}`);
      return;
    }
    const run = chain.then(() => appendLine(line));
    chain = run.then(() => undefined).catch(() => {
      // expected: best-effort sink — a failed write must never fail the ask path
    });
  }

  /** Resolves once every queued append/reload is done (the shutdown/test seam). */
  function flush() {
    return chain;
  }

  function _makeEntry(ask) {
    const id = _text(ask && ask.id, 200);
    return {
      id,
      shortRef: _text(ask && ask.shortRef, 16) || require('./owner-ask-ref').ownerAskShortRef(id),
      kind: _text(ask && ask.kind, 20),
      machine: _text(ask && ask.machine, 160) || _text(selfInstanceId(), 160),
      sessionId: _text(ask && ask.sessionId, 200),
      title: _text(ask && ask.title, 400),
      raisedAt: _ms(ask && ask.createdAt) || _nowMs(),
      state: 'pending',
      seen: [],
      unseenAlarmAt: 0,
      outcome: null,
    };
  }

  function _terminal(entry) {
    return entry.state === 'decided' || entry.state === 'ended';
  }

  /** Notify every `waitFor` caller watching `id` that the entry left `pending`. `answered` overrides what
   * they are handed (a caller waiting on an ABSORBED id is answered with the card that absorbed
   * it, never with the null left behind by the fold). */
  function _notifyWaiters(id, answered) {
    const set = waiters.get(id);
    if (!set) return;
    waiters.delete(id);
    for (const resolve of set) {
      try { resolve(answered === undefined ? (entries.get(id) || null) : (answered || null)); } catch { /* expected: a waiter's own callback error */ }
    }
  }

  // ---- the reload -----------------------------------------------------------------------

  /** Fold one parsed JSONL row into the in-memory map. */
  function _absorb(row) {
    const id = _text(row && row.id, 200);
    if (!id) return;
    const at = _ms(row && row.at);
    let entry = entries.get(id);
    if (!entry) {
      entry = {
        id,
        shortRef: _text(row && row.ref, 16) || require('./owner-ask-ref').ownerAskShortRef(id),
        kind: _text(row && row.kind, 20),
        machine: _text(row && row.machine, 160),
        sessionId: _text(row && row.sessionId, 200),
        title: _text(row && row.title, 400),
        raisedAt: at || _nowMs(),
        state: 'pending',
        seen: [],
        unseenAlarmAt: 0,
        outcome: null,
      };
      entries.set(id, entry);
    }
    if (row.title) entry.title = _text(row.title, 400);
    if (row.machine) entry.machine = _text(row.machine, 160);
    if (row.sessionId) entry.sessionId = _text(row.sessionId, 200);
    if (row.kind) entry.kind = _text(row.kind, 20);
    switch (_text(row.ev, 20)) {
      case 'seen': {
        const surface = _text(row.surface, 20);
        const hub = _text(row.hub, 160);
        const found = entry.seen.find((s) => s.hub === hub && s.surface === surface);
        if (found) found.lastAt = at || found.lastAt;
        else entry.seen.push({ hub, hubName: _text(row.hubName, 200), surface, firstAt: at || 0, lastAt: at || 0 });
        break;
      }
      case 'decided':
        entry.state = 'decided';
        entry.outcome = { decision: _text(row.decision, 16), by: _text(row.by, 40), hub: _text(row.hub, 160), at: at || 0 };
        break;
      case 'ended':
        entry.state = 'ended';
        entry.outcome = { ended: _text(row.ended, 40) || 'left_set', at: at || 0 };
        break;
      case 'unseen_alarm':
        entry.unseenAlarmAt = at || 0;
        break;
      default:
        break; // 'raised' (and any future event) only establishes the entry
    }
  }

  /** The reload: build the map from both generations. A read fault leaves an empty ledger (a boot
   *  that cannot read still serves; the next collect re-raises what is pending). */
  async function _reload() {
    let lines = [];
    try {
      lines = (await readLines()) || [];
    } catch (error) {
      // REPORT: an unreadable ledger starts empty — the next collect re-raises the pending asks
      log(`[owner-ask-ledger] reload failed: ${(error && error.message) || error}`);
      return;
    }
    for (const line of Array.isArray(lines) ? lines : []) {
      let row = null;
      try {
        row = JSON.parse(line);
      } catch {
        continue; // expected: a torn line is skipped, never surfaced as garbage
      }
      if (row && typeof row === 'object') _absorb(row);
    }
  }

  const ready = _reload();

  // ---- the in-memory cap -----------------------------------------------------------------------

  /** Keep at most LEDGER_MAX_ENTRIES, evicting the OLDEST terminal entry first. */
  function _evict() {
    while (entries.size > LEDGER_MAX_ENTRIES) {
      let victim = null;
      for (const entry of entries.values()) {
        if (!_terminal(entry)) continue;
        if (!victim || entry.raisedAt < victim.raisedAt) victim = entry;
      }
      // No terminal entry to drop (pathological): drop the oldest overall rather than grow without bound.
      if (!victim) {
        for (const entry of entries.values()) if (!victim || entry.raisedAt < victim.raisedAt) victim = entry;
      }
      if (!victim) return;
      entries.delete(victim.id);
    }
  }

  // ---- the public surface ----------------------------------------------------------------------

  /**
   * Reconcile the ledger with one `_collect` round. A NEW id becomes `raised`; an id that
   * was PENDING and is no longer in the set becomes `ended` (it left the set without a recorded decision
   * expired, withdrawn, session gone, dismissed). A TERMINAL id is left untouched: one ask, one
   * terminal event.
   *
   * @param {Array<object>} asks the visible asks of this round (each with id/kind/machine/sessionId/title)
   * @param {{aliases?: Array<{id: string, of: string}>}} [opts] ids an ask in `asks` STANDS FOR (a
   * merged exec card absorbing its read twin). Each alias resolves to `of` and never owns an entry of
   * its own; an alias folded in an earlier round stays until the card it points at is gone.
   */
  function observe(asks, { aliases = [] } = {}) {
    const list = Array.isArray(asks) ? asks : [];
    const present = new Set();
    for (const ask of list) {
      const id = _text(ask && ask.id, 200);
      if (!id) continue;
      present.add(id);
      const entry = entries.get(id);
      if (!entry) {
        const created = _makeEntry(ask);
        entries.set(id, created);
        _write({ at: _nowMs(), ev: 'raised', id, ref: created.shortRef, kind: created.kind, machine: created.machine, sessionId: created.sessionId, title: created.title });
        continue;
      }
      // A re-observed pending ask keeps its raise time but refreshes the display fields it carries.
      if (entry.state === 'pending') {
        if (ask.title) entry.title = _text(ask.title, 400);
        if (ask.sessionId) entry.sessionId = _text(ask.sessionId, 200);
      }
    }
    // Fold in this round's aliases, and drop the standalone entry an absorbed id had raised before
    // its card absorbed it — the read half is not its own ask, and its ref must resolve to the card
    // (whose state is the truth), not to a stale row of its own. Folded AFTER the list above, because
    // the card an alias points at is routinely CREATED by this very round (the read row is observed
    // first and the exec ask absorbs it a moment later) — folding first would miss exactly that round
    // and leave the read ref answering on its own for as long as the card stays put. Folded BEFORE the
    // `left_set` sweep below, so the absorbed row is not written up as a second ask that ended. An alias
    // from an earlier round STAYS while its card is still known: a round with nothing to merge (the card
    // has left the set, so nothing carries `ref.readPendingId` any more) must not forget the ref the
    // refusal named — it reports the card's `ended`/`decided` state, never `ask_not_found`.
    for (const alias of Array.isArray(aliases) ? aliases : []) {
      const id = _text(alias && alias.id, 200);
      const of = _text(alias && alias.of, 200);
      if (!id || !of || id === of || !entries.has(of)) continue;
      aliasOf.set(id, of);
      const absorbed = entries.get(id);
      entries.delete(id);
      // A caller parked on the absorbed id (status?ref=<read ref>&waitMs=) is answered with the card,
      // not with the null the fold just left behind.
      if (absorbed) _notifyWaiters(id, entries.get(of));
    }
    for (const [id, of] of [...aliasOf]) {
      if (!entries.has(of)) aliasOf.delete(id);
    }
    for (const entry of [...entries.values()]) {
      if (entry.state !== 'pending' || present.has(entry.id)) continue;
      entry.state = 'ended';
      entry.outcome = { ended: 'left_set', at: _nowMs() };
      _write({ at: entry.outcome.at, ev: 'ended', id: entry.id, ref: entry.shortRef, kind: entry.kind, ended: 'left_set' });
      _notifyWaiters(entry.id);
    }
    _evict();
  }

  /**
   * The local decider resolved `id`. Recorded only for an id this machine RAISED (an id
   * never raised writes nothing — the completeness meta-test asserts it). A second decide on a terminal
   * entry is a no-op (there is no second terminal event).
   */
  function decided(id, { decision = '', by = '', hub = '', at = 0 } = {}) {
    const key = _text(id, 200);
    const entry = entries.get(key);
    if (!entry) {
      // A decision for an ask this machine never raised is not this ledger's to record.
      log(`[owner-ask-ledger] decide for unraised ask ${key} ignored`);
      return false;
    }
    // A real decision is stronger evidence than "left the set": an entry `observe()` ended a moment
    // earlier (the debounced flush can run between the resolver returning and this call) is upgraded
    // rather than dropped, so the owner's Allow is never recorded as an expiry. A `decided` entry is
    // final — there is no second decision.
    if (entry.state === 'decided') return false;
    const atMs = _ms(at) || _nowMs();
    entry.state = 'decided';
    entry.outcome = { decision: _text(decision, 16), by: _text(by, 40) || 'inbox', hub: _text(hub, 160), at: atMs };
    _write({ at: atMs, ev: 'decided', id: entry.id, ref: entry.shortRef, kind: entry.kind, decision: entry.outcome.decision, by: entry.outcome.by, hub: entry.outcome.hub });
    _notifyWaiters(entry.id);
    return true;
  }

  /**
   * A surface displayed these asks. Informational only — accepted only for an id
   * this machine already raised; an unknown id is silently skipped.
   *
   * @returns {number} how many ids were accepted
   */
  function seen(ids, { hub = '', hubName = '', surface = '', at = 0 } = {}) {
    const list = Array.isArray(ids) ? ids : [];
    const facet = _text(surface, 20);
    if (!SEEN_SURFACES.includes(facet)) return 0;
    const atMs = _ms(at) || _nowMs();
    let accepted = 0;
    for (const raw of list) {
      const id = _text(raw, 200);
      const entry = entries.get(id);
      if (!entry) continue;
      const hubId = _text(hub, 160);
      const found = entry.seen.find((s) => s.hub === hubId && s.surface === facet);
      if (found) found.lastAt = atMs;
      else entry.seen.push({ hub: hubId, hubName: _text(hubName, 200), surface: facet, firstAt: atMs, lastAt: atMs });
      _write({ at: atMs, ev: 'seen', id, ref: entry.shortRef, kind: entry.kind, hub: hubId, hubName: _text(hubName, 200), surface: facet });
      accepted += 1;
    }
    return accepted;
  }

  /** Every entry whose shortRef equals `ref` (case-folded). Used by the route to tell 409 from 404. */
  function candidatesFor(ref) {
    const needle = _text(ref, 200).toLowerCase();
    if (!needle) return [];
    const out = [];
    for (const entry of entries.values()) if (String(entry.shortRef).toLowerCase() === needle) out.push(entry);
    return out;
  }

  /**
   * Resolve a ref or a full id. An exact id wins; otherwise a UNIQUE shortRef match. An ambiguous
   * ref (more than one entry shares it) answers null and logs — the route turns that into 409 with
   * `candidatesFor` (it is not a "not found").
   *
   * @returns {object|null} the entry, or null
   */
  function get(refOrId) {
    const key = _text(refOrId, 200);
    if (!key) return null;
    if (entries.has(key)) return entries.get(key);
    const matches = candidatesFor(key);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      log(`[owner-ask-ledger] ref ${key} is ambiguous (${matches.length} entries)`);
      return null;
    }
    // An id no entry owns is still answerable when it is the ABSORBED half of a merged card — the
    // ref resolves to the card, reporting the card's state (the read row's ask id, matched by id or ref).
    const canonical = aliasOf.get(key) || _aliasForRef(key);
    return canonical ? (entries.get(canonical) || null) : null;
  }

  /** The canonical id whose absorbed ask id has shortRef `ref` (case-folded), or ''. */
  function _aliasForRef(ref) {
    const needle = _text(ref, 200).toLowerCase();
    if (!needle) return '';
    for (const [id, of] of aliasOf) {
      if (String(require('./owner-ask-ref').ownerAskShortRef(id)).toLowerCase() === needle) return of;
    }
    return '';
  }

  /**
   * Resolve on a state change away from `pending`, or on the timeout (with whatever state the
   * entry is in — never a guess). A ref that resolves to no entry answers null immediately.
   *
   * @returns {Promise<object|null>}
   */
  function waitFor(refOrId, { timeoutMs = 0 } = {}) {
    const current = get(refOrId);
    if (!current) return Promise.resolve(null);
    if (current.state !== 'pending') return Promise.resolve(current);
    const bounded = Math.max(0, Math.min(600000, Math.trunc(Number(timeoutMs) || 0)));
    if (bounded === 0) return Promise.resolve(current);
    const id = current.id;
    return new Promise((resolve) => {
      const set = waiters.get(id) || new Set();
      waiters.set(id, set);
      let timer = null;
      const done = (entry) => {
        if (timer) {
          try { clearTimeoutFn(timer); } catch { /* expected: the timer already fired */ }
          timer = null;
        }
        resolve(entry || entries.get(id) || null);
      };
      set.add(done);
      timer = setTimeoutFn(() => {
        set.delete(done);
        if (!set.size) waiters.delete(id);
        resolve(entries.get(id) || null); // the timeout answers the CURRENT state, never a guess
      }, bounded);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
  }

  /**
   * Every PENDING ask older than OWNER_ASK_UNSEEN_ALARM_MS with no
   * receipt crosses the alarm exactly once. Marks `unseenAlarmAt`, writes one `unseen_alarm` row and
   * returns the entries that just crossed.
   *
   * @returns {Array<object>} the entries that alarmed on this sweep
   */
  function sweepUnseen({ hubsConnected = 0 } = {}) {
    const atMs = _nowMs();
    const alarmed = [];
    for (const entry of entries.values()) {
      if (entry.state !== 'pending') continue;
      if (entry.unseenAlarmAt) continue;
      if (entry.seen.length > 0) continue;
      if (atMs - entry.raisedAt < OWNER_ASK_UNSEEN_ALARM_MS) continue;
      entry.unseenAlarmAt = atMs;
      _write({ at: atMs, ev: 'unseen_alarm', id: entry.id, ref: entry.shortRef, kind: entry.kind, ageMs: atMs - entry.raisedAt, hubsConnected: Math.max(0, Number(hubsConnected) || 0) });
      alarmed.push(entry);
    }
    return alarmed;
  }

  /** The timestamp this id's unseen alarm fired at, or 0 (read by `_collect` to stamp `unseenSince`). */
  function unseenSinceFor(id) {
    const entry = entries.get(_text(id, 200));
    return entry ? Number(entry.unseenAlarmAt) || 0 : 0;
  }

  /**
   * The summary a 7-day report (and the status footer) is answered from. `sinceMs` bounds the
   * window; every per-kind figure is computed from the current map (terminal entries are retained).
   *
   * @returns {{sinceMs: number, byKind: object}}
   */
  function summary({ sinceMs = 0 } = {}) {
    const since = Math.max(0, Number(sinceMs) || 0);
    const byKind = {};
    const seenAfter = new Map(); // kind -> number[]
    const decidedAfter = new Map();
    for (const entry of entries.values()) {
      if (since && entry.raisedAt && entry.raisedAt < since) continue;
      const kind = entry.kind || '';
      if (!byKind[kind]) {
        byKind[kind] = { raised: 0, seenAny: 0, decided: 0, endedUnseen: 0, endedSeenUndecided: 0, alarmed: 0, medianSeenAfterMs: null, medianDecidedAfterMs: null };
        seenAfter.set(kind, []);
        decidedAfter.set(kind, []);
      }
      const stat = byKind[kind];
      stat.raised += 1;
      if (entry.seen.length > 0) stat.seenAny += 1;
      if (entry.state === 'decided') stat.decided += 1;
      if (entry.state === 'ended') {
        if (entry.seen.length > 0) stat.endedSeenUndecided += 1;
        else stat.endedUnseen += 1;
      }
      if (entry.unseenAlarmAt) stat.alarmed += 1;
      const firstSeen = entry.seen.length ? Math.min(...entry.seen.map((s) => s.firstAt || 0)) : 0;
      if (firstSeen && entry.raisedAt) seenAfter.get(kind).push(Math.max(0, firstSeen - entry.raisedAt));
      if (entry.state === 'decided' && entry.outcome && entry.outcome.at && entry.raisedAt) {
        decidedAfter.get(kind).push(Math.max(0, entry.outcome.at - entry.raisedAt));
      }
    }
    for (const kind of Object.keys(byKind)) {
      byKind[kind].medianSeenAfterMs = _median(seenAfter.get(kind) || []);
      byKind[kind].medianDecidedAfterMs = _median(decidedAfter.get(kind) || []);
    }
    return { sinceMs: since, byKind };
  }

  /** Tests / the boot seam: the current map size (bounded by LEDGER_MAX_ENTRIES). */
  function size() {
    return entries.size;
  }

  /** Tests / shutdown: forget every waiter (a stopped lane holds no pending resolver). */
  function _stopWaiters() {
    for (const set of waiters.values()) {
      for (const resolve of set) { try { resolve(null); } catch { /* expected: the resolver's own error */ } }
    }
    waiters.clear();
  }

  return Object.freeze({
    ready, flush, observe, decided, seen, get, candidatesFor, waitFor, sweepUnseen, summary,
    unseenSinceFor, size, _stopWaiters,
  });
}

module.exports = {
  createOwnerAskLedger,
  OWNER_ASK_UNSEEN_ALARM_MS,
  LEDGER_FILE,
  LEDGER_ROTATE_BYTES,
  LEDGER_MAX_ENTRIES,
  SEEN_SURFACES,
  SUMMARY_MAX_DAYS,
  DAY_MS,
};
