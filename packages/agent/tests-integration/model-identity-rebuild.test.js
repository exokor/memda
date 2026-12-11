'use strict';

// rebuildIdentityMap() against a real temp brain
// DB (migration 72's tables must exist via the normal initDb path).
// Proves: (1) a rebuild populates model_identity/model_identity_map from the
// live registry; (2) a second rebuild with no registry change is a no-op
// (row count and updated_at unchanged); (3) registry raw ids are never
// touched (write-invariant, mirrors model-registry-write-invariant.test.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let brain;
let testDir;

test.before(() => {
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  brain = require('../brain.js');
});

test.after(() => {
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
});

function openFixtureDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-identity-rebuild-'));
  brain.closeDb(true);
  brain.initDb(path.join(testDir, 'brain.db'));
  return brain.getDb();
}

function closeFixtureDb() {
  brain.closeDb(true);
  if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  testDir = undefined;
}

function insertProvider(db, { id, type }) {
  db.prepare('INSERT INTO model_providers (id, name, type, enabled) VALUES (?, ?, ?, 1)').run(id, id, type);
}

function insertModel(db, { id, providerId, modelId }) {
  db.prepare(`
    INSERT INTO model_registry (id, provider_id, model_id, display_name, enabled)
    VALUES (?, ?, ?, ?, 1)
  `).run(id, providerId, modelId, modelId);
}

test('rebuildIdentityMap populates model_identity/model_identity_map from the live registry', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertProvider(db, { id: 'zai-modal', type: 'modal' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
    insertModel(db, { id: 'zai-modal:glm-5-2-fp8', providerId: 'zai-modal', modelId: 'glm-5-2-fp8' });

    const { rebuildIdentityMap } = require('../llm/model-identity');
    const result = rebuildIdentityMap(brain);
    assert.equal(result.rows, 2);
    assert.equal(result.identities, 1); // both map to zai/glm-5.2

    const identity = db.prepare('SELECT * FROM model_identity WHERE identity_id = ?').get('zai/glm-5.2');
    assert.ok(identity, 'identity row created');
    assert.equal(identity.maker, 'zai');

    const mapRow = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('zai-modal:glm-5-2-fp8');
    assert.equal(mapRow.identity_id, 'zai/glm-5.2');
    assert.equal(mapRow.variant, 'fp8');
    assert.equal(mapRow.status, 'grammar');
  } finally {
    closeFixtureDb();
  }
});

test('rebuildIdentityMap twice is a no-op (row count and updated_at unchanged)', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });

    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    const rowsBefore = db.prepare('SELECT registry_id, updated_at FROM model_identity_map ORDER BY registry_id').all();
    const identityRowsBefore = db.prepare('SELECT identity_id, updated_at FROM model_identity ORDER BY identity_id').all();

    const second = rebuildIdentityMap(brain);
    assert.equal(second.changed, 0, 'second rebuild changes nothing');

    const rowsAfter = db.prepare('SELECT registry_id, updated_at FROM model_identity_map ORDER BY registry_id').all();
    const identityRowsAfter = db.prepare('SELECT identity_id, updated_at FROM model_identity ORDER BY identity_id').all();
    assert.deepEqual(rowsAfter, rowsBefore);
    assert.deepEqual(identityRowsAfter, identityRowsBefore);
  } finally {
    closeFixtureDb();
  }
});

test('write invariant: rebuild never touches model_registry raw ids/columns', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
    const before = db.prepare('SELECT * FROM model_registry WHERE id = ?').get('zai-default:glm-5.2');

    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);

    const after = db.prepare('SELECT * FROM model_registry WHERE id = ?').get('zai-default:glm-5.2');
    assert.deepEqual(after, before);
  } finally {
    closeFixtureDb();
  }
});

test('confirmed/rejected map rows are never overwritten by a rebuild pass', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });

    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    db.prepare(`
      INSERT INTO model_identity (identity_id, maker, family, version, tier, display_name, created_at, updated_at)
      VALUES ('zai/glm-5.2-pinned', 'zai', 'glm', '5.2-pinned', '', 'pinned', datetime('now'), datetime('now'))
    `).run();
    db.prepare(`UPDATE model_identity_map SET status = 'confirmed', identity_id = 'zai/glm-5.2-pinned' WHERE registry_id = ?`)
      .run('zai-default:glm-5.2');

    rebuildIdentityMap(brain);
    const row = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('zai-default:glm-5.2');
    assert.equal(row.status, 'confirmed');
    assert.equal(row.identity_id, 'zai/glm-5.2-pinned');
  } finally {
    closeFixtureDb();
  }
});

// rebuildIdentityMap must never revert a row that has moved off the
// automatic 'grammar' state back to 'grammar' -- proposed and disputed rows
// (the verify pipeline's output) survive a rebuild exactly like confirmed/
// rejected rows do above. A plain 'grammar' row is still refreshed.
test('proposed map row survives a rebuild pass unchanged', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });

    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    db.prepare(`
      INSERT INTO model_identity (identity_id, maker, family, version, tier, display_name, created_at, updated_at)
      VALUES ('zai/glm-5.2-proposed', 'zai', 'glm', '5.2-proposed', '', 'proposed', datetime('now'), datetime('now'))
    `).run();
    db.prepare(`UPDATE model_identity_map SET status = 'proposed', identity_id = 'zai/glm-5.2-proposed' WHERE registry_id = ?`)
      .run('zai-default:glm-5.2');
    const before = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('zai-default:glm-5.2');

    rebuildIdentityMap(brain);
    const after = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('zai-default:glm-5.2');
    assert.equal(after.status, 'proposed');
    assert.equal(after.identity_id, 'zai/glm-5.2-proposed');
    assert.deepEqual(after, before, 'row is completely untouched, not just status/identity_id');
  } finally {
    closeFixtureDb();
  }
});

// A rejected row's singleton identity does not depend on the
// grammar, so a rebuild leaves it completely alone.
test('a rejected row is completely untouched by a rebuild pass', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-modal', type: 'modal' });
    insertModel(db, { id: 'zai-modal:glm-5-2-fp8', providerId: 'zai-modal', modelId: 'glm-5-2-fp8' });
    const { rebuildIdentityMap, reject } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    reject(brain, 'zai-modal:glm-5-2-fp8');
    const before = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('zai-modal:glm-5-2-fp8');
    rebuildIdentityMap(brain);
    const after = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('zai-modal:glm-5-2-fp8');
    assert.deepEqual(after, before);
    assert.equal(after.status, 'rejected');
  } finally {
    closeFixtureDb();
  }
});

test('disputed map row survives a rebuild pass unchanged', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });

    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    db.prepare(`UPDATE model_identity_map SET status = 'disputed' WHERE registry_id = ?`)
      .run('zai-default:glm-5.2');
    const before = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('zai-default:glm-5.2');

    rebuildIdentityMap(brain);
    const after = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('zai-default:glm-5.2');
    assert.equal(after.status, 'disputed');
    assert.deepEqual(after, before, 'row is completely untouched');
  } finally {
    closeFixtureDb();
  }
});

test('a plain grammar-state row is still refreshed by a rebuild pass', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });

    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    const row = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('zai-default:glm-5.2');
    assert.equal(row.status, 'grammar');

    // Simulate the registry model_id changing (a real re-parse), then rebuild again.
    db.prepare('UPDATE model_registry SET model_id = ? WHERE id = ?').run('glm-5.2-fp8', 'zai-default:glm-5.2');
    rebuildIdentityMap(brain);
    const after = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('zai-default:glm-5.2');
    assert.equal(after.status, 'grammar', 'grammar rows keep updating on rebuild');
    assert.equal(after.variant, 'fp8');
  } finally {
    closeFixtureDb();
  }
});

// A registry upsert through a
// PUBLIC writer path (brain/models.js's saveSetupProvider, one of the six
// named sites) schedules a rebuild; three rapid writes collapse to exactly
// one rebuild pass (debounced), proven black-box via the one-line boot
// census scheduleRebuild's eventual rebuildIdentityMap() call prints --
// scheduleRebuild has no exported hook to count calls directly, and
// counting the printed census line is the only external signal.
test('three rapid writes through saveSetupProvider debounce to exactly one rebuild', async (t) => {
  const db = openFixtureDb();
  const originalLog = console.log;
  const censusLines = [];
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    console.log = (...args) => {
      const line = args.join(' ');
      if (line.startsWith('[model-identity]')) censusLines.push(line);
      else originalLog(...args);
    };

    const { saveSetupProvider } = brain;
    saveSetupProvider({ type: 'zai', id: 'zai-default', apiKeyEncrypted: 'test-key', model: 'glm-5.2', registerModel: true });
    saveSetupProvider({ type: 'zai', id: 'zai-default', apiKeyEncrypted: 'test-key', model: 'glm-5.2', registerModel: true });
    saveSetupProvider({ type: 'zai', id: 'zai-default', apiKeyEncrypted: 'test-key', model: 'glm-5.2', registerModel: true });

    assert.equal(censusLines.length, 0, 'rebuild must not fire synchronously inside the writer call');

    t.mock.timers.tick(2100); // > REBUILD_DEBOUNCE_MS (2000ms) in llm/model-identity.js
    const { _pendingRebuild } = require('../llm/model-identity');
    await (_pendingRebuild() || Promise.resolve());

    assert.equal(censusLines.length, 1, `expected exactly one debounced rebuild, saw ${censusLines.length}`);
    const row = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('zai-default:glm-5.2');
    assert.ok(row, 'the debounced rebuild actually ran and populated the map');
  } finally {
    console.log = originalLog;
    closeFixtureDb();
  }
});

// scheduleVerifyIfLowConfidence() -- the
// bounded background verify wired after boot's rebuild and after every
// debounced scheduleRebuild() completion. Direct unit coverage against the
// exported scheduling primitive itself (never a real LLM call -- the
// llmCaller is always a scripted fake here, per the hard rule).
test('scheduleVerifyIfLowConfidence: a low-confidence count schedules exactly one verify; a second call while the first is still scheduled/in-flight is a no-op', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
    insertModel(db, { id: 'zai-default:glm-5', providerId: 'zai-default', modelId: 'glm-5' });
    insertModel(db, { id: 'modal-eval:glm5p2-nvfp4-eval', providerId: 'modal-eval', modelId: 'glm5p2-nvfp4-eval' });

    const { rebuildIdentityMap, scheduleVerifyIfLowConfidence, _pendingVerify } = require('../llm/model-identity');
    const result = rebuildIdentityMap(brain);
    assert.ok(result.low_confidence > 0, 'the modal eval row must be grammar/low-confidence for this fixture to be meaningful');

    // verifyPending() makes TWO swap-order calls per row; only the
    // FIRST call blocks (so the test can observe "still in-flight"), the
    // second resolves immediately so the run can actually complete once
    // released -- otherwise this would deadlock on the run's own second call.
    let calls = 0;
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    const gatedCaller = async () => {
      calls += 1;
      if (calls === 1) await firstGate;
      return JSON.stringify({
        same_as: 'zai/glm-5',
        proposed: { maker: 'zai', family: 'glm', version: '5', tier: '', variant: 'nvfp4', revision: '' },
        confidence: 0.95,
        evidence: [{ kind: 'digits', ref: 'p-as-decimal: 5p2 -> 5.2' }],
      });
    };

    const first = scheduleVerifyIfLowConfidence(brain, result.low_confidence, { llmCaller: gatedCaller });
    assert.ok(first, 'a positive low-confidence count schedules a verify');

    // Second call arrives before the unref'd timer has even fired -- the
    // guard is set synchronously at schedule time, so this must be a no-op,
    // not a second overlapping verifyPending() run.
    const second = scheduleVerifyIfLowConfidence(brain, result.low_confidence, { llmCaller: gatedCaller });
    assert.equal(second, null, 'a verify already scheduled/in-flight must not schedule a second one');

    // Let the scheduled (setTimeout 0) verify actually start, then release
    // its gated caller so the run completes.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1, 'exactly one llmCaller invocation reached from the scheduled run so far');
    // A third call while the first run is genuinely in-flight (caller not
    // yet released) must also be a no-op.
    const third = scheduleVerifyIfLowConfidence(brain, result.low_confidence, { llmCaller: gatedCaller });
    assert.equal(third, null, 'still in-flight -- no second overlapping run');

    releaseFirst();
    await (_pendingVerify() || Promise.resolve());

    const row = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('modal-eval:glm5p2-nvfp4-eval');
    assert.equal(row.status, 'proposed', 'the scheduled background verify actually ran verifyPending against the low-confidence row');

    // Now that the guard cleared, a fresh call schedules again.
    const fourth = scheduleVerifyIfLowConfidence(brain, 1, { llmCaller: async () => JSON.stringify({ same_as: '', proposed: {}, confidence: 0, evidence: [] }) });
    assert.ok(fourth, 'the guard clears once the prior run settles, so a later call schedules a new run');
    await (_pendingVerify() || Promise.resolve());
  } finally {
    closeFixtureDb();
  }
});

test('scheduleVerifyIfLowConfidence: a zero/undefined low-confidence count never schedules a verify', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
    const { rebuildIdentityMap, scheduleVerifyIfLowConfidence, _pendingVerify } = require('../llm/model-identity');
    const result = rebuildIdentityMap(brain);
    assert.equal(result.low_confidence, 0, 'a clean single-spelling grammar row is high-confidence by construction');

    const scheduled = scheduleVerifyIfLowConfidence(brain, result.low_confidence, {
      llmCaller: async () => { throw new Error('must never be called -- zero low_confidence'); },
    });
    assert.equal(scheduled, null);
    assert.equal(_pendingVerify(), null);
  } finally {
    closeFixtureDb();
  }
});

// -- A rebuild re-keys what was stored ----

const oldShapeIds = {
  preview: 'openai/gpt-0125-4-preview',
  haiku: 'anthropic/claude-haiku-3.5',
  llama: 'meta/llama-70b-3.3-instruct',
};

function insertOldIdentity(db, identityId, maker, familyRest) {
  db.prepare(`
    INSERT INTO model_identity (identity_id, maker, family, version, tier, display_name, external_ids_json, created_at, updated_at)
    VALUES (?, ?, ?, '', '', ?, '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
  `).run(identityId, maker, familyRest, identityId);
}

function insertMapRow(db, { registryId, identityId, status, sourceKind = 'grammar' }) {
  db.prepare(`
    INSERT INTO model_identity_map
      (registry_id, identity_id, kind, variant, revision, region, packaging, grammar, confidence, status, source_kind, source_ref, retrieved_at, updated_at)
    VALUES (?, ?, 'model', '', '', '', '', 'openai', 1.0, ?, ?, '', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
  `).run(registryId, identityId, status, sourceKind);
}

test('follow-ups: a map built by old ids is re-keyed -- prefs follow their registry row, proposed/confirmed keep status, no orphan identity', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'p-openai', type: 'openai' });
    insertProvider(db, { id: 'p-openai-b', type: 'openai' });
    insertProvider(db, { id: 'p-fw', type: 'fireworks-ai' });
    insertModel(db, { id: 'p-openai:gpt-4-0125-preview', providerId: 'p-openai', modelId: 'gpt-4-0125-preview' });
    insertModel(db, { id: 'p-openai-b:gpt-4-0125-preview', providerId: 'p-openai-b', modelId: 'gpt-4-0125-preview' });
    insertModel(db, { id: 'p-openai:gpt-4-1106-preview', providerId: 'p-openai', modelId: 'gpt-4-1106-preview' });
    insertModel(db, { id: 'p-fw:llama', providerId: 'p-fw', modelId: 'accounts/fireworks/models/llama-3.3-70b-instruct' });

    // The map a pre-grammar-change rebuild wrote: old-order identities; the 0125 row is
    // confirmed (a person), the llama row proposed (the verify job); the other
    // 0125 row and the 1106 row are plain grammar rows.
    insertOldIdentity(db, 'openai/gpt-0125-4-preview', 'openai', 'gpt-0125');
    insertOldIdentity(db, 'openai/gpt-1106-4-preview', 'openai', 'gpt-1106');
    insertOldIdentity(db, oldShapeIds.llama, 'meta', 'llama-70b');
    insertMapRow(db, { registryId: 'p-openai:gpt-4-0125-preview', identityId: 'openai/gpt-0125-4-preview', status: 'confirmed', sourceKind: 'human' });
    insertMapRow(db, { registryId: 'p-openai-b:gpt-4-0125-preview', identityId: 'openai/gpt-0125-4-preview', status: 'grammar' });
    insertMapRow(db, { registryId: 'p-openai:gpt-4-1106-preview', identityId: 'openai/gpt-1106-4-preview', status: 'grammar' });
    insertMapRow(db, { registryId: 'p-fw:llama', identityId: oldShapeIds.llama, status: 'proposed', sourceKind: 'llm' });
    // Two prefs that collapse onto one identity, one that moves, one orphaned.
    const putPref = db.prepare('INSERT INTO model_identity_route_pref (identity_id, registry_id, updated_at) VALUES (?, ?, ?)');
    putPref.run('openai/gpt-0125-4-preview', 'p-openai:gpt-4-0125-preview', '2026-02-01T00:00:00.000Z');
    putPref.run('openai/gpt-1106-4-preview', 'p-openai:gpt-4-1106-preview', '2026-03-01T00:00:00.000Z'); // later: wins the collapse
    putPref.run(oldShapeIds.llama, 'p-fw:llama', '2026-02-02T00:00:00.000Z');
    putPref.run('anthropic/claude-sonnet-3.5', 'p-gone:missing', '2026-02-03T00:00:00.000Z');

    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);

    const prefs = db.prepare('SELECT identity_id, registry_id, updated_at FROM model_identity_route_pref ORDER BY identity_id').all();
    assert.deepEqual(prefs, [
      { identity_id: 'meta/llama-3.3-70b-instruct', registry_id: 'p-fw:llama', updated_at: '2026-02-02T00:00:00.000Z' },
      { identity_id: 'openai/gpt-4-preview', registry_id: 'p-openai:gpt-4-1106-preview', updated_at: '2026-03-01T00:00:00.000Z' },
    ]);

    const map = Object.fromEntries(db.prepare('SELECT registry_id, identity_id, status, source_kind FROM model_identity_map').all()
      .map((r) => [r.registry_id, r]));
    // confirmed: followed its target's re-key (rule a); proposed: a pure re-spelling (rule b).
    assert.deepEqual(map['p-openai:gpt-4-0125-preview'], { registry_id: 'p-openai:gpt-4-0125-preview', identity_id: 'openai/gpt-4-preview', status: 'confirmed', source_kind: 'human' });
    assert.deepEqual(map['p-fw:llama'], { registry_id: 'p-fw:llama', identity_id: 'meta/llama-3.3-70b-instruct', status: 'proposed', source_kind: 'llm' });
    assert.equal(map['p-openai:gpt-4-1106-preview'].identity_id, 'openai/gpt-4-preview');

    const orphans = db.prepare(`SELECT identity_id FROM model_identity WHERE identity_id NOT IN (SELECT identity_id FROM model_identity_map)`).all();
    assert.deepEqual(orphans, [], 'no identity row without a map row');
    const dangling = db.prepare(`SELECT identity_id FROM model_identity_map WHERE identity_id NOT IN (SELECT identity_id FROM model_identity)`).all();
    assert.deepEqual(dangling, [], 'every map row names an identity that exists');
    assert.equal(db.prepare('SELECT display_name FROM model_identity WHERE identity_id = ?').get('meta/llama-3.3-70b-instruct').display_name, 'Llama 3.3 70B Instruct');
    // The audit log is never rewritten by a re-key.
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM model_identity_corrections').get().c, 0);

    // A second rebuild changes nothing.
    const map2 = db.prepare('SELECT * FROM model_identity_map ORDER BY registry_id').all();
    const prefs2 = db.prepare('SELECT * FROM model_identity_route_pref ORDER BY identity_id').all();
    rebuildIdentityMap(brain);
    assert.deepEqual(db.prepare('SELECT * FROM model_identity_map ORDER BY registry_id').all(), map2);
    assert.deepEqual(db.prepare('SELECT * FROM model_identity_route_pref ORDER BY identity_id').all(), prefs2);
  } finally {
    closeFixtureDb();
  }
});

// A re-key never overwrites a human or merge decision.
test('follow-ups (a): a confirm override whose target identity was re-keyed by the grammar change follows it', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'p-openai', type: 'openai' });
    insertProvider(db, { id: 'p-modal', type: 'modal' });
    insertModel(db, { id: 'p-openai:gpt-4-0125-preview', providerId: 'p-openai', modelId: 'gpt-4-0125-preview' });
    insertModel(db, { id: 'p-modal:widget-x', providerId: 'p-modal', modelId: 'widget-x' });
    insertOldIdentity(db, 'openai/gpt-0125-4-preview', 'openai', 'gpt-0125');
    insertOldIdentity(db, 'unknown/widget-x', 'unknown', 'widget-x');
    insertMapRow(db, { registryId: 'p-openai:gpt-4-0125-preview', identityId: 'openai/gpt-0125-4-preview', status: 'grammar' });
    // A person merged the widget into the GPT-4 preview identity (old spelling).
    insertMapRow(db, { registryId: 'p-modal:widget-x', identityId: 'openai/gpt-0125-4-preview', status: 'confirmed', sourceKind: 'human' });

    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    const row = db.prepare('SELECT identity_id, status FROM model_identity_map WHERE registry_id = ?').get('p-modal:widget-x');
    assert.deepEqual(row, { identity_id: 'openai/gpt-4-preview', status: 'confirmed' });
  } finally {
    closeFixtureDb();
  }
});

test('follow-ups (c): a proposal whose target is no grammar identity keeps that target', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'p-modal', type: 'modal' });
    insertModel(db, { id: 'p-modal:widget-x', providerId: 'p-modal', modelId: 'widget-x' });
    insertOldIdentity(db, 'acme/widget-pro', 'acme', 'widget-pro');
    insertMapRow(db, { registryId: 'p-modal:widget-x', identityId: 'acme/widget-pro', status: 'proposed', sourceKind: 'llm' });
    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    const row = db.prepare('SELECT identity_id, status FROM model_identity_map WHERE registry_id = ?').get('p-modal:widget-x');
    assert.deepEqual(row, { identity_id: 'acme/widget-pro', status: 'proposed' });
    assert.ok(db.prepare('SELECT 1 FROM model_identity WHERE identity_id = ?').get('acme/widget-pro'), 'a referenced identity is never an orphan');
  } finally {
    closeFixtureDb();
  }
});

test('follow-ups: a proposed row that cannot be re-derived returns to grammar with exactly one rekey_reset correction; existing corrections are untouched', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'p-modal', type: 'modal' });
    insertModel(db, { id: 'p-modal:opaque-thing-9', providerId: 'p-modal', modelId: 'opaque-thing-9' });
    // Proposed onto an identity row that no longer exists (a legacy database that
    // never enforced the foreign key); the raw id names no maker.
    db.pragma('foreign_keys = OFF');
    insertMapRow(db, { registryId: 'p-modal:opaque-thing-9', identityId: 'acme/lost-identity', status: 'proposed', sourceKind: 'llm' });
    db.prepare(`
      INSERT INTO model_identity_corrections (registry_id, from_identity_id, to_identity_id, proposed_json, verdict_a_json, verdict_b_json,
        agreed, model, provider, prompt_hash, decided_by, decision, created_at)
      VALUES ('p-modal:opaque-thing-9', 'unknown/opaque-thing-9', 'acme/lost-identity', '{}', '{}', '{}', 1, 'm', 'p', 'h', 'llm', 'proposed', '2026-01-01T00:00:00.000Z')
    `).run();
    const priorCorrections = db.prepare('SELECT * FROM model_identity_corrections').all();

    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);

    const row = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('p-modal:opaque-thing-9');
    assert.equal(row.status, 'grammar');
    assert.equal(row.source_kind, 'grammar');
    assert.notEqual(row.identity_id, 'acme/lost-identity');
    assert.ok(db.prepare('SELECT 1 FROM model_identity WHERE identity_id = ?').get(row.identity_id), 'the plain identity exists');
    const corrections = db.prepare('SELECT * FROM model_identity_corrections ORDER BY id').all();
    assert.equal(corrections.length, priorCorrections.length + 1);
    assert.deepEqual(corrections.slice(0, priorCorrections.length), priorCorrections, 'existing correction rows are never rewritten');
    const reset = corrections[corrections.length - 1];
    assert.equal(reset.decision, 'rekey_reset');
    assert.equal(reset.from_identity_id, 'acme/lost-identity');
    assert.equal(reset.to_identity_id, row.identity_id);

    // Idempotent: the row is a grammar row now, a second rebuild adds no correction.
    rebuildIdentityMap(brain);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM model_identity_corrections').get().c, corrections.length);
  } finally {
    closeFixtureDb();
  }
});

test('follow-ups: a disputed row is recomputed to the plain grammar identity and keeps its status', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'p-openai', type: 'openai' });
    insertModel(db, { id: 'p-openai:gpt-4-0125-preview', providerId: 'p-openai', modelId: 'gpt-4-0125-preview' });
    insertOldIdentity(db, 'openai/gpt-0125-4-preview', 'openai', 'gpt-0125');
    insertMapRow(db, { registryId: 'p-openai:gpt-4-0125-preview', identityId: 'openai/gpt-0125-4-preview', status: 'disputed' });

    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    const row = db.prepare('SELECT status, identity_id FROM model_identity_map WHERE registry_id = ?').get('p-openai:gpt-4-0125-preview');
    assert.deepEqual(row, { status: 'disputed', identity_id: 'openai/gpt-4-preview' });
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM model_identity WHERE identity_id = ?').get('openai/gpt-0125-4-preview').c, 0);
  } finally {
    closeFixtureDb();
  }
});

// -- Rows a rebuild used to leave behind ----------------------------------

function disableModel(db, id) {
  db.prepare('UPDATE model_registry SET enabled = 0 WHERE id = ?').run(id);
}

test('a map row whose registry row no longer exists is deleted, with its route preference and its now-unreferenced identity', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'p-openai', type: 'openai' });
    insertModel(db, { id: 'p-openai:gpt-4o', providerId: 'p-openai', modelId: 'gpt-4o' });
    insertOldIdentity(db, 'openai/gpt-3.5-turbo', 'openai', 'gpt');
    insertOldIdentity(db, 'openai/gpt-gone', 'openai', 'gpt');
    // The map's registry_id cascades on delete; a row a delete with foreign keys off left behind is what this covers.
    db.pragma('foreign_keys = OFF');
    insertMapRow(db, { registryId: 'p-openai:gpt-3.5-turbo', identityId: 'openai/gpt-3.5-turbo', status: 'grammar' });
    insertMapRow(db, { registryId: 'p-openai:gpt-gone', identityId: 'openai/gpt-gone', status: 'confirmed', sourceKind: 'human' });
    db.pragma('foreign_keys = ON');
    db.prepare('INSERT INTO model_identity_route_pref (identity_id, registry_id, updated_at) VALUES (?, ?, ?)')
      .run('openai/gpt-gone', 'p-openai:gpt-gone', '2026-02-01T00:00:00.000Z');

    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);

    assert.deepEqual(db.prepare('SELECT registry_id FROM model_identity_map ORDER BY registry_id').all().map((r) => r.registry_id), ['p-openai:gpt-4o']);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM model_identity_route_pref').get().c, 0);
    assert.deepEqual(db.prepare('SELECT identity_id FROM model_identity').all().map((r) => r.identity_id), ['openai/gpt-4o'], 'the identities only the deleted rows carried are gone');
  } finally {
    closeFixtureDb();
  }
});

test('a map row of a DISABLED registry row is re-keyed like an enabled one and keeps its status; a disabled row with no map row gets none', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'p-openai', type: 'openai' });
    insertProvider(db, { id: 'p-fw', type: 'fireworks-ai' });
    insertModel(db, { id: 'p-openai:gpt-4-0125-preview', providerId: 'p-openai', modelId: 'gpt-4-0125-preview' });
    insertModel(db, { id: 'p-openai:gpt-4-1106-preview', providerId: 'p-openai', modelId: 'gpt-4-1106-preview' });
    insertModel(db, { id: 'p-fw:llama', providerId: 'p-fw', modelId: 'accounts/fireworks/models/llama-3.3-70b-instruct' });
    insertModel(db, { id: 'p-openai:gpt-4o', providerId: 'p-openai', modelId: 'gpt-4o' });
    for (const id of ['p-openai:gpt-4-0125-preview', 'p-openai:gpt-4-1106-preview', 'p-fw:llama', 'p-openai:gpt-4o']) disableModel(db, id);

    insertOldIdentity(db, 'openai/gpt-0125-4-preview', 'openai', 'gpt-0125');
    insertOldIdentity(db, oldShapeIds.llama, 'meta', 'llama-70b');
    insertMapRow(db, { registryId: 'p-openai:gpt-4-0125-preview', identityId: 'openai/gpt-0125-4-preview', status: 'grammar' });
    insertMapRow(db, { registryId: 'p-fw:llama', identityId: oldShapeIds.llama, status: 'proposed', sourceKind: 'llm' });

    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);

    const map = Object.fromEntries(db.prepare('SELECT registry_id, identity_id, status FROM model_identity_map').all().map((r) => [r.registry_id, r]));
    assert.equal(map['p-openai:gpt-4-0125-preview'].identity_id, 'openai/gpt-4-preview');
    assert.equal(map['p-openai:gpt-4-0125-preview'].status, 'grammar');
    assert.deepEqual(map['p-fw:llama'], { registry_id: 'p-fw:llama', identity_id: 'meta/llama-3.3-70b-instruct', status: 'proposed' });
    assert.equal(map['p-openai:gpt-4-1106-preview'], undefined, 'a disabled row that never had a map row still has none');
    assert.equal(map['p-openai:gpt-4o'], undefined);

    // Re-enabling the row later brings no old-shape key back.
    db.prepare('UPDATE model_registry SET enabled = 1 WHERE id = ?').run('p-openai:gpt-4-0125-preview');
    rebuildIdentityMap(brain);
    assert.equal(db.prepare('SELECT identity_id FROM model_identity_map WHERE registry_id = ?').get('p-openai:gpt-4-0125-preview').identity_id, 'openai/gpt-4-preview');
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM model_identity WHERE identity_id = 'openai/gpt-0125-4-preview'").get().c, 0);
  } finally {
    closeFixtureDb();
  }
});

test('every referenced identity gets its derived display name, visited or not; a rejected row keeps its raw one', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'p-vertex', type: 'vertex-ai' });
    insertProvider(db, { id: 'p-fw', type: 'fireworks-ai' });
    insertModel(db, { id: 'p-vertex:gemma', providerId: 'p-vertex', modelId: 'gemma' });
    insertModel(db, { id: 'p-fw:odd', providerId: 'p-fw', modelId: 'accounts/fireworks/models/odd-thing' });
    disableModel(db, 'p-vertex:gemma');
    insertOldIdentity(db, 'google/gemma', 'google', 'gemma');
    insertMapRow(db, { registryId: 'p-vertex:gemma', identityId: 'google/gemma', status: 'grammar' });
    // A proposed row whose identity was created with a raw name and no enabled grammar row visits it.
    insertOldIdentity(db, 'meta/llama-3.3-70b-instruct', 'meta', 'llama');
    insertMapRow(db, { registryId: 'p-fw:odd', identityId: 'meta/llama-3.3-70b-instruct', status: 'proposed', sourceKind: 'llm' });
    // A rejected row's singleton identity is named by its raw id.
    insertModel(db, { id: 'p-fw:rej', providerId: 'p-fw', modelId: 'rejected-model' });
    insertOldIdentity(db, 'fireworks-ai/rejected-model', 'fireworks-ai', 'rejected-model');
    db.prepare("UPDATE model_identity SET display_name = 'rejected-model' WHERE identity_id = 'fireworks-ai/rejected-model'").run();
    insertMapRow(db, { registryId: 'p-fw:rej', identityId: 'fireworks-ai/rejected-model', status: 'rejected', sourceKind: 'human' });

    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);

    const name = (id) => db.prepare('SELECT display_name FROM model_identity WHERE identity_id = ?').get(id).display_name;
    assert.equal(name('google/gemma'), 'Gemma');
    assert.equal(name('meta/llama-3.3-70b-instruct'), 'Llama 3.3 70B Instruct');
    assert.equal(name('fireworks-ai/rejected-model'), 'rejected-model');
  } finally {
    closeFixtureDb();
  }
});

test('a confirmed override on a disabled registry row survives the rebuild (identity, status, source)', () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'p-fw', type: 'fireworks-ai' });
    insertModel(db, { id: 'p-fw:llama', providerId: 'p-fw', modelId: 'accounts/fireworks/models/llama-3.3-70b-instruct' });
    disableModel(db, 'p-fw:llama');
    // A person pointed this row at an identity of their own naming.
    insertOldIdentity(db, 'acme/house-model', 'acme', 'house-model');
    insertMapRow(db, { registryId: 'p-fw:llama', identityId: 'acme/house-model', status: 'confirmed', sourceKind: 'human' });

    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    rebuildIdentityMap(brain);

    assert.deepEqual(db.prepare('SELECT identity_id, status, source_kind FROM model_identity_map WHERE registry_id = ?').get('p-fw:llama'),
      { identity_id: 'acme/house-model', status: 'confirmed', source_kind: 'human' });
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM model_identity WHERE identity_id = 'acme/house-model'").get().c, 1);
  } finally {
    closeFixtureDb();
  }
});

test('rebuildIdentityMap tells CTM once when the map changed and not on a no-op rebuild', async () => {
  const notify = require('../lib/ctm-model-registry-notify');
  const { rebuildIdentityMap } = require('../llm/model-identity');
  const posts = [];
  const db = openFixtureDb();
  try {
    notify._setTransportForTests(async (url) => { posts.push(url); return { ok: true, status: 204 }; }, 60_000);
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
    assert.ok(rebuildIdentityMap(brain).changed > 0);
    await notify.flush();
    assert.equal(posts.length, 1);
    assert.equal(rebuildIdentityMap(brain).changed, 0);
    await notify.flush();
    assert.equal(posts.length, 1, 'a no-op rebuild posts nothing');
  } finally {
    notify._setTransportForTests(null);
    closeFixtureDb();
  }
});
