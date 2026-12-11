'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { detectMismatches, recoverMismatches, reportToTelemetry, runIntegrityCheck, _test } = require('../session-integrity');

function makeDb(tmpDir) {
  const db = new Database(path.join(tmpDir, 'test.db'));
  db.exec(`
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY, provider TEXT DEFAULT 'claude',
      project_path TEXT DEFAULT '', cwd TEXT DEFAULT '', title TEXT DEFAULT '',
      user_renamed INTEGER DEFAULT 0, starred INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT,
      provider TEXT DEFAULT 'claude', project_path TEXT DEFAULT '',
      provider_resume_id TEXT DEFAULT '',
      jsonl_path TEXT DEFAULT '', first_message TEXT DEFAULT '',
      file_size INTEGER DEFAULT 0, modified_at TEXT DEFAULT '',
      hostname TEXT DEFAULT '', model TEXT DEFAULT '', git_branch TEXT DEFAULT '',
      user_msg_count INTEGER DEFAULT 0, slug TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE startup_tasks (
      ctm_session_id TEXT PRIMARY KEY, agent_session_id TEXT
    );
  `);
  return db;
}

function writeClaudeJsonl(tmpDir, sessionId, firstMeaningfulText, timestamp = '2026-04-01T12:00:00.000Z') {
  const filePath = path.join(tmpDir, `${sessionId}.jsonl`);
  const rows = [
    {
      type: 'user',
      timestamp,
      message: { role: 'user', content: '[Request interrupted by user for tool use]' },
    },
    {
      type: 'user',
      timestamp,
      message: { role: 'user', content: [{ type: 'text', text: firstMeaningfulText }] },
    },
  ];
  fs.writeFileSync(filePath, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return filePath;
}

test('session integrity skips interruption placeholder rows when checking content mapping', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integrity-content-'));
  const db = makeDb(tmpDir);
  try {
    const ctmId = 'ctm-content';
    const agentId = 'agent-content';
    const meaningful = 'Implement the following cleanup plan for session integrity startup indexing';
    const filePath = writeClaudeJsonl(tmpDir, agentId, meaningful);
    const stat = fs.statSync(filePath);

    db.prepare('INSERT INTO ctm_sessions (id, created_at) VALUES (?, ?)').run(ctmId, '2026-04-01 12:00:00');
    db.prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, first_message, file_size, modified_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(agentId, ctmId, filePath, meaningful, stat.size, stat.mtime.toISOString());

    const issues = detectMismatches(db, () => [{ filePath, projectEntry: 'tmp' }]);
    assert.equal(issues.some(i => i.type === 'wrong_mapping'), false);
    assert.equal(issues.some(i => i.type === 'timestamp_drift'), false);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('session integrity repairs created_at from JSONL timestamp, not filesystem birthtime', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integrity-time-'));
  const db = makeDb(tmpDir);
  try {
    const ctmId = 'ctm-time';
    const agentId = 'agent-time';
    const meaningful = 'Review startup timestamp cleanup for imported Claude sessions';
    const filePath = writeClaudeJsonl(tmpDir, agentId, meaningful, '2026-04-01T12:00:00.000Z');
    const stat = fs.statSync(filePath);

    db.prepare('INSERT INTO ctm_sessions (id, created_at) VALUES (?, ?)').run(ctmId, '2026-04-29 00:00:00');
    db.prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, first_message, file_size, modified_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(agentId, ctmId, filePath, meaningful, stat.size, stat.mtime.toISOString());

    const result = runIntegrityCheck({
      db,
      getAllSessionFiles: () => [{ filePath, projectEntry: 'tmp' }],
      autoRecover: true,
    });

    assert.equal(result.issues.filter(i => i.type === 'timestamp_drift').length, 1);
    assert.equal(result.recovery.fixed, 1);
    const row = db.prepare('SELECT created_at FROM ctm_sessions WHERE id = ?').get(ctmId);
    assert.equal(row.created_at, '2026-04-01 12:00:00');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('session integrity compares 1:N linked agents against the tab start timestamp', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integrity-lineage-time-'));
  const db = makeDb(tmpDir);
  try {
    const ctmId = 'ctm-lineage';
    const continuationId = 'agent-continuation';
    const rootPath = writeClaudeJsonl(tmpDir, ctmId, 'Original tab prompt', '2026-04-13T21:54:38.000Z');
    const continuationPath = writeClaudeJsonl(tmpDir, continuationId, 'Continuation prompt', '2026-04-23T05:37:43.000Z');
    const rootStat = fs.statSync(rootPath);
    const continuationStat = fs.statSync(continuationPath);

    db.prepare('INSERT INTO ctm_sessions (id, created_at) VALUES (?, ?)').run(ctmId, '2026-04-13 21:54:38');
    db.prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, first_message, file_size, modified_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(ctmId, ctmId, rootPath, 'Original tab prompt', rootStat.size, rootStat.mtime.toISOString());
    db.prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, first_message, file_size, modified_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(continuationId, ctmId, continuationPath, 'Continuation prompt', continuationStat.size, continuationStat.mtime.toISOString());

    const issues = detectMismatches(db, () => [
      { filePath: rootPath, projectEntry: 'tmp' },
      { filePath: continuationPath, projectEntry: 'tmp' },
    ]);
    assert.equal(issues.some(i => i.type === 'timestamp_drift'), false);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('session integrity preserves Memda provider ids with memda UUID filename prefix', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integrity-memda-prefix-'));
  const db = makeDb(tmpDir);
  try {
    const ctmId = '33333333-4444-4555-8666-777777777777';
    const agentId = `memda-${ctmId}`;
    const filePath = path.join(tmpDir, `${agentId}.jsonl`);
    fs.writeFileSync(filePath, [
      JSON.stringify({
        type: 'session_meta',
        provider: 'memda',
        sessionId: ctmId,
        chatSessionId: agentId,
        timestamp: '2026-05-03T10:00:00.000Z',
      }),
      JSON.stringify({
        type: 'user',
        provider: 'memda',
        sessionId: ctmId,
        chatSessionId: agentId,
        timestamp: '2026-05-03T10:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Verify Memda provider session file mapping' }] },
      }),
    ].join('\n') + '\n');
    const stat = fs.statSync(filePath);

    db.prepare('INSERT INTO ctm_sessions (id, provider, created_at) VALUES (?, ?, ?)').run(ctmId, 'memda', '2026-05-03 10:00:00');
    db.prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path, first_message, file_size, modified_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(agentId, ctmId, 'memda', filePath, 'Verify Memda provider session file mapping', stat.size, stat.mtime.toISOString());

    const issues = detectMismatches(db, () => [{ filePath, projectEntry: '__memda__' }]);
    assert.equal(issues.some(i => i.type === 'missing_file'), false);
    assert.equal(issues.some(i => i.type === 'wrong_mapping'), false);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('session integrity telemetry throttles detail events by issue shape', () => {
  _test.resetIntegrityIssueTelemetry();
  const previousDetailTelemetry = process.env.CTM_SESSION_INTEGRITY_DETAIL_TELEMETRY;
  process.env.CTM_SESSION_INTEGRITY_DETAIL_TELEMETRY = '1';
  const events = [];
  const telemetry = {
    track(event, meta) {
      events.push({ event, meta });
    },
  };

  try {
    reportToTelemetry(telemetry, [
      {
        type: 'missing_file',
        severity: 'error',
        sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        details: { path: '/tmp/a.jsonl', provider: 'codex' },
      },
      {
        type: 'missing_file',
        severity: 'error',
        sessionId: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff',
        details: { path: '/tmp/b.jsonl', provider: 'codex' },
      },
    ], { fixed: 0, skipped: 0, actions: [] });

    const detailEvents = events.filter(e => e.event === 'session_integrity_issue');
    assert.equal(detailEvents.length, 1);
    assert.equal(detailEvents[0].meta.session_id, 'aaaaaaaa');
    assert.equal(detailEvents[0].meta.detail_keys, 'path,provider');
    assert.ok(detailEvents[0].meta.details_hash);
    assert.equal(Object.prototype.hasOwnProperty.call(detailEvents[0].meta, 'details'), false);
  } finally {
    if (previousDetailTelemetry === undefined) {
      delete process.env.CTM_SESSION_INTEGRITY_DETAIL_TELEMETRY;
    } else {
      process.env.CTM_SESSION_INTEGRITY_DETAIL_TELEMETRY = previousDetailTelemetry;
    }
    _test.resetIntegrityIssueTelemetry();
  }
});

// ---- wrong_mapping auto-recovery telemetry ----
//
// `recoverMismatches` used to reference a bare `telemetry` identifier that was not a
// parameter or module binding, so the `wrong_mapping_auto_recovered` event threw a
// ReferenceError swallowed by the surrounding `try { … } catch {}` and was never recorded.
// These tests execute the formerly dead branch and assert the observable effect.

// Seeds a tab with a wrongly-linked agent row (slug != canonical) plus a canonical sibling
// row the recovery can re-home onto, matching what detectMismatches' slug detector emits.
function seedWrongMappingFixture(db, tmpDir, { ctmId, badAgent, canonicalAgent, canonicalSlug }) {
  const badPath = writeClaudeJsonl(tmpDir, badAgent, 'Wrong mapping transcript body long enough');
  db.prepare('INSERT INTO ctm_sessions (id, created_at) VALUES (?, ?)').run(ctmId, '2026-04-01 12:00:00');
  db.prepare(`
    INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, slug, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(canonicalAgent, ctmId, writeClaudeJsonl(tmpDir, canonicalAgent, 'Canonical transcript body long enough'), canonicalSlug, '2026-04-01 11:00:00');
  db.prepare(`
    INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, slug, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(badAgent, ctmId, badPath, 'wrong-slug', '2026-04-01 12:00:00');
  return {
    badPath,
    issue: {
      type: 'wrong_mapping',
      severity: 'error',
      sessionId: ctmId,
      details: {
        detector: 'slug_mismatch',
        ctm_session_id: ctmId,
        agent_session_id: badAgent,
        canonical_slug: canonicalSlug,
        agent_slug: 'wrong-slug',
      },
    },
  };
}

test('wrong_mapping auto-recovery records wrong_mapping_auto_recovered telemetry once', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integrity-wrongmap-'));
  const db = makeDb(tmpDir);
  try {
    const ctmId = 'ctm-wrong-map-1';
    const badAgent = 'agent-bad-wrong-map';
    const canonicalAgent = 'agent-canonical-wrong-map';
    const { badPath, issue } = seedWrongMappingFixture(db, tmpDir, {
      ctmId, badAgent, canonicalAgent, canonicalSlug: 'canonical-slug-1',
    });

    const calls = [];
    const telemetry = { track: (event, payload) => calls.push({ event, payload }) };
    const result = recoverMismatches(db, [issue], () => [], { telemetry });

    assert.equal(result.fixed, 1, result.actions.join('|'));
    const events = calls.filter((c) => c.event === 'wrong_mapping_auto_recovered');
    assert.equal(events.length, 1, `expected exactly one wrong_mapping_auto_recovered event, got ${JSON.stringify(calls)}`);
    assert.deepEqual(
      Object.keys(events[0].payload).sort(),
      ['canonical', 'ctm', 'removed', 'replacement'],
    );
    assert.equal(events[0].payload.ctm, ctmId.slice(0, 8));
    assert.equal(events[0].payload.removed, badAgent.slice(0, 8));
    assert.equal(events[0].payload.replacement, canonicalAgent.slice(0, 8));
    assert.equal(events[0].payload.canonical, 'canonical-slug-1');
    // The repair itself still happened (the event is not a substitute for the write).
    assert.equal(db.prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(badAgent).ctm_session_id, badAgent);
    assert.ok(fs.existsSync(badPath));
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('wrong_mapping auto-recovery without opts.telemetry still succeeds and never throws', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integrity-wrongmap-notelem-'));
  const db = makeDb(tmpDir);
  try {
    const ctmId = 'ctm-wrong-map-2';
    const badAgent = 'agent-bad-notelem';
    const canonicalAgent = 'agent-canonical-notelem';
    const { issue } = seedWrongMappingFixture(db, tmpDir, {
      ctmId, badAgent, canonicalAgent, canonicalSlug: 'canonical-slug-2',
    });

    let result;
    assert.doesNotThrow(() => {
      result = recoverMismatches(db, [issue], () => []);
    });
    assert.equal(result.fixed, 1, result.actions.join('|'));
    assert.equal(db.prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(badAgent).ctm_session_id, badAgent);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runIntegrityCheck forwards its telemetry into recoverMismatches end to end', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integrity-wrongmap-e2e-'));
  const db = makeDb(tmpDir);
  try {
    const ctmId = 'ctm-wrong-map-3';
    const badAgent = 'agent-bad-e2e';
    const canonicalAgent = 'agent-canonical-e2e';
    const { badPath } = seedWrongMappingFixture(db, tmpDir, {
      ctmId, badAgent, canonicalAgent, canonicalSlug: 'canonical-slug-3',
    });
    // Detection must flag the seeded row itself, not a hand-built issue object.
    const detected = detectMismatches(db, () => [{ filePath: badPath, projectEntry: 'tmp' }]);
    assert.ok(
      detected.some((i) => i.type === 'wrong_mapping' && i.details?.agent_session_id === badAgent && i.details?.canonical_slug === 'canonical-slug-3'),
      `detection did not produce the seeded wrong_mapping: ${JSON.stringify(detected)}`,
    );

    const events = [];
    const telemetry = { track: (event, payload) => events.push({ event, payload }) };
    const result = runIntegrityCheck({
      db,
      getAllSessionFiles: () => [{ filePath: badPath, projectEntry: 'tmp' }],
      telemetry,
      autoRecover: true,
    });

    assert.ok(result.recovery && result.recovery.fixed >= 1, JSON.stringify(result.recovery));
    const eventsSeen = events.filter((e) => e.event === 'wrong_mapping_auto_recovered');
    assert.equal(eventsSeen.length, 1, `expected the enclosing check's telemetry to receive the event, got ${JSON.stringify(events.map((e) => e.event))}`);
    assert.equal(eventsSeen[0].payload.ctm, ctmId.slice(0, 8));
    assert.equal(eventsSeen[0].payload.canonical, 'canonical-slug-3');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
