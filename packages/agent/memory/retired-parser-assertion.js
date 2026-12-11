'use strict';

// CTM's change feed is the only way coding-session text
// reaches the brain. Boot fails closed, naming the offending registration, if a Memda transcript
// parser is registered again: a `ctm` source adapter, a `coding-session-ingest` scheduler job, or
// the `scan-ctm-sessions` skill row.

const RETIRED_ADAPTER_ID = 'ctm';
const RETIRED_JOB_NAME = 'coding-session-ingest';
const RETIRED_SKILL_NAME = 'scan-ctm-sessions';

function findRetiredParserRegistrations({ adapterRegistry, scheduler, brain }) {
  const found = [];
  if (adapterRegistry.has(RETIRED_ADAPTER_ID)) found.push(`adapter "${RETIRED_ADAPTER_ID}"`);
  if (scheduler.hasJob(RETIRED_JOB_NAME)) found.push(`scheduler job "${RETIRED_JOB_NAME}"`);
  if (brain.getSkillByName(RETIRED_SKILL_NAME)) found.push(`skill "${RETIRED_SKILL_NAME}"`);
  return found;
}

function assertRetiredParsersAbsent({ adapterRegistry, scheduler, brain }) {
  const found = findRetiredParserRegistrations({ adapterRegistry, scheduler, brain });
  if (found.length === 0) return;
  const err = new Error(
    `retired coding-transcript parser registered: ${found.join(', ')}; `
    + 'coding transcripts reach the brain only through the CTM conversation change feed',
  );
  err.code = 'MEMDA_RETIRED_PARSER_REGISTERED';
  throw err;
}

module.exports = { assertRetiredParsersAbsent, findRetiredParserRegistrations };
