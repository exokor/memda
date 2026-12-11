'use strict';

// A hosted adapter can outlive its work — a dead adapter entry:
//   hostedPty { routeOwned:true, adapterMatches:false, started:false,
//               ptyClosed:true, exitSeen:true, exitRetained:true }   procCount:0
// while healthy siblings in the SAME pool host read started:true / procCount:1 — so the host
// process and its control connection are fine; only this adapter is dead.
//
// SessionHostManager#has() answers "is there a ROUTE", and stays true for that dead adapter.
// server.js's _sessionHostOwnsLiveHeadless() asks has() to answer "does a LIVE host own this
// session's headless output", so a resume attached to the dead adapter reads zero bytes, hits the
// first-byte deadline and re-reports resume_no_output — repeatedly for every "Retry now". The
// attachment, not the agent, is the problem: `claude --resume` in the session's own cwd produces
// its first byte promptly.
//
// Narrowest possible fix: ONLY an adapter that never started AND is closed AND has a seen exit
// changes answer, so this can turn a guaranteed-silent attach into a spawn and nothing else.
// Pure, so the adapter shape is unit-testable without a host process.
function isHostedAdapterLive(adapter) {
  if (!adapter) return false;
  return !(adapter.started !== true && adapter.ptyClosed === true && adapter._sawPtyExit === true);
}

function isHostedHeadlessLive(adapter) {
  return isHostedAdapterLive(adapter) && adapter._headlessReady !== false;
}

function isHostedSessionStateAdoptable(entry) {
  return entry?.phase !== 'running' || entry.headlessReady === true;
}

module.exports = { isHostedAdapterLive, isHostedHeadlessLive, isHostedSessionStateAdoptable };
