'use strict';

// session-transcript-trash.js is the ONE place that
// moves a provider transcript out of the way instead of deleting it. These tests exercise the
// module directly (fully injected deps), never touching a real HOME.
//
// The module is async (fs.promises) -- main-thread-lint.js forbids sync fs
// calls in lib/. Test-side setup/assertions still use plain sync `fs` (tests/ isn't scanned by
// that lint); only the module's own exported functions are awaited.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  trashSessionArtifacts,
  findTrashedTranscript,
} = require('../lib/session-transcript-trash');
const { maskStringsAndComments, readLogicalSource } = require('./helpers/source-slice');

function makeTempRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('trashSessionArtifacts: primary moves jsonl + .bak + sibling dir into the layout with a manifest', async () => {
  const claudeProjectsRoot = makeTempRoot('ctm-trash-primary-');
  const trashRoot = makeTempRoot('ctm-trash-dest-');
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const jsonlPath = path.join(claudeProjectsRoot, `${sessionId}.jsonl`);
  const bakPath = `${jsonlPath}.bak`;
  const sessionDir = path.join(claudeProjectsRoot, sessionId);
  fs.writeFileSync(jsonlPath, 'transcript-content');
  fs.writeFileSync(bakPath, 'backup-content');
  fs.mkdirSync(sessionDir);
  fs.writeFileSync(path.join(sessionDir, 'meta.json'), '{}');

  const result = await trashSessionArtifacts({
    paths: [jsonlPath, bakPath, sessionDir],
    roots: [claudeProjectsRoot],
    reason: 'delete-session',
    ctmSessionId: sessionId,
    isPrimary: true,
    trashRoot,
    now: () => new Date('2026-09-21T10:20:30.000Z'),
  });

  assert.equal(result.trashed, 3);
  assert.equal(result.kept, 0);
  assert.equal(fs.existsSync(jsonlPath), false, 'original jsonl must be gone (moved, not copied)');
  assert.equal(fs.existsSync(bakPath), false);
  assert.equal(fs.existsSync(sessionDir), false);

  const manifestDir = path.join(trashRoot, `20260921T102030Z-${sessionId}`);
  const manifestPath = path.join(manifestDir, 'manifest.json');
  assert.equal(fs.existsSync(manifestPath), true, 'manifest.json must exist');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.reason, 'delete-session');
  assert.equal(manifest.ctmSessionId, sessionId);
  assert.equal(manifest.entries.length, 3);

  const trashedJsonl = path.join(manifestDir, 'claude-projects', `${sessionId}.jsonl`);
  assert.equal(fs.existsSync(trashedJsonl), true, 'jsonl must have moved under rootLabel claude-projects');
  assert.equal(fs.readFileSync(trashedJsonl, 'utf8'), 'transcript-content');
  const trashedDirFile = path.join(manifestDir, 'claude-projects', sessionId, 'meta.json');
  assert.equal(fs.existsSync(trashedDirFile), true, 'dir contents must have moved too');
});

test('trashSessionArtifacts: non-primary moves nothing, reports every candidate as kept', async () => {
  const claudeProjectsRoot = makeTempRoot('ctm-trash-nonprimary-');
  const trashRoot = makeTempRoot('ctm-trash-dest-');
  const jsonlPath = path.join(claudeProjectsRoot, 'session.jsonl');
  fs.writeFileSync(jsonlPath, 'content');

  let warned = null;
  const result = await trashSessionArtifacts({
    paths: [jsonlPath],
    roots: [claudeProjectsRoot],
    reason: 'delete-session',
    ctmSessionId: 'sess',
    isPrimary: false,
    trashRoot,
    warn: (msg) => { warned = msg; },
  });

  assert.equal(result.trashed, 0);
  assert.equal(result.kept, 1);
  assert.equal(fs.existsSync(jsonlPath), true, 'file must be left exactly in place on non-primary');
  assert.equal(fs.existsSync(trashRoot) && fs.readdirSync(trashRoot).length, 0, 'trash dir must stay empty');
  assert.match(warned || '', /kept 1 transcript artifact/);
});

test('trashSessionArtifacts: a rename failure leaves the file in place and counts it kept', async () => {
  const claudeProjectsRoot = makeTempRoot('ctm-trash-renamefail-');
  const trashRoot = makeTempRoot('ctm-trash-dest-');
  const jsonlPath = path.join(claudeProjectsRoot, 'session.jsonl');
  fs.writeFileSync(jsonlPath, 'content');

  const failingFs = Object.create(fsPromises);
  failingFs.rename = async () => {
    const err = new Error('cross-device link not permitted');
    err.code = 'EXDEV';
    throw err;
  };

  let loggedError = null;
  const result = await trashSessionArtifacts({
    paths: [jsonlPath],
    roots: [claudeProjectsRoot],
    reason: 'delete-session',
    ctmSessionId: 'sess',
    isPrimary: true,
    trashRoot,
    fs: failingFs,
    error: (msg) => { loggedError = msg; },
  });

  assert.equal(result.trashed, 0);
  assert.equal(result.kept, 1);
  assert.equal(fs.existsSync(jsonlPath), true, 'original file must still exist after a failed rename');
  assert.match(loggedError || '', /EXDEV/);
});

test('trashSessionArtifacts: paths outside the safe roots are ignored entirely', async () => {
  const claudeProjectsRoot = makeTempRoot('ctm-trash-scoped-');
  const outsideRoot = makeTempRoot('ctm-trash-outside-');
  const trashRoot = makeTempRoot('ctm-trash-dest-');
  const outsidePath = path.join(outsideRoot, 'not-a-transcript.jsonl');
  fs.writeFileSync(outsidePath, 'unrelated');

  const result = await trashSessionArtifacts({
    paths: [outsidePath],
    roots: [claudeProjectsRoot],
    reason: 'delete-session',
    ctmSessionId: 'sess',
    isPrimary: true,
    trashRoot,
  });

  assert.equal(result.trashed, 0);
  assert.equal(result.kept, 0);
  assert.equal(fs.existsSync(outsidePath), true, 'a path outside the safe roots must never be touched');
});

test('findTrashedTranscript: returns the newest manifest entry matching fileName', async () => {
  const claudeProjectsRoot = makeTempRoot('ctm-trash-find-');
  const trashRoot = makeTempRoot('ctm-trash-dest-');
  const jsonlPath = path.join(claudeProjectsRoot, 'dup.jsonl');

  fs.writeFileSync(jsonlPath, 'older');
  await trashSessionArtifacts({
    paths: [jsonlPath],
    roots: [claudeProjectsRoot],
    reason: 'delete-session',
    ctmSessionId: 'sess-old',
    isPrimary: true,
    trashRoot,
    now: () => new Date('2026-09-01T00:00:00.000Z'),
  });

  fs.writeFileSync(jsonlPath, 'newer');
  await trashSessionArtifacts({
    paths: [jsonlPath],
    roots: [claudeProjectsRoot],
    reason: 'delete-session',
    ctmSessionId: 'sess-new',
    isPrimary: true,
    trashRoot,
    now: () => new Date('2026-09-21T00:00:00.000Z'),
  });

  const found = await findTrashedTranscript({ trashRoot, fileName: 'dup.jsonl' });
  assert.ok(found, 'must find a trashed entry');
  assert.equal(found.originalPath, jsonlPath);
  assert.match(found.trashPath, /sess-new/);
  assert.equal(found.trashedAt, '2026-09-21T00:00:00.000Z');
  // The WHY travels with the lookup, so the card can say what happened instead of
  // guessing. It is the manifest's reason, never derived from the path.
  assert.equal(found.reason, 'delete-session');
  assert.deepEqual(Object.keys(found).sort(), ['originalPath', 'reason', 'trashPath', 'trashedAt']);
});

test('findTrashedTranscript: an archived trashed copy reports the archiver reason', async () => {
  const claudeProjectsRoot = makeTempRoot('ctm-trash-arch-');
  const trashRoot = makeTempRoot('ctm-trash-dest-');
  const jsonlPath = path.join(claudeProjectsRoot, 'arch.jsonl');
  fs.writeFileSync(jsonlPath, 'x');
  await trashSessionArtifacts({
    paths: [jsonlPath], roots: [claudeProjectsRoot], reason: 'archived', ctmSessionId: 'sess-arch',
    isPrimary: true, trashRoot, now: () => new Date('2026-10-22T04:09:51.838Z'),
  });
  const found = await findTrashedTranscript({ trashRoot, fileName: 'arch.jsonl' });
  assert.equal(found.reason, 'archived');
  assert.equal(found.trashedAt, '2026-10-22T04:09:51.838Z');
});

test('findTrashedTranscript: a manifest with no reason reports an empty string, never undefined', async () => {
  const trashRoot = makeTempRoot('ctm-trash-noreason-');
  const dir = path.join(trashRoot, '2026-10-22T00-00-00-000Z-plain');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(trashRoot, '2026-10-22T00-00-00-000Z-plain', 'manifest.json'), JSON.stringify({
    trashedAt: '2026-10-22T00:00:00.000Z',
    entries: [{ originalPath: '/p/plain.jsonl', trashPath: path.join(dir, 'plain.jsonl') }],
  }));
  const found = await findTrashedTranscript({ trashRoot, fileName: 'plain.jsonl' });
  assert.equal(found.reason, '');
  assert.equal(found.trashedAt, '2026-10-22T00:00:00.000Z');
});

test('findTrashedTranscript: returns null when the trash dir does not exist', async () => {
  const found = await findTrashedTranscript({
    trashRoot: path.join(os.tmpdir(), 'ctm-trash-never-created-' + Date.now()),
    fileName: 'anything.jsonl',
  });
  assert.equal(found, null);
});

// trashSessionArtifacts used to accept ANY existing path
// under a root -- including a directory with no transcript sibling, or a root itself -- and
// move the whole thing. These prove the tightened classification: only a `.jsonl`/`.jsonl.bak`
// file, or a directory whose sibling `.jsonl`/`.jsonl.bak` is in the SAME call, is ever a
// candidate; everything else is ignored outright (never kept, never trashed).

test('the root path itself is ignored -- never trashed, never counted as kept', async () => {
  const claudeProjectsRoot = makeTempRoot('ctm-trash-f1-root-');
  const trashRoot = makeTempRoot('ctm-trash-dest-');

  const result = await trashSessionArtifacts({
    paths: [claudeProjectsRoot],
    roots: [claudeProjectsRoot],
    reason: 'delete-session',
    ctmSessionId: 'sess',
    isPrimary: true,
    trashRoot,
  });

  assert.equal(result.trashed, 0);
  assert.equal(result.kept, 0);
  assert.equal(fs.existsSync(claudeProjectsRoot), true, 'the root directory itself must never be moved');
});

test('a project dir with no sibling .jsonl in this call is ignored', async () => {
  const claudeProjectsRoot = makeTempRoot('ctm-trash-f1-projdir-');
  const trashRoot = makeTempRoot('ctm-trash-dest-');
  const projectDir = path.join(claudeProjectsRoot, '-Users-x-ws-work');
  fs.mkdirSync(projectDir);
  fs.writeFileSync(path.join(projectDir, 'unrelated-child.jsonl'), 'not the sibling being tested');

  const result = await trashSessionArtifacts({
    paths: [projectDir],
    roots: [claudeProjectsRoot],
    reason: 'delete-session',
    ctmSessionId: 'sess',
    isPrimary: true,
    trashRoot,
  });

  assert.equal(result.trashed, 0);
  assert.equal(result.kept, 0);
  assert.equal(fs.existsSync(projectDir), true, 'a project dir with no sibling .jsonl passed in this call must never be moved');
});

test('a non-.jsonl file under a root is ignored', async () => {
  const claudeProjectsRoot = makeTempRoot('ctm-trash-f1-nonjsonl-');
  const trashRoot = makeTempRoot('ctm-trash-dest-');
  const otherFile = path.join(claudeProjectsRoot, 'notes.txt');
  fs.writeFileSync(otherFile, 'not a transcript');

  const result = await trashSessionArtifacts({
    paths: [otherFile],
    roots: [claudeProjectsRoot],
    reason: 'delete-session',
    ctmSessionId: 'sess',
    isPrimary: true,
    trashRoot,
  });

  assert.equal(result.trashed, 0);
  assert.equal(result.kept, 0);
  assert.equal(fs.existsSync(otherFile), true, 'a non-transcript file must never be moved');
});

test('a sibling session dir (with its .jsonl passed in the same call) still moves', async () => {
  const claudeProjectsRoot = makeTempRoot('ctm-trash-f1-sibling-');
  const trashRoot = makeTempRoot('ctm-trash-dest-');
  const sessionId = '22222222-2222-4222-8222-222222222222';
  const jsonlPath = path.join(claudeProjectsRoot, `${sessionId}.jsonl`);
  const sessionDir = path.join(claudeProjectsRoot, sessionId);
  fs.writeFileSync(jsonlPath, 'content');
  fs.mkdirSync(sessionDir);
  fs.writeFileSync(path.join(sessionDir, 'meta.json'), '{}');

  const result = await trashSessionArtifacts({
    paths: [jsonlPath, sessionDir],
    roots: [claudeProjectsRoot],
    reason: 'delete-session',
    ctmSessionId: sessionId,
    isPrimary: true,
    trashRoot,
    now: () => new Date('2026-09-22T00:00:00.000Z'),
  });

  assert.equal(result.trashed, 2, 'the jsonl AND its sibling dir must both move');
  assert.equal(result.kept, 0);
  assert.equal(fs.existsSync(jsonlPath), false);
  assert.equal(fs.existsSync(sessionDir), false);
});

// Two calls in the same second for the same session used
// to reuse the SAME manifest dir, so the second call's renameSync would silently overwrite the
// first call's already-trashed file and its manifest. This proves both trashed copies survive.

test('two calls with the same `now` and the same ctmSessionId never collide -- both copies and both manifests survive', async () => {
  const claudeProjectsRoot = makeTempRoot('ctm-trash-f2-');
  const trashRoot = makeTempRoot('ctm-trash-dest-');
  const sessionId = 'sess-collide';
  const jsonlPath = path.join(claudeProjectsRoot, 'a.jsonl');
  const sameNow = () => new Date('2026-09-22T12:00:00.000Z');

  fs.writeFileSync(jsonlPath, 'first-version');
  const first = await trashSessionArtifacts({
    paths: [jsonlPath],
    roots: [claudeProjectsRoot],
    reason: 'delete-session',
    ctmSessionId: sessionId,
    isPrimary: true,
    trashRoot,
    now: sameNow,
  });
  assert.equal(first.trashed, 1);
  assert.equal(first.kept, 0);

  // Recreate the file at the SAME original path (a second, unrelated session could very well
  // reuse the same jsonl filename after the first was trashed) and trash it again within the
  // same wall-clock second and the same ctmSessionId.
  fs.writeFileSync(jsonlPath, 'second-version');
  const second = await trashSessionArtifacts({
    paths: [jsonlPath],
    roots: [claudeProjectsRoot],
    reason: 'delete-session',
    ctmSessionId: sessionId,
    isPrimary: true,
    trashRoot,
    now: sameNow,
  });
  assert.equal(second.trashed, 1, 'the second call must still successfully trash its own file, not silently overwrite the first');
  assert.equal(second.kept, 0);

  const manifestDirs = fs.readdirSync(trashRoot).filter((name) => fs.statSync(path.join(trashRoot, name)).isDirectory());
  assert.equal(manifestDirs.length, 2, 'two distinct manifest dirs must exist -- no collision');

  const contents = manifestDirs
    .map((dirName) => path.join(trashRoot, dirName, 'claude-projects', 'a.jsonl'))
    .filter((p) => fs.existsSync(p))
    .map((p) => fs.readFileSync(p, 'utf8'));
  assert.deepEqual(contents.sort(), ['first-version', 'second-version'], 'both trashed copies must survive with their original content, neither overwritten');

  for (const dirName of manifestDirs) {
    const manifestPath = path.join(trashRoot, dirName, 'manifest.json');
    assert.equal(fs.existsSync(manifestPath), true, `manifest.json must exist in ${dirName}`);
  }
});

// CTM must never move a provider
// transcript to its trash on its own initiative. The fix deleted the archiver's move-to-trash
// step; this static scan is the ratchet that keeps it deleted: every call to
// trashSessionArtifacts() in the CTM tree must come from one of the reviewed,
// user-commanded callers below. Comments and string/regex literals are masked (same-length,
// so offsets stay valid) before scanning, so only real call sites can match.

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const TRASH_MODULE_REL = 'packages/ctm/lib/session-transcript-trash.js';

// Reviewed user-commanded callers only:
//   server.js::_deleteSessionArtifacts    -- user pressed Delete on a session
//   server.js::apiCleanEmptySessions      -- user pressed Clean Empty
//   bin/quarantine-review-junk-transcripts.js::runApply -- operator CLI (--apply --i-approved)
// The definition header `async function trashSessionArtifacts(` is deliberately NOT a caller
// and is excluded by the scanner, so the module itself contributes no entry.
const TRASH_CALL_ALLOWLIST = [
  'packages/ctm/bin/quarantine-review-junk-transcripts.js::runApply',
  'packages/ctm/server.js::_deleteSessionArtifacts',
  'packages/ctm/server.js::apiCleanEmptySessions',
];

function countLinesBefore(masked, offset) {
  let line = 1;
  for (let i = 0; i < offset; i += 1) if (masked[i] === '\n') line += 1;
  return line;
}

// Index of the delimiter that closes the one opened at startIndex (both on masked text).
function matchDelimiter(masked, startIndex, open, close) {
  let depth = 0;
  for (let i = startIndex; i < masked.length; i += 1) {
    if (masked[i] === open) depth += 1;
    else if (masked[i] === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Every named function header in the masked source, with the span of its body braces:
// `function name(`, `async function name(`, `name = async (` and `name = (`.
function collectFunctionHeaders(masked) {
  const pattern = /(?:(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\()/g;
  const headers = [];
  let match;
  while ((match = pattern.exec(masked)) !== null) {
    const name = match[1] || match[2];
    if (!name) continue;
    const openParen = match.index + match[0].length - 1;
    const closeParen = matchDelimiter(masked, openParen, '(', ')');
    if (closeParen < 0) continue;
    let brace = closeParen + 1;
    while (brace < masked.length && /\s/.test(masked[brace])) brace += 1;
    if (masked[brace] !== '{') continue;
    const closeBrace = matchDelimiter(masked, brace, '{', '}');
    if (closeBrace < 0) continue;
    headers.push({ name, bodyStart: brace, bodyEnd: closeBrace });
  }
  return headers;
}

// Name of the nearest named function whose body contains `offset`, or '<top-level>'.
function enclosingFunctionName(masked, offset, headers) {
  for (let i = headers.length - 1; i >= 0; i -= 1) {
    const header = headers[i];
    if (header.bodyStart < offset && offset < header.bodyEnd) return header.name;
  }
  return '<top-level>';
}

// Returns { calls, definitionHeaders }. `calls` holds every real invocation site.
function scanTrashCalls(source, relPath) {
  const masked = maskStringsAndComments(source);
  const headers = collectFunctionHeaders(masked);
  const calls = [];
  const definitionHeaders = [];
  const pattern = /trashSessionArtifacts\s*\(/g;
  let match;
  while ((match = pattern.exec(masked)) !== null) {
    const before = masked.slice(Math.max(0, match.index - 20), match.index);
    if (/(?:^|[^\w$])function\s+$/.test(before)) {
      definitionHeaders.push({ file: relPath, line: countLinesBefore(masked, match.index) });
      continue;
    }
    calls.push({
      file: relPath,
      line: countLinesBefore(masked, match.index),
      fn: enclosingFunctionName(masked, match.index, headers),
    });
  }
  return { calls, definitionHeaders };
}

function collectJsFilesUnder(absDir, acc = []) {
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const abs = path.join(absDir, entry.name);
    if (entry.isDirectory()) collectJsFilesUnder(abs, acc);
    else if (entry.name.endsWith('.js')) acc.push(abs);
  }
  return acc;
}

function scanRepositoryTrashCalls() {
  const ctm = path.join(REPO_ROOT, 'packages/ctm');
  const serverEntry = path.join(ctm, 'server.js');
  const files = [
    serverEntry,
    ...collectJsFilesUnder(path.join(ctm, 'lib')),
    ...collectJsFilesUnder(path.join(ctm, 'workers')),
    ...collectJsFilesUnder(path.join(ctm, 'bin')),
  ];
  const calls = [];
  const definitionHeaders = [];
  for (const abs of files) {
    const rel = path.relative(REPO_ROOT, abs).split(path.sep).join('/');
    // server.js is the split loader; the call sites it is pinned for live in the pre-split
    // program it composes, and stay attributed to `packages/ctm/server.js` (rel above).
    const text = abs === serverEntry
      ? readLogicalSource('packages/ctm/server.js')
      : fs.readFileSync(abs, 'utf8');
    const scanned = scanTrashCalls(text, rel);
    calls.push(...scanned.calls);
    definitionHeaders.push(...scanned.definitionHeaders);
  }
  return { calls, definitionHeaders };
}

test('only the user-commanded callers may call trashSessionArtifacts()', () => {
  const { calls, definitionHeaders } = scanRepositoryTrashCalls();
  const found = [...new Set(calls.map((c) => `${c.file}::${c.fn}`))].sort();
  const unexpected = calls.filter((c) => !TRASH_CALL_ALLOWLIST.includes(`${c.file}::${c.fn}`));
  const missing = TRASH_CALL_ALLOWLIST.filter((allowed) => !found.includes(allowed));
  const detail = `trashSessionArtifacts called outside the user-commanded allowlist: `
    + `${unexpected.length ? unexpected.map((c) => `${c.file}:${c.line} (${c.fn})`).join(', ') : '(none)'}`
    + `; missing reviewed callers: ${missing.length ? missing.join(', ') : '(none)'}`
    + `. Allowed: ${TRASH_CALL_ALLOWLIST.join(', ')}`;

  assert.equal(unexpected.length, 0, detail);
  assert.deepEqual(missing, [], detail);
  assert.deepEqual(found, TRASH_CALL_ALLOWLIST, detail);

  // The definition header is seen and skipped, never counted as a caller -- otherwise the
  // allowlist could pass vacuously with the scanner unable to match the one site it must see.
  assert.deepEqual(definitionHeaders.map((h) => h.file), [TRASH_MODULE_REL],
    `expected exactly one definition header, in ${TRASH_MODULE_REL}`);
});

test('meta: the scanner names the enclosing function and ignores masked comments/strings', () => {
  const sneaky = scanTrashCalls(
    'async function sneaky() { await trashSessionArtifacts({ paths: [] }); }',
    'packages/ctm/lib/transcript-archiver.js',
  );
  assert.deepEqual(sneaky.calls.map((c) => `${c.file}::${c.fn}`),
    ['packages/ctm/lib/transcript-archiver.js::sneaky']);

  const maskedOnly = scanTrashCalls(
    "// trashSessionArtifacts(\nconst s = 'trashSessionArtifacts(';",
    'packages/ctm/lib/transcript-archiver.js',
  );
  assert.deepEqual(maskedOnly.calls, [], 'comments and strings must be masked out');
});
