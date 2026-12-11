'use strict';

// gate-6 item 2 — CTM's Memda discovery finds the NESTED transcript the agent writes.
//
// The agent stores a session at `<sessions root>/<projectSlug(cwd)>/<id>.jsonl`
// (packages/agent/session-files.js:108-119 `resolveSessionFile`) and reports
// `projectSlug = basename(dirname(filePath))` (`:302-314`). CTM's Memda segment used to do a single
// readdir of the root and never descend, so an agent-written transcript was invisible to discovery
// while the agent's own walk (recursive, `:316-331`) found it.
//
// These tests use the fixture layout of the nested-transcript diagnosis: a
// flat PREFIXED file, a flat BARE file, and a NESTED `<slug>/<id>.jsonl` — plus a two-level nest
// that must NOT be listed (exactly one project level).
//
// Run: node bin/run-test-suite.js tests/session-utils-memda-nested.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sessionUtils = require('../session-utils');

// Invented fixture ids (never a real session id) and an invented project slug.
const PREFIXED = 'memda-11111111-2222-4333-8444-555555555555';
const BARE = '66666666-7777-4888-8999-000000000000';
const NESTED = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const DEEP = 'cccccccc-dddd-4eee-8fff-000000000000';
const SLUG = 'tmp-fixture-ws-proj';
const SESSION_META = '{"type":"session_meta","provider":"memda"}\n';

function sessionsDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-nested-utils-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The fixture layout: flat/prefixed, flat/bare, one nested project level, and one TWO-level nest. */
function seed(root) {
  fs.mkdirSync(path.join(root, SLUG), { recursive: true });
  fs.mkdirSync(path.join(root, 'nested-project', 'deeper'), { recursive: true });
  fs.writeFileSync(path.join(root, `${PREFIXED}.jsonl`), SESSION_META);
  fs.writeFileSync(path.join(root, `${BARE}.jsonl`), SESSION_META);
  fs.writeFileSync(path.join(root, SLUG, `${NESTED}.jsonl`), SESSION_META);
  fs.writeFileSync(path.join(root, 'nested-project', 'deeper', `${DEEP}.jsonl`), SESSION_META);
}

function memdaEntries(entries, root) {
  return entries
    .filter((entry) => entry.projectEntry === '__memda__')
    .map((entry) => path.relative(root, entry.filePath))
    .sort();
}

test('getAllSessionFiles lists the flat prefixed, the flat bare and the nested transcript', (t) => {
  const root = sessionsDir(t);
  seed(root);
  const found = memdaEntries(sessionUtils.getAllSessionFiles({
    memdaSessionsDir: root,
    claudeProjectsDir: path.join(root, '__no-claude-projects__'),
    codexSessionRoots: [path.join(root, '__no-codex__')],
    includeDesktop: false,
  }), root);
  // Sorted by name, so the expectation is sorted the same way: the brand prefix is renamed by the export, which moves
  // the prefixed name relative to the slug directory (`memda-` sorts after it, the export's spelling before it).
  assert.deepEqual(found, [`${BARE}.jsonl`, path.join(SLUG, `${NESTED}.jsonl`), `${PREFIXED}.jsonl`].sort());
});

test('getAllSessionFiles reports a nested transcript with its own project directory', (t) => {
  const root = sessionsDir(t);
  seed(root);
  const entries = sessionUtils.getAllSessionFiles({
    memdaSessionsDir: root,
    claudeProjectsDir: path.join(root, '__no-claude-projects__'),
    codexSessionRoots: [path.join(root, '__no-codex__')],
    includeDesktop: false,
  }).filter((entry) => entry.projectEntry === '__memda__');
  const nested = entries.find((entry) => entry.sessionId === NESTED);
  assert.equal(nested.projectPath, path.join(root, SLUG), 'the file\'s own project directory');
  assert.equal(nested.filePath, path.join(root, SLUG, `${NESTED}.jsonl`));
  const flat = entries.find((entry) => entry.sessionId === PREFIXED);
  assert.equal(flat.projectPath, root, 'a flat transcript keeps the root as its project');
});

test('a nest TWO levels deep is NOT listed (exactly one project level)', (t) => {
  const root = sessionsDir(t);
  seed(root);
  const found = memdaEntries(sessionUtils.getAllSessionFiles({
    memdaSessionsDir: root,
    claudeProjectsDir: path.join(root, '__no-claude-projects__'),
    codexSessionRoots: [path.join(root, '__no-codex__')],
    includeDesktop: false,
  }), root);
  assert.equal(found.includes(path.join('nested-project', 'deeper', `${DEEP}.jsonl`)), false);
  assert.equal(found.some((file) => file.includes(DEEP)), false);
});

test('the async walk lists all three too (bounded and unbounded)', async (t) => {
  const root = sessionsDir(t);
  seed(root);
  const previousHome = process.env.HOME;
  const previousSessions = process.env.MEMDA_SESSIONS_DIR;
  process.env.HOME = path.join(root, '__no-claude-home__');
  process.env.MEMDA_SESSIONS_DIR = root;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousSessions === undefined) delete process.env.MEMDA_SESSIONS_DIR; else process.env.MEMDA_SESSIONS_DIR = previousSessions;
  });

  const unbounded = await sessionUtils.getAllSessionFilesAsync({ codexRolloutMetadataBatch: async () => new Map() });
  assert.deepEqual(memdaEntries(unbounded, root), [
    `${BARE}.jsonl`, path.join(SLUG, `${NESTED}.jsonl`), `${PREFIXED}.jsonl`,
  ].sort());

  const bounded = await sessionUtils.getAllSessionFilesAsync({
    maxFiles: 100,
    projectEntriesBatch: undefined,
    codexRolloutMetadataBatch: async () => new Map(),
  });
  assert.deepEqual(memdaEntries(bounded, root), [
    `${BARE}.jsonl`, path.join(SLUG, `${NESTED}.jsonl`), `${PREFIXED}.jsonl`,
  ].sort());
});

test('a flat copy and a nested copy of ONE id: the nested copy wins (the agent\'s own file)', (t) => {
  const root = sessionsDir(t);
  fs.mkdirSync(path.join(root, SLUG), { recursive: true });
  fs.writeFileSync(path.join(root, `${PREFIXED}.jsonl`), SESSION_META);
  fs.writeFileSync(path.join(root, SLUG, `${PREFIXED}.jsonl`), SESSION_META);
  const entries = sessionUtils.getAllSessionFiles({
    memdaSessionsDir: root,
    claudeProjectsDir: path.join(root, '__no-claude-projects__'),
    codexSessionRoots: [path.join(root, '__no-codex__')],
    includeDesktop: false,
  }).filter((entry) => entry.projectEntry === '__memda__');
  assert.equal(entries.length, 1, 'one entry per transcript id');
  assert.equal(entries[0].filePath, path.join(root, SLUG, `${PREFIXED}.jsonl`));
});

test('a session directory does not hide the flat transcripts beside it', (t) => {
  const root = sessionsDir(t);
  seed(root);
  const entries = sessionUtils.getAllSessionFiles({
    memdaSessionsDir: root,
    claudeProjectsDir: path.join(root, '__no-claude-projects__'),
    codexSessionRoots: [path.join(root, '__no-codex__')],
    includeDesktop: false,
  }).filter((entry) => entry.projectEntry === '__memda__');
  assert.deepEqual(entries.map((entry) => entry.sessionId).sort(), [BARE, PREFIXED, NESTED].sort());
});

test('a missing sessions root is still not an error', (t) => {
  const root = sessionsDir(t);
  const entries = sessionUtils.getAllSessionFiles({
    memdaSessionsDir: path.join(root, 'never-created'),
    claudeProjectsDir: path.join(root, '__no-claude-projects__'),
    codexSessionRoots: [path.join(root, '__no-codex__')],
    includeDesktop: false,
  });
  assert.deepEqual(memdaEntries(entries, root), []);
});
