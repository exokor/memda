'use strict';

// the HUB side of the owner-ask lane — a store of one owner-ask set PER MACHINE, plus the merged inbox a
// hub serves at GET /api/owner-asks and pushes to its browsers.
//
// (authority): this module never decides anything. It keeps what each machine last said and
// merges it; the owning machine remains the only resolver.
//
// (order key). A set is replaced only when `bootId` differs or `seq` is GREATER, so a frame that
// crossed an out-of-order path cannot roll a machine back. `bootId` is random per box process start,
// so a restart always replaces (the old seq is meaningless across boots).
//
// STALENESS. When a machine's link drops its set is KEPT and marked `stale:true` ("machine
// unreachable") rather than dropped — the last known state is what the owner acts on — and the next
// snapshot clears the flag.
//
// (skew bridge). A machine running an older build sends no frames at all. For such a machine the
// hub DERIVES items from that machine's catalog rows (the row's `wait.approval.requestId`,
// `pendingGrants`, `ownerQuestions`), marked `derived:true`; the moment the machine sends its first
// frame the derived items for it disappear (the frame is the truth). This is why a hub restarted
// before its boxes is not blind.
//
// DI ONLY. Nothing here reads the clock, a db, a session map or a socket: `localSnapshot`,
// `catalogRows`, `broadcastToBrowsers`, `now` and `log` are all injected, so a unit test drives the
// whole store with plain objects.

// (Part C): the ONE continuity walk, so a card keyed to a machine's PROVEN earlier id reads the
// live machine's link/health and a decision targets the live id. A require-free-of-this-module leaf
// (lib/machine-identity-continuity.js requires only lib/env-flags + lib/instance-id-shape), so no cycle.
const { canonicalMachineId } = require('./machine-identity-continuity');

// the pure evidence-key computation a DERIVED question item
// falls back to when a legacy frame carries none. Leaf module (node:crypto only) — no DI edge.
const { questionEvidenceKey } = require('./program/owner-question-evidence');

const SESSION_LABEL_MAX = 80;
const TITLE_MAX = 160;
const DETAIL_MAX = 400;
// A DERIVED question follows the same rule as
// lib/owner-asks.js#questionAsks — title = the ask (or, legacy, how_to_answer), never cut, with the
// full question behind "Details". Only question rows use these; every other derived kind keeps
// TITLE_MAX/DETAIL_MAX.
const QUESTION_TITLE_MAX = 300;
const QUESTION_DETAIL_MAX = 1000;

function _text(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** (Part C): the id as the ONE continuity walk resolves it — a machine's PROVEN earlier id maps
 * to its current id; an id with no alias (and every id before the mirror is loaded) maps to itself, so
 * an unaliased machine reads exactly as before. Never throws: a mirror fault leaves the raw id standing
 * rather than fabricating a machine.
 */
function _canonical(machine) {
  const id = _text(machine);
  if (!id) return id;
  try {
    return canonicalMachineId(id) || id;
  } catch {
    // expected: a continuity-mirror fault must not mis-name a machine — the raw id stands
    return id;
  }
}


// Module scope (not inside createOwnerAskHub): the function-size ratchet counts the hub's own lines.
/** owner-tier list: a question the owner must answer. `access`, `grant`, `question`, `choice` and
 * `permission` and `machine_join` (a box asking to join the pool, with Approve/Deny) always are;
 * an `approval` only when it actually offers Allow/Deny (an open-only approval — e.g. a derived row off an
 * older box — is not actionable and does not wake the phone).
 */
function _isOwnerTier(ask) {
  const kind = _text(ask && ask.kind);
  // a `permission`
  // ask is always owner-tier — it is always actionable (open/check/dismiss) and it is the one ask a
  // remote hub can never resolve for the owner (a person must switch it on in System Settings).
  if (kind === 'access' || kind === 'grant' || kind === 'question' || kind === 'choice' || kind === 'permission' || kind === 'machine_join') return true;
  if (kind === 'approval') {
    const actions = Array.isArray(ask.actions) ? ask.actions : [];
    return actions.includes('allow') || actions.includes('deny');
  }
  return false;
}


function _bounded(value, max) {
  return _text(value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function _ms(value) {
  const at = Number(value);
  return Number.isFinite(at) && at > 0 ? Math.floor(at) : 0;
}

function _expiresAt(value) {
  const at = _ms(value);
  return at > 0 ? at : null;
}

/** the `push` field a machine row carries, taken from that machine's OWN frame (or the local
 * snapshot). `{subscriptions:N}` when the frame carried one, else `undefined` — a machine whose build
 * predates the field reports nothing rather than a fabricated 0.
 */
function _pushRow(value) {
  if (!value || typeof value !== 'object') return undefined;
  const count = Number(value.subscriptions);
  return Number.isFinite(count) ? { subscriptions: Math.max(0, Math.floor(count)) } : undefined;
}

/** The machine-row spread for that value: `{push:{subscriptions:N}}` when there IS a readable count, and
 * `{}` when there is not — so a row for a machine whose build predates the field is key-for-key what it
 * was before (no `push: undefined` hole; "machines fully described" stays true).
 */
function _pushField(value) {
  const push = _pushRow(value);
  return push ? { push } : {};
}

function _key(asks) {
  return JSON.stringify(asks.map((ask) => [ask.machine, ask.id, ask.kind, ask.createdAt]));
}

/** an `access` ask is OPEN only while its holder's own `expiresAt` is still in the
 * future — the holder prunes a row 30 min after its last activity, and a hub still holding the frame it
 * sent before that prune must not offer it (the ask is gone; a tap could only answer `ask_expired`).
 * Every other ask, and an ask with no positive `expiresAt` (a holder whose build predates the rider),
 * is untouched, so this drops nothing it did not come here for. Pure; `at` is the hub's own clock.
 */
function _askStillOpen(ask, at) {
  if (!ask || ask.kind !== 'access') return true;
  const expiresAt = Number(ask.expiresAt);
  return !(expiresAt > 0 && expiresAt < at);
}

/** the ONE reach verdict for a machine
 * row, computed on the hub, in this order of precedence —
 * live      the control link is not stale. A machine whose frames are arriving is LIVE, whatever a
 *             direct-dial probe says: this is first-hand evidence and beats any probe (K8s' rule).
 *   Offline   the link is stale AND the registry health is a KNOWN non-`reachable` value.
 *   Link_down the link is stale and the health is `reachable` or unknown (empty — no verdict at all).
 * `isStale` itself is UNCHANGED (a machine this hub never heard a frame from is not "stale" to it —
 * so the verdict reads `hasSet` too, but the two cases are NOT the same:
 * * a set that EXISTS and is not stale ⇒ `live`; stale ⇒ `offline` on a known non-`reachable`
 *     health, else `link_down` — the link carried frames once and has gone quiet.
 *   * NO set at all ⇒ the link never carried anything, so the registry health is the ONLY evidence:
 *     `reachable` ⇒ `live` (a fresh probe beats the silence), a KNOWN non-reachable health ⇒ `offline`,
 *     and no reading at all ⇒ `link_down`. (Before this rule an absent set was read as stale, so a
 * machine that was merely never framed could never be `live` — case 4.)
 * This machine is always live to itself. Pure — every reader is injected.
 * The label and the decision gate both read this one verdict (`notDeliverableNow` is
 * `reachVerdict(...) !== 'live'`), so a live control link can never paint a box offline, or hold an
 * answer that its own frames would carry.
 * @param {object} args
 * @param {string} [args.machine] the machine instance id under test
 * @param {string} [args.self] this hub's own instance id (always `live` to itself)
 * @param {(machine: string) => boolean} [args.isStale] the control-link stale test (a set that EXISTS)
 * @param {(machine: string) => boolean} [args.hasSet] whether a set exists at all (absent ⇒ health-only)
 * @param {(machine: string) => string} [args.healthOf] the registry verdict ('' = unknown)
 * @returns {'live'|'link_down'|'offline'}
 */
function reachVerdict({ machine, self, isStale, hasSet, healthOf }) {
  // (Part C): walk the machine (and this hub's own id) to their CURRENT ids first, so a card
  // keyed to a proven earlier id reads the live machine's link and health. No alias ⇒ the id itself.
  const m = _canonical(machine);
  const s = _canonical(self);
  if (m && m === s) return 'live';
  const has = typeof hasSet === 'function' ? hasSet(m) === true : true;
  const health = typeof healthOf === 'function' ? healthOf(m) : '';
  if (!has) {
    // No set was ever framed here: a `reachable` probe is the only thing left that says LIVE, a known
    // non-reachable reading says offline, and silence says link_down (nothing carried, nothing probed).
    if (health === 'reachable') return 'live';
    return health ? 'offline' : 'link_down';
  }
  // A set to read: its staleness decides, then the health breaks the stale tie.
  const stale = typeof isStale === 'function' ? isStale(m) === true : true;
  if (!stale) return 'live';
  return (health && health !== 'reachable') ? 'offline' : 'link_down';
}

/** The per-machine store + merged view.
 * @param {object} deps
 * @param {() => string} [deps.selfInstanceId] this hub's own instance id (never derived)
 * @param {() => object|null} [deps.localSnapshot] this machine's own frame (lib/owner-asks.js
 *   `snapshot()`), or null when the lane is off here
 * @param {() => object[]} [deps.catalogRows] every session row this hub knows, each carrying
 *   `machine`/`machineName` (lib/remote-machine-catalog.js `remoteRows()`/`mergeSessionRows()`)
 * @param {(frame: object) => void} [deps.broadcastToBrowsers] the browser fan-out
 * @param {(item: object, reason: 'new'|'unseen') => void} [deps.notifyOwnerAskEvent] the
 *   phone-push sink for an OWNER-TIER item id this process has not pushed before — reason `'new'` for a
 *   new item, `'unseen'` when a merged item first gains `unseenSince` (lib/api/owner-asks.js wires the
 *   dispatcher). Deduped here by (reason, id), and the dispatcher's own `stateKey` dedupes per machine.
 * @param {(machine: string) => object[]} [deps.queuedFor] the decisions this hub is still
 *   holding for `machine` (lib/owner-ask-decision-outbox.js `pendingFor`). When wired, every machine
 *   entry of `merged()` carries `queued:[…]`, so a queue change alone is a real merged change (one
 *   `owner-asks-merged` push) and `GET /api/owner-asks` renders the queued rows. Not wired = today.
 * @param {(machine: string) => object[]} [deps.queuedSettledFor] the FINAL lines this hub
 *   still shows for `machine` (lib/owner-ask-decision-outbox.js `settledFor`). Wired with `queuedFor`,
 *   so `merged().machines[i].queuedSettled` renders each settle once. Not wired = today.
 * @param {() => Array<[string, string]>} [deps.machineHealthList] `[[instanceId, health], …]`
 *   from the SAME machine registry the Machines list reads (lib/machine-registry/parts/01-probe-agent.js
 *   `listMachines`). SEEDED ONCE at construction — boot, never inside a request — because `listMachines`
 *   reads the main DB synchronously. Absent = this hub has no health verdict and `merged()` carries no
 * `health` key (exactly the shape).
 * @param {(listener: (event: object) => void) => (() => void)} [deps.onHealthTransition]
 *   subscribe to the registry's `{instanceId, from, to, cause, at}` transitions, so a machine that goes
 *   unreachable flips the card without a new timer. Absent = health never updates after the seed.
 * @param {() => number} [deps.now] the frame's `at` clock
 * @param {(message: string) => void} [deps.log] the reporter
 */
/** The registry-health reader the inbox's offline verdict comes from — the SAME
 * `health` the Machines list shows, so the card and the list can never disagree.
 * `healthById` is seeded ONCE from `machineHealthList()` at construction (boot time — `listMachines`
 * reads the main DB synchronously, so it must never run inside a GET request), then kept current by
 * the registry's own `onHealthTransition`. No probe, no timer, no hub-local verdict. Extracted to
 * module scope so `createOwnerAskHub` stays inside its 200-own-line budget.
 * @param {object} deps
 * @param {(() => Array<[string, string]>)|null} deps.machineHealthList `[[instanceId, health], …]`, boot only
 * @param {((listener: (event: object) => void) => (() => void))|null} deps.onHealthTransition the registry fan-out
 * @param {() => string} deps.self this machine's instance id (never offline to itself)
 * @param {(machine: string) => boolean} deps.isStale the control-link stale test (a set that EXISTS)
 * @param {(machine: string) => boolean} deps.hasSet whether a set exists at all (absent counts as
 *   stale in the reach verdict, so an absent set with a known non-reachable health reads `offline`)
 * @param {() => void} deps.onChange fired when a transition moves the verdict (republishes)
 * @param {(message: string) => void} deps.log the reporter
 */
function _createHealthReader({ machineHealthList, onHealthTransition, self, isStale, hasSet, onChange, log }) {
  const healthById = new Map();
  const wired = typeof machineHealthList === 'function';
  let seeded = false;
  let unsubscribe = null;

  /** seed once from the registry list — boot only, never in a request zone. */
  function seed() {
    if (seeded || !wired) return;
    seeded = true;
    try {
      const rows = machineHealthList();
      for (const row of (Array.isArray(rows) ? rows : [])) {
        // Accept either `[instanceId, health]` pairs or `{instanceId, health}` objects.
        const id = _canonical(Array.isArray(row) ? row[0] : row && (row.instanceId || row.instance_id));
        const health = _text(Array.isArray(row) ? row[1] : row && row.health);
        if (id) healthById.set(id, health);
      }
    } catch (error) {
      // REPORT: a missing registry leaves the hub with no verdict ('' = unknown), never a crash.
      log(`[owner-asks] machine health seed failed: ${(error && error.message) || error}`);
    }
  }

  /** the one place a registry transition is applied — set the value, republish if moved. */
  function apply(instanceId, to) {
    const id = _canonical(instanceId);
    if (!id) return;
    const health = _text(to);
    if (healthById.get(id) === health) return;
    healthById.set(id, health);
    onChange(); // deduped by the merged key: a machine with no row publishes nothing
  }

  // subscribe at construction so a later sweep flips the card. The unsubscribe is kept (and
  // released on `reset`) so a re-created hub in one process does not stack listeners.
  if (typeof onHealthTransition === 'function') {
    try {
      const stop = onHealthTransition((event) => {
        if (event && typeof event === 'object') apply(event.instanceId, event.to);
      });
      unsubscribe = typeof stop === 'function' ? stop : null;
    } catch (error) {
      // REPORT: a registry that refuses a subscriber leaves the boot seed as the only verdict.
      log(`[owner-asks] machine health subscription failed: ${(error && error.message) || error}`);
    }
  }

  /** the registry's verdict for `machine` — '' when the registry does not know it.
   * (Part C): the id is walked to its current id first, so a card keyed to a proven earlier id
   * reads the live machine's verdict. No alias ⇒ the id itself (unchanged). */
  function healthOf(machine) {
    return healthById.get(_canonical(machine)) || '';
  }

  /** this machine's reach for the one verdict — `live` while its control link is
   * not stale, else `offline` when the registry names a KNOWN non-`reachable` health, else
   * `link_down`. This machine is always `live` to itself. Read by `notDeliverableNow` (the decision
   * gate) and `field` (the machine row the client's label reads).
   */
  function reachOf(machine) {
    // (Part C): walk both ids to their current ids (reachVerdict does too — idempotent).
    return reachVerdict({ machine: _canonical(machine), self: _canonical(self()), isStale, hasSet, healthOf });
  }

  /** is a decision for `machine` NOT deliverable right now? Exactly
   * `reachVerdict(...) !== 'live'`: a LIVE control link always dials (its frames carry the answer),
   * whatever a direct-dial probe says. Read by the decide route's queue instead of the link-only
   * `isStale`, so a live box is never held and a genuinely unreachable one still queues.
   */
  function notDeliverableNow(machine) {
    // (Part C): the current id decides — a card keyed to a proven earlier id is deliverable to
    // the live machine exactly as one keyed by the current id (and an unaliased id is unchanged).
    const id = _canonical(machine);
    // A machine that NEVER framed here and has NO registry reading carries no evidence of trouble, and a
    // held answer for it could never drain (delivery fires on a frame from a set that exists). Dial it:
    // a transport 503 still queues through the decide route's (b). The LABEL keeps `link_down`.
    if (id && typeof hasSet === 'function' && hasSet(id) !== true && !healthOf(id)) return false;
    return reachOf(machine) !== 'live';
  }

  /** the `reach` (always) and `health` (only when a reader is wired) fields for a machine
   * row. `health` is kept so the Machines-list parity readers still see the registry's dial verdict.
   * (Part C): read through the current id, so a card for a proven earlier id paints the live
   * machine's reach and health.
   */
  function field(machine) {
    const id = _canonical(machine);
    const reach = reachOf(id);
    return wired ? { health: healthOf(id), reach } : { reach };
  }

  /** release the subscription and forget the seed (a test re-creating the hub in one process). */
  function reset() {
    healthById.clear();
    seeded = false;
    if (typeof unsubscribe === 'function') {
      try { unsubscribe(); } catch { /* expected: an already-removed listener */ }
    }
    unsubscribe = null;
  }

  return { seed, apply, healthOf, reachOf, notDeliverableNow, field, reset };
}

/** the seen-set key
 * for one push. A `permission` id carries no machine, so two boxes sharing a notarized binary's
 * identity fingerprint report the SAME id — keying on the id alone would suppress the second box on
 * the hub. Every permission key therefore carries `machine/id`; every other kind keeps its exact
 * `reason:id` key (unchanged).
 */
function _pushSeenKey(reason, ask) {
  const id = _text(ask.id);
  return _text(ask.kind) === 'permission' ? `${reason}:${_text(ask.machine)}/${id}` : `${reason}:${id}`;
}

/** the machine-row spread for its QUIET NOTES (a row the owner declined on that Mac). The
 * box's own frame carries them (the same way it carries `push`), and the optional `permissionNotesFor`
 * reader covers a machine whose frame predates the field. Entries are deduped by `machine/rowId`; with
 * none the spread is `{}`, so a row from a build without the field is key-for-key what it was before
 * (never a `permissionNotes: []` hole). At module scope so `createOwnerAskHub` stays inside its
 * 200-own-line budget (the same reason `_createHealthReader` lives here).
 * @param {object} deps
 * @param {((machine: string) => Array<object>)|null} deps.permissionNotesFor the per-machine note reader
 * @param {(message: string) => void} deps.log the reporter
 * @returns {(machine: string, frameNotes?: Array<object>) => object}
 */
function _createNotesField({ permissionNotesFor, log }) {
  return function notesField(machine, frameNotes) {
    const fromFrame = Array.isArray(frameNotes) ? frameNotes : [];
    let fromReader = [];
    if (typeof permissionNotesFor === 'function') {
      try {
        const read = permissionNotesFor(machine);
        if (Array.isArray(read)) fromReader = read;
      } catch (error) {
        // REPORT: a broken reader leaves the row note-free, never a broken merged()/publish.
        log(`[owner-asks] permission notes read failed: ${(error && error.message) || error}`);
      }
    }
    const seen = new Set();
    const out = [];
    for (const note of [...fromFrame, ...fromReader]) {
      if (!note || typeof note !== 'object') continue;
      const key = `${_text(note.machine)}|${_text(note.rowId)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(note);
    }
    return out.length ? { permissionNotes: out } : {};
  };
}

function createOwnerAskHub(deps = {}) {
  const {
    selfInstanceId = () => '',
    localSnapshot = () => null,
    catalogRows = () => [],
    broadcastToBrowsers = () => {},
    notifyOwnerAskEvent = () => {},
    queuedFor = null,
    queuedSettledFor = null,
    machineHealthList = null,
    onHealthTransition = null,
    // the optional per-machine quiet-note reader (`_createNotesField` holds the rest).
    permissionNotesFor = null,
    // the hub's durable dismissal ledger reader. A card whose
    // (id, evidenceKey) is in the ledger is never served — local, framed, stale OR derived. Absent =
    // no filter (a bare unit test keeps today's output exactly).
    isDismissed = null,
    now = Date.now,
    log = (message) => console.warn(message),
  } = deps;

  // machineInstanceId -> { machine, machineName, bootId, seq, stale, asks, truncated }
  const sets = new Map();
  const logged = new Set();
  // The last BROADCAST merged payload (machines + asks, never `at`), so an unchanged recompute is
  // silent and a real change is exactly one frame.
  let lastBroadcastKey = null;
  // access item ids this process has already pushed, bounded so a long-lived hub cannot
  // grow without limit (the oldest id is evicted past the cap). `accessSeeded` marks the one scan
  // that only FILLS the set — see `_scanAccessAsks`.
  const ACCESS_SEEN_MAX = 1000;
  const ACCESS_FRESH_MS = 10 * 60 * 1000; // remote-access-one-authority push only asks raised this recently
  const accessSeen = new Set();
  let accessSeeded = false;

  function _logOnce(key, message) {
    if (logged.has(key)) return;
    logged.add(key);
    // REPORT: a foreign/duplicate frame is a peer bug, not this hub's fault — reported once per key
    // and then dropped silently rather than on every snapshot tick.
    log(message);
  }

  const _notesField = _createNotesField({ permissionNotesFor, log });

  function _self() {
    return _text(selfInstanceId());
  }

  // ---- replace rule ------------------------------------------------------------------

  /**
   * A snapshot arrived from `machineInstanceId`. Replaces that machine's set iff the frame is newer
   * for the same boot, or names a different boot entirely. Returns whether the set changed.
   */
  function noteFrame(machineInstanceId, frame) {
    if (!frame || typeof frame !== 'object') return false;
    const linkMachine = _text(machineInstanceId);
    const frameMachine = _text(frame.machine);
    // only a PEER-AUTHENTICATED control link reaches here (lib/remote-machine-link.js routes
    // it), and the frame still has to name the machine that link dials — otherwise a compromised or
    // buggy box could write another machine's row.
    if (!frameMachine || frameMachine !== linkMachine) {
      _logOnce(`foreign:${linkMachine}:${frameMachine}`,
        `[owner-asks] ignoring frame: machine=${frameMachine || '(none)'} on link ${linkMachine}`);
      return false;
    }
    const bootId = _text(frame.bootId);
    const seq = Number(frame.seq);
    if (!Number.isFinite(seq) || seq < 0) {
      _logOnce(`badseq:${linkMachine}`, `[owner-asks] ignoring frame: machine=${linkMachine} has no usable seq`);
      return false;
    }
    const existing = sets.get(linkMachine);
    // same boot and a LOWER seq is an out-of-order snapshot — dropped.
    if (existing && existing.bootId === bootId && seq < existing.seq) return false;
    // same boot, EQUAL seq is the producer re-sending its
    // unchanged set — on a reopened link (`sendTo`, lib/owner-asks.js "unchanged seq — (b)") or the
    // 30 s keepalive. It proves the link is live again, so it clears `stale` (dropping it left the
    // machine "unreachable" with dead buttons until its set happened to change). The CONTENT is never
    // replaced at an equal seq (a duplicate must not roll the set), but each kept ask takes the
    // decide token the frame carries for it — minted for the NEW connection; the old
    // connection's token died with it.
    if (existing && existing.bootId === bootId && seq === existing.seq) {
      const wasStale = existing.stale === true;
      existing.stale = false;
      existing.push = _pushRow(frame.push); // an equal-seq frame still refreshes the count
      existing.permissionNotes = Array.isArray(frame.permissionNotes) ? frame.permissionNotes : [];
      _adoptDecideTokens(existing, frame.asks);
      if (wasStale) _publish();
      return wasStale;
    }
    sets.set(linkMachine, {
      machine: linkMachine,
      machineName: _text(frame.machineName),
      bootId,
      seq,
      stale: false,
      push: _pushRow(frame.push),
      permissionNotes: Array.isArray(frame.permissionNotes) ? frame.permissionNotes : [],
      asks: Array.isArray(frame.asks) ? frame.asks : [],
      truncated: frame.truncated === true,
    });
    _publish();
    return true;
  }

  /** copy each frame ask's decide token onto the kept ask with the same id (content untouched). */
  function _adoptDecideTokens(existing, frameAsks) {
    if (!Array.isArray(frameAsks) || !Array.isArray(existing.asks)) return;
    const tokens = new Map();
    for (const a of frameAsks) {
      if (a && typeof a === 'object' && a.decideToken !== undefined) tokens.set(_text(a.id), a.decideToken);
    }
    if (tokens.size === 0) return;
    existing.asks = existing.asks.map((a) => (a && tokens.has(_text(a.id)) ? { ...a, decideToken: tokens.get(_text(a.id)) } : a));
  }

  /** the machine's link is gone — keep its items, mark them stale. */
  function noteLinkDown(machineInstanceId) {
    const machine = _text(machineInstanceId);
    const existing = sets.get(machine);
    if (!existing || existing.stale) return false;
    existing.stale = true;
    _publish();
    return true;
  }

  // ---- the skew bridge --------------------------------------------------------------

  /** One derived approval item from a catalog row's `wait.approval` (row shape: server/parts/44-session-payload.js). */
  function _derivedApproval(row, machine, machineName) {
    const wait = row && row.wait && typeof row.wait === 'object' ? row.wait : null;
    const approval = wait && wait.approval && typeof wait.approval === 'object' ? wait.approval : null;
    const approvalId = _text(approval && approval.requestId).trim();
    if (!approvalId) return null;
    const respond = approval.respond && typeof approval.respond === 'object' ? approval.respond : null;
    const actionable = !!(respond && respond.approve === true);
    const sessionId = _text(row.id || row.sessionId);
    return {
      id: `approval:${approvalId}`,
      kind: 'approval',
      machine,
      machineName,
      sessionId,
      sessionLabel: _bounded(row.name || row.label || row.title || sessionId, SESSION_LABEL_MAX),
      title: _bounded(approval.description || wait.label || 'Approval required', TITLE_MAX),
      detail: _bounded(approval.command || approval.reason || '', DETAIL_MAX),
      createdAt: _ms(wait.at),
      expiresAt: _expiresAt(approval.expiresAt),
      actions: actionable ? ['allow', 'deny', 'open'] : ['open'],
      ref: { approvalId, attentionKind: _text(approval.kind) },
      derived: true,
    };
  }

  function _derivedGrants(row, machine, machineName) {
    const rows = Array.isArray(row && row.pendingGrants) ? row.pendingGrants : [];
    const sessionId = _text(row.id || row.sessionId);
    return rows.map((grant) => {
      const grantId = _text(grant && grant.id);
      if (!grantId) return null;
      const target = grant.target && typeof grant.target === 'object' ? grant.target : {};
      return {
        id: `grant:${grantId}`,
        kind: 'grant',
        machine,
        machineName,
        sessionId,
        sessionLabel: _bounded(row.name || row.label || row.title || sessionId, SESSION_LABEL_MAX),
        title: _bounded(`${_text(grant.action) || 'grant'} grant`, TITLE_MAX),
        detail: _bounded(Object.entries(target).map(([key, value]) => `${key}=${_text(value)}`).join(' '), DETAIL_MAX),
        createdAt: _ms(Date.parse(_text(grant.created_at))),
        expiresAt: _expiresAt(Date.parse(_text(grant.expires_at))),
        actions: ['open'],
        ref: { grantId },
        derived: true,
      };
    }).filter(Boolean);
  }

  function _derivedQuestions(row, machine, machineName) {
    const rows = Array.isArray(row && row.ownerQuestions) ? row.ownerQuestions : [];
    const sessionId = _text(row.id || row.sessionId);
    return rows.map((question) => {
      const questionId = _text(question && question.id);
      if (!questionId) return null;
      const ask = _text(question && question.ask).trim();
      const howToAnswer = _text(question && question.how_to_answer).trim();
      return {
        id: `question:${questionId}`,
        kind: 'question',
        machine,
        machineName,
        sessionId,
        sessionLabel: _bounded(row.name || row.label || row.title || sessionId, SESSION_LABEL_MAX),
        title: _bounded(ask || howToAnswer || (question && question.question) || 'Owner question', QUESTION_TITLE_MAX),
        detail: _bounded(question && question.question, QUESTION_DETAIL_MAX),
        howToAnswer: ask ? _bounded(howToAnswer, QUESTION_TITLE_MAX) : '',
        createdAt: _ms(question.asked_at_ms),
        expiresAt: null,
        actions: ['open'],
        ref: { questionId },
        // the derived item carries the SAME evidence key as the
        // local one. It rides the frame; a build that framed none gets it computed here from
        // the same covered fields (no facts column in a legacy frame → '').
        evidenceKey: _text(question && question.evidenceKey) || questionEvidenceKey({
          question: question && question.question, ask: question && question.ask, options: question && question.options,
        }),
        derived: true,
      };
    }).filter(Boolean);
  }

  /** Machines this hub knows from its catalog but has NEVER heard a frame from. */
  function _derivedMachines() {
    const out = new Map(); // machineId -> { machine, machineName, rows }
    const self = _self();
    // `catalogRows()` is a full `remoteRows()` build. The old `Array.isArray(catalogRows())
    // ? catalogRows() : []` evaluated it TWICE per `merged()`; evaluate it once into a local.
    const rows = catalogRows();
    for (const row of Array.isArray(rows) ? rows : []) {
      const machine = _text(row && row.machine);
      if (!machine || machine === self) continue; // this machine's own truth is localSnapshot()
      if (sets.has(machine)) continue; // it has framed: the frame is the truth, derived items vanish
      const entry = out.get(machine) || { machine, machineName: _text(row && row.machineName), rows: [] };
      if (!entry.machineName && row && row.machineName) entry.machineName = _text(row.machineName);
      entry.rows.push(row);
      out.set(machine, entry);
    }
    return [...out.values()];
  }

  // ---- merged ------------------------------------------------------------------------------

  /** the token a box minted for the
   * uplink connection it framed over is kept SERVER-SIDE on the stored item and NEVER served — not in
   * `merged()` (the hub's `GET /api/owner-asks`), not in an `owner-asks-merged` frame, not in a log
   * line. `decideTokenFor` is the one reader, and only the decide forward calls it.
   */
  function _publicAsk(ask) {
    if (!ask || typeof ask !== 'object' || ask.decideToken === undefined) return ask;
    const { decideToken, ...rest } = ask;
    void decideToken;
    return rest;
  }

  /** the OPTIONAL MDM annotator.
   * When boot wires one (`S.ownerAskHub.setMdmAnnotator((m, i) => sync.annotate(m, i))`), every merged
   * `permission` item gains `mdm = { state, profileUrl? }`; with no annotator the view is byte-for-byte
   * today's. The item is copied, never mutated, so the stored frame is untouched.
   */
  let mdmAnnotator = null;
  function setMdmAnnotator(fn) {
    mdmAnnotator = typeof fn === 'function' ? fn : null;
  }
  function _annotate(ask) {
    if (typeof mdmAnnotator !== 'function') return ask;
    if (!ask || typeof ask !== 'object' || _text(ask.kind) !== 'permission') return ask;
    let mdm = null;
    try {
      mdm = mdmAnnotator(_text(ask.machine), ask);
    } catch (err) {
      // REPORT: a broken annotator leaves the item unannotated, never a broken merged()/publish.
      log(`[owner-asks] mdm annotate failed: ${(err && err.message) || err}`);
      mdm = null;
    }
    return mdm && typeof mdm === 'object' ? { ...ask, mdm } : ask;
  }

  /** the decisions this hub still holds for `machine`, or nothing at all when no outbox
   * is wired — an unwired hub's machine entries keep their exact shape.
   */
  function _queueField(machine) {
    const out = {};
    if (typeof queuedFor === 'function') out.queued = queuedFor(machine);
    if (typeof queuedSettledFor === 'function') out.queuedSettled = queuedSettledFor(machine);
    return out;
  }

  // ---- the registry health the Machines list shows --------------------------
  // The reader is `_createHealthReader` at module scope (for this function's 200-own-line budget):
  // seeded ONCE here at construction (boot — never inside a GET), kept current by the registry's own
  // `onHealthTransition`, and read back through `merged()` and `notDeliverableNow`. No probe, no timer.
  const health = _createHealthReader({
    machineHealthList, onHealthTransition, self: _self, isStale, hasSet: (machine) => sets.has(_text(machine)), onChange: _publish, log,
  });

  function _localEntry() {
    const frame = localSnapshot();
    if (!frame || typeof frame !== 'object') return null;
    const machine = _text(frame.machine) || _self();
    return {
      entry: {
        machine,
        machineName: _text(frame.machineName),
        stale: false,
        derived: false,
        bootId: _text(frame.bootId),
        seq: Number(frame.seq) || 0,
        // this machine's own phone-push subscription count, read fresh from its snapshot
        // (the field is ABSENT, never `undefined`, when its frame carried none).
        ..._pushField(frame.push),
        ..._queueField(machine),
        ..._notesField(machine, frame.permissionNotes),
        // this machine's own registry health (it is never offline to itself).
        ...health.field(machine),
      },
      asks: Array.isArray(frame.asks) ? frame.asks : [],
    };
  }

  /** this machine's own snapshot + every remote set + derived items, oldest first. */
  function merged() {
    const machines = [];
    const asks = [];
    const at = Number(now()) || 0;
    const live = (ask) => _askStillOpen(ask, at); // a closed access ask is not offered
    const local = _localEntry();
    if (local) {
      machines.push(local.entry);
      // a served ask never carries a decide token. A closed one is not listed at all.
      // a permission item gains its `mdm` annotation when an annotator is set.
      asks.push(...local.asks.map(_publicAsk).filter(live).map(_annotate));
    }
    for (const set of sets.values()) {
      machines.push({
        machine: set.machine,
        machineName: set.machineName,
        stale: set.stale === true,
        derived: false,
        bootId: set.bootId,
        seq: set.seq,
        // the count that machine's own frame carried (the field is absent when its build
        // predates it, or when the count was unreadable — never a fabricated 0).
        ..._pushField(set.push),
        ..._queueField(set.machine),
        ..._notesField(set.machine, set.permissionNotes),
        // the registry's verdict for this machine (the SAME value the Machines list shows).
        ...health.field(set.machine),
      });
      asks.push(...set.asks.map(_publicAsk).filter(live).map(_annotate)); // also from a STALE set
    }
    for (const derived of _derivedMachines()) {
      const items = [];
      for (const row of derived.rows) {
        const approval = _derivedApproval(row, derived.machine, derived.machineName);
        if (approval) items.push(approval);
        items.push(..._derivedGrants(row, derived.machine, derived.machineName));
        items.push(..._derivedQuestions(row, derived.machine, derived.machineName));
      }
      if (!items.length) continue; // a machine with nothing pending needs no derived row at all
      machines.push({
        machine: derived.machine,
        machineName: derived.machineName,
        stale: false,
        derived: true,
        bootId: '',
        seq: 0,
        ..._queueField(derived.machine),
        ..._notesField(derived.machine),
        ...health.field(derived.machine),
      });
      asks.push(...items);
    }
    machines.sort((a, b) => (a.machine < b.machine ? -1 : a.machine > b.machine ? 1 : 0));
    // the durable dismissal ledger filters EVERY source — local, framed, stale and
    // derived — so a card the owner dismissed on this hub is never served, whatever set it came from.
    const visible = typeof isDismissed === 'function' ? asks.filter((ask) => !isDismissed(ask)) : asks;
    visible.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { at, machines, asks: visible };
  }

  // ---- the phone push ------------------------------------------------------------------

  function _markPushSeen(key) {
    accessSeen.add(key);
    while (accessSeen.size > ACCESS_SEEN_MAX) accessSeen.delete(accessSeen.values().next().value);
  }

  /** + the phone-push sink.
   * Exactly one `notifyOwnerAskEvent(item, 'new')` for each OWNER-TIER item id this process has not
   * pushed before, whichever way the merged view changed (a member frame, a local change, a catalog
   * republish — all arrive through `_publish`); and exactly one `notifyOwnerAskEvent(item, 'unseen')`
   * when a merged item first gains `unseenSince` (alarm, relayed by the hub because the owner's
   * phone is usually paired with the hub, not with the box that owns the ask — the box's own push
   * reaches nobody).
   * The FIRST scan only SEEDS the seen-set from the merged view as it stands — this hub's own pending
   * asks, plus anything a frame delivered before the first change. Without that, every hub restart
   * would re-push each ask already open on the box (the restart storm rules out).
   * Never throws: the push is best-effort, so a broken sink is REPORTed once per key and the merge goes
   * on. The key is marked BEFORE the call, so a throwing sink is still "exactly once".
   */
  function _scanOwnerAsks(view) {
    const ownerTier = view.asks.filter((ask) => ask && _isOwnerTier(ask) && _text(ask.id));
    const unseen = view.asks.filter((ask) => ask && _text(ask.id) && Number(ask.unseenSince) > 0);
    if (!accessSeeded) {
      accessSeeded = true;
      for (const ask of ownerTier) _markPushSeen(_pushSeenKey('new', ask));
      for (const ask of unseen) _markPushSeen(_pushSeenKey('unseen', ask));
      return;
    }
    const freshAfter = (Number(now()) || 0) - ACCESS_FRESH_MS;
    for (const ask of ownerTier) {
      const id = _text(ask.id);
      const key = _pushSeenKey('new', ask);
      if (accessSeen.has(key)) continue;
      _markPushSeen(key);
      // A remote box's open asks reach a restarted hub as frames, and asks now live 24 h: only an
      // ask RAISED in the last ACCESS_FRESH_MS pushes, so a restart never re-pushes every open ask. An ask
      // with no createdAt is treated as fresh (it cannot be proven old).
      const createdAt = Number(ask.createdAt) || 0;
      if (createdAt && createdAt < freshAfter) continue;
      try {
        notifyOwnerAskEvent(ask, 'new');
      } catch (err) {
        // REPORT: the phone push is best-effort; a broken sink must never fail a store write. At most
        // once per key — the key is already in the seen-set, so it is never retried.
        log(`[owner-asks] notifyOwnerAskEvent failed for ${id}: ${(err && err.message) || err}`);
      }
    }
    for (const ask of unseen) {
      const id = _text(ask.id);
      const key = _pushSeenKey('unseen', ask);
      if (accessSeen.has(key)) continue;
      _markPushSeen(key);
      try {
        notifyOwnerAskEvent(ask, 'unseen');
      } catch (err) {
        // REPORT: the unseen alarm push is best-effort; a broken sink must never fail a store write.
        log(`[owner-asks] notifyOwnerAskEvent failed for ${id}: ${(err && err.message) || err}`);
      }
    }
  }

  // ---- fan-out -----------------------------------------------------------------------------

  /** exactly one `owner-asks-merged` frame per merged change. */
  function _publish() {
    const view = merged();
    const key = JSON.stringify([view.machines, view.asks]);
    if (key === lastBroadcastKey) return false;
    lastBroadcastKey = key;
    try {
      broadcastToBrowsers({ type: 'owner-asks-merged', ...view });
    } catch {
      // expected: the fan-out is best-effort; a dead browser socket must never fail a store write
    }
    // a changed merged view is the one signal that a new owner-tier ask may have arrived.
    _scanOwnerAsks(view);
    return true;
  }

  // seed from the view as it stands at boot, BEFORE any change, so a hub restart never
  // re-pushes asks that were already open. Guarded — a dep that throws here must not take the lane
  // down; the first change then seeds instead (degraded, never broken).
  // seed the registry health FIRST — boot time, never inside a GET — so the very first
  // merged() carries every machine's verdict.
  health.seed();
  try {
    _scanOwnerAsks(merged());
  } catch (err) {
    // REPORT: the boot seed is best-effort; the next publish seeds rather than the phone pushing twice.
    log(`[owner-asks] access-ask boot seed failed: ${(err && err.message) || err}`);
  }

  /** is `machine`'s last known set stale right now? `true` only when a set EXISTS and
   * its link has dropped (`noteLinkDown`); a machine this hub has never heard a frame from is NOT
   * stale here (it is `derived` from catalog rows instead — a different path). Read by the decide
   * route to queue a click instead of forwarding it into a dead link, and by the delivery trigger.
   */
  function isStale(machine) {
    const set = sets.get(_text(machine));
    return !!(set && set.stale === true);
  }

  /** `machine`'s live view for the delivery rule — the boot its asks belong to and the
   * set of ask ids it is currently showing — or `null` when this hub has no set for it. This is what
   * `takeDeliverable` matches a queued entry against: an id that LEFT the set, or a NEW boot, is moot
   * so the delivery never decides an ask the box no longer has.
   */
  function setOf(machine) {
    const set = sets.get(_text(machine));
    if (!set) return null;
    const asks = Array.isArray(set.asks) ? set.asks : [];
    return { bootId: _text(set.bootId, 80), askIds: new Set(asks.map((ask) => _text(ask && ask.id, 200))) };
  }

  /** the decide token this hub holds for `(machine, id)`, or '' — read ONLY by the decide
   * route's forward (`lib/owner-asks-decide.js`), attached as `x-ctm-owner-decide-token` after the
   * hub's own owner gate admitted the human. Never served over HTTP or a browser frame.
   */
  function decideTokenFor(machine, id) {
    const machineId = _text(machine);
    const askId = _text(id);
    if (!machineId || !askId) return '';
    const set = sets.get(machineId);
    if (!set) return '';
    const ask = (Array.isArray(set.asks) ? set.asks : []).find((item) => item && _text(item.id) === askId);
    return _text(ask && ask.decideToken);
  }

  return Object.freeze({
    noteFrame,
    noteLinkDown,
    merged,
    decideTokenFor,
    // the optional MDM annotator boot wires to the sync job's `annotate()`.
    setMdmAnnotator,
    // the two readers the decide route's outbox uses — the stale test at click time
    // and the live view `takeDeliverable` matches a queued entry against.
    isStale,
    setOf,
    // the registry health the Machines list shows — the reader `merged()` uses,
    // the queue predicate the decide route uses, and the transition applier a unit test can drive.
    healthOf: health.healthOf,
    // the ONE reach verdict (`notDeliverableNow` is its `!== 'live'` projection).
    reachOf: health.reachOf,
    notDeliverableNow: health.notDeliverableNow,
    healthTransition: (event) => health.apply(event && event.instanceId, event && event.to),
    // The local producer changed (this hub's own outbox, or a route that wrote the local set).
    onLocalChange: _publish,
    _resetForTests: () => {
      sets.clear(); logged.clear(); lastBroadcastKey = null; accessSeen.clear(); accessSeeded = false;
      mdmAnnotator = null;
      health.reset();
    },
  });
}

/** the registry health list a hub seeds from — `[[instanceId, health], …]`, the
 * SAME `listMachines({db})` projection the Machines API serves, so the card and the list can never
 * disagree (EM condition c). Called ONCE, at boot (the hub seeds at construction, never inside a GET):
 * `listMachines` reads the main DB synchronously, which the request-zone rule (lib/main-db-census.js)
 * forbids on a request thread. A boot with no registry names no health rather than throwing. Lives
 * here, not in `lib/api/owner-asks.js`, so that file stays inside its 1500-line cap.
 * @param {object} S the server state object
 * @returns {Array<[string, string]>} `[[instanceId, health], …]`
 */
function machineHealthListFromRegistry(S) {
  try {
    const registry = S && S.machineRegistry;
    if (!registry || typeof registry.listMachines !== 'function') return [];
    const listed = registry.listMachines({ db: S.dbModule });
    const rows = Array.isArray(listed) ? listed : (listed && Array.isArray(listed.machines) ? listed.machines : []);
    return rows
      .map((row) => [String((row && row.instanceId) || ''), String((row && row.health) || '')])
      .filter((pair) => pair[0]);
  } catch (error) {
    // REPORT: a registry fault leaves the hub with no verdict ('' = unknown), never a boot failure.
    try {
      console.warn(`[owner-asks] machine health list failed: ${(error && error.message) || error}`);
    } catch { /* expected: a logging fault never breaks boot */ }
    return [];
  }
}

module.exports = { createOwnerAskHub, machineHealthListFromRegistry, reachVerdict };
