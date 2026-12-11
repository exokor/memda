'use strict';

// Tests for lib/command-targets.js — the path-aware target extractor behind
// deny-rule "except" entries ("deny rm everywhere except under /tmp").
//
// NOTE: fixtures contain destructive-looking strings (rm of system paths).
// They are DATA — we are testing the parser that classifies them.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const {
  extractVerbClauses,
  normalizeTargetPath,
  allTargetsUnder,
} = require('../lib/command-targets');

const HOME = '/Users/example-testuser';
const opts = { homedir: HOME };
const underTmp = (cmd, verb = 'rm') => allTargetsUnder(cmd, verb, '/tmp', opts);

describe('extractVerbClauses', () => {
  test('finds the verb clause and its targets, consuming flags', () => {
    const c = extractVerbClauses('rm -f -v /tmp/a.js /tmp/b.js', ['rm']);
    assert.equal(c.length, 1);
    assert.deepEqual(c[0].targets, ['/tmp/a.js', '/tmp/b.js']);
    assert.equal(c[0].recursive, false);
  });
  test('detects recursive flags incl. combined and --recursive', () => {
    assert.equal(extractVerbClauses('rm -rf /tmp/x', ['rm'])[0].recursive, true);
    assert.equal(extractVerbClauses('rm --recursive /tmp/x', ['rm'])[0].recursive, true);
  });
  test('skips env-assignment prefixes', () => {
    const c = extractVerbClauses('FOO=1 BAR=2 rm /tmp/x', ['rm']);
    assert.deepEqual(c[0].targets, ['/tmp/x']);
  });
  test('only clauses invoking the verb count; other clauses ignored', () => {
    const c = extractVerbClauses('ls -la && rm /tmp/x; echo done', ['rm']);
    assert.equal(c.length, 1);
    assert.deepEqual(c[0].targets, ['/tmp/x']);
  });
  test('multi-word verbs match in order (git clean)', () => {
    assert.equal(extractVerbClauses('git clean -fd build', ['git', 'clean']).length, 1);
    assert.equal(extractVerbClauses('git status', ['git', 'clean']).length, 0);
  });
  test('-- ends flag parsing', () => {
    const c = extractVerbClauses('rm -f -- -weird-file', ['rm']);
    assert.deepEqual(c[0].targets, ['-weird-file']);
  });
  test('chmod model skips the mode argument', () => {
    const c = extractVerbClauses('chmod -R 644 /tmp/x', ['chmod']);
    assert.deepEqual(c[0].targets, ['/tmp/x']);
  });
  test('chown model skips the owner argument', () => {
    const c = extractVerbClauses('chown user:group /tmp/x /tmp/y', ['chown']);
    assert.deepEqual(c[0].targets, ['/tmp/x', '/tmp/y']);
  });
  test('dd model takes targets only from of=', () => {
    const c = extractVerbClauses('dd if=/dev/zero of=/tmp/img bs=1M count=10', ['dd']);
    assert.deepEqual(c[0].targets, ['/tmp/img']);
  });
});

describe('normalizeTargetPath', () => {
  test('absolute path passes through; quotes stripped; trailing slash dropped', () => {
    assert.deepEqual(normalizeTargetPath('"/tmp/a b/"', opts), { abs: '/tmp/a b' });
  });
  test('~ and $HOME expand to the home directory', () => {
    assert.deepEqual(normalizeTargetPath('~/x', opts), { abs: `${HOME}/x` });
    assert.deepEqual(normalizeTargetPath('$HOME/x', opts), { abs: `${HOME}/x` });
    assert.deepEqual(normalizeTargetPath('${HOME}/x', opts), { abs: `${HOME}/x` });
  });
  test('repeated slashes collapse', () => {
    assert.deepEqual(normalizeTargetPath('//tmp///x', opts), { abs: '/tmp/x' });
  });
  test('relative, $VAR, backtick, dot-segment → unresolvable', () => {
    assert.equal(normalizeTargetPath('build/out', opts).unresolvable, true);
    assert.equal(normalizeTargetPath('$DIR/x', opts).unresolvable, true);
    assert.equal(normalizeTargetPath('`pwd`/x', opts).unresolvable, true);
    assert.equal(normalizeTargetPath('/tmp/../etc', opts).unresolvable, true);
    assert.equal(normalizeTargetPath('/tmp/.', opts).unresolvable, true);
  });
});

describe('allTargetsUnder — the path-exception decision', () => {
  test('plain rm of files under /tmp → true', () => {
    assert.equal(underTmp('rm -f /tmp/fake-codex-bigframe.js'), true);
    assert.equal(underTmp('rm -rf /tmp/memda-dev-4123 /tmp/scratch'), true);
  });
  test('quoted target under /tmp → true', () => {
    assert.equal(underTmp('rm -rf "/tmp/build dir/out"'), true);
  });
  test('target outside /tmp → false', () => {
    assert.equal(underTmp('rm -f /etc/passwd'), false);
    assert.equal(underTmp('rm -f /tmp/ok.js /etc/passwd'), false);
  });
  test('/tmp ITSELF is not under /tmp', () => {
    assert.equal(underTmp('rm -rf /tmp'), false);
    assert.equal(underTmp('rm -rf /tmp/'), false);
  });
  test('a second clause escaping /tmp → false', () => {
    assert.equal(underTmp('rm /tmp/a && rm -rf ~'), false);
    assert.equal(underTmp('rm /tmp/a; rm /etc/x'), false);
  });
  test('dot-segment trick → false', () => {
    assert.equal(underTmp('rm -rf /tmp/../etc'), false);
  });
  test('substitution payload invoking the verb outside /tmp → false', () => {
    assert.equal(underTmp('rm /tmp/a $(rm -rf /etc)'), false);
    assert.equal(underTmp('rm /tmp/a `rm /etc/x`'), false);
  });
  test('substitution cannot sever the verb from its real target', () => {
    assert.equal(underTmp('rm $(true) /etc/x'), false);
  });
  test('quoted payload invoking the verb is scanned (bash -c)', () => {
    // The deny prefix would not match "bash -c …", but compound forms can:
    assert.equal(underTmp('rm /tmp/a && bash -c "rm /etc/x"'), false);
  });
  test('relative / unresolvable targets fail closed', () => {
    assert.equal(underTmp('rm build/out'), false);
    assert.equal(underTmp('rm $DIR/x'), false);
    assert.equal(underTmp('rm'), false, 'verb with no visible targets');
  });
  test('verb absent entirely → false (exception is about THIS verb)', () => {
    assert.equal(underTmp('ls -la /tmp'), false);
  });
  test('~ and $HOME roots work', () => {
    assert.equal(allTargetsUnder('rm -f ~/scratch/x.txt', 'rm', '~/scratch', opts), true);
    assert.equal(allTargetsUnder('rm -f ~/other/x.txt', 'rm', '~/scratch', opts), false);
  });
  test('root glob suffixes are tolerated (/tmp/** ≡ /tmp)', () => {
    assert.equal(allTargetsUnder('rm /tmp/x', 'rm', '/tmp/**', opts), true);
    assert.equal(allTargetsUnder('rm /tmp/x', 'rm', '/tmp/*', opts), true);
  });
  test('other verbs: mv/cp/chmod/dd respect their arg models', () => {
    assert.equal(allTargetsUnder('mv /tmp/a /tmp/b', 'mv', '/tmp', opts), true);
    assert.equal(allTargetsUnder('mv /etc/x /tmp/', 'mv', '/tmp', opts), false);
    assert.equal(allTargetsUnder('cp -r /tmp/a /tmp/b', 'cp', '/tmp', opts), true);
    assert.equal(allTargetsUnder('chmod -R 755 /tmp/dir', 'chmod', '/tmp', opts), true);
    assert.equal(allTargetsUnder('chmod 777 /etc/shadow', 'chmod', '/tmp', opts), false);
    assert.equal(allTargetsUnder('dd if=/dev/zero of=/tmp/img bs=1M', 'dd', '/tmp', opts), true);
    assert.equal(allTargetsUnder('dd if=/dev/zero of=/dev/sda', 'dd', '/tmp', opts), false);
    assert.equal(allTargetsUnder('mkdir -p /tmp/new/dir', 'mkdir', '/tmp', opts), true);
    assert.equal(allTargetsUnder('touch /tmp/stamp', 'touch', '/tmp', opts), true);
  });
  test('multi-word verb with path targets (git clean is out of model but safe)', () => {
    // 'git clean -fd build' → target 'build' is relative → fail closed.
    assert.equal(allTargetsUnder('git clean -fd build', 'git clean', '/tmp', opts), false);
  });
  test('redirect tokens fail closed', () => {
    assert.equal(underTmp('rm /tmp/a > /etc/log'), false);
  });
});
