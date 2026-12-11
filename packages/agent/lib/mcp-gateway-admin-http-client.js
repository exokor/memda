'use strict';

// The MCP
// gateway worker's admin surface — its per-spawn bearer token, the check every
// /_admin/* request runs, the /_admin/* route dispatch itself, and
// the orphan-grace/adoption bookkeeping those routes drive (createOrphanWatch),
// isolated here so it can be exercised in-process by a test.
//
// They live here rather than inline in workers/mcp-gateway-process.js for one
// reason: that file sits exactly at its file-size ratchet baseline, and each
// change adds to the gateway identity (closure hash + generation) on its
// /_status, its adopt reply and its ready IPC message. The rule is "frozen
// files may only shrink; offset growth in place (move helpers out)" — this is
// that offset.
//
// Deliberately NAMED apart from lib/mcp-gateway-admin-http.js, which is the
// SUPERVISING CLIENT's outbound admin HTTP (defaultAdminTokenFile, probeHealthz,
// postAdmin): this module is the request side that the worker SERVES, not the
// client that calls it.

const fs = require('node:fs');

// Admin auth is a SEPARATE bearer token from the general
// `MEMDA_MCP_GATEWAY_TOKEN` — required on every /_admin/* request regardless
// of whether the general token is configured at all. Re-reads the token file
// per request (deliberately cheap and simple) so a
// rotated token takes effect immediately without a restart.
function readAdminToken(adminTokenPath) {
  if (!adminTokenPath) return null;
  try {
    return fs.readFileSync(adminTokenPath, 'utf8').trim();
  } catch {
    // HANDLE: an unreadable/absent token file means "no authorization is
    // possible" — the caller answers 403 and never crashes the gateway.
    return null;
  }
}

function checkAdminAuth(req, adminTokenPath) {
  const expected = readAdminToken(adminTokenPath);
  if (!expected) return false;
  const authHeader = req.headers.authorization || '';
  return authHeader === `Bearer ${expected}`;
}

// The adopting client identifies ITSELF on this header (its own process.pid) so
// the worker can tell a genuinely new adopter from a same-daemon re-adopt
// HEARTBEAT — see createOrphanWatch().markAdopted below.
const ADOPTER_PID_HEADER = 'x-memda-adopter-pid';

// Positive integers only: an absent, empty, non-numeric, zero, negative or
// fractional value is ignored (returns undefined), so an older or garbled
// client keeps the worker's original transition-based adoption counting.
function parseAdopterPid(raw) {
  if (raw === undefined || raw === null) return undefined;
  const value = Number(String(Array.isArray(raw) ? raw[0] : raw).trim());
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

// The whole /_admin/* surface, served ONLY when `survive` is true
// (the caller does that gating — flag OFF must be byte-identical to earlier
// behavior, including "no admin endpoint at all"). Admin routes carry their
// OWN bearer auth (the per-spawn admin token file), independent of and in
// addition to the general `MEMDA_MCP_GATEWAY_TOKEN` gate — required even when
// that token is unset.
//
// Both replies carry the identity triple (generation/closureHash/
// closureFiles) read LIVE off `runtime`, same as /_status, so an adopting
// client can re-derive the expected generation from the response alone.
//
// @returns {boolean} true — the request has been answered and the caller must
//   return from its request handler.
function handleAdminRequest({ req, res, pathname, runtime, adminTokenPath, adminHandlers, sendJson }) {
  req.resume();
  if (!checkAdminAuth(req, adminTokenPath)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return true;
  }
  if (pathname === '/_admin/adopt' && req.method === 'POST') {
    adminHandlers?.onAdopt?.(parseAdopterPid(req.headers[ADOPTER_PID_HEADER]));
    sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      generation: runtime.generation || null,
      closureHash: runtime.closureHash || null,
      closureFiles: runtime.closureFiles || [],
    });
    return true;
  }
  if (pathname === '/_admin/shutdown' && req.method === 'POST') {
    sendJson(res, 200, { ok: true });
    adminHandlers?.onShutdown?.();
    return true;
  }
  sendJson(res, 404, { error: 'Not found' });
  return true;
}

// The gateway's local orphan-grace + adoption bookkeeping. It
// lives here, at module scope, so a test can drive it in-process; the worker's
// main() wires it with the real process object, real timers and process.ppid,
// so the wire behavior is unchanged. Deliberately NOT built on
// lib/parent-death.js: it must NOT call onShutdown on the
// FIRST parent-gone signal — it starts a grace window and keeps serving.
//
// Two things call into it: the OS lifecycle ('disconnect', plus the ppid poll
// that re-detects a reparent — process.ppid never reverts after the first real
// parent death, so the poll re-orphans on every tick) and the owning client's
// HTTP adopt HEARTBEAT, which clears the clock each beat.
function createOrphanWatch({
  runtime, orphanGraceMs, onGraceExpired = () => {},
  ppid = () => process.ppid,
  warn = (message) => console.warn(message), log = (message) => console.log(message),
}) {
  let graceTimer = null;
  let ppidPoll = null;
  function clearOrphanTimers() {
    if (graceTimer) { clearInterval(graceTimer); graceTimer = null; }
    if (ppidPoll) { clearInterval(ppidPoll); ppidPoll = null; }
  }
  function markOrphaned(reason) {
    if (runtime.orphanedAtMs) return; // already in a grace window
    runtime.orphanedAtMs = Date.now();
    // A steady-state ppid never reverts, so after the first real parent death the
    // poll re-orphans on EVERY tick. Log only a real state change: the first
    // orphan, or one that follows an adoption by a DIFFERENT adopter (the same
    // adopter's re-orphan between heartbeats is the same steady state re-armed).
    const adopter = runtime.lastAdopterPid ?? null;
    if (!runtime.orphanLogged || runtime.orphanLoggedForPid !== adopter) {
      runtime.orphanLogged = true;
      runtime.orphanLoggedForPid = adopter;
      warn(`[mcp-gateway] parent gone (${reason}) — orphan grace ${orphanGraceMs}ms, continuing to serve`);
    }
  }
  function markAdopted(adopterPid) {
    // Count and log only a NEW adopter — the first adoption, or one whose pid
    // differs from the last recorded adopter. A same-adopter re-adopt is a
    // HEARTBEAT: it just clears the orphan clock and refreshes adoptedAtMs
    // silently (HTTP adoption never changes the OS parent, so only repeated
    // adopt calls keep the grace window at bay). adopterPid == null (an older
    // client that sends none) keeps the original transition-based count exactly.
    const isTransition = adopterPid == null
      ? (runtime.orphanedAtMs != null || runtime.adoptedAtMs == null)
      : (runtime.adoptedAtMs == null || adopterPid !== runtime.lastAdopterPid);
    runtime.adoptedAtMs = Date.now();
    runtime.orphanedAtMs = null;
    if (adopterPid != null) runtime.lastAdopterPid = adopterPid;
    if (!isTransition) return;
    runtime.adoptedCount = (runtime.adoptedCount || 0) + 1;
    const suffix = adopterPid != null ? `, adopterPid=${adopterPid}` : '';
    log(`[mcp-gateway] adopted by a new parent (adoptedCount=${runtime.adoptedCount}${suffix})`);
  }
  function install() {
    process.on('disconnect', () => markOrphaned('disconnect'));
    // MEMDA_MCP_GATEWAY_ORPHAN_PPID_POLL_MS is a test-only override (default
    // 5000ms): an adoption clears `orphanedAtMs` but NOT the OS-level ppid
    // reparenting that already happened on the first real parent death, so the
    // very next tick re-detects the changed ppid (1 on macOS, the subreaper on
    // Linux) and re-orphans. That is exactly the "a later parent-gone re-enters
    // orphan grace" cycle — a fast poll here just lets a
    // test observe a re-orphan cycle without a multi-second real-time wait.
    //
    // Read as a literal `process.env.<NAME>` (never through an injected env
    // object): the stabilization/flag scanners only see that spelling, so an
    // `env.X` read here would silently drop this surface from the census.
    const rawPollMs = Number(process.env.MEMDA_MCP_GATEWAY_ORPHAN_PPID_POLL_MS);
    const ppidPollMs = Number.isFinite(rawPollMs) && rawPollMs > 0 ? rawPollMs : 5000;
    ppidPoll = setInterval(((installPpid) => () => { // nightly-linux-host-portability
      let current;
      try { current = ppid(); } catch { return; }
      if (current === 1 || current !== installPpid) markOrphaned('ppid-reparented');
    })(ppid()), ppidPollMs);
    ppidPoll.unref?.();
    // Checks at least twice per grace window (and at least every 30s) so a short
    // test-only grace override still expires promptly instead of waiting for a
    // fixed 30s tick.
    const checkMs = Math.min(30000, Math.max(50, Math.floor(orphanGraceMs / 2)));
    graceTimer = setInterval(() => {
      if (!runtime.orphanedAtMs) return;
      if (Date.now() - runtime.orphanedAtMs >= orphanGraceMs) {
        warn(`[mcp-gateway] orphaned for >= ${orphanGraceMs}ms with no adoption — shutting down`);
        onGraceExpired();
      }
    }, checkMs);
    graceTimer.unref?.();
  }
  return { markOrphaned, markAdopted, install, clearOrphanTimers };
}

module.exports = { readAdminToken, checkAdminAuth, handleAdminRequest, parseAdopterPid, ADOPTER_PID_HEADER, createOrphanWatch };
