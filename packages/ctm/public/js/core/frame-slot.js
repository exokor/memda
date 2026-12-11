//@provides: requestOwnerFrame, cancelOwnerFrame
'use strict';
// One pending
// animation frame per (owner, slotKey); latest callback wins; frames:2 keeps the
// "two rendering updates after the request" ordering that the nested sites rely on.
// Calls go through window.requestAnimationFrame so core/raf-hidden-accounting.js keeps
// counting them (one per owner per hide instead of one per request).
function requestOwnerFrame(owner, slotKey, fn, opts) {
  if (!owner || typeof owner !== 'object' || typeof fn !== 'function') return 0;
  const key = String(slotKey);
  const fnKey = key + 'Fn';
  owner[fnKey] = fn;                       // Latest wins
  if (owner[key]) return owner[key];       // pending: coalesce
  const frames = opts && opts.frames === 2 ? 2 : 1;
  const run = function ownerFrameRun() {
    owner[key] = 0;
    const latest = owner[fnKey];
    owner[fnKey] = null;
    if (typeof latest === 'function') latest();
  };
  owner[key] = frames === 2
    ? requestAnimationFrame(function ownerFrameOuter() { owner[key] = requestAnimationFrame(run); })
    : requestAnimationFrame(run);
  return owner[key];
}
function cancelOwnerFrame(owner, slotKey) {
  if (!owner || typeof owner !== 'object') return false;
  const key = String(slotKey);
  const id = owner[key];
  owner[key] = 0;
  owner[key + 'Fn'] = null;
  if (id) { try { cancelAnimationFrame(id); } catch { /* expected: id from a torn-down window */ } }
  return !!id;
}
