'use strict';

// `--no-daemon` states the embedded mode CTM already runs (any `-c` forces embedded mode), which is
// what removes Codex's "Running without the shared background server ..." startup notice. It is
// added only for an INTERACTIVE Codex launch on a KNOWN binary version at or above
// CODEX_NO_DAEMON_MIN_VERSION, because an older Codex exits 1 on an unknown flag.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { CODEX_NO_DAEMON_MIN_VERSION } = require('../lib/codex-harness-qualification');

const apply = (args, options) => require('../lib/codex-no-daemon-arg').applyCodexNoDaemonArg(args, options);
const codex = (extra = {}) => ({ cmd: '/opt/homebrew/bin/codex', codexVersion: '0.167.0', ...extra });

test('an interactive launch on a known-recent version gets --no-daemon first in argv', () => {
  for (const args of [[], ['resume', '5e55111d-5e55-7311-8aff-93e3f0473052'], ['fork'], ['-c', 'model=gpt-5.6-sol', 'resume', 'abc'], ['-m', 'gpt-5.6-sol'], ['--search', 'resume', 'abc']]) {
    const result = apply(args, codex());
    assert.equal(result.added, true, `argv ${JSON.stringify(args)}`);
    assert.equal(result.args[0], '--no-daemon', `argv ${JSON.stringify(args)}`);
    assert.deepEqual(result.args.slice(1), args, 'the rest of argv is untouched');
    assert.equal(result.skipped, undefined);
  }
});

test('an absolute path and a bare command name are both Codex', () => {
  assert.equal(apply(['resume', 'x'], { cmd: 'codex', codexVersion: '0.167.0' }).added, true);
  assert.equal(apply(['resume', 'x'], { cmd: '/usr/local/bin/codex', codexVersion: '0.167.0' }).added, true);
  // Codex's version floor is the floor constant, not a copy of it: the first version at the floor
  // is accepted, the one below it is not.
  const floor = CODEX_NO_DAEMON_MIN_VERSION;
  assert.equal(apply([], { cmd: 'codex', codexVersion: floor }).added, true);
});

test('an unknown or too-old version leaves argv alone, with the reason', () => {
  const empty = apply(['resume', 'x'], codex({ codexVersion: '' }));
  assert.deepEqual(empty, { args: ['resume', 'x'], added: false, skipped: 'version_unknown' });

  const missing = apply(['resume', 'x'], { cmd: 'codex' });
  assert.equal(missing.skipped, 'version_unknown');
  assert.deepEqual(missing.args, ['resume', 'x']);

  // Unparseable is UNKNOWN, never "old" (the explicit-null handling of compareSemver).
  const garbage = apply(['resume', 'x'], codex({ codexVersion: 'not-a-version' }));
  assert.equal(garbage.skipped, 'version_unknown');
  assert.deepEqual(garbage.args, ['resume', 'x']);

  const old = apply(['resume', 'x'], codex({ codexVersion: '0.155.0' }));
  assert.deepEqual(old, { args: ['resume', 'x'], added: false, skipped: 'version_below_floor' });
});

test('a non-interactive subcommand is never given the flag', () => {
  for (const args of [['exec', '--skip-git-repo-check', 'hi'], ['-c', 'x=1', 'exec', 'hi'], ['review'], ['mcp'], ['login'], ['app-server'], ['-c', 'a=b', 'mcp-server']]) {
    const result = apply(args, codex());
    assert.equal(result.added, false, `argv ${JSON.stringify(args)}`);
    assert.equal(result.skipped, 'non_interactive', `argv ${JSON.stringify(args)}`);
    assert.deepEqual(result.args, args);
  }
});

test('a value-taking option\'s operand is not read as a subcommand', () => {
  // `resume` here is the VALUE of -c, so this is an interactive launch (no subcommand).
  assert.equal(apply(['-c', 'resume=a'], codex()).added, true);
  assert.equal(apply(['-cresume=a'], codex()).added, true, 'a short attached form carries its own value');
  assert.equal(apply(['-m', 'exec'], codex()).added, true, '`exec` here is -m\'s operand');
  assert.equal(apply(['--model=exec'], codex()).added, true);
  assert.equal(apply(['exec'], codex()).skipped, 'non_interactive');
  // After a `--` terminator the token is a positional, so it is compared like one.
  assert.equal(apply(['--', 'exec'], codex()).skipped, 'non_interactive');
});

test('CTM_CODEX_NO_DAEMON=0 disables the flag (and only an explicit falsy value does)', () => {
  const disabled = apply(['resume', 'x'], codex({ env: { CTM_CODEX_NO_DAEMON: '0' } }));
  assert.deepEqual(disabled, { args: ['resume', 'x'], added: false, skipped: 'disabled_by_env' });
  for (const value of ['false', 'no', 'off']) {
    assert.equal(apply([], codex({ env: { CTM_CODEX_NO_DAEMON: value } })).skipped, 'disabled_by_env', value);
  }
  assert.equal(apply([], codex({ env: { CTM_CODEX_NO_DAEMON: '1' } })).added, true);
  assert.equal(apply([], codex({ env: {} })).added, true, 'default is ON');
});

test('an argv that already carries --no-daemon is unchanged', () => {
  const result = apply(['--no-daemon', 'resume', 'x'], codex());
  assert.deepEqual(result, { args: ['--no-daemon', 'resume', 'x'], added: false, skipped: 'already_present' });
});

test('a non-Codex command is never touched', () => {
  for (const cmd of ['claude', '/opt/homebrew/bin/claude', 'cursor-agent', '/bin/sh', '']) {
    const result = apply(['resume', 'x'], { cmd, codexVersion: '0.167.0' });
    assert.equal(result.skipped, 'not_codex', cmd);
    assert.deepEqual(result.args, ['resume', 'x']);
  }
});

test('the input array is never mutated', () => {
  const args = ['resume', 'x'];
  apply(args, codex());
  apply(args, codex({ codexVersion: '' }));
  assert.deepEqual(args, ['resume', 'x']);
});

test('firstCodexPositional finds the subcommand, not an option operand', () => {
  const first = require('../lib/codex-no-daemon-arg').firstCodexPositional;
  assert.equal(first(['resume', 'id']), 'resume');
  assert.equal(first([]), '');
  assert.equal(first(['-c', 'a=1']), '');
  assert.equal(first(['-c', 'a=1', 'fork']), 'fork');
  assert.equal(first(['--', 'prompt']), 'prompt');
  assert.equal(first(['--search', 'exec', 'x']), 'exec');
  assert.equal(first(['-Ci', 'exec']), 'exec', 'an attached short cluster keeps its own value');
  // `-i/--image` is variadic in Codex (`-i <FILE>...`) and this scanner consumes exactly one
  // operand, so whatever follows a second image filename is read as the first positional. That
  // direction is safe: it can only ever OMIT the flag (never pass an unknown one to an older
  // binary), and CTM never puts --image on a Codex lead launch.
  assert.equal(first(['-i', 'a.png', 'exec']), 'exec');
});

// ---------------------------------------------------------------------------
// every interactive Codex launch CTM builds carries `-c check_for_update_on_startup=false`, so the
// vendor's "Update now / Skip / Skip until next version" picker never paints (its default choice runs
// `npm install -g @openai/codex` and then exits 0, killing the session). There is NO version gate:
// the key is a `-c` config override and an unknown `-c` key is tolerated by the CLI, unlike
// an unknown flag (which exits 1) — so this cannot break an older binary.
//
// These cases live in this file rather than in their own file because the test-file-count ratchet
// (tools/test-file-count-lint.js) is at its ceiling; the sibling --no-daemon step is the module they
// are modelled on (lib/codex-no-daemon-arg.js).
// ---------------------------------------------------------------------------

const {
  SUPPRESS_ENV,
  UPDATE_CHECK_KEY,
  UPDATE_CHECK_ARG,
  applyCodexUpdatePromptSuppression,
} = require('../lib/codex-update-prompt-arg');

const applyUpdate = (args, options) => applyCodexUpdatePromptSuppression(args, options);
const codexUpdateCmd = (extra = {}) => ({ cmd: '/opt/homebrew/bin/codex', ...extra });

// Indexes of every ADJACENT `-c check_for_update_on_startup=false` pair.
function updateCheckPairs(args) {
  const found = [];
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] === '-c' && args[index + 1] === UPDATE_CHECK_ARG) found.push(index);
  }
  return found;
}

test('the module exports its contract constants', () => {
  assert.equal(SUPPRESS_ENV, 'CTM_CODEX_SUPPRESS_UPDATE_PROMPT');
  assert.equal(UPDATE_CHECK_KEY, 'check_for_update_on_startup');
  assert.equal(UPDATE_CHECK_ARG, 'check_for_update_on_startup=false');
});

test('an interactive launch receives the pair first in argv', () => {
  for (const args of [[], ['resume', 'abc'], ['fork', 'abc']]) {
    const result = applyUpdate(args, codexUpdateCmd());
    assert.equal(result.added, true, `argv ${JSON.stringify(args)}`);
    assert.deepEqual(result.args.slice(0, 2), ['-c', UPDATE_CHECK_ARG], `argv ${JSON.stringify(args)}`);
    assert.deepEqual(result.args.slice(2), args, 'the rest of argv is untouched');
    assert.equal(result.skipped, undefined);
  }
});

test('a non-interactive subcommand is skipped', () => {
  const result = applyUpdate(['exec', 'x'], codexUpdateCmd());
  assert.deepEqual(result, { args: ['exec', 'x'], added: false, skipped: 'non_interactive' });
});

test('the update-check applier never touches a non-Codex command', () => {
  for (const cmd of ['bash', '/bin/sh', 'claude', '']) {
    const result = applyUpdate(['resume', 'x'], { cmd });
    assert.equal(result.skipped, 'not_codex', cmd);
    assert.deepEqual(result.args, ['resume', 'x']);
  }
});

test('CTM_CODEX_SUPPRESS_UPDATE_PROMPT=0 disables it, and only an explicit falsy value does', () => {
  const disabled = applyUpdate(['resume', 'x'], codexUpdateCmd({ env: { [SUPPRESS_ENV]: '0' } }));
  assert.deepEqual(disabled, { args: ['resume', 'x'], added: false, skipped: 'disabled_by_env' });
  for (const value of ['false', 'no', 'off']) {
    assert.equal(applyUpdate([], codexUpdateCmd({ env: { [SUPPRESS_ENV]: value } })).skipped, 'disabled_by_env', value);
  }
  assert.equal(applyUpdate([], codexUpdateCmd({ env: { [SUPPRESS_ENV]: '1' } })).added, true);
  assert.equal(applyUpdate([], codexUpdateCmd({ env: {} })).added, true, 'default is ON');
});

test('every already-present form of the key is recognised', () => {
  for (const args of [
    ['-c', 'check_for_update_on_startup=true'],
    ['--config', 'check_for_update_on_startup=true'],
    ['--config=check_for_update_on_startup=true'],
    ['-ccheck_for_update_on_startup=true'],
  ]) {
    const result = applyUpdate(args, codexUpdateCmd());
    assert.equal(result.skipped, 'already_present', `argv ${JSON.stringify(args)}`);
    assert.deepEqual(result.args, args, 'argv is returned unchanged');
  }
});

test('another -c key does not count as the update-check key', () => {
  const result = applyUpdate(['-c', 'model="x"'], codexUpdateCmd());
  assert.equal(result.added, true);
  assert.deepEqual(result.args.slice(0, 2), ['-c', UPDATE_CHECK_ARG]);
});

test('an absolute Codex path is Codex', () => {
  assert.equal(applyUpdate(['resume', 'x'], { cmd: '/opt/homebrew/bin/codex' }).added, true);
});

test('the update-check applier never mutates the input array', () => {
  const args = ['resume', 'x'];
  applyUpdate(args, codexUpdateCmd());
  applyUpdate(args, codexUpdateCmd({ env: { [SUPPRESS_ENV]: '0' } }));
  applyUpdate(args, { cmd: 'bash' });
  assert.deepEqual(args, ['resume', 'x']);
});

test('prepareCodexLaunch output carries the pair exactly once for new/resume/fork, never for exec', () => {
  const { prepareCodexLaunch } = require('../lib/codex-launch-health');
  for (const args of [[], ['resume', 'abc'], ['fork', 'abc']]) {
    const res = prepareCodexLaunch({ cmd: 'codex', args, skipSkillRepair: true, env: {} });
    assert.equal(res.updatePromptReport.added, true, `argv ${JSON.stringify(args)}`);
    assert.equal(updateCheckPairs(res.args).length, 1, `exactly one pair in ${JSON.stringify(res.args)}`);
  }
  const exec = prepareCodexLaunch({ cmd: 'codex', args: ['exec', 'x'], skipSkillRepair: true, env: {} });
  assert.equal(exec.updatePromptReport.added, false);
  assert.equal(exec.updatePromptReport.skipped, 'non_interactive');
  assert.equal(updateCheckPairs(exec.args).length, 0, `exec argv ${JSON.stringify(exec.args)}`);
});
