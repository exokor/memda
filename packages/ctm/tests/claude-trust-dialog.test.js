'use strict';
//
// `detectClaudeFolderTrustDialog` returns the dialog shape on Claude Code's folder-trust
//        screen (fixtures from a probe: a `claude` PTY at 120x40 in a
//        fresh `git init` tmp dir, snapshotted before and after one Down), for BOTH cancel-label
//        variants, and returns null for the settings-trust dialog, the auto-mode notice and the
//        usage-limit menu.
// `trustDialogNextStep` — caret on cancel → `down`; caret on confirm → `confirm`; a path
//        outside the trusted dirs → `refuse/path_not_trusted`; the home dir → `refuse/home_dir`; no
//        caret → `refuse/caret_unknown`; a path wrapped across two rows still matches.
//
// Test hygiene: pure module, no process.env writes, no DB, no server, no ports.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  CONFIRM_LABEL, CANCEL_LABELS, TITLE,
  detectClaudeFolderTrustDialog, trustDialogNextStep, trustedDirsForSession,
} = require('../lib/claude-trust-dialog');

const FIXTURES = path.join(__dirname, 'fixtures', 'claude-trust-dialog');
const BEFORE_DOWN = fs.readFileSync(path.join(FIXTURES, 'before-down.txt'), 'utf8'); // caret on CANCEL
const AFTER_DOWN = fs.readFileSync(path.join(FIXTURES, 'after-down.txt'), 'utf8');   // caret on CONFIRM
const FIXTURE_PATH = '/tmp/fixture-repo';

// A "No, continue without these permissions" spelling of the same screen (the branch Claude paints
// when the folder carries restricted permissions).
const WITH_PERMISSIONS = BEFORE_DOWN.split('\n')
  .map((line) => (line.includes(CANCEL_LABELS[0]) ? line.replace(CANCEL_LABELS[0], CANCEL_LABELS[1]) : line))
  .join('\n');

// ── Screens that must NOT match (built from the same strings) ─────────────────────────────────────
const SETTINGS_TRUST = [
  ' Accessing workspace:',
  '',
  ' /tmp/fixture-repo',
  '',
  ' Do you trust the files in this folder?',
  ' Claude Code will be able to read, edit, and execute files here.',
  '',
  '   No, exit Claude Code',
  ' ❯ Yes, I trust these settings',
  '',
  ' Enter to confirm · Esc to cancel',
].join('\n');
const AUTO_MODE_NOTICE = [
  "We're changing auto mode to no longer charge for classifier requests in Claude Code.",
  "However, this session isn't eligible.",
  'Enter to continue · Esc to cancel',
].join('\n');
const USAGE_LIMIT_MENU = [
  "You've hit your weekly limit · resets Monday 9:00am",
  '',
  ' ❯ 1. Stop and wait for limit to reset',
  '   2. Switch to usage credits',
  '   3. Continue with another account',
  '',
  ' Enter to confirm · Esc to cancel',
].join('\n');

// ── The detector ─────────────────────────────────────────────────────────────────────────
test('the real before-Down screen (caret on cancel) is a `folder` hit', () => {
  const hit = detectClaudeFolderTrustDialog(BEFORE_DOWN);
  assert.ok(hit, 'the captured screen must be recognised');
  assert.equal(hit.variant, 'folder');
  assert.equal(hit.caret, 'cancel');
  assert.equal(hit.path, FIXTURE_PATH);
  assert.match(hit.fingerprint, /^[a-f0-9]{16}$/);
});

test('the real after-Down screen (caret on confirm) is the same hit, caret moved', () => {
  const hit = detectClaudeFolderTrustDialog(AFTER_DOWN);
  assert.ok(hit);
  assert.equal(hit.variant, 'folder');
  assert.equal(hit.caret, 'confirm');
  assert.equal(hit.path, FIXTURE_PATH);
});

test('the fingerprint is stable across the caret move (same variant + path)', () => {
  assert.equal(
    detectClaudeFolderTrustDialog(BEFORE_DOWN).fingerprint,
    detectClaudeFolderTrustDialog(AFTER_DOWN).fingerprint,
  );
});

test('the "No, continue without these permissions" spelling is the second variant', () => {
  const hit = detectClaudeFolderTrustDialog(WITH_PERMISSIONS);
  assert.ok(hit);
  assert.equal(hit.variant, 'folder_with_permissions');
  assert.equal(hit.path, FIXTURE_PATH);
});

test('the two variants do not share a fingerprint', () => {
  assert.notEqual(
    detectClaudeFolderTrustDialog(BEFORE_DOWN).fingerprint,
    detectClaudeFolderTrustDialog(WITH_PERMISSIONS).fingerprint,
  );
});

test('the settings-trust dialog is NOT a folder-trust hit', () => {
  assert.equal(detectClaudeFolderTrustDialog(SETTINGS_TRUST), null);
});

test('the auto-mode notice and the usage-limit menu are NOT hits', () => {
  assert.equal(detectClaudeFolderTrustDialog(AUTO_MODE_NOTICE), null);
  assert.equal(detectClaudeFolderTrustDialog(USAGE_LIMIT_MENU), null);
});

test('a missing footer, title or cancel label is NOT a hit', () => {
  const noFooter = BEFORE_DOWN.split('\n').filter((l) => !/enter to confirm/i.test(l)).join('\n');
  assert.equal(detectClaudeFolderTrustDialog(noFooter), null);
  const noTitle = BEFORE_DOWN.split('\n').filter((l) => !l.includes(TITLE)).join('\n');
  assert.equal(detectClaudeFolderTrustDialog(noTitle), null);
  const noCancel = BEFORE_DOWN.split('\n').filter((l) => !CANCEL_LABELS.some((c) => l.includes(c))).join('\n');
  assert.equal(detectClaudeFolderTrustDialog(noCancel), null);
  assert.equal(detectClaudeFolderTrustDialog(''), null);
  assert.equal(detectClaudeFolderTrustDialog(null), null);
});

test('ANSI escapes around the screen do not defeat the detector', () => {
  const noisy = `\u001b[2J\u001b[H${BEFORE_DOWN.replace(TITLE, `\u001b[1m${TITLE}\u001b[22m`)}`;
  const hit = detectClaudeFolderTrustDialog(noisy);
  assert.ok(hit);
  assert.equal(hit.path, FIXTURE_PATH);
});

// ── The next-step table ──────────────────────────────────────────────────────────────────
const HIT = detectClaudeFolderTrustDialog(BEFORE_DOWN);
const TRUSTED = [FIXTURE_PATH, '/Users/example/ws/project'];

test('caret on cancel → down', () => {
  const step = trustDialogNextStep({ hit: HIT, trustedDirs: TRUSTED, homeDir: '/home/example' });
  assert.equal(step.action, 'down');
});

test('caret on confirm → confirm', () => {
  const hit = detectClaudeFolderTrustDialog(AFTER_DOWN);
  const step = trustDialogNextStep({ hit, trustedDirs: TRUSTED, homeDir: '/home/example' });
  assert.equal(step.action, 'confirm');
});

test('a path outside the trusted dirs → refuse/path_not_trusted', () => {
  const step = trustDialogNextStep({ hit: HIT, trustedDirs: ['/some/other/place'], homeDir: '/home/example' });
  assert.deepEqual(step, { action: 'refuse', reason: 'path_not_trusted' });
});

test('the home dir → refuse/home_dir (even when it is also "trusted")', () => {
  const step = trustDialogNextStep({ hit: HIT, trustedDirs: [FIXTURE_PATH], homeDir: FIXTURE_PATH });
  assert.deepEqual(step, { action: 'refuse', reason: 'home_dir' });
});

test('no caret on either row → refuse/caret_unknown', () => {
  const hit = { ...HIT, caret: null };
  const step = trustDialogNextStep({ hit, trustedDirs: TRUSTED, homeDir: '/home/example' });
  assert.deepEqual(step, { action: 'refuse', reason: 'caret_unknown' });
});

test('no dialog → refuse/no_dialog', () => {
  assert.deepEqual(trustDialogNextStep({ hit: null, trustedDirs: TRUSTED, homeDir: '/home/example' }),
    { action: 'refuse', reason: 'no_dialog' });
});

test('a path wrapped across two rows still matches (whitespace removed before compare)', () => {
  // Re-wrap the fixture path row at a narrow width, exactly as Ink would (`/tmp/fixture-` + `repo`).
  const wrapped = BEFORE_DOWN.replace(
    ` ${FIXTURE_PATH}`,
    ' /tmp/fixture-\n repo',
  );
  const hit = detectClaudeFolderTrustDialog(wrapped);
  assert.ok(hit, 'the wrapped screen must still be recognised');
  assert.equal(hit.path, FIXTURE_PATH);
  const step = trustDialogNextStep({ hit, trustedDirs: TRUSTED, homeDir: '/home/example' });
  assert.equal(step.action, 'down');
});

test('a trusted dir that differs only by surrounding whitespace still matches', () => {
  const step = trustDialogNextStep({ hit: HIT, trustedDirs: [`  ${FIXTURE_PATH}  `], homeDir: '/home/example' });
  assert.equal(step.action, 'down');
});

// ── trustedDirsForSession (injected deps: no real fs, no git) ────────────────────────────────────
test('trustedDirsForSession: cwd, its git main-checkout root and every --add-dir, realpath’d + deduped', async () => {
  const calls = [];
  const session = {
    cwd: '/repo/worktrees/w1',
    args: ['--add-dir', '/extra/a', '/extra/b', '--add-dir=/extra/c', '--model', 'opus'],
  };
  const dirs = await trustedDirsForSession(session, {
    realpath: (p) => { calls.push(p); return p === '/repo/worktrees/w1' ? '/repo' : p; },
    run: () => ({ status: 0, stdout: '/repo/.git\n' }),
  });
  assert.deepEqual(dirs, ['/repo', '/extra/a', '/extra/b', '/extra/c']);
  assert.ok(calls.includes('/extra/c'), 'every --add-dir value is realpath’d');
});

test('trustedDirsForSession: an ASYNC realpath/run (the production default) resolves the same set', async () => {
  const session = { cwd: '/repo/worktrees/w1', args: ['--add-dir', '/extra/a'] };
  const dirs = await trustedDirsForSession(session, {
    realpath: async (p) => (p === '/repo/worktrees/w1' ? '/repo' : p),
    run: async () => ({ stdout: '/repo/.git\n' }), // execFileAsync resolves { stdout } (no status field)
  });
  assert.deepEqual(dirs, ['/repo', '/extra/a']);
});

test('trustedDirsForSession: no git repo (non-zero exit) keeps cwd alone', async () => {
  const dirs = await trustedDirsForSession({ cwd: '/plain/dir', args: [] }, {
    realpath: (p) => p,
    run: () => ({ status: 128, stdout: '' }),
  });
  assert.deepEqual(dirs, ['/plain/dir']);
});

test('trustedDirsForSession: a rejecting runner (execFileAsync non-zero exit) keeps cwd alone', async () => {
  const dirs = await trustedDirsForSession({ cwd: '/plain/dir', args: [] }, {
    realpath: (p) => p,
    run: () => Promise.reject(new Error('exit code 128')),
  });
  assert.deepEqual(dirs, ['/plain/dir']);
});

test('trustedDirsForSession: a throwing runner does not fail the answer (cwd alone is the set)', async () => {
  const dirs = await trustedDirsForSession({ cwd: '/plain/dir', args: [] }, {
    realpath: (p) => p,
    run: () => { throw new Error('git not found'); },
  });
  assert.deepEqual(dirs, ['/plain/dir']);
});
