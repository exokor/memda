'use strict';

// The count-ceiling
// inventory that keeps the EMFILE crash from coming back one site at a time.
//
// The failure mode this guards against: when the watcher count is exceeded the process exits on
//   Error: EMFILE: too many open files, watch
//       at FSWatcher._handle.onchange (node:internal/fs/watchers:214:21)
// On macOS libuv rebuilds ONE FSEventStream per loop and, when FSEventStreamStart() fails,
// broadcasts UV_EMFILE to EVERY directory watcher at once (src/unix/fsevents.c,
// "Broadcast error to all handles"). That arrives on the ASYNC path, so the synchronous
// try/catch around watch() is not a listener: a Node EventEmitter with no 'error' listener
// throws and the process exits. Every creation site must attach one — lib/review-repo-registry.js
// _watchDir creates through the injectable watchFn seam (census: 7 creation sites, 6 with a listener).
//
// This test pins the census. A new FSWatcher creation site — in CTM, in Memda, or in the
// repo-root bin/ — fails here until it is listed below WITH an 'error' listener, so the next
// one can't be discovered by a crash loop on someone's machine instead.
//
// It is a pure source scan: no spawn, no port, no DB, no temp dir (hence tests/, not
// tests-integration/).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// Repo root by marker walk (packages/shared/repo-root.js), never a hand-counted `__dirname` depth: the walk
// works in the tools layout and in the oss export, where this file moves to packages/ctm/tests/.
const { resolveRepoRoot, binDirName } = require('@memda/shared/repo-root');
const REPO_ROOT = resolveRepoRoot(__dirname);
// The repository-root entry-script directory AS THIS TREE SPELLS IT (`bin` here, `tools` in the oss
// export). The census below lists files in it, so a bare `bin` literal would name a directory the
// export does not have (the export renames it) and the inventory would report every listed file as
// missing a creation site.
const BIN_DIR = binDirName(__dirname);

// FSWatcher creation sites (CTM + Memda + root bin, non-test). Every entry must create
// its FSWatcher with an 'error' listener attached in the same function.
//
// moved the three CTM directory-watch owners onto the watch worker:
//   - workers/watch-worker.js is now the ONE site that calls fs.watch for them (inside the worker
//     thread, so a libuv FSEvents close() blocks that thread and never the main loop), and it
//     carries the 'error' listener.
//   - lib/fs-watcher.js, lib/fs-watcher-root-watch.js and lib/review-repo-registry.js create
//     handles through lib/watch-worker-client.js instead, so only the last of the three still
//     matches a creation pattern (its injectable `watchFn(` seam, defaulted to the client).
const WATCHER_CREATORS = [
  'packages/ctm/workers/watch-worker.js', // in the worker: fs.watch + its 'error' listener
  'packages/ctm/lib/review-repo-registry.js', // _watchDir :682 (watchFn = getDefaultWatchClient().watch :587)
  'packages/ctm/workers/claude-desktop-index-process.js', // :531, reports via IPC
  'packages/agent/lib/config-watcher.js', // :23
  'packages/agent/workers/mcp-gateway-process.js', // :394
  `${BIN_DIR}/test-gate-progress.js`, // :151
  `${BIN_DIR}/fs-event-census.js`, // runCensus :216 (staging census)
  `${BIN_DIR}/fsevents-probe.js`, // :70 probe attempt (error listener :75; runs in a child / CLI, never the CTM main loop)
  `${BIN_DIR}/test-path-budget.js`, // measureTestPaths fs.watch on the measurement TMPDIR (error listener right after; short-lived CLI, never the CTM main loop)
];

// enforcement: the owners above must never put an fs.watch handle back on the main
// loop — that is the freeze this guards (a main-thread sample stuck in
// HandleWrap::Close → uv__fsevents_close → uv_sem_wait). Checked as source, because a direct
// call is exactly the regression, and checked with comments masked so prose about fs.watch does
// not read as a site.
const WATCH_WORKER_OWNERS = [
  'packages/ctm/lib/fs-watcher.js',
  'packages/ctm/lib/fs-watcher-root-watch.js',
  'packages/ctm/lib/review-repo-registry.js',
];
const DIRECT_WATCH_PATTERNS = [
  ['fs.watch(', 'a direct fs.watch( call'],
  [': fs.watch;', 'the bare `: fs.watch;` default'],
];

// The transport pin: `workers/watch-worker.js` must run as a forked CHILD PROCESS, and the client must fork it —
// never host it in a Node `Worker` thread again. The reason: `process.exit()` joins every worker
// thread synchronously (`Environment::stop_sub_worker_contexts -> Worker::JoinThread`) and that
// thread's environment teardown closes every `fs.watch` handle one at a time — at a large count
// that can stall for minutes against a saturated fseventsd. A killed
// child exits in ~10 ms at any N. Comments are masked, so prose about the old transport is not a
// site.
// Repo-relative paths derived from this file's own location (no project-name literals).
const repoRelative = (...segments) => path.relative(REPO_ROOT, path.join(__dirname, '..', ...segments)).split(path.sep).join('/');
const TRANSPORT_PIN = [
  {
    file: repoRelative('workers', 'watch-worker.js'),
    pattern: /require\(\s*['"](?:node:)?worker_threads['"]\s*\)/,
    description: 'requires worker_threads — the watch worker must be a forked child process',
  },
  {
    file: repoRelative('lib', 'watch-worker-client.js'),
    pattern: /\bnew\s+Worker\s*\(/,
    description: 'constructs a Worker — the watch worker must be forked as a child process',
  },
];

// A textual grep would miss the indirect creators (watchFn/watchFactory) this census is
// specifically built to cover.
const CREATION_PATTERNS = ['fs.watch(', 'fs.promises.watch(', 'fs.watchFile(', 'watchFn(', 'watchFactory(', 'fsImpl.watch('];
const ERROR_LISTENER_FORMS = [".on('error'", ".on?.('error'"];

const SCAN_TREES = [
  'packages/ctm/lib',
  'packages/ctm/server',
  'packages/ctm/workers',
  'packages/ctm/bin',
  'packages/agent/lib',
  'packages/agent/workers',
  'packages/agent/bin',
  BIN_DIR,
];
const SCAN_FILES = ['packages/ctm/server.js'];
// memda's top level is capped at *.js (not recursive) — the daemon entry points.
const SCAN_FILE_DIRS = ['packages/agent'];
const SKIP_DIR_NAMES = ['node_modules', 'public', 'docs', 'vendor'];

// Comments are masked first: ordinary prose (this file's own header included) quotes
// `fs.watch(` and would otherwise read as a site. Newlines are preserved so a reported line
// number still points at the real line.
function maskComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, ' ');
}

function shouldSkipDir(name) {
  return SKIP_DIR_NAMES.includes(name) || name.startsWith('tests');
}

function walkJsFiles(absDir, out) {
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return out; /* expected: an absent scan tree contributes no files (paths are asserted below) */
  }
  for (const entry of entries) {
    const abs = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      if (shouldSkipDir(entry.name)) continue;
      walkJsFiles(abs, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(abs);
    }
  }
  return out;
}

function scanFiles() {
  const files = [];
  for (const tree of SCAN_TREES) walkJsFiles(path.join(REPO_ROOT, tree), files);
  for (const file of SCAN_FILES) files.push(path.join(REPO_ROOT, file));
  for (const dir of SCAN_FILE_DIRS) {
    for (const entry of fs.readdirSync(path.join(REPO_ROOT, dir), { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.js')) files.push(path.join(REPO_ROOT, dir, entry.name));
    }
  }
  return files;
}

function relative(abs) {
  return path.relative(REPO_ROOT, abs).split(path.sep).join('/');
}

// file (repo-relative) -> ['<file>:<line>:<pattern>', ...]
function findWatcherCreators(files) {
  const found = new Map();
  for (const abs of files) {
    const masked = maskComments(fs.readFileSync(abs, 'utf8')).split('\n');
    const hits = [];
    for (let i = 0; i < masked.length; i++) {
      for (const pattern of CREATION_PATTERNS) {
        if (masked[i].includes(pattern)) hits.push(`${relative(abs)}:${i + 1}:${pattern}`);
      }
    }
    if (hits.length) found.set(relative(abs), hits);
  }
  return found;
}

test('every FSWatcher creation site in CTM + Memda + root bin is inventoried and carries an error listener', () => {
  const files = scanFiles();
  // Guard against a silently-broken walker (a renamed tree, a wrong REPO_ROOT) passing the
  // set-equality check by finding nothing at all.
  assert.ok(files.length > 200, `the scan must walk the real trees (found ${files.length} .js files under ${REPO_ROOT})`);

  const found = findWatcherCreators(files);
  const foundFiles = [...found.keys()].sort();
  const listed = [...WATCHER_CREATORS].sort();

  const unlisted = foundFiles.filter((file) => !listed.includes(file));
  if (unlisted.length) {
    assert.fail(
      unlisted
        .map((file) => `unlisted FSWatcher creator ${file}: add it to the inventory with its 'error' listener\n    ${found.get(file).join('\n    ')}`)
        .join('\n'),
    );
  }

  const missing = listed.filter((file) => !foundFiles.includes(file));
  assert.deepEqual(
    missing,
    [],
    `the inventory lists file(s) with no FSWatcher creation site any more — remove them from WATCHER_CREATORS: ${missing.join(', ')}`,
  );

  assert.deepEqual(foundFiles, listed, 'the inventory must be exactly the set of FSWatcher creation sites');

  // every listed creator attaches an 'error' listener on the handle it creates. Without
  // one, Node's EventEmitter throws the error out of the watcher callback and the process
  // exits — exactly the EMFILE crash this inventory exists to prevent.
  for (const file of WATCHER_CREATORS) {
    const masked = maskComments(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'));
    assert.ok(
      ERROR_LISTENER_FORMS.some((form) => masked.includes(form)),
      `${file}: no watcher 'error' listener found (expected ${ERROR_LISTENER_FORMS.join(' or ')})`,
    );
  }
});

// enforcement (the "main-thread watch lint" half): the three owners must reach
// fs.watch only through lib/watch-worker-client.js. A direct call — or a re-introduced
// `: fs.watch;` default — puts every directory watcher back on the loop whose close() blocks on
// libuv's FSEvents semaphore (src/unix/fsevents.c uv__fsevents_close), which is the stall this
// guard exists to prevent. The behaviour itself is covered by tests-integration/watch-worker.test.js.
test('no watch owner creates an fs.watch handle on the main thread', () => {
  for (const file of WATCH_WORKER_OWNERS) {
    const masked = maskComments(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'));
    for (const [pattern, description] of DIRECT_WATCH_PATTERNS) {
      assert.ok(
        !masked.includes(pattern),
        `${file}: ${description} found — directory watchers must go through lib/watch-worker-client.js`,
      );
    }
  }
});

// transport pin: the watch worker is a forked child process, and the client forks it. A
// Node Worker thread would reintroduce the stall — process.exit() joins it
// synchronously and its environment teardown closes every fs.watch handle one at a time.
test('the watch worker is a forked child process, never a Worker thread', () => {
  for (const { file, pattern, description } of TRANSPORT_PIN) {
    const masked = maskComments(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'));
    assert.ok(
      !pattern.test(masked),
      `${file}: ${description} — a Worker thread is joined by process.exit and closes every fs.watch handle serially; the child is SIGKILLed and reclaimed by the kernel`,
    );
  }
});
