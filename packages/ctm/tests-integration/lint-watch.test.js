// Unit tests for lib/lint-watch.js — the asyncRewake PostToolUse hook that runs the EDIT-TIME
// lint (tools/lint-changed.js) after every Edit/Write/MultiEdit/NotebookEdit and wakes the
// session only when THAT edit introduced a lint violation.
// Design: lint-flow. Everything here runs against
// temp directories with a STUB tools/lint-changed.js and an injected spawn: no real lint is ever run,
// nothing is written outside os.tmpdir(), and no assertion depends on wall-clock time (the one wait
// is an injected spawn deadline, never a value a test bounds).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const lw = require('../lib/lint-watch');
const { binDirName } = require('@memda/shared/repo-root');

// The repository's OWN entry-script directory, by PROBE: `bin/` in this checkout, `tools/` in the
// OSS export. The stub repositories below spell it the same way lib/lint-watch.js does.
const BIN_DIR = binDirName(__dirname);

function tempDir(prefix = 'ctm-lint-watch-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* expected: best-effort temp cleanup; a leftover dir under os.tmpdir() fails nothing */
  }
}

/** A PostToolUse payload in Claude Code's shape. */
function payload(toolInput, { tool = 'Edit' } = {}) {
  return JSON.stringify({
    session_id: 'session-abc',
    hook_event_name: 'PostToolUse',
    tool_name: tool,
    tool_input: toolInput,
    cwd: '/tmp/does-not-matter',
  });
}

/**
 * A temp repository holding one edited file. `.git` is a FILE, not a directory: that is what a
 * linked worktree carries, and walking up must accept both spellings.
 */
function repoFixture() {
  const root = tempDir();
  fs.writeFileSync(path.join(root, '.git'), 'gitdir: /nowhere\n');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const file = path.join(root, 'src', 'edited.js');
  fs.writeFileSync(file, '// edited\n');
  return { root, file };
}

/**
 * A stub `<repo>/<bin>/lint-changed.js` that records the argv it was given, writes `stderr` verbatim
 * and exits `code`. Returns the marker file the argv lands in.
 */
function writeStub(root, { code = 0, stderr = '', marker = path.join(root, 'argv.json') } = {}) {
  fs.mkdirSync(path.join(root, BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(root, BIN_DIR, 'lint-changed.js'), [
    "'use strict';",
    "const fs = require('fs');",
    `fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)));`,
    `process.stderr.write(${JSON.stringify(stderr)});`,
    `process.exit(${code});`,
    '',
  ].join('\n'));
  return marker;
}

/** A stub that never exits on its own — the spawn deadline must kill it. */
function writeHangingStub(root) {
  fs.mkdirSync(path.join(root, BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(root, BIN_DIR, 'lint-changed.js'), 'setInterval(() => {}, 1000);\n');
}

/** An injected spawn that records every call and runs the real one (so a call that should not
 *  happen still leaves a trace in `calls`). */
function recordingSpawn(calls) {
  return (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return spawn(cmd, args, opts);
  };
}

/** The stub's path, for a repo fixture. The directory NAME comes from the probe (packages/shared/repo-root.js),
 *  the same way lib/lint-watch.js spells the repository it runs against. */
function stubPath(root) {
  return path.join(root, BIN_DIR, 'lint-changed.js');
}

function captureStderr() {
  const original = process.stderr.write;
  let text = '';
  process.stderr.write = (chunk) => { text += String(chunk); return true; };
  return { text: () => text, restore: () => { process.stderr.write = original; } };
}

// ─── A violation this edit introduced wakes the session with the report ─────────────────

test('a stub that exits 2 makes main return 2 with its report forwarded verbatim', async () => {
  const { root, file } = repoFixture();
  const report = 'lint-changed: node bin/foo-lint.js\n  - src/edited.js:1: something is off\n  fix: make it right\n';
  const marker = writeStub(root, { code: 2, stderr: report });
  const calls = [];
  const err = captureStderr();
  let code;
  try {
    code = await lw.main({
      stdinText: payload({ file_path: file }),
      env: { CTM_LINT_WATCH: '1' },
      spawnImpl: recordingSpawn(calls),
    });
  } finally {
    err.restore();
  }
  try {
    assert.strictEqual(code, 2, 'exit 2 is the asyncRewake wake channel');
    assert.strictEqual(err.text(), report, 'the child stderr reaches ours verbatim');
    assert.strictEqual(calls.length, 1, 'exactly one child');
    assert.strictEqual(calls[0].cmd, process.execPath);
    assert.strictEqual(calls[0].args[0], stubPath(root), 'the repository own tools/lint-changed.js');
    assert.deepStrictEqual(
      calls[0].args.slice(1),
      ['--files', file, '--base', 'HEAD', '--budget-ms', '480000'],
      'the edit-time lint is given the edited file, HEAD and its own budget',
    );
    assert.strictEqual(calls[0].opts.cwd, root, 'cwd is the repository root');
    assert.strictEqual(calls[0].opts.shell, false, 'no shell');
    // The stub recorded the same argv it was spawned with: the contract is asserted from both ends.
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), calls[0].args.slice(1));
  } finally {
    cleanup(root);
  }
});

test('a NotebookEdit payload is read from tool_input.notebook_path', async () => {
  const root = tempDir();
  const notebook = path.join(root, 'note.ipynb');
  fs.writeFileSync(path.join(root, '.git'), 'gitdir: /nowhere\n');
  fs.writeFileSync(notebook, '{}\n');
  writeStub(root, { code: 2, stderr: 'lint-changed: node bin/nb-lint.js\n' });
  const calls = [];
  const err = captureStderr();
  let code;
  try {
    code = await lw.main({
      stdinText: payload({ notebook_path: notebook }, { tool: 'NotebookEdit' }),
      env: { CTM_LINT_WATCH: '1' },
      spawnImpl: recordingSpawn(calls),
    });
  } finally {
    err.restore();
  }
  try {
    assert.strictEqual(code, 2);
    assert.deepStrictEqual(calls[0].args.slice(1), ['--files', notebook, '--base', 'HEAD', '--budget-ms', '480000']);
  } finally {
    cleanup(root);
  }
});

test('CTM_LINT_WATCH is ON by default', async () => {
  const { root, file } = repoFixture();
  writeStub(root, { code: 2, stderr: 'lint-changed: node bin/foo-lint.js\n' });
  const calls = [];
  const err = captureStderr();
  let code;
  try {
    code = await lw.main({ stdinText: payload({ file_path: file }), env: {}, spawnImpl: recordingSpawn(calls) });
  } finally {
    err.restore();
  }
  try {
    assert.strictEqual(code, 2);
    assert.strictEqual(calls.length, 1);
  } finally {
    cleanup(root);
  }
});

// ─── The silent no-op paths ────────────────────────────────────────────────────────────

test('an edit in a repo without tools/lint-changed.js returns 0 and spawns nothing', async () => {
  const { root, file } = repoFixture(); // no bin/ directory at all
  const calls = [];
  const err = captureStderr();
  let code;
  try {
    code = await lw.main({
      stdinText: payload({ file_path: file }),
      env: { CTM_LINT_WATCH: '1' },
      spawnImpl: recordingSpawn(calls),
    });
  } finally {
    err.restore();
  }
  try {
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(calls, [], 'repos without the edit-time lint are a silent no-op');
    assert.strictEqual(err.text(), '');
  } finally {
    cleanup(root);
  }
});

test('CTM_LINT_WATCH=0 exits 0 without spawning', async () => {
  for (const value of ['0', 'false', 'off']) {
    const { root, file } = repoFixture();
    writeStub(root, { code: 2, stderr: 'lint-changed: node bin/foo-lint.js\n' });
    const calls = [];
    try {
      const code = await lw.main({
        stdinText: payload({ file_path: file }),
        env: { CTM_LINT_WATCH: value },
        spawnImpl: recordingSpawn(calls),
      });
      assert.strictEqual(code, 0, value);
      assert.deepStrictEqual(calls, [], value);
    } finally {
      cleanup(root);
    }
  }
});

test('a payload that names no edited file returns 0 and spawns nothing', async () => {
  const cases = [
    'not json at all',
    '',
    payload({ command: 'npm test' }, { tool: 'Bash' }), // a Bash call carries no file_path
    payload({ file_path: '' }), // an empty path never names a file
    JSON.stringify({ tool_name: 'Edit' }), // no tool_input at all
    JSON.stringify([]),
    JSON.stringify(null),
  ];
  const calls = [];
  const err = captureStderr();
  const codes = [];
  try {
    for (const stdinText of cases) {
      // eslint-disable-next-line no-await-in-loop -- deterministic order, one malformed payload at a time
      codes.push(await lw.main({ stdinText, env: { CTM_LINT_WATCH: '1' }, spawnImpl: recordingSpawn(calls) }));
    }
  } finally {
    err.restore();
  }
  assert.deepStrictEqual(codes, new Array(cases.length).fill(0));
  assert.deepStrictEqual(calls, []);
  assert.strictEqual(err.text(), '', 'nothing to say, so nothing on stderr');
});

// ─── The child's own exit code decides, and nothing else does ───────────────────────

test('a stub that exits 0 returns 0 with nothing on stderr', async () => {
  const { root, file } = repoFixture();
  writeStub(root, { code: 0, stderr: 'lint-changed: everything is fine\n' });
  const err = captureStderr();
  let code;
  try {
    code = await lw.main({ stdinText: payload({ file_path: file }), env: { CTM_LINT_WATCH: '1' } });
  } finally {
    err.restore();
  }
  try {
    assert.strictEqual(code, 0);
    assert.strictEqual(err.text(), '', 'a clean edit says nothing, even when the child is chatty');
  } finally {
    cleanup(root);
  }
});

test('a stub that exits non-zero-and-not-2 (a crash, a usage error) returns 0', async () => {
  const { root, file } = repoFixture();
  writeStub(root, { code: 1, stderr: '[lint-changed] boom\n' });
  const err = captureStderr();
  let code;
  try {
    code = await lw.main({ stdinText: payload({ file_path: file }), env: { CTM_LINT_WATCH: '1' } });
  } finally {
    err.restore();
  }
  try {
    assert.strictEqual(code, 0, 'only the lint verdict (exit 2) is a wake');
    assert.strictEqual(err.text(), '');
  } finally {
    cleanup(root);
  }
});

// ─── The spawn deadline ────────────────────────────────────────────────────────────────

test('a stub that outlives the spawn deadline is killed and main returns 0', async () => {
  const { root, file } = repoFixture();
  writeHangingStub(root);
  const err = captureStderr();
  let child = null;
  const spawnImpl = (cmd, args, opts) => {
    child = spawn(cmd, args, opts);
    return child;
  };
  // The deadline is reached by an injected timer, never by a clock: the first timer armed (the spawn
  // deadline) fires on the next turn, and the KILL-grace backstop is never fired, so main can only
  // settle from the killed child's own `close` -- which is what proves the TERM reached the tree and
  // the child was reaped.
  const armed = [];
  const setTimer = (fn) => {
    const handle = { fn, fired: armed.length === 0 };
    armed.push(handle);
    if (handle.fired) setImmediate(fn);
    return handle;
  };
  const clearTimer = () => {};
  let code;
  try {
    code = await lw.main({
      stdinText: payload({ file_path: file }),
      env: { CTM_LINT_WATCH: '1' },
      spawnImpl,
      setTimer,
      clearTimer,
    });
  } finally {
    err.restore();
  }
  try {
    assert.strictEqual(code, 0, 'a run that ran out of clock says nothing');
    assert.strictEqual(err.text(), '');
    assert.ok(child, 'the stub was spawned');
    assert.strictEqual(armed.length, 2, 'the deadline armed the KILL-grace backstop after its TERM');
    assert.strictEqual(child.signalCode, 'SIGTERM', `the stub was killed by the deadline's TERM (signal ${child.signalCode})`);
    assert.throws(() => process.kill(child.pid, 0), /ESRCH/, 'no killed child is left running');
  } finally {
    cleanup(root);
  }
});

test('a spawn that throws synchronously returns 0', async () => {
  const { root, file } = repoFixture();
  writeStub(root, { code: 2, stderr: 'lint-changed: node bin/foo-lint.js\n' });
  const err = captureStderr();
  let code;
  try {
    code = await lw.main({
      stdinText: payload({ file_path: file }),
      env: { CTM_LINT_WATCH: '1' },
      spawnImpl: () => { throw new Error('EMFILE'); },
    });
  } finally {
    err.restore();
  }
  try {
    assert.strictEqual(code, 0);
    assert.strictEqual(err.text(), '', 'a spawn refusal is silent: the commit gate still runs the chain');
  } finally {
    cleanup(root);
  }
});

// ─── the pure helpers ─────────────────────────────────────────────────────────────────────────

test('editedFileFromHook reads file_path, then notebook_path, and nothing else', () => {
  assert.strictEqual(lw.editedFileFromHook({ tool_input: { file_path: '/a/b.js' } }), '/a/b.js');
  assert.strictEqual(lw.editedFileFromHook({ tool_input: { notebook_path: '/a/b.ipynb' } }), '/a/b.ipynb');
  assert.strictEqual(lw.editedFileFromHook({ tool_input: { file_path: '/a/b.js', notebook_path: '/a/b.ipynb' } }), '/a/b.js');
  for (const bad of [null, undefined, [], 'x', 7, {}, { tool_input: null }, { tool_input: [] },
    { tool_input: {} }, { tool_input: { file_path: '' } }, { tool_input: { file_path: 7 } }]) {
    assert.strictEqual(lw.editedFileFromHook(bad), null, JSON.stringify(bad));
  }
});

test('findRepoRoot walks up to the NEAREST directory carrying .git, file or directory', async () => {
  // The nearest `.git` wins, whichever spelling it has. (No "there is no repo above us" assertion:
  // os.tmpdir() is not guaranteed to sit outside a repository on every host, and this one does not.)
  const worktree = tempDir();
  try {
    fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: /nowhere\n'); // a linked worktree's `.git` FILE
    const nested = path.join(worktree, 'a', 'b');
    fs.mkdirSync(nested, { recursive: true });
    assert.strictEqual(await lw.findRepoRoot(nested), worktree);
    assert.strictEqual(await lw.findRepoRoot(worktree), worktree);
  } finally {
    cleanup(worktree);
  }
  const checkout = tempDir();
  try {
    fs.mkdirSync(path.join(checkout, '.git'), { recursive: true }); // a normal checkout's `.git` DIRECTORY
    const deep = path.join(checkout, 'x', 'y', 'z');
    fs.mkdirSync(deep, { recursive: true });
    assert.strictEqual(await lw.findRepoRoot(deep), checkout);
  } finally {
    cleanup(checkout);
  }
});

test('the installed hook timeout leaves room for lint-changed own budget, with the spawn bound between them', () => {
  assert.strictEqual(lw.HOOK_TIMEOUT_S, 600);
  assert.strictEqual(lw.LINT_BUDGET_MS, 480000);
  assert.strictEqual(lw.SPAWN_TIMEOUT_MS, 540000);
  assert.ok(lw.LINT_BUDGET_MS < lw.SPAWN_TIMEOUT_MS, 'the lint budget sits inside the spawn bound');
  assert.ok(lw.SPAWN_TIMEOUT_MS < lw.HOOK_TIMEOUT_S * 1000, 'the spawn bound sits inside the hook timeout');
});
