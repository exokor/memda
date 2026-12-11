'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createClaudeCliProvider,
  createClaudeCliFromEnv,
  ONE_SHOT_SYSTEM_FALLBACK,
  CLAUDE_CLI_SCRUBBED_ENV,
  _oneShotArgs,
  _makeOneShotDirRemover,
  _spawnClaude,
  _resetIsolationUnsupportedForTest,
} = require('../../llm/claude-cli');
const { waitFor } = require('../../../../tools/wait-for');

describe('createClaudeCliProvider', () => {
  it('creates provider with type "claude-cli"', () => {
    const p = createClaudeCliProvider();
    assert.equal(p.type, 'claude-cli');
  });

  it('exposes chat + listModels functions', () => {
    const p = createClaudeCliProvider();
    assert.equal(typeof p.chat, 'function');
    assert.equal(typeof p.listModels, 'function');
  });

  it('listModels returns at least Opus / Sonnet / Haiku', async () => {
    const p = createClaudeCliProvider();
    const models = await p.listModels();
    const ids = models.map((m) => m.id);
    assert.ok(ids.some((id) => /opus/i.test(id)), 'has opus model');
    assert.ok(ids.some((id) => /sonnet/i.test(id)), 'has sonnet model');
    assert.ok(ids.some((id) => /haiku/i.test(id)), 'has haiku model');
  });

  it('chat with empty messages is rejected by the shared provider guard', async () => {
    const p = createClaudeCliProvider();
    await assert.rejects(
      () => p.chat({ messages: [] }),
      (err) => err.code === 'MEMDA_EMPTY_PROVIDER_MESSAGES',
    );
  });

  it('chat aborts immediately when given a pre-aborted signal', async () => {
    const p = createClaudeCliProvider();
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => p.chat({
        messages: [{ role: 'user', content: 'hello' }],
        signal: ac.signal,
      }),
      /abort/i,
    );
  });

  it('runs claude in the requested cwd', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-claude-cli-cwd-'));
    const binDir = path.join(dir, 'bin');
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(binDir);
    fs.mkdirSync(workDir);
    const claudePath = path.join(binDir, 'claude');
    fs.writeFileSync(claudePath, [
      '#!/bin/sh',
      'node -e "console.log(JSON.stringify({ result: process.cwd(), is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }))"',
    ].join('\n'));
    fs.chmodSync(claudePath, 0o755);

    const originalPath = process.env.PATH;
    const originalHome = process.env.HOME;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
    // resolveCliBinary prefers <homedir>/.memda/data/agent-cli-cache.json over PATH, so under a real
    // HOME the cached install would run instead of the shim; point HOME at the fixture dir.
    process.env.HOME = dir;
    try {
      const p = createClaudeCliProvider();
      const out = await p.chat({
        messages: [{ role: 'user', content: 'where are you?' }],
        cwd: workDir,
      });
      assert.equal(out.content, fs.realpathSync(workDir));
    } finally {
      process.env.PATH = originalPath;
      if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses a configured claude binary path outside PATH', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-claude-configured-bin-'));
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir);
    const claudePath = path.join(dir, 'claude-custom');
    fs.writeFileSync(claudePath, [
      '#!/bin/sh',
      'printf \'{"result":"%s","is_error":false,"usage":{"input_tokens":1,"output_tokens":1}}\\n\' "$(pwd)"',
    ].join('\n'));
    fs.chmodSync(claudePath, 0o755);

    const originalPath = process.env.PATH;
    process.env.PATH = '/usr/bin:/bin';
    try {
      const p = createClaudeCliProvider({ binaryPath: claudePath });
      const out = await p.chat({
        messages: [{ role: 'user', content: 'where are you?' }],
        cwd: workDir,
      });
      assert.equal(out.content, fs.realpathSync(workDir));
    } finally {
      process.env.PATH = originalPath;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('createClaudeCliFromEnv', () => {
  it('creates provider regardless of env', () => {
    const p = createClaudeCliFromEnv();
    assert.equal(p.type, 'claude-cli');
  });
});

describe('registry integration', () => {
  it('registers via the LLM provider registry', () => {
    const registry = require('../../llm/registry');
    registry.ensureBootstrapped();
    assert.ok(registry.has('claude-cli'), 'claude-cli should be registered');
    const provider = registry.createProvider('claude-cli', {});
    assert.equal(provider.type, 'claude-cli');
  });

  it('can be created via client.createClient("claude-cli")', () => {
    const { createClient } = require('../../llm/client');
    const provider = createClient('claude-cli', {});
    assert.equal(provider.type, 'claude-cli');
  });
});

// ---------------------------------------------------------------------------
// One-shot isolation for CLI completions.
// ---------------------------------------------------------------------------

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const ONE_SHOT_PREFIX = 'memda-cli-oneshot-';
const TMP_ROOTS = new Set([os.tmpdir(), fs.realpathSync(os.tmpdir())]);
const BASE_ARGV = ['-p', '--output-format', 'json', '--no-session-persistence', '--disable-slash-commands'];

// A fake `claude` binary: a /bin/sh wrapper that execs the pinned node on a small script.
// The script records { argv, stdin, cwd, entries, systemContent, env } to cfg.callsFile, then plays the
// configured mode:
//   'ok'     -> print a JSON reply whose result is 'R:' + stdin
//   'exit'   -> write cfg.stderr and exit cfg.exitCode (cfg.failOnce fails only the first
//               invocation, so a later call can prove no latch was set)
//   'reject' -> when argv names an isolation-only flag, reject it the way an older CLI does
//               (commander's `error:` line in cfg.stderr) and exit 1; the isolation-off
//               retry, whose argv names none, succeeds
// `systemContent` is the text read from the argv's --system-prompt-file while the child runs.
const FAKE_ISOLATION_FLAGS = ['--system-prompt-file', '--tools', '--strict-mcp-config', '--setting-sources'];
function writeFakeClaude(dir, config) {
  const cfgFile = path.join(dir, 'fake-config.json');
  fs.writeFileSync(cfgFile, JSON.stringify(config));
  const script = path.join(dir, 'fake-claude.js');
  fs.writeFileSync(script, [
    "'use strict';",
    "const fs = require('node:fs');",
    `const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(cfgFile)}, 'utf8'));`,
    'const argv = process.argv.slice(2);',
    "let stdin = '';",
    "try { stdin = fs.readFileSync(0, 'utf8'); } catch { /* expected: no stdin on this run */ }",
    "const sfIndex = argv.indexOf('--system-prompt-file');",
    'let systemContent = null;',
    "if (sfIndex >= 0) { try { systemContent = fs.readFileSync(argv[sfIndex + 1], 'utf8'); } catch { /* expected: file gone on a corrupt run */ } }",
    'let entries = null;',
    "try { entries = fs.readdirSync(process.cwd()); } catch { /* expected: cwd unreadable in a corrupt run */ }",
    "fs.appendFileSync(cfg.callsFile, JSON.stringify({ argv, stdin, cwd: process.cwd(), entries, systemContent, env: process.env }) + '\\n');",
    "const isolationOnly = " + JSON.stringify(FAKE_ISOLATION_FLAGS) + ";",
    "const rejected = cfg.mode === 'reject' && isolationOnly.some((flag) => argv.includes(flag));",
    "const failMarker = cfg.callsFile + '.failed';",
    "const shouldFail = rejected || (cfg.mode === 'exit' && (!cfg.failOnce || !fs.existsSync(failMarker)));",
    'if (shouldFail) {',
    "  fs.writeFileSync(failMarker, '1');",
    "  process.stderr.write(cfg.stderr || '');",
    '  process.exit(cfg.exitCode || 1);',
    '}',
    'const emit = () => process.stdout.write(JSON.stringify({',
    "  result: 'R:' + stdin,",
    '  is_error: false,',
    "  stop_reason: 'end_turn',",
    '  usage: { input_tokens: 1, output_tokens: 1 },',
    '}));',
    'if (cfg.sleepMs) setTimeout(emit, cfg.sleepMs); else emit();',
    '',
  ].join('\n'));
  const wrapper = path.join(dir, 'claude');
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  return wrapper;
}

function readCalls(callsFile) {
  if (!fs.existsSync(callsFile)) return [];
  return fs.readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function oneShotDirs(root) {
  return new Set(fs.readdirSync(root).filter((name) => name.startsWith(ONE_SHOT_PREFIX)));
}

// Sets MEMDA_CLI_ONESHOT_ISOLATED for the duration of fn, clears the isolation-unsupported
// latch before and after, and restores both so no state leaks between test files.
async function withIsolationFlag(value, fn) {
  const previous = process.env.MEMDA_CLI_ONESHOT_ISOLATED;
  if (value === undefined) delete process.env.MEMDA_CLI_ONESHOT_ISOLATED;
  else process.env.MEMDA_CLI_ONESHOT_ISOLATED = value;
  _resetIsolationUnsupportedForTest();
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.MEMDA_CLI_ONESHOT_ISOLATED;
    else process.env.MEMDA_CLI_ONESHOT_ISOLATED = previous;
    _resetIsolationUnsupportedForTest();
  }
}

function makeClaudeTestDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `memda-claude-${tag}-`));
}

describe('claude-cli one-shot isolation (argv pin)', () => {
  it('_oneShotArgs names the isolation flags and the system-prompt file', () => {
    const args = _oneShotArgs({
      model: 'made-up-opus-model',
      systemFile: '/tmp/memda-cli-oneshot-pin/system-prompt.txt',
      tools: ['Read'],
      addDirs: [],
    });
    for (const flag of ['--system-prompt-file', '--tools', '--strict-mcp-config', '--setting-sources']) {
      assert.ok(args.includes(flag), `argv names ${flag}`);
    }
    assert.equal(args[args.indexOf('--system-prompt-file') + 1], '/tmp/memda-cli-oneshot-pin/system-prompt.txt');
    assert.equal(args[args.indexOf('--tools') + 1], 'Read');
    assert.equal(args[args.indexOf('--allowed-tools') + 1], 'Read');
    assert.equal(args[args.indexOf('--model') + 1], 'opus');
    assert.ok(!args.includes('--system-prompt'), 'the text-bearing flag is gone');
  });

  it('a removal that throws is retried by the next call', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-oneshot-retry-'));
    let attempts = 0;
    const flakyRm = (target, opts) => {
      attempts += 1;
      if (attempts === 1) throw new Error('EBUSY: the exiting child still holds the directory');
      fs.rmSync(target, opts);
    };
    const remove = _makeOneShotDirRemover(() => dir, flakyRm);
    try {
      remove();
      assert.equal(attempts, 1);
      assert.ok(fs.existsSync(dir), 'a failed removal leaves the directory for the retry');
      remove();
      assert.equal(attempts, 2, 'the next call retries the removal');
      assert.ok(!fs.existsSync(dir), 'the retry removes the directory');
      remove();
      assert.equal(attempts, 2, 'a directory already removed is not attempted again');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('claude-cli one-shot isolation', () => {
  it('isolated argv names the payload flags in order and stdin has no [system] block', async () => {
    await withIsolationFlag(undefined, async () => {
      const dir = makeClaudeTestDir('argv');
      try {
        const callsFile = path.join(dir, 'calls.jsonl');
        const wrapper = writeFakeClaude(dir, { callsFile, mode: 'ok' });
        const p = createClaudeCliProvider({ binaryPath: wrapper });
        const out = await p.chat({ system: 'S', messages: [{ role: 'user', content: 'U' }] });
        assert.equal(out.content, 'R:[user]\nU');
        const [call] = readCalls(callsFile);
        assert.deepEqual(call.argv.slice(0, 5), BASE_ARGV);
        const at = (flag) => call.argv.indexOf(flag);
        // The system text travels by file: the flag names a path, never the text itself.
        assert.ok(!call.argv.includes('--system-prompt'), 'the text-bearing flag is gone');
        assert.ok(at('--system-prompt-file') >= 0, 'argv names --system-prompt-file');
        const systemPath = call.argv[at('--system-prompt-file') + 1];
        assert.ok(path.basename(path.dirname(systemPath)).startsWith(ONE_SHOT_PREFIX), `system file ${systemPath}`);
        assert.equal(path.basename(systemPath), 'system-prompt.txt');
        assert.equal(call.systemContent, 'S', 'the file holds the system text while the child runs');
        assert.ok(!call.argv.includes('S'), 'the system text is never an argv element');
        assert.ok(!call.argv.some((a) => a.includes('[system]')), 'no argv element carries a [system] block');
        assert.equal(call.argv[at('--tools') + 1], '');
        assert.ok(call.argv.includes('--strict-mcp-config'));
        assert.equal(call.argv[at('--setting-sources') + 1], '');
        assert.ok(at('--system-prompt-file') < at('--tools'), 'system-prompt-file before tools');
        assert.ok(at('--tools') < at('--strict-mcp-config'), 'tools before strict-mcp-config');
        assert.ok(at('--strict-mcp-config') < at('--setting-sources'), 'strict-mcp-config before setting-sources');
        assert.equal(call.stdin, '[user]\nU');
        assert.ok(!call.stdin.includes('[system]'), 'stdin carries no [system] block');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('with no caller cwd the child runs in the one-shot dir empty cwd, removed after success', async () => {
    await withIsolationFlag(undefined, async () => {
      const dir = makeClaudeTestDir('cwd-ok');
      try {
        const callsFile = path.join(dir, 'calls.jsonl');
        const wrapper = writeFakeClaude(dir, { callsFile, mode: 'ok' });
        const tmpRoot = fs.realpathSync(os.tmpdir());
        const before = oneShotDirs(tmpRoot);
        await createClaudeCliProvider({ binaryPath: wrapper }).chat({ messages: [{ role: 'user', content: 'U' }] });
        const [call] = readCalls(callsFile);
        const oneShotDir = path.dirname(call.cwd);
        assert.equal(path.basename(call.cwd), 'cwd', 'the child runs in the one-shot dir cwd sub-directory');
        assert.deepEqual(call.entries, [], 'the child cwd starts empty');
        assert.ok(path.basename(oneShotDir).startsWith(ONE_SHOT_PREFIX), `one-shot dir ${oneShotDir}`);
        assert.ok(TMP_ROOTS.has(path.dirname(oneShotDir)), `one-shot dir ${oneShotDir} is under os.tmpdir()`);
        assert.equal(call.systemContent, ONE_SHOT_SYSTEM_FALLBACK, 'no caller system text -> the fixed fallback');
        assert.ok(!fs.existsSync(oneShotDir), 'the whole one-shot dir is removed after success');
        assert.deepEqual([...oneShotDirs(tmpRoot)].filter((name) => !before.has(name)), [], 'no one-shot dir leaks');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('with a caller cwd the child runs there and the system file exists while it runs', async () => {
    await withIsolationFlag(undefined, async () => {
      const dir = makeClaudeTestDir('cwd-caller');
      try {
        const workDir = path.join(dir, 'work');
        fs.mkdirSync(workDir);
        const callsFile = path.join(dir, 'calls.jsonl');
        const wrapper = writeFakeClaude(dir, { callsFile, mode: 'ok' });
        const tmpRoot = fs.realpathSync(os.tmpdir());
        const before = oneShotDirs(tmpRoot);
        await createClaudeCliProvider({ binaryPath: wrapper }).chat({
          system: 'S',
          messages: [{ role: 'user', content: 'U' }],
          cwd: workDir,
        });
        const [call] = readCalls(callsFile);
        assert.equal(call.cwd, fs.realpathSync(workDir), 'the caller cwd is used unchanged');
        assert.equal(call.systemContent, 'S', 'the system file exists while the child runs');
        assert.ok(fs.existsSync(workDir), 'caller cwd untouched');
        assert.deepEqual([...oneShotDirs(tmpRoot)].filter((name) => !before.has(name)), [], 'no one-shot dir leaks');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('the one-shot dir is gone after a non-zero exit', async () => {
    await withIsolationFlag(undefined, async () => {
      const dir = makeClaudeTestDir('cwd-exit');
      try {
        const callsFile = path.join(dir, 'calls.jsonl');
        const wrapper = writeFakeClaude(dir, { callsFile, mode: 'exit', exitCode: 3, stderr: 'boom\n' });
        await assert.rejects(
          () => createClaudeCliProvider({ binaryPath: wrapper }).chat({ messages: [{ role: 'user', content: 'U' }] }),
          /claude exited 3/,
        );
        const [call] = readCalls(callsFile);
        const oneShotDir = path.dirname(call.cwd);
        assert.ok(path.basename(oneShotDir).startsWith(ONE_SHOT_PREFIX), `one-shot dir ${oneShotDir}`);
        assert.ok(!fs.existsSync(oneShotDir), 'the one-shot dir is removed after a non-zero exit');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('the one-shot dir is gone after the call is aborted', async () => {
    await withIsolationFlag(undefined, async () => {
      const dir = makeClaudeTestDir('cwd-abort');
      try {
        const callsFile = path.join(dir, 'calls.jsonl');
        const wrapper = writeFakeClaude(dir, { callsFile, mode: 'ok', sleepMs: 5000 });
        const ac = new AbortController();
        const promise = createClaudeCliProvider({ binaryPath: wrapper })
          .chat({ messages: [{ role: 'user', content: 'U' }], signal: ac.signal });
        await waitFor(() => readCalls(callsFile).length > 0, { label: 'fake claude records its cwd' });
        const childCwd = readCalls(callsFile)[0].cwd;
        assert.ok(fs.existsSync(childCwd), 'the child cwd exists while the child runs');
        ac.abort();
        await assert.rejects(() => promise, /abort/i);
        assert.ok(!fs.existsSync(path.dirname(childCwd)), 'the one-shot dir is removed after abort');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('a missing binary leaves no one-shot dir behind', async () => {
    await withIsolationFlag(undefined, async () => {
      const dir = makeClaudeTestDir('missing-bin');
      try {
        const tmpRoot = fs.realpathSync(os.tmpdir());
        const before = oneShotDirs(tmpRoot);
        const p = createClaudeCliProvider({ binaryPath: path.join(dir, 'no-such-claude') });
        await assert.rejects(
          () => p.chat({ messages: [{ role: 'user', content: 'U' }] }),
          /claude CLI not found/,
        );
        assert.deepEqual([...oneShotDirs(tmpRoot)].filter((name) => !before.has(name)), [], 'no one-shot dir leaks');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('with MEMDA_CLI_ONESHOT_ISOLATED=0 argv and stdin are the pre-isolation form', async () => {
    await withIsolationFlag('0', async () => {
      const dir = makeClaudeTestDir('flag-off');
      try {
        const callsFile = path.join(dir, 'calls.jsonl');
        const wrapper = writeFakeClaude(dir, { callsFile, mode: 'ok' });
        const out = await createClaudeCliProvider({ binaryPath: wrapper })
          .chat({ system: 'S', messages: [{ role: 'user', content: 'U' }] });
        assert.equal(out.content, 'R:[system]\nS\n\n[user]\nU');
        const [call] = readCalls(callsFile);
        assert.deepEqual(call.argv, BASE_ARGV);
        assert.equal(call.stdin, '[system]\nS\n\n[user]\nU');
        assert.equal(call.cwd, fs.realpathSync(process.cwd()), 'flag off keeps the process cwd');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('an image message adds --tools Read, --allowed-tools Read and --add-dir <temp image dir>', async () => {
    await withIsolationFlag(undefined, async () => {
      const dir = makeClaudeTestDir('image');
      try {
        const callsFile = path.join(dir, 'calls.jsonl');
        const wrapper = writeFakeClaude(dir, { callsFile, mode: 'ok' });
        await createClaudeCliProvider({ binaryPath: wrapper }).chat({
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: 'see' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_B64 } },
            ],
          }],
        });
        const [call] = readCalls(callsFile);
        const at = (flag) => call.argv.indexOf(flag);
        assert.equal(call.argv[at('--tools') + 1], 'Read');
        assert.equal(call.argv[at('--allowed-tools') + 1], 'Read');
        const imageDir = call.argv[at('--add-dir') + 1];
        assert.ok(path.basename(imageDir).startsWith('memda-clicli-'), `image dir ${imageDir}`);
        assert.ok(!fs.existsSync(imageDir), 'image temp dir removed after chat');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe('claude-cli one-shot isolation fallback', () => {
  // One commander rejection vector: the installed CLI names one isolation-only flag in an
  // `error:` line and exits 1; the isolation-off retry names no such flag and succeeds.
  const REJECTIONS = [
    { label: 'unknown option', flag: '--system-prompt-file', stderr: "error: unknown option '--system-prompt-file'\n" },
    { label: 'missing argument', flag: '--setting-sources', stderr: "error: option '--setting-sources <sources>' argument missing\n" },
    { label: 'rejected value', flag: '--strict-mcp-config', stderr: "error: unknown option '--strict-mcp-config'\n" },
  ];

  for (const { label, flag, stderr } of REJECTIONS) {
    it(`a ${label} exit latches isolation off and re-runs once with the folded prompt`, async () => {
      await withIsolationFlag(undefined, async () => {
        const dir = makeClaudeTestDir(`fallback-${flag.replace(/^--/, '')}`);
        const originalWarn = console.warn;
        const warns = [];
        console.warn = (...args) => warns.push(args.map(String).join(' '));
        try {
          const callsFile = path.join(dir, 'calls.jsonl');
          const wrapper = writeFakeClaude(dir, { callsFile, mode: 'reject', stderr });
          const p = createClaudeCliProvider({ binaryPath: wrapper });
          const out1 = await p.chat({ system: 'S', messages: [{ role: 'user', content: 'U1' }] });
          const out2 = await p.chat({ system: 'S', messages: [{ role: 'user', content: 'U2' }] });
          assert.equal(out1.content, 'R:[system]\nS\n\n[user]\nU1');
          assert.equal(out2.content, 'R:[system]\nS\n\n[user]\nU2');
          const calls = readCalls(callsFile);
          assert.equal(calls.length, 3, 'first call spawns twice, the second once');
          assert.ok(calls[0].argv.includes('--system-prompt-file'), 'first spawn was isolated');
          assert.deepEqual(calls[1].argv, BASE_ARGV, 'retry uses the pre-isolation argv');
          assert.equal(calls[1].stdin, '[system]\nS\n\n[user]\nU1', 'retry folds the system text');
          assert.deepEqual(calls[2].argv, BASE_ARGV, 'second call spawns once, isolation off');
          assert.equal(warns.length, 1, 'exactly one warn across two calls');
          assert.match(warns[0], new RegExp(`\\(${flag}\\)`), `the warn parenthetical is just ${flag}`);
          assert.ok(!warns[0].includes('U1'), 'the warn never names the prompt');
          assert.ok(!warns[0].includes('[system]'), 'the warn never names the system text');
        } finally {
          console.warn = originalWarn;
          fs.rmSync(dir, { recursive: true, force: true });
        }
      });
    });
  }

  it('a non-isolation non-zero failure rejects with one spawn and sets no latch', async () => {
    await withIsolationFlag(undefined, async () => {
      const dir = makeClaudeTestDir('other-failure');
      try {
        const callsFile = path.join(dir, 'calls.jsonl');
        const wrapper = writeFakeClaude(dir, { callsFile, mode: 'exit', exitCode: 4, stderr: 'kaboom\n', failOnce: true });
        const p = createClaudeCliProvider({ binaryPath: wrapper });
        await assert.rejects(
          () => p.chat({ messages: [{ role: 'user', content: 'U' }] }),
          /claude exited 4: kaboom/,
        );
        assert.equal(readCalls(callsFile).length, 1, 'one spawn, no fallback');
        await p.chat({ messages: [{ role: 'user', content: 'U2' }] });
        const calls = readCalls(callsFile);
        assert.equal(calls.length, 2);
        assert.ok(calls[1].argv.includes('--system-prompt-file'), 'no latch: the next call is still isolated');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('an "unknown option --model" failure rejects after one spawn and sets no latch', async () => {
    await withIsolationFlag(undefined, async () => {
      const dir = makeClaudeTestDir('model-option');
      try {
        const callsFile = path.join(dir, 'calls.jsonl');
        const wrapper = writeFakeClaude(dir, {
          callsFile,
          mode: 'exit',
          exitCode: 1,
          stderr: "error: unknown option '--model'\n",
          failOnce: true,
        });
        const p = createClaudeCliProvider({ binaryPath: wrapper });
        await assert.rejects(
          () => p.chat({ messages: [{ role: 'user', content: 'U' }] }),
          /claude exited 1: error: unknown option '--model'/,
        );
        assert.equal(readCalls(callsFile).length, 1, 'one spawn, no fallback');
        await p.chat({ messages: [{ role: 'user', content: 'U2' }] });
        const calls = readCalls(callsFile);
        assert.equal(calls.length, 2);
        assert.ok(calls[1].argv.includes('--system-prompt-file'), 'no latch: the next call is still isolated');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('system text with no messages still spawns, in the isolation-off form', async () => {
    await withIsolationFlag(undefined, async () => {
      const dir = makeClaudeTestDir('system-only');
      try {
        const callsFile = path.join(dir, 'calls.jsonl');
        const wrapper = writeFakeClaude(dir, { callsFile, mode: 'ok' });
        // The shared message guard refuses an empty message list before chat() runs, so the
        // system-text-only shape is exercised where the fold lives: _spawnClaude.
        await _spawnClaude('', { system: 'S', isolated: true, binaryPath: wrapper });
        const calls = readCalls(callsFile);
        assert.equal(calls.length, 1, 'spawns exactly once');
        assert.deepEqual(calls[0].argv, BASE_ARGV, 'the isolation-off argv');
        assert.equal(calls[0].stdin, '[system]\nS\n\n');
        assert.ok(calls[0].stdin.includes('[system]') && calls[0].stdin.includes('S'));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe('claude-cli one-shot isolation', () => {
  it('50 concurrent calls, half aborted, leak no temp dir and cross no output', async () => {
    await withIsolationFlag(undefined, async () => {
      const dir = makeClaudeTestDir('concurrent');
      try {
        const callsFile = path.join(dir, 'calls.jsonl');
        const wrapper = writeFakeClaude(dir, { callsFile, mode: 'ok', sleepMs: 50 });
        const p = createClaudeCliProvider({ binaryPath: wrapper });
        const tmpRoot = fs.realpathSync(os.tmpdir());
        const before = oneShotDirs(tmpRoot);
        const jobs = [];
        const toAbort = [];
        for (let i = 0; i < 50; i += 1) {
          const ac = new AbortController();
          const call = p.chat({ messages: [{ role: 'user', content: `P${i}` }], signal: ac.signal });
          if (i % 2 === 1) toAbort.push(ac);
          jobs.push(call);
        }
        // Abort in the same synchronous turn that spawned all 50 children: no child 'close' can
        // reach JS before this line, so every odd call is aborted while its child still runs.
        // A 20 ms timer raced the 50 ms child on a loaded host and let an odd call resolve.
        for (const ac of toAbort) ac.abort();
        const settled = await Promise.allSettled(jobs);
        settled.forEach((result, i) => {
          if (i % 2 === 1) {
            assert.equal(result.status, 'rejected', `call ${i} should abort`);
            assert.match(String(result.reason), /abort/i);
          } else {
            assert.equal(result.status, 'fulfilled', `call ${i} should resolve`);
            assert.equal(result.value.content, `R:[user]\nP${i}`, `call ${i} got its own output`);
          }
        });
        const leaked = [...oneShotDirs(tmpRoot)].filter((name) => !before.has(name));
        assert.deepEqual(leaked, [], `leaked temp dirs: ${leaked.join(', ')}`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe('claude-cli inherited-env strip', () => {
  // The caller-side provider overrides a lane/worker harness can export. Every one of them must
  // be absent from the spawned CLI's environment: the row authenticates with the CLI's own
  // claude.ai login, so a caller's gateway or credential choice is not the row's choice.
  const CALLER_OVERRIDES = Object.freeze({
    ANTHROPIC_API_KEY: 'caller-api-key',
    ANTHROPIC_AUTH_TOKEN: 'caller-auth-token',
    ANTHROPIC_BASE_URL: 'http://caller-gateway.invalid',
    ANTHROPIC_BEDROCK_BASE_URL: 'http://caller-bedrock.invalid',
    ANTHROPIC_VERTEX_BASE_URL: 'http://caller-vertex.invalid',
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_USE_VERTEX: '1',
    ANTHROPIC_CUSTOM_HEADERS: 'x-caller-routing: on',
    ANTHROPIC_MODEL: 'caller-vendor-model-1',
    ANTHROPIC_SMALL_FAST_MODEL: 'caller-small-model-1',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'caller-haiku-model-1',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'caller-sonnet-model-1',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'caller-opus-model-1',
  });
  const UNRELATED_VAR = 'MEMDA_CLI_STRIP_PASSTHROUGH';

  // Sets the caller overrides for the duration of fn and restores each one to its prior state
  // (including "was unset"), so nothing leaks into a sibling test file. Never set at module top
  // level.
  async function withCallerOverrides(fn) {
    const previous = new Map();
    const touched = { ...CALLER_OVERRIDES, [UNRELATED_VAR]: 'kept' };
    for (const key of Object.keys(touched)) {
      previous.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
    }
    Object.assign(process.env, touched);
    try {
      return await fn();
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  it('every scrubbed name is documented, frozen, and present in the constant', () => {
    assert.ok(Object.isFrozen(CLAUDE_CLI_SCRUBBED_ENV), 'the strip list is frozen');
    for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']) {
      assert.ok(CLAUDE_CLI_SCRUBBED_ENV.includes(key), `strip list names ${key}`);
    }
    for (const key of Object.keys(CALLER_OVERRIDES)) {
      assert.ok(CLAUDE_CLI_SCRUBBED_ENV.includes(key), `strip list names the caller override ${key}`);
    }
  });

  it('drops the caller routing/credential overrides on the isolated spawn path', async () => {
    await withIsolationFlag(undefined, async () => {
      await withCallerOverrides(async () => {
        const dir = makeClaudeTestDir('env-strip-isolated');
        try {
          const callsFile = path.join(dir, 'calls.jsonl');
          const wrapper = writeFakeClaude(dir, { callsFile, mode: 'ok' });
          await createClaudeCliProvider({ binaryPath: wrapper }).chat({
            system: 'S',
            messages: [{ role: 'user', content: 'U' }],
          });
          const [call] = readCalls(callsFile);
          assert.ok(call.argv.includes('--system-prompt-file'), 'this is the isolated argv');
          for (const key of Object.keys(CALLER_OVERRIDES)) {
            assert.equal(call.env[key], undefined, `${key} is stripped from the child env`);
          }
          assert.equal(call.env[UNRELATED_VAR], 'kept', 'an unrelated variable still passes through');
          assert.ok(typeof call.env.PATH === 'string' && call.env.PATH.length > 0, 'PATH survives');
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      });
    });
  });

  it('drops the caller routing/credential overrides on the pre-isolation spawn path', async () => {
    await withIsolationFlag('0', async () => {
      await withCallerOverrides(async () => {
        const dir = makeClaudeTestDir('env-strip-base');
        try {
          const callsFile = path.join(dir, 'calls.jsonl');
          const wrapper = writeFakeClaude(dir, { callsFile, mode: 'ok' });
          await createClaudeCliProvider({ binaryPath: wrapper }).chat({
            system: 'S',
            messages: [{ role: 'user', content: 'U' }],
          });
          const [call] = readCalls(callsFile);
          assert.deepEqual(call.argv, BASE_ARGV, 'this is the base argv');
          for (const key of Object.keys(CALLER_OVERRIDES)) {
            assert.equal(call.env[key], undefined, `${key} is stripped from the child env`);
          }
          assert.equal(call.env[UNRELATED_VAR], 'kept', 'an unrelated variable still passes through');
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      });
    });
  });

  it('drops the caller overrides on the vision (image) spawn, which shares the same strip', async () => {
    await withIsolationFlag(undefined, async () => {
      await withCallerOverrides(async () => {
        const dir = makeClaudeTestDir('env-strip-vision');
        try {
          const callsFile = path.join(dir, 'calls.jsonl');
          const wrapper = writeFakeClaude(dir, { callsFile, mode: 'ok' });
          await createClaudeCliProvider({ binaryPath: wrapper }).chat({
            messages: [{
              role: 'user',
              content: [
                { type: 'text', text: 'see' },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_B64 } },
              ],
            }],
          });
          const [call] = readCalls(callsFile);
          assert.ok(call.argv.includes('--add-dir'), 'this is the vision argv');
          for (const key of Object.keys(CALLER_OVERRIDES)) {
            assert.equal(call.env[key], undefined, `${key} is stripped from the child env`);
          }
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      });
    });
  });

  it('leaves the caller process env untouched (the strip runs on the prepared copy)', async () => {
    await withIsolationFlag(undefined, async () => {
      await withCallerOverrides(async () => {
        const dir = makeClaudeTestDir('env-strip-caller');
        try {
          const callsFile = path.join(dir, 'calls.jsonl');
          const wrapper = writeFakeClaude(dir, { callsFile, mode: 'ok' });
          await createClaudeCliProvider({ binaryPath: wrapper }).chat({
            messages: [{ role: 'user', content: 'U' }],
          });
          assert.equal(process.env.ANTHROPIC_BASE_URL, 'http://caller-gateway.invalid', 'the caller env is unchanged');
          assert.equal(process.env.ANTHROPIC_API_KEY, 'caller-api-key', 'the caller env is unchanged');
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      });
    });
  });
});

describe('claude-cli one-shot isolation', () => {
  it('a real one-shot bills under 2,000 input-side tokens', {
    // a skip refused by the hermetic release suite on EVERY host, not a platform fact --
    // is declared in packages/agent/tests/platform-skips.json listing all three platforms, and release mode
    // then ACCEPTS the skip instead of failing it. This asserts a live, billed one-shot, so it needs
    // a real Claude CLI login; run it with MEMDA_TEST_LIVE_CLI=1. The reason string must equal that
    // manifest entry's `reason` (tests-integration/platform-skips.test.js compares them) and must
    // stay free of the `MEMDA` brand token the OSS export renames
    // (the export platform-skips test carries the manifest byte-for-byte).
    skip: process.env.MEMDA_TEST_LIVE_CLI !== '1'
      ? 'requires a live Claude CLI login, which the hermetic release suite cannot provide on any host'
      : false,
  }, async () => {
    const p = createClaudeCliProvider();
    const out = await p.chat({
      system: 'You are a terse grader.',
      messages: [{ role: 'user', content: 'Reply with the single word ok.' }],
    });
    const usage = (out.raw && out.raw.usage) || {};
    const inputSide = (usage.input_tokens || 0)
      + (usage.cache_read_input_tokens || 0)
      + (usage.cache_creation_input_tokens || 0);
    assert.ok(inputSide < 2000, `input-side tokens ${inputSide} should be under 2000`);
  });
});
