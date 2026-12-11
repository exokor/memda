'use strict';

// STEP 3 — session-id prefix MINT fallbacks (`stored chat_session_id || <prefix><id>`).
//
// Prefixes come from packages/installer/lib/brand.js LEGACY/CURRENT (never a literal), so every assertion is
// trivially green in tools (LEGACY === CURRENT) and is the REAL proof in the oss export layout. Each
// test seeds a carried `${LEGACY.identityPrefix}<uuid>` transcript and a NULL stored chat id, and
// proves the site resolves that SAME carried id (and creates no second transcript file); with
// nothing on disk the site mints `${CURRENT.identityPrefix}<uuid>`.
//
// Seams, per site (the EM asked for the smallest exported function where a module has no cheap one):
//   * 31-resolve-memda.js:22,76,77,105,156,266,389-392 → `_memdaTranscriptPathForSession` (exported)
//     and `_memdaAgentSessionId`, the ONE local wrapper every mint in that file goes through.
//   * 57-pid-command.js:400 → passes through to 31's `_memdaTranscriptPathForSession` (covered here).
//   * lib/memda-import-source-authority.js:56 → `_defaultTranscriptPathForSession` (exported for this).
//   * 44-session-payload.js:217-218, 53-restore-task.js:145,332, lib/memda/turn/parts/02-handle-memda.js:155,
//     lib/session-create/transcript.js:45,58 — one expression each inside a boot-time module whose `S`
//     surface is wired by server/init/*; each is `… || _memdaAgentSessionId(id)` /
//     `sessionIds.mintSessionId(id)`, i.e. exactly the two functions proved below. A direct call
//     would assert the stub harness, not the site, so the proof is these tests + the file:line read.
//
// Run: node bin/run-test-suite.js tests/session-prefix-mints.test.js

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LEGACY, CURRENT } = require('create-memda/lib/brand.js');
const { projectDirs, REPO_ROOT } = require('../../../tools/lib-repo-layout.js');
const { readLogicalSource } = require('./helpers/source-slice.js');
const sessionIds = require('@memda/shared/session-id.js');
const memdaTranscript = require('../lib/memda-transcript');
const S = require('../server/state');
const resolveMemda = require('../server/parts/31-resolve-memda');
const importAuthority = require('../lib/memda-import-source-authority');

const CARRIED = LEGACY.identityPrefix;
const FRESH = CURRENT.identityPrefix;
const BARE = '00000000-0000-4000-8000-000000000002';

function tmpDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('31-resolve-memda: a carried legacy transcript is resolved, never a second file', (t) => {
  const dir = tmpDir(t, 'mint-31-');
  const previousDir = S.MEMDA_SESSIONS_DIR;
  const previousTranscript = S.memdaTranscript;
  const previousConfig = S.serverConfig;
  S.MEMDA_SESSIONS_DIR = dir;
  S.memdaTranscript = memdaTranscript;
  S.serverConfig = {}; // 19-mark-server._memdaTranscriptRootCandidates reads S.serverConfig.HOME
  t.after(() => {
    S.MEMDA_SESSIONS_DIR = previousDir;
    S.memdaTranscript = previousTranscript;
    S.serverConfig = previousConfig;
  });

  const carriedFile = path.join(dir, `${CARRIED}${BARE}.jsonl`);
  fs.writeFileSync(carriedFile, '');
  assert.equal(resolveMemda._memdaTranscriptPathForSession(BARE, ''), carriedFile);
  assert.deepEqual(fs.readdirSync(dir), [`${CARRIED}${BARE}.jsonl`], 'no second transcript file is created');
});

test('31-resolve-memda: a brand-new session mints the CURRENT prefix', (t) => {
  const dir = tmpDir(t, 'mint-31-fresh-');
  const previousDir = S.MEMDA_SESSIONS_DIR;
  const previousTranscript = S.memdaTranscript;
  const previousConfig = S.serverConfig;
  S.MEMDA_SESSIONS_DIR = dir;
  S.memdaTranscript = memdaTranscript;
  S.serverConfig = {}; // 19-mark-server._memdaTranscriptRootCandidates reads S.serverConfig.HOME
  t.after(() => {
    S.MEMDA_SESSIONS_DIR = previousDir;
    S.memdaTranscript = previousTranscript;
    S.serverConfig = previousConfig;
  });

  assert.equal(resolveMemda._memdaTranscriptPathForSession(BARE, ''), path.join(dir, `${FRESH}${BARE}.jsonl`));
  assert.deepEqual(fs.readdirSync(dir), [], 'resolving never writes the file');
});

test('57-pid-command passes the STORED chat id straight through to 31 (unchanged call, covered above)', (t) => {
  const dir = tmpDir(t, 'mint-57-');
  const previousDir = S.MEMDA_SESSIONS_DIR;
  const previousTranscript = S.memdaTranscript;
  const previousConfig = S.serverConfig;
  S.MEMDA_SESSIONS_DIR = dir;
  S.memdaTranscript = memdaTranscript;
  S.serverConfig = {}; // 19-mark-server._memdaTranscriptRootCandidates reads S.serverConfig.HOME
  t.after(() => {
    S.MEMDA_SESSIONS_DIR = previousDir;
    S.memdaTranscript = previousTranscript;
    S.serverConfig = previousConfig;
  });

  const task = { session_id: BARE, chat_session_id: `${CARRIED}${BARE}` };
  const arg = task.chat_session_id || ''; // server/parts/57-pid-command.js:400 (the literal now passes '')
  assert.equal(resolveMemda._memdaTranscriptPathForSession(task.session_id, arg), path.join(dir, `${CARRIED}${BARE}.jsonl`));
});

test('memda-import-source-authority: the carried legacy transcript wins over the fresh mint', async (t) => {
  const dir = tmpDir(t, 'mint-isa-');
  const previous = process.env.MEMDA_SESSIONS_DIR;
  process.env.MEMDA_SESSIONS_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.MEMDA_SESSIONS_DIR;
    else process.env.MEMDA_SESSIONS_DIR = previous;
  });

  const carriedFile = path.join(dir, `${CARRIED}${BARE}.jsonl`);
  fs.writeFileSync(carriedFile, '');
  assert.equal(await importAuthority._defaultTranscriptPathForSession(BARE, ''), carriedFile);
  assert.deepEqual(fs.readdirSync(dir), [`${CARRIED}${BARE}.jsonl`], 'no second transcript file is created');

  fs.rmSync(carriedFile);
  assert.equal(await importAuthority._defaultTranscriptPathForSession(BARE, ''), path.join(dir, `${FRESH}${BARE}.jsonl`));
  assert.deepEqual(fs.readdirSync(dir), [], 'resolving never writes the file');
});

// gate-6 item 2 — the import source authority finds a NESTED transcript (`<root>/<slug>/<id>.jsonl`,
// packages/agent/session-files.js:108-119). A migrated home keeps the agent's own layout, and this reader used
// to join `<root>/<id>.jsonl` flat, so it read a live nested transcript as "no transcript".

test('memda-import-source-authority: a NESTED carried-legacy transcript is found', async (t) => {
  const dir = tmpDir(t, 'mint-isa-nested-');
  const previous = process.env.MEMDA_SESSIONS_DIR;
  process.env.MEMDA_SESSIONS_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.MEMDA_SESSIONS_DIR;
    else process.env.MEMDA_SESSIONS_DIR = previous;
  });

  const nested = path.join(dir, 'fixture-project-slug', `${CARRIED}${BARE}.jsonl`);
  fs.mkdirSync(path.dirname(nested), { recursive: true });
  fs.writeFileSync(nested, '');
  assert.equal(await importAuthority._defaultTranscriptPathForSession(BARE, ''), nested, 'the nested carried file is the authority');
});

test('memda-import-source-authority: a NESTED bare (stored chat id) transcript is found', async (t) => {
  const dir = tmpDir(t, 'mint-isa-nested-stored-');
  const previous = process.env.MEMDA_SESSIONS_DIR;
  process.env.MEMDA_SESSIONS_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.MEMDA_SESSIONS_DIR;
    else process.env.MEMDA_SESSIONS_DIR = previous;
  });

  const nested = path.join(dir, 'fixture-project-slug', `${BARE}.jsonl`);
  fs.mkdirSync(path.dirname(nested), { recursive: true });
  fs.writeFileSync(nested, '');
  assert.equal(await importAuthority._defaultTranscriptPathForSession(BARE, BARE), nested);
});

test('memda-import-source-authority: a flat transcript wins over a nested copy (control)', async (t) => {
  const dir = tmpDir(t, 'mint-isa-flat-wins-');
  const previous = process.env.MEMDA_SESSIONS_DIR;
  process.env.MEMDA_SESSIONS_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.MEMDA_SESSIONS_DIR;
    else process.env.MEMDA_SESSIONS_DIR = previous;
  });

  const flat = path.join(dir, `${CARRIED}${BARE}.jsonl`);
  fs.writeFileSync(flat, '');
  fs.mkdirSync(path.join(dir, 'fixture-project-slug'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fixture-project-slug', `${CARRIED}${BARE}.jsonl`), '');
  assert.equal(await importAuthority._defaultTranscriptPathForSession(BARE, ''), flat, 'flat-first precedence is unchanged');
});

test('the shared mint expression every other step-3 site uses (file:line cited in the header)', () => {
  // 44-session-payload.js:217-218 / 53-restore-task.js:145,332 / 02-handle-memda.js:155 all read
  // `stored || _memdaAgentSessionId(id)`; session-create/transcript.js:45,58 calls this directly.
  assert.equal(sessionIds.mintSessionId(BARE), `${FRESH}${BARE}`);
  assert.equal(sessionIds.mintSessionId(`${CARRIED}${BARE}`), `${FRESH}${BARE}`);
  assert.equal(sessionIds.resolveSessionAgentId(BARE, { exists: () => false }), `${FRESH}${BARE}`);
  assert.equal(sessionIds.resolveSessionAgentId(BARE, { exists: (c) => c === `${CARRIED}${BARE}` }), `${CARRIED}${BARE}`);
});

// ── source-level proof per mint site (EM round 3, condition 4) ──────────────────────────────────
//
// Each site must reach the ONE tested resolver (lib/memda-transcript.js
// `resolveSessionTranscriptId`) and hold no second mint expression of its own. The paths come from
// the tree's own layout resolver, and the forbidden literal is built from the helper's prefix, so
// this test is layout-proof.

const CTM_DIR = projectDirs(REPO_ROOT).ctm;
const MINT_RE = new RegExp('`' + sessionIds.SESSION_ID_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\$\\{');
// [path, the decided-through symbol(s) that path is allowed to use]
const MINT_SITES = [
  [path.join('server', 'parts', '31-resolve-memda.js'), ['resolveSessionTranscriptId(']],
  [path.join('server', 'parts', '44-session-payload.js'), ['resolveSessionTranscriptId(']],
  [path.join('server', 'parts', '53-restore-task.js'), ['resolveSessionTranscriptId(']],
  // 57 delegates the whole resolution to 31's path resolver (which owns `_memdaAgentSessionId`).
  [path.join('server', 'parts', '57-pid-command.js'), ['_memdaTranscriptPathForSession(']],
  // Async-only module (this repo's main-thread-lint forbids new sync fs calls here), so it uses the
  // helper's own primitives for the same decision instead of the sync stat resolver.
  [path.join('lib', 'memda-import-source-authority.js'), ['mintSessionId(', 'stripSessionIdPrefix(']],
  [path.join('lib', 'memda', 'turn', 'parts', '02-handle-memda.js'), ['resolveSessionTranscriptId(']],
  [path.join('lib', 'session-create', 'transcript.js'), ['resolveSessionTranscriptId(']],
];

for (const [rel, accepted] of MINT_SITES) {
  test(`source: ${rel} decides the session id through the shared helper only`, () => {
    const src = readLogicalSource(path.join(CTM_DIR, rel));
    assert.ok(
      accepted.some((needle) => src.includes(needle)),
      `${rel} must decide through one of: ${accepted.join(', ')}`,
    );
    assert.ok(!MINT_RE.test(src), `${rel} must not build a prefixed id literal of its own`);
  });
}

test('source: the two owner-resolution reader sites call resolveOwnerBySessionKey and nothing else', () => {
  for (const rel of [
    path.join('api-prompts.js'),
    path.join('server', 'parts', '22-load-cursor.js'),
  ]) {
    const src = readLogicalSource(path.join(CTM_DIR, rel));
    assert.ok(src.includes('resolveOwnerBySessionKey('), `${rel} resolves the owner through lib/session-owner-resolve.js`);
    assert.ok(!MINT_RE.test(src), `${rel} must not build a prefixed id literal of its own`);
  }
});
