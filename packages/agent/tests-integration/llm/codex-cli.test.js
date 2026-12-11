'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createCodexCliProvider,
  createCodexCliFromEnv,
} = require('../../llm/codex-cli');

// Fake codex: records argv, writes its pwd to the --output-last-message file, and
// writes pwd plus the cwd's entry list to sideFile so the test can see what the child saw.
function writeFakeCodex(dir, { argvFile, sideFile }) {
  const mock = path.join(dir, 'codex');
  fs.writeFileSync(mock, [
    '#!/bin/sh',
    // Capture the raw argv before the parse loop shifts positional params away.
    `printf '%s\\n' "$@" > ${JSON.stringify(argvFile)}`,
    'out=""',
    'while [ "$#" -gt 0 ]; do',
    '  if [ "$1" = "--output-last-message" ]; then',
    '    shift',
    '    out="$1"',
    '  fi',
    '  shift',
    'done',
    'pwd > "$out"',
    `{ pwd; ls -A "$(pwd)"; } > ${JSON.stringify(sideFile)}`,
    "printf 'tokens used\\n1\\n'",
    '',
  ].join('\n'), 'utf8');
  fs.chmodSync(mock, 0o755);
  return mock;
}

async function withCodexIsolationFlag(flag, fn) {
  const previous = process.env.MEMDA_CLI_ONESHOT_ISOLATED;
  if (flag === undefined) delete process.env.MEMDA_CLI_ONESHOT_ISOLATED;
  else process.env.MEMDA_CLI_ONESHOT_ISOLATED = flag;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.MEMDA_CLI_ONESHOT_ISOLATED;
    else process.env.MEMDA_CLI_ONESHOT_ISOLATED = previous;
  }
}

const CODEX_TMP_DIRS = () => new Set([os.tmpdir(), fs.realpathSync(os.tmpdir())]);

describe('createCodexCliProvider', () => {
  // Credential pre-flight: _spawnCodex now requires
  // CODEX_HOME/auth.json before it will spawn codex — give the whole suite a
  // fixture credential dir so it stays isolated from the hermetic runner's
  // fake $HOME (tests/run-hermetic.js), which has no real ~/.codex/auth.json.
  let codexHomeDir;
  let previousCodexHome;

  before(() => {
    codexHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-cli-test-home-'));
    fs.writeFileSync(path.join(codexHomeDir, 'auth.json'), '{}');
    previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHomeDir;
  });

  after(() => {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    fs.rmSync(codexHomeDir, { recursive: true, force: true });
  });

  it('creates provider with type "codex-cli"', () => {
    const p = createCodexCliProvider();
    assert.equal(p.type, 'codex-cli');
  });

  it('exposes chat + listModels functions', () => {
    const p = createCodexCliProvider();
    assert.equal(typeof p.chat, 'function');
    assert.equal(typeof p.listModels, 'function');
  });

  it('listModels returns at least one ChatGPT-compatible model', async () => {
    const p = createCodexCliProvider();
    const models = await p.listModels();
    assert.ok(models.length >= 1);
    for (const m of models) {
      assert.ok(m.id);
      assert.ok(m.name);
      assert.ok(m.capabilities);
      // ChatGPT-authed codex doesn't support tools or streaming.
      assert.equal(m.capabilities.tools, false);
      assert.equal(m.capabilities.streaming, false);
    }
  });

  it('chat with empty messages is rejected by the shared provider guard', async () => {
    const p = createCodexCliProvider();
    await assert.rejects(
      () => p.chat({ messages: [] }),
      (err) => err.code === 'MEMDA_EMPTY_PROVIDER_MESSAGES',
    );
  });

  it('chat aborts immediately when given a pre-aborted signal', async () => {
    const p = createCodexCliProvider();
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

  it('runs codex exec in the requested cwd', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-cwd-'));
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-bin-'));
    const mockCodex = path.join(binDir, 'codex');
    const oldPath = process.env.PATH;

    fs.writeFileSync(mockCodex, `#!/bin/sh
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output-last-message" ]; then
    shift
    out="$1"
  fi
  shift
done
pwd > "$out"
printf 'tokens used\\n1\\n'
`, 'utf8');
    fs.chmodSync(mockCodex, 0o755);
    process.env.PATH = `${binDir}:${oldPath}`;

    try {
      const p = createCodexCliProvider();
      const out = await p.chat({
        messages: [{ role: 'user', content: 'report pwd' }],
        cwd: dir,
      });
      assert.equal(out.content, fs.realpathSync(dir));
    } finally {
      process.env.PATH = oldPath;
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('sends large prompts over stdin instead of argv', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-stdin-'));
    const binDir = path.join(dir, 'bin');
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(binDir);
    fs.mkdirSync(workDir);
    const mockCodex = path.join(binDir, 'codex');
    const oldPath = process.env.PATH;
    const largePrompt = `prefix-${'x'.repeat(256 * 1024)}-suffix`;

    fs.writeFileSync(mockCodex, `#!/bin/sh
out=""
last_arg=""
while [ "$#" -gt 0 ]; do
  last_arg="$1"
  if [ "$1" = "--output-last-message" ]; then
    shift
    out="$1"
  fi
  shift
done
stdin="$(cat)"
case "$stdin" in
  *prefix-*suffix*) ;;
  *) echo "missing stdin prompt" >&2; exit 7 ;;
esac
if [ "$last_arg" != "-" ]; then
  echo "expected dash prompt arg, got $last_arg" >&2
  exit 8
fi
printf 'stdin ok' > "$out"
printf 'tokens used\\n3\\n'
`, 'utf8');
    fs.chmodSync(mockCodex, 0o755);
    process.env.PATH = `${binDir}${path.delimiter}${oldPath}`;

    try {
      const p = createCodexCliProvider();
      const out = await p.chat({
        messages: [{ role: 'user', content: largePrompt }],
        cwd: workDir,
      });
      assert.equal(out.content, 'stdin ok');
      assert.equal(out.usage, undefined);
      assert.equal(out.aggregateUsage.reportedTotal, 3);
      assert.equal(out.aggregateUsage.fidelity, 'aggregate_only');
    } finally {
      process.env.PATH = oldPath;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses a configured codex binary path outside PATH', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-configured-bin-'));
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir);
    const mockCodex = path.join(dir, 'codex-custom');
    const oldPath = process.env.PATH;

    fs.writeFileSync(mockCodex, `#!/bin/sh
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output-last-message" ]; then
    shift
    out="$1"
  fi
  shift
done
pwd > "$out"
printf 'tokens used\\n1\\n'
`, 'utf8');
    fs.chmodSync(mockCodex, 0o755);
    process.env.PATH = '/usr/bin:/bin';

    try {
      const p = createCodexCliProvider({ binaryPath: mockCodex });
      const out = await p.chat({
        messages: [{ role: 'user', content: 'report pwd' }],
        cwd: workDir,
      });
      assert.equal(out.content, fs.realpathSync(workDir));
    } finally {
      process.env.PATH = oldPath;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to PATH when CODEX_CLI_PATH points at a stale binary', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-stale-env-'));
    const binDir = path.join(dir, 'bin');
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(binDir);
    fs.mkdirSync(workDir);
    const mockCodex = path.join(binDir, 'codex');
    const oldPath = process.env.PATH;
    const oldCodexCliPath = process.env.CODEX_CLI_PATH;
    const oldMemdaCodexCli = process.env.MEMDA_CODEX_CLI;

    fs.writeFileSync(mockCodex, `#!/bin/sh
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output-last-message" ]; then
    shift
    out="$1"
  fi
  shift
done
pwd > "$out"
printf 'tokens used\\n1\\n'
`, 'utf8');
    fs.chmodSync(mockCodex, 0o755);
    process.env.PATH = `${binDir}${path.delimiter}/usr/bin:/bin`;
    process.env.CODEX_CLI_PATH = path.join(dir, 'missing-codex');
    delete process.env.MEMDA_CODEX_CLI;

    try {
      const p = createCodexCliProvider();
      const out = await p.chat({
        messages: [{ role: 'user', content: 'report pwd' }],
        cwd: workDir,
      });
      assert.equal(out.content, fs.realpathSync(workDir));
    } finally {
      process.env.PATH = oldPath;
      if (oldCodexCliPath === undefined) delete process.env.CODEX_CLI_PATH;
      else process.env.CODEX_CLI_PATH = oldCodexCliPath;
      if (oldMemdaCodexCli === undefined) delete process.env.MEMDA_CODEX_CLI;
      else process.env.MEMDA_CODEX_CLI = oldMemdaCodexCli;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries the next codex candidate when a custom launcher reports reinstall failure', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-launcher-fallback-'));
    const binDir = path.join(dir, 'bin');
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(binDir);
    fs.mkdirSync(workDir);
    const brokenCodex = path.join(dir, 'broken-codex');
    const goodCodex = path.join(binDir, 'codex');
    const oldPath = process.env.PATH;
    const oldMemdaCodexCli = process.env.MEMDA_CODEX_CLI;

    fs.writeFileSync(brokenCodex, `#!/bin/sh
echo "Error: Codex binary not found at /tmp/missing-codex" >&2
echo "Error: Failed to reinstall Codex. Please run 'codex --install' manually." >&2
exit 1
`, 'utf8');
    fs.writeFileSync(goodCodex, `#!/bin/sh
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output-last-message" ]; then
    shift
    out="$1"
  fi
  shift
done
printf 'fallback ok' > "$out"
printf 'tokens used\\n2\\n'
`, 'utf8');
    fs.chmodSync(brokenCodex, 0o755);
    fs.chmodSync(goodCodex, 0o755);
    process.env.PATH = `${binDir}${path.delimiter}/usr/bin:/bin`;
    process.env.MEMDA_CODEX_CLI = brokenCodex;

    try {
      const p = createCodexCliProvider();
      const out = await p.chat({
        messages: [{ role: 'user', content: 'use fallback' }],
        cwd: workDir,
      });
      assert.equal(out.content, 'fallback ok');
      assert.equal(out.usage, undefined);
      assert.equal(out.aggregateUsage.reportedTotal, 2);
      assert.equal(out.aggregateUsage.fidelity, 'aggregate_only');
    } finally {
      process.env.PATH = oldPath;
      if (oldMemdaCodexCli === undefined) delete process.env.MEMDA_CODEX_CLI;
      else process.env.MEMDA_CODEX_CLI = oldMemdaCodexCli;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('with no cwd the child runs in an empty dir inside os.tmpdir(), removed after settle', async () => {
    await withCodexIsolationFlag(undefined, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-oneshot-'));
      try {
        const argvFile = path.join(dir, 'argv.txt');
        const sideFile = path.join(dir, 'side.txt');
        const mock = writeFakeCodex(dir, { argvFile, sideFile });
        const out = await createCodexCliProvider({ binaryPath: mock })
          .chat({ messages: [{ role: 'user', content: 'ping' }] });
        const childCwd = out.content;
        assert.ok(path.basename(path.dirname(childCwd)).startsWith('memda-codex-'), `child cwd ${childCwd}`);
        assert.ok(CODEX_TMP_DIRS().has(path.dirname(path.dirname(childCwd))), `${childCwd} is under os.tmpdir()`);
        const seen = fs.readFileSync(sideFile, 'utf8').trimEnd().split('\n');
        assert.equal(seen.length, 1, `child cwd should start empty, saw ${JSON.stringify(seen)}`);
        assert.equal(seen[0], childCwd);
        assert.ok(!fs.existsSync(childCwd), 'one-shot cwd removed after chat settles');
        assert.ok(!fs.existsSync(path.dirname(childCwd)), 'scratch dir removed after chat settles');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('with a caller cwd the child runs in that cwd', async () => {
    await withCodexIsolationFlag(undefined, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-caller-cwd-'));
      try {
        const workDir = path.join(dir, 'work');
        fs.mkdirSync(workDir);
        const mock = writeFakeCodex(dir, { argvFile: path.join(dir, 'argv.txt'), sideFile: path.join(dir, 'side.txt') });
        const out = await createCodexCliProvider({ binaryPath: mock })
          .chat({ messages: [{ role: 'user', content: 'ping' }], cwd: workDir });
        assert.equal(out.content, fs.realpathSync(workDir));
        assert.ok(fs.existsSync(workDir), 'caller cwd untouched');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('with MEMDA_CLI_ONESHOT_ISOLATED=0 and no cwd the child runs in the process cwd', async () => {
    await withCodexIsolationFlag('0', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-flag-off-'));
      try {
        const mock = writeFakeCodex(dir, { argvFile: path.join(dir, 'argv.txt'), sideFile: path.join(dir, 'side.txt') });
        const out = await createCodexCliProvider({ binaryPath: mock })
          .chat({ messages: [{ role: 'user', content: 'ping' }] });
        assert.equal(out.content, fs.realpathSync(process.cwd()));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('argv is identical for the temp-dir, caller-cwd and flag-off runs', async () => {
    await withCodexIsolationFlag(undefined, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-codex-argv-equal-'));
      try {
        const argvFile = path.join(dir, 'argv.txt');
        const sideFile = path.join(dir, 'side.txt');
        const workDir = path.join(dir, 'work');
        fs.mkdirSync(workDir);
        const mock = writeFakeCodex(dir, { argvFile, sideFile });
        const capture = async (flag, cwd) => {
          if (flag === undefined) delete process.env.MEMDA_CLI_ONESHOT_ISOLATED;
          else process.env.MEMDA_CLI_ONESHOT_ISOLATED = flag;
          const p = createCodexCliProvider({ binaryPath: mock });
          await p.chat({ messages: [{ role: 'user', content: 'ping' }], cwd });
          return fs.readFileSync(argvFile, 'utf8').trimEnd().split('\n');
        };
        const tempRun = await capture(undefined, undefined);
        const callerRun = await capture(undefined, workDir);
        const flagOffRun = await capture('0', undefined);
        const normalize = (argv) => {
          const copy = argv.slice();
          const index = copy.indexOf('--output-last-message');
          if (index >= 0) copy[index + 1] = '<OUT>';
          return copy;
        };
        assert.deepEqual(normalize(callerRun), normalize(tempRun), 'caller cwd changes no argv');
        assert.deepEqual(normalize(flagOffRun), normalize(tempRun), 'flag off changes no argv');
        assert.ok(normalize(tempRun).includes('--ignore-user-config'), 'argv unchanged in shape');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe('createCodexCliFromEnv', () => {
  it('creates provider regardless of env', () => {
    const p = createCodexCliFromEnv();
    assert.equal(p.type, 'codex-cli');
  });
});

describe('registry integration', () => {
  it('registers via the LLM provider registry', () => {
    const registry = require('../../llm/registry');
    registry.ensureBootstrapped();
    assert.ok(registry.has('codex-cli'), 'codex-cli should be registered');
    const provider = registry.createProvider('codex-cli', {});
    assert.equal(provider.type, 'codex-cli');
  });

  it('can be created via client.createClient("codex-cli")', () => {
    const { createClient } = require('../../llm/client');
    const provider = createClient('codex-cli', {});
    assert.equal(provider.type, 'codex-cli');
  });
});
