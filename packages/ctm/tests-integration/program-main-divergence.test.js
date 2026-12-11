'use strict';
// Acceptance:
// lib/program/main-divergence.js against REAL scratch repositories — the counts, the refs and the
// null cases, and the proof that the async reader agrees with the synchronous
// lib/landing/sync.js#originStatus the watchdog used to call.
//
// The reader runs through node's own async execFile here (lib/process-launch.js is a pass-through in
// a process that never called startBroker), so this file spawns real git children on purpose — which
// is why it lives in tests-integration/. Fixtures are scratch repos under os.tmpdir(), with the
// host's global/system git config switched off (tools/git-test-env.js).

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const sync = require('../lib/landing/sync');
const { commonDir } = require('../lib/landing/git');
const { createMainDivergenceReader } = require('../lib/program/main-divergence');

const tmpDirs = [];

after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function run(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: { ...sanitizedGitEnv({ ...process.env }), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    encoding: 'utf8',
  });
}

// A real repository on `main` with `commits` commits and (optionally) a `.ctm.json`. The directory is
// realpath'd up front, the way lib/landing/config.js's own fixture does: `git rev-parse
// --show-toplevel` reports the physical path (e.g. /private/var/... on macOS), and every expectation
// below is written against that form.
// Writes (or rewrites) the repo's `.ctm.json`. Call it AFTER any further commit: a later `git add -A`
// would otherwise stage the file and the next checkout would delete it as "tracked there, not here".
function writeConfig(dir, config) {
  fs.writeFileSync(path.join(dir, '.ctm.json'), typeof config === 'string' ? config : JSON.stringify(config));
}

function mkRepo({ commits = 4, config = { landing: { publish: {} } } } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'main-divergence-')));
  tmpDirs.push(dir);
  run(dir, ['init', '-q', '-b', 'main', '.']);
  run(dir, ['config', 'user.name', 'Main Divergence Test']);
  run(dir, ['config', 'user.email', 'main-divergence@example.com']);
  const tips = [];
  for (let index = 0; index < commits; index += 1) {
    fs.writeFileSync(path.join(dir, `file-${index}.txt`), `commit ${index}\n`);
    run(dir, ['add', '-A']);
    run(dir, ['commit', '-qm', `commit ${index}`]);
    tips.push(run(dir, ['rev-parse', 'HEAD']).trim());
  }
  if (config !== false) writeConfig(dir, config);
  return { dir, tips };
}

const readerFor = (dir) => createMainDivergenceReader({ ctmRoot: dir });

// The synchronous reader this module replaces, wired exactly as lib/program/watchdog-wiring.js used
// to wire it: the policy's own target/publish and the repo's common dir.
function originStatusFor(dir) {
  return sync.originStatus({
    runGit: sync.gitRunner(dir),
    target: 'main',
    config: { target: 'main', publish: { remote: 'origin', branch: 'main' } },
    common: commonDir(dir),
  });
}

async function captureWarnings(fn) {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    return { value: await fn(), warnings };
  } finally {
    console.warn = original;
  }
}

// --- The counts, and agreement with the synchronous reader ---------------------------------

describe('read() against a real repository', () => {
  test('three commits on main past refs/remotes/origin/main resolve ahead 3, behind 0', async () => {
    const { dir, tips } = mkRepo();
    run(dir, ['update-ref', 'refs/remotes/origin/main', tips[0]]);

    const result = await readerFor(dir).read();
    assert.deepStrictEqual(result, { ahead: 3, behind: 0, target: 'main', ref: 'refs/remotes/origin/main' });

    // The same answer the synchronous originStatus gives on the same repo — the async reader
    // computes it from the same refs, so the watchdog's alert semantics cannot move.
    const status = originStatusFor(dir);
    assert.strictEqual(result.ahead, status.ahead);
    assert.strictEqual(result.behind, status.behind);
  });

  test('a remote branch ahead of main reads the other way round (behind), still from one rev-list', async () => {
    const { dir, tips } = mkRepo();
    run(dir, ['update-ref', 'refs/remotes/origin/main', tips[0]]);
    run(dir, ['checkout', '-q', '-b', 'origin-work', tips[3]]);
    fs.writeFileSync(path.join(dir, 'origin.txt'), 'ahead of main\n');
    run(dir, ['add', '-A']);
    run(dir, ['commit', '-qm', 'origin moves on']);
    run(dir, ['update-ref', 'refs/remotes/origin/main', run(dir, ['rev-parse', 'HEAD']).trim()]);
    run(dir, ['checkout', '-q', 'main']);
    writeConfig(dir, { landing: { publish: {} } });

    const result = await readerFor(dir).read();
    assert.strictEqual(result.ahead, 0);
    assert.strictEqual(result.behind, 1);
    const status = originStatusFor(dir);
    assert.strictEqual(status.ahead, 0);
    assert.strictEqual(status.behind, 1);
  });

  test('a named target beats the main/master default', async () => {
    const { dir, tips } = mkRepo();
    run(dir, ['branch', 'trunk', tips[1]]);
    run(dir, ['update-ref', 'refs/remotes/origin/main', tips[0]]);
    fs.writeFileSync(path.join(dir, '.ctm.json'), JSON.stringify({ landing: { target: 'trunk', publish: {} } }));

    const result = await readerFor(dir).read();
    assert.strictEqual(result.target, 'trunk');
    assert.strictEqual(result.ahead, 1, 'trunk is one commit past the remote tip');
  });
});

// --- Every failure is null, and never a rejection -------------------------------------------

describe('read() answers null against real repositories too', () => {
  test('no refs/remotes/origin/main (git exits 128) is null', async () => {
    const { dir } = mkRepo();
    assert.strictEqual(await readerFor(dir).read(), null);
  });

  test('no publish block in .ctm.json is null', async () => {
    const { dir, tips } = mkRepo({ config: { landing: { target: 'main' } } });
    run(dir, ['update-ref', 'refs/remotes/origin/main', tips[0]]);
    assert.strictEqual(await readerFor(dir).read(), null);
  });

  test('no .ctm.json at all is null (nothing tracks origin)', async () => {
    const { dir, tips } = mkRepo({ config: false });
    run(dir, ['update-ref', 'refs/remotes/origin/main', tips[0]]);
    assert.strictEqual(await readerFor(dir).read(), null);
  });

  test('invalid JSON in .ctm.json warns ONCE across two reads and resolves null both times', async () => {
    const { dir } = mkRepo({ config: '{"landing":{oops' });
    const reader = readerFor(dir);
    const { value, warnings } = await captureWarnings(async () => [await reader.read(), await reader.read()]);
    assert.deepStrictEqual(value, [null, null]);
    assert.strictEqual(warnings.length, 1, `one warn per (mtimeMs, size), got ${JSON.stringify(warnings)}`);
    assert.match(warnings[0], /^\[program-watchdog\] landing policy unreadable: /);
  });

  test('a directory that is not a git repository is null', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'main-divergence-bare-')));
    tmpDirs.push(dir);
    fs.writeFileSync(path.join(dir, '.ctm.json'), JSON.stringify({ landing: { publish: {} } }));
    assert.strictEqual(await readerFor(dir).read(), null);
  });
});
