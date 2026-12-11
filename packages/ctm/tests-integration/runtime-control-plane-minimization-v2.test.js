'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const { APPROVAL_DECISION_ADDITIVE_COLUMNS } = require('../lib/approval-decision-columns');

test('approval decision additive migration columns retain canonical order and defaults', () => {
  // perm_rule_id is the newest additive column:
  // appended last, so an existing DB gains it with ALTER TABLE ADD COLUMN.
  assert.deepEqual(APPROVAL_DECISION_ADDITIVE_COLUMNS.slice(-6), [
    "result_code TEXT NOT NULL DEFAULT ''", "result_flags INTEGER NOT NULL DEFAULT 0",
    "result_reason TEXT NOT NULL DEFAULT ''", "provider_turn_id TEXT DEFAULT ''", "runtime_turn_id TEXT DEFAULT ''",
    "perm_rule_id INTEGER DEFAULT NULL",
  ]);
  assert.ok(APPROVAL_DECISION_ADDITIVE_COLUMNS.includes("policy_revision TEXT DEFAULT ''"));
  assert.ok(APPROVAL_DECISION_ADDITIVE_COLUMNS.includes("analysis_revision TEXT DEFAULT ''"));
});

function columnNames(handle, table) {
  return handle.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

test('runtime control-plane rows contain fixed metadata only and exact replay is a no-op', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runtime-control-v2-'));
  t.after(() => {
    try { db.closeDb(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  db.initDb(path.join(dir, 'task-manager.db'));

  const core = db.dbFor('ctm_runtime_turns');
  const prohibitedColumns = {
    ctm_runtime_turns: ['model_route_json', 'compact_boundary_json', 'metadata_json'],
    ctm_runtime_input_envelopes: ['text', 'attachments_json', 'metadata_json'],
    ctm_runtime_route_snapshots: ['metadata_json'],
    ctm_runtime_approvals: ['source_event_id', 'prompt', 'tool_name', 'metadata_json'],
    runtime_tasks: ['label', 'tool_name', 'summary', 'input_preview', 'output_ref', 'control_caps', 'metadata_json'],
  };
  for (const [table, prohibited] of Object.entries(prohibitedColumns)) {
    const columns = columnNames(core, table);
    for (const column of prohibited) {
      assert.equal(columns.includes(column), false, `${table}.${column} is not part of the durable schema`);
    }
  }
  const telemetry = db.dbFor('prompt_executions');
  for (const column of ['tool_uses', 'image_refs']) {
    assert.equal(columnNames(telemetry, 'prompt_executions').includes(column), false);
  }
  for (const column of [
    'approval_tool', 'network_host', 'command_summary', 'session_command',
    'redacted_screen_tail', 'debug_lines',
  ]) {
    assert.equal(columnNames(telemetry, 'approval_observations').includes(column), false);
  }
  for (const column of ['tool_name', 'details']) {
    assert.equal(columnNames(telemetry, 'permission_log').includes(column), false);
  }
  for (const column of [
    'tool_name', 'command_summary', 'full_context', 'warning_text', 'reasoning',
    'command_signature', 'tool_call_id', 'approval_options_json', 'resolution_result_json',
  ]) {
    assert.equal(columnNames(telemetry, 'approval_decisions').includes(column), false);
  }

  const input = {
    inputId: 'input-opaque-1', ctmSessionId: 'session-1', agentSessionId: 'agent-1',
    mode: 'mailbox', source: 'composer', text: 'PROMPT_DUPLICATE_CANARY',
    attachments: [{ url: 'ATTACHMENT_CANARY' }], metadata: { replay: 'REPLAY_CANARY' },
    createdAtMs: 100, acceptedAtMs: 110, result: 'accepted', resultReason: 'accepted',
  };
  db.upsertRuntimeInputEnvelope(input);
  const afterInput = core.prepare('SELECT total_changes() AS n').get().n;
  db.upsertRuntimeInputEnvelope(input);
  assert.equal(core.prepare('SELECT total_changes() AS n').get().n, afterInput);

  const turn = {
    ctmSessionId: 'session-1', turnId: 'turn-1', agentSessionId: 'agent-1',
    status: 'streaming', openedAtMs: 100, modelRoute: { prompt: 'ROUTE_PAYLOAD_CANARY' },
    compactBoundary: { replay: 'COMPACT_CANARY' }, metadata: { tool: 'TURN_TOOL_CANARY' },
  };
  db.upsertRuntimeTurn(turn);
  const afterTurn = core.prepare('SELECT total_changes() AS n').get().n;
  db.upsertRuntimeTurn(turn);
  assert.equal(core.prepare('SELECT total_changes() AS n').get().n, afterTurn);

  const route = {
    routeId: 'route-opaque-1', ctmSessionId: 'session-1', turnId: 'turn-1',
    requestedModel: 'gpt-test', resolvedModel: 'gpt-test', provider: 'openai',
    connectionLayer: 'direct', routeSource: 'default', supportsTools: true,
    createdAtMs: 100, metadata: { apiRequest: 'ROUTE_METADATA_CANARY' },
  };
  db.upsertRuntimeRouteSnapshot(route);
  const afterRoute = core.prepare('SELECT total_changes() AS n').get().n;
  db.upsertRuntimeRouteSnapshot(route);
  assert.equal(core.prepare('SELECT total_changes() AS n').get().n, afterRoute);

  const approval = {
    approvalId: 'approval-opaque-1', ctmSessionId: 'session-1', turnId: 'turn-1',
    sourceEventId: 'TOOL_CALL_ID_CANARY', status: 'pending', prompt: 'APPROVAL_PROMPT_CANARY',
    toolName: 'APPROVAL_TOOL_CANARY', requestedAtMs: 120,
    metadata: { arguments: 'APPROVAL_ARGUMENT_CANARY' },
  };
  db.upsertRuntimeApproval(approval);
  const afterApproval = core.prepare('SELECT total_changes() AS n').get().n;
  db.upsertRuntimeApproval(approval);
  assert.equal(core.prepare('SELECT total_changes() AS n').get().n, afterApproval);

  const task = {
    taskId: 'task-opaque-1', ctmSessionId: 'session-1', turnId: 'turn-1', kind: 'tool',
    status: 'running', foregroundState: 'foreground', provider: 'openai', model: 'gpt-test',
    label: 'TASK_LABEL_CANARY', toolName: 'TASK_TOOL_CANARY', summary: 'TASK_SUMMARY_CANARY',
    inputPreview: 'TASK_INPUT_CANARY', outputRef: 'TASK_OUTPUT_CANARY',
    controlCaps: ['TASK_CAP_CANARY'], metadata: { replay: 'TASK_METADATA_CANARY' },
    startedAt: 100, updatedAt: 120,
  };
  db.upsertRuntimeTask(task);
  const afterTask = core.prepare('SELECT total_changes() AS n').get().n;
  db.upsertRuntimeTask(task);
  assert.equal(core.prepare('SELECT total_changes() AS n').get().n, afterTask);

  const observation = {
    sessionId: 'session-1', providerId: 'claude', source: 'terminal',
    approvalTool: 'OBS_TOOL_CANARY', networkHost: 'OBS_HOST_CANARY',
    commandSummary: 'OBS_COMMAND_CANARY', sessionCommand: 'OBS_SESSION_COMMAND_CANARY',
    rawDetected: true, gated: true, gateReason: 'policy', parseStatus: 'parsed',
    policyDecision: 'ask', decidedBy: 'policy', keystrokeStatus: 'pending',
    screenFingerprint: 'opaque-screen-hash', redactedScreenTail: 'OBS_SCREEN_CANARY',
    debugLines: ['OBS_DEBUG_CANARY'],
  };
  db.addApprovalObservation(observation);
  const afterObservation = telemetry.prepare('SELECT total_changes() AS n').get().n;
  db.addApprovalObservation(observation);
  assert.equal(telemetry.prepare('SELECT total_changes() AS n').get().n, afterObservation);

  db.addPermissionLog({
    session_id: 'session-1', tool_name: 'PERMISSION_TOOL_CANARY',
    action_taken: 'ask', details: 'PERMISSION_DETAILS_CANARY',
  });
  const afterPermission = telemetry.prepare('SELECT total_changes() AS n').get().n;
  db.addPermissionLog({
    session_id: 'session-1', tool_name: 'PERMISSION_TOOL_CANARY',
    action_taken: 'ask', details: 'PERMISSION_DETAILS_CANARY',
  });
  assert.equal(telemetry.prepare('SELECT total_changes() AS n').get().n, afterPermission);

  const decision = {
    sessionId: 'session-1', toolName: 'DECISION_TOOL_CANARY',
    commandSummary: 'DECISION_COMMAND_CANARY', fullContext: 'DECISION_CONTEXT_CANARY',
    warning: 'DECISION_WARNING_CANARY', reasoning: 'DECISION_REASONING_CANARY',
    commandSignature: 'DECISION_SIGNATURE_CANARY', toolCallId: 'DECISION_CALL_ID_CANARY',
    decision: 'escalated', decidedBy: 'policy', riskLevel: 'high',
    memdaRequestId: 'request-1', memdaSessionId: 'memda-session-1', permissionSchemaVersion: 2,
    permissionContextId: 'permission-context-1', turnId: 'turn-1',
    actionHash: 'a'.repeat(64), planHash: 'b'.repeat(64), intentHash: 'c'.repeat(64),
    approvalOptions: ['allow_once', 'deny'], reasonCode: 'policy_review',
  };
  db.addApprovalDecision(decision);
  const afterDecision = telemetry.prepare('SELECT total_changes() AS n').get().n;
  db.addApprovalDecision(decision);
  assert.equal(telemetry.prepare('SELECT total_changes() AS n').get().n, afterDecision);

  const serialized = JSON.stringify([
    core.prepare('SELECT * FROM ctm_runtime_turns').all(),
    core.prepare('SELECT * FROM ctm_runtime_input_envelopes').all(),
    core.prepare('SELECT * FROM ctm_runtime_route_snapshots').all(),
    core.prepare('SELECT * FROM ctm_runtime_approvals').all(),
    core.prepare('SELECT * FROM runtime_tasks').all(),
    telemetry.prepare('SELECT * FROM approval_observations').all(),
    telemetry.prepare('SELECT * FROM permission_log').all(),
    telemetry.prepare('SELECT * FROM approval_decisions').all(),
  ]);
  assert.equal(/CANARY/.test(serialized), false);

  // Simulate an upgrade from a payload-bearing installation. Ordinary boot is
  // deliberately non-destructive: physical erasure belongs to the separately
  // gated migration workflow after backup/shadow/canary verification.
  core.exec(`
    ALTER TABLE ctm_runtime_turns ADD COLUMN metadata_json TEXT;
    ALTER TABLE runtime_tasks ADD COLUMN summary TEXT;
    UPDATE ctm_runtime_turns SET metadata_json = 'LEGACY_TURN_CANARY';
    UPDATE runtime_tasks SET summary = 'LEGACY_TASK_CANARY';
  `);
  telemetry.exec(`
    ALTER TABLE prompt_executions ADD COLUMN tool_uses TEXT;
    INSERT INTO prompt_executions
      (session_id,message_text,message_index,role,source_message_id,tool_uses)
    VALUES ('legacy-session','Allowed prompt',1,'user','legacy-message','LEGACY_TOOL_CANARY');
    ALTER TABLE approval_observations ADD COLUMN redacted_screen_tail TEXT;
    UPDATE approval_observations SET redacted_screen_tail='LEGACY_SCREEN_CANARY';
    ALTER TABLE permission_log ADD COLUMN tool_name TEXT;
    ALTER TABLE permission_log ADD COLUMN details TEXT;
    UPDATE permission_log SET tool_name='LEGACY_PERMISSION_TOOL_CANARY', details='LEGACY_PERMISSION_DETAILS_CANARY';
    ALTER TABLE approval_decisions ADD COLUMN tool_name TEXT;
    ALTER TABLE approval_decisions ADD COLUMN tool_call_id TEXT;
    ALTER TABLE approval_decisions ADD COLUMN resolution_result_json TEXT;
    UPDATE approval_decisions SET tool_name='LEGACY_DECISION_TOOL_CANARY',
      tool_call_id='LEGACY_DECISION_CALL_CANARY',
      resolution_result_json='{\"detail\":\"LEGACY_DECISION_RESULT_CANARY\"}',
      policy_revision='LEGACY_POLICY_REVISION_CANARY', analysis_revision='LEGACY_ANALYSIS_REVISION_CANARY';
  `);
  db.closeDb();
  db.initDb(path.join(dir, 'task-manager.db'));

  const upgradedCore = db.dbFor('ctm_runtime_turns');
  const upgradedTelemetry = db.dbFor('prompt_executions');
  assert.equal(columnNames(upgradedCore, 'ctm_runtime_turns').includes('metadata_json'), true);
  assert.equal(columnNames(upgradedCore, 'runtime_tasks').includes('summary'), true);
  assert.equal(columnNames(upgradedTelemetry, 'prompt_executions').includes('tool_uses'), true);
  assert.equal(columnNames(upgradedTelemetry, 'approval_observations').includes('redacted_screen_tail'), true);
  assert.equal(columnNames(upgradedTelemetry, 'permission_log').includes('tool_name'), true);
  assert.equal(columnNames(upgradedTelemetry, 'permission_log').includes('details'), true);
  assert.equal(columnNames(upgradedTelemetry, 'approval_decisions').includes('tool_name'), true);
  assert.equal(columnNames(upgradedTelemetry, 'approval_decisions').includes('tool_call_id'), true);
  assert.equal(columnNames(upgradedTelemetry, 'approval_decisions').includes('resolution_result_json'), true);
  assert.equal(columnNames(upgradedTelemetry, 'approval_decisions').includes('policy_revision'), true);
  assert.equal(columnNames(upgradedTelemetry, 'approval_decisions').includes('analysis_revision'), true);
  const upgradedRevision = upgradedTelemetry.prepare('SELECT policy_revision, analysis_revision FROM approval_decisions WHERE memda_request_id = ?').get('request-1');
  assert.deepEqual(upgradedRevision, { policy_revision: 'LEGACY_POLICY_REVISION_CANARY', analysis_revision: 'LEGACY_ANALYSIS_REVISION_CANARY' });
  const upgraded = JSON.stringify([
    upgradedCore.prepare('SELECT * FROM ctm_runtime_turns').all(),
    upgradedCore.prepare('SELECT * FROM runtime_tasks').all(),
    upgradedTelemetry.prepare('SELECT * FROM prompt_executions').all(),
    upgradedTelemetry.prepare('SELECT * FROM approval_decisions').all(),
  ]);
  assert.equal(/LEGACY_.*CANARY/.test(upgraded), true);
});
