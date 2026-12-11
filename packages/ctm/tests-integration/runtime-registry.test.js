'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const registry = require('../lib/runtime-registry');
const tempDb = require('../tests/helpers/temp-db');

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runtime-registry-'));
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  return dir;
}

function closeTempDb(dir) {
  try { db.closeDb(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

test('runtime registry records canonical Portkey-backed route descriptors', () => {
  const dir = initTempDb();
  try {
    const result = registry.recordRuntimeRouteResolved(db, {
      ctmSessionId: 'ctm-route',
      agentSessionId: 'agent-route',
      turnId: 'turn-route',
      adapter: 'memda',
      requestedModel: 'auto',
      resolvedModel: 'claude-opus-4-7@default',
      provider: 'anthropic',
      providerId: 'anthropic-via-portkey',
      routeSource: 'session_override',
      metadata: { baseUrl: 'https://api.portkey.ai/v1' },
      createdAtMs: 1000,
    });

    assert.equal(result.descriptor.connectionLayer, 'portkey');
    assert.equal(result.descriptor.providerFamily, 'anthropic');
    assert.equal(result.descriptor.supportsImages, true);
    assert.equal(result.descriptor.supportsMcp, true);

    const projection = registry.latestRegistryProjection(db, 'ctm-route', { turnId: 'turn-route' });
    assert.equal(projection.route.connection_layer, 'portkey');
    assert.equal(projection.route.provider_family, 'anthropic');
    assert.equal(projection.route.supports_images, true);
  } finally {
    closeTempDb(dir);
  }
});

test('runtime registry uses explicit capability metadata before fallback heuristics', () => {
  const descriptor = registry.buildRuntimeRouteDescriptor({
    ctmSessionId: 'ctm-kimi',
    requestedModel: 'kimi-k2.6',
    resolvedModel: 'kimi-k2.6',
    provider: 'moonshot',
    supportsImages: false,
    supportsTools: true,
  });

  assert.equal(descriptor.providerFamily, 'moonshot');
  assert.equal(descriptor.supportsImages, false);
  assert.equal(descriptor.supportsTools, true);
});

test('runtime registry classifies GLM routes as Z.AI', () => {
  const descriptor = registry.buildRuntimeRouteDescriptor({
    ctmSessionId: 'ctm-opencode',
    adapter: 'opencode',
    requestedModel: 'zai/glm-5.2',
    resolvedModel: 'zai/glm-5.2',
  });

  assert.equal(descriptor.provider, 'zai');
  assert.equal(descriptor.providerFamily, 'zai');
  assert.equal(descriptor.supportsImages, true);
  assert.equal(descriptor.supportsTools, true);
});

test('runtime registry classifies jev routes as the decide-only TypeSafe family', () => {
  const descriptor = registry.buildRuntimeRouteDescriptor({
    ctmSessionId: 'ctm-typesafe',
    adapter: 'opencode',
    requestedModel: 'typesafe/jev-latest',
    resolvedModel: 'typesafe/jev-latest',
  });

  assert.equal(descriptor.providerFamily, 'typesafe');
  assert.equal(descriptor.supportsTools, false);
});

test('runtime registry telemetry does not persist MCP names or error messages', () => {
  const dir = initTempDb();
  try {
    registry.recordRuntimeRegistryStatus(db, {
      ctmSessionId: 'ctm-registry',
      adapter: 'codex',
      component: 'mcp',
      name: 'memda',
      status: 'unavailable',
      message: 'connect ECONNREFUSED 127.0.0.1:3457',
      createdAtMs: 2000,
    });

    const projection = registry.latestRegistryProjection(db, 'ctm-registry');
    assert.equal(projection.registry_statuses.length, 1);
    assert.equal(projection.registry_statuses[0].component, '');
    assert.equal(projection.registry_statuses[0].name, '');
    assert.equal(projection.registry_statuses[0].status, '');
    assert.doesNotMatch(JSON.stringify(db.listRuntimeEvents('ctm-registry')), /memda|ECONNREFUSED|3457/);
  } finally {
    closeTempDb(dir);
  }
});
