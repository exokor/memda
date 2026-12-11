'use strict';

const CARRIED_INPUT_ACTION = 'session.activate.carried_input';
const ROOT_PROMPT_ACTION = 'web.submit_prompt';
const ROOT_DELIVERY_ACTION = 'web.submit_prompt.delivery';

function submissionTypeForAction(action) {
  return action === CARRIED_INPUT_ACTION ? 'session.send_message' : action;
}

module.exports = { CARRIED_INPUT_ACTION, ROOT_PROMPT_ACTION, ROOT_DELIVERY_ACTION, submissionTypeForAction };
