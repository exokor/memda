'use strict';

// The EM's ONE sentence for a lane-silence escalation (`watchdog.alert {type:'lane_silent'}`), in a
// sibling module for the same reason lib/program/escalation-line.js is one: lib/program/events-render.js
// is at its size cap, so the sentence lives here and the renderer's own `case` is one call. PURE — the
// payload is the whole input, no clock, no I/O, no `process.env`.
//
// WHY IT READS THE NUDGE'S DELIVERY STATE. The escalation is the EM's evidence that CTM asked the lane
// and the lane did not answer. That reading is only true when the nudge was actually handed over. When
// the queue never delivered it — the row is still pending (the target was busy, the process was
// mid-turn) or its target was already gone — then "it did not respond" blames the lane for a fault that
// is CTM's own. `payload.nudge_delivery` is the reader's verdict on that
// (lib/program/watchdog-wiring.js#laneSilenceNudgeDelivery): `'delivered'`, `'gone'`, or
// `'held:<reason>'`. A payload without the field (a row written before it existed, or a host whose
// reader answered "no evidence") renders the original sentence byte for byte.

/**
 * The lane name, read exactly as the renderer's other line reads it: the slug when the payload carries a
 * lane object, else the object's ticket id, else the lane itself.
 * @param {object} payload
 * @returns {*}
 */
function laneName(payload) {
  const lane = payload && payload.lane;
  return lane && (lane.slug || lane.ticket_id || lane);
}

/**
 * @param {object} [payload] the `lane_silent` alert payload: `lane`, `silence_ms`, `nudged_at`,
 *   `reason`, and `nudge_delivery` when the queue's own state was readable
 * @returns {string} the sentence, with NO `watchdog: ` prefix (the renderer adds it)
 */
function laneSilentLine(payload = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const minutes = Math.round(Number(p.silence_ms || 0) / 60_000);
  const head = `lane ${laneName(p)} has made no progress for ${minutes} min with nothing in flight; `
    + `CTM nudged it at ${p.nudged_at} `;
  const delivery = p.nudge_delivery === null || p.nudge_delivery === undefined ? null : String(p.nudge_delivery);
  // No evidence, or the queue says it was handed over: the lane was asked, and it did not answer.
  if (delivery === null || delivery === 'delivered') return `${head}and it did not respond`;
  if (delivery === 'gone') return `${head}but the nudge was never delivered (the lane's session is gone)`;
  const reason = delivery.startsWith('held:')
    ? (delivery.slice('held:'.length).trim() || 'the queue still holds it')
    : delivery;
  return `${head}but the nudge was never delivered (${reason})`;
}

module.exports = { laneSilentLine };
