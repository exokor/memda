'use strict';

// Read raw worker environment values when the caller asks; never capture process.env or parse
// values at module load. The worker retains its original defaults and read order.
module.exports = {
  get CTM_CANONICAL_AGENT_EVENTS_LIMIT() { return process.env.CTM_CANONICAL_AGENT_EVENTS_LIMIT; },
  get CTM_CONVERSATION_V2_HISTORY() { return process.env.CTM_CONVERSATION_V2_HISTORY; },
  get CTM_READPOOL_TEST_HOOKS() { return process.env.CTM_READPOOL_TEST_HOOKS; },
  get CTM_READ_CONN_MAX_AGE_MS() { return process.env.CTM_READ_CONN_MAX_AGE_MS; },
  get CTM_READ_CONN_RECYCLE() { return process.env.CTM_READ_CONN_RECYCLE; },
  get CTM_RO_CONN_MAX_AGE_MS() { return process.env.CTM_RO_CONN_MAX_AGE_MS; },
  get CTM_RO_CONN_MAX_OPS() { return process.env.CTM_RO_CONN_MAX_OPS; },
};
