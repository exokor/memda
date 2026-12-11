'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const {
  createPrivacySafeLifecycleTelemetry,
  sanitizeLifecycleEvent,
} = require('../lib/privacy-safe-lifecycle-telemetry');

test('lifecycle telemetry projects only event-specific privacy-safe fields', () => {
  const event = sanitizeLifecycleEvent({
    type: 'browser.auth_boundary',
    interactionId: 'interaction-auth',
    adapter: 'managed',
    detectorClass: 'login_form',
    pageId: 'page-1',
    navigationEpoch: 4,
    url: 'https://wiki.example.test/private?token=secret',
    dom: '<input type=password value=secret>',
    screenshot: 'base64-secret',
    formValues: { password: 'secret' },
    cookies: ['secret'],
  });
  assert.deepEqual(event, {
    type: 'browser.auth_boundary', interactionId: require('node:crypto').createHash('sha256').update('interaction-auth').digest('hex'), adapter: 'managed', detectorClass: 'login_form',
    pageId: require('node:crypto').createHash('sha256').update('page-1').digest('hex'), navigationEpoch: 4,
  });
  assert.doesNotMatch(JSON.stringify(event), /private|token|password|secret|screenshot|cookie/i);
});

test('origin telemetry hashes the origin and never retains a path, query, or credentials', () => {
  const event = sanitizeLifecycleEvent({
    type: 'browser.origin_requested',
    interactionId: 'interaction-origin',
    origin: 'https://user:password@wiki.example.test/private?token=secret',
    capabilityClass: 'origin_read',
    decisionScope: 'once',
  });
  assert.equal(event.type, 'browser.origin_requested');
  assert.match(event.originDigest, /^[a-f0-9]{64}$/);
  assert.equal(event.displayOrigin, '');
  assert.doesNotMatch(JSON.stringify(event), /user|password|private|token|secret/);
});

test('interaction-correlated lifecycle events reject an empty durable interaction identity', () => {
  for (const type of ['browser.origin_requested', 'interaction.browser_opened', 'browser.control_transferred',
    'browser.auth_boundary', 'browser.auth_resolved', 'interaction.requested', 'interaction.presented',
    'interaction.resolved', 'source.retry']) {
    assert.equal(sanitizeLifecycleEvent({ type, interactionId: '' }), null, type);
  }
});

test('telemetry emits the lifecycle events and bounded metric records', () => {
  const events = [];
  const metrics = [];
  const telemetry = createPrivacySafeLifecycleTelemetry({
    onEvent: (event) => events.push(event),
    onMetric: (metric) => metrics.push(metric),
  });
  telemetry.emit({ type: 'outcome.projected', goalStatus: 'blocked', goalPhase: 'idle',
    verificationStatus: 'not_run', verificationReason: 'no_safe_verifier',
    interactionStatus: '', uiLabel: 'Blocked: verifier unavailable', rawBody: 'secret body' });
  telemetry.increment('code_changes_no_verifier', 1, { artifactClass: 'source_code', rawUrl: 'https://secret.test/path' });
  telemetry.observe('pending_auth_age_ms', 1200, { browserMode: 'managed', password: 'secret' });

  assert.deepEqual(events[0], { type: 'outcome.projected', goalStatus: 'blocked', goalPhase: 'idle',
    verificationStatus: 'not_run', verificationReason: 'no_safe_verifier', interactionStatus: '',
    uiLabel: 'verification_unavailable' });
  assert.deepEqual(metrics, [
    { name: 'code_changes_no_verifier', kind: 'counter', value: 1, labels: { artifactClass: 'source_code' } },
    { name: 'pending_auth_age_ms', kind: 'histogram', value: 1200, labels: { browserMode: 'managed' } },
  ]);
});

test('opaque identifiers are hashed and every free-form or credential-shaped label fails closed', () => {
  const event = sanitizeLifecycleEvent({
    type: 'browser.control_transferred',
    interactionId: 'token=interaction-secret', contextId: 'https://secret.test/path?password=hunter2',
    pageId: '<input value="otp-secret">', leaseGeneration: 'cookie=session-secret',
    oldOwner: 'user password=secret', newOwner: 'agent', reason: 'password=secret', latencyMs: 12,
    tool: 'run_shell password=secret', source: 'https://secret.test/private',
  });
  assert.match(event.interactionId, /^[a-f0-9]{64}$/);
  assert.match(event.contextId, /^[a-f0-9]{64}$/);
  assert.match(event.pageId, /^[a-f0-9]{64}$/);
  assert.match(event.leaseGeneration, /^[a-f0-9]{64}$/);
  assert.equal(event.oldOwner, '');
  assert.equal(event.newOwner, 'agent');
  assert.equal(event.reason, 'unknown');
  assert.doesNotMatch(JSON.stringify(event), /secret|password|token=|cookie|input|https?:/i);

  const events = []; const metrics = [];
  const telemetry = createPrivacySafeLifecycleTelemetry({ onEvent: (value) => events.push(value),
    onMetric: (value) => metrics.push(value) });
  telemetry.emit({ type: 'interaction.requested', interactionId: 'i1', goalId: 'g1', attemptNo: 1,
    tool: 'run_shell --password secret', kind: 'external_auth', source: 'token=secret', completionMode: 'made-up' });
  telemetry.increment('auth_retry_count', 1, { browserMode: 'managed password=secret', source: 'https://secret.test' });
  assert.equal(events[0].tool, '');
  assert.equal(events[0].source, 'unknown');
  assert.equal(events[0].completionMode, '');
  assert.deepEqual(metrics[0].labels, {});
  assert.doesNotMatch(JSON.stringify({ events, metrics }), /password|secret|run_shell|https?:/i);
});

test('verification check identifiers are opaque digests rather than free-form labels', () => {
  const event = sanitizeLifecycleEvent({
    type: 'verification.applicability',
    artifactClasses: ['source_code'],
    policy: 'artifact_manifest_v1',
    requiredChecks: ['npm:test', 'password=must-not-leak'],
    excludedScratchCount: 0,
  });
  assert.equal(event.requiredChecks.length, 2);
  assert.ok(event.requiredChecks.every((value) => /^[a-f0-9]{64}$/.test(value)));
  assert.doesNotMatch(JSON.stringify(event), /npm|password|leak/i);
});

test('production composition shares the privacy-safe sink with broker, resolver, and runtime goal API', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const resolverBlock = source.match(/const runtimeExternalAuthResolver = new ExternalAuthResolver\(\{([\s\S]*?)\n\}\);/)?.[1] || '';
  const apiBlock = source.match(/const runtimeGoalApi = createRuntimeGoalApi\(\{([\s\S]*?)\n\}\);/)?.[1] || '';
  assert.match(resolverBlock, /telemetry:\s*managedBrowserLifecycleTelemetry/);
  assert.match(apiBlock, /telemetry:\s*managedBrowserLifecycleTelemetry/);
  const projectionBlock = source.match(/async function _refreshRuntimeGoalProjectionForSession[\s\S]*?\nconst runtimeGoalApi/)?.[0] || '';
  assert.match(projectionBlock, /ui_api_state_divergence/);
  assert.match(projectionBlock, /type:\s*'outcome\.projected'/);
});
