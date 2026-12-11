'use strict';

// the ONE mapping
// between the frame emitter's refusal field names and the typing-interaction trace's contract.
//
// lib/state-sync/frame-emitter.js reports a window-full refusal with `oldestSeq/oldestKind/
// oldestAgeMs` (its onRefused payload), but lib/typing-interaction-trace.js's `note()` reads
// `inFlightSeq/inFlightKind/inFlightAgeMs` off the `emit-refused` stage, and its `inflight-acked`
// branch matches `refused.inFlightSeq === retiredSeq` to set `row.heldBehind`. Forwarding the
// emitter names unchanged (an earlier change added `heldBehind`, a later one renamed the emitter
// field to `oldestSeq`) left `inFlightSeq` undefined -> 0, so no refusal ever matched, `heldBehind` stayed
// null and the rollup's `heldHostRttP95Ms/heldMainRttP95Ms/heldRelayP95Ms` read 0 on every row.
//
// The adapter's `onRefused` calls this on its own single line (lib/headless-term-service.js is
// frozen at its file-size ratchet ceiling, so the mapping cannot be inlined there as several
// lines) and the regression test imports the very same function, so the wiring and its test
// cannot silently drift apart.
function refusalStageFields(gate, fields) {
  const source = fields || {};
  return {
    gate,
    ...source,
    inFlightSeq: source.oldestSeq,
    inFlightKind: source.oldestKind,
    inFlightAgeMs: source.oldestAgeMs,
  };
}

module.exports = { refusalStageFields };
