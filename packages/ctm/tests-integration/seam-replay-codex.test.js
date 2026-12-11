'use strict';
// The Codex replay gate and the dated copies
// census, driven from temp directories only: nothing under ~/.memda or ~/.codex is read,
// written or required, and no server, port or store of the real installation is touched.
//
// The fixture is built the way the renderer reads it: a rollout, the renderer's OWN rows for it, and a
// painted-row stretch file whose `seal` records carry those rows as the recorded screen -- so the gate
// re-renders exactly what the fixture sealed. `seal 2` is the same screen with one middle evidence row
// dropped: the proof must collapse to a refusal whose diag reason is `loss` (a row the screen no longer
// shows), which is the shape (the header row) exists to remove.

const { test, after } = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { getRawCodexHistoryWindow } = require('../lib/raw-codex-history-window');
const { encodeLine, fileName } = require('../lib/painted-row-store');
const { runCopies } = require('../bin/seam-replay');
const { runCodex } = require('../bin/seam-replay-codex');

const SCRIPT = path.join(__dirname, '..', 'bin', 'seam-replay.js');
const COLS = 80; // the width the fixture's rows are rendered at
const SID = 'codex-seam-replay-fixture-session'; // deliberately not a real-looking uuid
const SEAL_AT = Date.parse('2026-10-20T10:00:05Z'); // after the fixture rollout's last record
const TAIL_ROWS = 6; // the newest rows of the render the fixture seals
const DROP_INDEX = 2; // the middle evidence row seal 2 does not show
const STRIP_ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
// Words only the fixture's own rows carry: none of them is a substring of a report key, so finding one
// in stdout means row text leaked.
const FIXTURE_WORDS = ['stretch', 'revision', 'seals', 'painted', 'identifier', 'counting'];

const roots = [];
function tempRoot(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-${label}-`));
  roots.push(dir);
  return dir;
}
after(() => {
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
});

// --- the Codex fixture ------------------------------------------------------

// An assistant paragraph long enough that its render wraps into several `text` evidence rows at COLS:
// the seal's screen is the render's own tail, so every row of it is evidence the join can prove on.
const PARAGRAPH = [
  'The gate folds every stretch file of the painted row store first, keeping the highest revision',
  'of each row index, then it takes the newest seals from that fold and renders the rollouts with a',
  'size cap that stops at the first record written after the seal, so the render is exactly what the',
  'session held at that moment, and finally it joins the recorded live rows against those rendered',
  'rows through the shipped findJoin, counting proofs, overlaps and refusals without ever printing a',
  'single row of text, a path or a full session identifier to standard output.',
].join(' ');

// A minimal but realistic rollout: the session header, one user prompt, one wrapped assistant answer.
function rolloutText() {
  const records = [
    { timestamp: '2026-10-20T10:00:00Z', type: 'session_meta', payload: { id: 'thread-1', cwd: '/repo', originator: 'codex-tui', cli_version: '0.132.0' } },
    { timestamp: '2026-10-20T10:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'How does the seam replay gate count a Codex screen?' }] } },
    { timestamp: '2026-10-20T10:00:02Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: PARAGRAPH }] } },
  ];
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

// The renderer's own rows for the fixture, ANSI stripped -- what the gate must reproduce.
function renderRows(file) {
  const win = getRawCodexHistoryWindow([{ jsonl_path: file, provider: 'codex' }], {
    sessionId: SID, provider: 'codex', cols: COLS, maxRows: 400, maxBytes: 1 << 20, cursorSecret: 'x'.repeat(40),
  });
  assert.equal(win.state, 'ready', 'the fixture rollout renders');
  assert.equal(win.rows.length, win.items.length, 'rows and items are 1:1');
  return win.rows.map((row) => row.replace(STRIP_ANSI, ''));
}

// One `seal` record in the store's own shape, over the screen `rows`.
function sealRecord(rows, at) {
  return {
    op: 'seal', hi: rows.length, top: 0, end: rows.length, floor: null, reason: 'restart', at,
    ref: { cols: COLS, rows, index: rows.map(() => null), pinned: 0 },
  };
}

// Write one stretch file (the store's own line format, CRC included) holding every seal given.
function writeStretch(dir, n, sid, seals, startedAt = SEAL_AT) {
  fs.mkdirSync(dir, { recursive: true });
  const header = { v: 1, sid, stretch: n, cols: COLS, epoch: n, startedAt, base: 0 };
  fs.writeFileSync(path.join(dir, fileName(n)), [header, ...seals].map(encodeLine).join(''));
}

// A temp `core.db` with the two tables the gate reads, and one codex session pointing at `rollout`.
function writeCoreDb(file, sid, rollout) {
  const db = new Database(file);
  try {
    db.exec('create table ctm_sessions (id text primary key, provider text)');
    db.exec('create table agent_sessions (ctm_session_id text, provider text, jsonl_path text)');
    db.prepare('insert into ctm_sessions (id, provider) values (?, ?)').run(sid, 'codex');
    db.prepare('insert into agent_sessions (ctm_session_id, provider, jsonl_path) values (?, ?, ?)').run(sid, 'codex', rollout);
  } finally {
    db.close();
  }
}

// A store with one codex session directory holding ONE stretch file of two seals: the render's tail,
// and that tail with one middle evidence row dropped.
function codexFixture() {
  const root = tempRoot('seam-codex');
  const store = path.join(root, 'painted-rows');
  const rollout = path.join(root, 'rollout.jsonl');
  const coreDb = path.join(root, 'core.db');
  fs.writeFileSync(rollout, rolloutText());
  const rows = renderRows(rollout);
  const tail = rows.slice(-TAIL_ROWS);
  const missing = tail.filter((_, index) => index !== DROP_INDEX);
  writeStretch(path.join(store, SID), 1, SID, [sealRecord(tail, SEAL_AT), sealRecord(missing, SEAL_AT + 1000)]);
  writeCoreDb(coreDb, SID, rollout);
  return { root, store, rollout, coreDb, rows, tail, missing };
}

// -----------------------------------------------------------------------------

test('the Codex gate proves the sealed screen and refuses the one missing an evidence row', () => {
  const fixture = codexFixture();
  const report = runCodex({ store: fixture.store, coreDb: fixture.coreDb });
  assert.equal(report.mode, 'codex');
  assert.equal(report.until, null, 'no --until means no limit');
  assert.equal(report.per, 40);
  assert.equal(report.sessions, 1);
  assert.equal(report.screens, 2, 'both seals replay');
  assert.equal(report.unreplayable, 0);
  assert.deepEqual(report.byKind, { proven: 1, overlap: 0, none: 1 });
  assert.deepEqual(report.why, { loss: 1 }, 'the dropped row is a loss: the screen no longer shows it');
  assert.equal(report.dup3, 1);
  assert.equal(report.headerRows, 0, 'the sealed tail does not open with the `› ` header row');
  assert.equal(report.hiddenTextRowsNotOnScreen, 0, 'a proof never hides an evidence row');
});

test('the CLI prints counts only and writes nothing', () => {
  const fixture = codexFixture();
  const watched = [fixture.rollout, fixture.coreDb].map((file) => {
    const stat = fs.statSync(file);
    return { file, size: stat.size, mtimeMs: stat.mtimeMs };
  });
  const stdout = execFileSync(process.execPath, [SCRIPT, '--codex', '--store', fixture.store, '--core-db', fixture.coreDb], { encoding: 'utf8' });
  const report = JSON.parse(stdout);
  assert.equal(report.mode, 'codex');
  assert.deepEqual(report.byKind, { proven: 1, overlap: 0, none: 1 });
  assert.equal(report.screens, 2);
  // Privacy (hard): no row text, no rollout path and no session id may reach stdout.
  for (const word of FIXTURE_WORDS) assert.ok(!stdout.includes(word), `stdout must not carry row text: ${word}`);
  for (const row of fixture.tail) {
    const words = row.trim().split(/\s+/).filter((word) => word.length >= 8 && !FIXTURE_WORDS.includes(word));
    for (const word of words) assert.ok(!stdout.includes(word), `stdout must not carry row text: ${word}`);
  }
  assert.ok(!stdout.includes(SID), 'stdout must not carry the session id');
  assert.ok(!stdout.includes(fixture.rollout), 'stdout must not carry a path');
  // the rollout and the core database are read, never written.
  for (const before of watched) {
    const stat = fs.statSync(before.file);
    assert.equal(stat.size, before.size, `${path.basename(before.file)} size unchanged`);
    assert.equal(stat.mtimeMs, before.mtimeMs, `${path.basename(before.file)} mtime unchanged`);
  }
});

test('until before the seals takes none of them', () => {
  const fixture = codexFixture();
  const report = runCodex({ store: fixture.store, coreDb: fixture.coreDb, until: new Date(SEAL_AT - 1000).toISOString() });
  assert.equal(report.until, new Date(SEAL_AT - 1000).toISOString());
  assert.equal(report.sessions, 0, 'a session with no taken seal is not a session');
  assert.equal(report.screens, 0);
  assert.deepEqual(report.byKind, { proven: 0, overlap: 0, none: 0 });
  assert.deepEqual(report.why, {});
  // `--per 1` takes the newest seal only: the screen with the missing row, so the report is a refusal.
  const newest = runCodex({ store: fixture.store, coreDb: fixture.coreDb, per: 1 });
  assert.equal(newest.screens, 1);
  assert.deepEqual(newest.byKind, { proven: 0, overlap: 0, none: 1 });
  assert.deepEqual(newest.why, { loss: 1 });
});

test('since is refused unless the mode is --copies', () => {
  for (const args of [['--since', '2026-10-17T00:00:00Z'], ['--codex', '--since', '2026-10-17T00:00:00Z']]) {
    const run = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 2, `seam-replay.js ${args.join(' ')} must fail`);
    assert.match(run.stderr, /--since is only valid with --copies/);
  }
  const both = spawnSync(process.execPath, [SCRIPT, '--copies', '--codex'], { encoding: 'utf8' });
  assert.equal(both.status, 2, '--copies and --codex are exclusive');
  assert.match(both.stderr, /are exclusive/);
});

// -----------------------------------------------------------------------------

// One foldable stretch writing `row` at two consecutive indices, with a `nothing` break between them:
// the block above the break is repeated AT it, which is exactly one copy run of length 1.
function writeCopyStretch(store, sid, n, startedAt, base, row) {
  const dir = path.join(store, sid);
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    { v: 1, sid, stretch: n, cols: COLS, epoch: n, startedAt, base },
    { r: base, a: row, d: row, t: 0, v: 1 },
    { r: base + 1, a: row, d: row, t: 0, v: 1 },
    { op: 'break', at: base + 1, reason: 'nothing' },
  ];
  fs.writeFileSync(path.join(dir, fileName(n)), lines.map(encodeLine).join(''));
}

test('copies dates every run and counts the ones written since', () => {
  const root = tempRoot('seam-copies');
  const store = path.join(root, 'painted-rows');
  const sid = 'copies-fixture-session';
  const firstAt = Date.parse('2026-10-16T22:00:00Z');
  const secondAt = Date.parse('2026-10-18T10:00:00Z');
  writeCopyStretch(store, sid, 1, firstAt, 0, 'alpha row');
  writeCopyStretch(store, sid, 2, secondAt, 2, 'beta row');
  const since = '2026-10-17T00:00:00Z';

  const report = runCopies({ store, since });
  assert.equal(report.sessions, 1);
  assert.equal(report.runs, 2, 'one run per copying stretch');
  assert.equal(report.since, new Date(Date.parse(since)).toISOString());
  assert.equal(report.runsSince, 1, 'only the run written after --since counts');
  assert.deepEqual(report.topRuns.map((run) => run.writtenAt),
    [new Date(firstAt).toISOString(), new Date(secondAt).toISOString()]);
  assert.deepEqual(report.topRuns.map((run) => run.stretch), [1, 2], 'each run is dated by its own copy');

  // Without --since the report gains nothing but `writtenAt` on the runs.
  const plain = runCopies({ store });
  assert.ok(!('since' in plain) && !('runsSince' in plain));
  assert.deepEqual(plain.topRuns.map((run) => run.writtenAt),
    [new Date(firstAt).toISOString(), new Date(secondAt).toISOString()]);

  // A --since after both runs counts none of them.
  assert.equal(runCopies({ store, since: '2026-10-19T00:00:00Z' }).runsSince, 0);
});

test('a later stretch rewriting a copy\'s same text in place does not re-date the copy', () => {
  // Every restore re-records its screen at the same indices; the copy was CREATED by its first writer.
  // (A copy created by an earlier writer, rewritten unchanged by later restores.)
  const root = tempRoot('seam-copies-rewrite');
  const store = path.join(root, 'painted-rows');
  const sid = 'copies-rewrite-session';
  const createdAt = Date.parse('2026-10-16T22:00:00Z');
  const rewrittenAt = Date.parse('2026-10-19T00:17:00Z');
  writeCopyStretch(store, sid, 1, createdAt, 0, 'gamma row');
  const dir = path.join(store, sid);
  fs.writeFileSync(path.join(dir, fileName(2)), [
    { v: 1, sid, stretch: 2, cols: COLS, epoch: 2, startedAt: rewrittenAt, base: 1 },
    { r: 1, a: 'gamma row', d: 'gamma row', t: 0, v: 1 },
  ].map(encodeLine).join(''));
  const report = runCopies({ store, since: '2026-10-17T00:00:00Z' });
  assert.equal(report.runs, 1);
  assert.equal(report.topRuns[0].writtenAt, new Date(createdAt).toISOString(), 'dated by the first writer of the text');
  assert.equal(report.runsSince, 0, 'a same-text rewrite after --since is no new copy');

  // A stretch at another width overwrites the index with other text, and the next one puts the
  // same text back. The copy has existed since its first writer, so it keeps that date.
  const otherAt = Date.parse('2026-10-18T03:15:43Z');
  const backAt = Date.parse('2026-10-18T03:15:44Z');
  fs.writeFileSync(path.join(dir, fileName(3)), [
    { v: 1, sid, stretch: 3, cols: COLS, epoch: 3, startedAt: otherAt, base: 1 },
    { r: 1, a: 'delta row', d: 'delta row', t: 0, v: 1 },
  ].map(encodeLine).join(''));
  fs.writeFileSync(path.join(dir, fileName(4)), [
    { v: 1, sid, stretch: 4, cols: COLS, epoch: 4, startedAt: backAt, base: 1 },
    { r: 1, a: 'gamma row', d: 'gamma row', t: 0, v: 1 },
  ].map(encodeLine).join(''));
  const again = runCopies({ store, since: '2026-10-17T00:00:00Z' });
  assert.equal(again.runs, 1);
  assert.equal(again.topRuns[0].writtenAt, new Date(createdAt).toISOString(), 'the first-ever writer of the text, not the restorer');
  assert.equal(again.runsSince, 0);
});
