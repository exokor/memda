'use strict';

// The pack's whole-message
// layer DECISION, in its own module so `memory/writing-pack.js` (a size-capped file) only calls it.
//
// WHEN the layer is considered. A request is long-form when its PAIR surface's structure profile
// has `long_share >= 0.10`, or when the caller passes `length:'long'`. The request surface is mapped
// to a pair surface with the SAME map the pack already uses for its sentence pairs
// (`pairSurfaceOfFamily(surfaceFamily(surface))`); a surface with no pair surface is never long-form.
// Not long-form -> `{}`: no key, no gap, so the pack is byte-identical to HEAD.
//
// WHAT may be served. For a long-form request the ONE per-surface serve record decides
// (`readMessageServeVerdict`). No record (or a stale one) -> serve neither key and contribute ONE
// `message_layer_unverified` gap. A record that serves the message pairs / the structure profile ->
// those keys, each still behind its own flag (`MEMDA_WRITING_MESSAGE_PAIRS` / `MEMDA_WRITING_STRUCTURE`,
// both default ON). Both flags off -> `{}` again, even with `length:'long'`.
//
// This module never renders: the pack renders the layer with `renderMessageLayer`'s own bytes so the
// eval and the pack can never drift apart. The read/render pieces live in memory/writing-message-read.js
// — a CYCLE-FREE leaf (it reaches no import-cycle member) — so this module's only graph edge is to that
// leaf (plus lib/exemplar-text). The two owner-row primitives the leaf cannot require itself are
// CALLER-INJECTED as `ownerRows` (writing-pack.js binds them), so the pack never pulls a brain-touching
// module into the repository's largest import cycle (test-reach ratchet, tools/test-reach-lint.js).

const { pairSurfaceOfFamily, surfaceFamily } = require('../lib/exemplar-text');

// The long-form switch. A serving switch on the OWNER'S DATA (the measured share of their items
// with >= 3 paragraphs or >= 150 words on the surface), never a style rule and never a surface list.
const LONG_SHARE_MIN = 0.10;

// The gap a long-form request carries when nothing may be served. The text names only the
// surface (a fixed vocabulary word) -- never any owner text.
function unverifiedGap(pairSurface) {
  return {
    code: 'message_layer_unverified',
    detail: `the whole-message layer is not verified for the ${pairSurface} surface; run the message eval to record a serve verdict`,
    next: 'run the writing message eval for this surface and store its serve record, then retry',
  };
}

/**
 * The pack's whole-message layer for one request.
 *
 * @param {{surface?:string, length?:string, content?:string|null, brainDb?:object, ownerRows?:object}} args
 *   surface    the pack's request surface (slack, email, imessage, doc, ...)
 *   length     'long' forces long-form
 *   content    the drafter's own content, used only to rank the message pairs
 *   brainDb    an open brain handle (read); absent/null serves nothing but never throws
 *   ownerRows  the two owner-row primitives the read leaf cannot require itself
 *              ({ surfacePredicate, selfDmChannel }); bound by the pack, required for a real read
 * @returns {{message_pairs?:Array<{neutral:string, original:string}>, structure?:object,
 *   gap?:{code:string, detail:string, next:string}}}
 */
function messageLayerFor({ surface, length, content, brainDb, ownerRows } = {}) {
  // The request surface -> pair surface, the SAME map the pack's sentence pairs use. No pair
  // surface (an unknown surface, or one with no owner rows) -> not long-form, nothing changes.
  const pairSurface = pairSurfaceOfFamily(surfaceFamily(surface));
  if (!pairSurface) return {};

  // The whole-message READ/RENDER surface is memory/writing-message-read.js -- a cycle-free LEAF, so
  // this module (reachable from the pack, an import-cycle member) pulls nothing new into the cycle.
  const read = require('./writing-message-read');

  // Each key is behind its own flag. Both off -> the HEAD pack byte for byte, even for 'long'.
  const pairsOn = read.messagePairsOn();
  const structureFlagOn = read.structureOn();
  if (!pairsOn && !structureFlagOn) return {};

  // long-form when the caller says so, or when this surface's profile says the owner writes long
  // here. A too-thin corpus has no profile (null) and so never qualifies on its own.
  let longForm = String(length ?? '').trim().toLowerCase() === 'long';
  if (!longForm) {
    const profile = read.structureProfile({ surface: pairSurface, brainDb, ownerRows });
    longForm = Boolean(profile && profile.long_share >= LONG_SHARE_MIN);
  }
  if (!longForm) return {};

  // Without a brain handle the verdict cannot be read (and `readMessageServeVerdict` would throw on a
  // missing handle), so nothing is served -- the request is unverified, not silently un-gated.
  if (!brainDb || typeof brainDb.prepare !== 'function') return { gap: unverifiedGap(pairSurface) };

  const verdict = read.readMessageServeVerdict({ surface: pairSurface, brainDb });
  if (!verdict) return { gap: unverifiedGap(pairSurface) };

  const out = {};
  if (pairsOn && verdict.serve_message_pairs) {
    // Read path's own default k (memory/writing-message-read.js `selectMessagePairs`, k=4).
    out.message_pairs = read.selectMessagePairs({ surface: pairSurface, content: content || null, brainDb });
  }
  if (structureFlagOn && verdict.serve_structure) {
    out.structure = read.structureProfile({ surface: pairSurface, brainDb, ownerRows });
  }
  return out;
}

module.exports = { messageLayerFor, LONG_SHARE_MIN };
