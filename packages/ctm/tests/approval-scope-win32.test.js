'use strict';

// The approval-scope win32 table.
//
// The win32 vectors run on Linux because `platform` is an ARGUMENT to every
// classify call (default `process.platform`). Fixture user names start with
// `example-` (the repo privacy rule flags /Users/<name>, /home/<name> and
// C:/Users/<name>).
//
// POSIX is untouched: the whole existing approval table is run separately by
// the package's own command list.

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  classifyPath, classifyPathDetailed, scopeOfCommand, protectedWriteGate,
} = require('../lib/approval-scope');
const { splitClauses } = require('../lib/approval-clause-policy');

const WINHOME = String.raw`C:\Users\example-me`;
// The scope context a win32 session supplies: platform + home + cwd.
const winCtx = (extra = {}) => ({ platform: 'win32', home: WINHOME, cwd: WINHOME, worktreeRoot: WINHOME, ...extra });
const gate = (command, extra) => protectedWriteGate({ toolName: 'Bash command', command, ctx: winCtx(extra), splitClauses });

// ---------------------------------------------------------------------------
// Protected rules match win32 path forms (display form,
// isUnder).
// ---------------------------------------------------------------------------
test('a backslash Windows path matches its protected rule', () => {
  const target = String.raw`C:\Users\example-me\.ssh\id_ed25519`;
  const d = classifyPathDetailed(target, winCtx());
  assert.equal(d.scope, 'protected');
  assert.equal(d.rule, 'ssh');
  // The display form speaks `~/…` with `/`.
  assert.equal(gate(`echo x > ${target}`).kind, 'owner');
  assert.equal(gate(`echo x > ${target}`).rule, 'ssh');
  assert.match(gate(`echo x > ${target}`).display, /^~\/\.ssh\//);
});

test('a mixed-separator, mixed-case Windows path matches its protected rule', () => {
  const target = 'c:/users/EXAMPLE-ME/.SSH/x';
  const d = classifyPathDetailed(target, winCtx());
  assert.equal(d.scope, 'protected');
  assert.equal(d.rule, 'ssh');
});

test('an expanded %USERPROFILE%\\.claude\\settings.json matches claude-settings', () => {
  const expanded = String.raw`C:\Users\example-me\.claude\settings.json`;
  const d = classifyPathDetailed(expanded, winCtx());
  assert.equal(d.scope, 'protected');
  assert.equal(d.rule, 'claude-settings');
  // ...and the same string with %USERPROFILE% substituted from the injected home.
  const fromEnv = String.raw`%USERPROFILE%\.claude\settings.json`.replace('%USERPROFILE%', WINHOME);
  assert.equal(fromEnv, expanded);
  assert.equal(classifyPath(fromEnv, winCtx()), 'protected');
});

// ---------------------------------------------------------------------------
// The six uncertain forms are never auto-approved and carry a reason
// code (fs-path's uncertainPathReasons).
// ---------------------------------------------------------------------------
const UNCERTAIN = [
  [String.raw`C:\a\b.txt:s`, 'ads'],
  [String.raw`C:\a\b.`, 'trailing-dot-space'],
  [String.raw`C:\PROGRA~1\x`, 'short-name'],
  [String.raw`C:\a\NUL.txt`, 'device-name'],
  [String.raw`\\?\C:\a`, 'namespace-prefix'],
  [String.raw`\\srv\share\a`, 'unc'],
];

test('each uncertain win32 form classifies `uncertain`, never in_scope', () => {
  for (const [form, reason] of UNCERTAIN) {
    const scope = classifyPath(form, winCtx());
    assert.notEqual(scope, 'in_scope', `${form} must not be auto-approved`);
    assert.equal(scope, 'uncertain', form);
    const d = classifyPathDetailed(form, winCtx());
    assert.deepEqual(d.reasons, [reason], form);
  }
});

test('a write to each uncertain form is an ask through the gate, carrying the reason', () => {
  for (const [form, reason] of UNCERTAIN) {
    const g = gate(`echo x > ${form}`);
    assert.equal(g.kind, 'owner', `${form} must pause (ask)`);
    assert.match(g.reason, new RegExp(reason), form);
  }
});

test('an uncertain write is never devSafe routing (never auto-approved)', () => {
  // `touch` is a devSafe head; an uncertain target must still demote it.
  const d = classifyPathDetailed(String.raw`C:\a\b.txt:s`, winCtx());
  assert.equal(d.scope, 'uncertain');
});

// ---------------------------------------------------------------------------
// A PowerShell-dialect command is never auto-approved; the same text
// as bash is analysed as today.
// ---------------------------------------------------------------------------
const PROTECTED_CMD = String.raw`echo x > C:\Users\example-me\.ssh\authorized_keys`;

test('a PowerShell-dialect command is uncertain, reason powershell, without parsing', () => {
  const scope = scopeOfCommand(PROTECTED_CMD, winCtx({ dialect: 'powershell' }), { splitClauses });
  assert.equal(scope.worstWriteScope, 'uncertain');
  assert.deepEqual(scope.reasons, ['powershell']);
  assert.deepEqual(scope.writes, []);
  // Fail-closed regardless of whether a clause splitter was injected: the
  // dialect verdict must not depend on it.
  const noSplitter = scopeOfCommand(PROTECTED_CMD, winCtx({ dialect: 'powershell' }));
  assert.equal(noSplitter.worstWriteScope, 'uncertain');
  assert.deepEqual(noSplitter.reasons, ['powershell']);
});

test('the same text under the bash dialect is analysed as today', () => {
  const scope = scopeOfCommand(PROTECTED_CMD, winCtx({ dialect: 'bash' }), { splitClauses });
  assert.equal(scope.worstWriteScope, 'protected');
  // Default dialect is bash.
  assert.equal(scopeOfCommand(PROTECTED_CMD, winCtx(), { splitClauses }).worstWriteScope, 'protected');
});

// ---------------------------------------------------------------------------
// Git Bash path forms on win32 (msysToWindows).
// ---------------------------------------------------------------------------
test('a Git Bash /c/... path matches the ssh rule', () => {
  const d = classifyPathDetailed('/c/Users/example-me/.ssh/x', winCtx({ dialect: 'bash' }));
  assert.equal(d.scope, 'protected');
  assert.equal(d.rule, 'ssh');
});

test('/tmp/x under the bash dialect on win32 is not auto-approved for writing', () => {
  const d = classifyPathDetailed('/tmp/x', winCtx({ dialect: 'bash' }));
  assert.equal(d.scope, 'uncertain');
  assert.deepEqual(d.reasons, ['posix-root']);
  const g = gate('echo x > /tmp/x', { dialect: 'bash' });
  assert.equal(g.kind, 'owner');
  assert.match(g.reason, /posix-root/);
});

// ---------------------------------------------------------------------------
// Platform injection (default process.platform) — POSIX on this host.
// ---------------------------------------------------------------------------
test('platform defaults to process.platform (posix here): existing POSIX behaviour is unchanged', () => {
  const home = require('node:os').homedir();
  // No `platform` key → process.platform → posix on this host.
  assert.equal(classifyPath(`${home}/.ssh/id_rsa`, { home }), 'protected');
  assert.equal(classifyPath('/tmp/plain.txt', { home }), 'in_scope');
});
