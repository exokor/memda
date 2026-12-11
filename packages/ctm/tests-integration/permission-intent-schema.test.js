'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const {
  PERMISSION_INTENT_COLUMNS,
  PERMISSION_INTENT_ALIASES,
  normalizeExpectedIntent,
  buildExpectedFromRow,
  buildWireExpectedFromRow,
} = require('../lib/permission-intent-schema');
const { EXPECTED_FIELDS: WIRE_EXPECTED_FIELDS, comparePermissionIntentExpected, createPermissionIntent } = require('@memda/shared/permission-intent');
const db = require('../db');
const tempDb = require('../tests/helpers/temp-db');

const DB_JS_PATH = path.join(__dirname, '..', 'db.js');
const MEMDA_SESSION_JS_PATH = path.join(__dirname, '..', 'public', 'js', 'memda-session.js');

function extractClientExpectedLiteralKeys(source) {
  // Matches the `expected: { ... }` object literal built in
  // permissionReplyIdentity() — the browser-side producer of the intent
  // identity sent on a permission reply. Deliberately non-greedy up to the
  // first `}` so a future multi-line/nested edit still fails loudly (the
  // "found a non-empty literal" assertion below) rather than matching past it
  // silently.
  const match = source.match(/expected:\s*\{([^}]*)\}/);
  if (!match) return [];
  return Array.from(match[1].matchAll(/(\w+)\s*:/g)).map((m) => m[1]);
}

test('wire authority, client literal, and wire builder agree on the WIRE key set', () => {
  // packages/shared/permission-intent.js's EXPECTED_FIELDS is the wire authority — it
  // is required by packages/agent/coding/permission-service.js in the SEPARATE Memda
  // OS process and is not modified by this change. The client `expected:{...}`
  // literal and the server's buildWireExpectedFromRow both feed the SAME
  // object into resolveMemdaPermissionV2's HTTP body to Memda's
  // /api/memda/permissions/:id/reply, so their keys must match the wire
  // authority EXACTLY — no aliasing at this boundary.
  const wireKeys = [...WIRE_EXPECTED_FIELDS].sort();

  const clientSource = fs.readFileSync(MEMDA_SESSION_JS_PATH, 'utf8');
  const clientKeys = extractClientExpectedLiteralKeys(clientSource);
  assert.ok(clientKeys.length > 0,
    'expected to find a non-empty `expected:{...}` literal in memda-session.js — ' +
    'if this fails, the literal moved/was renamed and this test must be updated to find it again');
  assert.deepEqual([...clientKeys].sort(), wireKeys,
    'browser expected:{} literal keys must match packages/shared/permission-intent.js EXPECTED_FIELDS exactly (wire boundary, no aliasing)');

  const wireBuilderKeys = Object.keys(buildWireExpectedFromRow({})).sort();
  assert.deepEqual(wireBuilderKeys, wireKeys,
    'buildWireExpectedFromRow keys must match packages/shared/permission-intent.js EXPECTED_FIELDS exactly');
});

test('every durable wire key maps onto DB state while toolCallId stays live-only', () => {
  const wireKeys = [...WIRE_EXPECTED_FIELDS];
  const canonicalKeys = Object.keys(PERMISSION_INTENT_COLUMNS).sort();

  const reachedCanonical = new Set();
  for (const wireKey of wireKeys) {
    if (wireKey === 'toolCallId') continue;
    const canonical = PERMISSION_INTENT_ALIASES[wireKey] || wireKey;
    assert.ok(canonicalKeys.includes(canonical),
      `wire key '${wireKey}' maps to '${canonical}', which is not a PERMISSION_INTENT_COLUMNS key`);
    reachedCanonical.add(canonical);
  }
  assert.deepEqual([...reachedCanonical].sort(), canonicalKeys,
    'every PERMISSION_INTENT_COLUMNS key must be reachable from some wire key (directly or via PERMISSION_INTENT_ALIASES) — ' +
    'an unreached canonical key means a wire field silently never populates it');
  assert.equal(canonicalKeys.includes('toolCallId'), false);
});

test('db.js comparator sources PERMISSION_INTENT_COLUMNS from the schema module (no duplicate literal)', () => {
  // db.js must source PERMISSION_INTENT_COLUMNS from the schema module and
  // must not carry its own duplicate literal — a schema module existing
  // without db.js importing it would be a silent no-op fix.
  const dbSource = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(DB_JS_PATH));
  assert.match(dbSource, /require\(['"]\.\/lib\/permission-intent-schema['"]\)/,
    'db.js must import the shared permission-intent-schema module');
  assert.doesNotMatch(dbSource, /const PERMISSION_INTENT_COLUMNS\s*=\s*Object\.freeze/,
    'db.js must not redeclare its own PERMISSION_INTENT_COLUMNS literal');
  assert.match(dbSource, /_permissionIntentMismatch/,
    'db.js must still contain the comparator that consumes PERMISSION_INTENT_COLUMNS');
});

test('normalizeExpectedIntent applies legacy aliases onto canonical keys', () => {
  const normalized = normalizeExpectedIntent({
    memdaSessionId: 'memda-1',
    revision: 3,
    turnId: 'turn-1',
  });
  assert.equal(normalized.memdaSessionId, 'memda-1');
  assert.equal(normalized.intentRevision, 3);
  assert.equal(normalized.turnId, 'turn-1');
  assert.equal('memdaSessionId' in normalized, 'memdaSessionId' === 'memdaSessionId');
  assert.equal('revision' in normalized, false);
});

test('normalizeExpectedIntent prefers an already-canonical key over its alias', () => {
  const normalized = normalizeExpectedIntent({
    memdaSessionId: 'canonical-wins',
    ...('memdaSessionId' !== 'memdaSessionId' ? { memdaSessionId: 'alias-loses' } : {}),
    intentRevision: 7,
    revision: 3,
  });
  assert.equal(normalized.memdaSessionId, 'canonical-wins');
  assert.equal(normalized.intentRevision, 7);
});

test('normalizeExpectedIntent drops unknown keys', () => {
  const normalized = normalizeExpectedIntent({ turnId: 't1', bogusField: 'x' });
  assert.equal('bogusField' in normalized, false);
  assert.equal(normalized.turnId, 't1');
});

test('normalizeExpectedIntent does not apply aliases when CTM_PERMISSION_INTENT_ALIASES=0', async (t) => {
  const previous = process.env.CTM_PERMISSION_INTENT_ALIASES;
  process.env.CTM_PERMISSION_INTENT_ALIASES = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.CTM_PERMISSION_INTENT_ALIASES;
    else process.env.CTM_PERMISSION_INTENT_ALIASES = previous;
  });
  // The flag is read at module load time (`const ALIASES_ON = ...`), so this
  // test only documents intended behavior of a fresh require in a process
  // that had the flag set before load; re-requiring the already-cached module
  // here would not reflect the env change. Verify the flag wiring exists
  // instead of re-deriving the module.
  delete require.cache[require.resolve('../lib/permission-intent-schema')];
  const fresh = require('../lib/permission-intent-schema');
  const normalized = fresh.normalizeExpectedIntent({ memdaSessionId: 'memda-1', revision: 3 });
  assert.equal('memdaSessionId' in normalized, 'memdaSessionId' === 'memdaSessionId');
  assert.equal('intentRevision' in normalized, false);
  assert.equal('revision' in normalized, false);
  delete require.cache[require.resolve('../lib/permission-intent-schema')];
});

test('buildExpectedFromRow builds the DB-canonical shape straight from an approval_decisions row', () => {
  const built = buildExpectedFromRow({
    permission_context_id: 'ctx-1',
    session_id: 'sess-1',
    memda_session_id: 'memda-1',
    turn_id: 'turn-1',
    tool_call_id: 'call-1',
    action_hash: 'a'.repeat(64),
    plan_hash: 'b'.repeat(64),
    intent_hash: 'c'.repeat(64),
    intent_revision: '2',
  });
  assert.deepEqual(Object.keys(built).sort(), Object.keys(PERMISSION_INTENT_COLUMNS).sort());
  assert.equal(built.memdaSessionId, 'memda-1');
  assert.equal(built.intentRevision, 2);
  assert.equal(typeof built.intentRevision, 'number');
});

test('buildWireExpectedFromRow builds the WIRE shape from durable state plus live tool identity', () => {
  const built = buildWireExpectedFromRow({
    permission_context_id: 'ctx-1',
    session_id: 'sess-1',
    memda_session_id: 'memda-1',
    turn_id: 'turn-1',
    tool_call_id: 'call-1',
    action_hash: 'a'.repeat(64),
    plan_hash: 'b'.repeat(64),
    intent_hash: 'c'.repeat(64),
    intent_revision: '2',
  });
  assert.deepEqual(Object.keys(built).sort(), [...WIRE_EXPECTED_FIELDS].sort());
  assert.equal(built.memdaSessionId, 'memda-1');
  assert.equal(built.revision, 2);
});

// The invariant this guards: ONE `expected` object must
// satisfy BOTH comparators — CTM's DB-column comparator (via
// normalizeExpectedIntent) and Memda's wire comparator
// (comparePermissionIntentExpected from packages/shared/permission-intent.js) — for
// the SAME underlying intent. This feeds a wire-shaped `expected` (as
// produced by buildWireExpectedFromRow / the browser literal) through both
// paths and asserts both accept it.
test('a single wire-shaped expected object satisfies both the CTM DB comparator and the Memda wire comparator', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ctm-permission-schema-e2e-'));
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  try {
    const suffix = randomUUID();
    const now = Date.now();
    const intent = createPermissionIntent({
      requestId: `request-${suffix}`,
      permissionContextId: `context-${suffix}`,
      ctmSessionId: 'ctm-1',
      memdaSessionId: `session-${suffix}`,
      turnId: `turn-${suffix}`,
      toolCallId: `call-${suffix}`,
      tool: 'run_shell',
      actionHash: 'a'.repeat(64),
      planHash: 'b'.repeat(64),
      decisionId: `decision-${suffix}`,
      approvalOptions: ['allow_once', 'deny'],
      createdAtMs: now,
      expiresAtMs: now + 60_000,
      revision: 1,
    });

    // The wire-shaped `expected` object a real client/server-redrive sends —
    // built straight from the intent (mirrors what buildWireExpectedFromRow
    // would produce from the equivalent approval_decisions row).
    const wireExpected = {
      intentHash: intent.intentHash,
      revision: intent.revision,
      permissionContextId: intent.permissionContextId,
      ctmSessionId: intent.ctmSessionId,
      memdaSessionId: intent.memdaSessionId,
      turnId: intent.turnId,
      toolCallId: intent.toolCallId,
      actionHash: intent.actionHash,
      planHash: intent.planHash,
    };

    // 1) Memda's wire comparator accepts it against the equivalent intent.
    const wireResult = comparePermissionIntentExpected(intent, wireExpected);
    assert.equal(wireResult.matches, true, `wire comparator rejected: field=${wireResult.field}`);

    // 2) CTM's DB comparator (via normalizeExpectedIntent + claimMemdaPermissionResolution)
    // accepts the SAME object against the equivalent row.
    const requestId = `request-${suffix}`;
    db.addApprovalDecision({
      sessionId: intent.ctmSessionId, toolName: intent.tool, commandSummary: 'echo ok', decision: 'escalated',
      memdaRequestId: requestId, permissionSchemaVersion: 2,
      approvalOptions: intent.approvalOptions,
      permissionContextId: intent.permissionContextId, ctmSessionId: intent.ctmSessionId,
      memdaSessionId: intent.memdaSessionId, turnId: intent.turnId, toolCallId: intent.toolCallId,
      actionHash: intent.actionHash, planHash: intent.planHash, intentHash: intent.intentHash,
      intentRevision: intent.revision,
    });
    const claimed = db.claimMemdaPermissionResolution({
      requestId, expected: wireExpected, resolutionId: `resolution-${suffix}`, decision: 'allow', mode: 'once',
    });
    assert.equal(claimed.code, 'permission_claimed', `db comparator rejected: field=${claimed.field}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
