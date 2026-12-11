'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resumeTelemetryEvents } = require('../lib/resume-telemetry');

test('transition telemetry answers first-byte, prompt, wait, ready, and watchdog questions', () => {
  assert.deepEqual(resumeTelemetryEvents('resume-transition', {
    provider: 'claude-code', from: 'spawning', to: 'loading', reason: 'PTY_BYTES', firstByteMs: 42,
  }).map((event) => event.name), ['ctm_resume_transition', 'ctm_resume_time_to_first_byte']);
  assert.deepEqual(resumeTelemetryEvents('resume-transition', {
    provider: 'claude-code', from: 'loading', to: 'awaiting_user', reason: 'BLOCKING_PROMPT',
    promptKind: 'choice', elapsedMs: 1779,
  }).map((event) => event.name), ['ctm_resume_transition', 'ctm_resume_time_to_prompt']);
  assert.deepEqual(resumeTelemetryEvents('resume-transition', {
    provider: 'claude-code', from: 'awaiting_user', to: 'loading', reason: 'PROMPT_ANSWERED',
    promptKind: 'choice', awaitingUserMs: 600_000,
  }).map((event) => event.name), ['ctm_resume_transition', 'ctm_resume_awaiting_user']);
  assert.deepEqual(resumeTelemetryEvents('resume-transition', {
    provider: 'claude-code', from: 'loading', to: 'ready', reason: 'READY_SCREEN', elapsedMs: 2200,
  }).map((event) => event.name), ['ctm_resume_transition', 'ctm_resume_time_to_ready']);
  assert.deepEqual(resumeTelemetryEvents('resume-transition', {
    provider: 'claude-code', from: 'loading', to: 'blocked', reason: 'QUIET_DEADLINE',
    failureReason: 'quiet_before_composer',
  }).map((event) => event.name), ['ctm_resume_transition', 'ctm_resume_watchdog_block']);
});

test('loading -> streaming (RENDERED_FRAME) emits ctm_resume_time_to_stream', () => {
  assert.deepEqual(resumeTelemetryEvents('resume-transition', {
    provider: 'claude-code', from: 'loading', to: 'streaming', reason: 'RENDERED_FRAME', elapsedMs: 850,
  }).map((event) => event.name), ['ctm_resume_transition', 'ctm_resume_time_to_stream']);
  const streamEvent = resumeTelemetryEvents('resume-transition', {
    provider: 'claude-code', from: 'spawning', to: 'streaming', reason: 'RENDERED_FRAME', elapsedMs: 300,
  }).find((event) => event.name === 'ctm_resume_time_to_stream');
  assert.equal(streamEvent.properties.duration_ms, 300);
  // Unrelated transitions into 'streaming' (there are none today) or a different reason must not
  // also fire it.
  assert.deepEqual(resumeTelemetryEvents('resume-transition', {
    provider: 'claude-code', from: 'loading', to: 'ready', reason: 'READY_SCREEN', elapsedMs: 2200,
  }).map((event) => event.name), ['ctm_resume_transition', 'ctm_resume_time_to_ready']);
});

// Watchdog downgrade telemetry — reuses ctm_resume_watchdog_block with killed:false so the
// dashboards keep one shared reason taxonomy across the kill and mark-only paths.
test('resume-stalled emits ctm_resume_watchdog_block with killed:false', () => {
  const events = resumeTelemetryEvents('resume-stalled', {
    provider: 'codex', code: 'quiet_before_composer',
  });
  assert.deepEqual(events, [{
    name: 'ctm_resume_watchdog_block',
    properties: { provider: 'codex', reason: 'quiet_before_composer', killed: false },
  }]);
});

test('metric properties are low-cardinality and never expose session evidence', () => {
  const events = resumeTelemetryEvents('resume-transition', {
    provider: 'private-provider-id',
    from: 'private-phase',
    to: 'awaiting_user',
    reason: 'private-reason',
    promptKind: 'private-kind',
    sessionId: 'secret-session',
    promptFingerprint: 'secret-fingerprint',
    viewportSample: 'secret-output',
  });
  assert.equal(events[0].properties.provider, 'unknown');
  assert.equal(events[0].properties.from, 'unknown');
  assert.equal(events[1].properties.prompt_kind, 'unknown');
  for (const event of events) {
    assert.equal(JSON.stringify(event).includes('secret'), false);
  }
});

test('stale drops and prompt rejections use allowlisted labels', () => {
  assert.deepEqual(resumeTelemetryEvents('resume-stale-event', { source: 'PTY_EXIT' }), [{
    name: 'ctm_resume_stale_event', properties: { source: 'PTY_EXIT' },
  }]);
  assert.deepEqual(resumeTelemetryEvents('resume-prompt-rejected', {
    reason: 'stale_prompt', channel: 'navigation',
  }), [{
    name: 'ctm_resume_prompt_submit_rejected',
    properties: { reason: 'stale_prompt', channel: 'navigation' },
  }]);
  assert.equal(
    resumeTelemetryEvents('resume-prompt-rejected', { reason: 'secret-id' })[0].properties.reason,
    'unknown',
  );
});

// The new epoch-vs-generation staleness source must pass through STALE_SOURCES
// verbatim, not collapse to 'unknown' — proving the STALE_SOURCES addition actually took effect.
test('viewport-classifier-epoch-superseded is an allowlisted stale source, not collapsed to unknown', () => {
  assert.deepEqual(
    resumeTelemetryEvents('resume-stale-event', { source: 'viewport-classifier-epoch-superseded' }),
    [{
      name: 'ctm_resume_stale_event',
      properties: { source: 'viewport-classifier-epoch-superseded' },
    }],
  );
});
