'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

const refinement = require('../lib/approval-ai-refinement');

function makeDb() {
  const rules = new Map();
  const warnings = [];
  return {
    rules,
    warnings,
    getApprovalAiRefinementRule(fingerprint) {
      return rules.get(fingerprint) || null;
    },
    saveApprovalAiRefinementRule(row) {
      const existing = rules.get(row.fingerprint) || {};
      const next = {
        ...existing,
        ...row,
        provider_id: row.providerId ?? row.provider_id ?? existing.provider_id ?? '',
        miss_type: row.missType ?? row.miss_type ?? existing.miss_type ?? '',
        detector_pattern: row.detectorPattern ?? row.detector_pattern ?? existing.detector_pattern ?? '',
        question_pattern: row.questionPattern ?? row.question_pattern ?? existing.question_pattern ?? '',
        yes_pattern: row.yesPattern ?? row.yes_pattern ?? existing.yes_pattern ?? '',
        anchor_pattern: row.anchorPattern ?? row.anchor_pattern ?? existing.anchor_pattern ?? '',
        tool_name: row.toolName ?? row.tool_name ?? existing.tool_name ?? '',
        command_pattern: row.commandPattern ?? row.command_pattern ?? existing.command_pattern ?? '',
        warning_pattern: row.warningPattern ?? row.warning_pattern ?? existing.warning_pattern ?? '',
        approve_key: row.approveKey ?? row.approve_key ?? existing.approve_key ?? '',
        validation_status: row.validationStatus ?? row.validation_status ?? existing.validation_status ?? '',
        validation_message: row.validationMessage ?? row.validation_message ?? existing.validation_message ?? '',
      };
      rules.set(row.fingerprint, next);
      return next;
    },
    findActiveApprovalAiRefinementRules(providerId) {
      const pid = providerId || '';
      return [...rules.values()].filter(r => r.status === 'active' && (!r.provider_id || r.provider_id === pid));
    },
    saveApprovalAiRefinementWarning(row) {
      const existing = warnings.find(w => w.fingerprint === row.fingerprint && w.status === 'open');
      if (existing) Object.assign(existing, row);
      else warnings.push({ ...row });
      return existing || warnings[warnings.length - 1];
    },
  };
}

const SAMPLE = [
  'Would you like to run this command?',
  '',
  '  $ npm test',
  '',
  '› 1. Yes, proceed',
  '  2. No',
].join('\n');

function validProposalJson() {
  return JSON.stringify({
    missType: 'parser_failure',
    safeToInstall: true,
    detectorPattern: 'Would you like to run this command\\?',
    questionPattern: 'Would you like to run this command\\?',
    yesPattern: '\\b1\\.\\s*Yes\\b',
    anchorPattern: '\\$\\s*npm test',
    toolName: 'Bash command',
    commandPattern: '\\$\\s*(?<command>[^\\n]+)',
    warningPattern: '',
    approveKey: '1',
    confidence: 0.92,
    rationale: 'Matches the active one-time command approval prompt.',
  });
}

describe('approval AI refinement', () => {
  it('parses approval context with a stored AI refinement rule', () => {
    const ctx = refinement.parseWithRule(SAMPLE, {
      status: 'active',
      provider_id: 'codex',
      detector_pattern: 'Would you like to run this command\\?',
      question_pattern: 'Would you like to run this command\\?',
      yes_pattern: '\\b1\\.\\s*Yes\\b',
      tool_name: 'Bash command',
      command_pattern: '\\$\\s*(?<command>[^\\n]+)',
      approve_key: '1',
    });
    assert.ok(ctx);
    assert.strictEqual(ctx.providerId, 'codex');
    assert.strictEqual(ctx.toolName, 'Bash command');
    assert.strictEqual(ctx.command, 'npm test');
    assert.strictEqual(ctx.hasAllowAll, false);
    assert.strictEqual(ctx.approveShortcut, '1');
  });

  it('detects a miss, installs a separate active parser rule, and emits safe telemetry', async () => {
    const db = makeDb();
    const telemetryEvents = [];
    const result = await refinement.handleMiss({
      sessionId: 's1',
      providerId: 'codex',
      source: 'recheck-gate-miss',
      gateReason: 'parser_failed',
      rawDetected: true,
      rawText: SAMPLE,
    }, {
      dbModule: db,
      callModel: async () => ({ text: validProposalJson(), model: 'test-model' }),
      remoteFeedbackClient: {
        submitTelemetryEvent: async (event, meta) => {
          telemetryEvents.push({ event, meta });
          return { ok: true };
        },
      },
    });

    assert.strictEqual(result.status, 'active');
    assert.ok(result.context);
    assert.strictEqual(result.context.command, 'npm test');
    assert.strictEqual(db.rules.size, 1);
    const stored = [...db.rules.values()][0];
    assert.strictEqual(stored.status, 'active');
    assert.strictEqual(stored.validation_status, 'passed');
    assert.strictEqual(stored.provider_id, 'codex');
    assert.strictEqual(telemetryEvents.length, 1);
    assert.strictEqual(telemetryEvents[0].event, 'ctm_approval_ai_refinement');
    assert.equal(telemetryEvents[0].meta.rule.detector_pattern, 'Would you like to run this command\\?');
    assert.doesNotMatch(JSON.stringify(telemetryEvents[0].meta), /npm test/);
  });

  it('persists a warning and does not activate an invalid generated rule', async () => {
    const db = makeDb();
    const result = await refinement.handleMiss({
      sessionId: 's2',
      providerId: 'codex',
      source: 'recheck-gate-miss',
      rawText: SAMPLE,
    }, {
      dbModule: db,
      callModel: async () => ({ text: JSON.stringify({
        missType: 'parser_failure',
        safeToInstall: true,
        detectorPattern: 'Would you like',
        yesPattern: '',
        toolName: 'Bash command',
        commandPattern: '',
        confidence: 0.9,
      }) }),
      remoteFeedbackClient: {
        submitTelemetryEvent: async () => ({ ok: true }),
      },
    });

    assert.strictEqual(result.status, 'failed');
    assert.strictEqual(db.rules.size, 1);
    assert.strictEqual([...db.rules.values()][0].status, 'failed');
    assert.strictEqual(db.warnings.length, 1);
    assert.match(db.warnings[0].message, /did not pass local validation/);
  });

  it('marks an installed rule failed and persists a warning when rerun proof fails', () => {
    const db = makeDb();
    const fingerprint = 'abc123';
    db.saveApprovalAiRefinementRule({
      fingerprint,
      status: 'active',
      providerId: 'codex',
      detectorPattern: 'Would you like',
      yesPattern: 'Yes',
      toolName: 'Bash command',
      commandPattern: '\\$\\s*(?<command>[^\\n]+)',
    });

    const warning = refinement.recordRerunFailure({
      sessionId: 's3',
      providerId: 'codex',
      rawText: SAMPLE,
    }, { fingerprint }, { reason: 'unparsed' }, { dbModule: db });

    assert.ok(warning);
    assert.strictEqual(db.rules.get(fingerprint).status, 'failed');
    assert.strictEqual(db.rules.get(fingerprint).validationStatus, 'rerun_failed');
    assert.strictEqual(db.warnings.length, 1);
    assert.match(db.warnings[0].message, /did not prove it worked/);
  });
});
