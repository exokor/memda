'use strict';

// classifyGatewayState — a pure function over a gateway's
// enabled flag, key_scope, needs_data_plane_url flag and integration rows.
// One fixture per enum value; evaluated in the exact order the precedence
// below specifies (disabled wins over everything, unchecked before any
// scope/error classification, etc).

const test = require('node:test');
const assert = require('node:assert/strict');

// test-reach: require the declaring module, not the http/model-admin barrel that re-exports it
// (model-admin.js:33 destructures classifyGatewayState from ./model-gateways and re-exports it at :2564).
const { classifyGatewayState } = require('../http/model-gateways');

const NOW = new Date('2026-09-17T12:00:00.000Z');

test('disabled: !enabled wins over everything else', () => {
  assert.equal(classifyGatewayState({
    enabled: false,
    keyScope: { checked_at: '2026-09-17T11:00:00.000Z' },
    needsDataPlaneUrl: true,
    integrations: [],
    now: NOW,
  }), 'disabled');
});

test('unchecked: no keyScope.checked_at', () => {
  assert.equal(classifyGatewayState({
    enabled: true,
    keyScope: {},
    needsDataPlaneUrl: false,
    integrations: [],
    now: NOW,
  }), 'unchecked');
});

test('needs_data_plane_url', () => {
  assert.equal(classifyGatewayState({
    enabled: true,
    keyScope: { checked_at: '2026-09-17T11:00:00.000Z' },
    needsDataPlaneUrl: true,
    integrations: [],
    now: NOW,
  }), 'needs_data_plane_url');
});

test('credential_rejected: 401/403, code not AB03/033, both list flags false', () => {
  assert.equal(classifyGatewayState({
    enabled: true,
    keyScope: {
      checked_at: '2026-09-17T11:00:00.000Z',
      can_list_providers: false,
      can_list_catalog: false,
      last_error: { plane: 'control', status: 401, code: '', message: 'unauthorized', at: '2026-09-17T11:00:00.000Z' },
    },
    needsDataPlaneUrl: false,
    integrations: [],
    now: NOW,
  }), 'credential_rejected');
});

test('unreachable: last_error.plane is data with a null (transport) status', () => {
  assert.equal(classifyGatewayState({
    enabled: true,
    keyScope: {
      checked_at: '2026-09-17T11:00:00.000Z',
      can_list_providers: true,
      can_list_catalog: false,
      last_error: { plane: 'data', status: null, code: 'transport', message: 'ECONNREFUSED', at: '2026-09-17T11:00:00.000Z' },
    },
    needsDataPlaneUrl: false,
    integrations: [],
    now: NOW,
  }), 'unreachable');
});

test('scope_limited: can_list_providers false, no recent integration success', () => {
  assert.equal(classifyGatewayState({
    enabled: true,
    keyScope: {
      checked_at: '2026-09-17T11:00:00.000Z',
      can_list_providers: false,
      can_list_catalog: true,
    },
    needsDataPlaneUrl: false,
    integrations: [{ last_success_at: '2026-09-10T00:00:00.000Z', gateway_model_count: 3 }],
    now: NOW,
  }), 'scope_limited');
});

test('no_models: integrations exist, none succeeded within 24h, no last_error', () => {
  assert.equal(classifyGatewayState({
    enabled: true,
    keyScope: {
      checked_at: '2026-09-17T11:00:00.000Z',
      can_list_providers: true,
      can_list_catalog: true,
    },
    needsDataPlaneUrl: false,
    integrations: [{ last_success_at: '', gateway_model_count: 0 }],
    now: NOW,
  }), 'no_models');
});

test('connected: an integration succeeded within 24h', () => {
  assert.equal(classifyGatewayState({
    enabled: true,
    keyScope: {
      checked_at: '2026-09-17T11:00:00.000Z',
      can_list_providers: true,
      can_list_catalog: true,
    },
    needsDataPlaneUrl: false,
    integrations: [{ last_success_at: '2026-09-17T11:00:00.000Z', gateway_model_count: 5 }],
    now: NOW,
  }), 'connected');
});

test('connected wins over scope_limited: AB03 discovery block + a recent integration success', () => {
  assert.equal(classifyGatewayState({
    enabled: true,
    keyScope: {
      checked_at: '2026-09-17T11:00:00.000Z',
      can_list_providers: false,
      can_list_catalog: true,
      code: 'AB03',
      last_error: { plane: 'control', status: 403, code: 'AB03', message: 'discovery scope blocked', at: '2026-09-17T11:00:00.000Z' },
    },
    needsDataPlaneUrl: false,
    integrations: [{ last_success_at: '2026-09-17T11:00:00.000Z', gateway_model_count: 2 }],
    now: NOW,
  }), 'connected');
});

test('disabled + needs_data_plane_url: disabled still wins', () => {
  assert.equal(classifyGatewayState({
    enabled: false,
    keyScope: {},
    needsDataPlaneUrl: true,
    integrations: [],
    now: NOW,
  }), 'disabled');
});
