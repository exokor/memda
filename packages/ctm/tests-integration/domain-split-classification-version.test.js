'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');
const migration = require('../lib/domain-split-migration');

const BASE_RESIDENT = 'ctm_device_tokens';

function openFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-classification-'));
  const base = new Database(path.join(dir, 'task-manager.db'));
  const sibling = new Database(path.join(dir, 'core.db'));
  return {
    dir,
    base,
    sibling,
    close() {
      try { sibling.close(); } catch {}
      try { base.close(); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedState(base, domain, tableList) {
  migration.ensureSplitStateSchema(base);
  base.prepare(`
    INSERT INTO ${migration.SPLIT_STATE_TABLE}
      (domain, phase, table_list, cursor, classification_hash, updated_at)
    VALUES (?, 'copied', ?, '{}', 'old-classification', 1)
  `).run(domain, JSON.stringify(tableList));
}

test('classification hash drift reconciles once, sweeps joined base-resident tables, and restamps', () => {
  const fixture = openFixture();
  try {
    fixture.base.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT);
      CREATE TABLE ${BASE_RESIDENT} (id TEXT PRIMARY KEY);
      INSERT INTO ${BASE_RESIDENT} (id) VALUES ('base-copy');
    `);
    fixture.sibling.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT);
      CREATE TABLE ${BASE_RESIDENT} (id TEXT PRIMARY KEY);
      INSERT INTO ${BASE_RESIDENT} (id) VALUES ('stale-copy');
    `);
    seedState(fixture.base, 'core', ['ctm_sessions', BASE_RESIDENT]);

    const first = migration.enrollOrFastForwardDomain(
      fixture.base, fixture.sibling, 'core',
    );
    assert.deepStrictEqual(first.table_list, ['ctm_sessions']);
    assert.strictEqual(first.classification_hash, migration.currentClassificationHash());
    assert.strictEqual(
      fixture.sibling.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
      ).get(BASE_RESIDENT),
      undefined,
      'the stale sibling copy is gone before flip',
    );

    const firstUpdatedAt = first.updated_at;
    const second = migration.enrollOrFastForwardDomain(
      fixture.base, fixture.sibling, 'core',
    );
    assert.strictEqual(
      second.updated_at,
      firstUpdatedAt,
      'an unchanged classification performs no second reconcile or state write',
    );
  } finally {
    fixture.close();
  }
});

test('a flipped domain safely sweeps a table that became base-resident without reopening migration', () => {
  const fixture = openFixture();
  try {
    fixture.base.exec(`
      CREATE TABLE ${BASE_RESIDENT} (id TEXT PRIMARY KEY);
      INSERT INTO ${BASE_RESIDENT} (id) VALUES ('authoritative-base');
    `);
    fixture.sibling.exec(`
      CREATE TABLE ${BASE_RESIDENT} (id TEXT PRIMARY KEY);
      INSERT INTO ${BASE_RESIDENT} (id) VALUES ('stale-sibling');
    `);
    migration.ensureSplitStateSchema(fixture.base);
    fixture.base.prepare(`
      INSERT INTO ${migration.SPLIT_STATE_TABLE}
        (domain, phase, table_list, cursor, classification_hash, updated_at)
      VALUES ('core', 'flipped', ?, '{}', 'old-classification', 1)
    `).run(JSON.stringify([BASE_RESIDENT]));

    const reconciled = migration.enrollOrFastForwardDomain(
      fixture.base, fixture.sibling, 'core',
    );

    assert.strictEqual(reconciled.phase, 'flipped');
    assert.deepStrictEqual(reconciled.table_list, []);
    assert.strictEqual(reconciled.classification_error, null);
    assert.strictEqual(reconciled.classification_hash, migration.currentClassificationHash());
    assert.strictEqual(
      fixture.sibling.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
      ).get(BASE_RESIDENT),
      undefined,
    );
    assert.deepStrictEqual(
      fixture.base.prepare(`SELECT id FROM ${BASE_RESIDENT}`).all(),
      [{ id: 'authoritative-base' }],
    );
  } finally {
    fixture.close();
  }
});

test('an unchanged classification and table set performs no terminal reconcile', () => {
  const fixture = openFixture();
  try {
    fixture.sibling.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)');
    migration.ensureSplitStateSchema(fixture.base);
    fixture.base.prepare(`
      INSERT INTO ${migration.SPLIT_STATE_TABLE}
        (domain, phase, table_list, cursor, classification_hash, updated_at)
      VALUES ('core', 'flipped', '["ctm_sessions"]', '{}', ?, 1)
    `).run(migration.currentClassificationHash());

    const unchanged = migration.enrollOrFastForwardDomain(
      fixture.base, fixture.sibling, 'core',
    );

    assert.strictEqual(unchanged.phase, 'flipped');
    assert.deepStrictEqual(unchanged.table_list, ['ctm_sessions']);
    assert.strictEqual(unchanged.classification_error, null);
    assert.strictEqual(unchanged.updated_at, 1);
  } finally {
    fixture.close();
  }
});

test('a table moved between domains is parked and never dropped from the sibling', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-classification-move-'));
  const base = new Database(path.join(dir, 'task-manager.db'));
  const sibling = new Database(path.join(dir, 'telemetry.db'));
  try {
    base.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)');
    sibling.exec("CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)");
    sibling.exec("INSERT INTO ctm_sessions (id) VALUES ('only-sibling-copy')");
    seedState(base, 'telemetry', ['ctm_sessions']);

    assert.throws(
      () => migration.enrollOrFastForwardDomain(base, sibling, 'telemetry'),
      /classification.*moved|moved.*classification/i,
    );
    assert.strictEqual(
      sibling.prepare('SELECT COUNT(*) AS n FROM ctm_sessions').get().n,
      1,
      'unsafe ownership drift must preserve the sibling copy',
    );
    assert.match(
      migration.readClassificationBlocks(base).telemetry.error,
      /ctm_sessions/,
      'the persisted block is visible to boot-time writer admission',
    );
  } finally {
    sibling.close();
    base.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a newly extractable pre-flip table is enrolled for backfill instead of serving empty reads', () => {
  const fixture = openFixture();
  try {
    fixture.base.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT);
      INSERT INTO ctm_sessions (id, title) VALUES ('base-row', 'authoritative');
    `);
    seedState(fixture.base, 'core', []);

    const reconciled = migration.enrollOrFastForwardDomain(
      fixture.base, fixture.sibling, 'core',
    );

    assert.ok(reconciled.table_list.includes('ctm_sessions'));
    assert.strictEqual(reconciled.phase, 'copying');
    assert.ok(
      fixture.sibling.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='ctm_sessions'",
      ).get(),
      'the destination schema is ready for the normal resumable copy pipeline',
    );
    const copy = migration.copyDomainStep(
      fixture.base, fixture.sibling, 'core', { batchSize: 10 },
    );
    assert.ok(copy.copied >= 1);
    assert.deepStrictEqual(
      fixture.sibling.prepare(
        'SELECT id, title FROM ctm_sessions WHERE id=?',
      ).get('base-row'),
      { id: 'base-row', title: 'authoritative' },
    );
  } finally {
    fixture.close();
  }
});

// --- --unpark --------------------

test('computeUnparkPlan/applyUnpark: an empty legacy-shell drift table is taught into table_list and the park clears; a second run is a no-op', () => {
  const fixture = openFixture();
  try {
    fixture.base.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)`);
    // Mirrors the defect shape: core.db already has the real ctm_sessions
    // data table PLUS an empty `sessions` shell db.js's pre-fix guard
    // recreated on a prior boot — the exact "gain" that parks a terminal-phase
    // domain.
    fixture.sibling.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
      CREATE TABLE sessions (id TEXT PRIMARY KEY);
    `);
    migration.ensureSplitStateSchema(fixture.base);
    fixture.base.prepare(`
      INSERT INTO ${migration.SPLIT_STATE_TABLE}
        (domain, phase, table_list, cursor, classification_hash, classification_error, updated_at)
      VALUES ('core', 'flipped', '["ctm_sessions"]', '{}', 'stale-hash',
              'domain-split classification moved or declassified table(s) for core: terminal phase flipped cannot change [ctm_sessions] to [ctm_sessions,sessions]; domain is parked',
              1)
    `).run();

    const plan = migration.computeUnparkPlan(fixture.base, fixture.sibling, 'core');
    assert.strictEqual(plan.ok, true);
    assert.strictEqual(plan.apply, true);
    assert.deepStrictEqual(plan.drift, ['sessions']);
    assert.deepStrictEqual(plan.tableList.slice().sort(), ['ctm_sessions', 'sessions']);

    const applied = migration.applyUnpark(fixture.base, plan);
    assert.strictEqual(applied.classification_error, null);
    assert.strictEqual(applied.classification_hash, migration.currentClassificationHash());
    assert.deepStrictEqual(applied.table_list.slice().sort(), ['ctm_sessions', 'sessions']);
    // applyUnpark never touches table DATA — only the split-state bookkeeping.
    assert.ok(fixture.sibling.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").get());

    // Idempotent: re-running against the now-taught state finds no drift and
    // reports a clean no-op instead of re-writing/erroring.
    const second = migration.computeUnparkPlan(fixture.base, fixture.sibling, 'core');
    assert.strictEqual(second.ok, true);
    assert.strictEqual(second.noop, true);
  } finally {
    fixture.close();
  }
});

test('computeUnparkPlan: refuses when drift includes a non-empty, non-legacy-shell table — state is left untouched', () => {
  const fixture = openFixture();
  try {
    // The base-file copy is what makes this lossy: it carries rows the flip's
    // rename/rollback trail would strand, so the repair must refuse.
    fixture.base.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
      CREATE TABLE ctm_runtime_input_envelopes (id TEXT PRIMARY KEY);
      INSERT INTO ctm_runtime_input_envelopes (id) VALUES ('base-row');
    `);
    fixture.sibling.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
      CREATE TABLE ctm_runtime_input_envelopes (id TEXT PRIMARY KEY);
      INSERT INTO ctm_runtime_input_envelopes (id) VALUES ('unexpected-live-row');
    `);
    migration.ensureSplitStateSchema(fixture.base);
    fixture.base.prepare(`
      INSERT INTO ${migration.SPLIT_STATE_TABLE}
        (domain, phase, table_list, cursor, classification_hash, classification_error, updated_at)
      VALUES ('core', 'flipped', '["ctm_sessions"]', '{}', 'stale-hash', 'parked', 1)
    `).run();

    const plan = migration.computeUnparkPlan(fixture.base, fixture.sibling, 'core');
    assert.strictEqual(plan.ok, false);
    assert.strictEqual(plan.refused, true);
    assert.deepStrictEqual(plan.unsafe, ['ctm_runtime_input_envelopes']);

    const stateAfter = migration.getDomainSplitState(fixture.base, 'core');
    assert.deepStrictEqual(stateAfter.table_list, ['ctm_sessions'], 'refused unpark must not mutate persisted state');
    assert.strictEqual(stateAfter.classification_error, 'parked');

    // applyUnpark must refuse to write a plan that was not marked apply:true.
    assert.strictEqual(migration.applyUnpark(fixture.base, plan), null);
  } finally {
    fixture.close();
  }
});

test('computeUnparkPlan: an already-reconciled domain reports a clean no-op without needing --unpark', () => {
  const fixture = openFixture();
  try {
    fixture.base.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)`);
    fixture.sibling.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)`);
    migration.ensureSplitStateSchema(fixture.base);
    fixture.base.prepare(`
      INSERT INTO ${migration.SPLIT_STATE_TABLE}
        (domain, phase, table_list, cursor, classification_hash, updated_at)
      VALUES ('core', 'flipped', '["ctm_sessions"]', '{}', ?, 1)
    `).run(migration.currentClassificationHash());

    const plan = migration.computeUnparkPlan(fixture.base, fixture.sibling, 'core');
    assert.strictEqual(plan.ok, true);
    assert.strictEqual(plan.noop, true);
  } finally {
    fixture.close();
  }
});

test('computeUnparkPlan: an unenrolled domain refuses cleanly ("nothing to unpark")', () => {
  const fixture = openFixture();
  try {
    const plan = migration.computeUnparkPlan(fixture.base, fixture.sibling, 'core');
    assert.strictEqual(plan.ok, false);
    assert.strictEqual(plan.refused, true);
    assert.match(plan.reason, /not enrolled/);
  } finally {
    fixture.close();
  }
});


test('unpark refuses a legacy-shell-set member that carries rows (a shell with data is not a shell)', () => {
  const fixture = openFixture();
  try {
    // session_index is core-classified AND in LEGACY_RECREATED_SHELL_TABLES —
    // but here the drifted copy carries rows, and so does the base-file copy, so
    // nothing about it can be treated as a rebuildable shell. The TL-review
    // tightening: shell-set membership must not bypass the evidence test.
    fixture.base.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
      CREATE TABLE session_index (id TEXT PRIMARY KEY, v TEXT);
      INSERT INTO session_index (id, v) VALUES ('base-r1','base-data');
    `);
    fixture.sibling.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
      CREATE TABLE session_index (id TEXT PRIMARY KEY, v TEXT);
    `);
    fixture.sibling.prepare("INSERT INTO session_index (id, v) VALUES ('r1','data')").run();
    migration.ensureSplitStateSchema(fixture.base);
    fixture.base.prepare(`
      INSERT INTO ${migration.SPLIT_STATE_TABLE}
        (domain, phase, table_list, cursor, classification_hash, classification_error, updated_at)
      VALUES ('core', 'flipped', '["ctm_sessions"]', '{}', 'stale-hash', 'parked', 1)
    `).run();

    const plan = migration.computeUnparkPlan(fixture.base, fixture.sibling, 'core');
    assert.strictEqual(plan.ok, false);
    assert.strictEqual(plan.refused, true);
    assert.match(plan.reason, /session_index/);
  } finally {
    fixture.close();
  }
});

// --- boot-time auto-unpark self-heal (npx installs have no operator) --------------

test('reconcile self-heals strictly-safe terminal drift instead of parking (auto-unpark)', () => {
  const fixture = openFixture();
  try {
    fixture.base.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)`);
    fixture.sibling.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
      CREATE TABLE sessions (id TEXT PRIMARY KEY);
    `);
    migration.ensureSplitStateSchema(fixture.base);
    fixture.base.prepare(`
      INSERT INTO ${migration.SPLIT_STATE_TABLE}
        (domain, phase, table_list, cursor, classification_hash, classification_error, updated_at)
      VALUES ('core', 'reclaimed', '["ctm_sessions"]', '{}', NULL, NULL, 1)
    `).run();
    const existing = migration.getDomainSplitState(fixture.base, 'core');

    const healed = migration.reconcileEnrolledDomain(fixture.base, fixture.sibling, 'core', existing);
    assert.strictEqual(healed.classification_error, null);
    assert.strictEqual(healed.classification_hash, migration.currentClassificationHash());
    assert.deepStrictEqual(healed.table_list.slice().sort(), ['ctm_sessions', 'sessions']);
  } finally {
    fixture.close();
  }
});

test('reconcile enrolls a late telemetry table even when the classification hash is unchanged', () => {
  const fixture = openFixture();
  try {
    fixture.base.exec(`
      CREATE TABLE session_runtime_shadow_observations (
        observation_id TEXT PRIMARY KEY
      );
    `);
    migration.ensureSplitStateSchema(fixture.base);
    fixture.base.prepare(`
      INSERT INTO ${migration.SPLIT_STATE_TABLE}
        (domain, phase, table_list, cursor, classification_hash, classification_error, updated_at)
      VALUES ('telemetry', 'enrolled', '[]', '{}', ?, NULL, 1)
    `).run(migration.currentClassificationHash());
    const existing = migration.getDomainSplitState(fixture.base, 'telemetry');

    const reconciled = migration.reconcileEnrolledDomain(
      fixture.base,
      fixture.sibling,
      'telemetry',
      existing,
    );
    assert.deepEqual(reconciled.table_list, ['session_runtime_shadow_observations']);
    assert.equal(
      fixture.sibling.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='session_runtime_shadow_observations'",
      ).get()?.name,
      'session_runtime_shadow_observations',
    );
  } finally {
    fixture.close();
  }
});

test('reconcile still parks ambiguous terminal drift when a populated addition has a retired base shadow', () => {
  const fixture = openFixture();
  try {
    // The retired shadow carries rows: the flip's rename trail really could
    // strand them, so the addition is ambiguous and must park.
    fixture.base.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
      CREATE TABLE _retired_split__prompts (id INTEGER PRIMARY KEY, title TEXT);
      INSERT INTO _retired_split__prompts (title) VALUES ('stranded-pre-flip-row');
    `);
    fixture.sibling.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
      CREATE TABLE prompts (id INTEGER PRIMARY KEY, title TEXT);
    `);
    fixture.sibling.prepare("INSERT INTO prompts (title) VALUES ('data')").run();
    migration.ensureSplitStateSchema(fixture.base);
    fixture.base.prepare(`
      INSERT INTO ${migration.SPLIT_STATE_TABLE}
        (domain, phase, table_list, cursor, classification_hash, classification_error, updated_at)
      VALUES ('core', 'reclaimed', '["ctm_sessions"]', '{}', NULL, NULL, 1)
    `).run();
    const existing = migration.getDomainSplitState(fixture.base, 'core');

    assert.throws(
      () => migration.reconcileEnrolledDomain(fixture.base, fixture.sibling, 'core', existing),
      (err) => err.code === 'DOMAIN_SPLIT_CLASSIFICATION_UNSAFE',
    );
  } finally {
    fixture.close();
  }
});

test('reclaimed domain absorbs a populated authoritative sibling-only table without touching its rows', () => {
  const fixture = openFixture();
  try {
    fixture.base.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)`);
    fixture.sibling.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
      CREATE TABLE ctm_runtime_input_envelopes (id TEXT PRIMARY KEY);
      INSERT INTO ctm_runtime_input_envelopes (id) VALUES ('post-reclaim-row');
    `);
    migration.ensureSplitStateSchema(fixture.base);
    fixture.base.prepare(`
      INSERT INTO ${migration.SPLIT_STATE_TABLE}
        (domain, phase, table_list, cursor, classification_hash, classification_error, updated_at)
      VALUES ('core', 'reclaimed', '["ctm_sessions"]', '{}', 'stale-hash', 'parked', 1)
    `).run();

    const plan = migration.computeUnparkPlan(fixture.base, fixture.sibling, 'core');
    assert.equal(plan.ok, true);
    assert.equal(plan.apply, true);
    assert.deepEqual(plan.absorbedAdditions, ['ctm_runtime_input_envelopes']);
    const healed = migration.applyUnpark(fixture.base, plan);
    assert.equal(healed.classification_error, null);
    assert.equal(fixture.sibling.prepare('SELECT COUNT(*) AS n FROM ctm_runtime_input_envelopes').get().n, 1);
    assert.equal(fixture.base.prepare("SELECT 1 FROM sqlite_master WHERE name='ctm_runtime_input_envelopes'").get(), undefined);
    assert.equal(migration.computeUnparkPlan(fixture.base, fixture.sibling, 'core').noop, true);
  } finally {
    fixture.close();
  }
});

test('reclaimed authoritative addition refuses a conflicting persisted domain owner', () => {
  const fixture = openFixture();
  try {
    fixture.base.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)`);
    fixture.sibling.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
      CREATE TABLE ctm_runtime_input_envelopes (id TEXT PRIMARY KEY);
      INSERT INTO ctm_runtime_input_envelopes (id) VALUES ('authoritative-row');
    `);
    migration.ensureSplitStateSchema(fixture.base);
    fixture.base.prepare(`
      INSERT INTO ${migration.SPLIT_STATE_TABLE}
        (domain, phase, table_list, cursor, classification_hash, classification_error, updated_at)
      VALUES ('core', 'reclaimed', '["ctm_sessions"]', '{}', 'stale-hash', 'parked', 1)
    `).run();
    fixture.base.prepare(`
      INSERT INTO ${migration.SPLIT_STATE_TABLE}
        (domain, phase, table_list, cursor, classification_hash, classification_error, updated_at)
      VALUES ('telemetry', 'reclaimed', '["ctm_runtime_input_envelopes"]', '{}', 'old-owner', NULL, 1)
    `).run();
    const plan = migration.computeUnparkPlan(fixture.base, fixture.sibling, 'core');
    assert.equal(plan.ok, false);
    assert.deepEqual(plan.unsafe, ['ctm_runtime_input_envelopes']);
  } finally {
    fixture.close();
  }
});

test('reclaimed authoritative addition refuses a live or retired base shadow', () => {
  for (const shadowName of ['ctm_runtime_input_envelopes', '_retired_split__ctm_runtime_input_envelopes']) {
    const fixture = openFixture();
    try {
      // The shadow carries rows — that is what makes it a refusal. A base copy
      // with no rows is not a base copy that could lose anything.
      fixture.base.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY); CREATE TABLE "${shadowName}" (id TEXT PRIMARY KEY); INSERT INTO "${shadowName}" (id) VALUES ('shadow-row');`);
      fixture.sibling.exec(`
        CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
        CREATE TABLE ctm_runtime_input_envelopes (id TEXT PRIMARY KEY);
        INSERT INTO ctm_runtime_input_envelopes (id) VALUES ('authoritative-row');
      `);
      migration.ensureSplitStateSchema(fixture.base);
      fixture.base.prepare(`
        INSERT INTO ${migration.SPLIT_STATE_TABLE}
          (domain, phase, table_list, cursor, classification_hash, classification_error, updated_at)
        VALUES ('core', 'reclaimed', '["ctm_sessions"]', '{}', 'stale-hash', 'parked', 1)
      `).run();
      const plan = migration.computeUnparkPlan(fixture.base, fixture.sibling, 'core');
      assert.equal(plan.ok, false, shadowName);
      assert.deepEqual(plan.unsafe, ['ctm_runtime_input_envelopes']);
    } finally {
      fixture.close();
    }
  }
});

test('flipped domain still refuses a populated addition whose base-file copy carries rows', () => {
  const fixture = openFixture();
  try {
    fixture.base.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)`);
    // The real flip, so the state matches what a boot leaves behind.
    assert.strictEqual(
      migration.enrollOrFastForwardDomain(fixture.base, fixture.sibling, 'core').phase,
      'flipped',
    );
    // A core-classified table re-created LIVE in the base file AFTER the flip,
    // carrying rows, and present in the sibling too: teaching it in would shadow
    // or strand the base-side rows, so it must park.
    fixture.base.exec(`
      CREATE TABLE ctm_runtime_input_envelopes (id TEXT PRIMARY KEY);
      INSERT INTO ctm_runtime_input_envelopes (id) VALUES ('base-row');
    `);
    fixture.sibling.exec(`
      CREATE TABLE ctm_runtime_input_envelopes (id TEXT PRIMARY KEY);
      INSERT INTO ctm_runtime_input_envelopes (id) VALUES ('post-flip-row');
    `);
    const plan = migration.computeUnparkPlan(fixture.base, fixture.sibling, 'core');
    assert.equal(plan.ok, false);
    assert.deepEqual(plan.unsafe, ['ctm_runtime_input_envelopes']);
  } finally {
    fixture.close();
  }
});

test('flipped domain still refuses a populated addition that has a retired base shadow with rows', () => {
  const fixture = openFixture();
  try {
    fixture.base.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)`);
    assert.strictEqual(
      migration.enrollOrFastForwardDomain(fixture.base, fixture.sibling, 'core').phase,
      'flipped',
    );
    fixture.base.exec(`
      CREATE TABLE _retired_split__ctm_runtime_input_envelopes (id TEXT PRIMARY KEY);
      INSERT INTO _retired_split__ctm_runtime_input_envelopes (id) VALUES ('pre-flip-row');
    `);
    fixture.sibling.exec(`
      CREATE TABLE ctm_runtime_input_envelopes (id TEXT PRIMARY KEY);
      INSERT INTO ctm_runtime_input_envelopes (id) VALUES ('post-flip-row');
    `);
    const plan = migration.computeUnparkPlan(fixture.base, fixture.sibling, 'core');
    assert.equal(plan.ok, false);
    assert.deepEqual(plan.unsafe, ['ctm_runtime_input_envelopes']);
  } finally {
    fixture.close();
  }
});

// --- defect 2: a flip freezes table_list before the same code version
// has created every table the classification assigns to the domain. On a fresh
// install the boot-enroll fast path flips `core` while later boot phases are
// still creating core-classified tables (in the sibling, because the domain is
// flipped). The NEXT boot therefore sees purely-additive drift on a terminal
// phase — which used to park `core` forever, on an interrupted first boot AND on
// a plain restart of a clean install. These three tests pin the recovery, the
// still-parked lossy shapes, and the boot-entry path.

test('an interrupted first boot recovers on the next boot: sibling-only additions are taught in, not parked', () => {
  const fixture = openFixture();
  try {
    // Boot 1, v18 boot-enroll: one real (empty) core table, so the fast path
    // flips the domain and FREEZES table_list through the real function.
    fixture.base.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)`);
    const enrolled = migration.enrollOrFastForwardDomain(
      fixture.base, fixture.sibling, 'core',
    );
    assert.strictEqual(enrolled.phase, 'flipped');
    assert.deepStrictEqual(enrolled.table_list, ['ctm_sessions']);
    assert.strictEqual(migration.isDomainFlipped(fixture.base, 'core'), true);

    // Later boot phases of the SAME code version create the remaining
    // core-classified tables. Post-flip they land in the sibling — and
    // pool_config_registers really is seeded with rows there (measured: 18 rows
    // on a fresh boot of this build), which is exactly the shape that made the
    // sibling-emptiness rule refuse the self-heal.
    fixture.sibling.exec(`
      CREATE TABLE pool_config_registers (id TEXT PRIMARY KEY);
      INSERT INTO pool_config_registers (id) VALUES ('pool-a'), ('pool-b');
      CREATE TABLE programs (id TEXT PRIMARY KEY);
      CREATE TABLE session_index (id TEXT PRIMARY KEY);
      CREATE TABLE session_titles (id TEXT PRIMARY KEY);
      INSERT INTO session_titles (id) VALUES ('t-1');
    `);
    // ...and one addition also exists live-but-empty in the base file, so
    // "empty in base" (not just "absent from base") is covered.
    fixture.base.exec(`CREATE TABLE session_titles (id TEXT PRIMARY KEY)`);

    // Boot 2: a kill or a plain restart lands here. It must teach the additions
    // in rather than park.
    const existing = migration.getDomainSplitState(fixture.base, 'core');
    const reconciled = migration.reconcileEnrolledDomain(
      fixture.base, fixture.sibling, 'core', existing,
    );
    assert.strictEqual(reconciled.phase, 'flipped');
    assert.strictEqual(reconciled.classification_error, null);
    for (const table of ['pool_config_registers', 'programs', 'session_index', 'session_titles']) {
      assert.ok(reconciled.table_list.includes(table), `${table} taught into table_list`);
    }
    // The heal is bookkeeping only: the sibling's rows are untouched.
    assert.strictEqual(
      fixture.sibling.prepare('SELECT COUNT(*) AS n FROM pool_config_registers').get().n,
      2,
    );
    // State is fully reconciled, so the writers boot-time admission uses are not blocked
    // (readClassificationBlocks is the exact reader domain-split-boot consults).
    assert.deepStrictEqual(migration.readClassificationBlocks(fixture.base), {});
    const persisted = migration.getDomainSplitState(fixture.base, 'core');
    assert.strictEqual(persisted.classification_hash, migration.currentClassificationHash());
    // And the boot after THAT is a clean no-op instead of drifting again.
    assert.strictEqual(
      migration.computeUnparkPlan(fixture.base, fixture.sibling, 'core').noop,
      true,
    );
  } finally {
    fixture.close();
  }
});

test('a clean boot-enroll then restart reconciles through the real boot entry points instead of parking', () => {
  const fixture = openFixture();
  const telemetry = new Database(path.join(fixture.dir, 'telemetry.db'));
  try {
    fixture.base.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)`);
    // Boot 1: migrateToV18's own entry point.
    const boot1 = migration.runBootEnroll(
      fixture.base, { core: fixture.sibling, telemetry },
    );
    assert.strictEqual(boot1.ok, true);
    assert.strictEqual(boot1.domains.core.phase, 'flipped');
    assert.deepStrictEqual(boot1.domains.core.table_list, ['ctm_sessions']);

    // Later boot phases create their core-classified tables in the sibling.
    fixture.sibling.exec(`
      CREATE TABLE session_index (id TEXT PRIMARY KEY);
      CREATE TABLE programs (id TEXT PRIMARY KEY);
      INSERT INTO programs (id) VALUES ('program-1');
    `);

    // Boot 2: the boot reconcile entry point (_reconcileDomainSplitClassificationAtBoot).
    const boot2 = migration.runClassificationReconcile(
      fixture.base, { core: fixture.sibling, telemetry },
    );
    assert.strictEqual(boot2.ok, true);
    assert.strictEqual(boot2.domains.core.classification_error, null);
    assert.strictEqual(boot2.domains.core.phase, 'flipped');
    assert.ok(boot2.domains.core.table_list.includes('session_index'));
    assert.ok(boot2.domains.core.table_list.includes('programs'));
    assert.deepStrictEqual(migration.readClassificationBlocks(fixture.base), {});
  } finally {
    telemetry.close();
    fixture.close();
  }
});

test('post-flip additions still park when the base file holds rows or another domain owns the table', () => {
  // (1) base-side rows: the flip's rename trail could strand them, so refuse.
  {
    const fixture = openFixture();
    try {
      fixture.base.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)`);
      assert.strictEqual(
        migration.enrollOrFastForwardDomain(fixture.base, fixture.sibling, 'core').phase,
        'flipped',
      );
      fixture.base.exec(`
        CREATE TABLE ctm_runtime_input_envelopes (id TEXT PRIMARY KEY);
        INSERT INTO ctm_runtime_input_envelopes (id) VALUES ('base-row');
      `);
      fixture.sibling.exec(`
        CREATE TABLE ctm_runtime_input_envelopes (id TEXT PRIMARY KEY);
        INSERT INTO ctm_runtime_input_envelopes (id) VALUES ('sibling-row');
      `);

      const existing = migration.getDomainSplitState(fixture.base, 'core');
      assert.throws(
        () => migration.reconcileEnrolledDomain(fixture.base, fixture.sibling, 'core', existing),
        (err) => err.code === 'DOMAIN_SPLIT_CLASSIFICATION_UNSAFE',
      );
      const plan = migration.computeUnparkPlan(fixture.base, fixture.sibling, 'core');
      assert.strictEqual(plan.ok, false);
      assert.deepStrictEqual(plan.unsafe, ['ctm_runtime_input_envelopes']);
    } finally {
      fixture.close();
    }
  }
  // (2) the table is persisted as another domain's: a real cross-domain move.
  {
    const fixture = openFixture();
    try {
      fixture.base.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)`);
      assert.strictEqual(
        migration.enrollOrFastForwardDomain(fixture.base, fixture.sibling, 'core').phase,
        'flipped',
      );
      fixture.sibling.exec(`
        CREATE TABLE ctm_runtime_input_envelopes (id TEXT PRIMARY KEY);
        INSERT INTO ctm_runtime_input_envelopes (id) VALUES ('moved-row');
      `);
      seedState(fixture.base, 'telemetry', ['ctm_runtime_input_envelopes']);

      const existing = migration.getDomainSplitState(fixture.base, 'core');
      assert.throws(
        () => migration.reconcileEnrolledDomain(fixture.base, fixture.sibling, 'core', existing),
        (err) => err.code === 'DOMAIN_SPLIT_CLASSIFICATION_UNSAFE',
      );
      const plan = migration.computeUnparkPlan(fixture.base, fixture.sibling, 'core');
      assert.strictEqual(plan.ok, false);
      assert.deepStrictEqual(plan.unsafe, ['ctm_runtime_input_envelopes']);
    } finally {
      fixture.close();
    }
  }
});

test('CTM_DOMAIN_SPLIT_AUTO_UNPARK=0 disables the self-heal — safe drift parks as before', () => {
  const fixture = openFixture();
  const prior = process.env.CTM_DOMAIN_SPLIT_AUTO_UNPARK;
  process.env.CTM_DOMAIN_SPLIT_AUTO_UNPARK = '0';
  try {
    fixture.base.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)`);
    fixture.sibling.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
      CREATE TABLE sessions (id TEXT PRIMARY KEY);
    `);
    migration.ensureSplitStateSchema(fixture.base);
    fixture.base.prepare(`
      INSERT INTO ${migration.SPLIT_STATE_TABLE}
        (domain, phase, table_list, cursor, classification_hash, classification_error, updated_at)
      VALUES ('core', 'reclaimed', '["ctm_sessions"]', '{}', NULL, NULL, 1)
    `).run();
    const existing = migration.getDomainSplitState(fixture.base, 'core');

    assert.throws(
      () => migration.reconcileEnrolledDomain(fixture.base, fixture.sibling, 'core', existing),
      (err) => err.code === 'DOMAIN_SPLIT_CLASSIFICATION_UNSAFE',
    );
  } finally {
    if (prior === undefined) delete process.env.CTM_DOMAIN_SPLIT_AUTO_UNPARK;
    else process.env.CTM_DOMAIN_SPLIT_AUTO_UNPARK = prior;
    fixture.close();
  }
});
