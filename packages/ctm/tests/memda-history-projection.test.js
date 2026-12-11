'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const {
  MEMDA_HISTORY_PROJECTOR_VERSION,
  beginProjectionBuild,
  buildProjectionManifest,
  completeProjectionBuild,
  extendProjectionManifest,
  getProjectionManifest,
  projectionManifestHealth,
  projectionIdentity,
  repairProjectionManifestsBatch,
  storedProjectionMessages,
} = require('../lib/memda-history-projection');
const {
  HistoryRepairBudget,
  HistoryRepairCooldown,
} = require('../lib/memda-history-repair-policy');

function row(role, uuid, displayParentUuid, content, timestamp) {
  return { role, uuid, displayParentUuid, content, timestamp: timestamp || '' };
}

function incidentParentIdSpaceRows() {
  const rows = [row('user', 'u-0', '', 'question 0')];
  for (let index = 1; index < 38; index += 1) {
    const role = index % 2 === 0 ? 'user' : 'assistant';
    rows.push(row(role, `message-${index}`, rows[index - 1].uuid, `${role} ${index}`));
  }
  rows.push(row('assistant', 'final-assistant', 'coding-summary-part-uuid', 'final answer'));
  return rows;
}

function projectionDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE session_message_rows (
      ctm_session_id TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      timestamp TEXT,
      meta TEXT,
      message_uuid TEXT DEFAULT '',
      source_id TEXT NOT NULL DEFAULT 'memda:test',
      kind TEXT NOT NULL DEFAULT 'conversation',
      UNIQUE(ctm_session_id, message_index)
    );
    CREATE TABLE session_message_rows_generations (
      ctm_session_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE memda_history_projection_manifests (
      ctm_session_id TEXT PRIMARY KEY,
      projector_version INTEGER NOT NULL,
      status TEXT NOT NULL,
      projection_epoch INTEGER NOT NULL,
      row_generation INTEGER NOT NULL,
      row_count INTEGER NOT NULL,
      prompt_count INTEGER NOT NULL,
      identity_digest TEXT NOT NULL,
      root_count INTEGER NOT NULL,
      dangling_parent_count INTEGER NOT NULL,
      adopted_parent_count INTEGER NOT NULL DEFAULT 0,
      cycle_count INTEGER NOT NULL,
      duplicate_identity_count INTEGER NOT NULL,
      head_uuid TEXT NOT NULL,
      built_at TEXT NOT NULL,
      error TEXT NOT NULL DEFAULT '',
      diagnostics TEXT NOT NULL DEFAULT '',
      checkpoints TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL DEFAULT 'claude'
    );
  `);
  return db;
}

function persistProjectionManifest(db, sessionId, manifest) {
  db.prepare(`INSERT INTO memda_history_projection_manifests (
    ctm_session_id, projector_version, status, projection_epoch, row_generation,
    row_count, prompt_count, identity_digest, root_count, dangling_parent_count,
    adopted_parent_count, cycle_count, duplicate_identity_count, head_uuid, built_at, error,
    diagnostics, checkpoints
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(ctm_session_id) DO UPDATE SET
    projector_version=excluded.projector_version, status=excluded.status,
    projection_epoch=excluded.projection_epoch, row_generation=excluded.row_generation,
    row_count=excluded.row_count, prompt_count=excluded.prompt_count,
    identity_digest=excluded.identity_digest, root_count=excluded.root_count,
    dangling_parent_count=excluded.dangling_parent_count,
    adopted_parent_count=excluded.adopted_parent_count, cycle_count=excluded.cycle_count,
    duplicate_identity_count=excluded.duplicate_identity_count, head_uuid=excluded.head_uuid,
    built_at=excluded.built_at, error=excluded.error,
    diagnostics=excluded.diagnostics, checkpoints=excluded.checkpoints`).run(
    sessionId, manifest.projectorVersion, manifest.status, manifest.projectionEpoch,
    manifest.rowGeneration || 0, manifest.rowCount, manifest.promptCount,
    manifest.identityDigest, manifest.rootCount, manifest.danglingParentCount,
    manifest.adoptedParentCount || 0,
    manifest.cycleCount, manifest.duplicateIdentityCount, manifest.headUuid,
    manifest.builtAt, manifest.error || '',
    JSON.stringify(manifest.diagnostics || null),
    JSON.stringify(manifest.checkpoints || []),
  );
  return manifest;
}

test('buildProjectionManifest admits a closed acyclic tree and counts identities', () => {
  const manifest = buildProjectionManifest([
    row('user', 'u1', '', 'question', '2026-07-12T01:00:00Z'),
    row('assistant', 'a1', 'u1', 'answer', '2026-07-12T01:00:01Z'),
  ]);

  assert.equal(manifest.valid, true);
  assert.equal(manifest.rowCount, 2);
  assert.equal(manifest.promptCount, 1);
  assert.equal(manifest.rootCount, 1);
  assert.equal(manifest.danglingParentCount, 0);
  assert.equal(manifest.cycleCount, 0);
  assert.equal(manifest.duplicateIdentityCount, 0);
  assert.equal(manifest.headUuid, 'a1');
  assert.match(manifest.identityDigest, /^[a-f0-9]{64}$/);
});

test('buildProjectionManifest rejects a dangling explicit display parent', () => {
  const manifest = buildProjectionManifest([
    row('assistant', 'a1', 'missing', 'answer'),
  ]);

  assert.equal(manifest.valid, false);
  assert.equal(manifest.danglingParentCount, 1);
  assert.equal(manifest.error, 'dangling_display_parent');
});

// The first prompt's display parent was a
// stored runtime-diagnostic row ("[Memda error] Memda failed before producing…") that
// precedes it in the SAME store. Only conversation rows feed the parent identity set, and
// no earlier display row existed to adopt, so that one edge counted as dangling and the
// whole session stayed invalid_structural forever ("Some messages are unavailable ·
// Retry missing range"), every forced rebuild recomputing the same verdict. A parent the
// store holds as a non-displayed row is a known identity, not a missing one: the display
// graph attaches the row to the nearest earlier display row, or makes it a root.
test('a display parent stored as a non-conversation row is a root/adoption, never dangling', () => {
  const diagnostic = {
    role: 'system', uuid: 'd1', displayParentUuid: '', content: '[Memda error] Memda failed before producing a reply',
    kind: 'runtime_diagnostic', timestamp: '2026-05-30T06:05:36.437Z',
  };
  const manifest = buildProjectionManifest([
    diagnostic,
    row('user', 'u1', 'd1', 'take a look at this design', '2026-05-31T02:00:34.837Z'),
    row('assistant', 'a1', 'u1', 'review', '2026-05-31T02:00:40.000Z'),
  ]);
  assert.equal(manifest.danglingParentCount, 0);
  assert.equal(manifest.valid, true);
  assert.equal(manifest.error, '');
  assert.equal(manifest.rootCount, 1);
  assert.equal(manifest.conversationRowCount, 2);

  const later = buildProjectionManifest([
    row('user', 'u0', '', 'first prompt', '2026-05-30T06:00:00.000Z'),
    diagnostic,
    row('user', 'u1', 'd1', 'second prompt', '2026-05-31T02:00:34.837Z'),
  ]);
  assert.equal(later.danglingParentCount, 0);
  assert.equal(later.valid, true);
  assert.equal(later.adoptedParentCount, 1);

  // A parent the store has never seen is still a structural defect.
  const missing = buildProjectionManifest([row('assistant', 'a1', 'missing', 'answer')]);
  assert.equal(missing.danglingParentCount, 1);
  assert.equal(missing.error, 'dangling_display_parent');
});

test('39-row incident shape adopts a provider-part parent to the nearest earlier display row', () => {
  const manifest = buildProjectionManifest(incidentParentIdSpaceRows());

  assert.equal(manifest.valid, true);
  assert.equal(manifest.rowCount, 39);
  assert.equal(manifest.danglingParentCount, 0);
  assert.equal(manifest.adoptedParentCount, 1);
  assert.equal(manifest.diagnostics.adoptedParentCount, 1);
});

test('projection persistence stores adopted parent count in the manifest column', () => {
  const db = projectionDb();
  const manifest = buildProjectionManifest([
    row('user', 'u1', '', 'question'),
    row('assistant', 'a1', 'provider-part-id', 'answer'),
  ]);
  persistProjectionManifest(db, 'adopted-parent', manifest);

  const stored = db.prepare(`SELECT adopted_parent_count
    FROM memda_history_projection_manifests WHERE ctm_session_id = ?`).get('adopted-parent');
  assert.equal(stored.adopted_parent_count, 1);
  assert.equal(getProjectionManifest(db, 'adopted-parent').adoptedParentCount, 1);
  db.close();
});

test('parent adoption flag off preserves the structural verdict', () => {
  const prior = process.env.CTM_MEMDA_PARENT_ADOPTION;
  process.env.CTM_MEMDA_PARENT_ADOPTION = '0';
  try {
    const manifest = buildProjectionManifest(incidentParentIdSpaceRows());
    assert.equal(manifest.valid, false);
    assert.equal(manifest.danglingParentCount, 1);
  } finally {
    if (prior === undefined) delete process.env.CTM_MEMDA_PARENT_ADOPTION;
    else process.env.CTM_MEMDA_PARENT_ADOPTION = prior;
  }
});

test('buildProjectionManifest rejects cycles and duplicate durable identities', () => {
  const cyclic = buildProjectionManifest([
    row('user', 'u1', 'a1', 'question'),
    row('assistant', 'a1', 'u1', 'answer'),
  ]);
  assert.equal(cyclic.valid, false);
  assert.equal(cyclic.cycleCount, 1);

  const duplicate = buildProjectionManifest([
    row('user', 'u1', '', 'question'),
    row('user', 'u1', '', 'question replay'),
  ]);
  assert.equal(duplicate.valid, false);
  assert.equal(duplicate.duplicateIdentityCount, 1);
});

test('projectionIdentity matches the row-store stable content identity fallback', () => {
  assert.equal(projectionIdentity(row('user', 'u1', '', 'q')), 'u1');
  assert.match(projectionIdentity({ role: 'system', content: 'ready', timestamp: '2026-07-12T01:00:00Z' }), /^[a-f0-9]{40}$/);
});

test('stored durable UUID is authoritative for manifests while display UUID remains intact', () => {
  const db = projectionDb();
  db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid)
    VALUES ('s', 0, 'user', 'hello', '2026-01-01T00:00:00Z', ?, 'durable-sha')`
  ).run(JSON.stringify({ uuid: 'provider-display-uuid' }));

  const [message] = storedProjectionMessages(db, 's');
  assert.equal(message.uuid, 'provider-display-uuid');
  assert.equal(message.durableUuid, 'durable-sha');
  assert.equal(projectionIdentity(message), 'durable-sha');
  assert.equal(buildProjectionManifest([message]).headUuid, 'provider-display-uuid');
});

test('publication fence is valid only after row count and generation match', () => {
  const db = projectionDb();
  const sessionId = 'projection-session';
  const messages = [
    row('user', 'u1', '', 'question'),
    row('assistant', 'a1', 'u1', 'answer'),
  ];
  const build = beginProjectionBuild(db, sessionId, messages);
  persistProjectionManifest(db, sessionId, build);
  assert.equal(build.valid, true);
  assert.equal(getProjectionManifest(db, sessionId).status, 'building');

  const insert = db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  messages.forEach((message, index) => insert.run(
    sessionId, index, message.role, message.content, message.timestamp,
    JSON.stringify(message), projectionIdentity(message),
  ));
  db.prepare('INSERT INTO session_message_rows_generations (ctm_session_id, generation) VALUES (?, ?)').run(sessionId, 7);

  const completed = persistProjectionManifest(db, sessionId, completeProjectionBuild(db, sessionId, build));
  assert.equal(completed.valid, true);
  assert.equal(completed.status, 'valid');
  assert.equal(completed.rowGeneration, 7);
  assert.equal(completed.rowCount, 2);
  assert.equal(completed.projectorVersion, MEMDA_HISTORY_PROJECTOR_VERSION);
  db.close();
});

test('publication fence rejects a stored projection whose committed identity order differs', () => {
  const db = projectionDb();
  const sessionId = 'projection-order-mismatch';
  const messages = [
    row('user', 'u1', '', 'question'),
    row('assistant', 'a1', 'u1', 'answer'),
  ];
  const build = beginProjectionBuild(db, sessionId, messages);
  const insert = db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  [...messages].reverse().forEach((message, index) => insert.run(
    sessionId, index, message.role, message.content, message.timestamp,
    JSON.stringify(message), projectionIdentity(message),
  ));
  db.prepare('INSERT INTO session_message_rows_generations (ctm_session_id, generation) VALUES (?, 1)')
    .run(sessionId);

  const completed = completeProjectionBuild(db, sessionId, build);
  assert.equal(completed.valid, false);
  assert.equal(completed.status, 'invalid_transient');
  assert.equal(completed.error, 'materialized_order_mismatch');
  db.close();
});

test('bounded automatic repair upgrades a stale projector manifest from durable rows', () => {
  const db = projectionDb();
  const sessionId = 'projection-upgrade';
  db.prepare("INSERT INTO ctm_sessions (id, provider) VALUES (?, 'memda')").run(sessionId);
  const messages = [
    row('user', 'u1', '', 'question'),
    row('assistant', 'a1', 'u1', 'answer'),
  ];
  const insert = db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  messages.forEach((message, index) => insert.run(
    sessionId,
    index,
    message.role,
    message.content,
    message.timestamp,
    JSON.stringify(message),
    projectionIdentity(message),
  ));
  db.prepare('INSERT INTO session_message_rows_generations (ctm_session_id, generation) VALUES (?, 4)')
    .run(sessionId);
  const stale = buildProjectionManifest(messages, { projectorVersion: 6, projectionEpoch: 2 });
  persistProjectionManifest(db, sessionId, {
    ...stale,
    status: 'valid',
    rowGeneration: 4,
  });
  assert.equal(getProjectionManifest(db, sessionId).valid, false, 'old projector is not admitted');

  const repaired = repairProjectionManifestsBatch(db, { limit: 1 });
  assert.equal(repaired.repaired, 1);
  assert.equal(repaired.complete, true);
  assert.equal(repaired.results[0].sessionId, sessionId);
  const current = getProjectionManifest(db, sessionId);
  assert.equal(current.projectorVersion, MEMDA_HISTORY_PROJECTOR_VERSION);
  assert.equal(current.valid, true);
  assert.equal(current.rowGeneration, 4);
  assert.equal(current.rowCount, 2);
  db.close();
});

test('forced rebuild persists one row-generation evidence stamp', () => {
  const db = projectionDb();
  const sessionId = 'forced-evidence';
  db.prepare("INSERT INTO ctm_sessions (id, provider) VALUES (?, 'memda')").run(sessionId);
  db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid, source_id)
    VALUES (?, 0, 'user', 'question', '', ?, 'u1', 'memda:test')`)
    .run(sessionId, JSON.stringify(row('user', 'u1', '', 'question')));
  db.prepare('INSERT INTO session_message_rows_generations (ctm_session_id, generation) VALUES (?, 7)')
    .run(sessionId);

  const result = repairProjectionManifestsBatch(db, {
    sessionId,
    force: true,
    forceEvidence: true,
  });
  assert.equal(result.repaired, 1);
  const manifest = getProjectionManifest(db, sessionId);
  assert.equal(manifest.diagnostics.forcedRebuild.rowGeneration, 7);
  assert.match(manifest.diagnostics.forcedRebuild.at, /^\d{4}-\d{2}-\d{2}T/);
  db.close();
});

test('automatic repair uses split-domain handles and never fabricates schema success', () => {
  const firehoseDb = projectionDb();
  firehoseDb.exec('DROP TABLE ctm_sessions');
  const coreDb = new Database(':memory:');
  coreDb.exec(`CREATE TABLE ctm_sessions (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT 'memda'
  )`);
  const sessionId = 'split-projection-repair';
  coreDb.prepare("INSERT INTO ctm_sessions (id, provider) VALUES (?, 'memda')").run(sessionId);
  firehoseDb.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid, source_id)
    VALUES (?, 0, 'user', 'question', '', ?, 'user-1', 'memda:split-projection-repair')`
  ).run(sessionId, JSON.stringify(row('user', 'user-1', '', 'question')));
  firehoseDb.prepare('INSERT INTO session_message_rows_generations (ctm_session_id, generation) VALUES (?, 3)')
    .run(sessionId);

  const repaired = repairProjectionManifestsBatch(firehoseDb, { coreDb, limit: 1 });
  assert.equal(repaired.repaired, 1);
  assert.equal(getProjectionManifest(firehoseDb, sessionId).valid, true);

  firehoseDb.exec('DROP TABLE session_message_rows_generations');
  assert.throws(
    () => repairProjectionManifestsBatch(firehoseDb, { coreDb }),
    (error) => error?.code === 'PROJECTION_REPAIR_SCHEMA_UNAVAILABLE'
      && error.missingTables.includes('session_message_rows_generations'),
  );
  coreDb.close();
  firehoseDb.close();
});

test('projection health reads invalid and stale manifest truth without a repair run', () => {
  const db = projectionDb();
  const old = '2026-07-30T00:00:00.000Z';
  for (const [sessionId, status, generation, manifestGeneration] of [
    ['invalid-health', 'invalid_structural', 2, 2],
    ['stale-health', 'valid', 4, 1],
  ]) {
    db.prepare(`INSERT INTO session_message_rows
      (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid, source_id)
      VALUES (?, 0, 'user', 'question', '', '{}', ?, ?)`
    ).run(sessionId, `${sessionId}-uuid`, `memda:${sessionId}`);
    db.prepare('INSERT INTO session_message_rows_generations (ctm_session_id, generation) VALUES (?, ?)')
      .run(sessionId, generation);
    const manifest = buildProjectionManifest([row('user', `${sessionId}-uuid`, '', 'question')]);
    persistProjectionManifest(db, sessionId, {
      ...manifest,
      status,
      valid: status === 'valid',
      rowGeneration: manifestGeneration,
      builtAt: old,
      error: status === 'valid' ? '' : 'dangling_display_parent',
    });
  }

  const health = projectionManifestHealth(db, { nowMs: Date.parse('2026-08-01T00:00:00.000Z') });
  assert.equal(health.invalidManifests.reduce((sum, item) => sum + item.count, 0), 2);
  assert.equal(health.alert, true);
  assert.ok(health.invalidManifests.some((item) => item.status === 'invalid_structural'));
  assert.ok(health.invalidManifests.some((item) => item.error === 'row_generation_mismatch'));
  db.close();
});

test('a suspect manifest counts toward the alert set and its own suspectManifests field', () => {
  // Before this fix, 'suspect' matched
  // none of the health query's WHEN clauses (it is neither 'invalid'/'invalid_%' nor a
  // self-comparison mismatch when the row store and manifest already agree), so a session
  // stuck 'suspect' was invisible to both the 15-min service alert and the metrics endpoint.
  const db = projectionDb();
  const old = '2026-07-30T00:00:00.000Z';
  const sessionId = 'suspect-health';
  db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid, source_id)
    VALUES (?, 0, 'user', 'question', '', '{}', ?, ?)`
  ).run(sessionId, `${sessionId}-uuid`, `memda:${sessionId}`);
  db.prepare('INSERT INTO session_message_rows_generations (ctm_session_id, generation) VALUES (?, 1)')
    .run(sessionId);
  const manifest = buildProjectionManifest([row('user', `${sessionId}-uuid`, '', 'question')]);
  persistProjectionManifest(db, sessionId, {
    ...manifest,
    status: 'suspect',
    valid: false,
    rowGeneration: 1,
    builtAt: old,
    error: 'source_progress_suspect',
  });

  const health = projectionManifestHealth(db, { nowMs: Date.parse('2026-08-01T00:00:00.000Z') });
  assert.equal(health.alert, true, 'a stale suspect manifest must trip the same 15-min alert as invalid ones');
  assert.equal(health.suspectManifests, 1);
  assert.ok(health.invalidManifests.some((item) => item.status === 'suspect' && item.error === 'source_progress_suspect'));
  db.close();
});

test('automatic repair records a current invalid topology once instead of retrying forever', () => {
  const db = projectionDb();
  const sessionId = 'projection-invalid-repair';
  db.prepare("INSERT INTO ctm_sessions (id, provider) VALUES (?, 'memda')").run(sessionId);
  const message = row('assistant', 'a1', 'missing', 'orphan answer');
  db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid)
    VALUES (?, 0, ?, ?, ?, ?, ?)`
  ).run(sessionId, message.role, message.content, message.timestamp, JSON.stringify(message), message.uuid);
  db.prepare('INSERT INTO session_message_rows_generations (ctm_session_id, generation) VALUES (?, 9)')
    .run(sessionId);

  const repaired = repairProjectionManifestsBatch(db, { limit: 1 });
  assert.equal(repaired.repaired, 1);
  const invalid = getProjectionManifest(db, sessionId);
  assert.equal(invalid.valid, false);
  assert.equal(invalid.status, 'invalid_structural');
  assert.equal(invalid.error, 'dangling_display_parent');
  assert.equal(invalid.rowGeneration, 9);
  assert.equal(invalid.rowCount, 1);

  const settled = repairProjectionManifestsBatch(db, { limit: 1 });
  assert.equal(settled.repaired, 0);
  assert.equal(settled.complete, true);
  db.close();
});

test('invalid input is recorded without touching admitted rows', () => {
  const db = projectionDb();
  const sessionId = 'projection-invalid';
  db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid)
    VALUES (?, 0, 'user', 'old', '', '{}', 'old-u')`).run(sessionId);

  const build = beginProjectionBuild(db, sessionId, [row('assistant', 'a1', 'missing', 'answer')]);
  persistProjectionManifest(db, sessionId, build);

  assert.equal(build.valid, false);
  assert.equal(getProjectionManifest(db, sessionId).status, 'invalid_structural');
  assert.equal(db.prepare('SELECT text FROM session_message_rows WHERE ctm_session_id = ?').get(sessionId).text, 'old');
  db.close();
});

test('pure append keeps projection epoch while a rewritten prefix increments it', () => {
  const db = projectionDb();
  const sessionId = 'projection-epoch';
  const initial = [row('user', 'u1', '', 'question')];
  let build = beginProjectionBuild(db, sessionId, initial);
  persistProjectionManifest(db, sessionId, build);
  db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid)
    VALUES (?, 0, 'user', 'question', '', ?, 'u1')`).run(sessionId, JSON.stringify(initial[0]));
  db.prepare('INSERT INTO session_message_rows_generations (ctm_session_id, generation) VALUES (?, 1)').run(sessionId);
  persistProjectionManifest(db, sessionId, completeProjectionBuild(db, sessionId, build));
  assert.equal(getProjectionManifest(db, sessionId).projectionEpoch, 1);

  build = beginProjectionBuild(db, sessionId, initial.concat(row('assistant', 'a1', 'u1', 'answer')));
  assert.equal(build.projectionEpoch, 1);
  persistProjectionManifest(db, sessionId, { ...build, status: 'valid' });
  build = beginProjectionBuild(db, sessionId, [row('user', 'u2', '', 'rewritten')]);
  assert.equal(build.projectionEpoch, 2);
  db.close();
});

test('incremental manifest extension rejects a replay that does not grow durable rows', () => {
  const db = projectionDb();
  const sessionId = 'projection-replayed-append';
  const initial = [
    row('user', 'u1', '', 'question'),
    row('assistant', 'a1', 'u1', 'answer'),
  ];
  const insert = db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  initial.forEach((message, index) => insert.run(
    sessionId, index, message.role, message.content, message.timestamp,
    JSON.stringify(message), projectionIdentity(message),
  ));
  db.prepare('INSERT INTO session_message_rows_generations (ctm_session_id, generation) VALUES (?, 1)')
    .run(sessionId);
  const build = beginProjectionBuild(db, sessionId, initial);
  persistProjectionManifest(db, sessionId, completeProjectionBuild(db, sessionId, build));

  const replayed = extendProjectionManifest(
    db,
    sessionId,
    [row('assistant', 'a2', 'a1', 'new answer')],
    { rowsInserted: 0, rowsUpdated: 1 },
  );
  assert.equal(replayed.valid, false);
  assert.equal(replayed.error, 'append_row_count_mismatch');
  db.close();
});

test('incremental manifest extension validates only the committed delta and rolls checkpoints', () => {
  const db = projectionDb();
  const sessionId = 'projection-delta-only';
  const initial = Array.from({ length: 100 }, (_, index) => row(
    index % 2 === 0 ? 'user' : 'assistant',
    `initial-${index}`,
    index === 0 ? '' : `initial-${index - 1}`,
    `initial ${index}`,
    `2026-07-29T10:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}Z`,
  ));
  const insert = db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  initial.forEach((message, index) => insert.run(
    sessionId, index, message.role, message.content, message.timestamp,
    JSON.stringify(message), projectionIdentity(message),
  ));
  db.prepare('INSERT INTO session_message_rows_generations (ctm_session_id, generation) VALUES (?, 1)')
    .run(sessionId);
  const initialBuild = beginProjectionBuild(db, sessionId, initial);
  persistProjectionManifest(db, sessionId, completeProjectionBuild(db, sessionId, initialBuild));

  const delta = [
    row('user', 'delta-u', 'initial-99', 'follow up', '2026-07-29T12:00:00Z'),
    row('assistant', 'delta-a', 'delta-u', 'reply', '2026-07-29T12:00:01Z'),
  ];
  delta.forEach((message, offset) => insert.run(
    sessionId, initial.length + offset, message.role, message.content, message.timestamp,
    JSON.stringify(message), projectionIdentity(message),
  ));
  db.prepare('UPDATE session_message_rows_generations SET generation = 2 WHERE ctm_session_id = ?')
    .run(sessionId);

  const statements = [];
  const tracedDb = {
    prepare(sql) {
      statements.push(String(sql));
      return db.prepare(sql);
    },
  };
  const extended = extendProjectionManifest(tracedDb, sessionId, delta, {
    rowsInserted: delta.length,
    rowsUpdated: 0,
  });
  assert.equal(extended.valid, true);
  assert.equal(extended.rowCount, 102);
  assert.equal(extended.promptCount, 51);
  assert.equal(extended.headUuid, 'delta-a');
  assert.equal(extended.checkpoints.length, 1);
  assert.ok(
    statements.every((sql) => !/FROM session_message_rows WHERE ctm_session_id = \? ORDER BY message_index ASC/.test(sql)),
    'append validation never loads the full durable history',
  );
  db.close();
});

test('incremental mismatch keeps the session fence and records bounded digest diagnostics', () => {
  const db = projectionDb();
  const sessionId = 'projection-mismatch-diagnostics';
  const initial = [
    row('user', 'u1', '', 'question'),
    row('assistant', 'a1', 'u1', 'answer'),
  ];
  const insert = db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  initial.forEach((message, index) => insert.run(
    sessionId, index, message.role, message.content, message.timestamp,
    JSON.stringify(message), projectionIdentity(message),
  ));
  db.prepare('INSERT INTO session_message_rows_generations (ctm_session_id, generation) VALUES (?, 1)')
    .run(sessionId);
  const initialBuild = beginProjectionBuild(db, sessionId, initial);
  persistProjectionManifest(db, sessionId, completeProjectionBuild(db, sessionId, initialBuild));

  const expected = [
    row('user', 'u2', '', 'second question'),
    row('assistant', 'a2', 'u2', 'second answer'),
  ];
  [...expected].reverse().forEach((message, offset) => insert.run(
    sessionId, initial.length + offset, message.role, message.content, message.timestamp,
    JSON.stringify(message), projectionIdentity(message),
  ));
  db.prepare('UPDATE session_message_rows_generations SET generation = 2 WHERE ctm_session_id = ?')
    .run(sessionId);

  const mismatch = extendProjectionManifest(db, sessionId, expected, {
    rowsInserted: expected.length,
    rowsUpdated: 0,
  });
  assert.equal(mismatch.status, 'invalid_transient');
  assert.equal(mismatch.error, 'materialized_order_mismatch');
  assert.equal(mismatch.rowCount, 4);
  assert.equal(mismatch.rowGeneration, 2);
  assert.match(mismatch.diagnostics.expectedDigest, /^[a-f0-9]{64}$/);
  assert.match(mismatch.diagnostics.actualDigest, /^[a-f0-9]{64}$/);
  assert.notEqual(mismatch.diagnostics.expectedDigest, mismatch.diagnostics.actualDigest);
  assert.equal(mismatch.diagnostics.priorRowCount, 2);
  assert.equal(mismatch.diagnostics.deltaRowCount, 2);
  assert.ok(JSON.stringify(mismatch.diagnostics).length <= 2048);
  db.close();
});

test('a damaged tail recovers to the last verified checkpoint without deleting audit rows', () => {
  const db = projectionDb();
  const sessionId = 'projection-checkpoint-recovery';
  db.prepare("INSERT INTO ctm_sessions (id, provider) VALUES (?, 'memda')").run(sessionId);
  const initial = Array.from({ length: 100 }, (_, index) => row(
    index % 2 === 0 ? 'user' : 'assistant',
    `checkpoint-${index}`,
    index === 0 ? '' : `checkpoint-${index - 1}`,
    `checkpoint ${index}`,
  ));
  const insert = db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  initial.forEach((message, index) => insert.run(
    sessionId, index, message.role, message.content, message.timestamp,
    JSON.stringify(message), projectionIdentity(message),
  ));
  db.prepare('INSERT INTO session_message_rows_generations (ctm_session_id, generation) VALUES (?, 1)')
    .run(sessionId);
  const initialBuild = beginProjectionBuild(db, sessionId, initial);
  persistProjectionManifest(db, sessionId, completeProjectionBuild(db, sessionId, initialBuild));

  const damaged = row('assistant', 'damaged-tail', 'missing-parent', 'damaged tail');
  insert.run(
    sessionId, 100, damaged.role, damaged.content, damaged.timestamp,
    JSON.stringify(damaged), damaged.uuid,
  );
  db.prepare('UPDATE session_message_rows_generations SET generation = 2 WHERE ctm_session_id = ?')
    .run(sessionId);
  const invalid = extendProjectionManifest(db, sessionId, [damaged], {
    rowsInserted: 1,
    rowsUpdated: 0,
  });
  assert.equal(invalid.status, 'invalid_structural');
  persistProjectionManifest(db, sessionId, invalid);

  const priorAdoption = process.env.CTM_MEMDA_PARENT_ADOPTION;
  process.env.CTM_MEMDA_PARENT_ADOPTION = '0';
  const repaired = repairProjectionManifestsBatch(db, { sessionId, force: true });
  if (priorAdoption === undefined) delete process.env.CTM_MEMDA_PARENT_ADOPTION;
  else process.env.CTM_MEMDA_PARENT_ADOPTION = priorAdoption;
  assert.equal(repaired.repaired, 1);
  const recovered = getProjectionManifest(db, sessionId);
  assert.equal(recovered.valid, true);
  assert.equal(recovered.status, 'valid');
  assert.equal(recovered.rowCount, 101, 'the publication fence still covers every durable row');
  assert.equal(recovered.diagnostics.recovery.recoveredToRowIndex, 99);
  assert.equal(recovered.diagnostics.recovery.excludedTailCount, 1);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM session_message_rows WHERE ctm_session_id = ?')
      .get(sessionId).n,
    101,
    'checkpoint recovery never deletes the damaged audit tail',
  );

  const later = row('user', 'later-valid-row', '', 'later question');
  insert.run(
    sessionId, 101, later.role, later.content, later.timestamp,
    JSON.stringify(later), later.uuid,
  );
  db.prepare('UPDATE session_message_rows_generations SET generation = 3 WHERE ctm_session_id = ?')
    .run(sessionId);
  const extended = extendProjectionManifest(db, sessionId, [later], {
    rowsInserted: 1,
    rowsUpdated: 0,
  });
  assert.equal(extended.status, 'valid');
  assert.equal(
    extended.identityDigest,
    recovered.identityDigest,
    'rows after a damaged tail remain outside the verified conversation prefix',
  );
  assert.equal(extended.diagnostics.recovery.excludedTailCount, 2);
  db.close();
});

test('repair selects a same-generation transient manifest but leaves structural damage fenced', () => {
  const db = projectionDb();
  const insert = db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const sessionId of ['transient-session', 'structural-session']) {
    db.prepare("INSERT INTO ctm_sessions (id, provider) VALUES (?, 'memda')").run(sessionId);
    const message = row(
      'user',
      `${sessionId}-u`,
      sessionId === 'structural-session' ? 'missing-parent' : '',
      'question',
    );
    insert.run(sessionId, 0, message.role, message.content, '', JSON.stringify(message), message.uuid);
    db.prepare('INSERT INTO session_message_rows_generations (ctm_session_id, generation) VALUES (?, 7)')
      .run(sessionId);
    const manifest = buildProjectionManifest([message]);
    persistProjectionManifest(db, sessionId, {
      ...manifest,
      status: sessionId === 'transient-session' ? 'invalid_transient' : 'invalid_structural',
      valid: false,
      error: sessionId === 'transient-session' ? 'materialized_order_mismatch' : 'dangling_display_parent',
      rowGeneration: 7,
      rowCount: 1,
      builtAt: '2026-01-01T00:00:00.000Z',
    });
  }

  const repaired = repairProjectionManifestsBatch(db, { limit: 10 });
  assert.deepEqual(repaired.results.map((result) => result.sessionId), ['transient-session']);
  assert.equal(getProjectionManifest(db, 'transient-session').status, 'valid');
  assert.equal(getProjectionManifest(db, 'structural-session').status, 'invalid_structural');

  const forced = repairProjectionManifestsBatch(db, {
    sessionId: 'structural-session',
    force: true,
  });
  assert.equal(forced.results[0].status, 'invalid_structural');
  const structural = getProjectionManifest(db, 'structural-session');
  assert.equal(structural.status, 'invalid_structural');
  assert.equal(structural.builtAt, '2026-01-01T00:00:00.000Z');
  assert.equal(structural.diagnostics.detectedAt, '2026-01-01T00:00:00.000Z');
  db.close();
});

test('runtime sidecars stay in durable audit rows but do not become conversation roots', () => {
  const rows = [];
  for (let thread = 0; thread < 5; thread += 1) {
    let parent = '';
    for (let index = 0; index < 8; index += 1) {
      const uuid = `thread-${thread}-${index}`;
      rows.push({
        ...row(index % 2 === 0 ? 'user' : 'assistant', uuid, parent, `message ${uuid}`),
        kind: 'conversation',
      });
      parent = uuid;
    }
  }
  for (let index = 0; index < 85; index += 1) {
    rows.push({
      ...row('system', `runtime-${index}`, '', `Memda runtime: event ${index}`),
      kind: 'runtime_diagnostic',
    });
  }

  const manifest = buildProjectionManifest(rows);
  assert.equal(rows.length, 125, 'fixture retains every audit row');
  assert.equal(manifest.rowCount, 125, 'session fence counts conversation and sidecar rows');
  assert.equal(manifest.conversationRowCount, 40);
  assert.equal(manifest.rootCount, 5);
  assert.equal(manifest.valid, true);
  assert.equal(manifest.checkpoints.length, 1);
  assert.equal(manifest.checkpoints[0].rowIndex, 99);
});

test('the 125-row incident shape clears a stale transient fence in one standing repair', () => {
  const db = projectionDb();
  const sessionId = 'projection-incident-golden';
  db.prepare("INSERT INTO ctm_sessions (id, provider) VALUES (?, 'memda')").run(sessionId);
  const rows = [];
  for (let thread = 0; thread < 5; thread += 1) {
    let parent = '';
    for (let index = 0; index < 8; index += 1) {
      const uuid = `incident-${thread}-${index}`;
      rows.push(row(
        index % 2 === 0 ? 'user' : 'assistant',
        uuid,
        parent,
        `message ${uuid}`,
      ));
      parent = uuid;
    }
  }
  for (let index = 0; index < 85; index += 1) {
    rows.push({
      ...row('system', `incident-runtime-${index}`, '', `Memda runtime: event ${index}`),
      runtimeDiagnostic: { severity: 'info' },
    });
  }
  const insert = db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  rows.forEach((message, index) => insert.run(
    sessionId,
    index,
    message.role,
    message.content,
    message.timestamp,
    JSON.stringify(message),
    projectionIdentity(message),
  ));
  db.prepare('INSERT INTO session_message_rows_generations (ctm_session_id, generation) VALUES (?, 17)')
    .run(sessionId);
  const stale = buildProjectionManifest(rows);
  persistProjectionManifest(db, sessionId, {
    ...stale,
    valid: false,
    status: 'invalid_transient',
    error: 'materialized_order_mismatch',
    rowGeneration: 0,
    rowCount: 1,
  });

  const repaired = repairProjectionManifestsBatch(db, { limit: 1 });
  assert.equal(repaired.repaired, 1);
  const manifest = getProjectionManifest(db, sessionId);
  assert.equal(manifest.status, 'valid');
  assert.equal(manifest.valid, true);
  assert.equal(manifest.rowGeneration, 17);
  assert.equal(manifest.rowCount, 125);
  assert.equal(manifest.rootCount, 5);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM session_message_rows WHERE ctm_session_id = ?')
      .get(sessionId).n,
    125,
  );
  db.close();
});

test('projection health groups invalid manifests and reports the oldest age', () => {
  const db = projectionDb();
  const nowMs = Date.parse('2026-07-29T12:00:00.000Z');
  const base = buildProjectionManifest([row('user', 'u1', '', 'question')]);
  for (const [sessionId, status, error, builtAt] of [
    ['health-1', 'invalid_transient', 'row_count_mismatch', '2026-07-29T11:40:00.000Z'],
    ['health-2', 'invalid_transient', 'row_count_mismatch', '2026-07-29T11:50:00.000Z'],
    ['health-3', 'invalid_structural', 'dangling_display_parent', '2026-07-29T11:55:00.000Z'],
  ]) {
    persistProjectionManifest(db, sessionId, {
      ...base,
      valid: false,
      status,
      error,
      builtAt,
    });
  }

  const health = projectionManifestHealth(db, { nowMs });
  assert.deepEqual(health.invalidManifests, [
    { status: 'invalid_transient', error: 'row_count_mismatch', count: 2 },
    { status: 'invalid_structural', error: 'dangling_display_parent', count: 1 },
  ]);
  assert.equal(health.oldestInvalidAgeSeconds, 1200);
  assert.equal(health.alert, true);
  db.close();
});

test('repair under concurrent read churn stays budgeted and converges after imports', async () => {
  const db = projectionDb();
  const sessionId = 'projection-churn';
  db.prepare("INSERT INTO ctm_sessions (id, provider) VALUES (?, 'memda')").run(sessionId);
  const insert = db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta, message_uuid)
    VALUES (?, ?, ?, ?, '', ?, ?)`);
  const generation = db.prepare(`INSERT INTO session_message_rows_generations
    (ctm_session_id, generation) VALUES (?, ?)
    ON CONFLICT(ctm_session_id) DO UPDATE SET generation=excluded.generation`);
  const messages = [];
  for (let index = 0; index < 2; index += 1) {
    const message = row(index === 0 ? 'user' : 'assistant', `churn-${index}`, '', `message ${index}`);
    messages.push(message);
    insert.run(sessionId, index, message.role, message.content, JSON.stringify(message), message.uuid);
  }
  generation.run(sessionId, 2);
  persistProjectionManifest(db, sessionId, {
    ...buildProjectionManifest(messages),
    status: 'invalid_transient',
    valid: false,
    rowGeneration: 1,
    rowCount: 1,
    error: 'row_count_mismatch',
  });

  const budget = new HistoryRepairBudget({ maxAttempts: 6, windowMs: 60 * 60 * 1000 });
  const cooldown = new HistoryRepairCooldown({ cooldownMs: 60_000 });
  let dispatches = 0;
  let fabricatedSuccesses = 0;
  const reads = [];
  for (let index = 0; index < 50; index += 1) {
    if (index > 0 && index % 10 === 0) {
      const message = row('assistant', `churn-${messages.length}`, '', `message ${messages.length}`);
      messages.push(message);
      insert.run(
        sessionId,
        messages.length - 1,
        message.role,
        message.content,
        JSON.stringify(message),
        message.uuid,
      );
      generation.run(sessionId, messages.length);
    }
    reads.push(Promise.resolve().then(() => {
      const manifest = getProjectionManifest(db, sessionId);
      const currentGeneration = Number(db.prepare(
        'SELECT generation FROM session_message_rows_generations WHERE ctm_session_id = ?'
      ).get(sessionId)?.generation || 0);
      const stale = manifest?.status !== 'valid'
        || manifest.rowGeneration !== currentGeneration
        || manifest.rowCount !== messages.length;
      if (!stale || !cooldown.eligible(sessionId, 1_000) || !budget.consume(sessionId, 1_000)) {
        return { dispatched: false };
      }
      dispatches += 1;
      const result = repairProjectionManifestsBatch(db, { sessionId, force: true });
      if (result.complete === true && result.results.length === 0) fabricatedSuccesses += 1;
      cooldown.recordDispatchSuccess(sessionId, 1_000);
      return { dispatched: true, result };
    }));
  }

  await Promise.all(reads);
  assert.ok(dispatches >= 1);
  assert.ok(dispatches <= 6, 'the hourly repair budget bounds concurrent dispatches');
  assert.equal(fabricatedSuccesses, 0);
  const repaired = getProjectionManifest(db, sessionId);
  assert.equal(repaired.status, 'valid');
  assert.equal(repaired.rowGeneration, messages.length);
  assert.equal(repaired.rowCount, messages.length);
  db.close();
});
