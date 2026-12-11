'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  assertDevDiagnostic, assertQualificationUrl, boundedScenarioReport, clientInfoFrame, parseArgs,
  canonicalTerminalMessage, replayTerminalFromHistory, scenarioDefinition, terminalFrame,
  verifyArtifactBytes,
} = require('../bin/qualify-memda-coding-agent');

test('qualification runner refuses primary and ambiguous loopback URLs', () => {
  assert.throws(() => assertQualificationUrl('http://127.0.0.1:3456'), /refusing primary/);
  assert.throws(() => assertQualificationUrl('http://localhost:3457'), /refusing primary/);
  assert.throws(() => assertQualificationUrl('http://localhost'), /explicit dev port/);
  assert.equal(assertQualificationUrl('http://127.0.0.1:4456').port, '4456');
});

test('qualification requires a positive dev-instance diagnostic', () => {
  assert.throws(() => assertDevDiagnostic({ devInstance: false }), /devInstance=true/);
  assert.equal(assertDevDiagnostic({ devInstance: true }).devInstance, true);
});

test('qualification completes the terminal protocol handshake before creating a session', () => {
  assert.deepEqual(clientInfoFrame({
    terminalProtocol: 7,
    appVersion: { terminalProtocol: 6, assetEpoch: 'asset-42' },
  }), {
    type: 'client-info',
    terminalProtocol: 7,
    assetEpoch: 'asset-42',
    surface: 'qualification',
  });
  assert.deepEqual(clientInfoFrame({ appVersion: { terminalProtocol: 5 } }), {
    type: 'client-info',
    terminalProtocol: 5,
    assetEpoch: '',
    surface: 'qualification',
  });
});

test('terminal parser and report retain only bounded evidence metadata', () => {
  const message = {
    type: 'memda-progress',
    event: {
      type: 'turn_event',
      event: { type: 'turn.blocked', eventId: 'event-1' },
      snapshot: {
        state: 'blocked',
        terminal: {
          status: 'blocked',
          finalizationResult: { verdict: 'blocked', remainingWork: ['grant access'], claimResults: [], evidenceRefs: [] },
        },
      },
    },
  };
  const terminal = terminalFrame(message);
  const report = boundedScenarioReport({
    scenario: { name: 'blocked', expectedVerdicts: ['blocked'] }, sessionId: 'session-1',
    created: { model_id: 'm', model_provider: 'p' }, messages: [message], terminal,
    history: { messages: [] }, startedAt: 1, endedAt: 2,
  });
  assert.equal(report.finalizationVerdict, 'blocked');
  assert.equal(report.remainingWorkCount, 1);
  assert.equal(Object.hasOwn(report, 'prompt'), false);
  assert.equal(Object.hasOwn(report, 'output'), false);
});

test('qualification rejects a changed artifact whose bytes do not exactly match', () => {
  const scenario = scenarioDefinition('edit');
  const mismatch = verifyArtifactBytes(scenario, Buffer.from('QUALIFICATION_OK\n'));
  assert.equal(mismatch.exists, true);
  assert.equal(mismatch.byteCount, 17);
  assert.equal(mismatch.matched, false);
  assert.equal(verifyArtifactBytes(scenario, Buffer.from('QUALIFICATION_OK')).matched, true);
});

test('qualification reads replay terminal truth from projected message metadata', () => {
  assert.deepEqual(replayTerminalFromHistory({
    messages: [{ metadata: { terminal: { status: 'committed', finalizationResult: { verdict: 'committed' } } } }],
  }), { status: 'committed', finalizationResult: { verdict: 'committed' } });
  assert.equal(replayTerminalFromHistory({ messages: [] }), null);
});

test('qualification prefers the canonical terminal event over the compatibility terminal frame', () => {
  const compatibility = { type: 'memda-turn-terminal', part: { status: 'committed' } };
  const canonical = {
    type: 'memda-progress',
    event: {
      type: 'turn_event', event: { type: 'turn.completed', eventId: 'event-2' },
      snapshot: { state: 'completed', terminal: { status: 'committed' } },
    },
  };
  assert.equal(canonicalTerminalMessage([compatibility, canonical]), canonical);
  assert.equal(canonicalTerminalMessage([compatibility]), null);
});

test('argument parsing requires explicit caller-controlled values', () => {
  assert.deepEqual(parseArgs([
    '--ctm-url', 'http://127.0.0.1:4456', '--scenario', 'edit', '--report', '/tmp/r.json',
    '--provider', 'codex-cli', '--model', 'gpt-5.5',
  ]), {
    ctmUrl: 'http://127.0.0.1:4456', scenario: 'edit', report: '/tmp/r.json', workspace: null,
    timeoutMs: 180000, provider: 'codex-cli', model: 'gpt-5.5',
  });
});
