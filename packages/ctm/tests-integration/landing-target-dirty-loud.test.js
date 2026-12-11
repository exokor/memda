'use strict';
// A land-first admission blocked by a dirty target must be LOUD, never a silent fallback.
//
// Under land-first the merge-first admission runs first; when the target checkout is dirty, `landTrain`
// refuses `target_dirty` and the members quietly take the gate-first path. That quiet downgrade
// hid a main checkout left dirty by a refused pull for a long stretch. `lib/landing/target-dirty.js`
// now records the fallback in the main-red ledger — the one durable ledger `land status` prints a line
// for — keyed by the WHOLE dirty-path set, and closes it once the checkout admits again.
//
// The `target_dirty` error these cases feed the recorder is produced by the REAL primitive
// (`lib/landing/git.js#ffCheckedOut`), not by a hand-written object, so the shape cannot drift.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const gitLib = require('../lib/landing/git');
const queue = require('../lib/landing/queue');
const targetDirty = require('../lib/landing/target-dirty');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Test',
  GIT_AUTHOR_EMAIL: 'landing-test@example.com',
  GIT_COMMITTER_NAME: 'Landing Test',
  GIT_COMMITTER_EMAIL: 'landing-test@example.com',
};

const tmpDirs = [];

after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: a fixture directory already removed (or a busy handle) — the OS tmp dir is swept */
    }
  }
});

function tmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

// Every git child passes `env: sanitizedGitEnv(...)` literally (git-spawn-lint, tools/git-test-env.js).
function run(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: { ...sanitizedGitEnv({ ...process.env, ...IDENTITY }), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function write(dir, rel, content) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
}

// A real `target_dirty` error: `ffCheckedOut` refuses a fast-forward that would overwrite a locally
// modified path, which is exactly the refusal a land-first admission sees on a dirty checkout.
function realTargetDirtyError(overlapping) {
  const dir = tmpDir('landing-target-dirty-loud-');
  run(dir, ['init', '-q', '-b', 'main', '.']);
  run(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  run(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  for (const rel of overlapping) write(dir, rel, 'committed\n');
  run(dir, ['add', '-A']);
  run(dir, ['commit', '-qm', 'c1']);
  run(dir, ['checkout', '-q', '-b', 'side']);
  for (const rel of overlapping) write(dir, rel, 'incoming\n');
  run(dir, ['add', '-A']);
  run(dir, ['commit', '-qm', 'c2']);
  const sha = run(dir, ['rev-parse', 'HEAD']).trim();
  run(dir, ['checkout', '-q', 'main']);
  for (const rel of overlapping) write(dir, rel, 'local uncommitted\n'); // overlaps the ff
  try {
    gitLib.ffCheckedOut(dir, sha);
    throw new Error('expected ffCheckedOut to refuse');
  } catch (error) {
    assert.strictEqual(error.code, 'target_dirty', `the primitive really produced target_dirty: ${error.message}`);
    return error;
  }
}

describe('a land-first fallback onto gate-first is recorded, not silent', () => {
  test('one record per distinct dirty-path set, no duplicate for a second admission, cleared when clean', async () => {
    const root = tmpDir('landing-target-dirty-root-');
    const error = realTargetDirtyError(['a.txt', 'b.txt']);

    const first = targetDirty.noteFallback(root, { error, jobId: 'job-one' });
    assert.ok(first, 'the fallback is recorded');
    assert.ok(String(first.file).startsWith('main checkout dirty:'), first.file);
    assert.match(String(first.file), /2 paths \(a\.txt, b\.txt\)/);
    assert.match(String(first.file), /— land-first falling back to gate-first$/);

    // A SECOND admission on the SAME dirty set re-stamps the one record; it never adds a second one.
    targetDirty.noteFallback(root, { error, jobId: 'job-two' });
    let records = await queue.listMainRed(root);
    assert.strictEqual(records.length, 1, 'one record for one dirty set');
    assert.strictEqual(records[0].file, first.file);
    assert.strictEqual(records[0].count, 2, 'the second admission re-stamped the same record');
    assert.deepStrictEqual(records[0].by, ['job-one', 'job-two']);

    // `land status` prints exactly this line for the ledger (`mainRedLine` → `main-red: N file(s): …`),
    // so an operator sees the dirty checkout and the fallback without opening anything.
    const line = queue.mainRedLine(records);
    assert.ok(line.includes('main checkout dirty: 2 paths (a.txt, b.txt) — land-first falling back to gate-first'), line);

    // A DIFFERENT dirty set is a different record.
    targetDirty.noteFallback(root, { error: realTargetDirtyError(['c.txt']), jobId: 'job-three' });
    records = await queue.listMainRed(root);
    assert.strictEqual(records.length, 2, 'a different dirty set is its own record');

    // Clean again: the admission proceeds and closes every fallback record.
    const closed = await targetDirty.clearFallback(root);
    assert.strictEqual(closed.length, 2);
    assert.deepStrictEqual(await queue.listMainRed(root), [], 'a clean checkout clears the signal');
    assert.strictEqual(queue.mainRedLine([]), null, 'and the status line goes away with it');
  });

  test('the message caps the shown paths at five and never names a job', async () => {
    const root = tmpDir('landing-target-dirty-cap-');
    const paths = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'].map((name) => `${name}/file.txt`);
    const record = targetDirty.noteFallback(root, { error: realTargetDirtyError(paths) });
    assert.match(String(record.file), /7 paths \(p1\/file\.txt, p2\/file\.txt, p3\/file\.txt, p4\/file\.txt, p5\/file\.txt, …\)/);
    assert.strictEqual((await queue.listMainRed(root)).length, 1);
  });

  test('only a target_dirty refusal is a fallback — a lost CAS is not dirt', () => {
    const root = tmpDir('landing-target-dirty-cas-');
    const casLost = new Error('ref moved');
    casLost.code = 'cas_lost';
    assert.strictEqual(targetDirty.noteFallback(root, { error: casLost, jobId: 'j' }), null);
    assert.strictEqual(targetDirty.noteFallback(root, { error: new Error('no code') }), null);
    // A target_dirty refusal that named no paths has nothing to record (the singleton path names them).
    const pathsless = new Error('dirty'); pathsless.code = 'target_dirty'; pathsless.paths = [];
    assert.strictEqual(targetDirty.noteFallback(root, { error: pathsless }), null);
    assert.strictEqual(fs.existsSync(path.join(root, 'main-red')), false, 'nothing was written');
  });
});
