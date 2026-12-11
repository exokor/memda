'use strict';

// POST /api/programs/lanes/report — a TL reports its OWN lane; CTM resolves the
// lane from the caller's session through program_members, so no ticket is named.
//
// Keep the report body separate from the transport part, using its authenticated POST helper.
// Question and decision fields are optional; reports without them retain their existing wire shape.
module.exports = function createProgramReport(programPost) {
  return async function programReport({ callerSessionId, state, summary, waitingOn, question, defaultChoice, blocking, blockingReason, decision, withdrawQuestionIds, landingJobId, push, ackCriteria, criteria, ack, timeoutMs } = {}, options = {}) {
    const env = options.env || process.env;
    const body = { state, summary };
    if (waitingOn !== undefined) body.waiting_on = waitingOn;
    if (question !== undefined) body.question = question;
    // The question contract (`default`, `blocking`,
    // `blocking_reason`), the TL's own `decision`, and the ids this report withdraws — each forwarded
    // only when the caller supplied it, so a report carrying none is byte-for-byte the old request.
    if (defaultChoice !== undefined) body.default = defaultChoice;
    if (blocking !== undefined) body.blocking = blocking;
    if (blockingReason !== undefined) body.blocking_reason = blockingReason;
    if (decision !== undefined) body.decision = decision;
    if (withdrawQuestionIds !== undefined) body.withdraw_question_ids = withdrawQuestionIds;
    if (landingJobId !== undefined) body.landing_job_id = landingJobId;
    // A `ready` report may carry the push target it declares — {remote_url, ref, sha}.
    // Forwarded only when the caller supplies it, so the wire shape of every other report is unchanged.
    if (push !== undefined) body.push = push;
    // The DEFINITION OF DONE the EM agreed at handoff, played back. `ack_criteria`
    // is the lane's first report saying "these are the criteria I am working to" (a missing one is
    // RECORDED as criteria_unacked by CTM, never refused — a refusal here would block the lane on EM
    // availability); `criteria` is the `ready` report mapping each criterion to what it did —
    // `[{id:'C1', met:true|false|null, evidence}]`, `met:null` for one it is not reporting, which is
    // distinct from `false`. Both ride the body ONLY when the caller supplied them, so every other
    // report keeps the exact wire shape it had before this change.
    if (ackCriteria !== undefined) body.ack_criteria = ackCriteria;
    if (criteria !== undefined) body.criteria = criteria;
    // The EM corrections this report ANSWERS — ≤ 20 message ids, forwarded only when the
    // caller supplied them, so a report that acknowledges nothing keeps the exact previous wire shape.
    // CTM validates the bound and refuses a malformed value (invalid_request, field `ack`).
    if (ack !== undefined) body.ack = ack;
    return programPost('/api/programs/lanes/report', body, callerSessionId, timeoutMs, env, 'program_report failed');
  };
};
