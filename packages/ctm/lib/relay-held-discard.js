'use strict';

// The
// page→hub `relay-held-discard` control frame.
//
// The page's "Discard" button asks the hub to throw away ONE session's held keys before the link
// returns — the accidental Enter, the half-typed prompt, the command that must not run. The keys were
// never sent, so this is a DELETION, not a delivery failure: the hub removes them, counts them as
// `discarded`, and answers the asking socket with one `relay-link-state` frame carrying `discardedKeys`
// (see lib/relay-link-state.js `noteDiscard`). No red "not sent — retype" line follows, and the box is
// never told — the two-way seam for a mirrored session (lib/ws-router.js's pre-dispatch hook) resolves
// the viewer link and the handler stops there.
//
// Why a module and not the relay: lib/remote-machine-link.js sits exactly at its 1500-line cap
// (tools/file-size-lint.js), so this logic lives here and the relay keeps ONE folded line that registers
// the hook (the same shape lib/remote-machine-link-recycle.js uses). The module never requires the relay
// back — the opener (`linkFor`) and the deps object arrive through `deps`, so lib/** stays acyclic.

const flags = require('./env-flags');
const linkState = require('./relay-link-state');

const DISCARD_TYPE = 'relay-held-discard';

/** Resolve the deps object: either a factory (production `_d`) or the plain object (a unit test). */
function resolveDeps(deps) {
  if (deps && typeof deps.getDeps === 'function') {
    try {
      return deps.getDeps() || {};
    } catch {
      // expected: a deps-factory fault degrades to an empty object; the frame is simply not answered.
      return {};
    }
  }
  return deps || {};
}

function stringOf(value, max) {
  const text = typeof value === 'string' ? value : (value == null ? '' : String(value));
  return text.slice(0, max);
}

/**
 * Handle one page→hub `relay-held-discard`. Returns true (the type is OURS — never forwarded to a
 * box, never handed to a local handler) for every frame naming the type, and false for every other frame
 * untouched, so a local keystroke pays nothing.
 *
 *  1. `CTM_RELAY_HELD_KEYS === '0'` ⇒ ignored: no discard, no frame;
 *  2. resolve the session's machine (`deps.mirrorFor`) — a LOCAL session has no viewer link ⇒ ignored;
 *  3. resolve THIS socket's viewer link (`deps.linkFor(machine, ctx)`) — none ⇒ ignored;
 *  4. the ctx must VIEW the session on that link ⇒ otherwise ignored (no frame);
 *  5. `linkState.noteDiscard(link, id, ctx, d)` removes the keys and answers the asking socket ONCE.
 *
 * With `msg.owned === true` (the held episode's own engage discard from the page's
 * `discardFor`), every ignore path above (1-4) instead answers the asking socket ONCE with a minimal
 * `{type:'relay-link-state', machine, discardedKeys:0, discardedFor:id}` — NO `state` field — so the page
 * can settle its held record and never stalls to a false "Not sent". `machine` is the resolved machine, or
 * `''` when it cannot be resolved (flag OFF, no mirror). Without `owned`, byte-identical to today.
 */
function interceptDiscard(ctx, msg, deps) {
  if (!msg || typeof msg !== 'object' || msg.type !== DISCARD_TYPE) return false;
  // `owned:true` marks the HELD EPISODE's own discard (the page's `discardFor`),
  // as opposed to the owner's Discard button (`discardCurrent`, no `owned`). The release waits on the
  // hub's confirmation, so an `owned` frame must ALWAYS be answered, even when there is nothing to
  // discard. Without `owned` every path below is exactly today's behaviour.
  const owned = msg.owned === true;
  try {
    const d = resolveDeps(deps);
    const sendFrame = deps && typeof deps.sendFrame === 'function' ? deps.sendFrame : d.sendFrame;
    // The minimal bare answer: `discardedFor` names the session and there is NO `state` field, so the
    // page's frame handler settles the held record and nothing else (never a strip/transient/tier frame).
    // `machine` is '' when even the machine cannot be resolved (flag OFF, local session). One frame, the
    // asking socket only; a send fault is swallowed by the outer catch (the type is still ours).
    const answer = (machine) => {
      if (!owned || typeof sendFrame !== 'function') return;
      const id = stringOf(msg.id || msg.sessionId, 200);
      if (!id) return;
      sendFrame(ctx, { type: 'relay-link-state', machine: stringOf(machine, 160), discardedKeys: 0, discardedFor: id });
    };
    if (!flags.relayHeldKeysEnabled()) { answer(''); return true; } // Flag OFF ⇒ nothing is discarded
    const id = stringOf(msg.id || msg.sessionId, 200);
    if (!id) return true;
    const mirrorFor = deps && typeof deps.mirrorFor === 'function' ? deps.mirrorFor : (d && d.mirrorFor);
    const mirror = typeof mirrorFor === 'function' ? mirrorFor(id) : null;
    const machine = mirror ? stringOf(mirror.machineInstanceId, 160) : '';
    if (!machine) { answer(''); return true; } // no mirror local session ⇒ machine unresolvable
    const link = deps && typeof deps.linkFor === 'function' ? deps.linkFor(machine, ctx) : null;
    if (!link) { answer(machine); return true; } // no viewer link for this socket
    const viewers = link.viewers;
    const set = viewers && typeof viewers.get === 'function' ? viewers.get(id) : null;
    if (!set || typeof set.has !== 'function' || !set.has(ctx)) { answer(machine); return true; } // not a viewer
    linkState.noteDiscard(link, id, ctx, typeof sendFrame === 'function' ? { ...d, sendFrame } : d);
  } catch {
    // expected: the type is ours either way — a fault degrades to "no frame", which is exactly the
    // ignore path, and never leaks the discard to a local handler or the box.
  }
  return true;
}

module.exports = {
  DISCARD_TYPE,
  interceptDiscard,
};
