'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const db = require('../db');
const tempDb = require('../tests/helpers/temp-db');

// Regression coverage: before the schema module, `memdaSessionId` (capital E,
// emitted by both the server re-drive serializer and the browser) was never
// aliased to `memdaSessionId`, so every claim with a non-empty
// memda_session_id returned permission_intent_mismatch. Separately, the
// comparator only matched turnId against row.turn_id, never
// row.provider_turn_id, even though the browser may legitimately send the
// provider turn id.

// NOTE: db.js's domain-split sibling-handle cache (_domainHandles, keyed by
// domain name only) is not invalidated across repeated db.initDb() calls in
// the same process, so two fixture() calls in this file share the SAME
// underlying telemetry.db handle even though each points initDb() at a fresh
// tmp dir. That's a pre-existing test-isolation gotcha unrelated to this change —
// give every claimMemdaPermissionResolution() call in this file its own
// resolutionId so a real UNIQUE(resolution_id) collision across fixtures
// can't masquerade as a comparator bug.
function fixture({ turnId = `turn-${randomUUID()}`, providerTurnId = '' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-permission-claim-'));
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  const suffix = randomUUID();
  const requestId = `request-${suffix}`;
  const canonical = {
    permissionContextId: `context-${suffix}`, ctmSessionId: 'ctm-1', memdaSessionId: `session-${suffix}`,
    turnId, toolCallId: `call-${suffix}`, actionHash: 'a'.repeat(64), planHash: 'b'.repeat(64),
    intentHash: suffix.replaceAll('-', '').padEnd(64, 'c'), intentRevision: 1,
  };
  db.addApprovalDecision({
    sessionId: 'ctm-1', toolName: 'run_shell', commandSummary: 'echo ok', decision: 'escalated',
    memdaRequestId: requestId, permissionSchemaVersion: 2,
    approvalOptions: ['allow_once', 'deny'],
    ...canonical,
    turnId,
    providerTurnId: providerTurnId || turnId,
  });
  return { dir, canonical, requestId };
}

test('claim succeeds with legacy alias keys (memdaSessionId / revision)', () => {
  const { dir, canonical, requestId } = fixture();
  try {
    const legacyExpected = {
      permissionContextId: canonical.permissionContextId,
      ctmSessionId: canonical.ctmSessionId,
      memdaSessionId: canonical.memdaSessionId, // legacy alias, capital E
      turnId: canonical.turnId,
      toolCallId: canonical.toolCallId,
      actionHash: canonical.actionHash,
      planHash: canonical.planHash,
      intentHash: canonical.intentHash,
      revision: canonical.intentRevision, // legacy alias
    };
    const claimed = db.claimMemdaPermissionResolution({
      requestId, expected: legacyExpected, resolutionId: 'resolution-ac0a', decision: 'allow', mode: 'once',
    });
    assert.equal(claimed.code, 'permission_claimed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The CTM_PERMISSION_INTENT_ALIASES=0 (flag OFF) behavior of
// normalizeExpectedIntent is covered directly in
// tests/permission-intent-schema.test.js. Exercising the flag through db.js
// here would require reloading the db.js module (which caches the schema
// module's exports at require time and shares process-global state across
// db.initDb() instances), which is exactly the kind of module-cache
// surgery CLAUDE.md's test rules warn against — so this file sticks to
// db.js's default (flag ON) behavior, which is what production runs with.

test('claim succeeds when expected.turnId matches provider_turn_id, not turn_id', () => {
  const ctmTurnId = `turn-ctm-${randomUUID()}`;
  const providerTurnId = `turn-provider-${randomUUID()}`;
  const { dir, canonical, requestId } = fixture({ turnId: ctmTurnId, providerTurnId });
  try {
    assert.notEqual(providerTurnId, ctmTurnId);
    const expected = { ...canonical, turnId: providerTurnId };
    const claimed = db.claimMemdaPermissionResolution({
      requestId, expected, resolutionId: 'resolution-ac0c-match', decision: 'allow', mode: 'once',
    });
    assert.equal(claimed.code, 'permission_claimed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('claim still fails when turnId matches neither turn_id nor provider_turn_id', () => {
  const { dir, canonical, requestId } = fixture();
  try {
    const expected = { ...canonical, turnId: 'some-unrelated-turn' };
    const result = db.claimMemdaPermissionResolution({
      requestId, expected, resolutionId: 'resolution-ac0c-nomatch', decision: 'allow', mode: 'once',
    });
    assert.equal(result.code, 'permission_intent_mismatch');
    assert.equal(result.field, 'turnId');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('claim after expiry returns a typed 409-mapped code', () => {
  const { dir, canonical, requestId } = fixture();
  try {
    const expired = db.expireOpenMemdaPermissions({
      sessionId: canonical.ctmSessionId, turnId: canonical.turnId, terminalReason: 'turn_ended',
    });
    assert.equal(expired.ok, true);
    assert.equal(expired.changes, 1);
    const result = db.claimMemdaPermissionResolution({
      requestId, expected: canonical, resolutionId: 'resolution-ac0-expired', decision: 'allow', mode: 'once',
    });
    // The row is now decision='expired', not 'escalated' — the schema-version
    // gate passes (still v2) but the CAS WHERE clause (decision='escalated')
    // never matches, so the update affects 0 rows -> permission_claim_lost.
    // This is the typed, non-500 code the API layer maps to HTTP 409.
    assert.equal(result.code, 'permission_claim_lost');
    assert.equal(result.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
