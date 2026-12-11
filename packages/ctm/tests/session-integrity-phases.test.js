'use strict';
// Per-phase timings for the session-integrity scan (measurement only).
//
// On the hub the sessionIntegrityDetect read-pool op runs detectMismatches + auditRelink and
// takes 196-288 s, past the caller's 180 s timeout, so the result is discarded. The single
// `[session-integrity] phases {...}` console line emitted at the end of the run is therefore
// the only attribution that survives, and this file pins its contract:
//   * one line per completed run, emitted from inside the scan (never by the caller),
//   * every expected phase name present, phases partitioning the run's wall time,
//   * the additive `phases` field on the returned result,
//   * CTM_PERF_ATTRIBUTION=0 → no line and no field.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const { detectMismatches } = require('../session-integrity');
const { auditRelink } = require('../lib/relink-audit');

const PHASE_LINE_PREFIX = '[session-integrity] phases ';
const CODEX_AGENT_ID = '5e55fd78-5e55-47e8-84f2-5275d2cd1b19';

// Phases every detectMismatches run reports (lap order). The names are fixed by the lap
// sites, not by the corpus: a run with N rows still reports exactly this set.
const DETECT_PHASES = [
  'load_sessions',
  'build_file_index',
  'timestamp_start_pass',
  'check0_row_prep',
  'check0_codex_alias',
  'check1_missing_file',
  'check2_stale_metadata',
  'check3_timestamp_drift',
  'check4a_slug_mapping',
  'check4b_content_mapping',
  'check5_duplicate_claims',
  'check6_pass1',
  'check6_pass2',
  'check6_orphan_count',
  'check6b_startup_resume',
  'check7_orphan_agents',
  'finalize',
];

const RELINK_PHASES = [
  'startup_tasks_probe',
  'schema_probe',
  'load_startup_rows',
  'load_agent_rows',
  'build_startup_index',
  'tab_loop',
  'build_summary',
  'finalize',
];

function makeDb(dbPath) {
  const db = new Database(dbPath);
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
      ctm_session_id TEXT PRIMARY KEY, agent_session_id TEXT, cmd TEXT,
      args TEXT DEFAULT '[]', label TEXT DEFAULT '', cwd TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  return db;
}

function writeClaudeJsonl(dir, sessionId, text, timestamp = '2026-04-01T12:00:00.000Z') {
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  const rows = [
    { type: 'user', timestamp, message: { role: 'user', content: [{ type: 'text', text }] } },
  ];
  fs.writeFileSync(filePath, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return filePath;
}

function writeCodexRollout(homeDir, threadId) {
  const rolloutDir = path.join(homeDir, '.codex', 'sessions', '2026', '01', '01');
  fs.mkdirSync(rolloutDir, { recursive: true });
  const filePath = path.join(rolloutDir, `rollout-2026-01-01T00-00-00-${threadId}.jsonl`);
  const rows = [
    { timestamp: '2026-01-01T00:00:00.000Z', type: 'session_meta', payload: { id: threadId, cwd: homeDir, timestamp: '2026-01-01T00:00:00.000Z' } },
    { timestamp: '2026-01-01T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex rollout fixture text for the phase attribution test' }] } },
  ];
  fs.writeFileSync(filePath, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return filePath;
}

// One claude tab, one codex tab (so check 6 builds and consults the codex file resolver) and one JSONL on
// disk with no DB row (so the orphan-count phase counts something). Everything lives under
// one temp dir; HOME is redirected there for the duration of a test so the codex lookups
// never read the real ~/.codex tree.
function makeFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integrity-phases-'));
  const homeDir = path.join(tmpDir, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const db = makeDb(path.join(tmpDir, 'fixture.db'));

  const claudeText = 'Implement the phase attribution measurement for the hub integrity scan';
  const claudeFile = writeClaudeJsonl(tmpDir, 'agent-a', claudeText);
  const claudeStat = fs.statSync(claudeFile);
  const codexFile = writeCodexRollout(homeDir, CODEX_AGENT_ID);
  const codexStat = fs.statSync(codexFile);
  const orphanFile = writeClaudeJsonl(tmpDir, 'orphan-agent', 'Orphan transcript whose tab row was never written');

  db.prepare('INSERT INTO ctm_sessions (id, provider, created_at) VALUES (?, ?, ?)').run('ctm-a', 'claude', '2026-04-01 12:00:00');
  db.prepare('INSERT INTO ctm_sessions (id, provider, created_at) VALUES (?, ?, ?)').run('ctm-b', 'codex', '2026-01-01 00:00:00');
  db.prepare(`
    INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path, first_message, file_size, modified_at)
    VALUES (?, ?, 'claude', ?, ?, ?, ?)
  `).run('agent-a', 'ctm-a', claudeFile, claudeText, claudeStat.size, claudeStat.mtime.toISOString());
  db.prepare(`
    INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path, first_message, file_size, modified_at)
    VALUES (?, ?, 'codex', ?, ?, ?, ?)
  `).run(CODEX_AGENT_ID, 'ctm-b', codexFile, 'Codex rollout fixture text for the phase attribution test', codexStat.size, codexStat.mtime.toISOString());
  db.prepare('INSERT INTO startup_tasks (ctm_session_id, agent_session_id, cmd, args, label, cwd) VALUES (?, ?, ?, ?, ?, ?)')
    .run('ctm-b', CODEX_AGENT_ID, 'codex', JSON.stringify(['resume', CODEX_AGENT_ID]), 'codex tab', tmpDir);

  return {
    tmpDir,
    homeDir,
    db,
    sessionFiles: () => [
      { filePath: claudeFile, projectEntry: 'tmp' },
      { filePath: codexFile, projectEntry: 'codex' },
      { filePath: orphanFile, projectEntry: 'tmp' },
    ],
  };
}

function disposeFixture(fixture) {
  try { fixture.db.close(); } catch { /* expected: fixture teardown best-effort */ }
  fs.rmSync(fixture.tmpDir, { recursive: true, force: true });
}

// console.log capture: the phase line is the artefact under test, and it must not leak into
// the runner's TAP output.
function withCapturedLog(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => {
    lines.push(args.map(value => (typeof value === 'string' ? value : JSON.stringify(value))).join(' '));
  };
  try {
    return { result: fn(), lines };
  } finally {
    console.log = original;
  }
}

function phaseLines(lines) {
  return lines.filter(line => line.startsWith(PHASE_LINE_PREFIX));
}

function parsePhaseLine(line) {
  assert.ok(line.startsWith(PHASE_LINE_PREFIX), `unexpected log line: ${line}`);
  return JSON.parse(line.slice(PHASE_LINE_PREFIX.length));
}

function assertPhaseReport(report, scope, expectedNames) {
  assert.equal(report.scope, scope);
  assert.ok(Number.isFinite(report.totalMs) && report.totalMs >= 0, `totalMs ${report.totalMs}`);
  const names = Object.keys(report.phases);
  for (const name of expectedNames) {
    assert.ok(names.includes(name), `${scope}: missing phase ${name} (got ${names.join(', ')})`);
  }
  let sum = 0;
  for (const [name, phase] of Object.entries(report.phases)) {
    assert.ok(Number.isFinite(phase.ms) && phase.ms >= 0, `${scope}.${name}.ms=${phase.ms}`);
    assert.ok(Number.isInteger(phase.n) && phase.n >= 0, `${scope}.${name}.n=${phase.n}`);
    sum += phase.ms;
  }
  // Each lap closes a segment, so the phases partition the run and share its wall time. This
  // is a tiny corpus, so the ABSOLUTE bound applies: the whole gap is the 0.1 ms rounding of
  // ~20 phases (the 5 % relative bound — 0.05-0.1 ms here — would be tighter than that
  // rounding, hence the either/or in the brief).
  assert.ok(Math.abs(sum - report.totalMs) <= 5, `${scope}: sum ${sum} vs totalMs ${report.totalMs}`);
  assert.ok(sum <= report.totalMs * 1.05 + 1, `${scope}: sum ${sum} exceeds 5% of totalMs ${report.totalMs}`);
  assert.ok(report.counters && typeof report.counters === 'object', `${scope}: counters missing`);
}

test('detectMismatches and auditRelink each log exactly one phases line for a run', () => {
  const fixture = makeFixture();
  const oldHome = process.env.HOME;
  const oldFlag = process.env.CTM_PERF_ATTRIBUTION;
  process.env.HOME = fixture.homeDir;
  delete process.env.CTM_PERF_ATTRIBUTION; // on by default in source
  try {
    const detect = withCapturedLog(() => detectMismatches(fixture.db, fixture.sessionFiles));
    const detectLines = phaseLines(detect.lines);
    assert.equal(detectLines.length, 1, `detect logged ${detectLines.length} phases line(s):\n${detect.lines.join('\n')}`);
    const detectReport = parsePhaseLine(detectLines[0]);
    assertPhaseReport(detectReport, 'detect', DETECT_PHASES);

    // The codex file resolver is built once and consulted per distinct agent_session_id inside
    // check6_pass1/check6_pass2, so both are reported as counters (never as phases, which would
    // double-count the run's time). The per-call findCodexSessionFiles wrapper is gone: one
    // state-DB read and one tree walk per scan replace a lookup per Codex row.
    assert.equal(detectReport.counters.findCodexSessionFiles, undefined, 'the per-call findCodexSessionFiles counter must be gone');
    assert.ok(detectReport.counters.codexResolverBuild, 'codexResolverBuild counter missing');
    assert.equal(detectReport.counters.codexResolverBuild.n, 1, 'expected exactly one resolver build per scan');
    assert.ok(detectReport.counters.codexResolverBuild.ms >= 0);
    assert.ok(detectReport.counters.codexResolverLookups, 'codexResolverLookups counter missing');
    assert.ok(detectReport.counters.codexResolverLookups.n >= 1, 'expected >= 1 resolver lookup');
    assert.ok(detectReport.counters.codexResolverLookups.ms >= 0);

    // additive field: the returned issues array keeps behaving like an array
    assert.ok(Array.isArray(detect.result));
    assert.deepEqual(Object.keys(detect.result.phases).sort(), Object.keys(detectReport.phases).sort());

    const relink = withCapturedLog(() => auditRelink({ db: fixture.db, projectsDir: fixture.tmpDir }));
    const relinkLines = phaseLines(relink.lines);
    assert.equal(relinkLines.length, 1, `relink logged ${relinkLines.length} phases line(s):\n${relink.lines.join('\n')}`);
    const relinkReport = parsePhaseLine(relinkLines[0]);
    assertPhaseReport(relinkReport, 'relink', RELINK_PHASES);
    assert.ok(relinkReport.counters.stat_transcript.n >= 1, 'expected >= 1 transcript stat in the audit');

    // additive field: tabs/summary are untouched by the attribution
    assert.ok(Array.isArray(relink.result.tabs));
    assert.equal(typeof relink.result.summary.total, 'number');
    assert.deepEqual(Object.keys(relink.result.phases).sort(), Object.keys(relinkReport.phases).sort());
  } finally {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldFlag === undefined) delete process.env.CTM_PERF_ATTRIBUTION; else process.env.CTM_PERF_ATTRIBUTION = oldFlag;
    disposeFixture(fixture);
  }
});

test('CTM_PERF_ATTRIBUTION=0 records nothing: no phases field, no log line', () => {
  const fixture = makeFixture();
  const oldHome = process.env.HOME;
  const oldFlag = process.env.CTM_PERF_ATTRIBUTION;
  process.env.HOME = fixture.homeDir;
  try {
    for (const off of ['0', 'false', 'no', 'off']) {
      process.env.CTM_PERF_ATTRIBUTION = off;
      const detect = withCapturedLog(() => detectMismatches(fixture.db, fixture.sessionFiles));
      assert.equal(phaseLines(detect.lines).length, 0, `detect logged a line with CTM_PERF_ATTRIBUTION=${off}`);
      assert.equal(Object.prototype.hasOwnProperty.call(detect.result, 'phases'), false, `detect attached phases with CTM_PERF_ATTRIBUTION=${off}`);

      const relink = withCapturedLog(() => auditRelink({ db: fixture.db, projectsDir: fixture.tmpDir }));
      assert.equal(phaseLines(relink.lines).length, 0, `relink logged a line with CTM_PERF_ATTRIBUTION=${off}`);
      assert.equal(Object.prototype.hasOwnProperty.call(relink.result, 'phases'), false, `relink attached phases with CTM_PERF_ATTRIBUTION=${off}`);
    }
  } finally {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldFlag === undefined) delete process.env.CTM_PERF_ATTRIBUTION; else process.env.CTM_PERF_ATTRIBUTION = oldFlag;
    disposeFixture(fixture);
  }
});
