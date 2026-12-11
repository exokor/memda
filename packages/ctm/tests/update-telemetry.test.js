'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  clientUpdateTelemetryEvent,
  errorKind,
  sanitizePayload,
  trackUpdateTelemetry,
} = require('../lib/update-telemetry');

test('sanitizePayload keeps only bounded update telemetry fields', () => {
  assert.deepStrictEqual(
    sanitizePayload({
      source: 'Startup',
      surface: 'Wizard',
      action: 'apply',
      result: 'available',
      currentVersion: 'v0.9.11',
      latestVersion: '9.9.10-beta.1',
      updateAvailable: true,
      secret: 'fake-secret-should-not-leak',
    }),
    {
      source: 'startup',
      surface: 'wizard',
      action: 'apply',
      result: 'available',
      current_version: '0.9.11',
      latest_version: '9.9.10-beta.1',
      update_available: true,
    },
  );
});

test('sanitizePayload preserves update-specific API sources and failure actions', () => {
  assert.deepStrictEqual(
    sanitizePayload({
      source: 'api_refresh',
      surface: 'api_stale',
      action: 'apply_failed',
      currentVersion: '0.9.11',
      latestVersion: '0.9.12',
    }),
    {
      source: 'api_refresh',
      surface: 'api_stale',
      action: 'apply_failed',
      current_version: '0.9.11',
      latest_version: '0.9.12',
    },
  );
});

test('clientUpdateTelemetryEvent normalizes wizard prompt and action events', () => {
  assert.deepStrictEqual(
    clientUpdateTelemetryEvent({
      event: 'prompt_shown',
      surface: 'wizard',
      currentVersion: '0.9.11',
      latestVersion: '9.9.10',
    }),
    {
      event: 'ui_prompt_shown',
      details: {
        surface: 'wizard',
        current_version: '0.9.11',
        latest_version: '9.9.10',
      },
    },
  );

  assert.deepStrictEqual(
    clientUpdateTelemetryEvent({
      event: 'action',
      action: 'later',
      surface: 'wizard',
      currentVersion: '0.9.11',
      latestVersion: '9.9.10',
    }),
    {
      event: 'ui_action',
      details: {
        surface: 'wizard',
        action: 'later',
        current_version: '0.9.11',
        latest_version: '9.9.10',
      },
    },
  );
});

test('clientUpdateTelemetryEvent rejects unknown client events', () => {
  assert.equal(clientUpdateTelemetryEvent({ event: 'debug_dump', secret: 'abc' }), null);
});

test('trackUpdateTelemetry emits namespaced events with sanitized payloads', () => {
  const calls = [];
  const telemetry = {
    track(name, payload) {
      calls.push({ name, payload });
    },
  };

  assert.equal(trackUpdateTelemetry(telemetry, 'apply_started', {
    source: 'api',
    currentVersion: '0.9.11',
    latestVersion: '9.9.10',
    error: new Error('fake secret should not appear'),
  }), true);

  assert.deepStrictEqual(calls, [{
    name: 'ctm_update_apply_started',
    payload: {
      source: 'api',
      current_version: '0.9.11',
      latest_version: '9.9.10',
      error_kind: 'error',
    },
  }]);
});

test('errorKind classifies update failures without preserving raw messages', () => {
  assert.equal(errorKind(new Error('The operation timed out')), 'timeout');
  assert.equal(errorKind(new Error('npm registry returned 503')), 'registry_server_error');
  assert.equal(errorKind(new Error('spawn npx ENOENT')), 'spawn_error');
});
