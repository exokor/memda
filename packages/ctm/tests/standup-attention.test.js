'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

const {
  buildStandupAttentionContext,
  heuristicStandupAttention,
  mergeStickyStandupAttention,
  parseStandupAttentionResult,
} = require('../lib/standup-attention');

const NOW = Date.parse('2026-04-30T12:00:00.000Z');

describe('standup attention classification helpers', () => {
  it('parses structured AI output for warning and failure severities', () => {
    const warning = parseStandupAttentionResult(JSON.stringify({
      severity: 'warning',
      recommendation: 'MCP setup emitted a warning; review when convenient.',
      evidence: ['MCP warning'],
      confidence: 'high',
    }), { source: 'ai', model: 'test:model' });

    assert.strictEqual(warning.severity, 'warning');
    assert.strictEqual(warning.actionLabel, 'Review');
    assert.strictEqual(warning.source, 'ai');
    assert.strictEqual(warning.model, 'test:model');

    const failure = parseStandupAttentionResult('```json\n{"severity":"failure","recommendation":"The command failed.","evidence":["command failed"],"confidence":"medium"}\n```');
    assert.strictEqual(failure.severity, 'failure');
    assert.strictEqual(failure.actionLabel, 'Inspect');
  });

  it('treats explicit warning language as warning, not failure', () => {
    const attention = heuristicStandupAttention({
      text: 'Progress: MCP server connected, but emitted a warning about optional auth refresh.',
    });

    assert.strictEqual(attention.severity, 'warning');
    assert.strictEqual(attention.actionLabel, 'Review');
  });

  it('does not keep historical failure wording when the context says it was resolved', () => {
    const attention = heuristicStandupAttention({
      text: 'Summary: Previous command failed, then the issue was fixed and verified.',
    });

    assert.strictEqual(attention.severity, 'none');
  });

  it('does not treat explicit no-blocker language as a failure', () => {
    const attention = heuristicStandupAttention({
      text: 'Progress: MCP setup completed. No blockers and no warnings remain.',
    });

    assert.strictEqual(attention.severity, 'none');
  });

  it('treats terminal max-retry failures as current failures', () => {
    const attention = heuristicStandupAttention({
      text: [
        'Title: agent',
        'Agent: cursor',
        'Status: idle',
        'Terminal: Error: Something went wrong. Please try again. [internal] Failed to run step, exceeded max retries',
      ].join('\n'),
    });

    assert.strictEqual(attention.severity, 'failure');
    assert.strictEqual(attention.actionLabel, 'Inspect');
    assert.match(attention.evidence.join(' '), /Something went wrong|Failed to run step|exceeded max retries/i);
  });

  it('keeps a real warning sticky across a later sparse refresh', () => {
    const previous = {
      severity: 'warning',
      recommendation: 'MCP setup emitted a warning.',
      evidence: ['MCP warning'],
      confidence: 'high',
      updatedAt: new Date(NOW - 30_000).toISOString(),
    };
    const next = { severity: 'none', source: 'heuristic', confidence: 'medium' };

    const merged = mergeStickyStandupAttention(previous, next, 'Summary: session is idle', NOW);

    assert.strictEqual(merged.severity, 'warning');
    assert.strictEqual(merged.sticky, true);
    assert.strictEqual(merged.recommendation, previous.recommendation);
  });

  it('clears a sticky warning when the latest context resolves it', () => {
    const previous = {
      severity: 'warning',
      recommendation: 'MCP setup emitted a warning.',
      updatedAt: new Date(NOW - 30_000).toISOString(),
    };
    const next = { severity: 'none', source: 'heuristic', confidence: 'medium' };

    const merged = mergeStickyStandupAttention(previous, next, 'Summary: warning fixed and verified', NOW);

    assert.strictEqual(merged.severity, 'none');
  });

  it('builds a stable context from session and summary fields', () => {
    const context = buildStandupAttentionContext({
      session: { id: 'ctm-1', label: 'bad - mcp', standupStatus: 'idle', agentType: 'codex' },
      summary: {
        summary: 'Only a warning appeared.',
        progress: { summary: 'No blocker.' },
        terminalAttentionText: 'Error: Something went wrong. Please try again.',
      },
    });

    assert.match(context.text, /Title: bad - mcp/);
    assert.match(context.text, /Only a warning appeared/);
    assert.match(context.text, /Terminal: Error: Something went wrong/);
    assert.strictEqual(context.hasAttentionLanguage, true);
    assert.strictEqual(context.hash.length, 40);
  });
});

describe('the standup classifier names its background-LLM task', () => {
  it('sends task standup-attention through generateSessionSummaryWithMemdaProvider', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');
    const src = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
    const slice = (name) => {
      const start = src.search(new RegExp(`^async function ${name}\\(`, 'm'));
      assert.ok(start >= 0, `missing ${name}`);
      const next = src.slice(start + 1).search(/^(?:async\s+)?function\s|^const\s|^let\s/m);
      return src.slice(start, start + 1 + next);
    };
    const requests = [];
    const sandbox = {
      process: { env: {} }, console,
      callBackgroundLlm: async (prompt, options) => { requests.push(options); return { text: '{"severity":"none"}', model: 'm' }; },
      _standupAttentionSystemPrompt: () => 'sys',
      parseStandupAttentionResult: () => ({ ok: true }),
    };
    vm.runInNewContext(`${slice('generateSessionSummaryWithMemdaProvider')}\n${slice('_classifyStandupAttentionWithAi')}\nthis.run = _classifyStandupAttentionWithAi;`, sandbox);
    await sandbox.run({ text: 'build failed' });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].task, 'standup-attention');
  });
});
