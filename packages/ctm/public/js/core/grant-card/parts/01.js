// @split-classic-member v3 packages/ctm/public/js/core/grant-card.js 1
// @split-classic-source-sha256 d355059762fc854bfb272d3bbfbefa7feca1b820f37f7f49507c85c6377c4755
//@provides: GRANT_CARD_POLL_MS, GRANT_COUNT_POLL_MS, GRANT_POLL_BACKOFF_MAX_MS, grantPollIntervalFor, GRANT_CARD_DISMISS_MS, GRANT_CARD_DECISIONS, GRANT_CARD_CONTAINER_ID, renderGrantCards, bindGrantCards, decideGrant, decideGrantGroup, programRoleOf, rowPendingGrantsOf, rowPendingGrantCountOf, grantCardEligible, grantSessionIdOf, grantCardsUrlFor, grantCardUrlFor, grantDecisionUrlFor, createGrantCardsController, createPendingGrantCounter, pendingGrantCountFor, pendingGrantErrorFor, syncProgramGrantCards, mountPhoneGrantCards
//@needs: grantFailureText, GRANT_ASK_ID_PREFIX, GRANT_OWNER_SESSION_CODE, GRANT_OWNER_SESSION_HINT, ownerAskDecideRefusalHtml, ownerAskDecideDismissed, ownerAskRememberDecideDismissed, CtmGrantCardQueue
// The pure summary/expiry/group helpers (`grantActionSummary`, `grantExpiryText`, `grantGroupKey`,
// `groupGrants`) moved to public/js/core/grant-card-util.js (loaded just before this file) to stay
// inside the 1500-line cap; this file reaches them through `_gu` below.
// The hub-ask block (HUB_ASK_DECIDE_URL, HUB_ASK_TTL_SEC, HUB_ASK_VERBS, hubAskVerb, hubAskTitle,
// hubAskExpiryText, renderHubAskCards, decideHubAsk) moved to public/js/core/grant-card-hub-asks.js,
// and this file reaches it through `_hubAsks` (a global-first lookup, then `require`) at CALL time — so
// no `//@needs:` contract is declared for it, exactly like public/js/core/owner-asks-external.js's
// `_oaDep`. The failure copy above IS declared: `_gft` resolves it at module-eval time, so both shells
// load public/js/core/grant-failure-text.js first. See the comments on `_hubAsks` and `_gft` below.
// The owner's
// Approve/Deny card for a PENDING program grant.
//
// One module for both screens: `renderGrantCards`/`bindGrantCards` turn the pending list into markup
// and one delegated click handler, `createGrantCardsController` owns the 10 s poll, and
// `syncProgramGrantCards` is the desktop binding the inline script calls on an existing timer.
//
// Stays server-side. This module never decides who may approve: it asks
// GET /api/programs/grants/:gid/card for the single-use nonce (the browser's own fetch metadata is
// what that route accepts) and then POSTs approve|deny with it. A 403 is rendered as an error — the
// card is never "optimistically" flipped.
//
// A card NEVER renders in a lane (TL) session's view. The pending list is keyed by the EM
// session (`requested_by`), and this module only ever asks while the active session's
// `program.role === 'em'`; any other role clears the container and stops polling.
//
// Every failure
// line is built by `grantFailureText` (machine + HTTP status + the server's `code` or `error`), and
// `createPendingGrantCounter` sweeps each EM's pending count every 30 s so the Active Sessions row
// can say "N to approve" without the EM's own tab being open.
//
// The gate is no longer the
// EM stamp alone — `grantCardEligible` admits any row that carries its own `pendingGrants`, so a
// box EM the hub cannot stamp is still visible, and the row's count reaches the chip even when the
// sweep's own read is refused.
//
// A decided card leaves on its own: it shows "Approved — sent to …" / "Denied" for
// GRANT_CARD_DISMISS_MS, then is removed, and the controller remembers the id so a poll that left
// before the click can never paint it back (before this the card sat until the next 10 s poll).
//
// Pending grants that
// share the key (action, grantee_session_id || lane_slug, quote, per-action scope) render as ONE
// `[data-grant-group]` card with `Approve all N` / `Deny all N` and a `<details>` list whose rows keep
// their own Approve/Deny. A group of one renders today's card byte for byte. A bulk click runs the very
// same per-grant flow (`decideGrant`) for each row id — read once, at click time — one after
// another, and reports a partial result honestly. While a decision is in flight the controller holds
// the poll (`busy`), so a repaint never detaches the node a decision is writing to.
//
// The pending
// payload also carries `hubAsks` — a program lane's ask for hub access on the SERVING machine. The row,
// its renderer and its decide path now live in public/js/core/grant-card-hub-asks.js (loaded right after
// this file); this module composes that renderer into the container and routes the row's click to its
// `_decideHubAsk`, both through `_hubAsks` below.
//
// No DOM at module scope, no polling timers of its own (the caller owns the tick), no cost text. Dual
// browser/node (worker-tree.js / program-groups.js pattern): plain globals in the browser, plus
// module.exports for tests.

const GRANT_CARD_POLL_MS = 10000;
// The row-chip sweep's own interval — much slower than the card poll, because it only
// asks "how many pending grants does each EM have?" for the sidebar chip.
const GRANT_COUNT_POLL_MS = 30000;
// While the EM's machine
// has a link tier, a failed read doubles the next interval (card 10→20→40→60 s, counter 30→60 s), a tier
// of 'down' sends nothing at all, and an outage paints its banner once. No tier (flag off, a local
// session, a page without relay-link-state.js) is today's fixed interval and per-poll banner.
const GRANT_POLL_BACKOFF_MAX_MS = 60000;
// How long a decided card keeps its "Approved — sent to …" line before it is removed.
const GRANT_CARD_DISMISS_MS = 1500;
const GRANT_CARD_DECISIONS = Object.freeze(['approve', 'deny']);
const GRANT_CARD_CONTAINER_ID = 'program-grant-cards';

// A hub-ask row's two decisions. It stays here (NOT in the split
// grant-card-hub-asks.js) because its only reader is the delegated click handler in `bindGrantCards`
// below — the moved hub-ask block never uses it — and a top-level `const` in a classic script is not
// reachable across scripts.
const HUB_ASK_DECISIONS = Object.freeze(['allow', 'deny']);

/**
 * Split: resolve one name from public/js/core/grant-card-hub-asks.js at CALL time — the
 * classic-script global in the browser (a top-level `function` declaration is a global property), the
 * required module in node — so neither file's load order matters and node's circular require is never
 * resolved at evaluation time. `null` only in a realm that never loaded the hub-ask script.
 */
function _hubAsks(name) {
  if (typeof globalThis !== 'undefined' && typeof globalThis[name] === 'function') return globalThis[name];
  if (typeof require === 'function') {
    try { return require('./grant-card-hub-asks.js')[name]; }
    catch { return null; /* expected: only a realm (the m/ offline shell, a stale cache) that never loaded the hub-ask script */ }
  }
  return null;
}

// An open-ended
// standing push go ("synthetic: push both remotes going forward") renews itself on every push and stops only when
// revoked, or after 7 days with no push. The pending list marks such a row `renews_on_use: true`, and
// the owner must be told BEFORE Approve — so the card says it in plain words. Absent (or anything
// other than `true`) is today's card, byte for byte.
const GRANT_RENEWS_TEXT = 'No end date: this go renews itself on every push and stops only when you revoke it (or after 7 days with no push).';

function _text(value) {
  return value === null || value === undefined ? '' : String(value);
}

function _noticeDismiss() { return (typeof window !== 'undefined' && window && window.CtmNoticeDismiss) || null; } // Store

// Global-first: the browser loads public/js/core/grant-failure-text.js just before this file, so the
// failure copy (`grantFailureText`, `GRANT_ASK_ID_PREFIX`) is a global; the Node tests require this
// module alone, and the `typeof` guard (no ReferenceError) then falls through to the sibling require.
const _gft = typeof grantFailureText === 'function'
  ? {
    grantFailureText: grantFailureText,
    GRANT_ASK_ID_PREFIX: GRANT_ASK_ID_PREFIX,
    GRANT_OWNER_SESSION_CODE: GRANT_OWNER_SESSION_CODE,
    GRANT_OWNER_SESSION_HINT: GRANT_OWNER_SESSION_HINT,
  }
  : require('./grant-failure-text.js');

// Global-first, exactly like `_gft` above: the browser loads public/js/core/grant-card-util.js just
// before this file, so the pure summary/expiry/group helpers are globals; the Node tests require this
// module alone, and the `typeof` guard (no ReferenceError) then falls through to the sibling require.
// Every call site below reads through `_gu` so there is one truth for the moved block.
const _gu = typeof groupGrants === 'function'
  ? { grantActionSummary, _grantScopeText, _grantItemSummary, grantExpiryText, grantGroupKey, groupGrants }
  : require('./grant-card-util.js');

// The queued-decision leaf, resolved LAZILY at call time — the browser's `window.CtmGrantCardQueue`
// (public/index.html and the phone pages load public/js/core/grant-card-queue.js just before this file),
// the sibling module in node, and a no-op namespace in a realm that never loaded it (a stale cache, the
// `_hubAsks` pattern). Resolving here rather than at module-eval time means a missing third script can
// never turn the whole card module into a page error; the card simply keeps today's behaviour.
const GRANT_QUEUE_NONE = Object.freeze({
  GRANT_QUEUE_POLL_MS: 3000,
  GRANT_QUEUE_RETRY_MAX_MS: 15000,
  grantQueueTransportCode: () => '',
  grantQueueRetryDelayMs: (retryAfterMs) => Math.max(3000, Number(retryAfterMs) || 0),
  grantQueuePendingText: (verb, machineName) => (verb === 'deny' ? 'Denied' : 'Approved')
    + ' — will send when ' + (_text(machineName).trim() || 'the machine') + ' is back',
  grantQueueOutcomeText: () => '',
  grantQueueLastAttemptText: () => '',
  grantQueueRestartLine: () => '',
  queueGrantDecision: async () => ({ ok: false, queued: false, machineLive: false, forbidden: false, status: 0 }),
  cancelGrantQueuedDecision: async () => ({ ok: false, cancelled: false, notQueued: false, status: 0 }),
  readGrantQueue: async () => ({ ok: false, status: 0, machineName: '', health: '', queued: [], settled: [] }),
});

function _gq() {
  const ns = typeof globalThis !== 'undefined' ? globalThis.CtmGrantCardQueue : null;
  if (ns && typeof ns.queueGrantDecision === 'function') return ns;
  if (typeof require === 'function') {
    try { return require('./grant-card-queue.js'); }
    catch { return GRANT_QUEUE_NONE; /* expected: a realm (a stale cache) that never loaded the queue leaf keeps today's card */ }
  }
  return GRANT_QUEUE_NONE;
}

function _escImpl(h) {
  const helper = h && (h.escHtml || h.esc);
  if (typeof helper === 'function') return helper;
  return (value) => _text(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* A decide this module's own click sent, refused by the owner gate (401/403) — the refusal must
 * be made visible and dismissable.
 *
 * WHY A SET: the refusal leaves the grant PENDING, so the strip's next poll would repaint a clean card and
 * hide the refusal seconds later. The mark is `sessionId|grantId`, exactly like owner-ask-grant-card.js's
 * popover map, and it survives a repaint; a landed decide clears it, and a reload forgets it (module state).
 *
 * The LINE itself is owner-asks-outcome.js's `ownerAskDecideRefusalHtml` — the popover's own line, one
 * definition — and its Dismiss writes the SHARED dismissal memory there, so the same dismissed line never
 * comes back on any surface until that key's next refused decide.
 */
const _grantRefusedDecides = new Set();

/** The mark key for one grant on one EM session; '' unless BOTH are known (a session-less render can never
 *  be matched by a refusal the server answered, since the client always names the session it asked). */
function _grantDecideKey(sessionId, grantId) {
  const session = _text(sessionId).trim();
  const id = _text(grantId).trim();
  return session && id ? session + '|' + id : '';
}

/** Owner-asks-outcome.js's renderer/predicates, global-first (classic <script>) then `require`. Each miss
 *  is null: a realm that never loaded that file draws today's card and keeps today's behaviour. */
function _outcomeFn(name) {
  try {
    if (typeof globalThis !== 'undefined' && typeof globalThis[name] === 'function') return globalThis[name];
  } catch {
    /* expected: a locked-down global object is reported as "no renderer", never as a page error */
    return null;
  }
  try {
    const fn = require('./owner-asks-outcome.js')[name];
    return typeof fn === 'function' ? fn : null;
  } catch {
    /* expected: a realm without the outcome module keeps the earlier card */
    return null;
  }
}

/** Is `key`'s refusal line drawn? A refused decide AND not dismissed by its own Dismiss control. */
function _refusalLineShown(key) {
  if (!key || !_grantRefusedDecides.has(key)) return false;
  const dismissed = _outcomeFn('ownerAskDecideDismissed');
  if (typeof dismissed !== 'function') return true;
  try {
    return dismissed(key) !== true;
  } catch {
    /* expected: a throwing predicate shows the line — never hides a refusal the owner has to see */
    return true;
  }
}

/** The refusal LINE for one grant (`key` already built by the caller) — the popover's own line, from
 *  owner-asks-outcome.js. '' when no renderer exists. The CALLER decides whether the line is due (a single
 *  grant's key, or the group roll-up's comma-joined list), because a group's key is not itself a mark. */
function _refusalLineHtml(esc, key) {
  if (!_text(key)) return '';
  const render = _outcomeFn('ownerAskDecideRefusalHtml');
  if (typeof render !== 'function') return '';
  try {
    return _text(render(esc, key, 'data-grant-decide-dismiss'));
  } catch {
    /* expected: a throwing renderer loses only the line — the card it belongs to is still drawn */
    return '';
  }
}

/** The same line wrapped in its own slot, so a Dismiss takes exactly this line out (`marker` lets the
 *  group card's roll-up be told apart from a row's own line). '' when there is nothing to say. */
function _refusalSlotFor(esc, key, marker) {
  const line = _refusalLineHtml(esc, key);
  if (!line) return '';
  return '<div data-grant-refused-slot' + (marker ? ' ' + marker : '') + '>' + line + '</div>';
}

/** Put one refusal slot after `anchor` (its own status node, so the line never lands inside it). */
function _insertRefusalSlot(anchor, esc, key, marker) {
  const slot = _refusalSlotFor(esc, key, marker);
  if (!slot || !anchor || typeof anchor.insertAdjacentHTML !== 'function') return false;
  try {
    anchor.insertAdjacentHTML('afterend', slot);
    return true;
  } catch {
    /* expected: an odd/detached node is reported as "no line drawn" — the status text already said it */
    return false;
  }
}

/** Draw the clicked ROW's own refusal line. Idempotent; never throws. */
function _showRowRefusal(row) {
  const key = _grantDecideKey(_rowAttr(row, 'data-grant-session'), _rowAttr(row, 'data-grant-id'));
  if (!_refusalLineShown(key)) return false;
  if (typeof row.querySelector === 'function' && row.querySelector('[data-grant-refused-slot]')) return true;
  const anchor = typeof row.querySelector === 'function' ? row.querySelector('[data-grant-status]') : null;
  return _insertRefusalSlot(anchor || row, _escImpl({}), key, '');
}

/** Draw the GROUP card's own roll-up line, naming every row this pass refused (`keys`). */
function _showGroupRefusal(groupEl, keys) {
  const shown = (Array.isArray(keys) ? keys : []).filter((key) => _refusalLineShown(key));
  if (!shown.length || !groupEl) return false;
  if (typeof groupEl.querySelector === 'function' && groupEl.querySelector('[data-grant-group-refused]')) return true;
  const anchor = typeof groupEl.querySelector === 'function' ? groupEl.querySelector('[data-grant-group-status]') : null;
  return _insertRefusalSlot(anchor || groupEl, _escImpl({}), shown.join(','), 'data-grant-group-refused');
}

/* One Dismiss click. The button names the key(s)
 * this line stands for (a ROW names its one grant; the group roll-up names every refused row), the shared
 * dismissal memory in owner-asks-outcome.js records them so a repaint cannot draw them back, and the line's
 * own slot leaves the DOM. The marks stay — "refused" is still true — so the next refused decide for that
 * key clears the dismissal and draws the line again. */
function _dismissDecideRefusal(button) {
  const raw = button && typeof button.getAttribute === 'function' ? _text(button.getAttribute('data-grant-decide-dismiss')).trim() : '';
  const remember = _outcomeFn('ownerAskRememberDecideDismissed');
  for (const key of raw ? raw.split(',').map((part) => part.trim()).filter(Boolean) : []) {
    if (typeof remember === 'function') {
      try { remember(key); } catch { /* expected: a throwing memory keeps the line removed for this paint */ }
    }
  }
  // Every ancestor is read BEFORE the line leaves the tree.
  const closest = (selector) => (typeof button.closest === 'function' ? button.closest(selector) : null);
  const scope = closest('[data-grant-group]') || closest('[data-grant-card]');
  // A popover drives its card through a stamped, mounted ask slot (`owner-ask-grant-card.js`): once the
  // line has replaced the card, that slot must be free to mount the pending card again, so a dismissed
  // warning gives the owner the card back instead of a permanently empty slot.
  const askSlot = closest('[data-owner-ask-grant-slot]');
  // The strip wraps the line in its own slot; the popover draws the bare line into the ask's slot.
  const line = closest('[data-grant-refused-slot]') || closest('[data-owner-ask-refused-line]');
  if (line && typeof line.remove === 'function') line.remove();
  if (askSlot && typeof askSlot.removeAttribute === 'function') {
    askSlot.removeAttribute('data-owner-ask-grant-mounted');
    askSlot.removeAttribute('data-owner-ask-grant-state');
  }
  _pruneRefusalSlots(scope);
}

/** Take out every refusal slot in `scope` whose line is now dismissed (the group roll-up goes too once
 *  no row of the group is still refused). */
function _pruneRefusalSlots(scope) {
  if (!scope || typeof scope.querySelectorAll !== 'function') return;
  const slots = Array.prototype.slice.call(scope.querySelectorAll('[data-grant-refused-slot]'));
  for (const slot of slots) {
    const button = typeof slot.querySelector === 'function' ? slot.querySelector('[data-grant-decide-dismiss]') : null;
    const raw = button && typeof button.getAttribute === 'function' ? _text(button.getAttribute('data-grant-decide-dismiss')).trim() : '';
    const keys = raw ? raw.split(',').map((part) => part.trim()).filter(Boolean) : [];
    if (keys.length && !keys.some((key) => _refusalLineShown(key)) && typeof slot.remove === 'function') slot.remove();
  }
}

/** The refusal keys of every marked grant in `grants`, in row order — the group card's own roll-up
 *  line names all of them, so one Dismiss on the group takes the whole warning with it. */
function _refusedKeysOf(grants, sessionId) {
  const keys = [];
  for (const grant of Array.isArray(grants) ? grants : []) {
    const key = _grantDecideKey(sessionId, _text(grant && grant.id));
    if (_refusalLineShown(key)) keys.push(key);
  }
  return keys;
}

/** The program membership of a session object, across the payload shapes the screens use. */
function _programOf(session) {
  if (!session || typeof session !== 'object') return null;
  if (session.program && typeof session.program === 'object') return session.program;
  const meta = session.meta && typeof session.meta === 'object' ? session.meta : null;
  if (meta && meta.program && typeof meta.program === 'object') return meta.program;
  return null;
}

/** 'em' | 'tl' | '' — the role the card poll keys off. Never inherited from a parent row. */
function programRoleOf(session) {
  const program = _programOf(session);
  return program ? _text(program.role).trim() : '';
}

// The row itself may carry the
// box's pending grants (`pendingGrants` / `pendingGrantCount`), and that is now a second key to
// the card — a hub row for a box EM no longer needs the program stamp to be visible. Read exactly
// like `_programOf` reads `program`: the row's own field first, then the payload spread under `meta`.
/** The pending grants the row carries, across the two payload shapes. `[]` when it carries none. */
function rowPendingGrantsOf(session) {
  if (!session || typeof session !== 'object') return [];
  if (Array.isArray(session.pendingGrants)) return session.pendingGrants;
  const meta = session.meta && typeof session.meta === 'object' ? session.meta : null;
  return meta && Array.isArray(meta.pendingGrants) ? meta.pendingGrants : [];
}

/** The row's exact pending count (the payload caps the LIST at 5 but the count stays exact), else the listed length. */
function rowPendingGrantCountOf(session) {
  if (!session || typeof session !== 'object') return 0;
  const meta = session.meta && typeof session.meta === 'object' ? session.meta : null;
  const raw = session.pendingGrantCount != null ? session.pendingGrantCount
    : (meta && meta.pendingGrantCount != null ? meta.pendingGrantCount : null);
  if (raw !== null) {
    const n = Number(raw);
    if (Number.isFinite(n)) return Math.max(0, Math.floor(n));
  }
  return rowPendingGrantsOf(session).length;
}

/**
 * The card, the count sweep and the chip run for a program EM session — OR for any row that
 * carries pending grants, whatever its stamp says. Still holds: a lane row from a box that does
 * not send the field has neither, so it clears and never requests.
 */
function grantCardEligible(session) {
  return programRoleOf(session) === 'em' || rowPendingGrantsOf(session).length > 0;
}

/** The machine an EM's session runs on (`meta.machineName`, the field every row badge reads), else ''. */
function _sessionMachineOf(session) {
  if (!session || typeof session !== 'object') return '';
  const meta = session.meta && typeof session.meta === 'object' ? session.meta : session;
  const lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
  const named = Object.assign({ machineName: session.machineName }, meta);
  return _text(lib ? lib.nameOf(named, lib.ANOTHER) : (named.machineName || named.machine_name)).trim();
}

/**
 * The key relay-link-state.js files a box's tier under — the row's `meta.machine` (what its own
 * `tierForSession` reads), or the `linkMachine` the bindings copy onto their reshaped session. '' = local.
 */
function _linkMachineOf(session) {
  if (!session || typeof session !== 'object') return '';
  const meta = session.meta && typeof session.meta === 'object' ? session.meta : session;
  return _text(session.linkMachine || meta.machine).trim();
}

/** The wait after `failures` consecutive failed reads — doubled per failure, capped at `maxMs`. */
function grantPollIntervalFor(baseMs, failures, maxMs) {
  const base = Math.max(0, Number(baseMs) || 0);
  const cap = Number.isFinite(maxMs) ? Math.max(base, Number(maxMs)) : GRANT_POLL_BACKOFF_MAX_MS;
  const n = Math.max(0, Math.floor(Number(failures) || 0));
  if (!n) return base;
  return Math.min(cap, base * Math.pow(2, Math.min(n, 20)));
}

/**
 * The caller's tier read as one word ('good'|'fair'|'poor'|'down'), or '' when there is none —
 * the reader returns the relay-link-state `{tier, ...}` object, a bare word, or null. A reader that
 * throws counts as "no tier" (today's path), never as 'down'.
 */
function _tierWordOf(tierOf, session) {
  if (typeof tierOf !== 'function') return '';
  let read = null;
  try { read = tierOf(session); } catch { /* expected: a broken tier reader falls back to today's untiered poll */ }
  const word = typeof read === 'string' ? read : (read && typeof read === 'object' ? read.tier : '');
  return ['good', 'fair', 'poor', 'down'].includes(word) ? word : '';
}

/** A session object's own id, across the same shapes. */
function grantSessionIdOf(session) {
  if (typeof session === 'string') return session.trim();
  if (!session || typeof session !== 'object') return '';
  const raw = session.id != null ? session.id
    : session.sessionId != null ? session.sessionId
      : session.ctmSessionId != null ? session.ctmSessionId
        : (session.meta && (session.meta.id != null ? session.meta.id : session.meta.sessionId));
  return _text(raw).trim();
}

// EVERY grant-card
// call carries the EM session id as `?session=`. The card the owner sees for a BOX-owned EM lives in
// the BOX's DB, and the hub only forwards a session-scoped route when it can name the session — so
// the pending list, the nonce read and the approve/deny decision all name it. A local (hub-owned) EM
// is unaffected: the value is ignored by the local handler.
function grantCardsUrlFor(sessionId) {
  return '/api/programs/grants/pending?session=' + encodeURIComponent(_text(sessionId));
}

function grantCardUrlFor(grantId, sessionId) {
  return '/api/programs/grants/' + encodeURIComponent(_text(grantId))
    + '/card?session=' + encodeURIComponent(_text(sessionId));
}

function grantDecisionUrlFor(grantId, verb, sessionId) {
  return '/api/programs/grants/' + encodeURIComponent(_text(grantId))
    + '/' + encodeURIComponent(_text(verb))
    + '?session=' + encodeURIComponent(_text(sessionId));
}

/** The response's status plus its PARSED body ({} when the body is missing or not JSON). Never throws. */
async function _readErrorBody(response) {
  const status = Number(response && response.status) || 0;
  if (!response || typeof response.json !== 'function') return { status: status, body: {} };
  try {
    const body = await response.json();
    return { status: status, body: body && typeof body === 'object' ? body : {} };
  } catch {
    return { status: status, body: {} }; // expected: a non-JSON error body carries no code — the status and machine are still shown
  }
}

/**
 * The response's `Retry-After` as milliseconds (delay-seconds or an HTTP-date, RFC 9110 section 10.2.3), or
 * 0 when the header is missing/unreadable — the caller then uses its own 3 s floor. Never throws.
 */
function _retryAfterMsOf(response) {
  const headers = response && response.headers;
  if (!headers || typeof headers.get !== 'function') return 0;
  let raw = '';
  try { raw = _text(headers.get('Retry-After')).trim(); } catch { return 0; /* expected: an odd header bag just means no hint */ }
  if (!raw) return 0;
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.max(0, Math.ceil(Number(raw) * 1000));
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

// The failure line. No `opts` = the DESKTOP bare class (app.css dresses it) + Dismiss; the phone
// passes `{ tone }` and gets the phone-notice foundation box + Dismiss:
// 'warn' for a status-0 (unreachable, transient) read, 'danger' for an HTTP refusal.
function _errorBannerHtml(message, esc, opts) {
  const o = opts && typeof opts === 'object' ? opts : null;
  if (!o) return `<div class="grant-card-error" data-grant-error role="alert">${esc(message)}` + `<button class="grant-card-error-dismiss" type="button" data-grant-error-dismiss aria-label="Dismiss" style="margin-left:8px;background:none;border:none;color:inherit;opacity:.7;cursor:pointer;font:inherit;">Dismiss</button></div>`;
  const tone = o.tone === 'danger' ? 'danger' : 'warn';
  return `<div class="grant-card-error phone-notice phone-notice--banner phone-notice--${tone}" data-grant-error role="alert">`
    + `<div class="phone-notice-copy"><strong class="phone-notice-title">${esc(message)}</strong></div><div class="phone-notice-actions">`
    + `<button class="phone-notice-action control-btn" type="button" data-grant-error-dismiss aria-label="Dismiss">Dismiss</button></div></div>`;
}

// A row past its OWN pending window must never offer Approve. The pending list already
// omits such rows server-side, so this only catches a STALE payload that still names one: the
// owner would otherwise tap Approve straight into a 409. A row with no readable `pending_until` (a
// legacy row) has no window the card can judge and is today's card — `expires_at` alone is never
// consulted, because for a live pending row it is the window the server already enforces.
function _pendingWindowPassed(grant, nowMs) {
  const raw = grant && (grant.pending_until == null ? grant.pendingUntil : grant.pending_until);
  const text = _text(raw).trim();
  const at = Date.parse(text);
  if (!text || !Number.isFinite(at)) return false;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  return at <= now; // exactly at the boundary is already expired (grant-clocks.js#pendingWindowExpired)
}

/** The refusal line a row/card carries — nothing for a surface that may not show it (the phone, whose
 *  unit is not this browser and whose notice foundation has its own line). */
function _cardRefusalSlot(esc, options, sessionId, grantId) {
  if (options && options.hideRefusal === true) return '';
  const key = _grantDecideKey(sessionId, grantId);
  // A card with no session (or no id) has no key, so it can never match a refusal mark — nothing to draw.
  if (!_refusalLineShown(key)) return '';
  return _refusalSlotFor(esc, key, '');
}

/** The group card's own roll-up line, naming every refused row of the group (a row draws its own). */
function _groupRefusalSlotHtml(esc, options, sessionId, grants) {
  if (options && options.hideRefusal === true) return '';
  const keys = _refusedKeysOf(grants, sessionId);
  return keys.length ? _refusalSlotFor(esc, keys.join(','), 'data-grant-group-refused') : '';
}

// TODAY's card, moved here verbatim so a group of one is byte-identical to it.
// The ONLY addition is the refused-decide line, and only for a card whose own decide the
// owner gate refused — with no mark (every test in tests/grant-card*.test.js, and every unrefused card)
// the output is the string above, character for character.
function _singleCardHtml(grant, esc, sessionId, nowMs, options) {
  const g = grant && typeof grant === 'object' ? grant : {};
  const id = _text(g.id);
  const kind = _text(g.action);
  const lane = _text(g.lane_slug == null ? g.laneSlug : g.lane_slug);
  const expires = _text(g.expires_at == null ? g.expiresAt : g.expires_at);
  // A renewable standing go has no end date — its `expires_at` is only the first window.
  const renews = g.renews_on_use === true;
  // No Approve for a row whose own pending window has passed.
  const canApprove = !_pendingWindowPassed(g, nowMs);
  // The hub already holds a decision for this grant, so the card shows the pending line
  // and an Undo instead of the live buttons (a second click would only queue again).
  const queued = _queuedEntryOf(options, id);
  // The expiry line is the relative window plus the absolute Pacific instant (never the raw UTC ISO);
  // an unparseable/missing stamp keeps the raw string, with no title, so nothing is hidden.
  const expiry = _gu.grantExpiryText(expires, nowMs, { verb: renews ? 'first window ends' : 'expires' });
  const expiryText = expiry.text || `${renews ? 'first window ends' : 'expires'} ${expires}`;
  // The queue's pin — the box's own fingerprint for this exact card, plus the two stamps the
  // hub caps a queued entry's expiry at. Rendered only for a row that carries a fingerprint, so
  // an older box (and every earlier fixture) renders today's card character for character — the
  // byte-exact markup in tests/grant-card-groups.test.js:145 and tests/grant-card.02.test.js:267.
  return `<div class="grant-card" data-grant-card data-grant-id="${esc(id)}" data-grant-session="${esc(sessionId)}" data-grant-action="${esc(kind)}" data-grant-lane="${esc(lane)}"${_queueAttrsHtml(esc, g)}${queued ? ` data-grant-queued="${queued.verb === 'deny' ? 'deny' : 'approve'}"` : ''} style="border:1px solid var(--border, #3a3f4b);border-radius:6px;padding:8px 10px;margin:6px 8px;background:var(--bg-elevated, #22252c);">`
    + `<div class="grant-card-head" style="display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;">`
    + `<span class="grant-card-kind" data-grant-kind style="font-weight:600;">${esc(kind)}</span>`
    + `<span class="grant-card-target" data-grant-summary>${esc(_gu.grantActionSummary(kind, g.target))}</span>`
    + (lane ? `<span class="grant-card-lane" style="opacity:.75;">lane ${esc(lane)}</span>` : '')
    + `</div>`
    + `<blockquote class="grant-card-quote" style="margin:6px 0;padding-left:8px;border-left:2px solid var(--border, #3a3f4b);">${esc(_text(g.quote))}</blockquote>`
    + (renews ? `<div class="grant-card-renews" data-grant-renews style="opacity:.85;font-size:12px;">${esc(GRANT_RENEWS_TEXT)}</div>` : '')
    + `<div class="grant-card-meta" style="opacity:.75;font-size:12px;"${expiry.title ? ` title="${esc(expiry.title)}"` : ''}>${esc(expiryText)}</div>`
    + `<div class="grant-card-actions" style="display:flex;gap:8px;margin-top:6px;">`
    + (queued ? _undoButtonHtml()
      : (canApprove ? `<button type="button" class="grant-card-btn btn primary primary-btn" data-grant-decision="approve">Approve</button>` : '')
        + `<button type="button" class="grant-card-btn btn secondary-btn" data-grant-decision="deny">Deny</button>`)
    + `</div>`
    + `<div class="grant-card-status" data-grant-status role="status" aria-live="polite">${queued ? esc(_queuedLineText(queued)) : ''}</div>`
    + _cardRefusalSlot(esc, options, sessionId, id)
    + `</div>`;
}

/** The three queue attributes, or '' for a row without a fingerprint (see `_singleCardHtml`). */
function _queueAttrsHtml(esc, grant) {
  const g = grant && typeof grant === 'object' ? grant : {};
  const fingerprint = _text(g.fingerprint).trim();
  if (!fingerprint) return '';
  const expires = _text(g.expires_at == null ? g.expiresAt : g.expires_at);
  const pendingUntil = _text(g.pending_until == null ? g.pendingUntil : g.pending_until);
  return ` data-grant-fingerprint="${esc(fingerprint)}" data-grant-expires="${esc(expires)}" data-grant-pending-until="${esc(pendingUntil)}"`;
}

/**
 * The card's own QUEUED entry, or null. `options.queued` is a Map (or a plain object) of
 * grant id -> `{verb, machineName, lastAttempt}`, kept by the controller while the hub holds a decision
 * for this session. Absent (every caller today, and every earlier fixture) → null → today's card.
 */
function _queuedEntryOf(options, grantId) {
  const map = options && options.queued;
  if (!map) return null;
  const id = _text(grantId);
  if (!id) return null;
  const entry = typeof map.get === 'function' ? map.get(id) : map[id];
  return entry && typeof entry === 'object' ? entry : null;
}

/** The pending line — the sentence plus the hub's "last try HH:MM: M is restarting" when it has one. */
function _queuedLineText(entry) {
  const gq = _gq();
  const line = gq.grantQueuePendingText(_text(entry && entry.verb), _text(entry && entry.machineName));
  const last = gq.grantQueueLastAttemptText(entry, _text(entry && entry.machineName));
  return last ? line + ' · ' + last : line;
}

/** The Undo control a queued card carries in place of its Approve/Deny. */
function _undoButtonHtml() {
  return '<button type="button" class="grant-card-btn btn secondary-btn" data-grant-undo="1">Undo</button>';
}

/** The two decision buttons exactly as `_singleCardHtml`/`_groupCardHtml` write them (an Undo restores these). */
function _decisionButtonsHtml() {
  return '<button type="button" class="grant-card-btn btn primary primary-btn" data-grant-decision="approve">Approve</button>'
    + '<button type="button" class="grant-card-btn btn secondary-btn" data-grant-decision="deny">Deny</button>';
}

// The group card. The shared head/quote/meta render ONCE; each item row is a
// `[data-grant-card]` of its own, so the existing per-item click path works unchanged. The
// item rows carry the same `data-grant-session` / `data-grant-lane` a single card does, so `_decide`
// names the right session for that row's own Approve/Deny.
function _groupCardHtml(group, opts) {
  const options = opts || {};
  const esc = options.esc;
  const sessionId = options.sessionId;
  const grants = Array.isArray(group.grants) ? group.grants : [];
  const first = grants[0] && typeof grants[0] === 'object' ? grants[0] : {};
  const kind = _text(first.action);
  const lane = _text(first.lane_slug == null ? first.laneSlug : first.lane_slug);
  const count = grants.length;
  // Any item with an open-ended standing go makes the whole group card say it once.
  const renews = grants.some((grant) => grant && typeof grant === 'object' && grant.renews_on_use === true);
  // The earliest expiry is the one the group has to beat.
  let earliest = '';
  let earliestMs = Infinity;
  for (const grant of grants) {
    const raw = _text(grant && (grant.expires_at == null ? grant.expiresAt : grant.expires_at)).trim();
    const at = Date.parse(raw);
    if (raw && Number.isFinite(at) && at < earliestMs) { earliestMs = at; earliest = raw; }
  }
  const expiry = _gu.grantExpiryText(earliest, options.nowMs);
  const open = !!(options.openGroups && typeof options.openGroups.has === 'function' && options.openGroups.has(group.key));
  const items = grants.map((grant, index) => {
    const g = grant && typeof grant === 'object' ? grant : {};
    // A row past its own pending window offers no Approve (the bulk loop still skips/409s it).
    const canApprove = !_pendingWindowPassed(g, options.nowMs);
    // One row is one visual unit — a block: its summary line, then a non-wrapping actions line,
    // then the outcome as a full-width block (the row's last child). Every row but the FIRST carries a
    // top rule (an existing border variable, never a new colour) so a decided outcome can never read as
    // the next row's title.
    const separator = index > 0 ? 'border-top:1px solid var(--border, #3a3f4b);' : '';
    // A row the hub holds a decision for keeps its place in the group but shows the
    // pending line and an Undo, exactly like a single card.
    const queued = _queuedEntryOf(options, _text(g.id));
    return `<div class="grant-group-item" data-grant-card data-grant-id="${esc(_text(g.id))}" data-grant-session="${esc(sessionId)}" data-grant-action="${esc(kind)}" data-grant-lane="${esc(lane)}"${_queueAttrsHtml(esc, g)}${queued ? ` data-grant-queued="${queued.verb === 'deny' ? 'deny' : 'approve'}"` : ''} style="display:block;${separator}padding:4px 0;">`
      + `<span class="grant-group-item-summary" data-grant-summary style="flex:1 1 auto;">${esc(_gu._grantItemSummary(kind, g.target))}</span>`
      + `<div class="grant-group-item-actions" style="display:flex;flex-wrap:nowrap;gap:8px;margin-top:4px;">`
      + (queued ? _undoButtonHtml()
        : (canApprove ? `<button type="button" class="grant-card-btn btn primary primary-btn" data-grant-decision="approve">Approve</button>` : '')
          + `<button type="button" class="grant-card-btn btn secondary-btn" data-grant-decision="deny">Deny</button>`)
      + `</div>`
      + `<span class="grant-card-status" data-grant-status role="status" aria-live="polite" style="display:block;flex-basis:100%;margin-top:4px;">${queued ? esc(_queuedLineText(queued)) : ''}</span>`
      + _cardRefusalSlot(esc, options, sessionId, _text(g.id))
      + `</div>`;
  }).join('');
  return `<div class="grant-card grant-group" data-grant-group="${esc(group.key)}" data-grant-session="${esc(sessionId)}" data-grant-action="${esc(kind)}" data-grant-lane="${esc(lane)}" style="border:1px solid var(--border, #3a3f4b);border-radius:6px;padding:8px 10px;margin:6px 8px;background:var(--bg-elevated, #22252c);">`
    + `<div class="grant-card-head" style="display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;">`
    + `<span class="grant-card-kind" data-grant-kind style="font-weight:600;">${esc(kind)} ×${count}</span>`
    + `<span class="grant-card-target" data-grant-summary>${esc(_gu._grantScopeText(kind, first.target))}</span>`
    + (lane ? `<span class="grant-card-lane" style="opacity:.75;">lane ${esc(lane)}</span>` : '')
    + (renews ? `<div class="grant-card-renews" data-grant-renews style="opacity:.85;font-size:12px;">${esc(GRANT_RENEWS_TEXT)}</div>` : '')
    + `</div>`
    + `<blockquote class="grant-card-quote" style="margin:6px 0;padding-left:8px;border-left:2px solid var(--border, #3a3f4b);">${esc(_text(first.quote))}</blockquote>`
    + (expiry.text ? `<div class="grant-card-meta" style="opacity:.75;font-size:12px;" title="${esc(expiry.title)}">${esc(expiry.text)}</div>` : '')
    + `<div class="grant-card-actions" style="display:flex;gap:8px;margin-top:6px;">`
    + `<button type="button" class="grant-card-btn btn primary primary-btn" data-grant-bulk="approve">Approve all ${count}</button>`
    + `<button type="button" class="grant-card-btn btn secondary-btn" data-grant-bulk="deny">Deny all ${count}</button>`
    + `</div>`
    + `<div class="grant-card-status" data-grant-group-status role="status" aria-live="polite"></div>`
    + _groupRefusalSlotHtml(esc, options, sessionId, grants)
    + `<details class="grant-group-list" data-grant-group-list${open ? ' open' : ''}><summary>Show ${count}</summary>${items}</details>`
    + `</div>`;
}

/**
 * One card per pending grant — or, ONE `[data-grant-group]` card per group. `opts.escHtml`
 * is the caller's escaper, exactly like worker-tree.js; `opts.sessionId` is the EM session the
 * cards belong to and rides each card as `data-grant-session`, so a click's card/nonce read and
 * decision can name it. `opts.openGroups` is the Set of group keys whose disclosure is open, and
 * `opts.nowMs` pins the group's expiry line.
 * @returns {string} HTML ('' for no grants).
 */
function renderGrantCards(grants, opts) {
  const options = opts || {};
  const esc = _escImpl(options);
  const sessionId = _text(options.sessionId);
  return _gu.groupGrants(grants).map((group) => (group.grants.length === 1
    ? _singleCardHtml(group.grants[0], esc, sessionId, options.nowMs, options)
    : _groupCardHtml(group, { esc, sessionId, openGroups: options.openGroups, nowMs: options.nowMs, hideRefusal: options.hideRefusal, queued: options.queued }))).join('');
}

function _setStatus(card, text, isError) {
  const status = typeof card.querySelector === 'function' ? card.querySelector('[data-grant-status]') : null;
  if (!status) return;
  status.textContent = _text(text);
  if (isError) status.setAttribute('data-error', '1');
  else status.removeAttribute('data-error');
}

/**
 * Remove a decided card; hide its container once no card is left. `opts.keepParent` leaves the
 * parent alone — a group item's parent is the group's `<details>`, whose `<summary>` must survive.
 */
function _dismissCard(card, opts) {
  const keepParent = !!(opts && opts.keepParent);
  const parent = card && card.parentNode;
  if (card && typeof card.remove === 'function') card.remove();
  else if (parent && typeof parent.removeChild === 'function') parent.removeChild(card);
  if (keepParent) return;
  // The container hides once no pending card is left.
  if (parent && typeof parent.querySelector === 'function'
    && !parent.querySelector('[data-grant-card]')) {
    parent.innerHTML = '';
    parent.hidden = true;
  }
}

// The phone's passkey step-up for a grant tap was retired: a grant tap is one
// plain authorized send, never routed through a ceremony runner.

/**
 * The per-grant flow, extracted from `_decide` — GET `/card` for this grant's own
 * single-use nonce, then POST `approve|deny` with it. Pure of the DOM; NEVER throws (a network failure
 * is a result, not an exception).
 * `network: true` marks the thrown-fetch case, which is the one the bulk loop stops on.
 *
 * This is the LIVE path, unchanged. It returns `{result, transport}` — `result` is
 * exactly the object it always returned (every caller and test reads it verbatim), `transport` is the
 * refusal `{status: 503, code}` when — and only when — the card GET or the decide POST was refused with
 * one of the three transport codes, which is the one case the queue may take over (403/409 are
 * answers, not outages, and a network error to the hub itself queues nothing).
 * @returns {Promise<{result: {ok: boolean, text: string, network: boolean}, transport: ?{status: number, code: string}}>}
 */
async function _decideGrantLive(gid, decision, sessionId, fetchImpl, askId) {
  try {
    const cardRes = await fetchImpl(grantCardUrlFor(gid, sessionId), {
      headers: { Accept: 'application/json' },
    });
    if (!cardRes || cardRes.ok !== true) {
      const failure = await _readErrorBody(cardRes);
      return {
        result: { ok: false, text: _gft.grantFailureText('card', { status: failure.status, body: failure.body }), network: false },
        transport: _transportRefusal(failure),
      };
    }
    const cardBody = await (typeof cardRes.json === 'function' ? cardRes.json().catch(() => null /* expected: a non-JSON error body is answered with the missing-nonce branch below */) : null);
    const nonce = _text(cardBody && cardBody.nonce);
    if (!nonce) return { result: { ok: false, text: 'Could not read the card (missing nonce)', network: false }, transport: null };
    const res = await fetchImpl(grantDecisionUrlFor(gid, decision, sessionId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ nonce }),
    });
    if (!res || res.ok !== true) {
      const failure = await _readErrorBody(res);
      // A repeat click is a
      // SUCCESS. The server answers 409 `{ok:false, code:<state>, settled:true}` for a row that is
      // denied/revoked/expired/pending_expired — this card is decided, so report it as such and let the
      // caller remove it instead of leaving it for the 10 s poll to repaint. A plain 409 (e.g.
      // `not_pending` from an older server) has no `settled` flag and keeps today's failure
      // line and stays on screen.
      if (failure.status === 409 && failure.body.settled === true) {
        const state = _text(failure.body.code || failure.body.error || 'settled');
        return { result: { ok: true, settled: true, text: `Already ${state.replace(/_/g, ' ')}`, network: false }, transport: null };
      }
      // A 401/403 on the DECISION is the owner gate refusing this click — the caller draws the "Not
      // done: …" line inside the card that was clicked instead of leaving a bare failure sentence. The
      // CARD READ's own refusal keeps its shape (`{ok,text,network}`): the strip already answers that one
      // with the line, and tests/grant-card-groups.test.js pins that exact object.
      return {
        result: {
          ok: false, text: _gft.grantFailureText(decision, { status: failure.status, body: failure.body, askId }),
          network: false, ownerGate: failure.status === 401 || failure.status === 403,
        },
        transport: _transportRefusal(failure),
      };
    }
    // 200 `{ok:true, id, already:'active'|'consumed'|'denied'}` is already a success here — the
    // row was decided on another device or a previous click — so the card is removed the same way.
    return { result: { ok: true, text: decision === 'approve' ? 'Approved' : 'Denied', network: false }, transport: null };
  } catch (error) {
    // HANDLE: a network failure is reported as its own line (the owner can click again); it must never
    // escape into the timer that drove the poll. `network: true` is what stops the bulk loop.
    return { result: { ok: false, text: `Could not reach CTM: ${_text(error && error.message) || 'request failed'}`, network: true }, transport: null };
  }
}

/** The transport refusal `{status, code}` of a failed leg — 503 + one of the three codes, else null. */
function _transportRefusal(failure) {
  if (Number(failure && failure.status) !== 503) return null;
  const code = _gq().grantQueueTransportCode(failure.body);
  return code ? { status: 503, code: code } : null;
}

/**
 * The ONE new branch of the decide flow. A transport refusal of either leg, on a card
 * whose row carried a `fingerprint`, is not something the owner should have to retry — the hub stores the
 * decision and delivers it when the box is back, so the card shows the pending line and an Undo.
 * No fingerprint (an older box, or a caller that passed no `opts`) → null, and the caller keeps today's
 * failure line unchanged.
 * @returns {Promise<object|null>} the queued result, or null (the caller returns its own failure)
 */
async function _queueRefusedDecide(gid, decision, sessionId, fetchImpl, opts, transport) {
  const fingerprint = _text(opts && opts.fingerprint).trim();
  if (!fingerprint || !transport) return null;
  const gq = _gq();
  const queued = await gq.queueGrantDecision(gid, decision, sessionId, fetchImpl, {
    fingerprint: fingerprint,
    expiresAt: _text(opts.expiresAt),
    pendingUntil: _text(opts.pendingUntil),
  });
  if (queued.ok && queued.queued) {
    const lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
    const named = { machineName: queued.machineName, instanceId: queued.machine };
    const machineName = _text(lib ? lib.nameOf(named, lib.ANOTHER) : queued.machineName);
    return {
      ok: true, queued: true, network: false,
      text: gq.grantQueuePendingText(decision, machineName),
      machine: _text(queued.machine), machineName: machineName, queueId: _text(queued.id),
    };
  }
  if (queued.machineLive) {
    // 409 `machine_live` — the machine answers after all, so run the live path ONCE and report it
    // (it can never bounce back here: this call is the live path, not `decideGrant`).
    return (await _decideGrantLive(gid, decision, sessionId, fetchImpl, _gft.GRANT_ASK_ID_PREFIX + gid)).result;
  }
  if (queued.forbidden) {
    // 403 — the owner gate refused the queue too, which is the same refusal the live path reports,
    // so the card draws the line it already knows.
    return {
      ok: false, network: false, ownerGate: true,
      text: _gft.grantFailureText(decision, { status: 403, body: { code: 'owner_session_required' } }),
    };
  }
  return null; // 400 / an unreadable body: today's failure line
}

/**
 * The per-grant flow `_decide` and the group pass call. Today's live path
 * with ONE added branch: a 503 transport refusal on a card that carries a fingerprint goes to the hub's
 * queue instead of dead-ending (keeps the live path itself byte-identical). Pure of the DOM; NEVER
 * throws (a network failure is a result, not an exception).
 * @param {object} [opts] `{fingerprint, expiresAt, pendingUntil}` off the clicked card. Absent → today.
 * @returns {Promise<{ok: boolean, text: string, network: boolean}>}
 */
async function decideGrant(id, decision, sessionId, fetchImpl, opts) {
  const gid = _text(id);
  // This WRITE's own ask id in the merged owner-ask view — the view keys a grant ask as
  // `grant:<grantId>` (lib/owner-asks.js:214, `ref.grantId`), and this card is holding exactly that
  // grant id, so the refusal can name the item the owner has to answer.
  const askId = gid ? _gft.GRANT_ASK_ID_PREFIX + gid : '';
  if (!gid || typeof fetchImpl !== 'function') {
    return { ok: false, text: gid ? _gft.grantFailureText(decision, { status: 0 }) : '', network: false };
  }
  const live = await _decideGrantLive(gid, decision, sessionId, fetchImpl, askId);
  const queued = await _queueRefusedDecide(gid, decision, sessionId, fetchImpl, opts, live.transport);
  return queued || live.result;
}

/** The outcome line a decided card shows. One place for both the single and the group path. */
function _decisionLine(decision, lane) {
  return decision === 'approve' ? `Approved — sent to ${_text(lane) || 'the lane'}` : 'Denied';
}

/**
 * Remove a decided card, and relabel its group's bulk buttons to what is left, so an
 * item decided on its own never leaves the group card claiming the old count.
 */
function _removeDecidedCard(card) {
  const group = typeof card.closest === 'function' ? card.closest('[data-grant-group]') : null;
  // The group card itself is not "inside" a group: its removal owns the container.
  const inGroup = !!group && group !== card;
  _dismissCard(card, { keepParent: inGroup });
  if (inGroup) _relabelGroup(group);
}

/** Schedule a decided card's own removal after GRANT_CARD_DISMISS_MS, through the injected timer seam. */
function _scheduleDismiss(card, hooks) {
  const h = hooks || {};
  const later = typeof h.setTimeoutImpl === 'function' ? h.setTimeoutImpl
    : (typeof setTimeout === 'function' ? setTimeout : null);
  const delay = Number.isFinite(h.dismissMs) ? Math.max(0, h.dismissMs) : GRANT_CARD_DISMISS_MS;
  if (later) later(() => _removeDecidedCard(card), delay);
}

// A single-card tap is one plain authorized send (the passkey step-up was retired).
async function _decide(card, decision, fetchImpl, hooks) {
  const h = hooks || {};
  const id = _text(card.getAttribute('data-grant-id'));
  const lane = _text(card.getAttribute('data-grant-lane'));
  // The card carries the EM session it belongs to (renderGrantCards stamps it), so the
  // nonce read and the decision name it too — the hub forwards them to the box that owns the grant.
  const sessionId = _text(card.getAttribute('data-grant-session'));
  if (!id) return;
  const buttons = typeof card.querySelectorAll === 'function' ? card.querySelectorAll('[data-grant-decision]') : [];
  for (const button of buttons) button.disabled = true;
  _setStatus(card, 'Working…', false);
  let result;
  try {
    result = await decideGrant(id, decision, sessionId, fetchImpl, _cardQueueOpts(card));
  } catch (error) {
    // HANDLE: a thrown fetch is its own line; the buttons come back so the owner can tap again.
    _setStatus(card, `Could not reach CTM: ${_text(error && error.message) || 'request failed'}`, true);
    for (const button of buttons) button.disabled = false;
    return;
  }
  if (!result.ok) {
    _setStatus(card, result.text, true);
    // The owner gate refused this click — record it and draw the "Not done: …" line right here, so a
    // click that changed nothing is never a silent no-op (and the strip's next repaint keeps it).
    if (result.ownerGate === true && h.refusalLine !== false) {
      const key = _grantDecideKey(sessionId, id);
      _grantRefusedDecides.add(key);
      const forget = _outcomeFn('ownerAskForgetDecideDismissed');
      if (typeof forget === 'function') {
        try { forget(key); } catch { /* expected: a throwing memory only means the line may stay dismissed */ }
      }
      _showRowRefusal(card);
    }
    for (const button of buttons) button.disabled = false;
    return;
  }
  if (result.queued === true) {
    // The hub holds this decision until the box is back. Nothing is decided yet:
    // the live buttons give way to the pending line and an Undo, and the line is NOT an error (the owner
    // did the right thing — there is simply nothing to reach right now).
    _markQueued(card, decision);
    _setStatus(card, result.text || _queuedLineText({ verb: decision, machineName: result.machineName }), false);
    if (typeof h.onQueued === 'function') {
      h.onQueued(id, { id: id, verb: decision, machineName: _text(result.machineName), queueId: _text(result.queueId) });
    }
    return;
  }
  _grantRefusedDecides.delete(_grantDecideKey(sessionId, id)); // A landed decide clears this grant's refusal
  // The decision is made — the outcome line is the whole card. Drop the row's own decision
  // controls and stamp the decided state, so a group's counts (rows WITHOUT this marker) can never
  // count this row as undecided. The two failure branches above keep their buttons exactly as before.
  _markDecided(card, decision);
  _setStatus(card, _decisionLine(decision, lane), false);
  _relabelGroupForCard(card);
  if (typeof h.onDecided === 'function') h.onDecided(id);
  _scheduleDismiss(card, h);
}

/** Stamp `data-grant-decided` and take the row's decision controls out of the DOM entirely. */
function _markDecided(card, decision) {
  if (card && typeof card.setAttribute === 'function') card.setAttribute('data-grant-decided', decision === 'deny' ? 'deny' : 'approve');
  const buttons = card && typeof card.querySelectorAll === 'function' ? card.querySelectorAll('[data-grant-decision]') : [];
  for (const button of buttons) {
    if (typeof button.remove === 'function') button.remove();
    else button.disabled = true;
  }
}

// The queued card state ----------------------------------

/** The clicked card's own queue pin — `null` for a card with no fingerprint (an older box). */
function _cardQueueOpts(card) {
  const fingerprint = _rowAttr(card, 'data-grant-fingerprint').trim();
  if (!fingerprint) return null;
  return {
    fingerprint: fingerprint,
    expiresAt: _rowAttr(card, 'data-grant-expires'),
    pendingUntil: _rowAttr(card, 'data-grant-pending-until'),
  };
}

/** The node the decision controls live in — the single card's actions div, or a group row's own row of them. */
function _queueActionsEl(card) {
  if (!card || typeof card.querySelector !== 'function') return null;
  return card.querySelector('.grant-card-actions') || card.querySelector('.grant-group-item-actions');
}

/**
 * The card is QUEUED on the hub — stamp it and swap the live buttons for the Undo control. The
 * status line is the caller's (it already has the sentence); nothing here is an error.
 */
function _markQueued(card, decision) {
  if (card && typeof card.setAttribute === 'function') card.setAttribute('data-grant-queued', decision === 'deny' ? 'deny' : 'approve');
  const buttons = card && typeof card.querySelectorAll === 'function' ? card.querySelectorAll('[data-grant-decision]') : [];
  for (const button of buttons) {
    if (typeof button.remove === 'function') button.remove();
    else button.disabled = true;
  }
  const actions = _queueActionsEl(card);
  if (!actions) return;
  if (typeof actions.insertAdjacentHTML === 'function') actions.insertAdjacentHTML('beforeend', _undoButtonHtml());
  else actions.innerHTML = _text(actions.innerHTML) + _undoButtonHtml();
}

/** Undo landed (or the entry was already gone) — the buttons come back and the card is live again. */
function _restoreDecisionButtons(card) {
  if (card && typeof card.removeAttribute === 'function') card.removeAttribute('data-grant-queued');
  const actions = _queueActionsEl(card);
  if (!actions) return;
  if (typeof actions.innerHTML === 'string') actions.innerHTML = _decisionButtonsHtml();
}

/**
 * One Undo click. Before hand-over the hub cancels the entry and the buttons return with no
 * line; after hand-over it answers 404 `not_queued` and the card says so instead of pretending.
 * Never throws.
 */
