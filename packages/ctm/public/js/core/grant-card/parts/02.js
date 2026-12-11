// @split-classic-member v3 packages/ctm/public/js/core/grant-card.js 2
// @split-classic-source-sha256 d355059762fc854bfb272d3bbfbefa7feca1b820f37f7f49507c85c6377c4755
async function _undoQueued(card, fetchImpl, hooks) {
  const h = hooks || {};
  const id = _rowAttr(card, 'data-grant-id');
  const sessionId = _rowAttr(card, 'data-grant-session');
  if (!id || typeof fetchImpl !== 'function') return;
  const undo = typeof card.querySelector === 'function' ? card.querySelector('[data-grant-undo]') : null;
  if (undo) undo.disabled = true;
  let outcome;
  try {
    outcome = await _gq().cancelGrantQueuedDecision(id, sessionId, fetchImpl);
  } catch {
    // HANDLE: an Undo that could not be sent is reported on the card; the Undo stays available.
    outcome = { ok: false, cancelled: false, notQueued: false, status: 0 };
  }
  if (outcome.ok && outcome.cancelled) {
    _setStatus(card, '', false); // Buttons return; no line
    _restoreDecisionButtons(card);
    if (typeof h.onUnqueued === 'function') h.onUnqueued(id);
    return;
  }
  if (outcome.notQueued) {
    // Too late — the hub already handed it over.
    _setStatus(card, 'Already sent — the outcome will show here', false);
    if (typeof h.onUnqueued === 'function') h.onUnqueued(id);
    return;
  }
  _setStatus(card, 'Could not undo — the decision is still waiting to send', true);
  if (undo) undo.disabled = false;
}

/** A decided item row keeps its group's head/bulk/summary in step immediately, not only on removal. */
function _relabelGroupForCard(card) {
  const group = card && typeof card.closest === 'function' ? card.closest('[data-grant-group]') : null;
  if (group && group !== card) _relabelGroup(group);
}

// --- The group status node, the bulk loop ------------------------------------

function _groupListEl(groupEl) {
  if (!groupEl || typeof groupEl.querySelector !== 'function') return null;
  return groupEl.querySelector('[data-grant-group-list]');
}

/** The item rows still in the DOM, read ONCE at click time. */
function _groupItemRows(groupEl) {
  const scope = _groupListEl(groupEl) || groupEl;
  if (!scope || typeof scope.querySelectorAll !== 'function') return [];
  return Array.prototype.slice.call(scope.querySelectorAll('[data-grant-card]'));
}

function _groupBulkButtons(groupEl) {
  if (!groupEl || typeof groupEl.querySelectorAll !== 'function') return [];
  return Array.prototype.slice.call(groupEl.querySelectorAll('[data-grant-bulk]'));
}

/** The group's own status line — its own attribute, so an item row's `[data-grant-status]` never wins. */
function _setGroupStatus(groupEl, text, isError) {
  const status = groupEl && typeof groupEl.querySelector === 'function'
    ? groupEl.querySelector('[data-grant-group-status]') : null;
  if (!status) return;
  status.textContent = _text(text);
  if (isError) status.setAttribute('data-error', '1');
  else status.removeAttribute('data-error');
}

function _relabelGroupSummary(groupEl, count, suffix) {
  const details = _groupListEl(groupEl);
  const summary = details && typeof details.querySelector === 'function' ? details.querySelector('summary') : null;
  if (summary) summary.textContent = `Show ${count}${suffix || ''}`;
}

/** The group's own head/actions/disclosure, rewritten from ONE undecided count (+ the group total). */
function _writeGroupCounts(groupEl, count, total) {
  const kind = _rowAttr(groupEl, 'data-grant-action');
  // FREEZE the total on the first relabel: a row's own 1.5 s dismiss re-runs this with fewer rows left.
  if (typeof groupEl.setAttribute === 'function' && !_rowAttr(groupEl, 'data-grant-total')) groupEl.setAttribute('data-grant-total', String(total));
  total = Number(_rowAttr(groupEl, 'data-grant-total')) || total;
  const kindEl = groupEl && typeof groupEl.querySelector === 'function' ? groupEl.querySelector('[data-grant-kind]') : null;
  if (kindEl) kindEl.textContent = count > 0 ? `${kind} ×${count}` : `${kind} — all ${total} decided`;
  const bulk = _groupBulkButtons(groupEl);
  if (count > 0) {
    for (const button of bulk) {
      const base = _text(button.getAttribute('data-grant-bulk')) === 'deny' ? 'Deny' : 'Approve';
      button.textContent = `${base} all ${count}`;
    }
    _relabelGroupSummary(groupEl, count);
    return;
  }
  // Nothing is left to decide: COLLAPSE to one line. The bulk actions, the group's own expiry line and
  // quote go; the disclosure CLOSES with a non-empty label (an empty <summary> left a lone "▼" — the
  // reported defect). The rows' own 1.5 s dismiss still removes the group (see `_relabelGroup`).
  for (const button of bulk) {
    if (typeof button.remove === 'function') button.remove();
    else button.disabled = true;
  }
  for (const selector of ['.grant-card-meta', '.grant-card-quote']) {
    const node = groupEl && typeof groupEl.querySelector === 'function' ? groupEl.querySelector(selector) : null;
    if (node && typeof node.remove === 'function') node.remove();
  }
  const details = _groupListEl(groupEl);
  if (details) { details.open = false; _relabelGroupSummary(groupEl, total, ' decided'); }
}

/**
 * Make the head, the bulk labels and the disclosure say how many rows are still
 * UNDECIDED (`data-grant-decided` marks a decided row, so a decided-but-still-shown row is never
 * counted). A group with no rows left in the DOM has nothing to decide, so its card is removed (the
 * container then hides itself).
 */
function _relabelGroup(groupEl) {
  const rows = _groupItemRows(groupEl);
  if (!rows.length) { _dismissCard(groupEl); return; }
  const undecided = rows.filter((row) => !_rowAttr(row, 'data-grant-decided')).length;
  _writeGroupCounts(groupEl, undecided, rows.length);
}

function _rowAttr(row, name) {
  return row && typeof row.getAttribute === 'function' ? _text(row.getAttribute(name)) : '';
}

/**
 * ONE bulk tap is ONE pass over the group's item rows (step-up removed by design).
 * Never throws: each row reports its own outcome.
 * @returns {Promise<{ok: number, failed: number, notTried: number}>}
 */
async function decideGrantGroup(groupEl, decision, fetchImpl, hooks) {
  return _decideGrantGroupPass(groupEl, decision, fetchImpl, hooks);
}

/**
 * The pass itself: the flow for every item row of `groupEl`, one after another, never two at once
 * (each decision mints and spends its own nonce). A row that succeeds leaves through `_dismissCard` and
 * reports through `onDecided`; a row that fails keeps its failure line and its buttons. A thrown network
 * error stops the loop (`notTried` counts the rest).
 * @returns {Promise<{ok: number, failed: number, notTried: number}>} this pass's own counts
 */
async function _decideGrantGroupPass(groupEl, decision, fetchImpl, hooks) {
  const h = hooks || {};
  const result = { ok: 0, failed: 0, notTried: 0 };
  if (!groupEl) return result;
  const rows = _groupItemRows(groupEl);
  const total = rows.length;
  if (!rows.length) return result;
  const lane = _rowAttr(groupEl, 'data-grant-lane');
  const verb = decision === 'deny' ? 'Deny' : 'Approve';
  const bulkButtons = _groupBulkButtons(groupEl);
  for (const button of bulkButtons) button.disabled = true;
  // Hold every item's own buttons too: never two decisions on one grant at once.
  const rowButtons = [];
  for (const row of rows) {
    const buttons = typeof row.querySelectorAll === 'function' ? row.querySelectorAll('[data-grant-decision]') : [];
    rowButtons.push(buttons);
    for (const button of buttons) button.disabled = true;
  }
  let stopped = false;
  // The rows THIS pass had refused by the owner gate — the group card's own roll-up line names them.
  const refused = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const id = _rowAttr(row, 'data-grant-id');
    const key = _grantDecideKey(_rowAttr(row, 'data-grant-session'), id);
    if (stopped) {
      result.notTried += 1;
      continue;
    }
    _setGroupStatus(groupEl, `${verb}ing ${index + 1} of ${total}…`, false);
    const outcome = await decideGrant(id, decision, _rowAttr(row, 'data-grant-session'), fetchImpl);
    if (outcome.ok) {
      result.ok += 1;
      _grantRefusedDecides.delete(key); // A landed decide clears this row's refusal
      if (typeof h.onDecided === 'function') h.onDecided(id);
      _dismissCard(row, { keepParent: true }); // the <details> summary stays; the group card leaves later
      _relabelGroup(groupEl); // The head/bulk/summary drop with each row as the pass runs
      continue;
    }
    result.failed += 1;
    _setStatus(row, outcome.text, true);
    // The gate refused THIS row's decide — say so in the row itself (and in the group card below).
    if (outcome.ownerGate === true && h.refusalLine !== false) {
      _grantRefusedDecides.add(key);
      const forget = _outcomeFn('ownerAskForgetDecideDismissed');
      if (typeof forget === 'function') {
        try { forget(key); } catch { /* expected: a throwing memory only means the line may stay dismissed */ }
      }
      _showRowRefusal(row);
      refused.push(key);
    }
    for (const button of rowButtons[index]) button.disabled = false; // the row keeps its own buttons
    if (outcome.network) stopped = true;
  }
  const counts = { ok: result.ok, failed: result.failed, notTried: result.notTried };
  if (!counts.failed && !counts.notTried) {
    _setGroupStatus(groupEl, decision === 'deny'
      ? `Denied ${counts.ok}`
      : `Approved ${counts.ok} — sent to ${lane || 'the lane'}`, false);
    _scheduleDismiss(groupEl, h);
    return result;
  }
  if (refused.length) _showGroupRefusal(groupEl, refused); // The group card says it too, with the one link
  const parts = [];
  if (counts.failed) parts.push(`${counts.failed} failed`);
  if (counts.notTried) parts.push(`${counts.notTried} not tried`);
  _setGroupStatus(groupEl, `${decision === 'deny' ? 'Denied' : 'Approved'} ${counts.ok} of ${total} — ${parts.join(', ')}`, true);
  // Only the failed rows are left, so the bulk buttons say so — and work again.
  const remaining = total - counts.ok;
  for (const button of bulkButtons) {
    const kind = _text(button.getAttribute('data-grant-bulk'));
    button.textContent = `${kind === 'deny' ? 'Deny' : 'Approve'} remaining ${remaining}`;
    button.disabled = false;
  }
  const details = _groupListEl(groupEl);
  if (details) details.open = true; // Open the disclosure so the failed row is visible
  _relabelGroupSummary(groupEl, remaining);
  return result;
}

/**
 * One delegated click handler on `rootEl`, bound AT MOST ONCE. `opts.fetchImpl(url, options)` is the
 * caller's fetch (the phone passes its own authenticated `api`); it is re-read per click, so a
 * re-render never stacks a second listener.
 *
 * The same handler also matches `[data-grant-bulk]` (→ `decideGrantGroup`), every decision
 * is bracketed by `opts.onBusy(+1/-1)` so the poll holds while one is in flight, and a `toggle`
 * listener (capture — `toggle` does not bubble) reports a group's disclosure through `opts.onToggle`.
 * That listener is attached only when a caller passes `onToggle`, so a root that wants no
 * disclosure bookkeeping still sees exactly one registered listener.
 */
function bindGrantCards(rootEl, opts) {
  const options = opts || {};
  if (!rootEl || typeof rootEl.addEventListener !== 'function') return;
  const hooks = () => rootEl._grantCardHooks || {};
  const reportBusy = (delta) => {
    const h = hooks();
    if (typeof h.onBusy === 'function') h.onBusy(delta);
  };
  if (typeof options.fetchImpl === 'function') rootEl._grantCardFetch = options.fetchImpl;
  rootEl._grantCardHooks = {
    onDecided: options.onDecided, setTimeoutImpl: options.setTimeoutImpl, dismissMs: options.dismissMs,
    onBusy: options.onBusy, onToggle: options.onToggle, refusalLine: options.refusalLine,
    // The controller keeps the queued state, so a queued decide and an Undo both
    // report through it — that is what makes a repaint render the pending card instead of the buttons.
    onQueued: options.onQueued, onUnqueued: options.onUnqueued,
  };
  if (rootEl._grantCardBound !== true) {
    rootEl._grantCardBound = true;
    rootEl.addEventListener('click', (event) => {
      const target = event && event.target;
      if (!target || typeof target.closest !== 'function') return;
      // The refusal line's own Dismiss — handled before the fetch guard, so a surface that never
      // decides can still hide the warning it was shown. Hides THIS line only; the next refused click
      // re-draws it (ownerAskForgetDecideDismissed is called when a refusal is recorded).
      const dismissButton = target.closest('[data-grant-decide-dismiss]');
      if (dismissButton) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        _dismissDecideRefusal(dismissButton);
        return;
      }
      const fetchImpl = rootEl._grantCardFetch;
      if (typeof fetchImpl !== 'function') return;
      // The queued card's Undo — one cancel on the hub, before hand-over.
      const undo = target.closest('[data-grant-undo]');
      if (undo) {
        const undoCard = typeof undo.closest === 'function' ? undo.closest('[data-grant-card]') : null;
        if (!undoCard) return;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        reportBusy(1);
        _undoQueued(undoCard, fetchImpl, hooks())
          .catch(() => { /* expected: _undoQueued reports its own failure on the card, never up into the click handler */ })
          .then(() => reportBusy(-1));
        return;
      }
      const bulk = target.closest('[data-grant-bulk]');
      if (bulk) {
        const group = typeof bulk.closest === 'function' ? bulk.closest('[data-grant-group]') : null;
        if (!group) return;
        const bulkDecision = _text(bulk.getAttribute('data-grant-bulk'));
        if (!GRANT_CARD_DECISIONS.includes(bulkDecision)) return;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        reportBusy(1);
        decideGrantGroup(group, bulkDecision, fetchImpl, hooks())
          .catch(() => { /* expected: decideGrantGroup reports each failure on its own row, never up into the click handler */ })
          .then(() => reportBusy(-1));
        return;
      }
      // A hub-ask row's own Allow 1 h / Deny → the owner-ask decide route (the exact body).
      const hubButton = target.closest('[data-hub-ask-decision]');
      if (hubButton) {
        const hubRow = typeof hubButton.closest === 'function' ? hubButton.closest('[data-hub-ask]') : null;
        if (!hubRow) return;
        const hubDecision = _text(hubButton.getAttribute('data-hub-ask-decision'));
        if (!HUB_ASK_DECISIONS.includes(hubDecision)) return;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        reportBusy(1);
        _hubAsks('_decideHubAsk')(hubRow, hubDecision, fetchImpl, hooks())
          .catch(() => { /* expected: _decideHubAsk reports its own failure on the row, never up into the click handler */ })
          .then(() => reportBusy(-1));
        return;
      }
      const button = target.closest('[data-grant-decision]');
      if (!button) return;
      const card = typeof button.closest === 'function' ? button.closest('[data-grant-card]') : null;
      if (!card) return;
      const decision = _text(button.getAttribute('data-grant-decision'));
      if (!GRANT_CARD_DECISIONS.includes(decision)) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      reportBusy(1);
      _decide(card, decision, fetchImpl, hooks())
        .catch(() => { /* expected: _decide reports its own failure on the card, never up into the click handler */ })
        .then(() => reportBusy(-1));
    });
  }
  if (typeof options.onToggle === 'function' && rootEl._grantCardToggleBound !== true) {
    rootEl._grantCardToggleBound = true;
    rootEl.addEventListener('toggle', (event) => {
      const el = event && event.target;
      if (!el || typeof el.matches !== 'function' || !el.matches('[data-grant-group-list]')) return;
      const group = typeof el.closest === 'function' ? el.closest('[data-grant-group]') : null;
      const key = group && typeof group.getAttribute === 'function' ? _text(group.getAttribute('data-grant-group')) : '';
      const h = hooks();
      if (typeof h.onToggle === 'function') h.onToggle(key, el.open === true);
    }, true);
  }
}


/**
 * The ONE line the read side ever paints, matched so that a second paint replaces the first
 * instead of stacking one line per sweep. The module writes this markup itself and escapes the sentence,
 * so the line's attributes carry no `>` and its text carries no `<`.
 */
const GRANT_RESTART_LINE_RE = /<div class="grant-card-restarting"[^>]*>[\s\S]*?<\/div>/;

/**
 * The poll. `sync(session, container)` renders the EM's pending cards into `container` at most once
 * per `intervalMs`; ANY other role (`tl`, none) clears the container and never issues a request.
 * The caller owns the tick (the desktop passes it to an existing 3 s sweep).
 *
 * `opts.tierOf(session)` reads the EM machine's link tier. With a tier, a failed read doubles
 * the wait (up to `opts.maxIntervalMs`, 60 s), 'down' sends nothing, and the outage banner is painted
 * once and cleared by the first good read; `tierChanged()` (wired to the tier store's change hook)
 * re-polls at once when a paused machine comes back. With no tier, every line below is today's path.
 *
 * @returns {{sync: (session:object, container:object) => Promise<{polled:boolean, reason?:string, ok?:boolean, count?:number}>,
 *   tierChanged: () => Promise<object|null>}}
 */
function createGrantCardsController(opts) {
  const options = opts || {};
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const intervalMs = Number.isFinite(options.intervalMs) ? Math.max(0, Number(options.intervalMs)) : GRANT_CARD_POLL_MS;
  const maxIntervalMs = Number.isFinite(options.maxIntervalMs) ? Number(options.maxIntervalMs) : GRANT_POLL_BACKOFF_MAX_MS;
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : null;
  // The pending-list poll is a background read — read it on the bulk lane when the
  // caller supplies one (`_desktopPollFetch`), else exactly as the injected fetchImpl does today.
  const pollFetchImpl = typeof options.pollFetchImpl === 'function' ? options.pollFetchImpl : fetchImpl;
  const tierOf = typeof options.tierOf === 'function' ? options.tierOf : null;
  // Phone only: paint the failure line on the phone-notice foundation (see `_errorBannerHtml`).
  const errorNotice = options.errorNotice === true;
  const esc = _escImpl(options);
  let lastAt = 0;
  let lastSessionId = '';
  let inflight = false;
  // Consulted only while the session's machine has a tier.
  let failures = 0;          // consecutive failed reads; the first good read resets it
  let outageBanner = false;  // the banner for this outage is already painted
  let paused = false;        // the last sync saw tier 'down' and sent nothing
  let lastArgs = null;       // {session, container} of the last sync, for tierChanged()
  // A dismissed failure text stays hidden until a DIFFERENT one (shared store when loaded); `resetOutage` forgets it.
  let dismissedErrorText = null; let lastErrorText = ''; let errorDismissId = ''; let errorDismissKey = '';
  let restartBox = null; // The container the neutral line was painted into, so a good read can clear it
  const resetOutage = () => {
    failures = 0; outageBanner = false; paused = false; dismissedErrorText = null;
    // The fast re-read belongs to the outage it was counted in — a good read ends both.
    retryAttempt = 0; retryAfterMs = 0;
    // "then the line clears" — a read that succeeded (or another session) ends the neutral line too.
    clearRestartLine();
  };
  // Grants the owner decided on this screen: never re-rendered, even by a poll that was already in
  // flight when the click landed (its list predates the decision). Pruned once a poll that started
  // after the decision no longer lists the id.
  const decided = new Map(); // id -> decidedAt
  const onDecided = (id) => {
    decided.set(_text(id), now());
    lastAt = 0; // the next tick re-reads the list instead of waiting out the interval
  };
  // The decisions the HUB is holding for this session, gid -> {verb,
  // machineName, lastAttempt}. While any is present the pending list is not the whole truth — a queued
  // grant still shows as pending on the box, so the render is told about it (the `decided` map's
  // sibling: that keeps a decided card from being repainted, this keeps a WAITING card from losing its
  // pending line and Undo to the next repaint).
  const queued = new Map();
  // The hub's own settle reports, gid -> {outcome, detail, verb}, drawn once each on the card.
  const settled = new Map();
  let queueMachineName = ''; // the hub's display name for the box, as its queued read reports it
  let queueAt = 0;           // last queued read (its own 3 s lane, independent of the pending poll)
  // The self-healing re-read of the pending list after a TRANSPORT refusal — max(Retry-After, 3 s)
  // doubling to 15 s, until a read succeeds (which `resetOutage` also ends).
  let retryAttempt = 0;
  let retryAfterMs = 0;
  const onQueued = (id, entry) => {
    const gid = _text(id);
    if (!gid) return;
    queued.set(gid, {
      verb: (entry && entry.verb) === 'deny' ? 'deny' : 'approve',
      machineName: _text(entry && entry.machineName) || queueMachineName,
      lastAttempt: null,
    });
    queueAt = 0; // read the hub's own view of it at once
    lastAt = 0;  // and repaint from the pending list, which now renders it in the pending state
  };
  const onUnqueued = (id) => {
    const gid = _text(id);
    queued.delete(gid);
    settled.delete(gid);
    queueAt = 0;
    lastAt = 0; // the next tick repaints the live buttons
  };
  // How many decisions (single or bulk) are in flight. While one is, a poll must not repaint —
  // it would detach the node the decision is writing to. When it drops to 0 the next tick
  // re-reads at once, so the freshly-decided list is not waited out.
  let busy = 0;
  const onBusy = (delta) => {
    busy = Math.max(0, busy + (Number(delta) || 0));
    if (busy === 0) lastAt = 0;
  };
  // The group keys whose disclosure is open, remembered across repaints. A `toggle` does not
  // bubble, so bindGrantCards listens in the capture phase.
  const openGroups = new Set();
  const onToggle = (key, open) => {
    const k = _text(key);
    if (!k) return;
    if (open) openGroups.add(k);
    else openGroups.delete(k);
  };

  function clear(container) {
    container.innerHTML = '';
    container.hidden = true;
    lastAt = 0;
    lastSessionId = '';
    resetOutage();
  }

  /** Count a failed read; true when its banner must NOT be repainted (already up this outage). */
  function failedRead(tier) {
    if (!tier) return false; // Untiered = today's per-poll banner, no backoff
    failures += 1;
    if (outageBanner) return true;
    outageBanner = true;
    return false;
  }

  /**
   * Record ONE failed pending
   * poll. The poll is a BACKGROUND read the owner did not ask for, so the rule
   * (a warning in another form is still a warning) makes it SILENT: nothing is painted
   * — no `.grant-card-error`, no role="alert", no Dismiss button — and no earlier card is disturbed.
   * `failures` still rises, which is what makes the NEXT attempt wait GRANT_POLL_BACKOFF_MAX_MS (
   * read by `sync`'s `waitMs`); the first 200 clears it (`resetOutage`). The only trace is the console.
   */
  function notePollFailure(status, code, session) {
    failures += 1;
    const debug = typeof console !== 'undefined' && typeof console.debug === 'function' ? console.debug : null;
    if (debug) debug('[grant-card] pending poll failed', { status: Number(status) || 0, code: _text(code), session: _text(session) });
  }

  /** The ONE exception to silence — a 401/403 pending read draws the
   *  strip's refused line (owner-ask-grant-card.js's `renderRefusedLine`) only while the row itself says a
   *  grant waits; with no known pending grant it paints nothing. Resolved global-first at CALL time (that
   *  module loads after this one; absent → nothing), and a later 200 clears the line with the container. */
  function drawRefusedLine(container, session, sessionId, failure) {
    const status = Number(failure && failure.status) || 0;
    if (status !== 401 && status !== 403) return;
    if (rowPendingGrantCountOf(session) <= 0) return;
    const draw = typeof globalThis !== 'undefined' ? globalThis.renderRefusedLine : null;
    const key = typeof globalThis !== 'undefined' && typeof globalThis.refusedLineKey === 'function'
      ? globalThis.refusedLineKey('strip', sessionId, rowPendingGrantsOf(session).map((grant) => _text(grant && grant.id)))
      : '';
    if (typeof draw !== 'function') return;
    draw(container, { surface: 'strip', status: status, code: _text(failure && failure.body && failure.body.code), dismissKey: key, storage: options.storage });
  }

  /** Paint the failure line; `status` (0 = unreachable) picks the phone tone. Dismiss is delegated once. */
  function paintError(container, text, status) {
    lastErrorText = text;
    const store = _noticeDismiss(); const errorId = 'grant-error:' + _text(sessionId);
    const hidden = store ? store.isDismissed(errorId, text) : (dismissedErrorText !== null && text === dismissedErrorText);
    if (hidden) {
      container.innerHTML = '';
      container.hidden = true;
      return;
    }
    errorDismissId = errorId; errorDismissKey = text;
    container.hidden = false;
    container.innerHTML = _errorBannerHtml(text, esc, errorNotice ? { tone: Number(status) > 0 ? 'danger' : 'warn' } : null);
    if (typeof container.addEventListener === 'function' && container._grantCardErrorBound !== true) {
      container._grantCardErrorBound = true;
      container.addEventListener('click', (event) => {
        const target = event && event.target;
        if (!target || typeof target.closest !== 'function' || !target.closest('[data-grant-error-dismiss]')) return;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        const s = _noticeDismiss();
        if (s) s.dismiss(errorDismissId, errorDismissKey);
        else dismissedErrorText = lastErrorText;
        container.innerHTML = '';
        container.hidden = true;
      });
    }
  }

  /**
   * The ONE neutral line a transport-coded read refusal paints — "M is restarting — the card
   * will refresh when it is back" (or "is not answering"), never red, never a `.grant-card-error`, never
   * a Dismiss: the owner cannot act on a machine coming back, so there is nothing to acknowledge. It
   * also counts the attempt, which is what makes the next read come back sooner than the normal window.
   */
  function paintRestartLine(container, session, code, retryAfter) {
    retryAttempt += 1;
    retryAfterMs = Number(retryAfter) || 0;
    drawRestartLine(container, session, code);
  }

  /**
   * The paint itself — ADDITIVE. Whatever an earlier read put on screen stays under the line,
   * because that card is still the owner's only way to act: an Approve/Deny is queued on the hub while
   * the machine is away, so a refused read must never take the card away (a phone whose strip
   * was emptied by the line could not be tapped at all, and the desktop's step-3
   * click needs the card to survive). Exactly one line is kept, and the strip's own repaint (or
   * `resetOutage`) is what removes it.
   */
  function drawRestartLine(container, session, code) {
    const line = _gq().grantQueueRestartLine(_sessionMachineOf(session) || queueMachineName, code);
    const html = '<div class="grant-card-restarting" data-grant-restarting="' + esc(_text(code))
      + '" role="status" aria-live="polite" style="opacity:.8;font-size:12px;padding:6px 10px;">' + esc(line) + '</div>';
    restartBox = container;
    container.hidden = false;
    if (typeof container.querySelector === 'function') {
      const prev = container.querySelector('[data-grant-restarting]');
      // The same sentence is already up (this sweep saw the same state): nothing to repaint.
      if (prev && _rowAttr(prev, 'data-grant-restarting') === _text(code)) return;
      if (prev && typeof prev.remove === 'function') prev.remove();
      if (typeof container.insertAdjacentHTML === 'function') {
        container.insertAdjacentHTML('afterbegin', html);
        return;
      }
      container.innerHTML = html + _text(container.innerHTML);
      return;
    }
    // A container that is not a DOM node (the same bare `{innerHTML, hidden}` double parts/01's card
    // helpers guard for): the string form of the branch above — drop an earlier line, then prepend.
    container.innerHTML = html + _text(container.innerHTML).replace(GRANT_RESTART_LINE_RE, '');
  }

  /** Drop the neutral line — a read that succeeded, or another session, is the only thing that ends it. */
  function clearRestartLine() {
    const container = restartBox;
    restartBox = null;
    if (!container) return;
    if (typeof container.querySelector === 'function') {
      const prev = container.querySelector('[data-grant-restarting]');
      if (prev && typeof prev.remove === 'function') prev.remove();
      return;
    }
    container.innerHTML = _text(container.innerHTML).replace(GRANT_RESTART_LINE_RE, '');
  }

  /**
   * Is there a CARD on screen this line would be telling the truth about? The line is additive.
   * It annotates a card the owner can still act on, so it paints only while a card is actually
   * in this container (`[data-grant-card]`), or while a decision of this session waits on the hub. The
   * strip is the ACTIVE session's own container, so a card in it belongs to this session; the card-node arm
   * is also the PHONE's only arm, since `public/m/app.js` never puts `pendingGrants` on a session.
   *
   * A row that merely DECLARES a pending grant is NOT a card on screen: with nothing rendered, the line
   * would be a notice about a background poll the owner did not ask for, and
   * (A background pending poll that fails paints nothing) keeps that poll silent. The line paints
   * again the moment a card is on screen (the very next refused read once a good read has rendered one).
   */
  function hasCardOnScreen(container) {
    if (queued.size > 0) return true;
    return typeof container.querySelector === 'function' && !!container.querySelector('[data-grant-card]');
  }

  /**
   * Fold one queued read into the controller's state. Returns true when the pending list is
   * worth re-reading at once — a grant entered or left the queue, or the hub settled one.
   */
  function absorbQueueView(view) {
    queueMachineName = _text(view.machineName) || queueMachineName;
    let changed = false;
    const next = new Map();
    for (const row of Array.isArray(view.queued) ? view.queued : []) {
      const gid = _text(row && row.gid);
      if (!gid) continue;
      const was = queued.get(gid);
      next.set(gid, {
        verb: _text(row.verb) === 'deny' ? 'deny' : 'approve',
        machineName: queueMachineName,
        lastAttempt: row && row.lastAttempt != null ? row.lastAttempt : (was ? was.lastAttempt : null),
      });
    }
    for (const gid of next.keys()) if (!queued.has(gid)) changed = true;
    for (const gid of queued.keys()) if (!next.has(gid)) changed = true;
    queued.clear();
    for (const [gid, entry] of next) queued.set(gid, entry);
    for (const row of Array.isArray(view.settled) ? view.settled : []) {
      const gid = _text(row && row.gid);
      const outcome = _text(row && row.outcome);
      // `cancelled` is the owner's own Undo: the buttons simply come back, with no line.
      if (!gid || !outcome || outcome === 'cancelled' || settled.has(gid)) continue;
      settled.set(gid, { outcome: outcome, detail: _text(row && row.detail), verb: _text(row && row.verb) });
      changed = true;
    }
    return changed;
  }

  /**
   * Draw each settled queued decision's outcome on the card the render just produced.
   * `delivered` is today's decided line and today's dismiss; every other outcome is its own sentence and
   * leaves the card where it is (the pending list will drop it on the next read once the box agrees).
   * A container that is not a DOM node (a test double) is left alone — the render string is the contract.
   */
  function applyQueueSettled(container, hooks) {
    if (!settled.size || !container || typeof container.querySelectorAll !== 'function') return;
    for (const card of Array.prototype.slice.call(container.querySelectorAll('[data-grant-card]'))) {
      const gid = _rowAttr(card, 'data-grant-id');
      const entry = gid ? settled.get(gid) : null;
      if (!entry) continue;
      settled.delete(gid);
      const verb = entry.verb === 'deny' ? 'deny' : 'approve';
      if (entry.outcome === 'delivered') {
        decided.set(gid, now()); // never repainted, even by a poll already in flight
        _markDecided(card, verb);
        _setStatus(card, _decisionLine(verb, _rowAttr(card, 'data-grant-lane')), false);
        _relabelGroupForCard(card);
        _scheduleDismiss(card, hooks);
        continue;
      }
      const line = _gq().grantQueueOutcomeText(entry, queueMachineName);
      if (line) _setStatus(card, line, false);
      if (typeof card.setAttribute === 'function') card.setAttribute('data-grant-queue-settled', entry.outcome);
    }
  }

  async function sync(session, container) {
    if (!container) return { polled: false, reason: 'no_container' };
    // A decision in flight owns the container — never repaint under it.
    if (busy > 0) return { polled: false, reason: 'deciding' };
    const sessionId = grantSessionIdOf(session);
    // The EM role OR the row's own grants — a box row without the stamp is still polled.
    if (!grantCardEligible(session) || !sessionId) {
      clear(container); // A row with neither the role nor grants never renders — and never requests — a card
      return { polled: false, reason: 'not_em' };
    }
    if (sessionId !== lastSessionId) { lastAt = 0; lastSessionId = sessionId; resetOutage(); }
    lastArgs = { session, container };
    // A machine the hub reports 'down' is not asked at all; coming back re-reads at once.
    // While this is the ONLY thing that knows the box is gone — the hub can
    // still answer the pending read from its own side, so the refusal branch below never runs on the
    // desktop — it paints the same neutral line. The line appears on the first 3 s sweep after the tier
    // turns down, never red, and `polled:false, reason:'link_down'` is unchanged: still no request.
    const tier = _tierWordOf(tierOf, session);
    if (tier === 'down') {
      paused = true;
      if (hasCardOnScreen(container)) drawRestartLine(container, session, 'machine_unreachable');
      return { polled: false, reason: 'link_down' };
    }
    if (paused) { paused = false; failures = 0; lastAt = 0; }
    if (inflight) return { polled: false, reason: 'inflight' };
    if (typeof fetchImpl !== 'function') return { polled: false, reason: 'no_fetch' };
    // While the hub holds a decision for this session, its queued read runs on its
    // own 3 s lane — BEFORE the pending throttle, because it is what turns a delivered entry into today's
    // decided line and an Undo into live buttons. Any change re-reads the pending list at once.
    if (queued.size > 0 && (queueAt === 0 || (now() - queueAt) >= _gq().GRANT_QUEUE_POLL_MS)) {
      queueAt = now();
      const view = await _gq().readGrantQueue(sessionId, pollFetchImpl);
      if (view.ok && absorbQueueView(view)) lastAt = 0;
    }
    // After a failed poll the next attempt is scheduled at GRANT_POLL_BACKOFF_MAX_MS
    // (60 s), not the normal 10 s. Unconditional — the silent-failure rule it pairs with is not
    // tier-gated either. A 200 clears `failures` (`resetOutage` above), so the rate returns to normal.
    // A TRANSPORT refusal that painted the neutral line re-reads sooner — max(Retry-After,
    // 3 s) doubling to 15 s — until a read succeeds, which is the same `resetOutage` above.
    const waitMs = failures > 0
      ? (retryAttempt > 0 ? _gq().grantQueueRetryDelayMs(retryAfterMs, retryAttempt - 1) : maxIntervalMs)
      : intervalMs;
    if (lastAt && (now() - lastAt) < waitMs) return { polled: false, reason: 'throttled' };
    lastAt = now();
    const startedAt = lastAt;
    inflight = true;
    try {
      const res = await pollFetchImpl(grantCardsUrlFor(sessionId), { headers: { Accept: 'application/json' } });
      if (!res || res.ok !== true) {
        const failure = await _readErrorBody(res);
        const reason = _text(failure.body.code).trim() || 'http_error';
        // A failed background poll paints NOTHING and leaves an earlier 200's cards in place —
        // whatever the code (owner-gate, machine_link_down, machine_unreachable, machine_restarting,
        // any other non-200). Record it on the console and back off; the owner acts through the EM
        // transcript or the phone. (The 403 the hub now answers for an unprovable owner route
        // lands here and is silent too.)
        notePollFailure(failure.status, reason, sessionId);
        // The OTHER exception to silence — a TRANSPORT refusal, and only while a
        // card is actually on screen (the same gate the refused line uses: with nothing rendered the
        // line would be a notice about a poll the owner did not ask for, and every earlier fixture keeps
        // painting nothing). `hasCardOnScreen`'s card-node arm is also the PHONE's only arm.
        // It is one neutral line, never red, and the read comes back sooner.
        const transport = _gq().grantQueueTransportCode(failure.body);
        if (transport && hasCardOnScreen(container)) {
          paintRestartLine(container, session, transport, _retryAfterMsOf(res));
        } else {
          // The other exception — an auth refusal while the row says a grant waits.
          drawRefusedLine(container, session, sessionId, failure);
        }
        return { polled: true, ok: false, reason };
      }
      resetOutage(); // The first good read ends the outage; the render below replaces its banner
      const body = await (typeof res.json === 'function' ? res.json().catch(() => null /* expected: an unreadable pending payload renders as no cards */) : null);
      const listed = body && Array.isArray(body.grants) ? body.grants : [];
      // The lane hub-asks this EM's lanes raised, on the same payload (older servers omit it).
      const listedAsks = body && Array.isArray(body.hubAsks) ? body.hubAsks : [];
      const listedIds = new Set([
        ...listed.map((g) => _text(g && g.id)),
        ...listedAsks.map((ask) => _text(ask && ask.askId)),
      ]);
      for (const [id, at] of decided) if (at <= startedAt && !listedIds.has(id)) decided.delete(id);
      const grants = listed.filter((g) => !decided.has(_text(g && g.id)));
      // A hub ask the owner already decided is never painted back by an in-flight poll either.
      const hubs = listedAsks.filter((ask) => !decided.has(_text(ask && ask.askId)));
      // The card's own click seam + the hub's settle reports, for the render below and for the
      // "nothing is listed" branch (a delivered entry still has to say what it decided, and dismiss).
      const boundHooks = {
        fetchImpl, onDecided, setTimeoutImpl: options.setTimeoutImpl, dismissMs: options.dismissMs,
        onBusy: onBusy, onToggle: onToggle, onQueued: onQueued, onUnqueued: onUnqueued,
        // The desktop card draws its own refusal line; the phone (errorNotice) never draws it.
        refusalLine: !errorNotice,
      };
      if (!grants.length && !hubs.length) {
        applyQueueSettled(container, boundHooks);
        // A queued card, or one the just-drawn settle report is still showing, is the controller's — never
        // blanked by a pending list the hub has already moved past.
        const stillShowing = queued.size > 0
          || (typeof container.querySelector === 'function' && !!container.querySelector('[data-grant-card]'));
        if (!stillShowing) {
          container.innerHTML = '';
          container.hidden = true;
        }
        return { polled: true, ok: true, count: 0 };
      }
      const nowMs = now();
      container.innerHTML = renderGrantCards(grants, {
        // A queued grant keeps its card but shows the pending line and an Undo.
        escHtml: esc, sessionId, openGroups: openGroups, nowMs: nowMs, hideRefusal: errorNotice, queued: queued,
      }) + _hubAsks('renderHubAskCards')(hubs, { escHtml: esc, sessionId: sessionId, nowMs: nowMs });
      container.hidden = false;
      bindGrantCards(container, boundHooks);
      applyQueueSettled(container, boundHooks);
      return { polled: true, ok: true, count: grants.length + hubs.length };
    } catch (error) {
      // HANDLE: a rejected fetch is the same SILENT background failure as a non-200 (nothing is
      // painted, earlier cards stay), recorded on the console; the backoff comes from `notePollFailure`.
      notePollFailure(0, 'network_error', sessionId);
      return { polled: true, ok: false, reason: 'network_error' };
    } finally {
      inflight = false;
    }
  }

  /** The tier store's change hook. A paused machine that is no longer 'down' is read now. */
  async function tierChanged() {
    if (!paused || !lastArgs) return null;
    if (_tierWordOf(tierOf, lastArgs.session) === 'down') return null;
    return sync(lastArgs.session, lastArgs.container);
  }

  return { sync, tierChanged };
}

// --- The pending-grant COUNT sweep --------------------------------------------------

/** Normalize `sweep`'s input: an array of `{id, program}` / `[id, session]`, or a session Map. */
function _pendingGrantSweepEntries(sessions) {
  const out = [];
  const add = (id, session) => {
    const sid = _text(id).trim();
    if (sid) out.push({ id: sid, session: session });
  };
  if (!sessions) return out;
  if (typeof sessions.entries === 'function' && typeof sessions.get === 'function') {
    for (const [key, session] of sessions.entries()) add(key, session);
    return out;
  }
  for (const item of Array.isArray(sessions) ? sessions : []) {
    if (Array.isArray(item)) add(item[0], item[1]);
    else add(item && item.id, item);
  }
  return out;
}

/**
 * The count behind the sidebar's "N to approve". `sweep(sessions)` asks every PROGRAM EM session
 * (never a lane) for its pending list at most once per `intervalMs`, with at most ONE request
 * in flight overall; a successful read sets that EM's count, a failed read keeps the previous count and
 * logs itself on the console (it is never turned into chip prose). `onChange` fires once per
 * sweep in which any count changed, which is what re-renders the list. Never throws.
 *
 * With `opts.tierOf(session)` giving that EM machine's tier, a failed read doubles that EM's
 * wait (30→60 s cap), a 'down' machine is skipped without a request, and `tierChanged()` re-sweeps at
 * once when a skipped machine comes back. No tier = today's fixed interval.
 *
 * @returns {{sweep: (sessions:*) => Promise<void>, countFor: (id:*) => number, errorFor: (id:*) => string,
 *  tierChanged: () => Promise<boolean>}} — `errorFor` always answers ''.
 */
function createPendingGrantCounter(opts) {
  const options = opts || {};
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : null;
  // This counter's per-EM reads are background polls — same request, bulk lane.
  const pollFetchImpl = typeof options.pollFetchImpl === 'function' ? options.pollFetchImpl : fetchImpl;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const intervalMs = Number.isFinite(options.intervalMs) ? Math.max(0, Number(options.intervalMs)) : GRANT_COUNT_POLL_MS;
  const maxIntervalMs = Number.isFinite(options.maxIntervalMs) ? Number(options.maxIntervalMs) : GRANT_POLL_BACKOFF_MAX_MS;
  const onChange = typeof options.onChange === 'function' ? options.onChange : null;
  const tierOf = typeof options.tierOf === 'function' ? options.tierOf : null;
  // Per EM id — consulted only while that EM's machine has a tier.
  const failures = new Map(); // id -> consecutive failed reads
  const paused = new Set();   // ids skipped because their machine was 'down'
  let lastSessions = null;    // the last sweep's input, for tierChanged()
  const counts = new Map();
  // What each ROW said it carried, recorded as the sweep walks `state.sessions` (the simpler
  // of the two options available — the chip render stays untouched). This is the count the
  // row itself published, so a row whose read is refused still shows "N to approve".
  const rowCounts = new Map();
  // A failed read carries NO text — the chip never
  // grows a tooltip or a "grants ?" out of it ("a warning in another form is still a warning"). This
  // set only remembers which EM's current outage has already reached the console, so a long outage is
  // logged once while tiered (and on every read while untiered) exactly as the old text was kept.
  const outageLogged = new Set();
  const lastAt = new Map();
  let inflight = false;

  /** Count a failed read (the backoff input) — the console is its only trace. */
  function failedRead(id, tier, status) {
    if (tier) {
      failures.set(id, (failures.get(id) || 0) + 1);
      if (outageLogged.has(id)) return;
      outageLogged.add(id);
    }
    const debug = typeof console !== 'undefined' && typeof console.debug === 'function' ? console.debug : null;
    if (debug) debug('[grant-card] pending count read failed', { session: id, status: Number(status) || 0 });
  }

  async function readOne(id, tier) {
    try {
      const res = await pollFetchImpl(grantCardsUrlFor(id), { headers: { Accept: 'application/json' } });
      if (!res || res.ok !== true) {
        failedRead(id, tier, res && res.status);
        return false;
      }
      const body = await (typeof res.json === 'function' ? res.json().catch(() => null /* expected: an unreadable pending payload counts as no grants */) : null);
      const grants = body && Array.isArray(body.grants) ? body.grants : [];
      const before = counts.has(id) ? counts.get(id) : 0;
      counts.set(id, grants.length);
      outageLogged.delete(id);
      failures.delete(id);
      return before !== grants.length;
    } catch {
      // expected: CTM is unreachable — keep the last known count; nothing is painted
      failedRead(id, tier, 0);
      return false;
    }
  }

  async function sweep(sessions) {
    if (!fetchImpl || inflight) return;
    lastSessions = sessions;
    inflight = true;
    let changed = false;
    try {
      for (const entry of _pendingGrantSweepEntries(sessions)) {
        // Recorded for EVERY row, before the gate: a row the hub cannot stamp as an EM still publishes
        // its own count, and that is the whole point.
        rowCounts.set(entry.id, rowPendingGrantCountOf(entry.session));
        if (!grantCardEligible(entry.session)) continue;
        // A 'down' machine is not asked; the first sweep after it comes back reads at once.
        const tier = _tierWordOf(tierOf, entry.session);
        if (tier === 'down') { paused.add(entry.id); continue; }
        if (paused.delete(entry.id)) { lastAt.delete(entry.id); failures.delete(entry.id); }
        const waitMs = tier ? grantPollIntervalFor(intervalMs, failures.get(entry.id) || 0, maxIntervalMs) : intervalMs;
        // A Map presence check, not a truthiness one: an injectable clock may legitimately read 0.
        if (lastAt.has(entry.id) && (now() - lastAt.get(entry.id)) < waitMs) continue;
        lastAt.set(entry.id, now());
        if (await readOne(entry.id, tier)) changed = true;
      }
    } finally {
      inflight = false;
    }
    if (changed && onChange) onChange();
  }

  return {
    sweep: sweep,
    // The row's own count wins when it is larger — a refused read never hides a pending grant.
    countFor: (id) => {
      const key = _text(id);
      const swept = counts.has(key) ? counts.get(key) : 0;
      const row = rowCounts.has(key) ? rowCounts.get(key) : 0;
      return Math.max(swept, row);
    },
    // Always '' — the sweep records no failure text (kept in the API so callers need not change).
    errorFor: () => '',
    // The tier store's change hook — re-sweep now when a skipped machine is no longer 'down'.
    tierChanged: async () => {
      if (!paused.size || !lastSessions) return false;
      const back = _pendingGrantSweepEntries(lastSessions)
        .some((entry) => paused.has(entry.id) && _tierWordOf(tierOf, entry.session) !== 'down');
      if (!back) return false;
      await sweep(lastSessions);
      return true;
    },
  };
}

// --- the desktop binding -----------------------------------------------------------------------

let _desktopController = null;
let _desktopCounter = null;
let _tierUnsubscribe = null;

/** The page's relay-link-state seam (public/js/terminal/relay-link-state.js), or null (phone, tests). */
function _pageLinkState() {
  const api = typeof window !== 'undefined' && window ? window.CTMRelayLinkState : null;
  return api && typeof api === 'object' ? api : null;
}

/** The EM machine's tier from the page's ONE tier seam; null = no store / local / untiered. */
function _pageTierOf(session) {
  const api = _pageLinkState();
  const machine = _linkMachineOf(session);
  if (!api || typeof api.tierFor !== 'function' || !machine) return null;
  return api.tierFor(machine);
}

/**
 * Subscribe both desktop pollers to the tier store's change hook, once. A store that exposes
 * no `onTierChange` leaves recovery to the next 3 s sweep tick (which re-reads at once: the pause cleared
 * the throttle). Retried on every sweep until it takes, so script load order never matters.
 */
function _subscribeDesktopTierChanges() {
  if (_tierUnsubscribe) return;
  const api = _pageLinkState();
  if (!api || typeof api.onTierChange !== 'function') return;
  const off = api.onTierChange(() => {
    if (_desktopController) _desktopController.tierChanged().catch(() => { /* expected: sync renders its own failure on the container */ });
    if (_desktopCounter) _desktopCounter.tierChanged().catch(() => { /* expected: the sweep records each failure in its own map */ });
  });
  _tierUnsubscribe = typeof off === 'function' ? off : () => {};
}

/** The desktop's shared counter: a count change redraws the Active Sessions list. */
function _desktopPendingGrantCounter() {
  if (!_desktopCounter) {
    _desktopCounter = createPendingGrantCounter({
      fetchImpl: _desktopFetch,
      pollFetchImpl: _desktopPollFetch,
      tierOf: _pageTierOf,
      onChange: () => { if (typeof renderSessionList === 'function') renderSessionList(true); },
    });
  }
  return _desktopCounter;
}

/** The tree's read of the sweep's map. 0 for an unknown id (or before the first sweep). */
function pendingGrantCountFor(emSessionId) {
  return _desktopCounter ? _desktopCounter.countFor(emSessionId) : 0;
}

/** The failure text of that EM's last read — always '' now (the sweep records no prose). */
function pendingGrantErrorFor(emSessionId) {
  return _desktopCounter ? _desktopCounter.errorFor(emSessionId) : '';
}

/** The request init the desktop's direct fetch sends: the app's own token, plus the caller's headers. */
function _desktopInit(options) {
  const state = typeof window !== 'undefined' ? window._ctmState : null;
  const headers = Object.assign({}, (options && options.headers) || {});
  if (state && state.token) headers.Authorization = 'Bearer ' + state.token;
  return Object.assign({}, options, { headers });
}

/** The desktop's fetch: the app's own token, and the browser's own Sec-Fetch-* metadata. */
function _desktopFetch(url, options) {
  return fetch(url, _desktopInit(options));
}

