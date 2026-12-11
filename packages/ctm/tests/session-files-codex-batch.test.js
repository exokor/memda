'use strict';

// The codex-metadata
// half of the session-file walk. pushCodexSessionFilesAsync/getAllSessionFilesAsync must
// never call readCodexRolloutMetadata synchronously inline in the walk -- metadata comes
// from opts.codexRolloutMetadataBatch (present or absent, resolved or null), and a missing/
// failed batch degrades to filename-derived ids rather than falling back to a sync read.

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { makeTmpCorpusRoot } = require('./helpers/main-sync-io-units');

let tmpDir;
let corpus;
let census;
let perfTracker;

// A codex-only fixture: no ~/.claude/projects, no memda-sessions dir. The full fixture
// corpus (tests/helpers/main-sync-io-units.js) also exercises the CLAUDE walk's
// decodeProjectEntry, which legitimately uses fs.existsSync (unrelated to codex metadata) --
// isolating codex here keeps this gate's zero-sync assertion about exactly the thing
// removed, not a pre-existing sync call in a different walk.
function buildCodexOnlyCorpus(rootDir) {
  const home = path.join(rootDir, 'home');
  const codexSessionsDir = path.join(home, '.codex', 'sessions', '2026', '09', '11');
  fs.mkdirSync(codexSessionsDir, { recursive: true });
  const files = [];
  for (let n = 1; n <= 5; n++) {
    const uuid = `00000000-0000-4000-8000-${String(100 + n).padStart(12, '0')}`;
    const filePath = path.join(codexSessionsDir, `rollout-2026-09-11T10-00-${String(n).padStart(2, '0')}-${uuid}.jsonl`);
    const lines = [
      JSON.stringify({ type: 'session_meta', payload: { id: uuid, cwd: `/Users/example-fixture/ws/${n}`, timestamp: '2026-09-11T10:00:00.000Z', model: 'gpt-5' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: `Fixture prompt ${n}` }, timestamp: '2026-09-11T10:00:01.000Z' }),
    ];
    fs.writeFileSync(filePath, lines.join('\n') + '\n');
    files.push({ filePath, uuid });
  }
  return { home, files };
}

async function withCodexOnlyCorpusEnv(fn) {
  const keys = ['HOME', 'MEMDA_SESSIONS_DIR', 'CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS'];
  const prev = {};
  for (const k of keys) prev[k] = process.env[k];
  process.env.HOME = corpus.home;
  process.env.MEMDA_SESSIONS_DIR = path.join(corpus.home, 'no-memda-sessions-here');
  process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS = '1';
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

before(() => {
  census = require('../lib/sync-io-census');
  perfTracker = require('../lib/perf-tracker');
  census.arm({ census: true });
  assert.ok(census.isEnabled(), 'sync-io census must arm via arm({ census: true })');
  tmpDir = makeTmpCorpusRoot();
  corpus = buildCodexOnlyCorpus(tmpDir);
});

after(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

const CENSUS_CONTEXT = 'unit:walk-async-codex';
const TRIPWIRE_FNS = ['statSync', 'openSync', 'readFileSync', 'existsSync'];

function tripwireCountsForContext(context) {
  const top = census.getTripwireTop({ limit: 256 }).top;
  const out = {};
  for (const row of top) {
    if (row.context !== context) continue;
    out[row.fn] = row.count;
  }
  return out;
}

async function runWalkUnderCensus(sessionUtils, opts) {
  const before2 = tripwireCountsForContext(CENSUS_CONTEXT);
  const wrapped = perfTracker.wrapAsync(CENSUS_CONTEXT, () => sessionUtils.getAllSessionFilesAsync(opts));
  const results = await wrapped();
  const after2 = tripwireCountsForContext(CENSUS_CONTEXT);
  const delta = {};
  for (const fn of TRIPWIRE_FNS) delta[fn] = (after2[fn] || 0) - (before2[fn] || 0);
  return { results, delta };
}

test('walk-async-codex: a synthetic batch fn supplies ids/projectPath and is called with all codex paths in <=64 chunks', async () => {
  const sessionUtils = require('../session-utils');
  const calls = [];
  const batchFn = async (paths) => {
    calls.push(paths);
    assert.ok(paths.length <= 64, 'batch fn must be called in chunks of <=64 paths');
    const map = new Map();
    for (const p of paths) {
      const rolloutId = /rollout-\S+-([0-9a-f-]{36})\.jsonl$/.exec(p)?.[1] || '';
      map.set(p, rolloutId ? { id: `meta-${rolloutId}`, cwd: `/synthetic/${rolloutId}` } : null);
    }
    return map;
  };

  const { results, delta } = await withCodexOnlyCorpusEnv(() => runWalkUnderCensus(sessionUtils, {
    codexRolloutMetadataBatch: batchFn,
  }));

  for (const fn of TRIPWIRE_FNS) assert.equal(delta[fn], 0, `expected 0 ${fn} calls under ${CENSUS_CONTEXT}, got ${delta[fn]}`);
  assert.ok(calls.length > 0, 'batch fn must have been called');
  assert.equal(results.codexMetadataDegraded, undefined, 'a working batch fn must not degrade');

  const codexRows = results.filter((r) => r.projectEntry === 'codex');
  assert.equal(codexRows.length, corpus.files.length);
  for (const row of codexRows) {
    assert.match(row.sessionId, /^meta-/, `expected synthetic meta id, got ${row.sessionId}`);
    assert.match(row.projectPath, /^\/synthetic\//, `expected synthetic cwd, got ${row.projectPath}`);
  }
});

test('walk-async-codex: no batch fn => filename-derived ids, codexMetadataDegraded is set', async () => {
  const sessionUtils = require('../session-utils');
  const { results, delta } = await withCodexOnlyCorpusEnv(() => runWalkUnderCensus(sessionUtils, {}));

  for (const fn of TRIPWIRE_FNS) assert.equal(delta[fn], 0, `expected 0 ${fn} calls under ${CENSUS_CONTEXT}, got ${delta[fn]}`);
  assert.equal(results.codexMetadataDegraded, true, 'no batch fn must set codexMetadataDegraded');
  const codexRows = results.filter((r) => r.projectEntry === 'codex');
  assert.equal(codexRows.length, corpus.files.length);
  for (const row of codexRows) {
    // filename-derived id: the rollout uuid embedded in the fixture file name.
    assert.match(row.sessionId, /^[0-9a-f-]{36}$/, `expected filename-derived uuid id, got ${row.sessionId}`);
  }
});

test('walk-async-codex: a batch fn that returns null degrades to filename ids and sets codexMetadataDegraded', async () => {
  const sessionUtils = require('../session-utils');
  const { results, delta } = await withCodexOnlyCorpusEnv(() => runWalkUnderCensus(sessionUtils, {
    codexRolloutMetadataBatch: async () => null,
  }));

  for (const fn of TRIPWIRE_FNS) assert.equal(delta[fn], 0, `expected 0 ${fn} calls under ${CENSUS_CONTEXT}, got ${delta[fn]}`);
  assert.equal(results.codexMetadataDegraded, true, 'a null-returning batch fn must set codexMetadataDegraded');
  const codexRows = results.filter((r) => r.projectEntry === 'codex');
  assert.equal(codexRows.length, corpus.files.length);
  for (const row of codexRows) {
    assert.match(row.sessionId, /^[0-9a-f-]{36}$/, `expected filename-derived uuid id, got ${row.sessionId}`);
  }
});

test('source guard: server.js builds getAllSessionFilesAsyncOnMain from the off-thread codex walk factory (lib/main-thread-session-walk.js), and every main-thread caller uses it', () => {
  const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(
    serverSource,
    /getAllSessionFilesAsyncOnMain[^=]*=[^=]*createMainThreadSessionWalk\(/,
    'server.js must build getAllSessionFilesAsyncOnMain via createMainThreadSessionWalk',
  );
  const bareCalls = serverSource.match(/getAllSessionFilesAsyncFromUtils\(/g) || [];
  // The only remaining occurrence is passed as a dependency into createMainThreadSessionWalk;
  // no main-thread call site should invoke getAllSessionFilesAsyncFromUtils directly.
  assert.equal(bareCalls.length, 0, `expected zero bare getAllSessionFilesAsyncFromUtils( calls (only passed as a dependency), found ${bareCalls.length}`);

  const walkSource = fs.readFileSync(require.resolve('../lib/main-thread-session-walk.js'), 'utf8');
  assert.match(
    walkSource,
    /codexRolloutMetadataBatch:\s*codexRolloutMetadataBatchOffThread/,
    'getAllSessionFilesAsyncOnMain must wire codexRolloutMetadataBatch to the off-thread batch fn',
  );
});


// getAllSessionFilesAsync({maxFiles}) must page the WHOLE ordered segment sequence
// (sorted Claude project entries → '__memda__' → 'codex' → 'claude-desktop'), not just the
// Claude walk, and its cursor must name the SEGMENT so the Memda/Codex/Desktop tail resumes
// instead of silently restarting the lap at the first Claude project (the frozen-watermark
// defect). This suite drives one fixture HOME through the cursor chain and pins per-segment
// cost (Memda stat, Codex metadata batch) to the rows a page actually EMITS.

describe('bounded, resumable discovery walk', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  const claudeDesktopSessions = require('../lib/claude-desktop-sessions');
  const { getAllSessionFilesAsync, discoveryCursorKey } = require('../session-utils');

  const DESKTOP = claudeDesktopSessions.DESKTOP_PROJECT_ENTRY;

  let homeDir;
  let memdaDir;
  let savedEnv;
  let savedListSessionFileEntries;

  const CLAUDE_LAYOUT = [
    { entry: 'proj-a', files: 3 },
    { entry: 'proj-b', files: 2 },
    { entry: 'proj-c', files: 2 },
  ];
  const CLAUDE_TOTAL = CLAUDE_LAYOUT.reduce((n, p) => n + p.files, 0); // 7
  const MEMDA_COUNT = 5;
  const CODEX_TOTAL = 9;
  const DESKTOP_TOTAL = 2;
  const TOTAL = CLAUDE_TOTAL + MEMDA_COUNT + CODEX_TOTAL + DESKTOP_TOTAL; // 23

  const claudeFiles = []; // absolute paths, in creation (=readdir) order
  const memdaFiles = [];  // absolute paths in sorted (walk) order
  const codexFiles = [];  // absolute paths in sorted (walk) order

  function uuid(n) { return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`; }

  function writeJsonl(filePath, lines) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  }

  function buildFixture() {
    let n = 1;
    for (const { entry, files } of CLAUDE_LAYOUT) {
      for (let i = 0; i < files; i++) {
        const p = path.join(homeDir, '.claude', 'projects', entry, `${uuid(n++)}.jsonl`);
        writeJsonl(p, [{ type: 'user', cwd: `/Users/example-fixture/${entry}`, message: { role: 'user', content: 'hi' } }]);
        claudeFiles.push(p);
      }
    }
    for (let i = 0; i < MEMDA_COUNT; i++) {
      const p = path.join(memdaDir, `${uuid(1000 + i)}.jsonl`);
      writeJsonl(p, [{ type: 'user', provider: 'memda', content: 'hi' }]);
      memdaFiles.push(p);
    }
    memdaFiles.sort();

    // 9 rollouts across two nested date dirs under ~/.codex/sessions (rollouts live in
    // YYYY/MM/DD dirs, so the codex cursor key is the absolute path, not a basename).
    for (let i = 0; i < CODEX_TOTAL; i++) {
      const day = i < 5 ? '11' : '12';
      const sec = String(i).padStart(2, '0');
      const id = uuid(2000 + i);
      const p = path.join(homeDir, '.codex', 'sessions', '2026', '09', day, `rollout-2026-09-${day}T10-00-${sec}-${id}.jsonl`);
      writeJsonl(p, [
        { type: 'session_meta', payload: { id, cwd: `/Users/example-fixture/codex/${i}`, timestamp: `2026-09-${day}T10:00:0${i % 10}.000Z`, model: 'gpt-5' } },
        { type: 'event_msg', payload: { type: 'user_message', message: `p${i}` } },
      ]);
      codexFiles.push(p);
    }
    codexFiles.sort();
  }

  function rolloutId(p) { return /rollout-\S+-([0-9a-f-]{36})\.jsonl$/.exec(p)[1]; }

  function batchFn() {
    return async (paths) => new Map(paths.map((p) => [p, { id: rolloutId(p), cwd: `/cwd/${rolloutId(p)}` }]));
  }

  function entryKey(e) { return `${e.projectEntry}\u0000${discoveryCursorKey(e)}`; }
  function segmentName(e) {
    if (e.projectEntry === DESKTOP) return DESKTOP;
    return e.projectEntry; // '__memda__' | 'codex' | a Claude project entry
  }

  before(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-discovery-bounded-'));
    memdaDir = path.join(homeDir, 'memda-sessions');
    fs.mkdirSync(memdaDir, { recursive: true });
    buildFixture();

    savedEnv = {
      HOME: process.env.HOME,
      MEMDA_SESSIONS_DIR: process.env.MEMDA_SESSIONS_DIR,
      CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS: process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS,
    };
    process.env.HOME = homeDir;
    process.env.MEMDA_SESSIONS_DIR = memdaDir;
    process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS = '1';

    savedListSessionFileEntries = claudeDesktopSessions.listSessionFileEntries;
    claudeDesktopSessions.listSessionFileEntries = () => ([
      { filePath: `/virtual/${uuid(9001)}`, projectPath: '/virtual', projectEntry: DESKTOP, sessionId: 'desk-b' },
      { filePath: `/virtual/${uuid(9002)}`, projectPath: '/virtual', projectEntry: DESKTOP, sessionId: 'desk-a' },
    ]);
  });

  after(() => {
    claudeDesktopSessions.listSessionFileEntries = savedListSessionFileEntries;
    for (const k of Object.keys(savedEnv)) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    try { fs.rmSync(homeDir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  });

  test('maxFiles bounds every page across all segments; the cursor chain visits all 23 once and ends untruncated', async () => {
    const seen = new Map();
    let cursor = null;
    let pages = 0;
    let last;
    do {
      const page = await getAllSessionFilesAsync({ maxFiles: 4, cursor, codexRolloutMetadataBatch: batchFn() });
      pages += 1;
      assert.ok(page.length <= 4, `page ${pages} has ${page.length} > maxFiles entries`);
      assert.ok(page.length >= 1, `page ${pages} is empty`);
      assert.equal(Object.keys(page).includes('truncated'), false, 'truncated must be non-enumerable');
      assert.equal(Object.keys(page).includes('cursor'), false, 'cursor must be non-enumerable');
      for (const e of page) {
        const k = entryKey(e);
        assert.equal(seen.has(k), false, `duplicate entry across pages: ${k}`);
        seen.set(k, e);
      }
      assert.equal(page.truncated, page.cursor !== null, 'truncated true iff a cursor is present');
      if (page.truncated) assert.equal(typeof page.cursor.projectEntry, 'string');
      last = page;
      cursor = page.cursor;
    } while (last.truncated);
    assert.equal(seen.size, TOTAL, `expected ${TOTAL} distinct entries, got ${seen.size}`);
    assert.equal(last.truncated, false, 'the final page must be untruncated');
    assert.equal(last.cursor, null, 'the final page cursor must be null');
    assert.ok(pages > 1, 'fixture must force more than one page');
  });

  test('a codex-segment cursor resumes at the next rollout (not the first Claude project)', async () => {
    const page = await getAllSessionFilesAsync({
      maxFiles: 100,
      cursor: { projectEntry: 'codex', afterFile: codexFiles[2] },
      codexRolloutMetadataBatch: batchFn(),
    });
    assert.equal(page.truncated, false);
    assert.equal(page[0].projectEntry, 'codex', 'resume must land in the codex segment');
    assert.equal(page[0].filePath, codexFiles[3], 'resume must be at the 4th rollout');
    const codexRows = page.filter((e) => e.projectEntry === 'codex').map((e) => e.filePath);
    assert.deepEqual(codexRows, codexFiles.slice(3), 'the remaining rollouts, in order');
    assert.equal(page.filter((e) => e.projectEntry === DESKTOP).length, DESKTOP_TOTAL, 'desktop still follows codex');
    assert.equal(page.length, codexFiles.length - 3 + DESKTOP_TOTAL);
  });

  test('a cursor naming a vanished segment restarts the lap without applying its afterFile', async () => {
    const fresh = await getAllSessionFilesAsync({ maxFiles: 100, codexRolloutMetadataBatch: batchFn() });
    const stale = await getAllSessionFilesAsync({
      maxFiles: 100,
      // 'zzz' sorts after every fixture file name: applied to segment 0 it would skip that whole project.
      cursor: { projectEntry: 'gone-project', afterFile: 'zzz.jsonl' },
      codexRolloutMetadataBatch: batchFn(),
    });
    assert.deepEqual(stale.map((e) => e.filePath), fresh.map((e) => e.filePath));
  });

  test('the codex metadata batch and Memda stat are paid only for emitted rows', async () => {
    const fsp = fs.promises;
    const realStat = fsp.stat;
    let memdaStats = 0;
    fsp.stat = async (...args) => {
      if (String(args[0]).startsWith(`${memdaDir}${path.sep}`)) memdaStats += 1;
      return realStat.apply(fsp, args);
    };
    const batchPaths = [];
    const spy = async (paths) => { for (const p of paths) batchPaths.push(p); return batchFn()(paths); };
    try {
      let cursor = null;
      let last;
      const allBatch = [];
      do {
        batchPaths.length = 0;
        const page = await getAllSessionFilesAsync({ maxFiles: 4, cursor, codexRolloutMetadataBatch: spy });
        const pageCodex = page.filter((e) => e.projectEntry === 'codex').map((e) => e.filePath).sort();
        assert.deepEqual([...batchPaths].sort(), pageCodex,
          'batch fn must be called with exactly the codex rows this page emitted (no over-fetch)');
        allBatch.push(...batchPaths);
        last = page;
        cursor = page.cursor;
      } while (last.truncated);
      assert.deepEqual([...allBatch].sort(), [...codexFiles].sort(), 'every rollout resolved exactly once across the lap');
    } finally {
      fsp.stat = realStat;
    }
    assert.equal(memdaStats, MEMDA_COUNT, `expected one stat per emitted Memda file (${MEMDA_COUNT}), got ${memdaStats}`);
  });

  test('the unbounded call keeps today\'s segment grouping and full corpus', async () => {
    const rows = await getAllSessionFilesAsync({ codexRolloutMetadataBatch: batchFn() });
    assert.equal(rows.length, TOTAL);
    assert.equal(Object.keys(rows).includes('truncated'), false, 'unbounded result has no truncated property');

    const counts = rows.reduce((acc, e) => { acc[segmentName(e)] = (acc[segmentName(e)] || 0) + 1; return acc; }, {});
    for (const { entry, files } of CLAUDE_LAYOUT) assert.equal(counts[entry], files);
    assert.equal(counts.__memda__, MEMDA_COUNT);
    assert.equal(counts.codex, CODEX_TOTAL);
    assert.equal(counts[DESKTOP], DESKTOP_TOTAL);

    // Segment grouping order: all Claude project blocks first (each project contiguous), then the
    // Memda block, then Codex, then Desktop. (Within a segment the order is readdir/DFS order, so
    // this asserts grouping + set, not a sorted order.)
    const groups = [];
    for (const e of rows) { const g = segmentName(e); if (groups[groups.length - 1] !== g) groups.push(g); }
    assert.deepEqual(groups.slice(groups.indexOf('__memda__')), ['__memda__', 'codex', DESKTOP]);
    assert.equal(groups.indexOf('__memda__'), CLAUDE_LAYOUT.length,
      'the three Claude project blocks precede the Memda/codex/desktop tail');

    const expect = new Set([...claudeFiles, ...memdaFiles, ...codexFiles]);
    const got = new Set(rows.filter((e) => e.projectEntry !== DESKTOP).map((e) => e.filePath));
    assert.deepEqual([...got].sort(), [...expect].sort(), 'unbounded walk must see the whole corpus');

    // Determinism across two identical calls on an unchanged fixture.
    const rows2 = await getAllSessionFilesAsync({ codexRolloutMetadataBatch: batchFn() });
    assert.deepEqual(rows2.map(entryKey), rows.map(entryKey));
  });

  test('discoveryCursorKey returns the segment key for each segment kind', () => {
    assert.equal(discoveryCursorKey({ projectEntry: 'proj-a', filePath: '/x/proj-a/abc.jsonl' }), 'abc.jsonl');
    assert.equal(discoveryCursorKey({ projectEntry: '__memda__', filePath: '/w/xyz.jsonl' }), 'xyz.jsonl');
    assert.equal(
      discoveryCursorKey({ projectEntry: 'codex', filePath: '/c/2026/09/11/rollout-x.jsonl' }),
      '/c/2026/09/11/rollout-x.jsonl',
    );
    assert.equal(discoveryCursorKey({ projectEntry: DESKTOP, filePath: '/virtual/zzz', sessionId: 'desk-1' }), 'desk-1');
  });
});
