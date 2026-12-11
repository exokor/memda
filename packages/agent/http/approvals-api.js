'use strict';

// Approvals + policies API. Shaped exactly like
// http/jobs-api.js — `handleApprovalsApi(req, res, url, deps)` returns `false`
// when the path is not its own, so api-memda.js dispatches to it with one line.
//
// Shape rules, inherited from the jobs/inbox routes:
//   - reads go through readBrain (the read pool), writes through writeBrain (the
//     owner worker, gated by BRAIN_CALL_WHITELIST);
//   - the POST decision route does NOT write through writeBrain
//     itself — it calls `deps.decideApproval` (default actions/approvals.js's
//     `decideApproval`), which orchestrates the owner CAS, the SEND in this
//     process and the owner result write-back. It is injectable exactly the way
//     http/jobs-api.js takes `runtimeWorker`, so a test can supply a spy-sender
//     version and prove which process performed the send;
//   - `Promise.resolve(...)` around both, because readBrain/writeBrain return a
//     promise over the wire and a plain value under the in-process test seam;
//   - `{error, message}` bodies with the status the caller can act on:
//       400 invalid_policy / invalid_decision / invalid_approval — the caller's
//           request is malformed (the store's own validation, or this file's
//           decision vocabulary check),
//       404 not_found — no such approval/policy row,
//       409 approval_expired — the approval lapsed; markApprovalDecided already
//           marked it `expired` (on the owner) and refused, so the row is
//           terminal.
//
// Routes:
//   GET    /api/memda/approvals?state=pending&limit=50
//   GET    /api/memda/approvals/:id           (the row, envelope parsed)
//   POST   /api/memda/approvals/:id           {decision}
//   GET    /api/memda/policies                 {policies, capabilities, decisions}
//   GET    /api/memda/policies/:id
//   POST   /api/memda/policies                {capability, target_pattern, decision, note?, expires_at_ms?}
//   DELETE /api/memda/policies/:id
//
// The policies LIST carries the two vocabularies the add form
// renders — `capabilities` and `decisions`, re-exported by actions/policy.js from
// brain/policy-store.js, the same lists the POST validates against — so the
// Connections view never copies the vocabulary into the client.
const { jsonResponse, readBody } = require('./api-utils');
const approvalsActions = require('../actions/approvals');
const policyActions = require('../actions/policy');
const { DECISION_VALUES } = approvalsActions;
// This module's decision route runs the SEND, so the process
// that serves the route must have the send primitives registered. Requiring
// tools/local-tools.js here — at module top, in the serving process, NOT in
// actions/ — is what guarantees it: `tools/local-tools.js` ends by calling
// `require('../actions/policy').setLocalToolPrimitives(module.exports)`, and
// actions/senders/*.js read that registry. The edge is one-way
// (http → tools → actions/policy → brain/policy-store) and tools/dependency-lint.js
// still reports 0 cycles; nothing in tools/ or actions/ requires http/ back.
require('../tools/local-tools');

const APPROVAL_ROUTE = /^\/api\/memda\/approvals\/([\w-]+)$/;
const POLICY_ROUTE = /^\/api\/memda\/policies\/([\w-]+)$/;
const LIST_STATES = Object.freeze(['pending', 'approved', 'rejected', 'expired', 'sent', 'failed']);

function errorStatus(error) {
  if (!error) return 500;
  if (error.code === 'invalid_policy' || error.code === 'invalid_approval' || error.code === 'invalid_decision') return 400;
  if (error.code === 'not_found') return 404;
  if (error.code === 'approval_expired') return 409;
  return 500;
}

function errorBody(error) {
  const error_ = (error && error.code) || 'internal_error';
  return { error: error_, message: String((error && error.message) || error || 'unknown error') };
}

// The decision refusal vocabulary `decideApproval` returns in-band. It is
// not an exception, so neither `errorStatus` nor `errorBody` applies: the refusal
// is a plain `{error, approval?}` object and the body is built from it directly
// (`errorBody` reads `.code`, which a refusal does not carry — routing it through
// there would answer `{error:'internal_error'}` for a documented 404/409).
function decisionErrorStatus(result) {
  if (!result || !result.error) return null;
  if (result.error === 'approval_expired') return 409;
  if (result.error === 'not_found') return 404;
  return 400;
}

function refusalBody(result) {
  return { error: result.error, message: String(result.message || result.error) };
}

function handleApprovalsApi(req, res, url, deps) {
  const { readBrain, writeBrain, decideApproval = approvalsActions.decideApproval } = deps || {};
  const p = url.pathname;
  const m = req.method;
  const approvals = p === '/api/memda/approvals' || p.startsWith('/api/memda/approvals/');
  const policies = p === '/api/memda/policies' || p.startsWith('/api/memda/policies/');
  if (!approvals && !policies) return false;

  // GET /api/memda/approvals?state=pending[&limit=50] — newest first.
  if (p === '/api/memda/approvals' && m === 'GET') {
    const rawState = url.searchParams.get('state');
    const rawLimit = url.searchParams.get('limit');
    const opts = {};
    if (rawState != null && rawState !== '') {
      const states = rawState.split(',').map((entry) => entry.trim()).filter(Boolean);
      const invalid = states.find((entry) => !LIST_STATES.includes(entry));
      if (invalid) return jsonResponse(res, { error: 'invalid_approval', message: `state must be one of ${LIST_STATES.join(', ')} (got ${invalid})` }, 400), true;
      opts.state = states;
    }
    if (rawLimit != null && rawLimit !== '') opts.limit = Number(rawLimit);
    Promise.resolve(readBrain('listApprovals', [opts]))
      .then((rows) => jsonResponse(res, { approvals: rows || [] }))
      .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    return true;
  }

  // POST /api/memda/approvals/:id {decision} — 409 once the TTL lapsed.
  const approval = p.match(APPROVAL_ROUTE);
  if (approval && m === 'POST') {
    const id = approval[1];
    readBody(req).then((body) => {
      const decision = body && body.decision;
      if (!DECISION_VALUES.includes(decision)) {
        return jsonResponse(res, {
          error: 'invalid_decision',
          message: `decision must be one of ${DECISION_VALUES.join(', ')} (got ${JSON.stringify(decision)})`,
        }, 400);
      }
      return Promise.resolve(decideApproval(id, { decision })).then((result) => {
        const status = decisionErrorStatus(result);
        if (status) return jsonResponse(res, refusalBody(result), status);
        return jsonResponse(res, result);
      }).catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    }).catch((error) => jsonResponse(res, errorBody(error), 400));
    return true;
  }

  // GET /api/memda/approvals/:id — the single row with its `envelope`
  // parsed by the store, or 404. The inbox approval card reads this so it renders
  // the exact bytes the decision was made about.
  if (approval && m === 'GET') {
    Promise.resolve(readBrain('getApproval', [approval[1]]))
      .then((row) => (row ? jsonResponse(res, row) : jsonResponse(res, { error: 'not_found', message: `approval not found: ${approval[1]}` }, 404)))
      .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    return true;
  }

  // GET /api/memda/policies — every standing/expired rule (expired ones included
  // so the owner can see and delete them), plus the two server-owned vocabularies
  // the add form's selects are filled from.
  if (p === '/api/memda/policies' && m === 'GET') {
    Promise.resolve(readBrain('listPolicies', [{ includeExpired: true }]))
      .then((rows) => jsonResponse(res, {
        policies: rows || [],
        capabilities: policyActions.CAPABILITIES,
        decisions: policyActions.DECISIONS,
      }))
      .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    return true;
  }

  // POST /api/memda/policies — capability + target_pattern + decision, validated
  // by brain/policy-store.js (400 `invalid_policy` on anything else).
  if (p === '/api/memda/policies' && m === 'POST') {
    readBody(req).then((body) => Promise.resolve(writeBrain('createPolicy', [body || {}]))
      .then((result) => jsonResponse(res, result && result.policy ? result : { policy: result, created: true }))
      .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error))))
      .catch((error) => jsonResponse(res, errorBody(error), 400));
    return true;
  }

  const policy = p.match(POLICY_ROUTE);
  if (policy && m === 'DELETE') {
    Promise.resolve(writeBrain('deletePolicy', [policy[1]]))
      .then((deleted) => jsonResponse(res, { deleted: deleted === true }))
      .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    return true;
  }

  if (policy && m === 'GET') {
    Promise.resolve(readBrain('getPolicy', [policy[1]]))
      .then((row) => (row ? jsonResponse(res, row) : jsonResponse(res, { error: 'not_found', message: `policy not found: ${policy[1]}` }, 404)))
      .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    return true;
  }

  return false;
}

module.exports = { handleApprovalsApi };
