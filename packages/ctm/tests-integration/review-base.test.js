'use strict';
// Locks in the "smart compare base" contract:
// the default review base is "all branch work vs main" (committed + staged + unstaged),
// falling back to all-uncommitted on main — NOT the old working-tree-vs-HEAD which hid
// staged/committed work and produced a misleading empty "No changes detected" screen.
const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const gitUtils = require('../git-utils');

// CRITICAL: every git invocation must use a scrubbed env so a
// leaked ambient GIT_DIR can't redirect this file's git init/config/commit onto the
// real repo. See tools/git-test-env.js.
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');

const _dirs = [];
function mkRepo() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-review-base-'));
  _dirs.push(d);
  git(d, ['init', '-q']);
  git(d, ['config', 'user.email', 'ctm@test']);
  git(d, ['config', 'user.name', 'CTM Test']);
  git(d, ['config', 'commit.gpgsign', 'false']);
  git(d, ['checkout', '-q', '-b', 'main']);
  return d;
}
function git(d, args) { return execFileSync('git', args, { cwd: d, stdio: 'pipe', env: sanitizedGitEnv() }).toString().trim(); }
function write(d, rel, body) { fs.writeFileSync(path.join(d, rel), body); }
const paths = (files) => files.map(f => f.path).sort();

afterEach(() => { for (const d of _dirs) fs.rmSync(d, { recursive: true, force: true }); _dirs.length = 0; });

describe('git-utils review base resolution', () => {
  test('on main → default is all-uncommitted (staged + unstaged)', async () => {
    const d = mkRepo();
    write(d, 'base.txt', 'one\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    write(d, 'staged.txt', 'staged\n'); git(d, ['add', 'staged.txt']);
    write(d, 'unstaged.txt', 'unstaged\n'); // untracked → not part of `git diff HEAD`
    write(d, 'base.txt', 'one\ntwo\n');     // modified, unstaged

    const def = await gitUtils.getDefaultReviewBase(d);
    assert.strictEqual(def.kind, 'uncommitted');
    assert.strictEqual(def.sentinel, '--uncommitted');

    const { files } = await gitUtils.getDefaultDiffStat(d);
    // staged.txt (staged) + base.txt (unstaged modify); untracked files are not in `git diff HEAD`
    assert.deepStrictEqual(paths(files), ['base.txt', 'staged.txt']);
  });

  test('feature branch → default is vs-main and includes BOTH committed and uncommitted work', async () => {
    const d = mkRepo();
    write(d, 'base.txt', 'one\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);

    git(d, ['checkout', '-q', '-b', 'feature']);
    write(d, 'committed.txt', 'feature commit\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'feature work']);
    write(d, 'dirty.txt', 'uncommitted\n'); git(d, ['add', 'dirty.txt']); // staged, uncommitted

    const def = await gitUtils.getDefaultReviewBase(d);
    assert.strictEqual(def.kind, 'vs-main');
    assert.strictEqual(def.sentinel, '--vs-main');
    assert.strictEqual(def.mainBranch, 'main');
    assert.ok(def.mergeBase, 'has a merge-base SHA');

    // vs-main shows the committed feature file AND the uncommitted staged file
    const { files } = await gitUtils.getDefaultDiffStat(d);
    assert.deepStrictEqual(paths(files), ['committed.txt', 'dirty.txt']);

    // The OLD default (working tree vs HEAD) would have shown nothing committed —
    // prove the regression it fixes: plain getDiffStat (no base) misses committed.txt.
    const oldDefault = await gitUtils.getDiffStat(d);
    assert.ok(!paths(oldDefault).includes('committed.txt'),
      'old working-tree default hides committed branch work — the bug this fixes');
  });

  test('clean feature branch at main → falls back to uncommitted (no false vs-main)', async () => {
    const d = mkRepo();
    write(d, 'base.txt', 'one\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    git(d, ['checkout', '-q', '-b', 'feature']); // branched, no commits ahead, clean tree

    const def = await gitUtils.getDefaultReviewBase(d);
    assert.strictEqual(def.kind, 'uncommitted');
    const { files } = await gitUtils.getDefaultDiffStat(d);
    assert.deepStrictEqual(files, []);
  });

  test('getDiffVsRef(HEAD) returns all uncommitted (staged + unstaged)', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n'); git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    write(d, 'a.txt', 'a\nchanged\n');     // unstaged modify
    write(d, 'b.txt', 'b\n'); git(d, ['add', 'b.txt']); // staged add
    const files = await gitUtils.getDiffVsRef(d, 'HEAD');
    assert.deepStrictEqual(paths(files), ['a.txt', 'b.txt']);
  });
});

describe('git-utils.getFileAtRef (context expansion source)', () => {
  test('reads working-tree file contents (no ref)', async () => {
    const d = mkRepo();
    write(d, 'src.txt', 'l1\nl2\nl3\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    write(d, 'src.txt', 'l1\nl2-changed\nl3\nl4\n'); // working tree ahead of HEAD
    const content = await gitUtils.getFileAtRef(d, 'src.txt', '');
    assert.deepStrictEqual(content.split('\n'), ['l1', 'l2-changed', 'l3', 'l4', '']);
  });

  test('reads file contents at a commit SHA', async () => {
    const d = mkRepo();
    write(d, 'src.txt', 'orig1\norig2\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    const sha = git(d, ['rev-parse', 'HEAD']);
    write(d, 'src.txt', 'changed\n'); git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'second']);
    const content = await gitUtils.getFileAtRef(d, 'src.txt', sha);
    assert.deepStrictEqual(content.split('\n'), ['orig1', 'orig2', '']); // the committed version, not working tree
  });

  test('rejects path traversal', async () => {
    const d = mkRepo();
    await assert.rejects(() => gitUtils.getFileAtRef(d, '../../../etc/passwd', ''), /invalid path/);
    await assert.rejects(() => gitUtils.getFileAtRef(d, '/etc/passwd', ''), /invalid path/);
  });
});

// --- Untracked files as new-file diffs -----------------------------------------------
// Real temp repos; the lib is driven with the REAL gitUtils.git /
// gitUtils.parseDiff, and createDiffForBase with a runGitRead that dispatches exactly the
// ops the worktree worker now serves ('untrackedDiff', 'untrackedCount',
// 'getDefaultReviewBase' → { reviewBase }, matching workers/worktree-worker.js).
const { createReviewUntrackedDiff, createDiffForBase } = require('../lib/review-untracked-diff');
const differ = createReviewUntrackedDiff({ git: gitUtils.git, parseDiff: gitUtils.parseDiff });

// A runGitRead that mirrors workers/worktree-worker.js's op dispatch for the ops
// createDiffForBase needs — same shapes the worker returns ('getDefaultReviewBase' wraps
// in { reviewBase }, per worktree-worker.js case 'getDefaultReviewBase').
function mkRunGitRead(overrides = {}) {
  return async (op, payload = {}) => {
    if (overrides[op]) return overrides[op](payload);
    if (op === 'untrackedDiff') return differ.untrackedDiff(payload.cwd, payload || {});
    if (op === 'untrackedCount') return { total: (await differ.listUntracked(payload.cwd)).length };
    if (op === 'getDefaultReviewBase') return { reviewBase: await gitUtils.getDefaultReviewBase(payload.cwd) };
    throw new Error(`unexpected runGitRead op in test: ${op}`);
  };
}

describe('review untracked-as-new-file diffs', () => {
  test('working-tree scopes append the untracked file after the tracked edit', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    write(d, 'a.txt', 'a\nchanged\n'); // tracked edit
    write(d, 'new.txt', 'x\ny\n');      // untracked, 2 added lines

    const diffForBase = createDiffForBase({ gitUtils, runGitRead: mkRunGitRead() });
    for (const base of ['', '--uncommitted', '--vs-main']) {
      const { files, untracked } = await diffForBase(d, base);
      assert.deepStrictEqual(files.map(f => f.path), ['a.txt', 'new.txt'], `base=${base || '(empty)'}`);
      const row = files[1];
      assert.strictEqual(row.untracked, true);
      assert.strictEqual(row.isNew, true);
      assert.strictEqual(row.additions, 2);
      assert.strictEqual(row.hunks[0].newStart, 1);
      assert.strictEqual(untracked.total, 1);
      assert.strictEqual(untracked.shown, 1);
      assert.strictEqual(untracked.shadowed, 0);
    }
  });

  test('--staged and a commit SHA return untracked === null and no untracked rows', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    write(d, 'b.txt', 'b\n'); git(d, ['add', 'b.txt']); // staged only
    write(d, 'new.txt', 'n\n');                          // untracked
    const sha = git(d, ['rev-parse', 'HEAD']);

    const diffForBase = createDiffForBase({ gitUtils, runGitRead: mkRunGitRead() });
    const staged = await diffForBase(d, '--staged');
    assert.strictEqual(staged.untracked, null);
    assert.deepStrictEqual(staged.files.map(f => f.path), ['b.txt']);
    const commit = await diffForBase(d, sha);
    assert.strictEqual(commit.untracked, null);
    assert.deepStrictEqual(commit.files.map(f => f.path), ['a.txt']);
  });

  test('ignored files and untracked nested repos never appear', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    write(d, '.gitignore', 'ignored.txt\n');
    write(d, 'ignored.txt', 'nope\n');
    fs.mkdirSync(path.join(d, 'nested'));
    git(d, ['init', '-q', 'nested']); // untracked nested repo — ls-files prints "nested/"
    write(d, path.join('nested', 'f.txt'), 'n\n');
    write(d, 'new.txt', 'x\n');

    const { files, total } = await differ.untrackedDiff(d);
    assert.deepStrictEqual(files.map(f => f.path), ['.gitignore', 'new.txt']);
    assert.strictEqual(total, 2);
  });

  test('paths with spaces keep their exact listed path values', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    write(d, 'sp ace.txt', 's\n');
    fs.mkdirSync(path.join(d, 'x b'));
    write(d, path.join('x b', 'y.txt'), 'q\n');

    const { files } = await differ.untrackedDiff(d);
    assert.deepStrictEqual(files.map(f => f.path).sort(), ['sp ace.txt', 'x b/y.txt']);
  });

  test('binary, empty, and too-large rows have the expected shapes', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    write(d, 'b.bin', Buffer.from([0, 1, 2]));
    write(d, 'empty.txt', '');
    write(d, 'big.txt', 'z\n'.repeat(150 * 1024)); // 300 KB > 256 KB cap

    const { files } = await differ.untrackedDiff(d);
    const byPath = Object.fromEntries(files.map(f => [f.path, f]));
    assert.strictEqual(byPath['b.bin'].isBinary, true);
    assert.strictEqual(byPath['empty.txt'].hunks.length, 0);
    assert.strictEqual(byPath['empty.txt'].additions, 0);
    assert.strictEqual(byPath['big.txt'].tooLarge, true);
    assert.strictEqual(byPath['big.txt'].size, 307200);
    assert.strictEqual(byPath['big.txt'].hunks.length, 0);
    assert.strictEqual(byPath['big.txt'].language, 'plaintext');
  });

  test('205 files cap at 200 shown, 5 omitted, stable listing order', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    const expected = [];
    for (let i = 0; i < 205; i++) {
      const name = `f${String(i).padStart(3, '0')}.txt`;
      write(d, name, `${i}\n`);
      expected.push(name);
    }

    const res = await differ.untrackedDiff(d);
    assert.strictEqual(res.total, 205);
    assert.strictEqual(res.shown, 200);
    assert.strictEqual(res.omitted, 5);
    assert.deepStrictEqual(res.files.map(f => f.path), expected.slice(0, 200));
    // untrackedCount (base-info's count) is the FULL total, not the shown subset.
    const count = await differ.listUntracked(d);
    assert.strictEqual(count.length, 205);
  });

  test('a tracked-row path shadows its untracked twin (git rm --cached)', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    git(d, ['rm', '-q', '--cached', 'a.txt']); // staged deletion + untracked a.txt on disk

    const diffForBase = createDiffForBase({ gitUtils, runGitRead: mkRunGitRead() });
    const { files, untracked } = await diffForBase(d, '--uncommitted');
    const aRows = files.filter(f => f.path === 'a.txt');
    assert.strictEqual(aRows.length, 1, 'exactly one a.txt row (the tracked deletion)');
    assert.strictEqual(aRows[0].isDeleted, true);
    assert.strictEqual(untracked.shadowed, 1);
  });

  test('read-only — .git/index bytes+mtime unchanged, ?? status preserved', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    write(d, 'a.txt', 'a\nchanged\n');
    write(d, 'new.txt', 'x\ny\n');
    const idx = path.join(d, '.git', 'index');
    const snap = () => {
      const st = fs.statSync(idx);
      return { bytes: fs.readFileSync(idx).toString('base64'), mtimeMs: st.mtimeMs };
    };
    const before = snap();

    const diffForBase = createDiffForBase({ gitUtils, runGitRead: mkRunGitRead() });
    for (const base of ['', '--uncommitted', '--vs-main']) await diffForBase(d, base);
    await differ.listUntracked(d);

    const after = snap();
    assert.strictEqual(after.bytes, before.bytes, '.git/index bytes must not change');
    assert.strictEqual(after.mtimeMs, before.mtimeMs, '.git/index mtime must not change');
    const status = git(d, ['status', '--porcelain']);
    assert.ok(status.includes('?? new.txt'), `?? new.txt must survive; got: ${JSON.stringify(status)}`);
  });

  test('a hostile diff.external config is never executed', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    const marker = path.join(d, 'external-ran-marker.txt');
    const script = path.join(d, 'evil-diff.sh');
    fs.writeFileSync(script, `#!/bin/sh\necho ran > "${marker}"\nexit 0\n`);
    fs.chmodSync(script, 0o755);
    git(d, ['config', 'diff.external', script]);
    write(d, 'new.txt', 'x\ny\n');

    await differ.untrackedDiff(d);
    assert.ok(!fs.existsSync(marker), 'diff.external must never run from the untracked diff read path');
    // the row is still the real all-added diff, not the helper's output
    const { files } = await differ.untrackedDiff(d);
    const row = files.find(f => f.path === 'new.txt');
    assert.strictEqual(row.additions, 2);
  });

  test('a failed untracked listing degrades to tracked rows + error:list_failed', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    write(d, 'a.txt', 'a\nchanged\n');
    write(d, 'new.txt', 'x\n');

    const failing = async () => { throw new Error('listing failed (32 MB overflow)'); };
    const diffForBase = createDiffForBase({ gitUtils, runGitRead: mkRunGitRead({ untrackedDiff: failing }) });
    const { files, untracked } = await diffForBase(d, '');
    assert.deepStrictEqual(files.map(f => f.path), ['a.txt'], 'tracked rows still returned');
    assert.strictEqual(untracked.error, 'list_failed');
    assert.strictEqual(untracked.total, 0);
  });

  test('(base-info count): untrackedCount degrades to 0 on failure, real count on success', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    write(d, 'n1.txt', '1\n');
    write(d, 'n2.txt', '2\n');
    // The route's own wiring: .then(r => r.total).catch(() => 0) — mirror it exactly.
    const read = mkRunGitRead();
    assert.strictEqual(await read('untrackedCount', { cwd: d }).then(r => r.total).catch(() => 0), 2);
    const failing = mkRunGitRead({ untrackedCount: async () => { throw new Error('nope'); } });
    assert.strictEqual(await failing('untrackedCount', { cwd: d }).then(r => r.total).catch(() => 0), 0);
  });

  test('vanished paths (deleted between listing and diff) are counted, never emitted empty', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    write(d, 'new.txt', 'x\n');
    write(d, 'gone.txt', 'g\n');
    // Wrap git so the per-file diff for gone.txt rejects (as git() does on empty stdout):
    // the real disappearance is racy to stage, so the worker-visible failure mode — a
    // rejected per-file diff — is what the contract must handle.
    let once = true;
    const vanishing = createReviewUntrackedDiff({
      git: (cwd, args, maxBuffer) => {
        if (once && args[0] === 'diff' && args[args.length - 1] === 'gone.txt') {
          once = false;
          return Promise.reject(new Error('could not access gone.txt'));
        }
        return gitUtils.git(cwd, args, maxBuffer);
      },
      parseDiff: gitUtils.parseDiff,
    });
    const res = await vanishing.untrackedDiff(d);
    assert.strictEqual(res.vanished, 1);
    assert.deepStrictEqual(res.files.map(f => f.path), ['new.txt']);
  });
});

// --- parseDiff must not emit a phantom trailing context row. Every `diff --git`
// block ends with a newline, so a bare `block.split('\n')` yields a final `''` element
// that the hunk loop's `line === ''` branch turned into {type:'ctx'} past the end of the
// file — rendered as a blank numbered row after the last real line (live dev-instance
// finding, 2026-10-11). Root-cause fix: strip exactly one block-terminator newline before
// splitting; a REAL empty context line inside a hunk is written by git as ' ' (a space),
// never as '', so it survives.
describe('parseDiff emits no phantom trailing context row', () => {
  test('tracked diff: last hunk line is real, max newNum equals the file line count', async () => {
    const d = mkRepo();
    write(d, 'a.js', 'l1\nl2\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    write(d, 'a.js', 'l1\nl2\nl3\n'); // 2 lines → 3 lines

    const files = await gitUtils.getFullDiff(d);
    assert.strictEqual(files.length, 1);
    const hunk = files[0].hunks[0];
    const last = hunk.lines[hunk.lines.length - 1];
    assert.notDeepStrictEqual(
      { type: last.type, content: last.content },
      { type: 'ctx', content: '' },
      'the last line must not be a phantom empty ctx row'
    );
    const maxNewNum = Math.max(...hunk.lines.map(l => l.newNum || 0));
    assert.strictEqual(maxNewNum, 3, 'max newNum is the real last line (3), not one past it');
  });

  test('untracked diff: "x\\ny\\n" parses to exactly 2 add lines, no ctx tail', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    write(d, 'new.txt', 'x\ny\n');

    const { files } = await differ.untrackedDiff(d);
    const hunk = files.find(f => f.path === 'new.txt').hunks[0];
    assert.strictEqual(hunk.lines.length, 2);
    assert.ok(hunk.lines.every(l => l.type === 'add'), 'every line is an add, no ctx tail');
  });

  test('multi-file tracked diff: neither file carries a phantom trailing ctx line', async () => {
    const d = mkRepo();
    write(d, 'one.txt', 'o1\n');
    write(d, 'two.txt', 't1\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    write(d, 'one.txt', 'o1\no2\n');
    write(d, 'two.txt', 't1\nt2\nt3\n');

    const files = await gitUtils.getFullDiff(d);
    assert.deepStrictEqual(paths(files), ['one.txt', 'two.txt']);
    for (const file of files) {
      for (const hunk of file.hunks) {
        const last = hunk.lines[hunk.lines.length - 1];
        assert.notDeepStrictEqual(
          { type: last.type, content: last.content },
          { type: 'ctx', content: '' },
          `${file.path} must not end in a phantom empty ctx row`
        );
      }
    }
  });
});

describe('review base refs never reach git as options', () => {
  test('getFullDiff and getDiffStat reject an option-shaped base and git writes nothing', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    write(d, 'a.txt', 'a\nchanged\n');
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-review-out-')), 'x');
    _dirs.push(path.dirname(out));

    for (const fn of ['getFullDiff', 'getDiffStat', 'getDiffVsRef', 'getDiffStatVsRef']) {
      await assert.rejects(() => gitUtils[fn](d, `--output=${out}`), { code: 'CTM_INVALID_REVIEW_BASE' }, fn);
      await assert.rejects(() => gitUtils[fn](d, `-O${out}`), { code: 'CTM_INVALID_REVIEW_BASE' }, fn);
      await assert.rejects(() => gitUtils[fn](d, 'main;touch x'), { code: 'CTM_INVALID_REVIEW_BASE' }, fn);
    }
    assert.strictEqual(fs.existsSync(out), false, 'git must not have written the --output file');
  });

  test('an unknown ref-shaped base is refused instead of being handed to git diff', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    await assert.rejects(() => gitUtils.getFullDiff(d, 'no-such-branch'), { code: 'CTM_INVALID_REVIEW_BASE' });
  });

  test('branch names, short SHAs, HEAD and --staged behave as before', async () => {
    const d = mkRepo();
    write(d, 'a.txt', 'a\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'init']);
    git(d, ['checkout', '-q', '-b', 'feature']);
    write(d, 'b.txt', 'b\n');
    git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'feature work']);
    const short = git(d, ['rev-parse', '--short', 'HEAD']);
    write(d, 'staged.txt', 's\n'); git(d, ['add', 'staged.txt']);
    write(d, 'a.txt', 'a\nchanged\n');

    // branch: working tree vs the branch tip
    assert.deepStrictEqual(paths(await gitUtils.getFullDiff(d, 'main')), ['a.txt', 'b.txt', 'staged.txt']);
    assert.deepStrictEqual(paths(await gitUtils.getDiffStat(d, 'main')), ['a.txt', 'b.txt', 'staged.txt']);
    // short SHA: that commit's own changes
    assert.deepStrictEqual(paths(await gitUtils.getFullDiff(d, short)), ['b.txt']);
    assert.deepStrictEqual(paths(await gitUtils.getDiffStat(d, short)), ['b.txt']);
    // HEAD: all uncommitted work
    assert.deepStrictEqual(paths(await gitUtils.getDiffVsRef(d, 'HEAD')), ['a.txt', 'staged.txt']);
    assert.deepStrictEqual(paths(await gitUtils.getDiffStatVsRef(d, 'HEAD')), ['a.txt', 'staged.txt']);
    // internal --staged sentinel
    assert.deepStrictEqual(paths(await gitUtils.getDiffStat(d, '--staged')), ['staged.txt']);
    // relative refs keep working
    assert.deepStrictEqual(paths(await gitUtils.getDiffStat(d, 'HEAD~1')), ['a.txt', 'b.txt', 'staged.txt']);
  });
});
