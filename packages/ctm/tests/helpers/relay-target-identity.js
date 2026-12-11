'use strict';

// The ONE copy of the "an in-process relay receiver presents
// the TARGET's identity" seam.
//
// A relay frame NAMES the machine it is addressed to (`body.target`), and `lib/api/hub-bridge.js`
// `handleRelay` pins that name against the receiver's own `selfIdentity().instanceId` — 409
// `relay_target_mismatch` when they disagree. Several integration files drive the TARGET's own relay
// route in-process (the target shares the process with the hub/box it was forwarded from), so the target
// must present ITS OWN identity for the duration of that one call and the process's real identity the
// rest of the time. This module is that seam, shared so those files do not each carry a copy of it.
//
// It is a test helper, not a test: `tests/helpers/**` is outside the test-file count
// (tools/test-file-count-lint.js) and is not picked up as a test file by the runners.

// The ids the CURRENT call is standing in for, innermost last. A stack, so a re-entrant forward (a
// relay whose target relays again) restores its caller's identity on the way out.
const targetStack = [];

/**
 * A `selfIdentity` dep for a bridge whose process also plays the hub: it answers `baseIdentity`
 * normally, and the CURRENT `asTarget(...)` target's id while a target's relay route is running.
 *
 * @param {{instanceId:string, displayName?:string}} baseIdentity the process's real identity
 * @returns {() => object} the `selfIdentity` function to hand to `configure`
 */
function targetAwareSelfIdentity(baseIdentity) {
  return () => {
    const targetId = targetStack.length ? targetStack[targetStack.length - 1] : '';
    return targetId ? { ...baseIdentity, instanceId: targetId } : baseIdentity;
  };
}

/**
 * The id a relay body names, or `fallback` when it names none — what `handleRelay` pins. A non-object
 * body (or a non-string `target`) yields `fallback`, matching the route, which pins only a present
 * `target`.
 *
 * @param {object|null} body the relay frame body (may be null/undefined)
 * @param {string} [fallback] the id to present when the body names none
 * @returns {string}
 */
function targetIdOf(body, fallback) {
  const target = body && typeof body === 'object' ? body.target : '';
  return target ? String(target) : String(fallback || '');
}

/** Run `fn` with this process presenting `targetId` as its own identity, then restore the previous one. */
async function asTarget(targetId, fn) {
  targetStack.push(String(targetId || ''));
  try {
    return await fn();
  } finally {
    targetStack.pop();
  }
}

/**
 * The whole in-process "forward to the target's own relay route" seam: parse the raw body when it is a
 * string, present the machine it names as this process's identity for the call, and run `route(frame)`.
 * Returns whatever `route` returns, so each caller keeps its own reply shape.
 *
 * @param {string|object} rawOrParsedBody the relay frame body (raw JSON text or the parsed object)
 * @param {(frame:object) => Promise<*>} route the target's own relay route call
 * @param {string} [fallback] the id to present when the body names none
 * @returns {Promise<*>}
 */
function asRelayTarget(rawOrParsedBody, route, fallback) {
  const body = typeof rawOrParsedBody === 'string' ? JSON.parse(rawOrParsedBody) : rawOrParsedBody;
  return asTarget(targetIdOf(body, fallback), () => route(body));
}

module.exports = { targetAwareSelfIdentity, targetIdOf, asTarget, asRelayTarget };
