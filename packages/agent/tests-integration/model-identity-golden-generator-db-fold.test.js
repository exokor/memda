'use strict';

// tools/generate-model-identity-golden.js's --db
// option folds decided_by='user' corrections (confirm=positive,
// reject=negative) into the golden shape. This test ALWAYS writes to a
// temp --out path -- it must never touch the checked-in
// packages/agent/data/model-identity.golden.json (that file is only ever
// regenerated via bash tools/regen-golden.sh model-identity in its own
// isolated commit).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const GEN_SCRIPT = path.join(REPO_ROOT, 'tools', 'generate-model-identity-golden.js');
const CHECKED_IN_GOLDEN = path.join(REPO_ROOT, 'packages', 'agent', 'data', 'model-identity.golden.json');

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
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-identity-golden-fold-'));
  brain.closeDb(true);
  brain.initDb(path.join(testDir, 'brain.db'));
  return { db: brain.getDb(), dbPath: path.join(testDir, 'brain.db') };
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

test('--db --out folds confirmed (positive) and rejected (negative) corrections, never writes the checked-in golden', () => {
  const golden0 = fs.statSync(CHECKED_IN_GOLDEN).mtimeMs;
  const { db, dbPath } = openFixtureDb();
  let outFile;
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
    insertModel(db, { id: 'modal-eval:glm5p2-nvfp4-eval', providerId: 'modal-eval', modelId: 'glm5p2-nvfp4-eval' });

    const { rebuildIdentityMap, confirm, reject } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    confirm(brain, 'zai-default:glm-5.2', {});
    reject(brain, 'modal-eval:glm5p2-nvfp4-eval');

    outFile = path.join(testDir, 'out.golden.json');
    execFileSync(process.execPath, [GEN_SCRIPT, '--db', dbPath, '--out', outFile], { encoding: 'utf8' });

    const written = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.ok(Array.isArray(written.corrections));
    const confirmedRecord = written.corrections.find((r) => r.registry_id === 'zai-default:glm-5.2');
    assert.ok(confirmedRecord, 'confirmed correction present');
    assert.equal(confirmedRecord.decision, 'confirmed');
    assert.equal(confirmedRecord.polarity, 'positive');
    assert.equal(confirmedRecord.identity_id, 'zai/glm-5.2');

    const rejectedRecord = written.corrections.find((r) => r.registry_id === 'modal-eval:glm5p2-nvfp4-eval');
    assert.ok(rejectedRecord, 'rejected correction present');
    assert.equal(rejectedRecord.decision, 'rejected');
    assert.equal(rejectedRecord.polarity, 'negative');
    assert.equal(rejectedRecord.identity_id, 'modal/glm5p2-nvfp4-eval');
  } finally {
    closeFixtureDb();
    if (outFile && fs.existsSync(outFile)) fs.rmSync(outFile);
    assert.equal(fs.statSync(CHECKED_IN_GOLDEN).mtimeMs, golden0, 'the checked-in golden must never be touched by this test');
  }
});

test('--db --suggest-makers prints confirmed makers missing from the makers file (count + up to 3 examples), writes no file, leaves the db untouched', async () => {
  const golden0 = fs.statSync(CHECKED_IN_GOLDEN).mtimeMs;
  const { db, dbPath } = openFixtureDb();
  try {
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    for (const m of ['widget-1-pro', 'widget-2-pro', 'widget-3-pro', 'widget-4-pro', 'gadget-9-pro']) {
      insertModel(db, { id: `modal-eval:${m}`, providerId: 'modal-eval', modelId: m });
    }
    const { rebuildIdentityMap, verifyPending, confirm } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    await verifyPending(brain, {
      limit: 5,
      llmCaller: async ({ row }) => JSON.stringify({
        same_as: null,
        proposed: { maker: row.model_id.startsWith('widget') ? 'Reducto AI' : 'Nous Research', family: row.model_id.split('-')[0] },
        confidence: 0.9,
        evidence: [{ kind: 'url', ref: 'https://example.test' }],
      }),
    });
    for (const r of db.prepare("SELECT registry_id FROM model_identity_map WHERE status = 'proposed'").all()) confirm(brain, r.registry_id, {});
    brain.closeDb(true);
    const dbMtime = fs.statSync(dbPath).mtimeMs;
    const listFiles = () => fs.readdirSync(testDir).filter((f) => !/-(wal|shm)$/.test(f)).sort(); // a read-only open of a WAL db may create its -shm
    const filesBefore = listFiles();

    const stdout = execFileSync(process.execPath, [GEN_SCRIPT, '--db', dbPath, '--suggest-makers'], { encoding: 'utf8' });
    const { suggested_makers: suggested } = JSON.parse(stdout);
    assert.equal(suggested.length, 1, 'nous is in the makers file, reducto is not');
    assert.equal(suggested[0].maker, 'reducto');
    assert.equal(suggested[0].rows, 4);
    assert.equal(suggested[0].examples.length, 3);
    assert.ok(suggested[0].examples.every((m) => m.startsWith('widget-')));
    assert.deepEqual(listFiles(), filesBefore, 'no file written');
    assert.equal(fs.statSync(dbPath).mtimeMs, dbMtime, 'db opened read-only');
    assert.equal(fs.statSync(CHECKED_IN_GOLDEN).mtimeMs, golden0);
  } finally {
    closeFixtureDb();
  }
});
