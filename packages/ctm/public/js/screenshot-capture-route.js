'use strict';

// The whole client path between "the server captured a screenshot" and "the annotate overlay is
// open" used to be silent — captures were `ok` server-side while the overlay
// never opened and nothing anywhere named the branch that dropped them. This file is the same
// routing logic moved out of public/index.html verbatim (open/defer/drop/claim are unchanged,
// byte-for-byte), plus one named outcome per _routeScreenshotCapture call.
//
// The hotkey daemon's capture is broadcast to ALL clients (server.js: `for (const client of
// wss.clients)`). Two failure modes bracket the right behavior, and js/screenshot-router.js threads
// between them (see that file's header):
//   - Open in every tab → background windows get a stuck full-viewport #screenshot-editor overlay
//     (pointer-events:auto, z-index 100001) that swallows terminal wheel events ("scroll broken").
//   - Open only when focused → pressing the global Cmd+Shift+S while working in ANOTHER app (no CTM
//     window focused) drops the capture entirely ("only works on the CTM page").
// Policy: open in the focused+visible window; otherwise DEFER and open on the first CTM window the
// user switches back to — exactly one tab. A localStorage claim keyed on the capture id makes a
// second overlay impossible across sibling tabs of the same browser.
//
// This file only references Screenshot, _rootPrivateRuntime, state, toast, send and ScreenshotRouter
// at CALL time (every top-level statement here is a declaration or a listener registration), so it
// is safe to load before the inline dashboard script that defines them.
const _SCREENSHOT_CLAIM_KEY = 'ctm:screenshotClaims';
const _SCREENSHOT_CLAIM_TTL_MS = 5 * 60 * 1000;
let _pendingScreenshotCapture = null;
let _screenshotCaptureGeneration = 0;

function _screenshotLeaseCurrent(lease) {
  try { return !!lease && window.CTMRootPrivateAccess?.isCurrent(lease) === true; } catch { return false; }
}
function _screenshotStore(lease) {
  if (!_screenshotLeaseCurrent(lease)) return null;
  try { return _rootPrivateRuntime?.storageFor?.(lease) || null; } catch { return null; }
}
function _screenshotClaimsRead(store) {
  try { return JSON.parse(store?.getItem(_SCREENSHOT_CLAIM_KEY) || '{}') || {}; }
  catch { return {}; }
}
function _screenshotIsClaimed(key, store) {
  try { return ScreenshotRouter.isClaimed(_screenshotClaimsRead(store), key, Date.now(), _SCREENSHOT_CLAIM_TTL_MS); }
  catch { return false; }
}
function _screenshotRecordClaim(key, store) {
  try {
    const next = ScreenshotRouter.recordClaim(_screenshotClaimsRead(store), key, Date.now(), _SCREENSHOT_CLAIM_TTL_MS);
    store.setItem(_SCREENSHOT_CLAIM_KEY, JSON.stringify(next));
    return true;
  } catch { return false; }
}
function _documentFocusedVisible() {
  try {
    if (document.visibilityState === 'hidden') return false;
    if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false;
    return true;
  } catch { return true; }
}

function _screenshotCaptureKey(msg) {
  try { return ScreenshotRouter.captureKey(msg); } catch { return ''; }
}
// The cross-tab claim/dedup key for a screenshot message. A `screenshot-captured` payload is
// keyed by its id (falling back to filename); a `screenshot-failed` payload has neither, so it
// is keyed as 'failed:' + (file || ts) — deliberately distinct from any capture key, so a
// failure never collides with a successful capture's claim.
function _screenshotCleanupKey(msg) {
  if (msg && msg.type === 'screenshot-failed') {
    return 'failed:' + String((msg.file != null ? msg.file : '') || msg.ts || '');
  }
  return _screenshotCaptureKey(msg);
}

// --- Screenshot outcome reporting ----------------------------------------------------------
// Exactly one outcome per _routeScreenshotCapture call. The local breadcrumb ring always takes it
// (it survives a dead socket); the hub gets the same record as one `client-diag` /
// `screenshot-route` frame -> one `[screenshot-client]` line (lib/client-diag-handler.js). A frame
// the socket refused is held (cap 10, oldest dropped) and retried at the start of the next route
// call and on window focus, so a capture that lands while the socket is reconnecting still names
// its branch.
const _SCREENSHOT_OUTCOME_QUEUE_MAX = 10;
const _screenshotOutcomeQueue = [];

function _screenshotDeliverOutcomeFrame(frame) {
  try { return typeof send === 'function' && send(frame) !== false; }
  catch { /* expected: a socket that throws on send is a closed socket — the frame stays queued */ return false; }
}

function _trimScreenshotOutcomeQueue() {
  while (_screenshotOutcomeQueue.length > _SCREENSHOT_OUTCOME_QUEUE_MAX) _screenshotOutcomeQueue.shift();
}

function _flushScreenshotOutcomes() {
  if (!_screenshotOutcomeQueue.length) return;
  const pending = _screenshotOutcomeQueue.splice(0, _screenshotOutcomeQueue.length);
  for (const frame of pending) {
    if (!_screenshotDeliverOutcomeFrame(frame)) _screenshotOutcomeQueue.push(frame);
  }
  _trimScreenshotOutcomeQueue();
}

// The four outcomes that mean "this window has nothing to show and the
// captured file is either open elsewhere or deliberately not surfaced". Every OTHER outcome leaves a
// persistent "Screenshot waiting" card, so a capture the server saved is never silently lost — the
// 3.5 s toast this replaces auto-dismissed, was invisible in a hidden tab, and pointed at an "Images"
// page that does not exist (that text is gone).
const _SCREENSHOT_CARD_SUPPRESSED_OUTCOMES = new Set(['opened', 'deferred', 'dropped-claimed', 'failed-toast', 'permission-card']);

// --- Retire an opened capture from the server ring -------------------------------------------
// A capture this page OPENED must leave the server's recent ring, or the next focus refresh lists it
// again and paints a spurious "Screenshot waiting" card for a shot that just opened (dev-instance
// walk). Every `opened` outcome acks — the broadcast path, a deferred capture opened on focus, and
// the card's Open all report it through reportScreenshotOutcome. The page ALSO records the filename
// locally (ScreenshotPickup.noteOpened / noteDeferred) so a refresh that races the ack paints no
// card either (see screenshot-pickup-ui.js refreshRecent).
function _screenshotCaptureFilename(msg) {
  return String((msg && (msg.filename || msg.file)) || '');
}

function _noteCaptureHandled(msg, kind) {
  const filename = _screenshotCaptureFilename(msg);
  if (!filename) return;
  try {
    const api = window.ScreenshotPickup;
    if (kind === 'deferred') api?.noteDeferred?.(filename);
    else api?.noteOpened?.(filename);
  } catch { /* expected: local suppression is advisory — its failure must never break routing */ }
}

function _ackOpenedCapture(msg) {
  const filename = _screenshotCaptureFilename(msg);
  if (!filename || typeof fetch !== 'function') return;
  try {
    let url = '/api/screenshot/recent/' + encodeURIComponent(filename) + '/ack';
    const headers = { 'Content-Type': 'application/json' };
    let token = '';
    try { token = window._ctmState?.token ? String(window._ctmState.token) : ''; } catch { token = ''; }
    if (token) { headers.Authorization = 'Bearer ' + token; url += '?token=' + encodeURIComponent(token); }
    const pending = fetch(url, { method: 'POST', headers, body: JSON.stringify({ action: 'opened' }) });
    if (pending && typeof pending.catch === 'function') pending.catch(() => { /* expected: a failed ack must never break screenshot routing */ return null; });
  } catch { /* expected: a failed ack must never break screenshot routing */ }
}

function _showScreenshotWaitingCard(msg, outcome) {
  try {
    const filename = String((msg && (msg.filename || msg.file)) || '');
    if (!filename) return;
    window.ScreenshotPickup?.showWaitingCard?.({
      filename,
      ts: msg && Number.isFinite(msg.ts) ? msg.ts : Date.now(),
      reason: outcome,
      onOpen: () => _openCaptureFromCard(msg),
    });
  } catch { /* expected: showing the card must never break screenshot routing */ }
}

// "Open re-runs openFromCapture": the card's Open button comes back through the route, which
// re-verifies identity exactly as the first attempt did (owner isolation is unchanged).
async function _openCaptureFromCard(msg) {
  const startedAtMs = Date.now();
  const lease = window.CTMRootPrivateAccess?.capture?.();
  if (!lease) return false;
  try {
    const opened = await Screenshot.openFromCapture(msg, lease);
    reportScreenshotOutcome(msg, opened === true ? 'opened' : (Screenshot.lastOpenFailure?.() || 'superseded'), startedAtMs);
    return opened === true;
  } catch { /* expected: a failed re-open keeps the card — the file is still saved */ return false; }
}
window.openScreenshotCaptureFromCard = _openCaptureFromCard;

function reportScreenshotOutcome(msg, outcome, startedAtMs) {
  const details = {
    outcome,
    ms: Date.now() - startedAtMs,
    focused: _documentFocusedVisible(),
    visibility: document.visibilityState,
    key: String((msg && (msg.filename || msg.file)) || '').slice(0, 16),
  };
  try { window.__ctmBreadcrumb && window.__ctmBreadcrumb('screenshot-route', details); }
  catch { /* expected: the breadcrumb ring is advisory; its failure must never break screenshot routing */ }
  const frame = { type: 'client-diag', event: 'screenshot-route', id: 'screenshot:' + (details.key || 'none'), details };
  if (!_screenshotDeliverOutcomeFrame(frame)) {
    _screenshotOutcomeQueue.push(frame);
    _trimScreenshotOutcomeQueue();
  }
  // An opened capture is retired from the ring (ack) and recorded locally as handled;
  // a deferred capture is recorded locally too, so a focus refresh that races the eventual open paints
  // no card for it either.
  if (outcome === 'opened') { _noteCaptureHandled(msg, 'opened'); _ackOpenedCapture(msg); }
  else if (outcome === 'deferred') { _noteCaptureHandled(msg, 'deferred'); }
  if (!_SCREENSHOT_CARD_SUPPRESSED_OUTCOMES.has(outcome)) _showScreenshotWaitingCard(msg, outcome);
}

async function _routeScreenshotCapture(msg, receivingLease) {
  const startedAtMs = Date.now();
  _flushScreenshotOutcomes();
  const generation = ++_screenshotCaptureGeneration;
  const access = window.CTMRootPrivateAccess;
  const lease = receivingLease || access?.capture?.();
  const current = () => generation === _screenshotCaptureGeneration && _screenshotLeaseCurrent(lease);
  if (!access || !lease || !current()) {
    reportScreenshotOutcome(msg, 'lease-missing', startedAtMs);
    return false;
  }
  // The open/defer/drop decision is made from LOCAL state FIRST, with no
  // network call. The old pre-verify here ran `access.verifyCurrent(lease)` before deciding, so a
  // hidden/unfocused window whose identity read failed (or timed out behind a socket-starved pool)
  // DROPPED the capture instead of deferring it — the hotkey shot was saved but never surfaced.
  // Defer and drop make no request at all now; the open path still fails closed, because
  // `Screenshot.openFromCapture` runs its own identity verification and reports `identity-failed`.
  const key = _screenshotCleanupKey(msg);
  if (!current()) {
    reportScreenshotOutcome(msg, 'superseded', startedAtMs);
    return false;
  }
  const store = _screenshotStore(lease);
  if (!store) {
    reportScreenshotOutcome(msg, 'store-missing', startedAtMs);
    return false;
  }
  if (!current()) {
    reportScreenshotOutcome(msg, 'superseded', startedAtMs);
    return false;
  }
  let action = 'open';
  try {
    action = ScreenshotRouter.decideCaptureAction({
      focused: _documentFocusedVisible(),
      visible: document.visibilityState !== 'hidden',
      claimed: _screenshotIsClaimed(key, store),
    });
  } catch { action = 'open'; }
  if (!current()) {
    reportScreenshotOutcome(msg, 'superseded', startedAtMs);
    return false;
  }
  if (action === 'drop') {
    if (_pendingScreenshotCapture?.lease === lease && _screenshotCleanupKey(_pendingScreenshotCapture.message) === key) _pendingScreenshotCapture = null;
    reportScreenshotOutcome(msg, 'dropped-claimed', startedAtMs);
    return false;
  }
  if (action === 'defer') {
    const pending = { message: msg, lease };
    if (!access.registerDisposer(lease, () => {
      if (_pendingScreenshotCapture === pending) _pendingScreenshotCapture = null;
    })) {
      reportScreenshotOutcome(msg, 'lease-missing', startedAtMs);
      return false;
    }
    _pendingScreenshotCapture = pending;
    reportScreenshotOutcome(msg, 'deferred', startedAtMs);
    return true;
  }
  if (_pendingScreenshotCapture?.lease === lease) _pendingScreenshotCapture = null;
  if (!current()) {
    reportScreenshotOutcome(msg, 'superseded', startedAtMs);
    return false;
  }
  _screenshotRecordClaim(key, store);
  if (!current()) {
    reportScreenshotOutcome(msg, 'superseded', startedAtMs);
    return false;
  }
  // A failed capture has no image to open — surface it as an error toast. A best-effort UI
  // nicety must never throw (the guarantee is that the failure is SHOWN, not that the
  // toast succeeds), so the toast is guarded.
  if (msg && msg.type === 'screenshot-failed') {
    // The hotkey path's permission verdict and busy collision reach the
    // page as a `kind`. A permission failure is shown as a card with the permission
    // text — not as a transient toast, which is invisible in a hidden tab.
    if (msg.kind === 'permission') {
      try { window.ScreenshotPickup?.showPermissionCard?.(msg); }
      catch { /* expected: a UI nicety must never break screenshot routing */ }
      reportScreenshotOutcome(msg, 'permission-card', startedAtMs);
      return true;
    }
    try {
      const err = String((msg && msg.error) || 'unknown error');
      const file = msg && msg.file ? String(msg.file) : '';
      toast('Screenshot failed: ' + err + (file ? ' (kept as ' + file + ')' : ''), { type: 'error', key: 'screenshot-error' });
    } catch { /* expected: showing a toast must never break screenshot routing */ }
    reportScreenshotOutcome(msg, 'failed-toast', startedAtMs);
    return true;
  }
  const opened = await Screenshot.openFromCapture(msg, lease);
  // openFromCapture lives in index.html (it owns the annotate editor) and records the exact exit it
  // took in `Screenshot.lastOpenFailure()`; '' means "it opened" (the `openEditor` path freed the
  // busy/claim state) but the final liveness re-check failed — i.e. superseded.
  reportScreenshotOutcome(msg, opened === true ? 'opened' : (Screenshot.lastOpenFailure?.() || 'superseded'), startedAtMs);
  return opened;
}

function onScreenshotCaptured(msg) {
  void _routeScreenshotCapture(msg);
}

function onScreenshotFailed(msg) {
  void _routeScreenshotCapture(msg);
}

// When this CTM window regains focus/visibility, surface a screenshot captured while the
// user was in another app. _routeScreenshotCapture re-evaluates focus, so only the window
// actually brought to front opens it (and a sibling tab's claim turns this into a no-op).
function _flushPendingScreenshotOnReturn() {
  const pending = _pendingScreenshotCapture;
  if (!pending || !_screenshotLeaseCurrent(pending.lease) || !_documentFocusedVisible()) return;
  void _routeScreenshotCapture(pending.message, pending.lease);
}
window.addEventListener('focus', _flushPendingScreenshotOnReturn);
// A screenshot outcome recorded while the socket was down is retried on focus (the route call
// itself also flushes, so a dropped frame is not lost behind a stale queue).
window.addEventListener('focus', _flushScreenshotOutcomes);
document.addEventListener('visibilitychange', _flushPendingScreenshotOnReturn);
// A sibling tab (same browser) claimed the capture → drop our held copy so it can't pop later.
window.addEventListener('storage', (e) => {
  const pending = _pendingScreenshotCapture;
  if (!pending || !_screenshotLeaseCurrent(pending.lease)) return;
  let scopedKey;
  try { scopedKey = _rootPrivateRuntime.key(_SCREENSHOT_CLAIM_KEY, pending.lease); } catch { return; }
  if (e.key !== scopedKey) return;
  const store = _screenshotStore(pending.lease);
  if (_screenshotIsClaimed(_screenshotCaptureKey(pending.message), store)) _pendingScreenshotCapture = null;
});
