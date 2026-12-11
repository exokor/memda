'use strict';

// The corpus read the
// `memda_writing_check` evidence block is built from. CTM scans the CALLING session's family -- the
// session's own transcripts plus every worker/lane member it is linked to -- and answers with the
// fetched passages, the draft numbers it could not find, the scan stats and the gaps. Nothing is ever
// written: the response body is the only place source text leaves that scan.
//
// One transport, like every other CTM call (memory/ctm-context-client.js): the loopback CTM API under
// the runtime bearer (`apiFirst` -> resolveApiBaseUrl + the CTM token). There is no direct-DB fallback
// -- Memda never opens task-manager.db -- so a transport failure is an `{ ok: false, reason }`
// result, never a second read path.
//
// This module is an ORDINARY module beside the split client, not a part of it: memory/ctm-context-client.js
// was mechanically split (lint/split-plans/packages-agent-memory-ctm-context-client.json) and its plan and
// manifest are the record of that one split, so a later read may only reach the client's transport
// through its published exports.
const ctmContextClient = require('./ctm-context-client');

const SOURCE_CORPUS_TIMEOUT_MS = 30000;

function unavailable(reason) {
  return { ok: false, source: 'ctm-api', authority: 'ctm', reason };
}

/**
 * POST /api/session/source-corpus  { ctm_session_id, draft, budget_chars? }
 *
 * A revision check adds `owner_turns: true` (the family root's plain user prompts as a
 * SEPARATE pool) and, when the caller's feedback is present, `owner_verify_text` (its verbatim proof).
 * Both keys are omitted unless asked for, so a first-draft request body is byte-identical to today's.
 *
 * @param {{ctmSessionId?: string, draft?: string, budgetChars?: number,
 *   ownerTurns?: boolean, ownerVerifyText?: string}} args
 * @param {object} options `apiFirst` options (env/timeoutMs in tests); never a second transport.
 * @returns {Promise<object>} the route body (`{ ok: true, passages, quantities, stats, gaps, remote }`),
 *   or `{ ok: false, reason }` when CTM could not be reached.
 */
async function sourceCorpus({ ctmSessionId, draft, budgetChars, ownerTurns, ownerVerifyText } = {}, options = {}) {
  const body = {
    ctm_session_id: String(ctmSessionId == null ? '' : ctmSessionId),
    draft: String(draft == null ? '' : draft),
  };
  if (budgetChars !== undefined && budgetChars !== null) body.budget_chars = Number(budgetChars);
  if (ownerTurns === true) body.owner_turns = true;
  if (typeof ownerVerifyText === 'string' && ownerVerifyText !== '') body.owner_verify_text = ownerVerifyText;
  return ctmContextClient.apiFirst({
    path: '/api/session/source-corpus',
    method: 'POST',
    body,
    fallback: () => unavailable('ctm_api_required'),
    // The scan is bounded on CTM's side (SCAN_DEADLINE_MS 20 s), so the transport leash is set
    // above it: the client default (2.5 s) would time out a real family scan (the measured one was
    // 8.6 s).
    options: { ...options, timeoutMs: options.timeoutMs ?? SOURCE_CORPUS_TIMEOUT_MS },
  });
}

exports.sourceCorpus = sourceCorpus;
// Published so memory/source-check-run.js can narrow its own per-call cap against this ceiling
// (one definition of "how long one corpus read may take", never a second constant to keep in step).
exports.SOURCE_CORPUS_TIMEOUT_MS = SOURCE_CORPUS_TIMEOUT_MS;
