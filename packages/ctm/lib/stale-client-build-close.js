'use strict';
//
// A tab from a previous build that fails the hello-path asset-epoch check
// (`handleClientInfo`, server.js) used to be sent a `client-update-available` banner
// and nothing else -- the socket stayed open forever, still speaking a protocol the
// server had deleted 36 message types from. This module holds the pure decision
// logic for the fix: when to arm a reload-then-close grace timer, and whether the
// grace period should actually end in a close (only if the socket is STILL open and
// STILL on a stale asset epoch when the timer fires -- a client that reconnects with
// the matching epoch in the meantime must never be closed).
//
// Deliberately NOT a revival of the deleted lib/stale-client-reload-nudge.js: that
// module's `server-restarting` + unconditional 2s close was a reconnect-loop hazard
// (note in the old file) for a DIFFERENT scenario (protocol-incompatible
// clients dropped forever). This module only ever answers the one scenario named in
// the binding rule: an asset-epoch-mismatch on an otherwise wire-compatible client,
// with a `client-update-available` advisory (not `server-restarting`) and a 30s
// grace window before the close, tested by fires-at-most-once callers upstream.

const CLOSE_CODE = 4012;
const CLOSE_REASON = 'stale-client-reload';
const DEFAULT_GRACE_MS = 30000;
const DEFAULT_MAX_ARMS_PER_CLIENT = 2;

// Each reconnect is a NEW socket, so a tab whose reload does not change the epoch (HTTP-cached
// index.html, a browser extension pinning old assets, mid-deploy) would otherwise be armed and
// closed 4012 every 30s forever while planClientReload's once-per-diskEpoch guard suppresses the
// client from ever re-reloading -- the paint-recovery reload-loop shape. Budget arms per
// TAB IDENTITY (see tabIdentityFor below), NOT per `ws.clientId` -- server.js mints a fresh
// `crypto.randomUUID()` for `clientId` on every connection, so keying on it gave every reconnect
// a virgin budget (`_armCountByClientId` grew one entry per socket forever and
// the budget never actually bounded anything). Module-level, survives across sockets from the
// SAME tab identity, reset only by a fresh server boot -- an actual new build fixes the client
// for good, so this budget is never meant to reset itself mid-process. Bounded below (age + size)
// so an attacker/bug spraying distinct fake identities cannot grow this map without limit.
const _armCountByClientId = new Map(); // key -> { count, at }

const MAX_TRACKED_TAB_IDENTITIES = 512;
const MAX_TRACKED_TAB_IDENTITY_AGE_MS = 60 * 60 * 1000; // 1h

// Stable per-tab (per-page-load) identity for the arm budget: the client mints `loadedAt`
// once at script parse (`_clientPageLoadedAtIso`, public/index.html) and resends it on every
// client-info message from that page load, so pairing it with the client's reported asset
// epoch survives reconnects from the SAME tab while still separating distinct tabs (or the
// same tab across an actual reload, which is exactly when the budget SHOULD reset).
function tabIdentityFor(clientBuild) {
  const build = clientBuild && typeof clientBuild === 'object' ? clientBuild : {};
  const assetEpoch = String(build.assetEpoch || '');
  const loadedAt = String(build.loadedAt || '');
  // Without the page-load stamp there is no per-tab identity --
  // folding every such client into one `${epoch}:` key would make all pre-loadedAt desktop
  // tabs and the mobile client share ONE budget. Return '' = un-budgetable (armBudgetFor
  // allows without recording), which is the earlier behavior for exactly those clients.
  if (!loadedAt) return '';
  return `${assetEpoch}:${loadedAt}`;
}

function _pruneArmBudget(now) {
  for (const [key, entry] of _armCountByClientId) {
    if (!entry || (now - entry.at) > MAX_TRACKED_TAB_IDENTITY_AGE_MS) _armCountByClientId.delete(key);
  }
  while (_armCountByClientId.size > MAX_TRACKED_TAB_IDENTITIES) {
    const oldestKey = _armCountByClientId.keys().next().value;
    if (oldestKey === undefined) break;
    _armCountByClientId.delete(oldestKey);
  }
}

// Returns { allowed, count } and, when allowed, ATOMICALLY records the arm (so a caller never
// needs a separate commit step). `count` is the count AFTER this call. Beyond maxArms, `allowed`
// is false and the count is left unchanged. `now` is injectable for tests exercising the
// age-based prune without a real 1h wait.
function armBudgetFor(clientId, maxArms = DEFAULT_MAX_ARMS_PER_CLIENT, now = Date.now()) {
  const key = String(clientId || '');
  _pruneArmBudget(now);
  if (!key) return { allowed: true, count: 0 }; // No tab identity -> not budgetable
  const existing = _armCountByClientId.get(key);
  const used = existing ? existing.count : 0;
  if (used >= maxArms) return { allowed: false, count: used };
  const next = used + 1;
  // Delete-then-set re-inserts at the tail so the size-cap eviction is LRU, not FIFO.
  _armCountByClientId.delete(key);
  _armCountByClientId.set(key, { count: next, at: now });
  return { allowed: true, count: next };
}

function resetForTests() {
  _armCountByClientId.clear();
}

// True only for the one target: the client's terminal protocol IS compatible but
// its static-asset bundle is stale. A protocol-incompatible client (different wire
// format) is a separate, unrelated failure mode this module does not touch.
function isAssetEpochMismatch({ protocolCompatible, assetCompatible, reason } = {}) {
  return !!protocolCompatible && !assetCompatible && reason === 'asset-epoch-mismatch';
}

// Fields to merge into the `client-update-available` payload once armed.
function staleClientReloadAdvisoryFields(graceMs = DEFAULT_GRACE_MS) {
  return { action: 'reload', graceMs: Number(graceMs) || DEFAULT_GRACE_MS };
}

// Evaluated at grace-timer fire time -- true only when the close should actually
// happen (socket still open, asset epoch still stale). A client that reconnected
// (or whose client-info was refreshed) with the matching epoch before the grace
// period elapsed must read false here.
function shouldCloseStaleClient({ readyState, clientAssetEpoch, diskAssetEpoch } = {}) {
  const OPEN = 1;
  return readyState === OPEN && String(clientAssetEpoch || '') !== String(diskAssetEpoch || '');
}

// Arms the grace timer. `scheduleFn`/`closeFn` are injected so tests can fire the
// callback synchronously instead of waiting on a real 30s timer. Production callers
// pass a `scheduleFn` that calls `.unref()` so this timer never keeps the process
// alive on its own.
function armStaleClientReloadClose({
  ws, graceMs = DEFAULT_GRACE_MS, getDiskAssetEpoch, closeFn, scheduleFn,
} = {}) {
  const schedule = scheduleFn || ((fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return h; });
  return schedule(() => {
    const diskAssetEpoch = typeof getDiskAssetEpoch === 'function' ? getDiskAssetEpoch() : '';
    const clientAssetEpoch = ws && ws.clientBuild && ws.clientBuild.assetEpoch;
    if (!shouldCloseStaleClient({ readyState: ws && ws.readyState, clientAssetEpoch, diskAssetEpoch })) return;
    if (typeof closeFn === 'function') closeFn(ws);
  }, graceMs);
}

module.exports = {
  CLOSE_CODE,
  CLOSE_REASON,
  DEFAULT_GRACE_MS,
  DEFAULT_MAX_ARMS_PER_CLIENT,
  MAX_TRACKED_TAB_IDENTITIES,
  MAX_TRACKED_TAB_IDENTITY_AGE_MS,
  isAssetEpochMismatch,
  staleClientReloadAdvisoryFields,
  shouldCloseStaleClient,
  armStaleClientReloadClose,
  armBudgetFor,
  tabIdentityFor,
  resetForTests,
};
