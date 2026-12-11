'use strict';

// The `unlanded_ack`
// input of memda_program_lane_end. Ending a lane whose branch is ahead of its landing target with no
// carrying job is refused `unlanded_work` for every outcome; this answers that refusal. Exactly one of
// followup (files one reminding follow-up carrying repo/branch/tip) or discard (records the reason
// verbatim). CTM owns the validation (`unlanded_ack` field) and the refusal. Kept out of
// lib/program-tools.js, which sits at its 1,500-line cap.
const UNLANDED_ACK_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    followup: { type: 'string', minLength: 1, maxLength: 500, description: 'End the lane and file one follow-up the program keeps until these commits are landed (at most 500 characters)' },
    discard: { type: 'string', minLength: 1, maxLength: 500, description: 'End the lane and record, verbatim, why these commits are left unlanded (at most 500 characters)' },
  },
  description: 'Answers an unlanded_work refusal: exactly one of followup or discard, each at most 500 characters. Never pass it with both (or neither).',
});

module.exports = { UNLANDED_ACK_SCHEMA };
