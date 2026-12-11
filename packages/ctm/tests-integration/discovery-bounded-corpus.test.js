'use strict';

// `_ensureConversationDiscovery`'s corpus scan used to be unbounded — `getAllSessionFilesAsync`
// walked every file under `~/.claude/projects` with no cap, and the per-file loop in
// `_conversationImportCandidates` checked no yield hook at all. An unbounded scan cannot honour
// the enforced deadline: the deadline is a setTimeout on the very event loop the scan blocks.
//
// This suite proves the bound added in api-prompts.js / session-utils.js:
//   one discovery pass over a >2,500-file corpus respects the file cap.
//   a cancelled pass persists a resume cursor; the next pass does not re-stat files the
//          first pass already fully considered.
//   the per-file loop stops admitting work when the pending signal is raised.
//   (the one that matters most): the UNION of candidates found across N bounded passes
//          equals what a single unbounded pass finds today — no file is silently dropped just
//          because the corpus no longer fits in one pass.
//
// The fixture is built from production-shaped data on purpose (own requirement): real
// Claude-style project directory names, UUID session filenames, a spread of file sizes, and a
// mix of live `.jsonl` and orphaned `.jsonl.bak` siblings — not a handful of hand-picked paths.
// A fixture that fits in one pass (< the per-pass cap) would prove nothing about resumption.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const tempDb = require('../tests/helpers/temp-db');

const PROJECT_ROOT = path.join(__dirname, '..');
function resetLocalModuleCache() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(PROJECT_ROOT) && !key.includes(`${path.sep}node_modules${path.sep}`)) {
      delete require.cache[key];
    }
  }
}

// Tear an env override down IN PLACE: drop the keys the test added, then reassign the saved values
// (the same fix tests-integration/memda-tail-first-import-wiring.test.js carries for lib/env-flags.js).
// `process.env = savedEnv` would not do: the discovery walk resolves the Claude
// projects dir and the Codex roots through packages/shared/platform/fs-path.js's homeDir(), i.e. os.homedir(),
// and on this Node os.homedir() reads the process's ORIGINAL env object. Replacing process.env makes
// every later `process.env.HOME = tmp` invisible to it, so the walk kept resolving the home the FIRST
// test installed — the first test in each file passed and every later one saw an empty corpus.
function restoreEnvInPlace(saved) {
  for (const key of Object.keys(process.env)) {
    if (!Object.prototype.hasOwnProperty.call(saved, key)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(saved)) process.env[key] = value;
}

const DISCOVERY_MAX_FILES = 500;
const DISCOVERY_BUDGET_MS = 750;
// the asserted floor is total > DISCOVERY_MAX_FILES * 5
// (2500, test.before) and passes > 5; 2600 clears both with a one-pass margin. The old
// 5500 doubled the fixture build time for no extra coverage.
const FIXTURE_FILE_COUNT = 2600;
const PROJECT_DIR_COUNT = 24;

function uuid() {
  return crypto.randomUUID();
}

// Realistic-ish Claude project directory name: an encoded absolute path, e.g. the
// decodeProjectEntry() counterpart used throughout session-utils.js.
function projectEntryName(i) {
  return `-Users-fixture-repo-${i}-service-${(i * 7) % 13}`;
}

function line(obj) {
  return `${JSON.stringify(obj)}\n`;
}

function jsonlSession(sizeTargetBytes) {
  const rows = [
    line({ type: 'user', timestamp: '2026-06-01T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }),
    line({ type: 'assistant', timestamp: '2026-06-01T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] } }),
  ];
  let body = rows.join('');
  // Pad to a spread of realistic sizes (small chat turns up through larger transcripts) with an
  // inert JSONL row so padding never corrupts the two real turns above.
  if (body.length < sizeTargetBytes) {
    const pad = 'x'.repeat(Math.max(0, sizeTargetBytes - body.length - 40));
    body += line({ type: 'system', note: pad });
  }
  return body;
}

// Builds a production-shaped fixture: PROJECT_DIR_COUNT project dirs, files spread across them,
// realistic UUID filenames, a spread of sizes (200B - 80KB), and ~8% orphaned `.jsonl.bak`
// siblings (no live `.jsonl` — a rotated/compacted backup with nothing left importing it).
function buildFixtureCorpus(homeDir) {
  const projectsDir = path.join(homeDir, '.claude', 'projects');
  let created = 0;
  let bakCreated = 0;
  const sizeBuckets = [200, 800, 4000, 16000, 80000];
  let i = 0;
  while (created < FIXTURE_FILE_COUNT) {
    const projectEntry = projectEntryName(i % PROJECT_DIR_COUNT);
    const dir = path.join(projectsDir, projectEntry);
    fs.mkdirSync(dir, { recursive: true });
    const size = sizeBuckets[i % sizeBuckets.length];
    const id = uuid();
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), jsonlSession(size));
    created += 1;
    i += 1;
    // Every ~12th file also gets an ORPHAN .jsonl.bak sibling (own uuid, no matching .jsonl) —
    // simulates a rotated/compacted backup that nothing else references.
    if (created < FIXTURE_FILE_COUNT && i % 12 === 0) {
      const bakId = uuid();
      fs.writeFileSync(path.join(dir, `${bakId}.jsonl.bak`), jsonlSession(sizeBuckets[(i + 1) % sizeBuckets.length]));
      created += 1;
      bakCreated += 1;
    }
  }
  return { total: created, bakCreated };
}

function setup(envOverrides = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-discovery-bounded-')));
  const savedEnv = { ...process.env };
  process.env.CTM_SKIP_DOTENV = '1';
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_DATA_DIR = tmp;
  process.env.CTM_CONVERSATION_SOURCE_AUDIT = '0';
  process.env.CTM_DISCOVERY_MAX_FILES = String(DISCOVERY_MAX_FILES);
  process.env.CTM_DISCOVERY_BUDGET_MS = String(DISCOVERY_BUDGET_MS);
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetLocalModuleCache();
  const db = require('../db');
  tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: db });
  assert.ok(db.getDbPath().startsWith(tmp), 'test DB must be isolated');
  const api = require('../api-prompts');
  const { getAllSessionFilesAsync } = require('../session-utils');
  return {
    db, api, getAllSessionFilesAsync, tmp,
    teardown() {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* best-effort in tests */ }
      resetLocalModuleCache();
      restoreEnvInPlace(savedEnv);
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort in tests */ }
    },
  };
}

let fixtureHome = null;
let fixtureStats = null;

test.before(() => {
  fixtureHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-discovery-fixture-')));
  fixtureStats = buildFixtureCorpus(fixtureHome);
  assert.ok(fixtureStats.total >= FIXTURE_FILE_COUNT, 'fixture must reach the target file count');
  assert.ok(fixtureStats.total > DISCOVERY_MAX_FILES * 5,
    'fixture must exceed the per-pass cap several times over, or resumption proves nothing');
  assert.ok(fixtureStats.bakCreated > 20, 'fixture must include a realistic number of orphan .jsonl.bak files');
});

test.after(() => {
  try { fs.rmSync(fixtureHome, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
});

// Each test gets its own DB/module graph but shares the (expensive-to-build, read-only) fixture
// corpus by symlinking .claude/projects into a fresh HOME.
function setupWithFixture(envOverrides = {}) {
  const ctx = setup(envOverrides);
  fs.mkdirSync(path.join(ctx.tmp, '.claude'), { recursive: true });
  fs.symlinkSync(
    path.join(fixtureHome, '.claude', 'projects'),
    path.join(ctx.tmp, '.claude', 'projects'),
  );
  return ctx;
}

test('one discovery pass over a >2,500-file corpus respects the file cap', async () => {
  const ctx = setupWithFixture();
  try {
    const disc = await ctx.api._ensureConversationDiscovery({ now: Date.now, budgetMs: 0, forceRebuild: false });

    assert.ok(disc.total <= DISCOVERY_MAX_FILES, `one pass must fetch at most the per-pass cap, got ${disc.total}`);
  } finally {
    ctx.teardown();
  }
});

test('a cancelled pass persists a cursor; the next pass resumes without re-stat', async () => {
  const ctx = setupWithFixture();
  const realFsp = require('fs').promises;
  const realStat = realFsp.stat;
  const statLog = [];
  let recording = null; // 'pass1' | 'pass2' | null
  const isFixtureFile = (target) => /\.jsonl(\.bak)?$/.test(target);
  realFsp.stat = async (...args) => {
    const target = String(args[0]);
    // Only track FILE-level stats (the bound this AC is about). getAllSessionFilesAsync also
    // stats each PROJECT DIRECTORY on every call as part of the walk itself — that is expected
    // to repeat (it is not the per-file cost this bound targets) and must not count as a
    // "re-stat of an already-scanned file".
    if (recording && isFixtureFile(target)) statLog.push({ pass: recording, target });
    return realStat.apply(realFsp, args);
  };
  try {
    const CANCEL_AFTER = 40;
    // Wrap _ensureConversationDiscovery's internal stat calls indirectly: count via the log
    // itself (each real file gets exactly one FILE-level stat call inside the candidate loop).
    recording = 'pass1';
    const disc1 = await ctx.api._ensureConversationDiscovery({
      now: Date.now, budgetMs: 0, forceRebuild: false,
      shouldCancel: () => statLog.filter((e) => e.pass === 'pass1').length >= CANCEL_AFTER,
    });
    recording = null;

    assert.ok(disc1.total > CANCEL_AFTER, 'the fetched page must be larger than the cancel point');
    const pass1Considered = statLog.filter((e) => e.pass === 'pass1').length;
    assert.ok(pass1Considered > 0 && pass1Considered < disc1.total,
      `cancellation must stop mid-page (considered=${pass1Considered}, page=${disc1.total})`);

    recording = 'pass2';
    const disc2 = await ctx.api._ensureConversationDiscovery({ now: Date.now, budgetMs: 0, forceRebuild: false });
    recording = null;

    const pass1Paths = new Set(statLog.filter((e) => e.pass === 'pass1').map((e) => e.target));
    const pass2Paths = new Set(statLog.filter((e) => e.pass === 'pass2').map((e) => e.target));
    const overlap = [...pass2Paths].filter((p) => pass1Paths.has(p));
    assert.deepStrictEqual(overlap, [], 'pass 2 must not re-stat any file pass 1 already fully considered');
    assert.ok(pass2Paths.size > 0, 'pass 2 must make forward progress');
    assert.ok(disc2.total > 0, 'pass 2 must fetch a non-empty follow-on page');
  } finally {
    realFsp.stat = realStat;
    ctx.teardown();
  }
});

test('the per-file loop stops admitting files when interactive work becomes pending', async () => {
  const ctx = setupWithFixture();
  const realFsp = require('fs').promises;
  const realStat = realFsp.stat;
  let fileStats = 0;
  realFsp.stat = async (...args) => {
    if (/\.jsonl(\.bak)?$/.test(String(args[0]))) fileStats += 1;
    return realStat.apply(realFsp, args);
  };
  try {
    let observedPending = false;
    const disc = await ctx.api._ensureConversationDiscovery({
      now: () => 1_000, budgetMs: 0, forceRebuild: false,
      shouldYieldToPending: () => {
        if (fileStats < 10) return false;
        observedPending = true;
        return true;
      },
    });
    assert.equal(observedPending, true);
    assert.equal(disc.lapComplete, false);
    assert.equal(fileStats, 10, 'no further file stat is admitted after the pending signal');
  } finally {
    realFsp.stat = realStat;
    ctx.teardown();
  }
});

test('union of candidates across N bounded passes equals a single unbounded pass', async () => {
  const boundedCtx = setupWithFixture();
  let unionSessionIds;
  let passes = 0;
  try {
    const seen = new Set();
    let disc;
    do {
      disc = await boundedCtx.api._ensureConversationDiscovery({ now: Date.now, budgetMs: 0, forceRebuild: false });
      for (const c of disc.firstImport) seen.add(c.sessionId);
      for (const c of disc.refresh) seen.add(c.sessionId);
      passes += 1;
      assert.ok(passes < 500, 'runaway pass count — cursor is not making forward progress');
    } while (!disc.lapComplete);
    unionSessionIds = seen;
  } finally {
    boundedCtx.teardown();
  }

  assert.ok(passes > 5, `fixture must force several passes over the cap, got ${passes}`);

  // "Today's single-pass result set": call the SAME primitives with no bound at all (the
  // pre-contract every existing 2-arg caller still gets) against the identical corpus.
  const baselineCtx = setupWithFixture();
  let baselineSessionIds;
  try {
    const allFiles = await baselineCtx.getAllSessionFilesAsync();
    assert.ok(allFiles.length >= FIXTURE_FILE_COUNT, 'unbounded walk must see the whole corpus in one call');
    const candidates = await baselineCtx.api._conversationImportCandidates(allFiles, 0);
    baselineSessionIds = new Set(candidates.map((c) => c.sessionId));
  } finally {
    baselineCtx.teardown();
  }

  assert.ok(baselineSessionIds.size >= FIXTURE_FILE_COUNT * 0.9,
    `baseline must select nearly every fixture file as a first-ever candidate, got ${baselineSessionIds.size}`);

  const missingFromBounded = [...baselineSessionIds].filter((id) => !unionSessionIds.has(id));
  const extraInBounded = [...unionSessionIds].filter((id) => !baselineSessionIds.has(id));
  assert.deepStrictEqual(missingFromBounded, [], 'bounded passes must not silently drop any file the unbounded pass found');
  assert.deepStrictEqual(extraInBounded, [], 'bounded passes must not fabricate candidates the unbounded pass never found');
  assert.strictEqual(unionSessionIds.size, baselineSessionIds.size);
});

function setupProjectWalk() {
  const ctx = setup({ CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS: '1', CODEX_HOME: undefined,
    CTM_CODEX_SESSIONS_DIR: undefined, CTM_CODEX_ARCHIVED_SESSIONS_DIR: undefined });
  process.env.MEMDA_SESSIONS_DIR = path.join(ctx.tmp, 'no-memda-sessions');
  return ctx;
}

function buildProjectWalkCodex(ctx) {
  const dir = path.join(ctx.tmp, '.codex', 'sessions', '2026', '09', '11');
  fs.mkdirSync(dir, { recursive: true });
  const files = [];
  for (let index = 1; index <= 5; index++) {
    const id = uuid();
    const filePath = path.join(dir, `rollout-2026-09-11T10-00-0${index}-${id}.jsonl`);
    fs.writeFileSync(filePath, line({ type: 'session_meta', payload: { id, cwd: ctx.tmp,
      timestamp: '2026-09-11T10:00:00Z' } }));
    files.push(filePath);
  }
  return files;
}

async function withMixedProjectWalk(run) {
  const ctx = setupProjectWalk();
  try {
    const files = buildProjectWalkCodex(ctx);
    const projects = new Map();
    for (const name of ['one', 'two']) {
      const projectEntry = `-missing-many-deep-project-segments-a-b-c-d-e-f-g-h-${name}`;
      const projectDir = path.join(ctx.tmp, '.claude', 'projects', projectEntry);
      const cwd = `/authoritative/${name}.project`;
      fs.mkdirSync(projectDir, { recursive: true });
      for (const file of ['a.jsonl', 'a.jsonl.bak', 'b.jsonl.bak']) {
        fs.writeFileSync(path.join(projectDir, file), line({ type: 'user', cwd }));
      }
      projects.set(projectEntry, cwd);
    }
    return await run({ home: ctx.tmp, files, projects });
  } finally { ctx.teardown(); }
}

function mainProjectWalk(sessionUtils, prepareProjectEntries) {
  const { createMainThreadSessionWalk } = require('../lib/main-thread-session-walk');
  return createMainThreadSessionWalk({
    getAllSessionFilesAsync: sessionUtils.getAllSessionFilesAsync,
    prepareProjectEntries,
    createReadPoolBreaker: () => ({}), onDegraded: () => {},
    offthreadRead: async ({ payload, onSuccess }) => onSuccess({ results: payload.paths.map(filePath => ({
      path: filePath, meta: { id: path.basename(filePath), cwd: '/prepared/codex' },
    })) }),
  }).getAllSessionFilesAsyncOnMain;
}

test('actual main walk prepares mixed Claude projects once without inline decoder source reads', async (t) => {
  await withMixedProjectWalk(async ({ projects }) => {
    const sessionUtils = require('../session-utils');
    const source = require('../lib/transcript-source');
    for (const options of [{}, { maxFiles: 3 }, { maxFiles: 8 }]) {
      const baseline = await sessionUtils.getAllSessionFilesAsync({ ...options,
        codexRolloutMetadataBatch: async paths => new Map(paths.map(filePath => [filePath,
          { id: path.basename(filePath), cwd: '/prepared/codex' }])),
      });
      sessionUtils.resetDecodeProjectEntryMemo();
      const calls = [];
      let syncReads = 0;
      const trap = t.mock.method(source, 'readTranscriptRangeSync', () => { syncReads++; throw new Error('main project decode trap'); });
      try {
        const walk = mainProjectWalk(sessionUtils, async (items) => {
          calls.push(items);
          for (const item of items) assert.ok(item.projectDir.endsWith(item.projectEntry));
          return items.map(item => ({ projectEntry: item.projectEntry, projectPath: projects.get(item.projectEntry) }));
        });
        const result = await walk(options);
        assert.equal(syncReads, 0, 'actual discovery must skip the inline decoder and its source fallback');
        assert.equal(calls.length, 1, 'prepare once for only the emitted Claude project set');
        const emittedProjects = [...new Set(result.filter(row => projects.has(row.projectEntry)).map(row => row.projectEntry))];
        assert.deepEqual(calls[0].map(item => item.projectEntry), emittedProjects);
        assert.deepEqual(result, baseline, 'same authoritative project paths and discovery order');
        assert.equal(result.truncated, baseline.truncated);
        assert.deepEqual(result.cursor, baseline.cursor);
        assert.equal(Object.keys(result).includes('cursor'), false);
        assert.equal(result.codexMetadataDegraded, baseline.codexMetadataDegraded);
      } finally { trap.mock.restore(); }
    }
  });
});

test('held project preparation keeps actual discovery pending and never reads source inline', async (t) => {
  await withMixedProjectWalk(async ({ projects }) => {
    const sessionUtils = require('../session-utils');
    const source = require('../lib/transcript-source');
    sessionUtils.resetDecodeProjectEntryMemo();
    let enter;
    let release;
    const entered = new Promise(resolve => { enter = resolve; });
    const barrier = new Promise(resolve => { release = resolve; });
    let settled = false;
    let syncReads = 0;
    const trap = t.mock.method(source, 'readTranscriptRangeSync', () => { syncReads++; throw new Error('main project decode trap'); });
    const walk = mainProjectWalk(sessionUtils, async (items) => {
      enter();
      await barrier;
      return items.map(item => ({ projectEntry: item.projectEntry, projectPath: projects.get(item.projectEntry) }));
    });
    const pending = walk().then(result => { settled = true; return result; });
    try {
      await Promise.race([entered, pending.then(() => assert.fail('actual walk completed without project preparation'))]);
      assert.equal(settled, false);
      assert.equal(syncReads, 0);
      release();
      assert.ok((await pending).every(row => row.projectPath));
    } finally { release(); try { await pending; } finally { trap.mock.restore(); } }
  });
});

test('missing or malformed project preparation fails closed while legacy direct walk stays compatible', async () => {
  await withMixedProjectWalk(async ({ projects }) => {
    const sessionUtils = require('../session-utils');
    const legacy = await sessionUtils.getAllSessionFilesAsync();
    assert.ok(legacy.filter(row => projects.has(row.projectEntry)).every(row => row.projectPath === projects.get(row.projectEntry)));
    await assert.rejects(mainProjectWalk(sessionUtils, undefined)(), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
    for (const make of [() => null, () => [], () => ({}),
      items => items.map(item => ({ projectEntry: item.projectEntry, projectPath: '' })),
      items => items.map(item => ({ projectEntry: item.projectEntry, projectPath: 1 })),
      items => items.map(() => ({ projectEntry: 'unrequested-project', projectPath: '/wrong' })),
      items => items.map(() => ({ projectEntry: items[0].projectEntry, projectPath: '/duplicate' })),
      items => [...items.map(item => ({ projectEntry: item.projectEntry, projectPath: '/valid' })), { projectEntry: 'extra', projectPath: '/extra' }],
    ]) {
      await assert.rejects(mainProjectWalk(sessionUtils, async items => make(items))(), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
    }
    await assert.rejects(mainProjectWalk(sessionUtils, async () => { throw new Error('transport failed'); })(),
      { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
    const coded = Object.assign(new Error('coded transport unavailable'), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
    await assert.rejects(mainProjectWalk(sessionUtils, async () => { throw coded; })(), error => error === coded);
  });
});

test('Codex-only and empty main discovery do not invoke project preparation', async () => {
  const ctx = setupProjectWalk();
  try {
    const files = buildProjectWalkCodex(ctx);
    const sessionUtils = require('../session-utils');
    let calls = 0;
    const walk = mainProjectWalk(sessionUtils, async () => { calls++; throw new Error('no project RPC expected'); });
    const codex = await walk();
    assert.equal(calls, 0);
    assert.equal(codex.length, files.length);
    assert.equal((await mainProjectWalk(sessionUtils, undefined)()).length, files.length);
    const emptyHome = path.join(ctx.tmp, 'empty-home');
    fs.mkdirSync(emptyHome);
    process.env.HOME = emptyHome;
    assert.deepEqual(await walk(), []);
    assert.equal(calls, 0);
  } finally { ctx.teardown(); }
});

test('bounded corpus prepares only unique emitted Claude projects and preserves its page cursor', async (t) => {
  const ctx = setupWithFixture();
  try {
    const sessionUtils = require('../session-utils');
    const source = require('../lib/transcript-source');
    const baseline = await ctx.getAllSessionFilesAsync({ maxFiles: 7 });
    const paths = new Map(baseline.map(row => [row.projectEntry, row.projectPath]));
    sessionUtils.resetDecodeProjectEntryMemo();
    let syncReads = 0;
    const trap = t.mock.method(source, 'readTranscriptRangeSync', () => { syncReads++; throw new Error('inline corpus decoder trap'); });
    const calls = [];
    try {
      const result = await ctx.getAllSessionFilesAsync({ maxFiles: 7, projectEntriesBatch: async (items) => {
        calls.push(items);
        return items.map(item => ({ projectEntry: item.projectEntry, projectPath: paths.get(item.projectEntry) }));
      } });
      assert.equal(calls.length, 1, 'the bounded async walk must prepare emitted projects once');
      assert.equal(syncReads, 0, 'bounded project planning must skip synchronous transcript fallback');
      assert.equal(result.length, 7);
      assert.deepEqual(calls[0], [...paths.keys()].map(projectEntry => ({
        projectEntry, projectDir: path.dirname(baseline.find(row => row.projectEntry === projectEntry).filePath),
      })));
      assert.ok(calls[0].length < PROJECT_DIR_COUNT, 'small page must not decode the complete corpus');
      assert.deepEqual(result, baseline);
      assert.equal(result.truncated, baseline.truncated);
      assert.deepEqual(result.cursor, baseline.cursor);
      assert.equal(Object.keys(result).includes('cursor'), false);
    } finally { trap.mock.restore(); }
  } finally { ctx.teardown(); }
});
