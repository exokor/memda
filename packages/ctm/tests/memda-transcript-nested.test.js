'use strict';

// gate-6 item 2 — CTM's transcript RESOLVERS find the NESTED transcript the agent writes.
//
// The agent stores a session at `<sessions root>/<projectSlug(cwd)>/<id>.jsonl`
// (packages/agent/session-files.js:108-119) and its own reader reports
// `projectSlug = basename(dirname(filePath))` (`:302-314`). Both CTM resolvers used to probe
// `<root>/<id>.jsonl` only, and `packages/shared/session-id.js`'s `resolveSessionAgentId` never probed the
// bare spelling at all — so an agent-written transcript read as "no transcript" and the caller
// minted a SECOND file instead of opening the one on disk.
//
// Layout per test (the agent's documented session-file arrangement):
//   root/<prefixed>.jsonl | root/<bare>.jsonl | root/<slug>/<nested>.jsonl | root/<a>/<b>/<deep>.jsonl
//
// gate-6 item 1 (bottom section) — the id -> FILE step of `session-integrity.js`'s
// `resolveMemdaLiveTranscriptPath` was flat (`sessionPath(root, id)` = `path.join(root, '<id>.jsonl')`)
// even though the ID it joined was resolved nested-aware, so a transcript one project level down came
// back '' and the integrity sweep could flag `missing_file` for a file that is on disk.
//
// Run: node bin/run-test-suite.js tests/memda-transcript-nested.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const memdaTranscript = require('../lib/memda-transcript');
const sessionIds = require('@memda/shared/session-id.js');

// Invented fixture ids and slugs (never a real session id or path).
const PREFIXED_BARE = '11111111-2222-4333-8444-555555555555';
const PREFIXED = `memda-${PREFIXED_BARE}`;
const BARE = '66666666-7777-4888-8999-000000000000';
const NESTED = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const DEEP = 'cccccccc-dddd-4eee-8fff-000000000000';
const SLUG = 'tmp-fixture-ws-proj';
const TRANSCRIPT = '{"type":"user","provider":"memda","content":"fixture"}\n';

function sessionsDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-nested-resolve-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seed(root) {
  fs.mkdirSync(path.join(root, SLUG), { recursive: true });
  fs.mkdirSync(path.join(root, 'outer-project', 'deeper'), { recursive: true });
  fs.writeFileSync(path.join(root, `${PREFIXED}.jsonl`), TRANSCRIPT);
  fs.writeFileSync(path.join(root, `${BARE}.jsonl`), TRANSCRIPT);
  fs.writeFileSync(path.join(root, SLUG, `${NESTED}.jsonl`), TRANSCRIPT);
  fs.writeFileSync(path.join(root, 'outer-project', 'deeper', `${DEEP}.jsonl`), TRANSCRIPT);
}

function sourceFor(root, id) {
  return memdaTranscript.resolveMemdaTranscriptSource({ id, chatSessionId: '' }, { candidates: [root], countRows: false });
}

test('resolveMemdaTranscriptSource finds the flat prefixed transcript', (t) => {
  const root = sessionsDir(t);
  seed(root);
  assert.equal(sourceFor(root, PREFIXED_BARE)?.path, path.join(root, `${PREFIXED}.jsonl`));
});

test('resolveMemdaTranscriptSource finds the flat BARE transcript', (t) => {
  const root = sessionsDir(t);
  seed(root);
  assert.equal(sourceFor(root, BARE)?.path, path.join(root, `${BARE}.jsonl`));
});

test('resolveMemdaTranscriptSource finds the NESTED transcript (one project level down)', (t) => {
  const root = sessionsDir(t);
  seed(root);
  assert.equal(sourceFor(root, NESTED)?.path, path.join(root, SLUG, `${NESTED}.jsonl`));
});

test('resolveMemdaTranscriptSource stops at ONE level: a two-level nest is not found', (t) => {
  const root = sessionsDir(t);
  seed(root);
  assert.equal(sourceFor(root, DEEP), null);
});

test('resolveMemdaTranscriptSource: content decides first, the nested copy wins an exact tie', (t) => {
  const root = sessionsDir(t);
  fs.mkdirSync(path.join(root, SLUG), { recursive: true });
  const flat = path.join(root, `${NESTED}.jsonl`);
  const nested = path.join(root, SLUG, `${NESTED}.jsonl`);
  // A flat copy carrying TWO user rows beats a nested copy with one, however they are ordered.
  fs.writeFileSync(flat, `${TRANSCRIPT}${TRANSCRIPT}`);
  fs.writeFileSync(nested, TRANSCRIPT);
  assert.equal(sourceFor(root, NESTED)?.path, flat, 'more rows wins');
  assert.equal(sourceFor(root, NESTED)?.userRows, 0, 'countRows:false never scans content');

  // Identical bytes: the nested copy is the one the agent\'s own reader opens.
  fs.writeFileSync(flat, TRANSCRIPT);
  assert.equal(sourceFor(root, NESTED)?.path, nested);
});

test('resolveSessionTranscriptId resolves the bare spelling (never a second minted file)', (t) => {
  const root = sessionsDir(t);
  seed(root);
  const resolved = memdaTranscript.resolveSessionTranscriptId(BARE, '', { roots: [root] });
  assert.equal(resolved, BARE, 'the id on disk is reused as-is');
  assert.equal(fs.existsSync(memdaTranscript.sessionPath(root, resolved)), true);
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.startsWith(BARE)), [`${BARE}.jsonl`]);
});

test('resolveSessionTranscriptId resolves the prefixed spelling', (t) => {
  const root = sessionsDir(t);
  seed(root);
  assert.equal(memdaTranscript.resolveSessionTranscriptId(PREFIXED_BARE, '', { roots: [root] }), PREFIXED);
});

test('resolveSessionTranscriptId recognises a transcript that exists only NESTED', (t) => {
  const root = sessionsDir(t);
  seed(root);
  const resolved = memdaTranscript.resolveSessionTranscriptId(NESTED, '', { roots: [root] });
  assert.equal(resolved, NESTED, 'the session is found under its own spelling, not re-minted');
  assert.equal(memdaTranscript.sessionTranscriptFileExists(root, resolved), true);
  assert.equal(memdaTranscript.sessionTranscriptFileExists(root, resolved, { projectDirs: [SLUG] }), true);
});

test('resolveSessionTranscriptId mints the current prefix when nothing is on disk', (t) => {
  const root = sessionsDir(t);
  seed(root);
  const missing = '00000000-0000-4000-8000-0000000000ff';
  assert.equal(memdaTranscript.resolveSessionTranscriptId(missing, '', { roots: [root] }), `${sessionIds.SESSION_ID_PREFIX}${missing}`);
});

test('sessionTranscriptFileExists sees the nested spelling too', (t) => {
  const root = sessionsDir(t);
  seed(root);
  assert.equal(memdaTranscript.sessionTranscriptFileExists(root, NESTED), true);
  assert.equal(memdaTranscript.sessionTranscriptFileExists(path.join(root, SLUG), NESTED), true);
  assert.equal(memdaTranscript.sessionTranscriptFileExists(root, 'not-a-session'), false);
  assert.equal(memdaTranscript.sessionTranscriptFileExists('', NESTED), false);
  assert.equal(memdaTranscript.sessionTranscriptFileExists(root, ''), false);
});

test('resolveSessionAgentId probes the bare spelling LAST (the prefixed copy still wins)', () => {
  const bareId = '99999999-8888-4777-8666-555555555555';
  // The probe order is the MODULE's (`packages/shared/session-id.js` resolveOrder): the CARRIED legacy spelling
  // first, then the current one. The two are one literal in tools and collapse to a single probe; the
  // oss export keeps them distinct (`memda-` current, `memda-` legacy), so the expectation is derived
  // here rather than pinned to `SESSION_ID_PREFIX` -- a literal that names the current spelling only
  // and would make this file fail in the export layout.
  const probeOrder = [...new Set([`${sessionIds.SESSION_ID_LEGACY_PREFIX}${bareId}`, `${sessionIds.SESSION_ID_PREFIX}${bareId}`])];
  const prefixed = probeOrder[0];
  const seen = [];
  const resolved = sessionIds.resolveSessionAgentId(bareId, {
    exists(candidate) {
      seen.push(candidate);
      return true; // every spelling exists
    },
  });
  assert.equal(resolved, prefixed, 'a prefixed copy is preferred');
  assert.deepEqual(seen, [prefixed], 'the first accepted candidate wins, so nothing else is probed');

  // Probe ORDER, with the prefixed spelling missing: the bare alias is asked LAST and resolves.
  seen.length = 0;
  assert.equal(sessionIds.resolveSessionAgentId(bareId, {
    exists(candidate) {
      seen.push(candidate);
      return candidate === bareId;
    },
  }), bareId);
  assert.deepEqual(seen, [...probeOrder, bareId], 'prefixed first, bare alias last');

  assert.equal(sessionIds.resolveSessionAgentId(bareId, { exists: () => false }), probeOrder[probeOrder.length - 1]);
});

// ------------------------------------------------------------------------------------------------
// gate-6 item 1 — the id -> FILE step is nested-aware (lib/memda-transcript.js `findSessionFile`,
// used by session-integrity.js's `resolveMemdaLiveTranscriptPath` and by server.js's
// `_memdaTranscriptPathForSession` fallbacks).
//
// Two things are pinned here: the helper itself (flat fast path first, then ONE project level down,
// else '') and the reader that was flat — `resolveMemdaLiveTranscriptPath` resolved the transcript ID
// nested-aware and then joined it with `sessionPath`, so a nested transcript came back ''.
//
// MEMDA_SESSIONS_DIR is a module-load constant of session-integrity.js
// (`memdaTranscript.defaultSessionsDir(process.env)`), so the env var is set in before() and the
// module required lazily INSIDE that same hook; node's runner gives each test file its own process.

// Invented fixture ids and slugs for this section (never a real session id or path).
const LIVE_PREFIXED_BARE = '12121212-3434-4565-8787-909090909090';
const LIVE_PREFIXED = `memda-${LIVE_PREFIXED_BARE}`;
const LIVE_BARE = '23232323-4545-4676-8989-010101010101';
const LIVE_FLAT_WINS_BARE = '34343434-5656-4787-8a0a-121212121212';
const LIVE_FALLBACK_BARE = '56565656-7878-4909-ac2c-343434343434';
const LIVE_MISSING_BARE = '45454545-6767-4898-9b1b-232323232323';
const LIVE_SLUG = 'tmp-fixture-ws-live';

let liveRoot = '';
let savedMemdaSessionsDir;
let resolveMemdaLiveTranscriptPath = null;

test.before(() => {
  liveRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-nested-live-path-')));
  // The SECURITY rule for this fixture: everything it writes lives under the host temp dir.
  assert.equal(liveRoot.startsWith(fs.realpathSync(os.tmpdir())), true, 'fixture root must live under os.tmpdir()');
  savedMemdaSessionsDir = process.env.MEMDA_SESSIONS_DIR;
  process.env.MEMDA_SESSIONS_DIR = liveRoot;
  resolveMemdaLiveTranscriptPath = require('../session-integrity')._test.resolveMemdaLiveTranscriptPath;
});

test.after(() => {
  if (savedMemdaSessionsDir === undefined) delete process.env.MEMDA_SESSIONS_DIR;
  else process.env.MEMDA_SESSIONS_DIR = savedMemdaSessionsDir;
  fs.rmSync(liveRoot, { recursive: true, force: true });
});

/** Write a transcript at `relativePath` under the live fixture root (creating its project dir). */
function writeLive(relativePath) {
  const filePath = path.join(liveRoot, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, TRANSCRIPT);
  return filePath;
}

test('findSessionFile: a flat transcript wins over a nested copy of the same id', (t) => {
  const root = sessionsDir(t);
  const flat = path.join(root, `${LIVE_PREFIXED}.jsonl`);
  fs.mkdirSync(path.join(root, SLUG), { recursive: true });
  fs.writeFileSync(flat, TRANSCRIPT);
  fs.writeFileSync(path.join(root, SLUG, `${LIVE_PREFIXED}.jsonl`), TRANSCRIPT);
  assert.equal(memdaTranscript.findSessionFile(root, LIVE_PREFIXED), flat, 'the flat fast path is preferred');
});

test('findSessionFile: nested prefixed and bare transcripts each resolve to their own nested path', (t) => {
  const root = sessionsDir(t);
  fs.mkdirSync(path.join(root, SLUG), { recursive: true });
  fs.writeFileSync(path.join(root, SLUG, `${LIVE_PREFIXED}.jsonl`), TRANSCRIPT);
  fs.writeFileSync(path.join(root, SLUG, `${LIVE_BARE}.jsonl`), TRANSCRIPT);
  assert.equal(memdaTranscript.findSessionFile(root, LIVE_PREFIXED), path.join(root, SLUG, `${LIVE_PREFIXED}.jsonl`));
  assert.equal(memdaTranscript.findSessionFile(root, LIVE_BARE), path.join(root, SLUG, `${LIVE_BARE}.jsonl`));
});

test('findSessionFile: nowhere on disk resolves to the empty string', (t) => {
  const root = sessionsDir(t);
  assert.equal(memdaTranscript.findSessionFile(root, LIVE_MISSING_BARE), '');
  assert.equal(memdaTranscript.findSessionFile(root, LIVE_PREFIXED), '');
  assert.equal(memdaTranscript.findSessionFile('', LIVE_PREFIXED), '');
  assert.equal(memdaTranscript.findSessionFile(root, ''), '');
});

// `findSessionFileAsync` — the ASYNC twin (`lib/memda-import-source-authority.js`'s async-only module
// needs it). Same candidate list and precedence as `findSessionFile` above; only the probe is awaited.

test('findSessionFileAsync: a flat transcript wins over a nested copy of the same id', async (t) => {
  const root = sessionsDir(t);
  const flat = path.join(root, `${LIVE_PREFIXED}.jsonl`);
  fs.mkdirSync(path.join(root, SLUG), { recursive: true });
  fs.writeFileSync(flat, TRANSCRIPT);
  fs.writeFileSync(path.join(root, SLUG, `${LIVE_PREFIXED}.jsonl`), TRANSCRIPT);
  assert.equal(await memdaTranscript.findSessionFileAsync(root, LIVE_PREFIXED), flat, 'the flat fast path is preferred');
});

test('findSessionFileAsync: nested prefixed and bare transcripts each resolve to their own nested path', async (t) => {
  const root = sessionsDir(t);
  fs.mkdirSync(path.join(root, SLUG), { recursive: true });
  fs.writeFileSync(path.join(root, SLUG, `${LIVE_PREFIXED}.jsonl`), TRANSCRIPT);
  fs.writeFileSync(path.join(root, SLUG, `${LIVE_BARE}.jsonl`), TRANSCRIPT);
  assert.equal(await memdaTranscript.findSessionFileAsync(root, LIVE_PREFIXED), path.join(root, SLUG, `${LIVE_PREFIXED}.jsonl`));
  assert.equal(await memdaTranscript.findSessionFileAsync(root, LIVE_BARE), path.join(root, SLUG, `${LIVE_BARE}.jsonl`));
});

test('findSessionFileAsync: nowhere on disk resolves to the empty string', async (t) => {
  const root = sessionsDir(t);
  assert.equal(await memdaTranscript.findSessionFileAsync(root, LIVE_MISSING_BARE), '');
  assert.equal(await memdaTranscript.findSessionFileAsync(root, LIVE_PREFIXED), '');
  assert.equal(await memdaTranscript.findSessionFileAsync('', LIVE_PREFIXED), '');
  assert.equal(await memdaTranscript.findSessionFileAsync(root, ''), '');
});

test('findSessionFileAsync: an id is never joined to a file a two-level nest could hide behind', async (t) => {
  // The nested probe is ONE project level (the agent layout); a two-level nest is not found,
  // exactly as the sync finder (and `resolveMemdaTranscriptSource`) stops at one level.
  const root = sessionsDir(t);
  fs.mkdirSync(path.join(root, 'outer-project', 'deeper'), { recursive: true });
  fs.writeFileSync(path.join(root, 'outer-project', 'deeper', `${DEEP}.jsonl`), TRANSCRIPT);
  assert.equal(await memdaTranscript.findSessionFileAsync(root, DEEP), '');
  fs.writeFileSync(path.join(root, 'outer-project', `${DEEP}.jsonl`), TRANSCRIPT);
  assert.equal(await memdaTranscript.findSessionFileAsync(root, DEEP), path.join(root, 'outer-project', `${DEEP}.jsonl`));
});

test('resolveMemdaLiveTranscriptPath: a NESTED prefixed transcript resolves to its nested path', () => {
  const nested = writeLive(path.join(LIVE_SLUG, `${LIVE_PREFIXED}.jsonl`));
  assert.equal(resolveMemdaLiveTranscriptPath(LIVE_PREFIXED_BARE, ''), nested);
});

test('resolveMemdaLiveTranscriptPath: a NESTED bare transcript resolves to its nested path', () => {
  const nested = writeLive(path.join(LIVE_SLUG, `${LIVE_BARE}.jsonl`));
  assert.equal(resolveMemdaLiveTranscriptPath(LIVE_BARE, ''), nested);
});

test('resolveMemdaLiveTranscriptPath: a flat transcript wins over a nested copy of the same id (control)', () => {
  const flat = writeLive(`${sessionIds.SESSION_ID_PREFIX}${LIVE_FLAT_WINS_BARE}.jsonl`);
  writeLive(path.join(LIVE_SLUG, `${sessionIds.SESSION_ID_PREFIX}${LIVE_FLAT_WINS_BARE}.jsonl`));
  assert.equal(resolveMemdaLiveTranscriptPath(LIVE_FLAT_WINS_BARE, ''), flat);
});

test('resolveMemdaLiveTranscriptPath: the <sid> fallback is nested-aware (stale stored chatSessionId)', () => {
  // A row whose stored chat_session_id names no file anywhere: the probe falls back to `<ctm id>`,
  // which lives one project level down.
  const nested = writeLive(path.join(LIVE_SLUG, `${LIVE_FALLBACK_BARE}.jsonl`));
  assert.equal(resolveMemdaLiveTranscriptPath(LIVE_FALLBACK_BARE, `memda-${LIVE_MISSING_BARE}`), nested);
});

test('resolveMemdaLiveTranscriptPath: no file anywhere resolves to the empty string', () => {
  assert.equal(resolveMemdaLiveTranscriptPath(LIVE_MISSING_BARE, ''), '');
});
