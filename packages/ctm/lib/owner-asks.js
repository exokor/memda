'use strict';

// The PRODUCER of the owner-ask set — the box-side half of "every permission a session raises
// on any machine is shown, and answerable, on all hubs".
//
// THE PROBLEM, IN ONE SENTENCE. Each machine raises its own prompts in its own process, and the only
// thing that crosses to a hub is what rides a session-list row (a list rebuild nothing in the approval
// path triggers), so a hub that is not looking at the exact session sees nothing.
//
// THE SHAPE. One whole-set SNAPSHOT frame per machine — never a delta —
//   { type:'owner-asks', machine, machineName, bootId, seq, at, asks: OwnerAsk[], truncated }
// sent to every socket that dialled this machine as a hub (`ws.peerLink === 'control'`):
//   (a) within DEBOUNCE_MS of any producer change (debounced),
//   (b) immediately when a control socket opens (server/parts/27-state-sync.js),
//   (c) every KEEPALIVE_MS with an unchanged seq.
// A hub keeps one set per machine and replaces it only when `bootId` differs or `seq` is greater
// (lib/owner-asks-hub.js). A snapshot makes reconnect, drop and duplicate trivially correct —
// which is why no replay log and no gap handling exist here.
//
// FIVE KINDS, FIVE SOURCES. approval (tool approval needing a human), grant (program grant),
// question (owner question), access (hub-bridge exec/read/browser ask), choice (AskUserQuestion /
// plan wait). Each source is an INJECTED reader — this module never loads db.js, the hub-bridge access
// store or the session map, so a unit test drives it with plain fakes and no server, port or clock
// (the same DI rule lib/hub-bridge-access.js and lib/program/owner-questions.js follow).
//
// A `question` item carries the
// dialog's own `options` — present only when non-empty — so the phone can offer one button per option
// (questionAsks below); an older or free-text question's item is byte-identical to before.
//
// A THROWING SOURCE IS NOT A FAULT OF THE FRAME. One producer falling over must not suppress the
// other four, so a throwing source contributes [] and is REPORTED at most once per minute.
//
// DISMISSED, NOT ANSWERED. `dismiss(id, fingerprint, sessionId)` hides ONE item from every snapshot frame
// — the owner clicked "Go to session" and may choose not to respond. Nothing is resolved: an approval
// stays pending in its session and an owner question stays open for its agent. The dismissal set is
// pruned against the sources on every collect and persisted through the injected `dismissStore`.
//
// A persisted dismissal is
// dropped only on POSITIVE EVIDENCE — the kind answered, the session it names was READ this round and the
// ask is absent there — because "this session was not looked at" (a boot before listSessions() restored
// it, a parked session, one per-session read that threw) is not "its ask is gone". Rows carry the session
// and an `at` stamp, the set is capped at DISMISS_MAX, and every dismiss and prune logs one line.
//
// NO CLOCK OF ITS OWN. `now`, the timers and `randomUUID` are injected (defaults are the real ones),
// so the debounce, the keepalive and the boot id are all drivable without waiting.
//
// FLAG. `CTM_OWNER_ASKS`, default ON. Off means no outbox is constructed at all
// (`createOwnerAskOutboxIfEnabled` answers null), so no frame is ever sent and no route is registered.

const { boolFlag } = require('./env-flags');
// The ONE reference every ask
// carries and every surface prints. Pure and total, so a frame build never depends on a store.
const { ownerAskShortRef } = require('./owner-ask-ref');
// The scope an AUTHENTICATED peer-control principal carries. `lib/auth-rules.js`
// is where `lib/auth-context.js` reads the same constant from, so the two can never drift; its own
// graph is the rule table (+ `packages/shared/plugin-host` lazily), so this require adds no cycle to the ask path.
const { PEER_CONTROL_SCOPE } = require('./auth-rules');
// The browser ask's own wording lives in the door's row helpers, not here — the
// client mirrors the same two functions, so the inbox and the grant card can never drift apart. The
// require is leaf-ward (that module loads nothing of the ask/outbox path), so it adds no cycle.
const { browserAskSessionLabel, browserAskSentence } = require('./hub-bridge-browser-access');
// The ONE capability table that says which
// attention states can be approved/denied — the same source `lib/owner-asks-decide.js` and the phone
// read, so the producer's `actions` and the decide path can never disagree.
const { approvalRespondCapabilities } = require('./approval-attention-state');
// DI note: this module is reached by a
// large share of the test tree, so it requires NEITHER `./owner-route` NOR `./owner-presence-runtime`
// — pulling either in here (even lazily inside a function) drags their whole forward closure into
// every test that imports the ask path and pushes leaf modules over the 25 % test-reach line
// (tools/test-reach-lint.js). The CARD fan-out ORDER seam is INJECTED instead: `createOwnerAskOutbox`
// reads `deps.routeTargets` (lib/owner-route.js#ownerRouteTargets) and `deps.presenceView`, and the
// boot wiring (lib/api/owner-asks.js#bootOwnerAsks) joins them. Absent the seam, the fan-out keeps
// today's order exactly.

const OWNER_ASKS_DEBOUNCE_MS = 250;
const OWNER_ASKS_KEEPALIVE_MS = 30000;
// The cap. The risk table sizes the worst case at 200 x ~2 KB; `truncated` makes overflow
// visible instead of silently dropping the tail.
const OWNER_ASKS_MAX_ITEMS = 200;
const SESSION_LABEL_MAX = 80;
const TITLE_MAX = 160;
const DETAIL_MAX = 400;
// A QUESTION's title is the validated
// ask (≤ ASK_MAX 200) or, for a legacy row, its how_to_answer (≤ 300). QUESTION_TITLE_MAX is ≥ both,
// so `_bounded` never cuts it — the title is the ask by construction. The context rides `detail` at the
// store's own 1000-char cap, so it is never cut either. Other kinds keep TITLE_MAX/DETAIL_MAX.
const QUESTION_TITLE_MAX = 300;
const QUESTION_DETAIL_MAX = 1000;
// An inline answer is one button per option, so the menu is only usable inline while it is
// small. CHOICE_VALUE_MAX is the same cap lib/owner-asks-decide.js validates the posted `value`
// against (40 chars) — a value the route would truncate must never become a button.
const CHOICE_OPTION_MAX = 9;
const CHOICE_LABEL_MAX = 80;
const CHOICE_VALUE_MAX = 40;
const CHOICE_FINGERPRINT_MAX = 200;
// A source that throws is logged at most once per this window.
const SOURCE_ERROR_LOG_INTERVAL_MS = 60000;
// The id bound a dismissal key is truncated to — the same 200 the decide route reads an `id` with.
const DISMISS_ID_MAX = 200;
// The session a persisted dismissal names — the same 200 the decide route reads a `sessionId` with.
const DISMISS_SESSION_MAX = 200;
// The cap. A tombstone is only safe to keep while it can still be matched, but it must not grow
// without bound; the OLDEST row by `at` goes first (age-based expiry is rejected — a dismissal must not
// resurrect a still-open ask just because time passed).
const DISMISS_MAX = 500;

// The producer kinds in the frame's stable order (an Array, the order is part of the snapshot). `machine_join` is second-LAST; `traffic` is LAST.
const OWNER_ASK_KINDS = Object.freeze(['approval', 'grant', 'question', 'access', 'choice', 'permission', 'machine_join', 'traffic']);

// The two pure grant-title builders MOVED to a leaf module (a follow-up): this
// file sits at the 1500-line cap, and lib/owner-asks-grant-title.js requires nothing from here. Its
// `titleMax`/`bounded` are injected at the call site below, so the ellipsis stays single-sourced in
// this file's own `_bounded`.
const { grantApprovalTitle } = require('./owner-asks-grant-title');

// A PAIR-KEYED (relay) row's two display names come from its `machineId` pair key — a leaf
// that requires nothing, so this widely-reached module gains no load-order edge — and `relayPairIsSameMachine`
// drops a pair naming ONE machine, so no self-access card renders. Non-relay rows are untouched.
const { relayNamesFor, relayWho, relayPairIsSameMachine } = require('./relay-ask-names');
const { permissionAsks, permissionNotes, PERMISSION_ASK_REFRESH_MS } = require('./owner-asks-permission'); const { machineJoinAsks } = require('./owner-asks-machine-join'); const { trafficAsks } = require('./owner-asks-traffic'); // Permission + reverse-join + relay-traffic producers, each its own leaf module — this file is at the 1500-line cap (re-exports `permissionNotes` for the frame's reader)
// The frame's optional `push` + `permissionNotes` fields, in a leaf module so
// this 1,500-line-capped file gains only a require (the notes reader is new; `push` moved verbatim).
const { frameExtrasFor } = require('./owner-asks-frame-extras');
// The ONE "Full host access — …" scope line (lib/owner-ask-titles.js
// `fullHostAccessNotice`), carried on a read/exec ask row as `scopeNotice`; '' for a browser row.
const { fullHostAccessNotice } = require('./owner-ask-titles');

/**
 * Is the owner-asks lane ON? Default ON (`!== '0'`), read through the one flag seam.
 *
 * `lib/domain-db-paths.js#isDomainSplitEnabled` is the same shape and the same reasoning: the real
 * (process.env) path goes through the canonical registry parser — tools/flag-lint.js forbids a raw
 * `process.env.CTM_*` read outside lib/env-flags.js — while a caller-supplied env object keeps the
 * exact `!== '0'` semantics verbatim.
 */
function ownerAsksEnabled(env = process.env) {
  if (env === process.env) return boolFlag('CTM_OWNER_ASKS', true);
  return env.CTM_OWNER_ASKS !== '0';
}

function _text(value) {
  return value === undefined || value === null ? '' : String(value);
}

/**
 * One bounded, single-line text field (the inbox renders lines, not paragraphs).
 *
 * A field this function ACTUALLY cuts says so. A
 * bare `.slice(0, max)` gives no signal that a value was cut, and a title ending exactly at the bound
 * would be indistinguishable from one that was
 * truncated. The ellipsis is spent INSIDE `max` (`slice(0, max-1) + '…'`), so the field still fits the
 * budget the inbox's layout and the phone's line-clamp are sized for — and a value that already fits is
 * returned byte-for-byte, with no marker.
 *
 * The choice fields keep their own `.slice`: `value`/`fingerprint` are re-verified by the decide route
 * (lib/owner-asks-decide.js), so they must stay byte-exact and never carry a decorative character.
 */
function _bounded(value, max) {
  const clean = _text(value).replace(/\s+/g, ' ').trim();
  const limit = Math.max(0, Math.floor(Number(max)) || 0);
  if (clean.length <= limit) return clean;
  return limit > 0 ? clean.slice(0, limit - 1) + '…' : '';
}

/** A positive ms stamp, or 0 — never NaN/undefined in a frame (JSON cannot carry `undefined`). */
function _ms(value) {
  const at = Number(value);
  return Number.isFinite(at) && at > 0 ? Math.floor(at) : 0;
}

/** A positive ms timestamp or null (`expiresAt: number|null`). */
function _expiresAt(value) {
  const at = _ms(value);
  return at > 0 ? at : null;
}

function _sessionLabel(session) {
  const sessionId = _text(session && session.id).trim();
  return _bounded(
    (session && (session.label || session.name || session.title)) || sessionId,
    SESSION_LABEL_MAX,
  );
}

function _iter(list) {
  if (!list) return [];
  if (typeof list[Symbol.iterator] === 'function') return list;
  return [];
}

// ---------------------------------------------------------------------------------------------
// The five source adapters — PURE: each takes injected readers and returns OwnerAsk[].
//
// The four SESSION-SCOPED adapters
// (approval, grant, question, choice) answer `{items, observedSessionIds}` instead of a bare array.
// `observedSessionIds` names the sessions this round actually READ — listed AND read without throwing —
// and it is what lets the prune tell "the session has no asks any more" from "the session was not
// looked at" (not yet restored during boot, parked, or one per-session read that threw). `access` is
// not session-scoped and keeps its plain array.
// ---------------------------------------------------------------------------------------------

/**
 * approval — one item per live session whose approval attention is `waiting` on a human.
 * `attentionFrame(sessionId)` is lib/approval-attention-runtime.js `frame()`: `{seq, state}`.
 *
 * A session joins `observedSessionIds` once its `attentionFrame` read has RETURNED; a throw
 * propagates out of this source, so the whole kind counts as unanswered and nothing is pruned.
 */
function approvalAsks({ sessions, attentionFrame, machine, machineName }) {
  const items = [];
  const observedSessionIds = [];
  for (const session of _iter(sessions)) {
    if (!session || !session.id) continue;
    const snapshot = typeof attentionFrame === 'function' ? attentionFrame(session.id) : null;
    observedSessionIds.push(_text(session.id));
    const state = snapshot && typeof snapshot === 'object' ? snapshot.state : null;
    if (!state || state.state !== 'waiting') continue;
    const approvalId = _text(state.requestId).trim();
    if (!approvalId) continue; // an attention with no request id is not something the owner can answer
    // Actions come from the CAPABILITY TABLE, not the generic `actionable` flag. A
    // classifier-escalated `pending_review` is `actionable:false` yet IS answerable — the resolver the
    // phone uses grants {approve,deny} whenever it carries a positive `decisionRowId`. So an approval
    // offers Allow/Deny iff it is actionable, or a hook park, or the capability table grants both.
    const caps = approvalRespondCapabilities(state);
    const canRespond = caps.approve === true && caps.deny === true;
    // The `decisionRowId` rides the ref only when it IS a positive safe integer — the SAME test the
    // capability table applies — so `actions` and `ref` can never disagree about resolvability. Every
    // other kind (and every non-integer) drops it, exactly as before.
    const decisionRowId = state.decisionRowId;
    items.push({
      id: `approval:${approvalId}`,
      kind: 'approval',
      machine,
      machineName,
      sessionId: _text(session.id),
      sessionLabel: _sessionLabel(session),
      title: _bounded(state.label || 'Approval required', TITLE_MAX),
      detail: _bounded(state.command || state.description || state.detail || state.reason || '', DETAIL_MAX),
      createdAt: _ms(session._waitingForInputAt),
      expiresAt: _expiresAt(state.expiresAt),
      // `actionable` is the in-session chip's flag; a hook park is answered from the Pending card, so it is
      // false there — yet the decide route resolves a parked `hook:` id through the executor.
      //
      // `dismissible` says whether the owner's
      // answer is shown IN PLACE. A hook park is NOT: Claude Code is blocked inside the CTM hook and draws
      // nothing in the terminal, so the owner ask is the ONLY place with Allow/Deny and it must never be
      // hidden by "open the session" (the box refuses such a dismiss; clients never post it).
      // Every other approval kind shows its prompt in the terminal and stays dismissible. ALWAYS present
      // on an approval item; a future out-of-band kind sets it here, the one producer that knows.
      dismissible: _text(state.kind) !== 'hook_park',
      actions: (state.actionable === true || _text(state.kind) === 'hook_park' || canRespond) ? ['allow', 'deny', 'open'] : ['open'],
      ref: {
        approvalId,
        attentionKind: _text(state.kind),
        ...(Number.isSafeInteger(decisionRowId) && decisionRowId > 0 ? { decisionRowId } : {}),
      },
    });
  }
  return { items, observedSessionIds };
}

/**
 * grant — one item per pending program grant of every EM session (`pendingGrantSummary.summary`).
 *
 * A session joins `observedSessionIds` only after a summary read that did NOT throw; a read fault
 * contributes no evidence, so that session's dismissals survive (the `continue` below).
 */
function grantAsks({ sessions, pendingGrantSummary, machine, machineName }) {
  const items = [];
  const observedSessionIds = [];
  if (!pendingGrantSummary || typeof pendingGrantSummary.summary !== 'function') return { items, observedSessionIds };
  for (const session of _iter(sessions)) {
    if (!session || !session.id) continue;
    let rows = null;
    try {
      rows = pendingGrantSummary.summary(session.id);
    } catch {
      // expected: a summary read fault is a source fault, and the caller's source guard logs (and
      // counts) it once per window — but a per-session read must not abort the other sessions.
      // This session was NOT observed, so its dismissals are never pruned on this round's silence.
      continue;
    }
    observedSessionIds.push(_text(session.id));
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || !row.id) continue;
      const grantId = _text(row.id);
      const target = row.target && typeof row.target === 'object' ? row.target : {};
      const detail = Object.entries(target).map(([key, value]) => `${key}=${_text(value)}`).join(' ');
      const action = _text(row.action);
      const sessionLabel = _sessionLabel(session);
      items.push({
        id: `grant:${grantId}`,
        kind: 'grant',
        machine,
        machineName,
        sessionId: _text(session.id),
        sessionLabel,
        // A plain-words approval question naming the action and its target — never "grant".
        title: grantApprovalTitle(action, target, sessionLabel, { titleMax: TITLE_MAX, bounded: _bounded }),
        detail: _bounded(detail, DETAIL_MAX),
        createdAt: _ms(Date.parse(_text(row.created_at))),
        expiresAt: _expiresAt(Date.parse(_text(row.expires_at))),
        actions: ['open'],
        ref: { grantId },
      });
    }
  }
  return { items, observedSessionIds };
}

/**
 * question — one item per open owner question of every session (`ownerQuestions.openSummary`).
 *
 * The adapter the incident came through — a collect before `listSessions()` had restored the
 * calibration session answered an empty array, which read as "the question is gone".
 */
function questionAsks({ sessions, ownerQuestions, machine, machineName }) {
  const items = [];
  const observedSessionIds = [];
  if (!ownerQuestions || typeof ownerQuestions.openSummary !== 'function') return { items, observedSessionIds };
  for (const session of _iter(sessions)) {
    if (!session || !session.id) continue;
    let rows = null;
    try {
      rows = ownerQuestions.openSummary(session.id);
    } catch {
      // expected: see grantAsks — one session's read fault must not abort the others, and it is
      // not evidence that this session's asks are gone.
      continue;
    }
    observedSessionIds.push(_text(session.id));
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || !row.id) continue;
      const questionId = _text(row.id);
      // Title = the ask (never cut), or how_to_answer for a legacy row without one. The full
      // question is the context, behind the card's "Details" disclosure, at the store's own cap.
      const ask = _text(row.ask).trim();
      const howToAnswer = _text(row.how_to_answer).trim();
      items.push({
        id: `question:${questionId}`,
        kind: 'question',
        machine,
        machineName,
        sessionId: _text(session.id),
        sessionLabel: _sessionLabel(session),
        title: _bounded(ask || howToAnswer || row.question || 'Owner question', QUESTION_TITLE_MAX),
        detail: _bounded(row.question, QUESTION_DETAIL_MAX),
        // The hint line is how_to_answer ONLY when the title is the ask (so it adds the answer
        // form, not a repeat of the headline). A legacy row's headline already IS how_to_answer.
        howToAnswer: ask ? _bounded(howToAnswer, QUESTION_TITLE_MAX) : '',
        createdAt: _ms(row.asked_at_ms),
        expiresAt: null,
        // A question the EM asked
        // through a dialog carries the dialog's own option labels, so the phone can offer one button per
        // option. Present ONLY when the row has options — an older or free-text question's item is
        // byte-identical to before.
        ...(Array.isArray(row.options) && row.options.length ? { options: row.options } : {}),
        // The answer the owner
        // already DELIVERED into this session, so both cards render "Sent to <session>: <answer>" from
        // THIS read alone (no client memory). Present ONLY once an answer is stored — the item of an
        // unanswered (or legacy) question is byte-identical to before. The row stays `open`.
        ...(_text(row.answerText).trim()
          ? { answerText: _text(row.answerText), answeredAt: _ms(row.answeredAt), answeredVia: _text(row.answeredVia) }
          : {}),
        // A question card offers Reply (a text field + "Send to session" that posts
        // through the existing queue-send forward) as well as Open. The decide route still refuses a
        // question with `not_decidable` — Reply never rides it.
        actions: ['reply', 'open'],
        ref: { questionId },
        evidenceKey: _text(row.evidenceKey), // The identity pair (ask id, evidenceKey) the card is dismissed by
      });
    }
  }
  return { items, observedSessionIds };
}

// The verb an access TIER reads as
// in the row's sentence — the wording public/js/machine-pool-hub-bridge.js:75 already uses. A tier with
// no verb of its own says its own name rather than nothing.
const ACCESS_TIER_VERB = Object.freeze({
  read: 'read files',
  exec: 'run commands',
  browser: 'use the browser',
});

/**
 * The caller session's title from the injected `sessionLabelFor(machineId, sessionId)` reader, or
 * '' when the reader is absent, finds nothing or throws — a failed catalog read names no session, and a
 * reader must never take the outbox's frame down.
 *
 * A row that CARRIES the caller's
 * own title (the peer frame's display-only `callerSessionTitle`, already bounded to 120 characters and
 * stripped of control characters on ingest) prefers it — that is the session the owner recognises, and
 * a stale or missing local catalog entry must not override it. The reader stays the fallback for every
 * row that carries none.
 */
function _callerLabel(row, sessionLabelFor) {
  const own = _bounded(row && row.callerSessionTitle, DETAIL_MAX);
  if (own) return own;
  if (typeof sessionLabelFor !== 'function') return '';
  try {
    const found = sessionLabelFor(row.machineId, row.callerSessionId);
    return found && typeof found === 'object' ? _bounded(found.title, DETAIL_MAX) : '';
  } catch {
    /* expected: a failed catalog read names no session; the row falls back to the machine name */
    return '';
  }
}

/** The CALLER machine's display name from the injected reader, or '' — same never-throw contract. */
function _callerMachineName(row, machineNameFor) {
  if (typeof machineNameFor !== 'function') return '';
  try {
    return _text(machineNameFor(row.machineId)).trim();
  } catch {
    /* expected: a failed roster read names no machine; the row falls back to the frame's own name */
    return '';
  }
}

/**
 * The memory of the LAST Allow for
 * this (machine × caller session × tier), from the injected reader — `{at, ttlSec, always}`, or null when
 * there is none, it is older than the recall window, the reader is absent, or the read THREW. The reader
 * is the store's `get` (lib/hub-bridge-last-allowed.js), handed in like `listPending`; requiring the
 * access module here would put server state behind this pure view builder, which is what the seam avoids.
 * The recall is a HINT: a failed lookup silently drops the "you allowed this session …" line and nothing
 * else, exactly as a missing one does.
 */
function _lastAllowedRef(reader, row, tier) {
  if (typeof reader !== 'function') return null;
  try {
    const hit = reader(_text(row.machineId), _text(row.callerSessionId), tier);
    if (!hit || !_ms(hit.at)) return null;
    return hit;
  } catch {
    /* expected: a failed recall lookup only drops the "you allowed this" line */
    return null;
  }
}

/**
 * The ms instant an open pending row closes, as its HOLDER reports it
 * (`lib/hub-bridge-access.js` `pendingStore().expiresAtOf`, i.e. `lastActivityAt + ASK_IDLE_TTL_MS` capped by
 * the 24 h ask cap), or null when no reader is wired / it names no open row / it throws. Read, never
 * required: an absent or failing reader is the legacy ask (no `expiresAt` rider), never a throw.
 */
function _askExpiresAt(reader, pendingId) {
  if (typeof reader !== 'function') return null;
  try {
    const value = Number(reader(pendingId));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    /* expected: a failed expiry lookup only drops the rider — the ask keeps its old life */
    return null;
  }
}

/**
 * The open READ row an EXEC row merges with — same `machineId` AND same non-empty
 * `callerSessionId`, no browser row — or null. Requires a caller session on BOTH sides: two unrelated rows
 * that both lack one must never be merged into a single card.
 */
function _mergedReadRow(row, readBySession) {
  if (_text(row.tier) !== 'exec' || row.kind === 'browser') return null;
  const session = _text(row.callerSessionId);
  if (!session) return null;
  return readBySession.get(`${_text(row.machineId)}\u0000${session}`) || null;
}

/**
 * access — one item per pending hub-bridge ask (`hubBridgeAccess.listPending()`). Session-less:
 * The ask belongs to the machine that SERVED the op, and the asking session lives elsewhere, so
 * it travels as `ref.callerSessionId` and `sessionId` stays ''.
 *
 * A BROWSER ask (`row.kind === 'browser'`) is the one access ask the owner answers
 * about a person, not a tier — DOM-driven browsing they asked for by name. It therefore reads
 * "<session> wants to <verb> <host>" and carries the asking session's LABEL, both built by the door's
 * own row (`browserAskSessionLabel`/`browserAskSentence`) so the client can mirror them rather than
 * re-derive the wording. Every other tier's row is unchanged, byte for byte.
 *
 * Every access row now names the CALLER session as its open target (`ref.openSessionId`) and
 * offers `open` only when there is one to open, so "Go to session" is never a dead button. A non-browser
 * row reads "<caller label or caller machine name> wants to <verb> on <serving machine>" — the two
 * optional readers below are what resolve the caller; a row with neither still says something human.
 * `ref.source`/`ref.lane` ride along untouched; no decision ever reads them.
 *
 * One card per session per machine — an open `exec` row absorbs the open `read`
 * row of the same machine × caller session (`ref.mergedTiers`/`ref.readPendingId`), and only the merged
 * card is emitted. The optional `lastAllowedFor(machineId, callerSessionId, tier)` reader
 * adds `ref.lastAllowedAt`/`lastAllowedTtlSec`/`lastAllowedAlways` to a read/exec row — the recall of the
 * last Allow — and nothing else; it is read, never required, and a throw or an absent reader is no recall.
 * The optional `hasMachineRow(id) -> boolean` reader says whether the machine ID the ask names (see `targetId`) still has a registry row; a `false` marks the item `targetRetired` and NOTHING ELSE, so a live target's ask stays byte for byte what it was, and an unwired/unreadable reader reads "present".
 */
function accessAsks({ listPending, machine, machineName, sessionLabelFor = null, machineNameFor = null, lastAllowedFor = null, expiresAtFor = null, hasMachineRow = null }) {
  const out = [];
  if (typeof listPending !== 'function') return out;
  const rows = listPending();
  const list = (Array.isArray(rows) ? rows : []).filter((row) => !(row && relayPairIsSameMachine(row.machineId))); // Never render a self-access card
  // ONE CARD PER SESSION PER MACHINE. Index the open READ rows by
  // machine × caller session, then let each open EXEC row absorb the sibling it would otherwise be
  // rendered a second time for; an absorbed read row is emitted by nobody. The read row stays in the
  // pending store (an exec Allow already clears it — lib/hub-bridge-access.js `_clearPending`) and a Deny
  // on the merged card settles both (the store's `denyMerged`).
  const readBySession = new Map();
  for (const row of list) {
    if (!row || !row.id || row.kind === 'browser' || _text(row.tier) !== 'read') continue;
    const session = _text(row.callerSessionId);
    if (!session) continue;
    const key = `${_text(row.machineId)}\u0000${session}`;
    if (!readBySession.has(key)) readBySession.set(key, row);
  }
  const absorbedReadIds = new Set();
  for (const row of list) {
    if (!row || !row.id) continue;
    const partner = _mergedReadRow(row, readBySession);
    if (partner) absorbedReadIds.add(_text(partner.id));
  }
  for (const row of list) {
    if (!row || !row.id) continue;
    const pendingId = _text(row.id);
    if (absorbedReadIds.has(pendingId)) continue; // This read row is the exec card's other half
    const tier = _text(row.tier);
    const summary = _bounded(row.summary || row.op || '', DETAIL_MAX);
    const browserAsk = row.kind === 'browser';
    const callerSessionId = _text(row.callerSessionId);
    const label = browserAsk ? '' : _callerLabel(row, sessionLabelFor);
    // A PAIR-KEYED (relay) row names the requester and the TARGET by display name — its
    // `machineId` is `relayKey(actor, target)`, so `machineNameFor` cannot resolve it and the plain
    // path would render the raw "<actor> → <target>" pair string. `relayNamesFor` resolves both ids
    // through the SAME reader; `null` for every other row, which keeps its existing path byte for byte.
    const relay = browserAsk ? null : relayNamesFor(row.machineId, machineNameFor);
    // The ONE machine this ask is about — a relay row's TARGET (its `machineId` is the
    // pair key, so the id survives only inside `relay`) and otherwise the machine the grant is written for;
    // a browser row names none. An unwired reader, or a read that throws, reads "present" (never retired).
    const targetId = relay ? _text(relay.targetId).trim() : (browserAsk ? '' : _text(row.machineId).trim());
    let targetRetired = false;
    if (typeof hasMachineRow === 'function' && targetId) {
      try { targetRetired = hasMachineRow(targetId) === false; } catch { targetRetired = false; /* expected: a faulting registry never retires a live ask */ }
    }
    const who = relay
      ? relayWho(label, relay.actorName)
      : (label || _callerMachineName(row, machineNameFor) || _text(row.machineName).trim() || 'A session');
    const verb = ACCESS_TIER_VERB[tier] || tier;
    const on = relay ? relay.targetName : _text(machineName).trim();
    const mergedRead = _mergedReadRow(row, readBySession);
    // The last Allow for this tier, so the card can say it ran out and offer the longer span first.
    const lastAllowed = browserAsk ? null : _lastAllowedRef(lastAllowedFor, row, tier);
    // The holder's own close instant for this row — `lastActivityAt + 30 min`,
    // capped by the 24 h ask cap — read through the bridge store (the ONE holder of the two stamps), so
    // the hub's `merged()` can drop an ask whose life has run out even from a stale set. An unwired or
    // throwing store leaves `null`, the legacy shape: the ask then keeps the life it always had.
    const expiresAt = browserAsk ? null : _askExpiresAt(expiresAtFor, pendingId);
    out.push({
      id: `access:${pendingId}`,
      kind: 'access',
      machine,
      machineName,
      sessionId: '',
      sessionLabel: browserAsk ? _bounded(browserAskSessionLabel(row), DETAIL_MAX) : label,
      title: browserAsk
        ? _bounded(browserAskSentence(row), TITLE_MAX)
        : _bounded(mergedRead
          ? `${who} wants to ${verb} and read files on ${on}`
          : `${who} wants to ${verb} on ${on}`, TITLE_MAX),
      detail: summary,
      // The plain-language scope line for this ask — "Full host access — …" for a
      // read/exec row, '' for a browser row (a per-ORIGIN grant is not host access). The capture UI
      // renders it beside the title; a consumer that ignores it sees the row it always did. Derived from
      // the ask-text leaf (lib/owner-ask-titles.js), the ONE source the ops in lib/hub-bridge-ops.js
      // re-export — so this module never imports hub-bridge-ops' closure (lint/test-reach-baseline.json).
      scopeNotice: fullHostAccessNotice(tier),
      createdAt: _ms(row.at),
      expiresAt,
      ...(targetRetired ? { targetRetired: true } : {}), // Present only on a retired target; a live ask keeps its exact old shape
      actions: callerSessionId ? ['allow', 'deny', 'open'] : ['allow', 'deny'],
      ref: {
        pendingId,
        tier,
        callerMachine: _text(row.machineId),
        callerSessionId,
        // The open target is the CALLER session — the row's own `sessionId` stays '' because
        // the ask belongs to the machine that served the op, not to the session that asked.
        openSessionId: callerSessionId,
        // Where the ask came from and on which link.
        source: _text(row.source),
        lane: _text(row.lane),
        // The row's
        // PROVENANCE — `true` iff the chrome DOOR minted it (`row.kind === 'browser'`, the one producer
        // that also records an `origin`). It is what the decide route keys the origin requirement on: a
        // `tier:'browser'` row from the GENERIC gate (any other MCP server, e.g. `playwright`) carries no
        // `kind` and no `origin`, so a tier-keyed check refused every one of them (the incident).
        doorAsk: browserAsk,
        // The merge, recorded on the card so a Deny can settle BOTH rows (the
        // store's `denyMerged`) and so the copy can say it includes reading files. Absent from every
        // other card, which keeps its ref shape byte-for-byte what it was.
        ...(mergedRead ? { mergedTiers: ['exec', 'read'], readPendingId: _text(mergedRead.id) } : {}),
        // When the owner last allowed this tier, for how long, and whether it was
        // durable — so the re-ask can say "you allowed this session N min ago … it ran out." Absent when
        // there is nothing to recall.
        ...(lastAllowed ? {
          lastAllowedAt: _ms(lastAllowed.at),
          lastAllowedTtlSec: Number(lastAllowed.ttlSec) > 0 ? Math.trunc(Number(lastAllowed.ttlSec)) : null,
          lastAllowedAlways: lastAllowed.always === true,
        } : {}),
        // A BROWSER ask
        // carries the three facts its Allow needs and nothing else has — the exact ORIGIN to grant, the
        // TOOL's own tier and the LEAD a worker's ask is answered at. lib/owner-asks-decide.js
        // reads them; a non-browser ask's ref keeps the fields above, byte for byte.
        ...(browserAsk ? {
          origin: _text(row.origin),
          toolTier: _text(row.toolTier),
          leadSessionId: row.leadSessionId === undefined || row.leadSessionId === null ? null : _text(row.leadSessionId),
        } : {}),
      },
    });
  }
  return out;
}

/**
 * The INLINE-answerable view of a parsed terminal menu — the shape the inbox renders one
 * button per option from, or `null` when this menu cannot be answered from a row at all.
 *
 * PURE and total: it takes whatever `S.terminalChoice.extractTerminalChoice` returned (or a value a
 * caller stored earlier) and either restates it as `{fingerprint, title, options:[{value,label}]}` or
 * refuses. It refuses, deliberately, every shape an inbox row is the wrong place for:
 *
 *   * a multi-select form (`requiresSubmit`, an option with `checkbox`) needs a check-then-Submit step
 *     the row has nowhere to put;
 *   * a free-text option ("Type something") needs text the row cannot collect;
 *   * a menu with 0 or > CHOICE_OPTION_MAX options is not a choice the row can present (the row would
 *     either say nothing or become a wall of buttons);
 *   * a single option with no value is not postable — lib/owner-asks-decide.js validates `value`.
 *
 * Everything else (a plain single-select numbered menu) is answerable: the row's button posts
 * `value` + `fingerprint`, and the owning machine's own `_selectRemoteTerminalChoice` re-reads the live
 * menu, re-checks the fingerprint and drives the highlight (this module never touches a PTY).
 *
 * @param {object|null} menu a `lib/terminal-choice.js` menu, or anything else
 * @returns {{fingerprint: string, title: string, options: Array<{value: string, label: string}>}|null}
 */
function ownerAskChoiceFromMenu(menu) {
  if (!menu || typeof menu !== 'object') return null;
  if (menu.requiresSubmit) return null;
  const raw = Array.isArray(menu.options) ? menu.options : [];
  if (raw.length === 0 || raw.length > CHOICE_OPTION_MAX) return null;
  const options = [];
  for (const option of raw) {
    if (!option || typeof option !== 'object') return null; // not a renderable option — no partial menu
    if (option.checkbox || option.freeText) return null; // Those need a form, not a row
    const value = _text(option.value).trim().slice(0, CHOICE_VALUE_MAX);
    if (!value) return null; // nothing to post
    options.push({ value, label: _bounded(option.label, CHOICE_LABEL_MAX) });
  }
  return {
    fingerprint: _text(menu.fingerprint).trim().slice(0, CHOICE_FINGERPRINT_MAX),
    title: _bounded(menu.title, TITLE_MAX),
    options,
  };
}

/**
 * choice — one item per session waiting on a choice (AskUserQuestion / plan wait).
 *
 * This adapter reads nothing per session (the wait state rides the session row itself), so every
 * LISTED session is observed.
 */
function choiceAsks({ sessions, machine, machineName }) {
  const items = [];
  const observedSessionIds = [];
  for (const session of _iter(sessions)) {
    if (!session || !session.id) continue;
    observedSessionIds.push(_text(session.id));
    if (session._waitingForInput !== true || session._waitingForInputReason !== 'choice') continue;
    // The menu the wait-state reconcile captured (server/parts/30-wait-state.js). Only
    // a single-select menu makes the ask answerable from the row; anything else (or no capture at all —
    // a session that went to `choice` through another raiser) stays Go-to-session only, exactly as
    // before. Re-validating through `ownerAskChoiceFromMenu` keeps ONE definition of "usable".
    const choice = ownerAskChoiceFromMenu(session._waitingForInputChoice);
    items.push({
      id: `choice:${_text(session.id)}`,
      kind: 'choice',
      machine,
      machineName,
      sessionId: _text(session.id),
      sessionLabel: _sessionLabel(session),
      title: _bounded((choice && choice.title) || session._waitingForInputMessage || 'Waiting for your answer', TITLE_MAX),
      detail: '',
      createdAt: _ms(session._waitingForInputAt),
      expiresAt: null,
      actions: choice ? ['choose', 'open'] : ['open'],
      ...(choice ? { choice } : {}),
      ref: {},
    });
  }
  return { items, observedSessionIds };
}

// ---------------------------------------------------------------------------------------------
// The AUTHENTICATED control-socket rule,
// at module scope for the same reason as the dismissal rules below — `createOwnerAskOutbox`'s
// function-size budget (docs/contributing/function-size.md). It closes over NOTHING the factory owns:
// its only outside reference is the module-level peer-control scope constant, so every caller inside
// the factory passes the same socket it always did and no behaviour changes.
// ---------------------------------------------------------------------------------------------

/** A CONTROL socket is one `server/init/08.js` resolved an AUTHENTICATED peer-control principal
 *  onto. `ws.peerLink` is an advisory request header, never an auth input, so it alone admitted a frame
 *  to ANY client that declared it — including one refused a moment later with 4001. */
function _isControlSocket(ws) {
  if (!ws || ws.readyState !== 1 || ws.peerLink !== 'control') return false;
  const auth = ws.auth;
  if (!auth || auth.authenticated !== true) return false;
  const scopes = auth.scopes;
  if (scopes instanceof Set) return scopes.has(PEER_CONTROL_SCOPE);
  return Array.isArray(scopes) && scopes.includes(PEER_CONTROL_SCOPE);
}

// ---------------------------------------------------------------------------------------------
// The CARD fan-out ORDER.
// The outbox fans one frame out to every hub CONTROL socket; presence decides which hub is served
// FIRST ("first, never only" — never which ones, and never whether). Everything here is at module
// scope so `createOwnerAskOutbox` keeps its function-size budget (docs/contributing/function-size.md);
// the factory hands its own sockets and its own presence seam in.
// ---------------------------------------------------------------------------------------------

/** Read the INJECTED presence seam, or null when it is absent (HANDLE: presence is
 *  advisory). This module never loads the presence runtime itself — see the DI note above. */
function _readPresenceView(seam) {
  try {
    return typeof seam === 'function' ? seam() : (seam === undefined ? null : seam);
  } catch {
    // HANDLE: a throwing seam routes nothing — the fan-out order stays exactly as it is today.
    return null;
  }
}

/** The AUTHENTICATED peer instance id of an inbound control socket (`ws.auth.peerInstanceId`, never a
 *  request header — the same read lib/owner-presence-link.js:81 makes). */
function _controlSocketInstanceId(ws) {
  const auth = ws && ws.auth;
  if (!auth) return '';
  return _text(auth.peerInstanceId || auth.peer_instance_id).trim();
}

/**
 * Reorder `sockets` so the hub whose machine hosts the owner's ACTIVE surface is served FIRST
 * (`lib/owner-route.js#ownerRouteTargets`). Presence may only REORDER: every socket handed in is
 * still sent to whatever the view says, a target the caller has no socket for is dropped (nothing can
 * be delivered to a machine with no link), and a socket whose instanceId is unknown keeps its
 * relative place. Routed rows map back to sockets by a per-machine FIFO, so a duplicate or unknown id
 * can never steal another socket's place.
 */
function _orderSocketsByRoute(sockets, presenceView, routeTargets) {
  const list = Array.isArray(sockets) ? sockets : [..._iter(sockets)];
  // DI: no routing seam injected -> the fan-out keeps today's order EXACTLY. This module
  // never requires lib/owner-route.js itself (see the DI note at the top); boot hands the real
  // `ownerRouteTargets` in.
  if (list.length < 2 || typeof routeTargets !== 'function') return list;
  const targets = list.map((ws) => ({
    machine: _controlSocketInstanceId(ws), surfaceId: null, channel: 'card',
  }));
  const routed = routeTargets({
    kind: 'approval', severity: 'high', presenceView, currentTargets: targets,
  });
  const byMachine = new Map();
  for (let i = 0; i < list.length; i += 1) {
    const key = targets[i].machine;
    if (!byMachine.has(key)) byMachine.set(key, []);
    byMachine.get(key).push(list[i]);
  }
  const ordered = [];
  const placed = new Set();
  for (const row of routed) {
    if (row.channel !== 'card') continue;
    const queue = byMachine.get(row.machine);
    if (!queue || !queue.length) continue; // an ADDED active-machine target: no socket to deliver to
    const ws = queue.shift();
    if (placed.has(ws)) continue;
    placed.add(ws);
    ordered.push(ws);
  }
  // Anything the routed list did not place keeps today's relative order (never dropped).
  for (const ws of list) if (!placed.has(ws)) ordered.push(ws);
  return ordered;
}

/** The control sockets a frame is fanned out to, ACTIVE hub first: the AUTHENTICATED peer-control
 *  sockets only, ordered by the injected presence seam. */
function _controlSocketsForSend(candidateSockets, readPresenceView, routeTargets) {
  const sockets = [];
  for (const ws of _iter(candidateSockets)) {
    // A browser socket (no peer link) and a viewer socket never receive this frame, whatever
    // the caller handed in. Double-filtering is deliberate: the fan-out is the one place a leak would
    // put another session's prompt on a phone.
    if (!_isControlSocket(ws)) continue;
    sockets.push(ws);
  }
  return _orderSocketsByRoute(sockets, _readPresenceView(readPresenceView), routeTargets);
}

// ---------------------------------------------------------------------------------------------
// The dismissal set's PURE rules, at module scope so `createOwnerAskOutbox` stays
// inside its function-size budget (docs/contributing/function-size.md). Each one takes the caller's
// `dismissed` Map (and `log`/`max`) EXPLICITLY — none of them reads a socket, a timer or a store, and
// lifting them out of the factory changes no behaviour: the Map they mutate is the same object the
// factory owns, and every log line is the one the factory used to write.
// ---------------------------------------------------------------------------------------------

/**
 * The kind a dismissal's id belongs to, read off its `kind:` prefix (`question:q1` -> `question`).
 * DERIVED, never stored: `_pruneDismissals` reads the rule off this prefix, so a row written by an
 * older build (no sessionId) is treated exactly like a new one (backfills the session).
 *
 * @returns {string} one of OWNER_ASK_KINDS, or '' for an id with no recognisable prefix
 */
function _dismissKindOf(id) {
  const text = _text(id);
  const index = text.indexOf(':');
  if (index <= 0) return '';
  const prefix = text.slice(0, index);
  return OWNER_ASK_KINDS.includes(prefix) ? prefix : '';
}

/**
 * Fill a missing `sessionId` from the first collected item with that id. A row an older build
 * wrote names no session, and pruning can only drop a session-scoped dismissal whose session it can name
 * — so without this an old row would be immortal. Nothing else about the row moves.
 *
 * @param {Map<string, object>} dismissed the factory's dismissal set (mutated in place)
 * @param {Array<object>} items every collected item this round (the source of a session)
 * @returns {boolean} whether any row changed, so the caller can persist the richer rows
 */
function _backfillDismissalSessions(dismissed, items) {
  let changed = false;
  for (const entry of dismissed.values()) {
    if (entry.sessionId) continue;
    for (const ask of items) {
      if (_text(ask && ask.id).trim() !== entry.id) continue;
      const sessionId = _text(ask && ask.sessionId).trim().slice(0, DISMISS_SESSION_MAX);
      if (!sessionId) continue;
      entry.sessionId = sessionId;
      changed = true;
      break;
    }
  }
  return changed;
}

/**
 * Keep at most `max` rows by dropping the OLDEST by `at` first. Age-based expiry is rejected (a
 * dismissal must not resurrect a still-open ask just because time passed), so this is a size bound
 * only — the order is the `at` stamp the row was written with.
 *
 * @param {Map<string, object>} dismissed the factory's dismissal set (mutated in place)
 * @param {number} max the row cap (DISMISS_MAX)
 * @param {(message: string) => void} log the factory's reporter
 * @returns {boolean} whether anything was dropped
 */
function _trimDismissals(dismissed, max, log) {
  if (dismissed.size <= max) return false;
  const oldestFirst = [...dismissed.entries()].sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
  const excess = dismissed.size - max;
  for (let index = 0; index < excess; index += 1) {
    const [key, entry] = oldestFirst[index];
    dismissed.delete(key);
    log(`[owner-asks] dismissal pruned ${entry.id}: beyond ${max} rows`);
  }
  return true;
}

/**
 * Drop a dismissal only on POSITIVE EVIDENCE — never on silence.
 *
 * THREE THINGS MUST HOLD, and each of them was violated by the incident:
 *   (a) the dismissal's KIND answered this round — a source that threw contributed an EMPTY list,
 *       which looks exactly like "this kind has no asks any more"; pruning on that would drop (and
 *       PERSIST the drop of) every dismissal of that kind, so one transient fault would resurrect
 *       every ask the owner had already dismissed;
 *   (b) the row's `sessionId` is in that kind's `observedSessionIds` — the session was LISTED and its
 *       per-session read did NOT throw. A session that is not listed this round (not yet restored
 *       during boot, parked) contributes nothing, and "we did not look" is not "it is gone";
 *   (c) the id is absent from the collected items.
 *
 * A LEGACY array answer (`observedByKind` value `null`) carries no session evidence, so a
 * session-scoped kind answering that way keeps today's kind-wide rule — the contract `_readSource`
 * documents. An id with no recognisable prefix (a row an older build wrote) is pruned only once EVERY
 * source has answered, so a fault cannot resurrect it either.
 *
 * @param {Map<string, object>} dismissed the factory's dismissal set (mutated in place)
 * @param {Array<object>} items every raw item this collection gathered (dismissed ones included)
 * @param {Map<string, Set<string>|null>} observedByKind the kinds whose source answered, and what each
 *   one could actually see (`null` = a legacy kind-wide array answer)
 * @param {(message: string) => void} log the factory's reporter (one line per prune)
 * @returns {boolean} whether any row was dropped, so the caller can persist the pruned set
 */
function _pruneDismissals(dismissed, items, observedByKind, log) {
  if (dismissed.size === 0) return false;
  const present = new Set();
  for (const ask of items) {
    const id = _text(ask && ask.id).trim();
    if (id) present.add(id);
  }
  let dropped = false;
  const allAnswered = observedByKind.size === OWNER_ASK_KINDS.length;
  for (const [key, entry] of [...dismissed]) {
    const kind = _dismissKindOf(entry.id);
    const observed = kind ? observedByKind.get(kind) : null;
    if (kind) {
      if (!observedByKind.has(kind)) continue; // (a) did not answer — keep it untouched
      // (b) session-scoped positive evidence: an unlisted session (or one whose read threw) is not
      // evidence of absence, and a row with no sessionId never prunes this way.
      if (observed && !observed.has(entry.sessionId)) continue;
    } else if (!allAnswered) {
      continue;
    }
    if (present.has(entry.id)) continue; // (c) still open — keep it
    dismissed.delete(key);
    dropped = true;
    // One line per prune, naming the reason, so the next report is checkable.
    const reason = !kind
      ? 'absent from every kind'
      : observed ? `absent from ${kind} (session ${entry.sessionId} observed)` : `absent from ${kind}`;
    log(`[owner-asks] dismissal pruned ${entry.id}: ${reason}`);
  }
  return dropped;
}

// ---------------------------------------------------------------------------------------------
// The outbox
// ---------------------------------------------------------------------------------------------

/**
 * Notify a sibling outbox (the phone-pairing
 * push, lib/phone-pairing-push.js) that a freshly AUTHENTICATED control socket just opened, through the
 * `deps.onControlSocketOpen` seam handed to `createOwnerAskOutbox`. Module-level so the seam is read from
 * `deps` at the call site (nested `sendTo` is subtracted from the outbox's own-line budget) and a sibling
 * throw is REPORTED, never allowed to suppress the owner-ask snapshot this socket is owed. Absent hook =
 * exactly today's behaviour.
 *
 * @param {Function|null|undefined} hook the injected `onControlSocketOpen(ws)`
 * @param {object} ws the freshly opened control socket
 * @param {Function} log the outbox's one-line reporter
 */
function _notifyControlSocketOpen(hook, ws, log) {
  if (typeof hook !== 'function') return;
  try {
    hook(ws);
  } catch (error) {
    // REPORT: a sibling outbox's fault must never suppress this socket's owner-ask snapshot
    log(`[owner-asks] control-socket-open hook failed: ${(error && error.message) || error}`);
  }
}

/**
 * The producer. See the header for the contract; `deps` is the whole world (no globals are read).
 *
 * @param {object} deps
 * @param {() => string} [deps.selfInstanceId] this machine's instance id (the frame's `machine`)
 * @param {() => string} [deps.selfName] this machine's display name (the frame's `machineName`)
 * @param {object} deps.sources `{approval, grant, question, access, choice}` -> OwnerAsk[]
 * @param {() => Iterable} [deps.controlSockets] candidate hub sockets (this module filters to
 *   `peerLink === 'control'` + `readyState === 1`, so a caller may hand in every client)
 * @param {(ws, json: string) => void} [deps.send] the WS write (`wsOutbound._wsSend`)
 * @param {(frame: object) => void} [deps.onChange] fired after a flush that CHANGED the set — the HUB
 *   side's local-change notifier (`lib/owner-asks-hub.js` `onLocalChange`), so this machine's own
 *   browsers learn about its own asks without waiting for a peer's frame
 * @param {object|null} [deps.decideTokens] the box's decide-token store (`lib/owner-ask-decide-tokens.js`). When present, a
 *   HOOK-PARK approval ask that is being sent to a CONTROL socket which arrived on this machine's own
 *   pool uplink carries a per-socket `decideToken`; every other socket's copy, and this machine's own
 *   `snapshot()`, are byte-identical to today. `null` = off (no token is ever minted).
 * @param {Function|null} [deps.routeTargets] the CARD fan-out ORDER router
 *   (`lib/owner-route.js#ownerRouteTargets`), INJECTED — this module never requires it (DI note at the
 *   top). Absent (the default), the fan-out keeps today's order exactly. Presence may only reorder:
 *   every control socket is still sent to, never dropped and never deferred.
 * @param {(() => object|null)|object|null} [deps.presenceView] the presence
 *   seam `deps.routeTargets` ORDERS by — a function returning the view, or a literal view; absent, the
 *   router sees no presence and keeps today's order. Also injected, never loaded here.
 */
function createOwnerAskOutbox(deps = {}) {
  const {
    selfInstanceId = () => '',
    selfName = () => '',
    sources = {},
    controlSockets = () => [],
    send = () => {},
    now = Date.now,
    // The doc dep names verbatim. The defaults read `global.*` for the reason
    // lib/worktree-job-waiters.js does: `setTimeout = setTimeout` in a destructuring pattern is a
    // TDZ self-reference, and the call sites must read as bare `setTimeout(`/`setInterval(` so the
    // two waits this module owns (the debounce and the keepalive) are visible stabilization surfaces
    // (tools/stabilization-lint.js) and registered in release/ownership-registry.json.
    setTimeout = global.setTimeout,
    clearTimeout = global.clearTimeout,
    setInterval = global.setInterval,
    clearInterval = global.clearInterval,
    randomUUID = () => require('node:crypto').randomUUID(),
    onChange = null,
    decideTokens = null,
    // The OWNING machine's ask ledger (`lib/owner-ask-ledger.js`); null = none.
    ledger = null,
    // The phone-push subscription count reader for THIS machine
    // (`mobileNotifications.subscriptionCount`); absent = the frame carries no `push` field.
    pushSubscriptions = null,
    // This Mac's per-Mac decline NOTE reader (`Array<{machine,rowId,text}>`);
    // absent, empty or throwing = the frame carries no `permissionNotes` field.
    permissionNotes = null,
    // Persistence of the dismissed set (`dismiss` below): `{ load(): Array<{id, fingerprint}>|Promise<…>,
    // save(list): void|Promise }`. Either may be synchronous (a unit test) or promise-returning (the boot
    // wiring in lib/api/owner-asks.js, whose store reads/writes through fs/promises so it stays off the
    // main thread — bin/main-thread-lint.js). The default is absent, so a unit test drives dismissals
    // purely in memory.
    dismissStore = null,
    log = (message) => console.warn(message),
    debounceMs = OWNER_ASKS_DEBOUNCE_MS,
    keepaliveMs = OWNER_ASKS_KEEPALIVE_MS,
    maxItems = OWNER_ASKS_MAX_ITEMS,
  } = deps;

  const bootId = _text(randomUUID());
  // `seq` is monotonic per bootId. 0 is the "no snapshot sent yet" id, so the first real frame
  // is 1 — a hub can tell a never-framed machine from a framed one.
  let seq = 0;
  // The last SENT payload, minus `seq`/`at` (which must not make an unchanged set look changed).
  let lastKey = null;
  let debounceTimer = null;
  let stopped = false;
  // The per-source log throttle. Module-lifetime, one entry per source that ever threw.
  const sourceErrorLoggedAt = new Map();

  /**
   * Read one source.
   *
   * Two answer shapes are accepted, so a caller that still hands in the legacy array keeps working:
   *   * `Array` — KIND-WIDE evidence: the kind answered and nothing more is known, so today's rule
   *     applies to it (a dismissal of an answering kind whose id is absent is pruned).
   *   * `{items, observedSessionIds}` — POSITIVE evidence: `observedSessionIds` names the sessions
   *     this round actually read, so an unlisted session (or one whose read threw) never prunes.
   *
   * @param {string} name the kind
   * @param {Array<object>} out every raw item gathered so far (appended to)
   * @param {Map<string, Set<string>|null>} observedByKind one row per ANSWERING kind — `null` for a
   *   legacy array answer, else the `Set` of session ids that kind read
   * @returns {boolean} whether this kind produced a trustworthy answer this round — a kind whose source
   *   threw (or was not wired) contributes nothing, so its dismissals must NOT be pruned
   */
  function _readSource(name, out, observedByKind) {
    const source = sources[name];
    if (typeof source !== 'function') return false;
    try {
      const result = source();
      let items = result;
      let observed = null;
      if (result && !Array.isArray(result) && typeof result === 'object') {
        items = result.items;
        observed = new Set(
          (Array.isArray(result.observedSessionIds) ? result.observedSessionIds : [])
            .map((id) => _text(id).trim())
            .filter((id) => !!id),
        );
      }
      if (!Array.isArray(items)) return false;
      out.push(...items);
      observedByKind.set(name, observed);
      return true;
    } catch (error) {
      const at = Number(now()) || 0;
      const last = sourceErrorLoggedAt.get(name);
      // `undefined` (never failed) is NOT the same as "failed at time 0": a clock whose origin is not
      // epoch (a test's fake clock) would otherwise swallow the first report entirely.
      if (last === undefined || at - last >= SOURCE_ERROR_LOG_INTERVAL_MS) {
        sourceErrorLoggedAt.set(name, at);
        // REPORT: a throwing producer contributes nothing to THIS frame; the other four kinds and
        // the next debounce are unaffected.
        log(`[owner-asks] source ${name} failed: ${(error && error.message) || error}`);
      }
      return false;
    }
  }

  // ---- dismissals: "Go to session" HIDES an item; it never answers it --------------------------
  //
  // The owner has seen the context and may choose not to respond, so an item leaves the pill without
  // being resolved: an approval stays pending in its session, an owner question stays open for its
  // agent. The KEY is the ask id, plus (for a `choice`) the menu fingerprint — `choice:<sessionId>`
  // names every menu of one session, so a NEW menu must show again. A dismissal is persisted as
  // `{id, fingerprint, sessionId, at}` so it survives a restart with the session it names.
  //
  // PRUNE, and this is the incident: "the ask is gone" and "the session was not looked at" are
  // DIFFERENT facts and must not be collapsed. A session-scoped kind prunes its dismissals only on
  // POSITIVE evidence — the kind answered this round, the row's session is in that kind's
  // `observedSessionIds`, and the id is absent. Silence (a kind that threw, a session that was not
  // listed, a per-session read that threw) is never evidence, so it never prunes.
  const dismissed = new Map(); // dismissal key -> { id, fingerprint, sessionId, at }
  const loadDismissals = dismissStore && typeof dismissStore.load === 'function' ? dismissStore.load : () => [];
  const saveDismissals = dismissStore && typeof dismissStore.save === 'function' ? dismissStore.save : () => {};

  function _dismissKeyFor(id, fingerprint) {
    return fingerprint ? `${id}\u0000${fingerprint}` : id;
  }

  /** The extra half of a `choice` ask's dismissal key; '' for every other kind. */
  function _menuFingerprintOf(ask) {
    if (!ask || _text(ask.kind) !== 'choice') return '';
    const choice = ask.choice && typeof ask.choice === 'object' ? ask.choice : null;
    return _text(choice && choice.fingerprint).trim().slice(0, CHOICE_FINGERPRINT_MAX);
  }

  function _persistDismissals() {
    // The row is `{id, fingerprint, sessionId, at}` — the session is what the prune needs, and
    // `at` is what the cap orders by.
    const list = [...dismissed.values()].map((entry) => ({
      id: entry.id, fingerprint: entry.fingerprint, sessionId: entry.sessionId, at: entry.at,
    }));
    const report = (error) => log(`[owner-asks] dismissal store save failed: ${(error && error.message) || error}`);
    try {
      const pending = saveDismissals(list);
      // The boot store writes through fs/promises (the main-thread lint forbids a new sync write in
      // lib/**), so its save() answers a promise; a rejection must be observed HERE, because the
      // try/catch below only sees a synchronous throw. A unit test's sync store returns undefined, which
      // is not thenable, so this is a no-op for it.
      if (pending && typeof pending.then === 'function') pending.then(undefined, report);
    } catch (error) {
      // REPORT: persistence is best-effort — the in-memory dismissal still hides the item this boot
      report(error);
    }
  }

  /**
   * Merge persisted `[{id, fingerprint, sessionId, at}]` rows into the dismissal set (both the sync and
   * async paths). A row an older build wrote carries no `sessionId`: it merges with `''`, and
   * is backfilled from the next collect's own items before any prune can look at it.
   *
   * @returns {number} how many rows were actually restored, so the async path can push a frame only when
   *   there is something to announce
   */
  function _mergeStoredDismissals(rows) {
    let merged = 0;
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row !== 'object') continue;
      const id = _text(row.id).trim().slice(0, DISMISS_ID_MAX);
      if (!id) continue;
      const fingerprint = _text(row.fingerprint).trim().slice(0, CHOICE_FINGERPRINT_MAX);
      const sessionId = _text(row.sessionId).trim().slice(0, DISMISS_SESSION_MAX);
      dismissed.set(_dismissKeyFor(id, fingerprint), { id, fingerprint, sessionId, at: _ms(row.at) });
      merged += 1;
    }
    return merged;
  }

  function _loadStoredDismissals() {
    let rows = null;
    try {
      rows = loadDismissals();
    } catch (error) {
      // REPORT: an unreadable store starts EMPTY (an ask is shown again rather than hidden forever)
      log(`[owner-asks] dismissal store load failed: ${(error && error.message) || error}`);
      return;
    }
    // The boot store reads through fs/promises (main-thread lint), so its load() answers a promise.
    // Merge once it settles and markDirty (only when something was actually restored), so every hub
    // learns the restored set; a unit test's sync store returns the array directly and is merged in place.
    if (rows && typeof rows.then === 'function') {
      rows.then(
        (resolved) => { if (_mergeStoredDismissals(resolved) > 0) markDirty(); },
        (error) => log(`[owner-asks] dismissal store load failed: ${(error && error.message) || error}`),
      );
      return;
    }
    _mergeStoredDismissals(rows);
  }

  function _isDismissed(ask) {
    if (dismissed.size === 0) return false;
    const id = _text(ask && ask.id).trim();
    if (!id) return false;
    return dismissed.has(_dismissKeyFor(id, _menuFingerprintOf(ask)));
  }

  /**
   * Hide `id` (with the menu `fingerprint` of a `choice` ask, and the `sessionId` the ask belongs to)
   * from every snapshot frame: the owner has seen the item and may choose not to answer. The ask behind
   * it is untouched — nothing is resolved, no attention is cleared. Triggers the usual debounced change →
   * frame push, so every hub, browser and phone drops the item within ~debounceMs.
   *
   * @param {string} id the ask id (`question:q1`)
   * @param {string} [fingerprint] the `choice` menu fingerprint (the second half of the key)
   * @param {string} [sessionId] the session the ask belongs to, so it can be pruned later; a caller
   *   that does not know it passes nothing and the next collect backfills it from the item
   * @returns {boolean} whether the dismissal was recorded (false only for an empty id)
   */
  function dismiss(id, fingerprint = '', sessionId = '') {
    const valueId = _text(id).trim().slice(0, DISMISS_ID_MAX);
    if (!valueId) return false;
    const menu = _text(fingerprint).trim().slice(0, CHOICE_FINGERPRINT_MAX);
    const session = _text(sessionId).trim().slice(0, DISMISS_SESSION_MAX);
    dismissed.set(_dismissKeyFor(valueId, menu), { id: valueId, fingerprint: menu, sessionId: session, at: _ms(now()) });
    _trimDismissals(dismissed, DISMISS_MAX, log); // The cap is part of the write, so no later read can see an unbounded set
    _persistDismissals();
    // One line per dismiss — the incident had no record of whether a click ever reached the server.
    log(`[owner-asks] dismissed ${valueId} session=${session}`);
    markDirty();
    return true;
  }

  _loadStoredDismissals();

  /** Every kind's items, oldest first, capped, dismissals hidden. Content only — no `seq`, no `at`. */
  function _collect() {
    const machine = _text(selfInstanceId());
    const machineName = _text(selfName());
    const items = [];
    const observedByKind = new Map();
    for (const name of OWNER_ASK_KINDS) {
      _readSource(name, items, observedByKind);
    }
    const sorted = items.slice().sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    // Prune against every RAW item first: a dismissed item is still in `sorted`, so its own dismissal
    // cannot be dropped by the very filter it applies — and only on positive evidence (`_pruneDismissals`),
    // so a source fault, an unlisted session or a per-session read fault cannot resurrect a dismissed ask.
    const backfilled = _backfillDismissalSessions(dismissed, sorted); // Backfill before the prune can look at a row
    if (_pruneDismissals(dismissed, sorted, observedByKind, log)) _persistDismissals();
    if (backfilled) _persistDismissals(); // the richer rows survive the restart too
    const visible = sorted.filter((ask) => !_isDismissed(ask));
    // An ask that left the set (settled, expired, session gone) takes its decide tokens with
    // it. Pruned on the SAME round the set is rebuilt, so a stale token can never outlive its ask.
    if (decideTokens && typeof decideTokens.retain === 'function') {
      try {
        decideTokens.retain(visible.map((ask) => _text(ask && ask.id)));
      } catch { /* expected: a token-store fault must never break a frame build */ }
    }
    // Every visible ask carries its `shortRef` (pure), and — once the
    // sweep has fired for it — its `unseenSince`. Then the ledger observes the round: a new id is
    // `raised`, an id that left the set without a decision is `ended`. Like the decide-token retain
    // above, a ledger fault is REPORTED and never breaks the frame build (bookkeeping, not
    // authority).
    // An exec card ABSORBS its read twin, so the read row's
    // ask id is emitted by nobody and the ledger never learned its ref — a refusal naming that ref then
    // answered `ask_not_found`. The card carries the absorbed row's id (`ref.readPendingId`), so we tell
    // the ledger that `access:<readPendingId>` is an ALIAS of the card: the ref resolves to the card and
    // reports the card's state. Derived here (the ONE feeder of `observe`) so it survives a restart as
    // soon as the first round runs; a row without the field contributes no alias.
    const aliases = [];
    for (const ask of visible) {
      const ref = ask && ask.ref;
      const readId = ref ? _text(ref.readPendingId) : '';
      if (!readId) continue;
      const id = _text(ask.id);
      const cut = id.indexOf(':');
      aliases.push({ id: cut >= 0 ? `${id.slice(0, cut + 1)}${readId}` : readId, of: id });
    }
    for (const ask of visible) {
      if (!ask || typeof ask !== 'object') continue;
      ask.shortRef = ownerAskShortRef(_text(ask.id));
      const since = ledger ? ledger.unseenSinceFor(_text(ask.id)) : 0;
      if (since) ask.unseenSince = since;
    }
    if (ledger && typeof ledger.observe === 'function') {
      try {
        ledger.observe(visible, { aliases });
      } catch (error) {
        // REPORT: a ledger fault must never break a frame build
        log(`[owner-asks] ledger observe failed: ${(error && error.message) || error}`);
      }
    }
    const truncated = visible.length > maxItems;
    return {
      machine, machineName, asks: truncated ? visible.slice(0, maxItems) : visible, truncated,
    };
  }

  function _frameFor(collected, frameSeq) {
    const frame = {
      type: 'owner-asks',
      machine: collected.machine,
      machineName: collected.machineName,
      bootId,
      seq: frameSeq,
      at: Number(now()) || 0,
      asks: collected.asks,
      truncated: collected.truncated,
    };
    // `push` + `permissionNotes` ride the frame; both are ABSENT when
    // unread, never `null`/`[]` (lib/owner-asks-frame-extras.js).
    return Object.assign(frame, frameExtrasFor({ pushSubscriptions, permissionNotes, log }));
  }

  function _keyFor(collected) {
    return JSON.stringify([collected.machine, collected.machineName, collected.asks, collected.truncated]);
  }

  /** This socket's copy of `frame` — see `lib/owner-ask-decide-tokens.js frameForSocket`,
   *  which owns the minting rule (only this machine's OWN uplink control socket is handed a token, one
   *  per hook-park approval ask). With no store wired this is the frame itself, byte-identically. */
  function _frameForSocket(frame, ws) {
    if (!decideTokens || typeof decideTokens.frameForSocket !== 'function') return frame;
    return decideTokens.frameForSocket(frame, ws);
  }

  function _sendAll(frame) {
    // Fast path: with no token store wired, one shared serialization — byte-identical to before.
    const shared = decideTokens ? null : JSON.stringify(frame);
    // `deps.routeTargets` (lib/owner-route.js#ownerRouteTargets) and
    // `deps.presenceView` are the INJECTED CARD fan-out ORDER seam — the router and a view (a function
    // returning the view, or a literal view). Both are absent by default, and the fan-out then keeps
    // today's order exactly; the boot wiring supplies the real pair.
    for (const ws of _controlSocketsForSend(controlSockets(), deps.presenceView, deps.routeTargets)) {
      try {
        send(ws, shared || JSON.stringify(_frameForSocket(frame, ws)));
      } catch (error) {
        // REPORT: one dead hub socket must never fail the frame for the others
        log(`[owner-asks] send failed: ${(error && error.message) || error}`);
      }
    }
  }

  /** The outbox's current frame: fresh content, the current `seq`. Never mutates the sequence. */
  function snapshot() {
    return _frameFor(_collect(), seq);
  }

  /** Recompute; send to every control socket iff the CONTENT changed. */
  function _flush() {
    const collected = _collect();
    const key = _keyFor(collected);
    if (key === lastKey) return false;
    lastKey = key;
    seq += 1;
    const frame = _frameFor(collected, seq);
    _sendAll(frame);
    if (typeof onChange === 'function') {
      try {
        onChange(frame);
      } catch (error) {
        // REPORT: the hub's local fan-out is best-effort — a fault there must not stop the frames
        log(`[owner-asks] change hook failed: ${(error && error.message) || error}`);
      }
    }
    return true;
  }

  /** A producer changed. Debounced: three calls inside one window send exactly one frame. */
  function markDirty() {
    if (stopped || debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      _flush();
    }, debounceMs);
    if (debounceTimer && typeof debounceTimer.unref === 'function') debounceTimer.unref();
  }

  /**
   * The immediate snapshot a newly opened control socket gets.
   *
   * REPAIR FIRST. If a producer changed without ever calling `markDirty` — a missed hook — the
   * content would differ while `seq` did not, and a hub would IGNORE the frame (`seq <= existing.seq`,
   * lib/owner-asks-hub.js). So the flush runs first: when the content moved it bumps `seq` and fans the
   * new frame out to every control socket, this one included (a socket opened through
   * server/parts/27-state-sync.js is already in `wss.clients` when this is called).
   */
  function sendTo(ws) {
    if (!_isControlSocket(ws)) return;
    // A sibling outbox (the phone-pairing push,
    // lib/phone-pairing-push.js) rides this same post-auth socket-open point. It is notified through the
    // injected `deps.onControlSocketOpen` seam — read here, not destructured, and isolated by the
    // module-level helper, so a sibling fault can never suppress this socket's owner-ask snapshot and
    // lib/owner-asks.js keeps its own-line budget.
    _notifyControlSocketOpen(deps.onControlSocketOpen, ws, log);
    // A changed set was just broadcast to controlSockets(); `ws` got it only if it is already listed
    // there (ws's handleUpgrade adds it before our callback today — do not depend on that).
    if (_flush() && [..._iter(controlSockets())].includes(ws)) return;
    // Nothing changed: hand this socket the current frame (unchanged seq), with this
    // socket's own decide token when it arrived on the pool uplink.
    try {
      send(ws, JSON.stringify(_frameForSocket(snapshot(), ws)));
    } catch (error) {
      // REPORT: a hub socket that died mid-open is not a machine fault
      log(`[owner-asks] sendTo failed: ${(error && error.message) || error}`);
    }
  }

  /**
   * A decide token was just CONSUMED (admitted or refused), so the hub's copy is
   * dead while the ask is still open. Republish the CURRENT set to the uplink named by `linkInstanceId`
   * with a BUMPED `seq` (the hub drops `seq <= existing.seq`, so an unchanged-seq resend is a no-op)
   * and a freshly minted token. Targeted, not a fan-out; true when at least one socket was written.
   */
  function refreshTokens(linkInstanceId) {
    const link = _text(linkInstanceId).trim();
    if (!link || stopped) return false;
    const collected = _collect();
    lastKey = _keyFor(collected);
    seq += 1;
    const frame = _frameFor(collected, seq);
    let written = 0;
    for (const ws of _iter(controlSockets())) {
      if (!_isControlSocket(ws)) continue;
      if (_text(ws.reachLinkInstanceId).trim() !== link) continue;
      try {
        send(ws, JSON.stringify(_frameForSocket(frame, ws)));
        written += 1;
      } catch (error) {
        // REPORT: one dead uplink socket must never stop the repair for the others
        log(`[owner-asks] refreshTokens send failed: ${(error && error.message) || error}`);
      }
    }
    return written > 0;
  }

  /**
   * The 30 s heartbeat. REPAIR FIRST, for the reason `sendTo` documents — a keepalive that
   * re-sent a stale `seq` could never fix a missed producer hook, because the hub drops it. Only
   * an UNCHANGED set is re-sent verbatim (same seq, so a hub that merely missed a debounce converges).
   */
  function _keepaliveTick() {
    if (stopped) return;
    if (_flush()) return;
    _sendAll(snapshot());
  }

  const keepaliveTimer = setInterval(_keepaliveTick, keepaliveMs);
  if (keepaliveTimer && typeof keepaliveTimer.unref === 'function') keepaliveTimer.unref();

  function stop() {
    stopped = true;
    if (debounceTimer) {
      try { clearTimeout(debounceTimer); } catch { /* expected: the timer already fired or died with its realm */ }
      debounceTimer = null;
    }
    try { clearInterval(keepaliveTimer); } catch { /* expected: the interval already died with its realm */ }
  }

  /** The AUTHENTICATED control sockets — the status read's `hubsConnected`. */
  const controlSocketCount = () => [..._iter(controlSockets())].filter((ws) => _isControlSocket(ws)).length;

  return Object.freeze({ markDirty, sendTo, snapshot, refreshTokens, stop, dismiss, controlSocketCount });
}

/** The flag-aware constructor — `null` (and no timers) when the lane is off. */
function createOwnerAskOutboxIfEnabled(deps = {}, env = process.env) {
  if (!ownerAsksEnabled(env)) return null;
  return createOwnerAskOutbox(deps);
}

// ---------------------------------------------------------------------------------------------
// The process's one outbox, for the dirty hooks of producer modules that are NOT wired next to the
// boot block. lib/** may not require `server/**` (lint/dependency-rules.json's `backend` ladder), so
// lib/api/programs/parts/03-register.js's grant/question hooks cannot read the server's `S`: the boot
// wiring publishes the outbox here instead (server/init/13.js), and a producer reads it back.
// ---------------------------------------------------------------------------------------------

let _activeOutbox = null;

/** Publish this process's outbox for the producer dirty hooks; anything else clears it. */
function setActiveOutbox(outbox) {
  _activeOutbox = outbox && typeof outbox.markDirty === 'function' ? outbox : null;
}

/** The process's outbox, or null when the lane is off / not booted yet. */
function activeOutbox() {
  return _activeOutbox;
}

module.exports = {
  OWNER_ASKS_DEBOUNCE_MS,
  OWNER_ASKS_KEEPALIVE_MS,
  OWNER_ASKS_MAX_ITEMS,
  OWNER_ASK_KINDS,
  SOURCE_ERROR_LOG_INTERVAL_MS,
  DISMISS_ID_MAX,
  DISMISS_SESSION_MAX,
  DISMISS_MAX,
  ownerAsksEnabled,
  approvalAsks,
  grantAsks,
  questionAsks,
  accessAsks,
  choiceAsks,
  ownerAskChoiceFromMenu, permissionAsks, permissionNotes, PERMISSION_ASK_REFRESH_MS, machineJoinAsks, trafficAsks,
  createOwnerAskOutbox,
  createOwnerAskOutboxIfEnabled,
  setActiveOutbox,
  activeOutbox,
  // Exported UNCHANGED so the
  // phone-pairing outbox (lib/phone-pairing-push.js) reuses the one authenticated-control-socket rule
  // and the one fan-out filter instead of copying them.
  _isControlSocket,
  _controlSocketsForSend,
};
