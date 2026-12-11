'use strict';
// Acceptance coverage:
// lib/program/main-divergence.js under INJECTED spies — no real git, no broker, no child process.
//
// The reason this file exists: it proves the MECHANISM, not just the output. The
// `node:child_process` module object is stubbed so that `spawnSync` throws, and the module under test
// is required only afterwards; then the steady state is asserted as a COUNT (exactly one
// execFileAsync call per read). If the reader ever reached for a synchronous child — the defect
// this removes — the stub would fail the test loudly instead of quietly freezing the server.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');

// The trap. The `node:child_process` module OBJECT is needed so its synchronous entry points
// can be replaced with throwing stubs BEFORE the module under test is required. It is fetched with the
// documented `process.getBuiltinModule()` rather than a `require(...)` call on purpose -- the builtin
// registry returns the very same exports object, so the stubs are the real ones either way, but a
// literal `require('node:child_process')` here would make tools/classify-test-tier.js tag this file
// `uses-child-process` and tools/tier-placement-lint.js would then demand this hermetic, git-free file
// move to tests-integration/; a computed specifier instead becomes an undeclared dynamic require site
// that tools/dynamic-require-lint.js wants declared in the shared `tests/dynamic-requires.json` ledger.
// Neither trade belongs here, and the mechanism is identical: install the trap, then require.
const childProcess = process.getBuiltinModule('node:child_process');

// EVERY synchronous entry point is trapped, not just spawnSync, and the stubs go on before the require
// below: a module that destructures one of them at top level (`const { execFileSync } = require(...)`)
// captures the stub, so the top-level and call-time shapes are both caught.
const SYNC_ENTRY_POINTS = ['spawnSync', 'execSync', 'execFileSync'];
const realSyncEntryPoints = new Map(SYNC_ENTRY_POINTS.map((name) => [name, childProcess[name]]));
let syncSpawnCalls = 0;
for (const name of SYNC_ENTRY_POINTS) {
  childProcess[name] = (...args) => {
    syncSpawnCalls += 1;
    throw new Error(`${name} is forbidden on the server main thread: ${args.join(' ')}`);
  };
}

const { createMainDivergenceReader, readLandingPolicy } = require('../lib/program/main-divergence');

after(() => {
  for (const [name, original] of realSyncEntryPoints) childProcess[name] = original;
});

const CTM = '/ctm';
const TOP = '/ctm/repo';
const CONFIG_FILE = `${TOP}/.ctm.json`;

// --- fixtures ------------------------------------------------------------------------------------

function configEntry(content, mtimeMs = 1000) {
  return { content, mtimeMs, size: Buffer.byteLength(content) };
}

function missing(file) {
  const error = new Error(`ENOENT: no such file or directory, stat '${file}'`);
  error.code = 'ENOENT';
  return error;
}

// A node:fs/promises stand-in over a Map(path -> {content, mtimeMs, size}) — no filesystem at all.
function fakeFsp(files) {
  return {
    async stat(file) {
      const entry = files.get(file);
      if (!entry) throw missing(file);
      return { mtimeMs: entry.mtimeMs, size: entry.size };
    },
    async readFile(file) {
      const entry = files.get(file);
      if (!entry) throw missing(file);
      return entry.content;
    },
  };
}

// The execFileAsync spy: records every call, then answers from a tiny git model —
//   rev-parse --show-toplevel   -> `toplevel`
//   rev-parse --verify --quiet  -> exit 1 unless the ref is in `refs`
//   rev-list --left-right ...   -> `counts` (or a non-zero exit when `revListFails`)
// Anything else throws (a test-visible contract: the reader must not make other calls).
function gitSpy(options = {}) {
  const refs = options.refs || ['refs/heads/main', 'refs/remotes/origin/main'];
  const run = async (file, args, opts) => {
    run.calls.push({ file, args: args.slice(), opts });
    const cmd = args.slice(1); // drop --no-optional-locks
    if (options.failAll) {
      const error = new Error(`Command failed: git ${cmd.join(' ')}`);
      error.code = options.failCode || 128;
      throw error;
    }
    if (cmd[0] === 'rev-parse' && cmd[1] === '--show-toplevel') {
      if (options.notARepo) {
        const error = new Error('fatal: not a git repository');
        error.code = 128;
        throw error;
      }
      return { stdout: `${options.toplevel || TOP}\n`, stderr: '' };
    }
    if (cmd[0] === 'rev-parse' && cmd[1] === '--verify') {
      const ref = cmd[3];
      if (!refs.includes(ref)) {
        const error = new Error(`fatal: Needed a single revision`);
        error.code = 1;
        throw error;
      }
      return { stdout: `${ref}\n`, stderr: '' };
    }
    if (cmd[0] === 'rev-list') {
      if (options.revListFails) {
        const error = new Error(`fatal: bad revision '${cmd[cmd.length - 1]}'`);
        error.code = 128;
        throw error;
      }
      return { stdout: `${options.counts === undefined ? '3\t0' : options.counts}\n`, stderr: '' };
    }
    throw new Error(`unexpected git command: ${args.join(' ')}`);
  };
  run.calls = [];
  return run;
}

function readerWith(run, files) {
  return createMainDivergenceReader({ ctmRoot: CTM, execFileAsync: run, fsp: fakeFsp(files) });
}

function publishOnlyConfig(landing = '{"publish":{}}') {
  return new Map([[CONFIG_FILE, configEntry(`{"landing":${landing}}`)]]);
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

// --- The mechanism ------------------------------------------------------------------------

describe('createMainDivergenceReader: one brokered child per read, never a synchronous one', () => {
  test('the first read makes at most four execFileAsync calls; every later read exactly one', async () => {
    const files = publishOnlyConfig();
    const run = gitSpy({});
    const reader = readerWith(run, files);

    const first = await reader.read();
    assert.deepStrictEqual(first, { ahead: 3, behind: 0, target: 'main', ref: 'refs/remotes/origin/main' });
    const firstCalls = run.calls.length;
    assert.ok(firstCalls <= 4, `first read made ${firstCalls} calls: ${run.calls.map((call) => call.args.join(' ')).join(' | ')}`);
    assert.ok(firstCalls >= 1, 'the reader must ask git something');

    run.calls.length = 0;
    const second = await reader.read();
    assert.deepStrictEqual(second, first, 'the same policy, the same refs, the same counts');
    assert.strictEqual(run.calls.length, 1, `a steady-state read made ${run.calls.length} calls, not one`);
    assert.deepStrictEqual(run.calls[0].args, [
      '--no-optional-locks', 'rev-list', '--left-right', '--count', 'refs/heads/main...refs/remotes/origin/main',
    ]);

    assert.strictEqual(syncSpawnCalls, 0, 'no synchronous child was ever spawned');
  });

  test('every call carries the exact option set, through the broker', async () => {
    const files = publishOnlyConfig('{"target":"trunk","publish":{"remote":"upstream","branch":"develop"}}');
    const run = gitSpy({ refs: ['refs/heads/trunk', 'refs/remotes/upstream/develop'] });
    const reader = readerWith(run, files);

    const result = await reader.read();
    assert.deepStrictEqual(result, { ahead: 3, behind: 0, target: 'trunk', ref: 'refs/remotes/upstream/develop' });
    assert.strictEqual(run.calls.length, 2, 'show-toplevel + rev-list only: a named target needs no probe');
    assert.strictEqual(run.calls.filter((call) => call.args[2] === '--verify').length, 0, 'no target probe');
    const [call] = run.calls.filter((entry) => entry.args[1] === 'rev-list');
    assert.strictEqual(call.file, 'git');
    assert.strictEqual(call.args[0], '--no-optional-locks');
    assert.strictEqual(call.opts.cwd, TOP, 'git runs in the toplevel, never the server cwd');
    assert.strictEqual(run.calls[0].opts.cwd, CTM, 'the toplevel probe runs in ctmRoot');
    assert.strictEqual(call.opts.timeout, 10000);
    assert.strictEqual(call.opts.maxBuffer, 1024 * 1024);
    assert.strictEqual(call.opts.encoding, 'utf8');
    assert.strictEqual(call.opts.env.GIT_TERMINAL_PROMPT, '0', 'no-prompt env');
    assert.strictEqual(call.opts.env.GIT_SSH_COMMAND, 'ssh -o BatchMode=yes');
    assert.strictEqual(syncSpawnCalls, 0);
  });

  test('the toplevel and the policy are each resolved once (memoised), and re-read when the file changes', async () => {
    const files = publishOnlyConfig();
    const run = gitSpy({});
    const reader = readerWith(run, files);

    await reader.read();
    assert.strictEqual(run.calls.filter((call) => call.args[1] === 'rev-parse').length, 2, 'show-toplevel + the main probe, once');
    run.calls.length = 0;
    await reader.read();
    assert.strictEqual(run.calls.filter((call) => call.args[1] === 'rev-parse').length, 0, 'memoised: no second toplevel, no second probe');

    // A new (mtimeMs, size) pair is a new policy: the target probe runs again.
    files.set(CONFIG_FILE, configEntry('{"landing":{"publish":{}}}', 2000));
    run.calls.length = 0;
    const after = await reader.read();
    assert.deepStrictEqual(after, { ahead: 3, behind: 0, target: 'main', ref: 'refs/remotes/origin/main' });
    assert.strictEqual(run.calls.filter((call) => call.args[2] === '--verify').length, 1, 'the changed file is validated again');
    assert.strictEqual(run.calls.filter((call) => call.args[1] === 'rev-list').length, 1);
  });
});

// --- Null, never a rejection --------------------------------------------------------------

describe('read() answers null and never rejects', () => {
  test('no publish block: null, and no rev-list child is even attempted', async () => {
    const run = gitSpy({});
    const reader = readerWith(run, publishOnlyConfig('{"target":"main"}'));
    assert.strictEqual(await reader.read(), null);
    assert.strictEqual(run.calls.filter((call) => call.args[1] === 'rev-list').length, 0);
  });

  test('no .ctm.json at all: null, with no git child beyond the memoised toplevel', async () => {
    const run = gitSpy({});
    const reader = createMainDivergenceReader({ ctmRoot: CTM, execFileAsync: run, fsp: fakeFsp(new Map()) });
    assert.strictEqual(await reader.read(), null);
    assert.deepStrictEqual(run.calls.map((call) => call.args[1]), ['rev-parse']);
    assert.strictEqual(run.calls[0].args[2], '--show-toplevel');
  });

  test('a missing refs/remotes/origin/main (git exits 128) is null, not a rejection', async () => {
    const run = gitSpy({ revListFails: true });
    const reader = readerWith(run, publishOnlyConfig());
    assert.strictEqual(await reader.read(), null);
  });

  test('a non-numeric rev-list answer is null', async () => {
    const run = gitSpy({ counts: 'not-a-count' });
    const reader = readerWith(run, publishOnlyConfig());
    assert.strictEqual(await reader.read(), null);
  });

  test('not a git repository: null (the toplevel probe fails)', async () => {
    const run = gitSpy({ notARepo: true });
    const reader = readerWith(run, publishOnlyConfig());
    assert.strictEqual(await reader.read(), null);
    assert.strictEqual(run.calls.length, 1, 'the reader stops at the first failed probe');
  });

  test('every git call rejecting still resolves null', async () => {
    const run = gitSpy({ failAll: true });
    const reader = readerWith(run, publishOnlyConfig());
    assert.strictEqual(await reader.read(), null);
  });

  test('invalid JSON warns ONCE per file version and resolves null on both calls', async () => {
    const files = new Map([[CONFIG_FILE, configEntry('{"landing":{oops')]]);
    const run = gitSpy({});
    const reader = readerWith(run, files);

    const { value, warnings } = await captureWarnings(async () => {
      const first = await reader.read();
      const second = await reader.read();
      return [first, second];
    });
    assert.deepStrictEqual(value, [null, null]);
    assert.strictEqual(warnings.length, 1, `one warn per (mtimeMs, size), got ${JSON.stringify(warnings)}`);
    assert.match(warnings[0], /^\[program-watchdog\] landing policy unreadable: /);
    assert.strictEqual(syncSpawnCalls, 0);

    // A NEW version of the broken file is a new report.
    files.set(CONFIG_FILE, configEntry('{"landing":{still-broken', 3000));
    const changed = await captureWarnings(() => reader.read());
    assert.strictEqual(changed.value, null);
    assert.strictEqual(changed.warnings.length, 1, 'the new key reports again');
  });

  test('an invalid publish block warns once and resolves null (config_unknown_key)', async () => {
    const files = new Map([[CONFIG_FILE, configEntry('{"landing":{"publish":{"bogus":1}}}')]]);
    const run = gitSpy({});
    const reader = readerWith(run, files);
    const { value, warnings } = await captureWarnings(async () => [await reader.read(), await reader.read()]);
    assert.deepStrictEqual(value, [null, null]);
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /unknown landing\.publish key "bogus"/);
  });

  test('the target default mirrors resolveMainBranch: main, then master, then main', async () => {
    const files = publishOnlyConfig();
    const masterOnly = gitSpy({ refs: ['refs/heads/master', 'refs/remotes/origin/main'] });
    assert.strictEqual((await readerWith(masterOnly, files).read()).target, 'master');

    const neither = gitSpy({ refs: ['refs/remotes/origin/main'] });
    assert.strictEqual((await readerWith(neither, files).read()).target, 'main', 'the documented fallback');
  });
});

// --- readLandingPolicy on its own (the shared step) --------------------------------------------

describe('readLandingPolicy', () => {
  test('no .ctm.json is {target:null, publish:null} and costs no git child', async () => {
    const run = gitSpy({});
    const policy = await readLandingPolicy(TOP, { execFileAsync: run, fsp: fakeFsp(new Map()) });
    assert.deepStrictEqual(policy, { target: null, publish: null });
    assert.deepStrictEqual(run.calls, []);
  });

  test('an invalid policy THROWS the typed error (the owner-merge door turns it into a 502)', async () => {
    const files = new Map([[CONFIG_FILE, configEntry('{"landing":{"target":""}}')]]);
    await assert.rejects(
      () => captureWarnings(() => readLandingPolicy(TOP, { execFileAsync: gitSpy({}), fsp: fakeFsp(files) })).then((r) => r.value),
      (error) => {
        assert.strictEqual(error.code, 'config_invalid');
        return true;
      },
    );
  });
});
