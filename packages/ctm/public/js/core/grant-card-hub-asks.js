//@provides: HUB_ASK_DECIDE_URL, HUB_ASK_TTL_SEC, HUB_ASK_VERBS, hubAskVerb, hubAskTitle, hubAskExpiryText, renderHubAskCards, decideHubAsk, _decideHubAsk, _ghaFullHostNotice
// NO @needs line: the consts and every function below are declared in this file, and the small helpers
// shared with public/js/core/grant-card.js (`_text`, `_escImpl`, `_readErrorBody`, `_rowAttr`,
// `_setStatus`, `_scheduleDismiss`) resolve through `_ghaDep` (a global-first lookup, then `require`) at
// CALL time — exactly like public/js/core/owner-asks-external.js's `_oaDep` — so no `//@needs:` contract
// is declared. See the comment on `_ghaDep` below.
//
// The pending payload
// carries `hubAsks` — a program lane's ask for hub access on the SERVING machine, recorded on the
// caller's CTM. The EM's card renders each one as its own row ("‹lane› wants to ‹run commands|read
// files|use the browser› on ‹serving machine›", `#shortRef`, expiry) with Allow 1 h / Deny buttons. A click keeps the
// scope exact: the ONLY thing a click posts is the ask's own `{machine: servingMachine, id: askId,
// decision, ttlSec: 3600}` to POST /api/owner-asks/decide — the one route that forwards to the holder —
// never `always`, never a by-tuple mint. An absent `hubAsks` (an older server) renders byte for byte as
// before (pins Allow to the existing 1 h TTL).
//
// WHY the split: public/js/core/grant-card.js crossed the 1500-line ratchet (tools/file-size-lint.js) and
// tools/split-file.js refuses public classic scripts ("kind-not-implemented"), so this is a manual,
// behaviour-neutral extraction of the whole hub-ask block. public/index.html and public/m/index.html load
// this file immediately AFTER grant-card.js (whose pending-grant render composes it, and whose click
// handler runs `_decideHubAsk`), and public/m/sw.js precaches it for the offline shell.
//
// Dual browser/node, the same convention as owner-asks-external.js / program-group-render.js: plain
// classic-<script> globals in the browser, plus `module.exports` for the tests and the node callers. No
// DOM and no timers at module scope.

// A hub-ask row's two decisions, and the ONE route that carries them (the
// merged owner-ask decide path, which forwards to the serving machine). Allow is pinned to the existing
// 1 h TTL — never `always`, never `'*'`.
const HUB_ASK_DECIDE_URL = '/api/owner-asks/decide';
const HUB_ASK_TTL_SEC = 3600;
// What the lane is asking to DO, one phrase per tier the preamble's `hub_grant_required` names.
const HUB_ASK_VERBS = Object.freeze({
  exec: 'run commands',
  read: 'read files',
  browser: 'use the browser',
});

/* The small helpers this block shares with public/js/core/grant-card.js stay in that file: a classic
 * script exposes its top-level `function` declarations as globals, so `_ghaDep` reads them off
 * `globalThis` in the browser and out of `require('./grant-card.js')` in node. The lookup is lazy (every
 * wrapper below calls it per call), so neither file's load order matters and node's circular require is
 * never resolved at evaluation time. A missing dep degrades to the same body inlined here rather than
 * throwing — this module is only ever loaded beside grant-card.js, but the render path must never take
 * the page's tick down. */
function _ghaDep(name) {
  if (typeof globalThis !== 'undefined' && typeof globalThis[name] === 'function') return globalThis[name];
  if (typeof require === 'function') {
    try { return require('./grant-card.js')[name]; }
    catch { return null; /* expected: a realm without grant-card.js; each wrapper below carries its own fallback */ }
  }
  return null;
}

/** `_text` from grant-card.js, with its one-line body as the fallback. */
function _ghaText(value) {
  const fn = _ghaDep('_text');
  return fn ? fn(value) : (value === null || value === undefined ? '' : String(value));
}

/** `_escImpl` from grant-card.js, with its default escaper as the fallback. */
function _ghaEsc(opts) {
  const fn = _ghaDep('_escImpl');
  if (fn) return fn(opts);
  return (value) => _ghaText(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** `_readErrorBody` from grant-card.js, with its own body as the fallback. */
async function _ghaReadErrorBody(response) {
  const fn = _ghaDep('_readErrorBody');
  if (fn) return fn(response);
  const status = Number(response && response.status) || 0;
  if (!response || typeof response.json !== 'function') return { status: status, body: {} };
  try {
    const body = await response.json();
    return { status: status, body: body && typeof body === 'object' ? body : {} };
  } catch {
    return { status: status, body: {} }; // expected: a non-JSON error body carries no code — the status and machine are still shown
  }
}

/** `_rowAttr` from grant-card.js, with its one-line body as the fallback. */
function _ghaRowAttr(row, name) {
  const fn = _ghaDep('_rowAttr');
  if (fn) return fn(row, name);
  return row && typeof row.getAttribute === 'function' ? _ghaText(row.getAttribute(name)) : '';
}

/** `_setStatus` from grant-card.js, with its own body as the fallback. */
function _ghaSetStatus(card, text, isError) {
  const fn = _ghaDep('_setStatus');
  if (fn) { fn(card, text, isError); return; }
  const status = typeof card.querySelector === 'function' ? card.querySelector('[data-grant-status]') : null;
  if (!status) return;
  status.textContent = _ghaText(text);
  if (isError) status.setAttribute('data-error', '1');
  else status.removeAttribute('data-error');
}

/** `_scheduleDismiss` from grant-card.js (it owns GRANT_CARD_DISMISS_MS and the removal); else a no-op. */
function _ghaScheduleDismiss(card, hooks) {
  const fn = _ghaDep('_scheduleDismiss');
  if (fn) fn(card, hooks);
}

/* Security note: a read/exec hub ask is FULL HOST ACCESS. The two label strings live
 * ONCE in public/js/machine-pool-hub-bridge.js (the shipped base module) — this resolver reads them from
 * the page global in the browser and `require`s the same file under Node, so there is never a second
 * copy to drift. A realm that loaded neither (a bare `node --test`, a stripped vm) renders no line. */
function _ghaFullHostNotice(tier) {
  let api = null;
  try {
    if (typeof globalThis !== 'undefined' && globalThis.MachinePoolHubBridge) api = globalThis.MachinePoolHubBridge;
    if (!api && typeof require === 'function') api = require('../machine-pool-hub-bridge.js');
  } catch {
    api = null; // expected: a realm that shipped neither copy draws the row without the scope line
  }
  return api && typeof api.hubBridgeFullHostNotice === 'function' ? api.hubBridgeFullHostNotice(tier) : '';
}

/** The phrase a hub-ask row shows for `tier`; an unknown tier falls back to its own word, then 'ask'. */
function hubAskVerb(tier) {
  const t = _ghaText(tier).trim();
  return HUB_ASK_VERBS[t] || t || 'ask';
}

/** The EM-facing sentence for one hub-ask row: "‹laneSlug || laneTitle› wants to ‹verb› on ‹servingName›". */
function hubAskTitle(ask) {
  const a = ask && typeof ask === 'object' ? ask : {};
  const who = _ghaText(a.laneSlug).trim() || _ghaText(a.laneTitle).trim();
  const name = _ghaText(a.servingName).trim() || _ghaText(a.servingMachine).trim();
  return `${who} wants to ${hubAskVerb(a.tier)} on ${name}`.trim();
}

/**
 * A hub-ask row's expiry line from its `expiresAt` in ms (`at`/`expiresAt` are ms, not
 * ISO like a grant's). '' when the stamp is missing or unreadable. `nowMs` is injectable, like
 * `grantExpiryText`.
 */
function hubAskExpiryText(expiresAt, nowMs) {
  const ms = Number(expiresAt);
  if (!Number.isFinite(ms)) return '';
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const delta = ms - now;
  if (delta <= 0) return 'expired';
  const minutes = Math.round(delta / 60000);
  if (minutes < 60) return `expires in ${minutes} min`;
  return `expires in ${Math.round(delta / 3600000)} h`;
}

// The row markup. It carries `data-hub-ask` (+ machine/name/id) for the click path and `data-grant-card`
// so `_dismissCard`'s "hide the emptied container" rule holds for a container of hub rows alone.
function _hubAskCardHtml(ask, esc, sessionId, nowMs) {
  const a = ask && typeof ask === 'object' ? ask : {};
  const askId = _ghaText(a.askId);
  const machine = _ghaText(a.servingMachine);
  const name = _ghaText(a.servingName).trim() || machine;
  const ref = _ghaText(a.shortRef).trim();
  const expiry = hubAskExpiryText(a.expiresAt, nowMs);
  // Say plainly that a read/exec ask is full host access — a browser ask gets ''.
  const scope = _ghaFullHostNotice(a.tier);
  return `<div class="grant-card grant-hub-ask" data-grant-card data-hub-ask data-hub-ask-id="${esc(askId)}" data-hub-ask-machine="${esc(machine)}" data-hub-ask-name="${esc(name)}" data-hub-ask-session="${esc(sessionId)}" style="border:1px solid var(--border, #3a3f4b);border-radius:6px;padding:8px 10px;margin:6px 8px;background:var(--bg-elevated, #22252c);">`
    + `<div class="grant-card-head" style="display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;">`
    + `<span class="grant-card-kind" data-hub-ask-kind style="font-weight:600;">Access</span>`
    + `<span class="grant-card-target" data-hub-ask-title>${esc(hubAskTitle(a))}</span>`
    + (ref ? `<span class="grant-card-ref" data-hub-ask-ref style="opacity:.6;">#${esc(ref)}</span>` : '')
    + `</div>`
    + (scope ? `<div class="grant-card-meta" data-hub-ask-scope style="opacity:.75;font-size:12px;">${esc(scope)}</div>` : '')
    + (expiry ? `<div class="grant-card-meta" style="opacity:.75;font-size:12px;">${esc(expiry)}</div>` : '')
    + `<div class="grant-card-actions" style="display:flex;gap:8px;margin-top:6px;">`
    + `<button type="button" class="grant-card-btn" data-hub-ask-decision="allow">Allow 1 h</button>`
    + `<button type="button" class="grant-card-btn" data-hub-ask-decision="deny">Deny</button>`
    + `</div>`
    + `<div class="grant-card-status" data-grant-status role="status" aria-live="polite"></div>`
    + `</div>`;
}

/**
 * One row per `hubAsks` entry, in server order. `opts.escHtml` is the caller's escaper;
 * `opts.sessionId` rides each row as `data-hub-ask-session`; `opts.nowMs` pins the expiry line. An
 * absent/empty list renders '' — so a payload without `hubAsks` renders byte for byte as before.
 * @returns {string} HTML ('' for no asks).
 */
function renderHubAskCards(hubAsks, opts) {
  const options = opts || {};
  const esc = _ghaEsc(options);
  const sessionId = _ghaText(options.sessionId);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  return (Array.isArray(hubAsks) ? hubAsks : []).map((ask) => _hubAskCardHtml(ask, esc, sessionId, nowMs)).join('');
}

/**
 * The ONE request a hub-ask decision makes — POST /api/owner-asks/decide with exactly
 * `{machine, id, decision}` plus `ttlSec: 3600` on an allow (never `always`, never `'*'`). Pure of the
 * DOM; NEVER throws. Returns `{ok, status, code, queued, network}`: a 2xx is `ok` (with `queued` read
 * from the body's own flag), a 409 is `ok:false` with the caller deciding to drop the row, any other
 * status carries the server's `code`/`error` (or `HTTP <n>`), and `network: true` marks a thrown fetch.
 * @returns {Promise<{ok: boolean, status: number, code: string, queued: boolean, network: boolean}>}
 */
async function decideHubAsk(ask, decision, fetchImpl) {
  const a = ask && typeof ask === 'object' ? ask : {};
  const machine = _ghaText(a.servingMachine).trim();
  const id = _ghaText(a.askId).trim();
  const verb = decision === 'deny' ? 'deny' : 'allow';
  if (!machine || !id || typeof fetchImpl !== 'function') {
    return { ok: false, status: 0, code: !id || !machine ? 'invalid_request' : 'no_fetch', queued: false, network: false };
  }
  const body = verb === 'allow'
    ? { machine: machine, id: id, decision: 'allow', ttlSec: HUB_ASK_TTL_SEC }
    : { machine: machine, id: id, decision: 'deny' };
  try {
    const res = await fetchImpl(HUB_ASK_DECIDE_URL, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const status = Number(res && res.status) || 0;
    if (res && res.ok === true) {
      // The hub's queue answer is `202 {ok:true, queued:true, machine, id, expiresAt}`
      // (lib/owner-asks-decide.js#queueAnswer), but the phone's adapter (grant-card/parts/03.js) hands
      // back the parsed body with a generic 200, so the BODY FLAG is the test, never the status — the
      // same rule as grant-card-queue.js and public/m/owner-asks.js:1088-1091. A 2xx whose body cannot be
      // read is a plain success, not a queued one.
      let queued = false;
      try {
        const body = typeof res.json === 'function' ? await res.json() : null;
        queued = !!(body && typeof body === 'object' && body.queued === true);
      } catch {
        queued = false; // expected: a 2xx with no readable body names no queue — the caller shows the plain outcome
      }
      return { ok: true, status: status, code: '', queued: queued, network: false };
    }
    const failure = await _ghaReadErrorBody(res);
    const code = _ghaText(failure.body.code).trim() || _ghaText(failure.body.error).trim() || ('HTTP ' + status);
    return { ok: false, status: status, code: code, queued: false, network: false };
  } catch (error) {
    // HANDLE: a network failure is its own line (the owner can click again); it must never escape into
    // the timer that drove the poll.
    return { ok: false, status: 0, code: `Could not reach CTM: ${_ghaText(error && error.message) || 'request failed'}`, queued: false, network: true };
  }
}

/**
 * The DOM wrapper for one hub-ask row: disable both buttons, POST, then — on 2xx — show the outcome and
 * leave after GRANT_CARD_DISMISS_MS (the queued body flag says it is queued until the machine is
 * reachable), on 409 say "already decided or expired" and leave, and on any other failure show the code
 * and KEEP the row.
 */
async function _decideHubAsk(row, decision, fetchImpl, hooks) {
  const h = hooks || {};
  const ask = {
    askId: _ghaRowAttr(row, 'data-hub-ask-id'),
    servingMachine: _ghaRowAttr(row, 'data-hub-ask-machine'),
  };
  const name = _ghaRowAttr(row, 'data-hub-ask-name') || ask.servingMachine;
  const buttons = typeof row.querySelectorAll === 'function' ? row.querySelectorAll('[data-hub-ask-decision]') : [];
  for (const button of buttons) button.disabled = true;
  _ghaSetStatus(row, 'Working…', false);
  const result = await decideHubAsk(ask, decision, fetchImpl);
  if (result.ok) {
    // Branch on the body's own flag, not `result.status === 202` — the phone's adapter reports a
    // generic 200 for the hub's 202 queue answer, so a literal-status test would read a queued decision
    // as "Allowed — sent to <name>", which is false.
    _ghaSetStatus(row, result.queued
      ? `queued — delivered when ${name} is reachable`
      : (decision === 'deny' ? 'Denied' : `Allowed — sent to ${name}`), false);
    _ghaDropDecisions(row); // a decided row is its outcome line only
    if (typeof h.onDecided === 'function') h.onDecided(ask.askId);
    _ghaScheduleDismiss(row, h);
    return;
  }
  if (result.status === 409) {
    _ghaSetStatus(row, 'already decided or expired', true);
    _ghaDropDecisions(row); // the ask is settled elsewhere: the row has nothing left to decide
    if (typeof h.onDecided === 'function') h.onDecided(ask.askId);
    _ghaScheduleDismiss(row, h);
    return;
  }
  _ghaSetStatus(row, result.code, true);
  for (const button of buttons) button.disabled = false;
}

/** A decided hub-ask row keeps no live control — drop its `[data-hub-ask-decision]` buttons. */
function _ghaDropDecisions(row) {
  const buttons = row && typeof row.querySelectorAll === 'function' ? row.querySelectorAll('[data-hub-ask-decision]') : [];
  for (const button of buttons) {
    if (typeof button.remove === 'function') button.remove();
    else button.disabled = true;
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    HUB_ASK_DECIDE_URL, HUB_ASK_TTL_SEC, HUB_ASK_VERBS,
    hubAskVerb, hubAskTitle, hubAskExpiryText, renderHubAskCards, decideHubAsk,
    // `grant-card.js`'s delegated click handler reaches this one through `_hubAsks` in the browser; in
    // node this export is what `_hubAsks('_decideHubAsk')` resolves to.
    _decideHubAsk,
    // The full-host-access line a read/exec hub-ask row shows, resolved from the
    // base module (never a second copy of the strings). Exported so a test can pin it to the server's.
    _ghaFullHostNotice,
  };
}
