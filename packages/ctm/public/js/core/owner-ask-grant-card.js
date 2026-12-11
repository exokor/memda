//@provides: mountOwnerAskGrantCard, mountOwnerAskGrantCardsIn, renderRefusedLine, refusedLineKey, OWNER_ASK_GRANT_READ_MIN_MS
//@needs: renderGrantCards, bindGrantCards, grantCardsUrlFor
//
// The REAL owner's Approve/Deny
// card, rendered into an owner-ask item on the desktop top-bar popover and the phone home inbox.
//
// Today a pending program grant (`kind:'grant'` owner-ask) shows only "Go to session" on both surfaces
// — the only Approve/Deny was the EM session's own active tab strip. This module mounts the very same
// card the strip draws, into the `<div data-owner-ask-grant-slot>` that `ownerAskItemHtml`
// (public/js/core/owner-asks-cards.js) emits inside a grant item, and binds it with the ELEMENTS FROM
// public/js/core/grant-card.js: `renderGrantCards` + `bindGrantCards` + `grantCardsUrlFor`.
//
// (one decision path): this module never decides anything itself. `bindGrantCards` attaches the one
// delegated click handler, whose clicks run the shared `decideGrant` flow — a card GET mints a
// single-use nonce, then the approve/deny send carries it, and BOTH name `session=<EM>` so a hub
// forwards them to the box that owns the grant. This file holds no decision URL and issues no send of
// its own: the owner-ask decide route is never touched here.
//
// (lazy, throttled read): the pending list is read ONLY when a surface actually paints a slot, and
// at most once per `OWNER_ASK_GRANT_READ_MIN_MS` per EM session — the cache is shared across every slot
// for the same EM, so five mounts inside the window share ONE read. Nothing here polls or
// schedules: the desktop popover's own 3 s repaint and the phone's own refresh drive the calls.
//
// (no auth change): the desktop fetch is the page's bearer (window._ctmState.token); the phone
// passes its own authenticated `api()` wrapper as `opts.fetchImpl`. Neither is judged here beyond the
// status a refusal carries — 401/403 and every other failed read draw ONE line into the slot through
// `renderRefusedLine`, keyed by `refusedLineKey` so a Dismiss sticks. `opts.onRefused` stays
// as an extra hook for a caller that wants to react to the refusal itself.
//
// `renderRefusedLine` +
// `refusedLineKey` live here because this is the module that already owns the per-slot failure result.
// The EM-tab strip in public/js/core/grant-card.js reads `renderRefusedLine` off `globalThis` at CALL
// time (this file loads after it), so the strip needs no `@needs` cycle.
//
// DUAL BROWSER/NODE, the same convention as public/js/core/grant-card.js: a classic <script> that leaves
// its two functions as page globals, plus `module.exports` for the tests and the node callers. The names
// it reads from grant-card.js resolve global-first and then through `require`, so a classic script never
// has to reach another script's top-level `const`.

const OWNER_ASK_GRANT_READ_MIN_MS = 10000;
// The ceiling on the per-EM read cache. A hub page can list many EM sessions; a bounded map keeps a long
// browser session from accumulating one entry per session ever seen. Oldest insertion is dropped first.
const OWNER_ASK_GRANT_READ_CACHE_MAX = 64;

function _oagcText(value) {
  return value === null || value === undefined ? '' : String(value);
}

/** The module's own escaper, used when a caller passes none (the surfaces pass their own). Mirrors
 *  grant-card.js's `_escImpl` default so the two files can never render the same row differently. */
function _oagcEsc(value) {
  return _oagcText(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Global-first, exactly like grant-card.js's `_gft`: the browser loads this file after grant-card.js, so
// the three names are page globals; the node tests `require` this module alone, and the `typeof` guards
// (no ReferenceError) fall through to the sibling require. No name here is a `const` in the inline script.
const _oagcGrantCard = (typeof renderGrantCards === 'function'
  && typeof bindGrantCards === 'function' && typeof grantCardsUrlFor === 'function')
  ? { renderGrantCards: renderGrantCards, bindGrantCards: bindGrantCards, grantCardsUrlFor: grantCardsUrlFor }
  : require('./grant-card.js');

/** The injected clock as a finite ms; `opts.now` may be a function (`Date.now`) or a number. */
function _oagcNowMs(options) {
  const raw = options && options.now;
  const value = typeof raw === 'function' ? raw() : raw;
  const ms = Number(value);
  return Number.isFinite(ms) ? ms : Date.now();
}

/** The desktop's fetch: the page's own bearer token, exactly as grant-card.js's `_desktopFetch` sends
 *  it. A page with no `_ctmState` falls back to the bare fetch (an unauthenticated read is refused by
 *  the route, which is the honest outcome rather than a fabricated one). */
function _oagcDesktopFetch(url, options) {
  const state = typeof window !== 'undefined' ? window._ctmState : null;
  const headers = Object.assign({}, (options && options.headers) || {});
  if (state && state.token) headers.Authorization = 'Bearer ' + state.token;
  return fetch(url, Object.assign({}, options, { headers: headers }));
}

/** The response body as an object, or null; never throws (a non-JSON error body carries no code). */
async function _oagcBody(response) {
  if (!response || typeof response.json !== 'function') return null;
  try {
    const body = await response.json();
    return body && typeof body === 'object' ? body : null;
  } catch {
    /* expected: a non-JSON error body carries no code — the status is still returned */
    return null;
  }
}

// Per-EM read cache: sessionId -> { at, result }. `result` is the SHARED promise for that read, so
// concurrent mounts of the same EM await one request and every caller sees the same verdict.
const _oagcReads = new Map();

// The refusal/error line and its dismissed-key store.
const OWNER_ASK_REFUSED_STORE_KEY = 'ctm.grantRefusedLine.dismissed';
const OWNER_ASK_REFUSED_STORE_MAX = 50;
// A mirror of the store, so a blocked/throwing localStorage (private mode, sandboxed frame) still hides a
// line the owner dismissed on THIS page — the store is a preference, never a dependency.
let _oagcRefusedMemory = [];

/** The store this page may use: the injected one, then `localStorage`, else null. Never throws. */
function _oagcStore(storage) {
  if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') return storage;
  try {
    const local = typeof localStorage !== 'undefined' ? localStorage : null;
    if (local && typeof local.getItem === 'function' && typeof local.setItem === 'function') return local;
  } catch {
    /* expected: a blocked localStorage access is reported as no store — the in-memory list is the fallback */
  }
  return null;
}

/** The dismissed keys, store first then the in-memory list. An unreadable/corrupt store is reported at
 *  debug and falls back to memory; a value that is not a JSON array of strings is ignored the same way. */
function _oagcRefusedKeys(storage) {
  const store = _oagcStore(storage);
  if (!store) return _oagcRefusedMemory.slice();
  try {
    const raw = store.getItem(OWNER_ASK_REFUSED_STORE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return _oagcRefusedMemory.slice();
    return parsed.filter((key) => typeof key === 'string' && key);
  } catch {
    /* expected: a corrupt or unreadable store falls back to the in-memory list, recorded on the console */
    if (typeof console !== 'undefined' && console && typeof console.debug === 'function') {
      console.debug('[owner-ask-grant-card] refused-line store unreadable; using the in-memory list');
    }
    return _oagcRefusedMemory.slice();
  }
}

/** Remember one dismissed key: newest kept, capped at OWNER_ASK_REFUSED_STORE_MAX. Memory is always
 *  updated, so a failed store write (quota, blocked) still hides the line for this page. */
function _oagcRememberRefused(storage, key) {
  const next = _oagcRefusedKeys(storage).filter((k) => k !== key);
  next.push(key);
  _oagcRefusedMemory = next.slice(-OWNER_ASK_REFUSED_STORE_MAX);
  const store = _oagcStore(storage);
  if (!store) return;
  try {
    store.setItem(OWNER_ASK_REFUSED_STORE_KEY, JSON.stringify(_oagcRefusedMemory));
  } catch {
    /* expected: a full/blocked store keeps the in-memory list as this page's source of truth */
  }
}

/** `${surface}|${emSessionId}|${sorted ids joined ','}` — a new pending grant id changes the key, so
 *  a dismissed line comes back for it. */
function refusedLineKey(surface, emSessionId, grantIds) {
  const ids = (Array.isArray(grantIds) ? grantIds : [])
    .map((id) => _oagcText(id).trim()).filter((id) => id).sort();
  return _oagcText(surface).trim() + '|' + _oagcText(emSessionId).trim() + '|' + ids.join(',');
}

// (a click that does nothing visible is not allowed): the decides the owner gate REFUSED,
// keyed `${sessionId}|${grantId}`. A refused decide leaves the row PENDING, so the popover's own 3 s
// repaint would redraw the card and hide the refusal seconds later — this map keeps the line on the slot
// until a landed decide or a reload. It is module state (like the read cache), so a reload clears it.
const _oagcRefusedDecides = new Map();

/** The map key for one grant on one EM session. */
function _oagcDecideKey(sessionId, grantId) {
  return _oagcText(sessionId).trim() + '|' + _oagcText(grantId).trim();
}

/** One function from public/js/core/owner-asks-outcome.js — the page global first (a classic <script>
 *  loaded before this one), then the sibling `require` — or null when neither has it, so a bundle that
 *  predates it draws exactly the card it drew before and never throws. */
function _oagcOutcomeFn(name) {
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

/** The refused-decide line ('' when no renderer, or when the owner already dismissed THIS line). It
 *  carries the shared Dismiss control (any warning line can be dismissed), keyed on this
 *  grant, so one click hides exactly this line on every surface until that key's next refused decide. */
function _oagcDecideRefusalShown(key) {
  const dismissed = _oagcOutcomeFn('ownerAskDecideDismissed');
  if (typeof dismissed !== 'function') return true;
  try {
    return dismissed(key) !== true;
  } catch {
    /* expected: a throwing predicate shows the line — never hides a refusal the owner has to see */
    return true;
  }
}

function _oagcDecideRefusalHtml(esc, key) {
  if (!_oagcDecideRefusalShown(key)) return '';
  const render = _oagcOutcomeFn('ownerAskDecideRefusalHtml');
  return typeof render === 'function' ? render(esc, key, 'data-grant-decide-dismiss') : '';
}

/** Draw the "Not done: …" line into `slot`, replacing the card the owner clicked (the click changed
 *  nothing, so the card has nothing left to offer). The line is a SENTENCE with no link and no prompt
 *  (design rule). False when no renderer exists. */
function _oagcShowDecideRefusal(slot, esc, key) {
  const html = _oagcDecideRefusalHtml(esc, key);
  if (!html) return false;
  slot.innerHTML = html;
  if (typeof slot.setAttribute === 'function') slot.setAttribute('data-owner-ask-grant-state', 'decide_refused');
  slot.hidden = false;
  return true;
}

/** Wrap a surface's fetch so a REFUSED decide (a non-GET answer of 401/403) records itself and draws
 *  the line into the slot the click came from — the owner gate's real refusal, reported where it happened.
 *  Every other request is passed through untouched, and the response is always returned as-is. */
function _oagcGuardedFetch(baseFetch, slot, sessionId, grantId, esc) {
  return async (url, init) => {
    const response = await baseFetch(url, init);
    try {
      const method = String((init && init.method) || 'GET').toUpperCase();
      const status = Math.max(0, Math.floor(Number(response && response.status) || 0));
      if (method !== 'GET' && (status === 401 || status === 403)) {
        const key = _oagcDecideKey(sessionId, grantId);
        _oagcRefusedDecides.set(key, true);
        // A FRESH refused click re-shows the line even if the owner dismissed the last one —
        // a click must never be silent. (grant-card.js does the same on the strip's own copy.)
        const forget = _oagcOutcomeFn('ownerAskForgetDecideDismissed');
        if (typeof forget === 'function') {
          try { forget(key); } catch { /* expected: a throwing memory only means the line may stay dismissed */ }
        }
        _oagcShowDecideRefusal(slot, esc, key);
      }
    } catch {
      /* expected: drawing the refusal is best-effort and must never turn a response into a throw */
    }
    return response;
  };
}

/** The exact copy for one surface/status — phone, desktop (one neutral line, no link), or generic. */
function _oagcRefusedView(surface, status, code) {
  const auth = status === 401 || status === 403;
  if (auth && surface === 'phone') {
    return { before: "This phone can't approve grants. Sign in again from Settings.", link: '', href: '', after: '' };
  }
  if (auth) {
    // The desktop/generic refusal is ONE
    // neutral line — no pairing link, no red bar. The browser claims the local proof on mount instead
    // (see mountOwnerAskGrantCard), so a proven browser never reaches this line.
    return { before: 'Approve this on your phone or type your go in the session.', link: '', href: '', after: '' };
  }
  return {
    before: "Couldn't load this approval (HTTP " + (status || 0) + ' ' + (_oagcText(code).trim() || 'network_error')
      + '). Go to session to retry.',
    link: '', href: '', after: '',
  };
}

/**
 * Draw the ONE line for a failed grant read into `slot` — its text, an optional
 * pairing link and a Dismiss button. Returns false (and empties the slot) when `dismissKey` was dismissed.
 * Never `role="alert"`, never a toast, never chip text or a page bar: one line, in the slot the card would
 * have used. Dismiss persists through `opts.storage` (default `localStorage`), with an in-memory fallback.
 */
function renderRefusedLine(slot, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  if (!slot || typeof slot !== 'object') return false;
  const surface = _oagcText(options.surface).trim();
  const status = Math.max(0, Math.floor(Number(options.status) || 0));
  const dismissKey = _oagcText(options.dismissKey).trim();
  if (dismissKey && _oagcRefusedKeys(options.storage).indexOf(dismissKey) !== -1) {
    _oagcEmpty(slot);
    slot.hidden = true;
    return false;
  }
  const view = _oagcRefusedView(surface, status, options.code);
  slot.innerHTML = '<div class="owner-ask-refused-line" data-owner-ask-refused-line>'
    + '<span class="owner-ask-refused-text">' + _oagcEsc(view.before) + '</span>'
    + (view.href ? '<a class="owner-ask-refused-link" href="' + _oagcEsc(view.href) + '">' + _oagcEsc(view.link) + '</a>' : '')
    + (view.after ? '<span class="owner-ask-refused-text">' + _oagcEsc(view.after) + '</span>' : '')
    + '<button type="button" class="owner-ask-refused-dismiss" data-owner-ask-refused-dismiss="' + _oagcEsc(dismissKey) + '">Dismiss</button>'
    + '</div>';
  if (typeof slot.setAttribute === 'function') {
    slot.setAttribute('data-owner-ask-grant-state', status === 401 || status === 403 ? 'refused' : 'error');
  }
  slot.hidden = false;
  slot._ownerAskRefusedStorage = options.storage;
  // One delegated dismiss listener per slot; the key and the store are read off the slot at click time, so
  // a later repaint that reuses the node cannot outlive its own storage.
  if (typeof slot.addEventListener === 'function' && slot._ownerAskRefusedBound !== true) {
    slot._ownerAskRefusedBound = true;
    slot.addEventListener('click', (event) => {
      const target = event && event.target;
      if (!target || typeof target.closest !== 'function') return;
      const button = target.closest('[data-owner-ask-refused-dismiss]');
      if (!button) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      const key = _oagcText(button.getAttribute('data-owner-ask-refused-dismiss')).trim();
      if (key) _oagcRememberRefused(slot._ownerAskRefusedStorage, key);
      _oagcEmpty(slot);
      slot.hidden = true;
    });
  }
  return true;
}


/** ONE read of the pending list for `sessionId`, honouring the shared window. Never rejects. */
function _oagcReadGrants(sessionId, options) {
  const at = _oagcNowMs(options);
  const cached = _oagcReads.get(sessionId);
  if (cached && at - cached.at < OWNER_ASK_GRANT_READ_MIN_MS) return cached.result;
  const result = _oagcFetchGrants(sessionId, options);
  _oagcReads.set(sessionId, { at: at, result: result });
  if (_oagcReads.size > OWNER_ASK_GRANT_READ_CACHE_MAX) {
    const oldest = _oagcReads.keys().next();
    if (!oldest.done) _oagcReads.delete(oldest.value);
  }
  return result;
}

/** The read itself: 200 → `{state:'ok', rows}`, 401/403 → `{state:'refused', status, code}`, anything
 *  else (or a thrown fetch) → `{state:'error', status?, code?}`. Never throws; never posts. */
async function _oagcFetchGrants(sessionId, options) {
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : _oagcDesktopFetch;
  let response;
  try {
    response = await fetchImpl(_oagcGrantCard.grantCardsUrlFor(sessionId), { headers: { Accept: 'application/json' } });
  } catch {
    /* expected: an unreachable CTM is a result, not an exception — the slot stays empty and the caller
       reads `state:'error'`; the next mount past the window retries */
    return { state: 'error' };
  }
  const status = Math.max(0, Math.floor(Number(response && response.status) || 0));
  if (status === 401 || status === 403) {
    const body = await _oagcBody(response);
    return { state: 'refused', status: status, code: _oagcText(body && (body.code || body.error)) };
  }
  if (!response || response.ok !== true) {
    // The generic line names the status AND the server's code, so read the body for any non-200.
    const body = await _oagcBody(response);
    return { state: 'error', status: status, code: _oagcText(body && (body.code || body.error)) };
  }
  const body = await _oagcBody(response);
  const rows = Array.isArray(body && body.grants) ? body.grants : [];
  return { state: 'ok', rows: rows };
}

/** The pending row whose `id` is `grantId`, or null. */
function _oagcFindGrant(rows, grantId) {
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row && _oagcText(row.id) === grantId) return row;
  }
  return null;
}

/** Empty a slot and drop any card it drew. */
function _oagcEmpty(slot) {
  if (!slot) return;
  if (slot.innerHTML !== '') slot.innerHTML = '';
  if (typeof slot.removeAttribute === 'function') slot.removeAttribute('data-owner-ask-grant-state');
}

/** Claim the local-browser proof once, on the window seam or an injected
 *  `opts.claimLocalBrowser`. Never throws: a missing access API or a rejected claim resolves `null`, so
 *  the mount falls through to the one neutral refusal line. */
function _oagcClaimLocalBrowser(options) {
  const injected = options && options.claimLocalBrowser;
  if (typeof injected === 'function') return injected();
  const win = typeof window !== 'undefined' ? window : null;
  const access = win && win.DesktopOwnerAccess;
  if (access && typeof access.claimLocalBrowser === 'function') return access.claimLocalBrowser();
  return null;
}

/**
 * Mount the real grant card for ONE owner-ask `slot`.
 *
 * `ask` is the owner-ask item (`{sessionId, ref:{grantId}}`); `opts` carries the surface's seams:
 * `fetchImpl` (default: the desktop bearer fetch), `now` (a clock function or number), `escHtml`,
 * `surface` ('popover' | 'phone'), `onDecided(grantId)`, the dismissal store `storage`, the
 * optional refusal hook `onRefused({status, code})`, and the `claimLocalBrowser` seam.
 *
 * @returns {Promise<{state:'card'|'gone'|'refused'|'decide_refused'|'error', status?: number, code?: string, surface?: string}>}
 *          never rejects: every outcome is one of those states.
 */
async function mountOwnerAskGrantCard(slot, ask, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const surface = _oagcText(options.surface).trim();
  const sessionId = _oagcText(ask && ask.sessionId).trim();
  const ref = ask && typeof ask.ref === 'object' && ask.ref ? ask.ref : {};
  const grantId = _oagcText(ref.grantId).trim();
  const withSurface = (result) => (surface ? Object.assign({ surface: surface }, result) : result);
  if (!slot || typeof slot !== 'object' || !sessionId || !grantId) {
    _oagcEmpty(slot);
    return withSurface({ state: 'error' });
  }
  // This grant's decide was refused on this page already — re-draw the refusal line instead of the
  // card, so a repaint can never turn a refused click back into a silent no-op (and it costs no read). A
  // realm with no renderer forgets the mark and falls through to the card (unchanged behaviour).
  if (_oagcRefusedDecides.has(_oagcDecideKey(sessionId, grantId))) {
    if (_oagcShowDecideRefusal(slot, options.escHtml, _oagcDecideKey(sessionId, grantId))) return withSurface({ state: 'decide_refused' });
    _oagcRefusedDecides.delete(_oagcDecideKey(sessionId, grantId));
  }
  let read = await _oagcReadGrants(sessionId, options);
  // A DESKTOP 401/403 means this browser
  // holds no owner credential. Claim the local-browser proof ONCE per mount; when it lands, re-read the
  // pending list (past the shared window) so a proven browser draws the real card instead of a refusal.
  if (read.state === 'refused' && surface !== 'phone') {
    const claim = await Promise.resolve().then(() => _oagcClaimLocalBrowser(options)).catch(() => null /* expected: a missing access API or a rejected claim is the same as no claim — the mount falls through to the one refusal line */);
    if (claim && claim.claimed === true) {
      _oagcReads.delete(sessionId);
      read = await _oagcReadGrants(sessionId, options);
    }
  }
  if (read.state !== 'ok') {
    // A refusal (401/403) AND any other failed read draw exactly ONE line in the slot —
    // the surface's own copy, no pairing link on desktop — keyed so a Dismiss sticks. The line's
    // being dismissed is the same outcome as no line: the slot stays empty.
    renderRefusedLine(slot, {
      surface: surface, status: read.status, code: read.code,
      dismissKey: refusedLineKey(surface, sessionId, [grantId]), storage: options.storage,
    });
    const result = { state: read.state };
    if (read.status !== undefined) result.status = read.status;
    if (read.code !== undefined) result.code = read.code;
    if (read.state === 'refused' && typeof options.onRefused === 'function') {
      try {
        options.onRefused({ status: read.status, code: read.code });
      } catch {
        /* expected: the refusal hook is the caller's; a throw there must never break the mount */
      }
    }
    return withSurface(result);
  }
  const row = _oagcFindGrant(read.rows, grantId);
  if (!row) {
    // 200 but this grant is not in the pending list — it was decided (or expired) elsewhere.
    _oagcEmpty(slot);
    return withSurface({ state: 'gone' });
  }
  const drawn = _oagcDrawCard(slot, row, sessionId, grantId, options);
  if (!drawn) {
    _oagcEmpty(slot);
    return withSurface({ state: 'error' });
  }
  return withSurface({ state: 'card' });
}

/** Draw the shared card into `slot` and bind it. False when the renderer threw (nothing was drawn). */
function _oagcDrawCard(slot, row, sessionId, grantId, options) {
  const esc = typeof options.escHtml === 'function' ? options.escHtml : _oagcEsc;
  let html;
  try {
    html = _oagcGrantCard.renderGrantCards([row], {
      escHtml: esc, sessionId: sessionId, nowMs: _oagcNowMs(options),
    });
  } catch {
    /* expected: a malformed row must not throw out of a popover repaint — the caller reports 'error' */
    return false;
  }
  slot.innerHTML = _oagcText(html);
  if (typeof slot.setAttribute === 'function') slot.setAttribute('data-owner-ask-grant-state', 'card');
  // Every decision goes through the shared handler → `decideGrant` (card GET mints the nonce, then
  // the approve/deny send carries it, both naming the EM session). This module adds no send of its own.
  // The fetch is wrapped so a REFUSED decide draws its line into THIS slot, the one that was clicked.
  const baseFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : _oagcDesktopFetch;
  _oagcGrantCard.bindGrantCards(slot, {
    fetchImpl: _oagcGuardedFetch(baseFetch, slot, sessionId, grantId, esc),
    onDecided: (id) => {
      // The row is settled: drop the cached list so the next paint re-reads and empties this slot
      // (`gone`) instead of redrawing a card the owner already answered.
      _oagcReads.delete(sessionId);
      _oagcRefusedDecides.delete(_oagcDecideKey(sessionId, grantId)); // A landed decide clears the refusal
      if (typeof options.onDecided === 'function') options.onDecided(_oagcText(id) || grantId);
    },
    setTimeoutImpl: options.setTimeoutImpl,
    dismissMs: options.dismissMs,
    onBusy: options.onBusy,
    onToggle: options.onToggle,
  });
  return true;
}

/**
 * (`surface:'popover'` / `surface:'phone'`): mount every un-mounted grant slot under `root`,
 * reading each slot's `data-session` / `data-grant-id` off the DOM (so a paint that replaces the nodes
 * re-mounts them). A slot already marked mounted is skipped, so a caller may call this on every paint.
 *
 * @returns {Promise<Array>} one outcome per slot mounted this call (never rejects).
 */
function mountOwnerAskGrantCardsIn(root, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  if (!root || typeof root.querySelectorAll !== 'function') return Promise.resolve([]);
  let slots;
  try {
    slots = root.querySelectorAll('[data-owner-ask-grant-slot]');
  } catch {
    /* expected: a non-element root has nothing to mount */
    return Promise.resolve([]);
  }
  const jobs = [];
  for (const slot of Array.prototype.slice.call(slots || [])) {
    if (!slot || typeof slot.getAttribute !== 'function') continue;
    if (_oagcText(slot.getAttribute('data-owner-ask-grant-mounted')) === '1') continue;
    if (typeof slot.setAttribute === 'function') slot.setAttribute('data-owner-ask-grant-mounted', '1');
    const sessionId = _oagcText(slot.getAttribute('data-session')).trim();
    const grantId = _oagcText(slot.getAttribute('data-grant-id')).trim();
    jobs.push(mountOwnerAskGrantCard(slot, { sessionId: sessionId, ref: { grantId: grantId } }, options));
  }
  return Promise.all(jobs);
}

// Test seam: a test that wants a cold cache (or a different EM) resets the shared window here; the
// refused-line memory mirror is reset the same way so one test's dismissal never hides the next test's line.
function _oagcResetReads() {
  _oagcReads.clear();
  _oagcRefusedMemory = [];
  _oagcRefusedDecides.clear(); // A cold cache is also a cold refused-decide map
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    mountOwnerAskGrantCard, mountOwnerAskGrantCardsIn, renderRefusedLine, refusedLineKey,
    OWNER_ASK_GRANT_READ_MIN_MS, _oagcResetReads,
  };
}
