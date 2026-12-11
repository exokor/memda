// packages/agent/tests/shell-analyzer.test.js
const { describe, it, before } = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const {
  initParser, analyzeShellCommand, bashArityPrefix, stripGitGlobalOptions,
  isPowerShell, analyzePowerShellCommand, getDefaultShell,
  PS_FILE_COMMANDS, PS_RISK, extractPSPathArgs, isPSDynamic,
  expandEnvVars, expandPath, envValue, isDynamic, expandHome, unquote,
} = require('../tools/shell-analyzer');

describe('ShellAnalyzer', () => {
  before(async () => {
    await initParser();
  });

  it('should extract a single command', async () => {
    const result = await analyzeShellCommand('ls -la', '/tmp');
    assert.deepStrictEqual(result.commands, ['ls']);
    assert.strictEqual(result.allowed, true);
  });

  it('should extract piped commands', async () => {
    const result = await analyzeShellCommand('grep -r TODO src/ | wc -l', '/tmp');
    assert.deepStrictEqual(result.commands, ['grep', 'wc']);
    assert.strictEqual(result.allowed, true);
  });

  it('should extract commands from && chains', async () => {
    const result = await analyzeShellCommand('mkdir -p out && cp a.txt out/', '/tmp');
    assert.deepStrictEqual(result.commands, ['mkdir', 'cp']);
  });

  it('should extract commands from || chains', async () => {
    const result = await analyzeShellCommand('test -f a.txt || touch a.txt', '/tmp');
    assert.deepStrictEqual(result.commands, ['test', 'touch']);
  });

  it('should extract commands from subshells', async () => {
    const result = await analyzeShellCommand('echo $(cat file.txt)', '/tmp');
    assert.ok(result.commands.includes('echo'));
    assert.ok(result.commands.includes('cat'));
  });

  it('should deny commands on the denylist', async () => {
    const result = await analyzeShellCommand('rm -rf /', '/tmp');
    assert.strictEqual(result.allowed, false);
    assert.ok(result.reason.includes('rm'));
  });

  it('should deny when any piped command is on denylist', async () => {
    const result = await analyzeShellCommand('cat file.txt | sudo tee /etc/hosts', '/tmp');
    assert.strictEqual(result.allowed, false);
    assert.ok(result.reason.includes('sudo'));
  });

  it('should continue scanning after an unlisted command and still find a destructive trailing clause', async () => {
    const result = await analyzeShellCommand('ssh example.test && sudo touch /tmp/nope', '/tmp');
    assert.strictEqual(result.allowed, false);
    assert.deepStrictEqual(result.commands, ['ssh', 'sudo']);
    assert.ok(result.reason.includes('sudo'));
  });

  it('should classify inline interpreter process wrappers for approval without denying', async () => {
    const node = await analyzeShellCommand(
      `node -e "require('child_process').execFileSync('ssh', ['example.test'])"`,
      '/tmp'
    );
    assert.strictEqual(node.allowed, false);
    assert.strictEqual(node.denied, false);
    assert.equal(node.heuristic.id, 'inline_process_wrapper');
    assert.match(node.reason, /process-launch wrapper|child_process|directly/i);

    const python = await analyzeShellCommand(
      `python -c "import subprocess; subprocess.run(['ssh', 'example.test'])"`,
      '/tmp'
    );
    assert.strictEqual(python.allowed, false);
    assert.strictEqual(python.denied, false);
    assert.equal(python.heuristic.id, 'inline_process_wrapper');
    assert.match(python.reason, /process-launch wrapper|subprocess|directly/i);
  });

  it('should classify login-shell wrappers for approval without denying', async () => {
    const result = await analyzeShellCommand('bash -lc "gws sheets get abc"', '/tmp');
    assert.strictEqual(result.allowed, false);
    assert.strictEqual(result.denied, false);
    assert.equal(result.heuristic.id, 'shell_dash_c');
    assert.match(result.reason, /bash -c wrapper|directly/i);
  });

  it('should reject commands not in allowlist', async () => {
    const result = await analyzeShellCommand('nmap 192.168.1.1', '/tmp');
    assert.strictEqual(result.allowed, false);
    assert.ok(result.reason.includes('nmap'));
  });

  it('should allow TypeScript compiler checks', async () => {
    const result = await analyzeShellCommand('tsc --noEmit', '/tmp/project');
    assert.strictEqual(result.allowed, true);
    assert.deepStrictEqual(result.commands, ['tsc']);
  });

  it('should allow common Python test commands used by coding-agent fixtures', async () => {
    const pytest = await analyzeShellCommand('pytest', '/tmp/project');
    assert.strictEqual(pytest.allowed, true);
    assert.deepStrictEqual(pytest.commands, ['pytest']);

    const pythonPytest = await analyzeShellCommand('python -m pytest', '/tmp/project');
    assert.strictEqual(pythonPytest.allowed, true);
    assert.deepStrictEqual(pythonPytest.commands, ['python']);
  });

  it('should extract file paths from arguments', async () => {
    const result = await analyzeShellCommand('cat src/index.js', '/tmp/project');
    assert.ok(result.paths.some(p => p.includes('src/index.js')));
  });

  it('should resolve relative paths against cwd', async () => {
    const result = await analyzeShellCommand('cat ./README.md', '/tmp/project');
    assert.ok(result.paths.some(p => p.startsWith('/tmp/project')));
  });

  it('should expand ~ to home directory', async () => {
    const os = require('os');
    const result = await analyzeShellCommand('cat ~/file.txt', '/tmp');
    assert.ok(result.paths.some(p => p.startsWith(os.homedir())));
  });

  it('should handle redirections', async () => {
    const result = await analyzeShellCommand('echo hello > out.txt', '/tmp');
    assert.deepStrictEqual(result.commands, ['echo']);
    assert.strictEqual(result.allowed, true);
  });

  it('should handle semicolon-separated commands', async () => {
    const result = await analyzeShellCommand('cd src; ls -la', '/tmp');
    assert.ok(result.commands.includes('cd'));
    assert.ok(result.commands.includes('ls'));
  });

  it('should handle empty command', async () => {
    const result = await analyzeShellCommand('', '/tmp');
    assert.deepStrictEqual(result.commands, []);
    assert.strictEqual(result.allowed, true);
  });

  it('should return raw tokens for BashArity', async () => {
    const result = await analyzeShellCommand('git push --force origin main', '/tmp');
    assert.ok(result.commandTokens);
    assert.ok(result.commandTokens.length > 0);
    // First command's tokens should include at least ['git', 'push']
    assert.strictEqual(result.commandTokens[0][0], 'git');
    assert.strictEqual(result.commandTokens[0][1], 'push');
  });
});

// Task 2: runShell tests
const { runShell } = require('../tools/local-tools');

describe('runShell (updated)', () => {
  before(async () => {
    await initParser();
  });

  it('should accept single command string', async () => {
    const result = await runShell({ command: 'echo hello' });
    assert.ok(result.stdout.includes('hello'));
  });

  it('should support pipes', async () => {
    const result = await runShell({ command: 'echo "a\nb\nc" | wc -l' });
    assert.ok(result.stdout.trim().match(/3/));
  });

  it('should support redirects via command string', async () => {
    const fs = require('fs');
    const tmpFile = '/tmp/memda-shell-test-' + Date.now() + '.txt';
    try {
      await runShell({ command: `echo hello > ${tmpFile}` });
      const content = fs.readFileSync(tmpFile, 'utf8');
      assert.ok(content.includes('hello'));
    } finally {
      try { fs.unlinkSync(tmpFile); } catch {}
    }
  });

  it('should reject denied commands in pipes', async () => {
    await assert.rejects(
      () => runShell({ command: 'cat file.txt | sudo tee /etc/hosts' }),
      /sudo/
    );
  });

  it('should still accept legacy (command, args) format', async () => {
    const result = await runShell({ command: 'echo', args: ['hello', 'world'] });
    assert.ok(result.stdout.includes('hello world'));
  });

  it('should respect timeout_ms', async () => {
    let executedTimeout = null;
    const output = 'partial-line\n'.repeat(10_000);
    const result = await runShell({
      command: 'sleep 600',
      timeout_ms: 120_000,
      runtime: {
        now: (() => { let value = 1_000; return () => (value += 120_000); })(),
        execWithForceKill: async (...args) => {
          executedTimeout = args.at(-1).timeoutMs;
          const error = Object.assign(new Error('fake timeout'), {
            killed: true,
            timedOut: true,
            signal: 'SIGTERM',
            stdout: output,
            stderr: 'last diagnostic',
          });
          throw error;
        },
      },
    });

    assert.equal(executedTimeout, 120_000);
    assert.equal(result.timed_out, true);
    assert.equal(result.timeout_ms, 120_000);
    assert.match(result.error, /command timed out after 120s/i);
    assert.match(result.error, /retry with a larger timeout or split the work/i);
    assert.match(result.error, /partial output:/i);
    assert.ok(result.stdout.length < output.length, 'partial output is bounded');
  });

  it('does not misreport a non-timeout process kill as timeout feedback', async () => {
    await assert.rejects(
      () => runShell({
        command: 'sleep 600',
        runtime: {
          execWithForceKill: async () => {
            throw Object.assign(new Error('process was killed'), {
              killed: true,
              signal: 'SIGKILL',
            });
          },
        },
      }),
      /killed by SIGKILL/i,
    );
  });

  it('should use cwd when provided', async () => {
    const result = await runShell({ command: 'pwd', cwd: '/tmp' });
    assert.ok(result.stdout.trim().endsWith('/tmp') || result.stdout.trim() === '/private/tmp');
  });
});

// ── PowerShell detection tests ──

describe('isPowerShell', () => {
  it('should detect Get-* cmdlets', () => {
    assert.strictEqual(isPowerShell('Get-ChildItem C:\\'), true);
  });

  it('should detect Set-* cmdlets', () => {
    assert.strictEqual(isPowerShell('Set-Content -Path foo.txt -Value "hello"'), true);
  });

  it('should detect New-* cmdlets', () => {
    assert.strictEqual(isPowerShell('New-Item -ItemType Directory -Path mydir'), true);
  });

  it('should detect Remove-* cmdlets', () => {
    assert.strictEqual(isPowerShell('Remove-Item -Path foo.txt -Force'), true);
  });

  it('should detect Invoke-* cmdlets', () => {
    assert.strictEqual(isPowerShell('Invoke-WebRequest https://example.com'), true);
  });

  it('should detect piped PS cmdlets', () => {
    assert.strictEqual(isPowerShell('dir | Where-Object { $_.Length -gt 100 }'), true);
  });

  it('should detect -Path/-Destination flags', () => {
    assert.strictEqual(isPowerShell('something -Path C:\\foo'), true);
  });

  it('should detect $env:VAR syntax', () => {
    assert.strictEqual(isPowerShell('echo $env:HOME'), true);
  });

  it('should NOT detect plain bash commands', () => {
    assert.strictEqual(isPowerShell('ls -la'), false);
    assert.strictEqual(isPowerShell('grep -r TODO src/'), false);
    assert.strictEqual(isPowerShell('echo hello'), false);
  });

  it('should handle empty/null input', () => {
    assert.strictEqual(isPowerShell(''), false);
    assert.strictEqual(isPowerShell(null), false);
    assert.strictEqual(isPowerShell(undefined), false);
  });
});

describe('analyzePowerShellCommand', () => {
  it('should extract cmdlet names from simple command', () => {
    const result = analyzePowerShellCommand('Get-ChildItem C:\\Users', '/tmp');
    assert.deepStrictEqual(result.commands, ['get-childitem']);
    assert.strictEqual(result.allowed, true);
  });

  it('should extract cmdlet names from piped commands', () => {
    const result = analyzePowerShellCommand('Get-ChildItem | Where-Object { $_.Name }', '/tmp');
    assert.ok(result.commands.includes('get-childitem'));
    assert.ok(result.commands.includes('where-object'));
  });

  it('should deny Remove-Item (destructive)', () => {
    const result = analyzePowerShellCommand('Remove-Item -Path C:\\foo -Recurse', '/tmp');
    assert.strictEqual(result.allowed, false);
    assert.strictEqual(result.riskLevel, 'deny');
    assert.ok(result.reason.includes('remove-item'));
  });

  it('should flag Set-Content as write risk', () => {
    const result = analyzePowerShellCommand('Set-Content -Path foo.txt -Value "hello"', '/tmp');
    assert.strictEqual(result.riskLevel, 'write');
    assert.strictEqual(result.allowed, true);
  });

  it('should flag Add-Content as write risk', () => {
    const result = analyzePowerShellCommand('Add-Content -Path log.txt -Value "entry"', '/tmp');
    assert.strictEqual(result.riskLevel, 'write');
  });

  it('should extract paths from -Path flag', () => {
    const result = analyzePowerShellCommand('Get-Content -Path myfile.txt', '/tmp');
    assert.ok(result.paths.some(p => p.endsWith('myfile.txt')));
  });

  it('should extract paths from -Destination flag', () => {
    const result = analyzePowerShellCommand('Copy-Item -Path a.txt -Destination b.txt', '/tmp');
    assert.ok(result.paths.some(p => p.endsWith('a.txt')));
    assert.ok(result.paths.some(p => p.endsWith('b.txt')));
  });

  it('should extract positional path args', () => {
    const result = analyzePowerShellCommand('Get-Content readme.md', '/tmp');
    assert.ok(result.paths.some(p => p.endsWith('readme.md')));
  });

  it('should skip dynamic PS expressions', () => {
    const result = analyzePowerShellCommand('Get-Content $filePath', '/tmp');
    // $filePath is a PS variable — dynamic, should not appear in paths
    assert.strictEqual(result.paths.length, 0);
  });

  it('should handle empty input', () => {
    const result = analyzePowerShellCommand('', '/tmp');
    assert.deepStrictEqual(result.commands, []);
    assert.strictEqual(result.allowed, true);
  });
});

describe('getDefaultShell', () => {
  it('should return a string', () => {
    const shell = getDefaultShell();
    assert.strictEqual(typeof shell, 'string');
    assert.ok(shell.length > 0);
  });
});

// ── Environment variable expansion tests ──

describe('expandEnvVars', () => {
  it('should expand $HOME to home directory', () => {
    const result = expandEnvVars('$HOME/file.txt', '/tmp');
    assert.strictEqual(result, path.join(os.homedir(), 'file.txt'));
  });

  it('should expand ~ to home directory', () => {
    const result = expandEnvVars('~/docs', '/tmp');
    assert.strictEqual(result, path.join(os.homedir(), 'docs'));
  });

  it('should expand bare ~ to home directory', () => {
    const result = expandEnvVars('~', '/tmp');
    assert.strictEqual(result, os.homedir());
  });

  it('should expand $PWD to cwd parameter', () => {
    const result = expandEnvVars('$PWD/output', '/my/project');
    assert.strictEqual(result, '/my/project/output');
  });

  it('should expand ${HOME} brace syntax', () => {
    const result = expandEnvVars('${HOME}/.config', '/tmp');
    assert.strictEqual(result, path.join(os.homedir(), '.config'));
  });

  it('should expand ${PWD} brace syntax', () => {
    const result = expandEnvVars('${PWD}/build', '/my/project');
    assert.strictEqual(result, '/my/project/build');
  });

  it('should expand ${VAR} from process.env', () => {
    process.env.__MEMDA_TEST_VAR = '/custom/path';
    try {
      const result = expandEnvVars('${__MEMDA_TEST_VAR}/file.txt', '/tmp');
      assert.strictEqual(result, '/custom/path/file.txt');
    } finally {
      delete process.env.__MEMDA_TEST_VAR;
    }
  });

  it('should expand $env:VAR (PowerShell style)', () => {
    process.env.__MEMDA_PS_TEST = '/ps/path';
    try {
      const result = expandEnvVars('$env:__MEMDA_PS_TEST/file.txt', '/tmp');
      assert.strictEqual(result, '/ps/path/file.txt');
    } finally {
      delete process.env.__MEMDA_PS_TEST;
    }
  });

  it('should expand ${env:VAR} (PowerShell brace style)', () => {
    process.env.__MEMDA_PS_BRACE = '/brace/path';
    try {
      const result = expandEnvVars('${env:__MEMDA_PS_BRACE}/output', '/tmp');
      assert.strictEqual(result, '/brace/path/output');
    } finally {
      delete process.env.__MEMDA_PS_BRACE;
    }
  });

  it('should return empty for unknown env vars', () => {
    const result = expandEnvVars('${__NONEXISTENT_VAR_12345}/file', '/tmp');
    assert.strictEqual(result, '/file');
  });

  it('should leave text unchanged when no vars present', () => {
    const result = expandEnvVars('/absolute/path/file.txt', '/tmp');
    assert.strictEqual(result, '/absolute/path/file.txt');
  });
});

describe('expandPath', () => {
  it('should expand ~ and resolve path', () => {
    const result = expandPath('~/file.txt', '/tmp');
    assert.strictEqual(result.dynamic, false);
    assert.strictEqual(result.resolved, path.resolve(os.homedir(), 'file.txt'));
  });

  it('should expand $HOME and resolve path', () => {
    const result = expandPath('$HOME/.config', '/tmp');
    assert.strictEqual(result.dynamic, false);
    assert.strictEqual(result.resolved, path.resolve(os.homedir(), '.config'));
  });

  it('should mark $(...) subshell as dynamic', () => {
    const result = expandPath('$(pwd)/file.txt', '/tmp');
    assert.strictEqual(result.dynamic, true);
    assert.strictEqual(result.resolved, null);
  });

  it('should mark backtick expressions as dynamic', () => {
    const result = expandPath('`date`-backup.tar', '/tmp');
    assert.strictEqual(result.dynamic, true);
    assert.strictEqual(result.resolved, null);
  });

  it('should strip quotes before expanding', () => {
    const result = expandPath('"~/file.txt"', '/tmp');
    assert.strictEqual(result.dynamic, false);
    assert.ok(result.resolved.startsWith(os.homedir()));
  });

  it('should resolve relative paths against cwd', () => {
    const result = expandPath('src/index.js', '/my/project');
    assert.strictEqual(result.dynamic, false);
    assert.strictEqual(result.resolved, '/my/project/src/index.js');
  });

  it('should mark PS dynamic vars when ps=true', () => {
    const result = expandPath('$myVar/file.txt', '/tmp', true);
    assert.strictEqual(result.dynamic, true);
    assert.strictEqual(result.resolved, null);
  });

  it('should expand $env:VAR in PS mode', () => {
    process.env.__MEMDA_EP_TEST = '/ep/path';
    try {
      const result = expandPath('$env:__MEMDA_EP_TEST/file.txt', '/tmp', true);
      // $env: is not considered dynamic — it's a known pattern we expand
      assert.strictEqual(result.dynamic, false);
      assert.ok(result.resolved.includes('/ep/path'));
    } finally {
      delete process.env.__MEMDA_EP_TEST;
    }
  });
});

describe('isDynamic', () => {
  it('should detect $(...) subshell', () => {
    assert.strictEqual(isDynamic('$(whoami)/dir'), true);
  });

  it('should detect backtick subshell', () => {
    assert.strictEqual(isDynamic('`date`-file'), true);
  });

  it('should NOT flag $HOME as dynamic', () => {
    assert.strictEqual(isDynamic('$HOME/file'), false);
  });

  it('should NOT flag $PWD as dynamic', () => {
    assert.strictEqual(isDynamic('$PWD/file'), false);
  });

  it('should NOT flag ${VAR} as dynamic', () => {
    assert.strictEqual(isDynamic('${MY_VAR}/file'), false);
  });

  it('should NOT flag $env:VAR as dynamic', () => {
    assert.strictEqual(isDynamic('$env:HOME/file'), false);
  });

  it('should detect bare $unknown that is not a known pattern', () => {
    // After removing known patterns, if $ remains, it's dynamic
    assert.strictEqual(isDynamic('$unknown_var'), true);
  });

  it('should not flag plain text as dynamic', () => {
    assert.strictEqual(isDynamic('/tmp/file.txt'), false);
  });
});

describe('isPSDynamic', () => {
  it('should detect parenthesized expressions', () => {
    assert.strictEqual(isPSDynamic('(Get-Date)'), true);
  });

  it('should detect @() array expressions', () => {
    assert.strictEqual(isPSDynamic('@(1,2,3)'), true);
  });

  it('should detect $var (not $env:)', () => {
    assert.strictEqual(isPSDynamic('$myVar'), true);
  });

  it('should NOT flag $env:VAR', () => {
    assert.strictEqual(isPSDynamic('$env:HOME'), false);
  });

  it('should NOT flag plain text', () => {
    assert.strictEqual(isPSDynamic('C:\\Users\\foo'), false);
  });
});

describe('extractPSPathArgs', () => {
  it('should extract positional args (skip cmdlet name)', () => {
    const parts = [
      { type: 'word', text: 'Get-Content' },
      { type: 'word', text: 'file.txt' },
    ];
    assert.deepStrictEqual(extractPSPathArgs(parts), ['file.txt']);
  });

  it('should extract -Path value', () => {
    const parts = [
      { type: 'word', text: 'Get-Content' },
      { type: 'word', text: '-Path' },
      { type: 'word', text: 'myfile.txt' },
    ];
    assert.deepStrictEqual(extractPSPathArgs(parts), ['myfile.txt']);
  });

  it('should extract -Destination value', () => {
    const parts = [
      { type: 'word', text: 'Copy-Item' },
      { type: 'word', text: 'src.txt' },
      { type: 'word', text: '-Destination' },
      { type: 'word', text: 'dst.txt' },
    ];
    assert.deepStrictEqual(extractPSPathArgs(parts), ['src.txt', 'dst.txt']);
  });

  it('should skip switches like -Force, -Recurse', () => {
    const parts = [
      { type: 'word', text: 'Remove-Item' },
      { type: 'word', text: '-Force' },
      { type: 'word', text: '-Recurse' },
      { type: 'word', text: 'target/' },
    ];
    assert.deepStrictEqual(extractPSPathArgs(parts), ['target/']);
  });

  it('should skip unknown flags (start with -)', () => {
    const parts = [
      { type: 'word', text: 'Get-Content' },
      { type: 'word', text: '-Encoding' },
      { type: 'word', text: 'file.txt' },
    ];
    // -Encoding is not a known switch or path flag, so it's skipped
    // but its value 'file.txt' becomes a positional arg
    assert.deepStrictEqual(extractPSPathArgs(parts), ['file.txt']);
  });
});

// ── Git global-option normalization (auto-approver consistency) ──
// A read-only `git status` must auto-approve the same whether or not it carries
// git's global options. The coding agent routinely emits `git -C <repo> status`
// (it targets a repo outside cwd), and the arity table stopped at `git -C`,
// yielding the pattern `git -C *` -> no rule -> ask. Claude Code and Codex both
// treat `git -C <path> <sub>` identically to `git <sub>`; Memda now matches by
// stripping a KNOWN-SAFE allowlist of git global options before classifying the
// subcommand. Exec-affecting options (-c, --config-env, --exec-path) are NOT
// stripped — a config/alias injection must still fall through to ask.
describe('git global-option normalization', () => {
  const INJECT = '!' + 'rm -rf /';

  it('strips -C <path> to reveal the read-only subcommand', () => {
    assert.deepStrictEqual(
      bashArityPrefix(['git', '-C', '/Users/example/ws/sample-repo', 'status', '--short']),
      ['git', 'status']
    );
  });

  it('strips --no-pager and --git-dir=<path>', () => {
    assert.deepStrictEqual(bashArityPrefix(['git', '--no-pager', 'log']), ['git', 'log']);
    assert.deepStrictEqual(bashArityPrefix(['git', '--git-dir=/repo/.git', 'diff']), ['git', 'diff']);
  });

  it('leaves a plain git command untouched (no regression)', () => {
    assert.deepStrictEqual(bashArityPrefix(['git', 'push', '--force']), ['git', 'push']);
    assert.deepStrictEqual(bashArityPrefix(['git', 'status']), ['git', 'status']);
  });

  it('does NOT strip exec-affecting -c (config/alias injection stays an ask)', () => {
    // `-c alias.status='<injection>'` must not be normalized into a safe `git status`.
    const out = stripGitGlobalOptions(['git', '-c', `alias.status=${INJECT}`, 'status']);
    assert.deepStrictEqual(out, ['git', '-c', `alias.status=${INJECT}`, 'status']);
    // -> arity prefix is `git -c` -> pattern `git -c *` -> no rule -> ask
    assert.deepStrictEqual(bashArityPrefix(['git', '-c', 'core.pager=cat', 'log']), ['git', '-c']);
  });

  it('does NOT strip --exec-path= (subcommand-binary hijack stays an ask)', () => {
    assert.deepStrictEqual(
      stripGitGlobalOptions(['git', '--exec-path=/tmp/evil', 'status']),
      ['git', '--exec-path=/tmp/evil', 'status']
    );
  });

  it('leaves non-git commands untouched', () => {
    assert.deepStrictEqual(stripGitGlobalOptions(['npm', '--prefix', '/x', 'run', 'build']),
      ['npm', '--prefix', '/x', 'run', 'build']);
  });
});
