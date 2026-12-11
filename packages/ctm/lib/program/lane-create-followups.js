'use strict';

// The `follows_up` a
// `program_lane_create` may carry. Parsing, the pre-write check and the post-launch settle live here so
// `createLane` — frozen at its own-line budget (tools/function-size-lint.js) in a file already at the
// 1,500-line cap — pays one line per call site. Behaviour is unchanged from the inline form this
// replaced: the same parse order, the same `followup_unknown` / `followup_not_open` codes and messages,
// the same store calls, before the same writes.

const { parseLaneCreateArgs, parseFollowsUp } = require('./lane-create-args');
const { createFollowups, validateLaneCreateFollowsUp } = require('./followups');
const { ProgramError } = require('./program-error');

function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

/**
 * Parse the lane args and the follow-up a create fulfils, build the follow-up store, and refuse (BEFORE
 * any write — no row, no folder, no worktree) a follow-up that is missing from THIS program or not
 * `open`. The link itself moves to `started` later, once the lane row exists (settleLaneCreateFollowup).
 * @returns {Promise<{laneArgs:object, followsUp:string|null, followups:object}>}
 */
async function prepareLaneCreateFollowups(args, { deps, mutate, programId }) {
  const laneArgs = parseLaneCreateArgs(args);
  const followsUp = parseFollowsUp(args);
  const followups = deps.followups || createFollowups({ store: mutate });
  if (followsUp) {
    const chk = await validateLaneCreateFollowsUp(followups, programId, followsUp);
    if (!chk.ok) throw refuse(chk.code, chk.message, chk.field ? { field: chk.field } : {});
  }
  return { laneArgs, followsUp, followups };
}

/** The lane row exists and is launched: move the follow-up it fulfils to `started` with the new ticket. */
async function settleLaneCreateFollowup(followups, followsUp, { programId, ticketId }) {
  if (!followsUp) return;
  await followups.settle({ programId, id: followsUp, state: 'started', successorTicketId: ticketId, by: 'em' });
}

module.exports = { prepareLaneCreateFollowups, settleLaneCreateFollowup };
