'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const errorSink = require('../lib/error-sink');
const brain = require('../brain');

function captureReports(fn) {
  const reports = [];
  const original = errorSink.report;
  errorSink.report = (component, event, error, details) => {
    reports.push({ component, event, error, details });
    return { first: true, count: 1, fingerprint: 'test', shouldLog: false };
  };
  try {
    const result = fn(reports);
    if (result && typeof result.then === 'function') {
      return result.finally(() => {
        errorSink.report = original;
      });
    }
    errorSink.report = original;
    return result;
  } catch (error) {
    errorSink.report = original;
    throw error;
  }
}

test('skill decision persistence failures report without changing best-effort flow', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wp3-decision-'));
  try {
    brain.closeDb(true);
    brain.initDb(path.join(dir, 'brain.db'));
    brain.setKv('skill_dispatch_last_decision', '{');
    captureReports((reports) => {
      assert.doesNotThrow(() => {
        brain.recordSkillLastDecision('fixture', { decision: 'run', reason: 'due' });
      });
      assert.ok(reports.some((entry) => entry.event === 'record-skill-last-decision'));
    });
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('provider resolution reports a failed brain read and falls back to the provider default, never the environment', () => {
  const client = require('../llm/client');
  const originalGetKv = brain.getKv;
  const oldProvider = process.env.MEMDA_PROVIDER;
  brain.getKv = () => { throw new Error('provider KV read failed'); };
  process.env.MEMDA_PROVIDER = 'ollama';
  try {
    captureReports((reports) => {
      assert.equal(client.getDefaultProviderType(), 'anthropic');
      assert.ok(reports.some((entry) => entry.event === 'default-provider-read'));
    });
  } finally {
    brain.getKv = originalGetKv;
    if (oldProvider === undefined) delete process.env.MEMDA_PROVIDER;
    else process.env.MEMDA_PROVIDER = oldProvider;
  }
});

test('all-providers-exhausted uses the facade as its mandatory trace point', () => {
  const client = require('../llm/client');
  captureReports((reports) => {
    assert.doesNotThrow(() => {
      client._internals._notifyDefaultExhausted(Object.assign(
        new Error('all routes blocked'),
        { suppressProviderHealthRecord: true },
      ));
    });
    assert.ok(reports.some((entry) => entry.event === 'all-providers-exhausted'));
  });
});

test('coding provider health persistence failures report without replacing the provider error', () => {
  const healthState = require('../llm/provider-health-state');
  const original = healthState.recordProviderHealthStatus;
  healthState.recordProviderHealthStatus = () => { throw new Error('brain RPC unavailable'); };
  try {
    const orchestrator = require('../coding-orchestrator');
    captureReports((reports) => {
      const providerError = orchestrator._test.recordCodingProviderFailure(
        { type: 'network', userMessage: 'network unavailable' },
        { provider: { type: 'ollama', id: 'local' }, model: 'fixture' },
      );
      assert.equal(providerError.type, 'network');
      assert.ok(reports.some((entry) => entry.event === 'provider-failure-alert'));
    });
  } finally {
    healthState.recordProviderHealthStatus = original;
  }
});
