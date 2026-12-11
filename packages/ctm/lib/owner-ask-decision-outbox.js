'use strict';

// The
// hub's BOUNDED, IN-MEMORY decision outbox — the store-and-forward half of the decide route.
//
// WHY IT EXISTS. A hub that admitted a decision (its owner gate passed) used to DROP it when the
// target box could not be reached: the forward answered a transport 503 (or the set was already
// stale) and the owner's click vanished while the card stayed open. This module holds
// such a decision for at most `DECISION_OUTBOX_TTL_MS` and hands it back when the link proves live
// again — the MQTT QoS-1 shape this module adapts.
//
// Authority is CAPTURED, not re-derived. An entry stores the owner-assert string minted at
// CLICK time plus the decide body, and nothing else: delivery attaches that string, and the decide
// TOKEN is read fresh by the caller (`lib/owner-asks-decide.js` `_forwardToMachine`).
//
// This module makes the outbox DURABLE: when a `dataDir` is injected the queue and its settled
// history mirror to `<dataDir>/owner-ask-decision-outbox.json` (atomic write, mode 0600, hydrated once
// at construction), so a hub restart keeps a decision for the 24 h TTL instead of dropping it. With no
// `dataDir` (a bare unit test) the store is exactly the in-memory one it always was.
//
// Final outcomes. An entry LEAVES the outbox on exactly one of `OUTCOMES`, each with one
// `audit` row and one `onChange` (so every open popover updates): 2xx `delivered`; 409
// `already_decided`/`ask_expired` `settled_elsewhere`; the ask left the set or the box rebooted
// `moot`; `expiresAt` passed `expired_undelivered`; the owner cancelled it `cancelled`; any other
// status `refused`. A transport failure at delivery is `requeue` (still queued for the next trigger).
// Every settle also stays readable through `settledFor(machine)` for `DECISION_OUTBOX_SETTLED_SHOW_MS`.
//
// DI ONLY. `now`, `log`, `audit`, `onChange`, `dataDir`, `writeFileAtomic`, `readFile` and `fileMode`
// are injected — nothing here reads a clock, a store, a socket or a server global, so a unit test
// drives every rule with plain objects. Node built-ins plus the shared platform seam only.

// The owner-only file mode, through the platform seam (tools/platform-seam-lint.js pattern 6).
const { OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');
// The ONE machine-id continuity walk, so a decision taken on a card keyed to a
// PROVEN earlier id is queued under — and delivered to — the live machine. A leaf (no cycle).
const { canonicalMachineId } = require('./machine-identity-continuity');

// A decision is held for 24 h, measured from `queuedAt` — the old pending-row
// cap (lib/hub-bridge-pending.js:41 PENDING_TTL_SEC = 86400). A hub restart keeps the queue, so the
// window has to be as long as the ask it answers can live.
const DECISION_OUTBOX_TTL_MS = 86400000;
// How long a SETTLED entry stays visible in `machines[].queuedSettled`, so a
// phone that reloads reads the final line instead of losing it.
const DECISION_OUTBOX_SETTLED_SHOW_MS = 1800000;
// The settled history is bounded — a long-lived hub must not grow without limit. Only
// rows younger than DECISION_OUTBOX_SETTLED_SHOW_MS are ever served, so this cap is generous.
const DECISION_OUTBOX_SETTLED_MAX = 256;
// The receiving machine's OWN validity bound for the `x-ctm-owner-assert` value an
// entry carries. That value is a pure CLIENT LABEL (`browser:cors` / `hub:<label>`), with no timestamp
// of its own — lib/program/owner-auth.js:45-50 admits it purely on the REQUEST's non-loopback
// `machine-pool` credential, and that credential is rotated, not time-boxed
// (lib/machine-pool-rotation.js:28 ROTATION_GRACE_MS = 600000, :32 ROTATION_MAX_WINDOW_MS = 7 days).
// So the assert outlives the 24 h queue by construction, and an entry's `expiresAt` is the 24 h TTL
// (min(24 h, 7 days)). The clamp is kept explicit so a future assert with a shorter life narrows it.
const OWNER_ASSERT_MAX_VALIDITY_MS = 7 * 24 * 60 * 60 * 1000;
// At most one entry per (machine, ask id), and at most this many entries per hub — the oldest
// is evicted as `expired_undelivered`.
const DECISION_OUTBOX_MAX = 64;
// Every way an entry can leave the outbox. Exactly one is reported per settle.
const OUTCOMES = Object.freeze(['delivered', 'settled_elsewhere', 'moot', 'expired_undelivered', 'cancelled', 'refused']);
// The JSON file's shape — `{v:1, entries:[…], settled:[…]}` — beside the other data.
const DECISION_OUTBOX_FILE = 'owner-ask-decision-outbox.json';
// The grant-queue instance's OWN file,
// so a queued grant decision and a queued owner-ask decision never evict each other (the cap).
const GRANT_DECISION_OUTBOX_FILE = 'grant-decision-outbox.json';

function _text(value, max = 200) {
  return value === undefined || value === null ? '' : String(value).trim().slice(0, max);
}

function _obj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/**
 * An entry's captured owner-assert is a plain STRING for every owner-ask decision, but a GRANT
 * decision captures TWO (one per delivery leg), so the field is stored as `{card, decide}` — each ≤120
 * chars. Both shapes survive hydration, so one reader serves both instances.
 */
function _assertValue(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return { card: _text(value.card, 120), decide: _text(value.decide, 120) };
  }
  return _text(value, 120);
}

/**
 * The DEFAULT boot-scope rule — an entry is boot-scoped (moot/new_boot apply)
 * unless it is a `question:` DISMISS, which is DURABLE. Kept
 * byte-for-byte as the old inline rule so an existing caller is unchanged.
 */
function _defaultBootScoped(entry) {
  const body = _obj(entry && entry.body) || {};
  return !(_text(body.decision, 16) === 'dismiss' && _text(entry && entry.id, 200).startsWith('question:'));
}

/**
 * The owner-ask instance's boot-scope rule — the default rule PLUS "a `choose` whose
 * non-empty menu fingerprint was captured is not boot-scoped" (the box's `_decideChoice` already
 * answers `409 choice_stale` when the menu moved). Access/approval entries keep moot/new_boot.
 */
function ownerAskBootScoped(entry) {
  const body = _obj(entry && entry.body) || {};
  if (_text(body.decision, 16) === 'choose' && _text(body.fingerprint, 200)) return false;
  return _defaultBootScoped(entry);
}

/**
 * The machine key a queued decision is filed under — the id walked to its CURRENT id
 * through the ONE continuity map. A card keyed to a machine's PROVEN earlier id is queued under (and so
 * delivered to) the live id; an id with no alias, and every id before the mirror is loaded, is itself.
 * Never throws: a mirror fault leaves the raw id standing rather than filing under a fabricated machine.
 */
function _canonicalMachine(value) {
  const id = _text(value, 160);
  if (!id) return id;
  try {
    return canonicalMachineId(id) || id;
  } catch {
    // expected: a continuity-mirror fault must not mis-file a decision — the raw id stands
    return id;
  }
}

/**
 * The decision outbox.
 *
 * @param {object} [deps]
 * @param {() => number} [deps.now] the clock (ms) — read at enqueue, at each take and at requeue
 * @param {(message: string) => void} [deps.log] the reporter (one line per cap eviction)
 * @param {(row: object) => void} [deps.audit] the audit sink — ONE row per settle, shape
 *   `{kind:'decide_queued_outcome', machine, id, decision, outcome, detail, at}`
 * @param {(machine: string) => void} [deps.onChange] fired on every enqueue, settle and cancel
 * @param {string|null} [deps.dataDir] where to persist (`<dataDir>/owner-ask-decision-outbox.json`).
 *   Absent/null = memory only, so an existing unit test keeps working unchanged.
 * @param {(file: string, data: string, opts: object) => Promise<void>} [deps.writeFileAtomic] the
 *   atomic writer (lib/hub-bridge-pending.js's pattern). Absent = no persistence.
 * @param {(file: string) => Promise<string|null>} [deps.readFile] the ONE hydrate read (async, so
 *   lib/** adds no new synchronous filesystem call — bin/main-thread-lint.js). Absent = nothing to read.
 * @param {number} [deps.fileMode] the owner-only mode written on the file (0600).
 * @returns {{enqueue: Function, cancel: Function, takeDeliverable: Function, settle: Function,
 *   requeue: Function, pendingFor: Function, settledFor: Function, ready: Function, flush: Function}}
 */
function createDecisionOutbox(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const audit = typeof deps.audit === 'function' ? deps.audit : () => {};
  const onChange = typeof deps.onChange === 'function' ? deps.onChange : () => {};
  const dataDir = typeof deps.dataDir === 'string' && deps.dataDir ? deps.dataDir : null;
  const writeFileAtomic = typeof deps.writeFileAtomic === 'function' ? deps.writeFileAtomic : null;
  const readFile = typeof deps.readFile === 'function' ? deps.readFile : null;
  const fileMode = Number.isFinite(deps.fileMode) ? deps.fileMode : OWNER_FILE_MODE;
  // The durable file name (a second instance — the grant queue — keeps its own), the boot-scope
  // predicate (false → never moot/new_boot) and the ask-set check flag. The defaults are today's
  // behaviour exactly, so every existing caller and test is unchanged.
  const fileName = typeof deps.fileName === 'string' && deps.fileName ? deps.fileName : DECISION_OUTBOX_FILE;
  const bootScoped = typeof deps.bootScoped === 'function' ? deps.bootScoped : _defaultBootScoped;
  const requireInSet = deps.requireInSet !== false;
  const persistEnabled = !!(dataDir && writeFileAtomic);

  // machineInstanceId -> Map(askId -> entry). A Map (not a plain object) keeps insertion order, which
  // is what makes the cap's "oldest" deterministic among equal `queuedAt` values.
  const byMachine = new Map();
  let count = 0;
  // The settled history, newest last — `{machine,id,decision,outcome,detail,at}`.
  const settled = [];
  // The coalesced writer in flight, and the one hydrate promise (`ready()` awaits it).
  let writing = null;
  let hydrating = null;

  function _at() {
    const at = Number(now());
    return Number.isFinite(at) ? Math.floor(at) : 0;
  }

  // ---- The durable mirror ------------------------------------------------

  /** The outbox's absolute path — `<dataDir>/<fileName>` (default the owner-ask file). */
  function _filePath() {
    return `${dataDir}/${fileName}`;
  }

  /** The live queue as the file stores it (the captured assert and body ride along). */
  function _snapshotEntries() {
    const out = [];
    for (const map of byMachine.values()) {
      for (const entry of map.values()) out.push({ ...entry });
    }
    return out;
  }

  /** The settled history younger than the show window, capped oldest-first. */
  function _snapshotSettled(at) {
    const fresh = settled.filter((row) => Number(row.at) + DECISION_OUTBOX_SETTLED_SHOW_MS > at);
    return fresh.length > DECISION_OUTBOX_SETTLED_MAX ? fresh.slice(fresh.length - DECISION_OUTBOX_SETTLED_MAX) : fresh;
  }

  // A coalescing writer — at most ONE write in flight; a mutation during it sets `dirty`, so the
  // loop takes exactly one more snapshot (the newest state). NEVER rejects (a disk fault is REPORTed and
  // the queue stays live), so every synchronous caller can fire-and-forget.
  let dirty = false;
  function _persistSoon() {
    if (!persistEnabled) return;
    dirty = true;
    if (writing) return;
    writing = (async () => {
      while (dirty) {
        dirty = false;
        const payload = { v: 1, entries: _snapshotEntries(), settled: _snapshotSettled(_at()) };
        await writeFileAtomic(_filePath(), `${JSON.stringify(payload, null, 2)}\n`, { mode: fileMode });
      }
    })().catch((error) => {
      // REPORT: a persist fault must never fail the decision it describes; the queue keeps going.
      log(`[owner-asks] decision-outbox persist failed: ${(error && error.message) || error}`);
    }).finally(() => { writing = null; });
  }

  /** `flush()`/`ready()` — awaitable seams for a test (and a shutdown) to observe the write. */
  function flush() {
    return writing || Promise.resolve();
  }

  /** Hydrate ONCE from the file. Malformed rows are dropped, a corrupt file is REPORTed. */
  async function _hydrate() {
    if (!readFile) return;
    let text = null;
    try {
      text = await readFile(_filePath());
    } catch (error) {
      if (error && error.code === 'ENOENT') return; // nothing was ever persisted — a normal first boot
      log(`[owner-asks] decision-outbox hydrate failed: ${(error && error.message) || error}`);
      return;
    }
    if (text === null || text === undefined) return;
    let parsed = null;
    try {
      parsed = JSON.parse(String(text));
    } catch (error) {
      // REPORT: a corrupt file is dropped whole rather than trusted row by row
      log(`[owner-asks] decision-outbox file unreadable, starting empty: ${(error && error.message) || error}`);
      return;
    }
    const at = _at();
    const entries = _obj(parsed) && Array.isArray(parsed.entries) ? parsed.entries : [];
    for (const raw of entries) {
      const entry = _sanitizeEntry(raw);
      if (!entry) continue;
      let map = byMachine.get(entry.machine);
      if (!map) { map = new Map(); byMachine.set(entry.machine, map); }
      if (!map.has(entry.id)) { map.set(entry.id, entry); count += 1; }
    }
    const rows = _obj(parsed) && Array.isArray(parsed.settled) ? parsed.settled : [];
    for (const raw of rows) {
      const row = _sanitizeSettled(raw);
      if (row && row.at + DECISION_OUTBOX_SETTLED_SHOW_MS > at) settled.push(row);
    }
    _evictOverflow(); // a file with more entries than the cap is trimmed to the cap on the way in
    if (entries.length || rows.length) onChange('');
  }

  /** One persisted entry, or null when it is not a usable one. Pure. */
  function _sanitizeEntry(raw) {
    const row = _obj(raw);
    if (!row) return null;
    const machine = _canonicalMachine(row.machine);
    const id = _text(row.id, 200);
    const queuedAt = Number(row.queuedAt);
    if (!machine || !id || !Number.isFinite(queuedAt)) return null;
    const expiresAt = Number(row.expiresAt);
    // A hydrated entry keeps its last delivery attempt, so a hub restart does not lose
    // the "last try" line the owner was reading.
    const attempt = _obj(row.lastAttempt);
    return {
      machine,
      id,
      bootId: _text(row.bootId, 80),
      body: _obj(row.body) ? { ...row.body } : { machine, id },
      ownerAssert: _assertValue(row.ownerAssert),
      by: _text(row.by, 120),
      queuedAt,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : queuedAt + DECISION_OUTBOX_TTL_MS,
      ...(attempt && Number.isFinite(Number(attempt.at))
        ? { lastAttempt: { at: Math.floor(Number(attempt.at)), code: _text(attempt.code, 40) } }
        : {}),
    };
  }

  /** One persisted settled row, or null. Pure. */
  function _sanitizeSettled(raw) {
    const row = _obj(raw);
    if (!row) return null;
    const machine = _canonicalMachine(row.machine);
    const id = _text(row.id, 200);
    const outcome = _text(row.outcome, 40);
    const at = Number(row.at);
    if (!machine || !id || !OUTCOMES.includes(outcome) || !Number.isFinite(at)) return null;
    return { machine, id, decision: _text(row.decision, 16), outcome, detail: row.detail === undefined ? null : row.detail, at };
  }

  // Hydration starts at construction (before any request) and `ready()` is its awaitable handle.
  hydrating = _hydrate().catch((error) => {
    // REPORT: a hydrate fault leaves the queue empty rather than taking the lane down.
    log(`[owner-asks] decision-outbox hydration failed: ${(error && error.message) || error}`);
  });

  /** The ONE audit row + the ONE change signal per settle. `detail` defaults to null. */
  function _report(entry, outcome, detail) {
    const resolved = OUTCOMES.includes(outcome) ? outcome : 'refused';
    const at = _at();
    const decision = _text(_obj(entry.body) && entry.body.decision, 16);
    try {
      audit({
        kind: 'decide_queued_outcome',
        machine: _text(entry.machine, 160),
        id: _text(entry.id, 200),
        decision,
        outcome: resolved,
        detail: detail === undefined ? null : detail,
        at,
      });
    } catch (error) {
      // REPORT: the audit row is best-effort — a broken sink must never fail the store write it describes
      log(`[owner-asks] decision-outbox audit failed for ${_text(entry.id, 200)}: ${(error && error.message) || error}`);
    }
    // Keep the final line for DECISION_OUTBOX_SETTLED_SHOW_MS, then persist it.
    settled.push({ machine: _text(entry.machine, 160), id: _text(entry.id, 200), decision, outcome: resolved, detail: detail === undefined ? null : detail, at });
    if (settled.length > DECISION_OUTBOX_SETTLED_MAX * 2) settled.splice(0, settled.length - DECISION_OUTBOX_SETTLED_MAX * 2);
    _persistSoon();
    onChange(_text(entry.machine, 160));
  }

  /** Drop `entry` from its own machine map iff that map still holds THIS object. */
  function _remove(entry) {
    const map = byMachine.get(entry.machine);
    if (!map || map.get(entry.id) !== entry) return;
    map.delete(entry.id);
    count -= 1;
    if (!map.size) byMachine.delete(entry.machine);
  }

  /** An entry leaves the outbox here — removed, audited once, one change signal. */
  function settle(entry, outcome, detail) {
    if (!entry || typeof entry !== 'object') return;
    _remove(entry);
    _report(entry, outcome, detail);
  }

  /** The cap — evict the OLDEST entry (first-inserted on a tie) as `expired_undelivered`. */
  function _evictOverflow() {
    while (count > DECISION_OUTBOX_MAX) {
      let victim = null;
      for (const map of byMachine.values()) {
        for (const candidate of map.values()) {
          if (!victim || candidate.queuedAt < victim.queuedAt) victim = candidate;
        }
      }
      if (!victim) return;
      log(`[owner-asks] decision outbox full; evicted ${victim.id} for ${victim.machine} as expired_undelivered`);
      settle(victim, 'expired_undelivered', 'outbox_cap');
    }
  }

  /**
   * Hold one decision for `machine`. At most one entry per (machine, id) — the LAST enqueue
   * WINS (it replaces the earlier one wholesale, including the captured owner-assert and body).
   *
   * `ownerAssert` is a string, or a `{card, decide}` pair for a grant decision; `expiresAtCap`
   * (ms epoch, optional) clamps `expiresAt` so a queued decision never outlives the card it answers.
   * @returns {{ok: true, expiresAt: number} | {ok: false, error: string}}
   */
  function enqueue({ machine, id, bootId, body, ownerAssert, by, expiresAtCap } = {}) {
    // File the decision under the machine's CURRENT id, so a click on a card keyed to
    // a proven earlier id is delivered to the live machine (the unaliased id is unchanged).
    const machineId = _canonicalMachine(machine);
    const askId = _text(id, 200);
    if (!machineId || !askId) return { ok: false, error: 'machine_and_id_required' };
    const queuedAt = _at();
    // Never past the card the decision answers — min(24 h TTL, the caller's `expiresAtCap`).
    const cap = Number(expiresAtCap);
    const ttlBound = queuedAt + Math.min(DECISION_OUTBOX_TTL_MS, OWNER_ASSERT_MAX_VALIDITY_MS);
    const entry = {
      machine: machineId,
      id: askId,
      bootId: _text(bootId, 80),
      body: _obj(body) ? { ...body } : { machine: machineId, id: askId },
      ownerAssert: _assertValue(ownerAssert),
      by: _text(by, 120),
      queuedAt,
      // The expiry is min(24 h TTL, the captured assert's own validity). The assert outlives the
      // 24 h window (lib/program/owner-auth.js:45-50; lib/machine-pool-rotation.js:28,32), so the TTL
      // is the bound today; the clamp is explicit so a shorter-lived assert narrows it later.
      expiresAt: Number.isFinite(cap) ? Math.min(ttlBound, Math.floor(cap)) : ttlBound,
    };
    let map = byMachine.get(machineId);
    if (!map) {
      map = new Map();
      byMachine.set(machineId, map);
    }
    // Last enqueue wins: the earlier entry for the same (machine, ask id) is replaced, not stacked.
    if (map.has(askId)) {
      map.delete(askId);
      count -= 1;
    }
    map.set(askId, entry);
    count += 1;
    _evictOverflow();
    _persistSoon();
    onChange(machineId);
    return { ok: true, expiresAt: entry.expiresAt };
  }

  /** The owner's Cancel — true iff an entry was queued for (machine, id). */
  function cancel(machine, id) {
    const map = byMachine.get(_canonicalMachine(machine));
    const entry = map && map.get(_text(id, 200));
    if (!entry) return false;
    settle(entry, 'cancelled');
    return true;
  }

  /**
   * Hand back the entries that may be forwarded to `machine` right now — the live ones whose id
   * is in `askIds` and whose bootId equals the set's. The others are SETTLED HERE: an id that
   * left the set or a different bootId is `moot`, an entry past `expiresAt` is `expired_undelivered`.
   * Taken entries are REMOVED — the caller must `settle` or `requeue` each one.
   *
   * @param {string} machine
   * @param {{bootId?: string, askIds?: Set<string>}} set the machine's own live view
   * @returns {object[]}
   */
  function takeDeliverable(machine, set = {}) {
    // Read under the machine's CURRENT id, so a decision queued for a proven earlier
    // id drains when the live machine frames.
    const machineId = _canonicalMachine(machine);
    const map = byMachine.get(machineId);
    const out = [];
    if (!map) return out;
    const bootId = _text(set.bootId, 80);
    const askIds = set.askIds instanceof Set ? set.askIds : new Set(Array.isArray(set.askIds) ? set.askIds.map((id) => _text(id, 200)) : []);
    const at = _at();
    for (const entry of [...map.values()]) {
      // A DURABLE entry never moots on the
      // TTL or a new bootId. The predicate is the injected `bootScoped` (default: a `question:` DISMISS;
      // the owner-ask instance adds a fingerprinted `choose`). `requireInSet === false` skips the ask-set
      // check for an instance (the grant queue) that has no live ask set to compare against.
      const durable = !bootScoped(entry);
      // Only a `question:` DISMISS outlives the TTL (its 90-day
      // ledger window); every other entry — a fingerprinted choose, a grant — still expires at its own
      // `expiresAt`, so the hub never dials a decision past the card's expiry.
      if (_defaultBootScoped(entry) && entry.expiresAt <= at) {
        settle(entry, 'expired_undelivered', 'expired_before_delivery');
        continue;
      }
      if (requireInSet && !askIds.has(entry.id)) {
        settle(entry, 'moot', 'ask_left_set');
        continue;
      }
      if (!durable && entry.bootId !== bootId) {
        settle(entry, 'moot', 'new_boot');
        continue;
      }
      _remove(entry);
      out.push(entry);
    }
    return out;
  }

  /**
   * A transport failure at delivery puts the entry back for the next live-frame trigger.
   *
   * The failed attempt is RECORDED on the entry as `lastAttempt:{at, code}` — the plain
   * reason the queued row shows ("last try HH:MM: <reason>"), so a held answer is never silent. `code`
   * is the transport code the forward answered (`machine_unreachable`, …) or a generic one when the
   * forward threw; it is bounded and never carries the captured assert or body.
   */
  function requeue(entry, code) {
    if (!entry || typeof entry !== 'object') return;
    const machineId = _canonicalMachine(entry.machine);
    const askId = _text(entry.id, 200);
    if (!machineId || !askId) return;
    const at = _at();
    entry.lastAttempt = { at, code: _text(code, 40) || 'delivery_failed' };
    if (Number(entry.expiresAt) <= at) {
      // The outage outlasted the decision: it leaves as expired, never as a retry forever.
      _report(entry, 'expired_undelivered', 'expired_at_requeue');
      return;
    }
    let map = byMachine.get(machineId);
    if (!map) {
      map = new Map();
      byMachine.set(machineId, map);
    }
    if (map.get(askId) !== entry) {
      map.set(askId, entry);
      count += 1;
    }
    _evictOverflow();
    _persistSoon();
  }

  /**
   * The public view a hub serves — never the owner-assert, never the raw body. `ttlSec`
   * and `always` are carried so a client can render "Allow 1 h queued — applied when … is back".
   */
  function pendingFor(machine) {
    const map = byMachine.get(_canonicalMachine(machine));
    if (!map) return [];
    const out = [];
    for (const entry of map.values()) {
      const body = _obj(entry.body) || {};
      // An entry a forward already failed carries its last attempt, so the row can say
      // "last try HH:MM: <reason>". Absent on an entry never attempted (kept byte-for-byte as before).
      const attempt = _obj(entry.lastAttempt);
      out.push({
        id: entry.id,
        decision: _text(body.decision, 16),
        ttlSec: Number.isFinite(Number(body.ttlSec)) ? Number(body.ttlSec) : null,
        always: body.always === true,
        queuedAt: entry.queuedAt,
        expiresAt: entry.expiresAt,
        ...(attempt && Number.isFinite(Number(attempt.at))
          ? { lastAttempt: { at: Math.floor(Number(attempt.at)), code: _text(attempt.code, 40) } }
          : {}),
      });
    }
    return out;
  }

  /**
   * The FINAL LINES this hub still shows for `machine` — every settle younger
   * than `DECISION_OUTBOX_SETTLED_SHOW_MS`. Served as `machines[].queuedSettled` so a phone that
   * reloads reads what happened instead of losing it. Never the raw body or the captured assert.
   */
  function settledFor(machine) {
    const machineId = _canonicalMachine(machine);
    const at = _at();
    const out = [];
    for (const row of settled) {
      if (row.machine !== machineId) continue;
      if (Number(row.at) + DECISION_OUTBOX_SETTLED_SHOW_MS <= at) continue;
      out.push({ id: row.id, decision: row.decision, outcome: row.outcome, detail: row.detail === undefined ? null : row.detail, at: row.at });
    }
    return out;
  }

  return Object.freeze({
    enqueue,
    cancel,
    takeDeliverable,
    settle,
    requeue,
    pendingFor,
    // The final-line reader and the two awaitable seams a boot/test awaits.
    settledFor,
    ready: () => hydrating || Promise.resolve(),
    flush: () => flush(),
    // test/diagnostic seams
    _size: () => count,
    _settledSize: () => settled.length,
    _resetForTests: () => { byMachine.clear(); count = 0; settled.length = 0; },
  });
}

/**
 * The server boot factory the ONE caller (`bootOwnerAsks`) uses: the persisted
 * decision outbox this machine's hub holds a queued answer in — the machine's `<dataDir>`, the
 * audit writer, the hub republish hook and the real atomic writer (with its parent-dir mkdir) and
 * async reader all wired, mode 0600. Kept here, not inline in `lib/api/owner-asks.js`, so that file
 * stays inside its 1500-line cap; every fs call is ASYNC, so `lib/**` adds no synchronous filesystem
 * call (bin/main-thread-lint.js). `createDecisionOutbox` above stays the pure DI seam a unit test uses.
 *
 * @param {object} S the server state object (`S.ownerAskHub` is read lazily for the republish hook)
 * @param {object} [deps]
 * @param {(file: string, data: string, opts: object) => Promise<void>} [deps.writeFileAtomic] the atomic writer
 * @param {number} [deps.fileMode] the owner-only mode (default 0600)
 * @returns {object} a `createDecisionOutbox` instance
 */
function createDecisionOutboxForServer(S, deps = {}) {
  const atomic = typeof deps.writeFileAtomic === 'function' ? deps.writeFileAtomic : null;
  return createDecisionOutbox({
    now: () => Date.now(),
    // Each settle is ONE audit row, written through the writer the decider already uses
    // (`lib/hub-bridge-access.js` `auditOwnerAsk`); it is a no-op until the store is configured.
    audit: (row) => require('./hub-bridge-access').auditOwnerAsk(row),
    log: (message) => { try { console.warn(message); } catch { /* expected: a logging fault never breaks the queue */ } },
    // A queue change republishes through the hub's own path; read lazily (the hub is built just below).
    onChange: () => { if (S && S.ownerAskHub) S.ownerAskHub.onLocalChange(); },
    // This is the OWNER-ASK instance, so a fingerprinted `choose` is durable across a
    // reboot beside today's `question:` dismissal; every other kind keeps moot/new_boot.
    bootScoped: ownerAskBootScoped,
    dataDir: require('./data-dir').getDataDir(),
    fileMode: Number.isFinite(deps.fileMode) ? deps.fileMode : OWNER_FILE_MODE,
    writeFileAtomic: atomic
      ? async (file, data, opts) => {
        await require('node:fs/promises').mkdir(require('node:path').dirname(file), { recursive: true });
        return atomic(file, data, opts);
      }
      : null,
    readFile: (file) => require('node:fs/promises').readFile(file, 'utf8'),
  });
}

/**
 * The grant-queue outbox — the
 * SECOND decision-outbox instance, in its OWN file (`<dataDir>/grant-decision-outbox.json`) so a
 * queued grant decision and a queued owner-ask decision never evict each other. Two options differ
 * from the owner-ask instance and both are the point of this instance:
 *   * `bootScoped: () => false` — a queued grant decision is DURABLE. The box it names is restarting
 *     BY DEFINITION (that is how it got queued), so the owner-ask rule that a new bootId moots an
 *     entry would discard exactly the click this queue exists to keep. Expiry is the queue's own
 *     (`expiresAt`, capped at the card's `expires_at`/`pending_until`).
 *   * `requireInSet: false` — the grant queue has no live ask set to compare an entry against (that
 *     check is the owner-ask hub's `setOf`); the decide leg's own 409s are the real answer.
 * Every other seam (the audit sink, the atomic writer, the async reader, 0600) is the owner-ask
 * instance's, so an operator reads one audit shape and one file format.
 *
 * @param {object} S the server state object (unused today; kept for symmetry with the owner-ask factory)
 * @param {object} [deps]
 * @param {(file: string, data: string, opts: object) => Promise<void>} [deps.writeFileAtomic] the atomic writer
 * @param {number} [deps.fileMode] the owner-only mode (default 0600)
 * @returns {object} a `createDecisionOutbox` instance
 */
function createGrantDecisionOutboxForServer(S, deps = {}) {
  const atomic = typeof deps.writeFileAtomic === 'function' ? deps.writeFileAtomic : null;
  return createDecisionOutbox({
    now: () => Date.now(),
    audit: (row) => require('./hub-bridge-access').auditOwnerAsk(row),
    log: (message) => { try { console.warn(message); } catch { /* expected: a logging fault never breaks the queue */ } },
    // No hub republish hook: the queued-grant rows are served by the hub-LOCAL GET /api/programs/grants/queued
    // (lib/api/programs/grant-queue-routes.js), which the surface polls — they are not part of the owner-ask
    // merged view (`owner-asks-hub.js`), so there is nothing here for it to republish.
    onChange: () => {},
    fileName: GRANT_DECISION_OUTBOX_FILE,
    bootScoped: () => false,
    requireInSet: false,
    dataDir: require('./data-dir').getDataDir(),
    fileMode: Number.isFinite(deps.fileMode) ? deps.fileMode : OWNER_FILE_MODE,
    writeFileAtomic: atomic
      ? async (file, data, opts) => {
        await require('node:fs/promises').mkdir(require('node:path').dirname(file), { recursive: true });
        return atomic(file, data, opts);
      }
      : null,
    readFile: (file) => require('node:fs/promises').readFile(file, 'utf8'),
  });
}

module.exports = {
  DECISION_OUTBOX_TTL_MS,
  DECISION_OUTBOX_SETTLED_SHOW_MS,
  DECISION_OUTBOX_MAX,
  DECISION_OUTBOX_FILE,
  GRANT_DECISION_OUTBOX_FILE,
  OWNER_ASSERT_MAX_VALIDITY_MS,
  OUTCOMES,
  createDecisionOutbox,
  createDecisionOutboxForServer,
  createGrantDecisionOutboxForServer,
  // The two boot-scope predicates (exported for a focused probe).
  defaultBootScoped: _defaultBootScoped,
  ownerAskBootScoped,
};
