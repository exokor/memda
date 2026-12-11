'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  handleLegacyPurgeMigrationExecute,
  handleLegacyPurgeMigrationPreflight,
  handleLegacyPurgeMigrationStatus,
  handlePromptPurgeDelete,
  handlePromptPurgePreflight,
  handlePromptPurgeReadiness,
} = require('../lib/prompt-purge-http');

function response() {
  return {
    status: 0, headers: {}, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || {}; },
    end(body = '') { this.body = String(body || ''); },
  };
}

test('purge preflight returns an opaque intent, aggregate impact, ETag, and no-store', async () => {
  const res = response();
  await handlePromptPurgePreflight({ headers: {} }, res, {
    preflight: async () => ({
      intentId: 'opaque', generationEtag: '"generation"', expiresAt: 10,
      impact: { versions: 2, responses: 3 }, capability: { ready: true },
    }),
  }, { conversationSessionId: 's', sourceMessageId: 'm' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.ETag, '"generation"');
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.deepEqual(JSON.parse(res.body).impact, { versions: 2, responses: 3 });
  assert.doesNotMatch(res.body, /sourceMessageId|conversationSessionId/);
});

test('readiness is side-effect free and returns only capability reasons and aggregate impact', async () => {
  const res = response();
  await handlePromptPurgeReadiness({ headers: {} }, res, {
    readiness: async () => ({
      ready: false,
      reasons: ['backup_versions_unverified'],
      impact: { versions: 2 },
    }),
  }, { conversationSessionId: 'private-session', sourceMessageId: 'private-source' });
  assert.equal(res.status, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.deepEqual(JSON.parse(res.body), {
    ready: false,
    reasons: ['backup_versions_unverified'],
    impact: { versions: 2 },
  });
  assert.doesNotMatch(res.body, /private-session|private-source/);
});

test('DELETE rejects bodies and missing concurrency/idempotency headers', async () => {
  const withBody = response();
  await handlePromptPurgeDelete({ headers: { 'content-length': '2' } }, withBody, {}, {});
  assert.equal(withBody.status, 400);
  assert.equal(JSON.parse(withBody.body).code, 'delete_body_not_allowed');

  const missing = response();
  await handlePromptPurgeDelete({ headers: {} }, missing, {}, {});
  assert.equal(missing.status, 400);
  assert.equal(JSON.parse(missing.body).code, 'purge_headers_required');
});

test('verified DELETE is 204 and errors expose only non-sensitive remediation codes', async () => {
  const headers = {
    'if-match': '"generation"',
    'idempotency-key': 'retry-safe',
    'x-ctm-purge-intent': 'opaque',
  };
  const done = response();
  await handlePromptPurgeDelete({ headers }, done, { execute: async () => ({ complete: true }) }, {});
  assert.equal(done.status, 204);
  assert.equal(done.body, '');

  const blocked = response();
  await handlePromptPurgeDelete({ headers }, blocked, {
    execute: async () => { throw Object.assign(new Error('secret prompt'), {
      code: 'hard_delete_unavailable', status: 503, remediation: ['backup_versions_unverified'],
    }); },
  }, {});
  assert.equal(blocked.status, 503);
  assert.deepEqual(JSON.parse(blocked.body).remediation, ['backup_versions_unverified']);
  assert.doesNotMatch(blocked.body, /secret prompt/);
});

test('legacy migration exposes aggregate status and requires an explicit opaque confirmation intent', async () => {
  const coordinator = {
    legacyMigrationStatus: async () => ({ absent: false, ready: true, impact: { families: 2 } }),
    legacyMigrationPreflight: async () => ({ intent: 'opaque-migration', impact: { families: 2 }, expiresAt: 10 }),
    executeLegacyMigration: async ({ intent }) => ({ complete: intent === 'opaque-migration', completed: 2 }),
  };
  const status = response();
  await handleLegacyPurgeMigrationStatus({ headers: {} }, status, coordinator);
  assert.deepEqual(JSON.parse(status.body).impact, { families: 2 });

  const preflight = response();
  await handleLegacyPurgeMigrationPreflight({ headers: {} }, preflight, coordinator);
  assert.equal(JSON.parse(preflight.body).intent, 'opaque-migration');

  const missing = response();
  await handleLegacyPurgeMigrationExecute({ headers: {} }, missing, coordinator);
  assert.equal(missing.status, 400);
  assert.equal(JSON.parse(missing.body).code, 'legacy_migration_intent_required');

  const executed = response();
  await handleLegacyPurgeMigrationExecute({
    headers: { 'x-ctm-legacy-purge-intent': 'opaque-migration' },
  }, executed, coordinator);
  assert.equal(JSON.parse(executed.body).complete, true);
});
