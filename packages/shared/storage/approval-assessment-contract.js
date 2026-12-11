'use strict';

const APPROVAL_ASSESSMENT_OP_META = {
  addApprovalDecision: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  resolveApprovalDecision: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  supersedeHeldApprovalDecision: { kind: 'write', equality: 'exact', domain: 'telemetry' },
  expireStaleHeldApprovalDecision: { kind: 'write', equality: 'exact', domain: 'telemetry' },
};

module.exports = { APPROVAL_ASSESSMENT_OP_META };
