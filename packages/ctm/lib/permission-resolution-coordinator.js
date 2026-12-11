'use strict';

const { resolveMemdaPermissionV2 } = require('./memda-permission-reply');

const ACTIONS = new Set(['allow_once', 'allow_always_project', 'allow_always_user', 'deny']);

function invalid(code, field, message) {
  const error = new Error(message || code);
  error.code = code;
  error.field = field;
  return error;
}

function requiredString(value, field, max = 200) {
  const clean = String(value || '').trim();
  if (!clean) throw invalid('permission_request_invalid', field, `${field} is required`);
  if (clean.length > max) throw invalid('permission_request_invalid', field, `${field} is too long`);
  return clean;
}

function validateResolutionCommand(input = {}) {
  const schemaVersion = Math.max(2, Number(input.schemaVersion || 2) || 2);
  const sessionId = requiredString(input.sessionId || input.ctmViewSessionId, 'sessionId');
  const requestId = requiredString(input.requestId || input.permId, 'requestId');
  const resolutionId = requiredString(input.resolutionId, 'resolutionId');
  const action = String(input.action || input.decision || '').trim();
  if (!ACTIONS.has(action)) throw invalid('permission_action_invalid', 'action', 'action is invalid');
  const expectedStateRevision = Number(input.expectedStateRevision || 0);
  if (schemaVersion >= 3 && (!Number.isSafeInteger(expectedStateRevision) || expectedStateRevision < 1)) {
    throw invalid('permission_request_invalid', 'expectedStateRevision', 'expectedStateRevision is required');
  }
  return {
    schemaVersion,
    sessionId,
    requestId,
    resolutionId,
    action,
    expectedStateRevision: Number.isSafeInteger(expectedStateRevision) ? Math.max(0, expectedStateRevision) : 0,
    expected: input.expected && typeof input.expected === 'object' ? { ...input.expected } : {},
    message: String(input.message || input.reason || '').slice(0, 500),
    sandboxAction: String(input.sandboxAction || '').slice(0, 120),
  };
}

function receiptState(outcome = {}) {
  if (outcome.status === 200) return outcome.decision === 'deny' ? 'denied' : 'resolved';
  if (outcome.status === 202 || outcome.status === 503) return 'forwarding';
  if (outcome.status === 410) return 'expired';
  return 'stale';
}

class PermissionResolutionCoordinator {
  constructor({ db, memdaClient, resolvePermission = resolveMemdaPermissionV2, recordStage = () => {} } = {}) {
    this.db = db;
    this.memdaClient = memdaClient;
    this.resolvePermission = resolvePermission;
    this.recordStage = recordStage;
  }

  _record(stage, command, detail = {}) {
    this.recordStage(stage, {
      requestId: command.requestId,
      resolutionId: command.resolutionId,
      sessionId: command.sessionId,
      ...detail,
    });
  }

  async resolve(input) {
    let command;
    try {
      command = validateResolutionCommand(input);
    } catch (error) {
      return { ok: false, status: 400, code: error.code || 'permission_request_invalid', field: error.field || '' };
    }
    this._record('permission.server_admitted', command);
    this._record('permission.claim_attempt', command);
    let outcome;
    try {
      outcome = await this.resolvePermission({
        db: this.db,
        memdaClient: this.memdaClient,
        requestId: command.requestId,
        ctmViewSessionId: command.sessionId,
        expected: command.expected,
        resolutionId: command.resolutionId,
        expectedStateRevision: command.expectedStateRevision,
        decision: command.action,
        message: command.message,
        sandboxAction: command.sandboxAction,
      });
    } catch (error) {
      this._record('permission.claim_rejected', command, { code: 'permission_resolution_unavailable', state: 'forwarding' });
      return {
        ok: false, status: 503, code: 'permission_resolution_unavailable', state: 'forwarding',
        requestId: command.requestId, resolutionId: command.resolutionId, action: command.action,
        retryable: true, sessionId: command.sessionId,
      };
    }
    const state = receiptState(outcome);
    this._record(outcome.status === 200 || outcome.status === 410
      ? 'permission.terminal_committed'
      : (state === 'forwarding' ? 'permission.forward_pending' : 'permission.claim_rejected'), command, {
      code: outcome.code || '', state,
    });
    return {
      ok: outcome.status === 200 || outcome.status === 202 || outcome.status === 503,
      status: Number(outcome.status) || 500,
      code: outcome.code || 'permission_resolution_failed',
      state,
      requestId: command.requestId,
      resolutionId: command.resolutionId,
      action: command.action,
      retryable: Boolean(outcome.retryable),
      stateRevision: Number(outcome.stateRevision || 0),
      persistRefused: Boolean(outcome.persistRefused),
      persistReason: outcome.persistReason || '',
      persistMessage: outcome.persistMessage || '',
      field: outcome.field || '',
      duplicate: Boolean(outcome.duplicate),
      sessionId: command.sessionId,
    };
  }
}

module.exports = { ACTIONS, PermissionResolutionCoordinator, validateResolutionCommand, receiptState };
