//@provides: PENDING_GRANT_PILL_ID, PENDING_GRANT_PILL_STYLE, pendingGrantTotals, renderPendingGrantPill, syncPendingGrantPill
//@needs: grantActionSummary, rowPendingGrantsOf, rowPendingGrantCountOf
// The desktop top
// bar's "N to approve" pill.
//
// The incident: a box EM's push grant stayed pending and the owner, looking at the very
// session that was waiting on it, never saw it. The card reaches the EM's own tab; this module
// is the ONE owner-wide surface — whenever any row in `_ctmState.sessions` carries `pendingGrants`,
// the top bar says how many are waiting, and one click activates the session of the OLDEST
// grant, where the card is.
//
// It is a pure read of the rows: no request of its own, no timer of its own (the caller's existing 3 s
// tick drives `syncPendingGrantPill`), no DOM at module scope, no cost text. Dual browser/node
// (grant-card.js pattern): plain globals plus `module.exports` for tests. `escHtml` is the caller's
// escaper, exactly like worker-tree.js / grant-card.js.

const PENDING_GRANT_PILL_ID = 'pending-grant-pill';
// Styling: the same "waiting on you" colour as the row chip's `program-lanes-waiting` class
// (public/css/app.css:2442), inline because this module adds no CSS file.
const PENDING_GRANT_PILL_STYLE = 'background:none;border:0;cursor:pointer;font:inherit;'
  + 'color:var(--yellow, #e0af68);padding:2px 6px;white-space:nowrap;';

function _pgpText(value) {
  return value === null || value === undefined ? '' : String(value);
}

function _pgpEsc(h) {
  const helper = h && (h.escHtml || h.esc);
  if (typeof helper === 'function') return helper;
  return (value) => _pgpText(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// The same resolve-a-global-first pattern as active-session-tree.js's `_resolvePendingGrantsOf`: in the
// browser grant-card.js has already run (index.html loads it first) and its declarations are globals; in
// node the require graph has it. A missing dep degrades rather than throws — the pill must never take
// the page's tick down.
function _pgpDep(name) {
  if (typeof globalThis !== 'undefined' && typeof globalThis[name] === 'function') return globalThis[name];
  if (typeof require === 'function') {
    try {
      const mod = require('./grant-card.js');
      return mod && typeof mod[name] === 'function' ? mod[name] : null;
    } catch {
      return null; // expected: only reachable outside both load orders (the caller's own module list is broken)
    }
  }
  return null;
}

/** The row's own pending grants, the same two shapes `rowPendingGrantsOf` reads. Local fallback only. */
function _pgpLocalGrantsOf(session) {
  if (!session || typeof session !== 'object') return [];
  if (Array.isArray(session.pendingGrants)) return session.pendingGrants;
  const meta = session.meta && typeof session.meta === 'object' ? session.meta : null;
  return meta && Array.isArray(meta.pendingGrants) ? meta.pendingGrants : [];
}

/** `sessionsMap` as `{id, session}` pairs: a Map, an `[id, session]` array, or a plain object. */
function _pgpEntries(sessionsMap) {
  const out = [];
  if (!sessionsMap) return out;
  if (typeof sessionsMap.entries === 'function' && typeof sessionsMap.get === 'function') {
    for (const [key, session] of sessionsMap.entries()) out.push({ id: _pgpText(key).trim(), session: session });
    return out;
  }
  if (Array.isArray(sessionsMap)) {
    for (const item of sessionsMap) {
      if (Array.isArray(item)) out.push({ id: _pgpText(item[0]).trim(), session: item[1] });
      else if (item && typeof item === 'object') out.push({ id: _pgpText(item.id).trim(), session: item });
    }
    return out;
  }
  if (typeof sessionsMap === 'object') {
    for (const key of Object.keys(sessionsMap)) out.push({ id: _pgpText(key).trim(), session: sessionsMap[key] });
  }
  return out;
}

/** A `created_at` as a comparable number; an unreadable one sorts last, never "oldest". */
function _pgpTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(_pgpText(value));
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

/**
 * The owner-wide totals over the sessions map: how many grants are waiting in all, and the OLDEST
 * one (the row order is oldest-first per row, so an unreadable `created_at` keeps the first seen).
 * `oldest` is `{ sessionId, grantId, action, summary }` (summary from `grantActionSummary`) or null.
 */
function pendingGrantTotals(sessionsMap) {
  const grantsOf = _pgpDep('rowPendingGrantsOf') || _pgpLocalGrantsOf;
  const countOf = _pgpDep('rowPendingGrantCountOf')
    || ((session) => _pgpLocalGrantsOf(session).length);
  const summaryOf = _pgpDep('grantActionSummary');
  let total = 0;
  let oldest = null;
  let oldestAt = Number.POSITIVE_INFINITY;
  for (const entry of _pgpEntries(sessionsMap)) {
    total += Math.max(0, Math.floor(Number(countOf(entry.session)) || 0));
    for (const grant of grantsOf(entry.session)) {
      const g = grant && typeof grant === 'object' ? grant : {};
      const at = _pgpTime(g.created_at);
      if (oldest && at >= oldestAt) continue;
      const action = _pgpText(g.action);
      oldestAt = at;
      oldest = {
        sessionId: entry.id,
        grantId: _pgpText(g.id),
        action: action,
        summary: summaryOf ? _pgpText(summaryOf(action, g.target)) : action,
      };
    }
  }
  return { total: total, oldest: oldest };
}

/**
 * The pill, or '' when nothing is waiting (the caller renders '' into the container, so the top bar
 * is byte-identical to today while no grant is pending). `opts.escHtml` is the caller's escaper.
 */
function renderPendingGrantPill(totals, opts) {
  const t = totals && typeof totals === 'object' ? totals : {};
  const total = Math.max(0, Math.floor(Number(t.total) || 0));
  if (total === 0) return '';
  const esc = _pgpEsc(opts || {});
  const oldest = t.oldest && typeof t.oldest === 'object' ? t.oldest : null;
  const action = oldest ? _pgpText(oldest.action).trim() : '';
  const summary = oldest ? _pgpText(oldest.summary).trim() : '';
  const title = action ? (summary ? action + ': ' + summary : action) : summary;
  const sessionId = oldest ? _pgpText(oldest.sessionId).trim() : '';
  const label = total + ' to approve';
  return '<button type="button" class="pending-grant-pill" data-pending-grant-pill'
    + ' data-pending-grant-session="' + esc(sessionId) + '"'
    + (title ? ' title="' + esc(title) + '"' : '')
    + ' style="' + PENDING_GRANT_PILL_STYLE + '">' + esc(label) + '</button>';
}

/**
 * Render the pill into `containerEl` from `state.sessions`. One delegated click handler is
 * bound AT MOST ONCE (a re-render never stacks a listener); on a click it calls
 * `opts.activate(sessionId)` — the page's own tab-activation function. `opts.activate` is re-read per
 * click, so a later call may swap it. Returns the totals it rendered. Never throws.
 */
function syncPendingGrantPill(state, containerEl, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  if (!containerEl || typeof containerEl !== 'object') return null;
  if (typeof options.activate === 'function') containerEl._pendingGrantActivate = options.activate;
  if (containerEl._pendingGrantPillBound !== true && typeof containerEl.addEventListener === 'function') {
    containerEl._pendingGrantPillBound = true;
    containerEl.addEventListener('click', (event) => {
      const target = event && event.target;
      const button = target && typeof target.closest === 'function' ? target.closest('[data-pending-grant-session]') : null;
      if (!button || typeof button.getAttribute !== 'function') return;
      const sessionId = _pgpText(button.getAttribute('data-pending-grant-session')).trim();
      const activate = containerEl._pendingGrantActivate;
      if (!sessionId || typeof activate !== 'function') return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      activate(sessionId);
    });
  }
  const totals = pendingGrantTotals(state && state.sessions);
  const html = renderPendingGrantPill(totals, { escHtml: options.escHtml });
  if (containerEl.innerHTML !== html) containerEl.innerHTML = html;
  containerEl.hidden = html === '';
  return totals;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    PENDING_GRANT_PILL_ID, PENDING_GRANT_PILL_STYLE, pendingGrantTotals, renderPendingGrantPill, syncPendingGrantPill,
  };
}
