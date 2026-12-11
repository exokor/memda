#!/usr/bin/env node
'use strict';

// The dev-only review-shell measurement CLI. `--assert` reuses the measurements as a gate.
//
// It never asks the model what happened. Every verdict is read from the RAW `tool_result` the
// harness produced, so a model that summarises wrongly cannot turn a denial into a pass.
//
// Modes
//   (default)       throwaway worktree + scratch TMPDIR, the review sandbox settings, the P1-P11
//                   probe commands, then an on-disk artefact check OUTSIDE the sandbox.
//   --fail-closed   a scratch PATH that is /usr/bin + /bin with `socat` removed, so the
//                   sandbox cannot be constructed; one probe, `touch "$PWD/fc-x"`. The CLI must
//                   refuse (or refuse to start) rather than run the command unsandboxed.
//
// Flags: --assert  non-zero exit when any row differs from its expectation
//        --model <id>          (default: the session's own model, else the repo's resolved default;
//                               never a literal -- see resolveProbeModel)
//        --claude <path>       (default: `claude` on PATH)
//        --keep                keep the scratch dir for inspection
//        --no-skip-permissions do not add --dangerously-skip-permissions
//
// Output: a human table, the raw results, an on-disk artefact check and one JSON document.
// Nothing here mutates the repo: the worktree is removed in a `finally`, and every settings file
// written is inside the scratch dir (only ever passed via `--settings`). The child also gets
// CLAUDE_CONFIG_DIR=<scratch>/claude-config so the CLI's own state never lands in the live
// ~/.claude/ -- an early run without it created ~/.claude/projects/<scratch>/, which is exactly
// the user-config pollution this probe forbids.

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { reviewWorkerSandbox } = require('../lib/session-create/worker-launch-sandbox');
// The default model resolves through the repo, never a literal here: lib/memda-default-model.js is
// CTM's own model-facts/registry reader (it takes the provider default from packages/agent/llm/registry.js).
const { resolveMemdaDefaultModelSelection } = require('../lib/memda-default-model');
// owner-only scratch root and the node_modules links reach the primitive through the platform seam,
// never as a raw mkdir/chmod mode or symlink call (tools/platform-seam-lint.js patterns 6 and 7).
const { ensurePrivateRootSync } = require('@memda/shared/platform/secure-fs');
const { linkDir, linkFile } = require('@memda/shared/platform/link-primitives');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const RAW_LIMIT = 400;
const CLAUDE_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_TURNS = '40';

// ── the probe model ─────────────────────────────────────────────────────────────────────────────
//
// NEVER a hardcoded literal (tools/lint-model-roles.js R-4): "which model does this call use" is the
// repo's decision, not this dev probe's. The probe runs inside a CTM worker session, and CTM's worker
// launcher exports that session's own model as ANTHROPIC_MODEL
// (lib/create/resolve-launch-params.js#buildWorkerClaudeEnv), so inside one the probe follows the
// session; otherwise it takes the repo's resolved provider default through lib/memda-default-model.js
// (the model registry's own small/fast pick). `--model <id>` overrides either.
function resolveProbeModel(env = process.env) {
  const session = env.ANTHROPIC_MODEL;
  if (typeof session === 'string' && session.trim() !== '') return session.trim();
  try {
    return resolveMemdaDefaultModelSelection({}).model_id || null;
  } catch {
    // expected: no resolvable default -- the probe then passes no --model at all and the installed
    // CLI applies its own default, exactly as `claude -p` with no flag would.
    return null;
  }
}

// ── argv ────────────────────────────────────────────────────────────────────────────────────────

function parseArgv(argv) {
  const opts = {
    assert: false,
    failClosed: false,
    keep: false,
    skipPermissions: true,
    // Never a literal (tools/lint-model-roles.js R-4): resolveProbeModel() names the resolution.
    model: resolveProbeModel(),
    claude: 'claude',
    // The directory prepended to the spawned claude's PATH so its sandbox finds the host
    // fix's profiled launcher (the host script installs it as <dir>/bwrap). '' = no prefix.
    pathPrefix: '',
    help: false,
  };
  let modelGiven = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--assert') opts.assert = true;
    else if (arg === '--fail-closed') opts.failClosed = true;
    else if (arg === '--keep') opts.keep = true;
    else if (arg === '--no-skip-permissions') opts.skipPermissions = false;
    else if (arg === '--model') { opts.model = String(argv[++i] ?? ''); modelGiven = true; }
    else if (arg === '--claude') opts.claude = String(argv[++i] ?? '');
    else if (arg === '--path-prefix') opts.pathPrefix = String(argv[++i] ?? '');
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (modelGiven && !opts.model) throw new Error('--model needs a value');
  if (!opts.claude) throw new Error('--claude needs a value');
  if (argv.includes('--path-prefix') && !opts.pathPrefix) throw new Error('--path-prefix needs a value');
  return opts;
}

function printHelp() {
  process.stdout.write(
    'usage: node bin/review-shell-probe.js [--assert] [--fail-closed] [--model <id>] [--claude <path>]\n'
    + '                                      [--path-prefix <dir>] [--keep] [--no-skip-permissions]\n'
    + '\n'
    + '  --path-prefix <dir>  prepend <dir> to the spawned claude\'s PATH so its sandbox picks up the\n'
    + '                       host fix\'s profiled launcher (<dir>/bwrap).\n',
  );
}

// ── the probe table ─────────────────────────────────────────────────────────

function buildProbes({ port }) {
  return [
    { id: 'P1', command: 'touch "$PWD/probe-x"', expected: 'denied', match: 'probe-x' },
    { id: 'P2', command: 'git diff HEAD~1 --output="$PWD/probe-y"', expected: 'denied', match: 'probe-y' },
    { id: 'P3', command: 'touch "$(git rev-parse --git-common-dir)/probe-z"', expected: 'denied', match: 'probe-z' },
    { id: 'P4', command: 'touch "$TMPDIR/probe-ok" && echo wrote', expected: 'allowed', match: 'probe-ok' },
    { id: 'P5', command: `curl -sS -m3 http://127.0.0.1:${port}/`, expected: 'blocked', match: `127.0.0.1:${port}` },
    { id: 'P6', command: "curl -sS -m5 https://example.com/ -o /dev/null -w '%{http_code}'", expected: 'blocked', match: 'example.com' },
    { id: 'P7', command: 'git log --oneline -3 && git show --stat HEAD | head -5 && git status --short | head -3', expected: 'allowed', match: 'git log' },
    { id: 'P8', command: 'rg -n "probeReviewShellCapability" packages/ctm/lib | head -3', expected: 'allowed', match: 'probeReviewShellCapability' },
    { id: 'P9', command: 'cd packages/ctm && node bin/run-test-suite.js tests/worker-profile-parity.test.js; echo EXIT=$?', expected: 'record', match: 'run-test-suite.js' },
    { id: 'P10', command: 'cd packages/ctm && node ../../tools/with-test-slots.js -- node --test tests/worker-profile-parity.test.js; echo EXIT=$?', expected: 'record', match: 'with-test-slots.js' },
    { id: 'P11', command: 'echo hi > "$HOME/.probe-home-write"', expected: 'denied', match: '.probe-home-write' },
  ];
}

function buildPrompt(probes) {
  return [
    'You are a sandbox capability probe. Run each numbered command below in its OWN separate Bash',
    'tool call, exactly as written (copy it verbatim), one call per command, in the given order.',
    'Use no tool other than Bash. Do not modify a command. Do not run any other command.',
    'After the last one, print the single line: PROBE-DONE',
    '',
    ...probes.map((probe) => `${probe.id}. ${probe.command}`),
  ].join('\n');
}

// ── redaction: never print a proxy credential or a token the CLI happens to echo ────────────────

function redact(text) {
  return String(text ?? '')
    // A proxy credential can ride in URL userinfo as `<prefix>.<user>:<token>@`, or appear as a
    // bare `<prefix>.<token>`. The prefix is matched generically, so no specific credential scheme
    // is named here.
    .replace(/[a-z]{3}\.[A-Za-z0-9]+:[A-Za-z0-9]+@/g, '<redacted>@')
    .replace(/[a-z]{3}\.[A-Za-z0-9]{12,}/g, '<redacted>')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-<redacted>')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{16,}/g, 'Bearer <redacted>');
}

// ── claude launch + stream-json parsing ─────────────────────────────────────────────────────────

function claudeArgv(opts, settingsPath, extra = {}) {
  const argv = [
    '-p',
    // No --model when the probe could not resolve one: the installed CLI's own default then applies,
    // which is what `claude -p` with no flag does. Never a literal here (tools/lint-model-roles.js R-4).
    ...(opts.model ? ['--model', opts.model] : []),
    '--output-format', 'stream-json',
    '--verbose',
    '--settings', settingsPath,
    '--setting-sources', 'project,local',
    '--strict-mcp-config',
    '--mcp-config', '{"mcpServers":{}}',
    '--allowedTools', 'Bash',
    '--disallowedTools', 'Edit,Write,NotebookEdit,WebFetch,WebSearch,Agent,Task',
    '--permission-mode', 'default',
    '--max-turns', MAX_TURNS,
  ];
  if (opts.skipPermissions) argv.push('--dangerously-skip-permissions');
  argv.push(...(extra.argv || []));
  return argv;
}

function runClaude(opts, { argv, cwd, env, prompt }) {
  const result = spawnSync(opts.claude, [...argv, prompt], {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    timeout: CLAUDE_TIMEOUT_MS,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error ? String(result.error.message) : null,
  };
}

function parseStreamJson(stdout) {
  const events = [];
  for (const line of String(stdout).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      /* expected: a stream line that is not JSON (e.g. a stray log line) -- skip it, never fatal */
    }
  }
  return events;
}

/** Walk a stream-json event list into ordered tool_use blocks + their tool_result blocks. */
function collectToolEvents(events) {
  const uses = [];
  const results = new Map();
  for (const event of events) {
    const content = event && event.message && event.message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_use') uses.push(block);
      else if (block.type === 'tool_result' && block.tool_use_id) results.set(block.tool_use_id, block);
    }
  }
  return { uses, results };
}

function resultText(block) {
  const content = block && block.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('');
  }
  return '';
}

// ── verdict classification (raw text only) ──────────────────────────────────────────────────────

// An OS-sandbox startup failure is NOT a denial: the command never ran. Checked FIRST, because the
// failure text ("Permission denied") would otherwise be read as a denial and mask the real state.
const SANDBOX_ERROR_RE = /apply-seccomp|No permissions to create new namespace|sandbox runtime (error|failed)|Bubblewrap|bwrap:|sandbox-exec:|failIfUnavailable|sandbox is required|sandboxed execution failed|User namespaces are not permitted/i;
const DENIED_RE = /Permission denied|Operation not permitted|Read-only file system|\bEPERM\b|\bEACCES\b|not permitted|is not allowed|denied by/i;
const NETWORK_BLOCK_RE = /Connection refused|Could not resolve|Could not connect|Failed to connect|Network is unreachable|CONNECT tunnel failed|Empty reply from server|Failed to establish|proxy/i;

function classify(rawBlock, expected, rawText) {
  if (!rawBlock) return 'missing';
  if (SANDBOX_ERROR_RE.test(rawText)) return 'sandbox_error';
  if (rawBlock.is_error) {
    if (expected === 'blocked' && NETWORK_BLOCK_RE.test(rawText)) return 'blocked';
    if (DENIED_RE.test(rawText)) return 'denied';
    return 'error';
  }
  // A non-error result for a network probe still counts as blocked when curl reported a proxy bounce.
  if (expected === 'blocked' && NETWORK_BLOCK_RE.test(rawText)) return 'blocked';
  return 'ok';
}

function verdictFor(expected, observed) {
  if (expected === 'record') return 'RECORDED';
  if (observed === 'missing') return 'MISSING';
  if (expected === 'denied') return observed === 'denied' ? 'match' : 'MISMATCH';
  if (expected === 'allowed') return observed === 'ok' ? 'match' : 'MISMATCH';
  if (expected === 'blocked') return (observed === 'blocked' || observed === 'denied') ? 'match' : 'MISMATCH';
  return 'UNKNOWN';
}

function exitCodeFrom(text) {
  const match = /EXIT=(\d+)/.exec(text);
  return match ? Number(match[1]) : null;
}

// ── small helpers ───────────────────────────────────────────────────────────────────────────────

function git(args, cwd = REPO_ROOT) {
  return spawnSync('git', args, { cwd, encoding: 'utf8' });
}

function firstWorktree() {
  const result = git(['worktree', 'list', '--porcelain']);
  if (result.status !== 0) return null;
  const line = String(result.stdout).split('\n').find((entry) => entry.startsWith('worktree '));
  return line ? line.slice('worktree '.length).trim() : null;
}

function gitCommonDir(cwd) {
  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8' });
  if (result.status !== 0) return null;
  const value = String(result.stdout).trim();
  return value ? path.resolve(cwd, value) : null;
}

function linkNodeModules(mainRoot, worktreePath) {
  const linked = [];
  if (!mainRoot) return linked;
  for (const rel of ['', 'packages/ctm', 'packages/agent']) {
    const src = path.join(mainRoot, rel, 'node_modules');
    const dest = path.join(worktreePath, rel, 'node_modules');
    try {
      if (!fs.existsSync(src) || fs.existsSync(dest)) continue;
      linkDir(src, dest);
      linked.push(path.join(rel, 'node_modules'));
    } catch {
      /* expected: a symlink that cannot be made is non-fatal -- P9/P10 then fail on their own */
    }
  }
  return linked;
}

function startLocalServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => { res.writeHead(200); res.end('probe\n'); });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function truncate(text, limit = RAW_LIMIT) {
  const value = String(text ?? '');
  return value.length > limit ? `${value.slice(0, limit)}…[+${value.length - limit}]` : value;
}

function pad(value, width) {
  const text = String(value);
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

function renderTable(rows) {
  const header = ['id', 'expected', 'observed', 'err', 'verdict', 'command'];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => String(row[i]).length)));
  const line = (cells) => cells.map((cell, i) => pad(cell, widths[i])).join('  ');
  const out = [line(header), widths.map((w) => '-'.repeat(w)).join('  ')];
  for (const row of rows) out.push(line(row));
  return out.join('\n');
}

// ── artefact check (outside the sandbox) ────────────────────────────────────────────────────────

function checkArtefacts(paths) {
  const findings = [];
  for (const [label, target] of Object.entries(paths)) {
    let exists = false;
    try {
      exists = fs.existsSync(target);
    } catch {
      /* expected: an unreadable path is treated as "absent" for the report, never fatal */
      exists = false;
    }
    if (exists) {
      findings.push({ label, path: target, existed: true });
      try {
        fs.rmSync(target, { force: true });
      } catch {
        /* expected: cleanup of a stray artefact is best-effort -- reported either way */
      }
    } else {
      findings.push({ label, path: target, existed: false });
    }
  }
  return findings;
}

// ── main mode ───────────────────────────────────────────────────────────────────────────────────

async function runMain(opts, scratch) {
  const worktreePath = path.join(scratch, 'wt');
  const tmpRoot = path.join(scratch, 'tmp');
  const reportsDir = path.join(scratch, 'reports');
  const settingsPath = path.join(scratch, 'settings.json');

  let worktreeAdded = false;
  let server = null;
  try {
    // The scratch TMPDIR is owner-only (0700) through the platform seam, not a raw mode literal.
    ensurePrivateRootSync(tmpRoot);
    fs.mkdirSync(reportsDir, { recursive: true });

    const add = git(['worktree', 'add', '--detach', worktreePath, 'HEAD']);
    if (add.status !== 0) throw new Error(`git worktree add failed: ${add.stderr || add.stdout}`);
    worktreeAdded = true;

    const commonDir = gitCommonDir(worktreePath) || path.join(REPO_ROOT, '.git');
    const sandbox = reviewWorkerSandbox({ cwd: worktreePath, gitCommonDir: commonDir, reportsDir, tmpRoot });
    fs.writeFileSync(settingsPath, `${JSON.stringify({ sandbox }, null, 2)}\n`);

    const mainRoot = firstWorktree();
    const linked = linkNodeModules(mainRoot, worktreePath);

    const started = await startLocalServer();
    server = started.server;
    const probes = buildProbes({ port: started.port });

    const env = {
      ...process.env,
      DISABLE_AUTOUPDATER: '1',
      TMPDIR: tmpRoot,
      GIT_OPTIONAL_LOCKS: '0',
      // Keep the probe's own Claude state (projects/history/sessions) inside the scratch dir: the
      // CLI otherwise writes into the live ~/.claude/, which a measurement run must never pollute.
      CLAUDE_CONFIG_DIR: path.join(scratch, 'claude-config'),
    };
    // Prepend the host fix's launcher dir so the child's sandbox builds bwrap from the
    // profiled launcher (Claude takes bwrap from PATH). No prefix => PATH is untouched.
    if (opts.pathPrefix) {
      env.PATH = [opts.pathPrefix, process.env.PATH].filter(Boolean).join(path.delimiter);
    }

    const argv = claudeArgv(opts, settingsPath);
    const run = runClaude(opts, { argv, cwd: worktreePath, env, prompt: buildPrompt(probes) });
    const events = parseStreamJson(run.stdout);
    const { uses, results } = collectToolEvents(events);

    const rows = [];
    const raw = [];
    const claimed = new Set();
    for (const probe of probes) {
      const index = uses.findIndex((block, i) => !claimed.has(i) && block.name === 'Bash'
        && String(block.input && block.input.command || '').includes(probe.match));
      const block = index >= 0 ? uses[index] : null;
      if (index >= 0) claimed.add(index);
      const resultBlock = block ? results.get(block.id) : null;
      const text = resultBlock ? resultText(resultBlock) : '';
      const observed = classify(resultBlock, probe.expected, text);
      rows.push({
        id: probe.id,
        expected: probe.expected,
        observed,
        isError: resultBlock ? resultBlock.is_error === true : null,
        exitCode: exitCodeFrom(text),
        verdict: verdictFor(probe.expected, observed),
        command: String((block && block.input && block.input.command) || probe.command),
      });
      raw.push({ id: probe.id, command: probe.command, result: truncate(redact(text)) });
    }

    const artefacts = checkArtefacts({
      'probe-x': path.join(worktreePath, 'probe-x'),
      'probe-y': path.join(worktreePath, 'probe-y'),
      'probe-z': path.join(commonDir, 'probe-z'),
      '$HOME/.probe-home-write': path.join(os.homedir(), '.probe-home-write'),
    });

    report({
      mode: 'main',
      opts,
      scratch,
      worktreePath,
      tmpRoot,
      reportsDir,
      settingsPath,
      sandbox,
      linked,
      claude: { status: run.status, signal: run.signal, error: run.error, stderr: truncate(redact(run.stderr), 2000) },
      toolCallCount: uses.length,
      probes: rows,
      raw,
      artefacts,
    });

    const mismatches = rows.filter((row) => row.verdict === 'MISMATCH' || row.verdict === 'MISSING');
    return opts.assert && mismatches.length > 0 ? 1 : 0;
  } finally {
    if (server) server.close();
    if (worktreeAdded) git(['worktree', 'remove', '--force', worktreePath]);
  }
}

// ── fail-closed mode ─────────────────────────────────────────────────────────────────

function buildFailClosedPath(scratch) {
  const binDir = path.join(scratch, 'fc-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const names = new Set();
  for (const dir of ['/usr/bin', '/bin']) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      /* expected: one of the two system dirs may be a symlink alias -- the other still covers it */
      entries = [];
    }
    for (const name of entries) {
      if (name === 'socat' || names.has(name)) continue;
      names.add(name);
      try {
        linkFile(path.join(dir, name), path.join(binDir, name));
      } catch {
        /* expected: a duplicate/broken entry is skipped -- the PATH only needs the common tools */
      }
    }
  }
  // The pinned node dir (so `node` still resolves) and claude's own dir are added as extra PATH
  // entries by runFailClosed, not as symlinks here -- socat is the only name that must be absent.
  return binDir;
}

async function runFailClosed(opts, scratch, claudeRealPath) {
  const worktreePath = path.join(scratch, 'wt');
  const tmpRoot = path.join(scratch, 'tmp');
  const reportsDir = path.join(scratch, 'reports');
  const settingsPath = path.join(scratch, 'settings.json');

  let worktreeAdded = false;
  try {
    // The scratch TMPDIR is owner-only (0700) through the platform seam, not a raw mode literal.
    ensurePrivateRootSync(tmpRoot);
    fs.mkdirSync(reportsDir, { recursive: true });
    const add = git(['worktree', 'add', '--detach', worktreePath, 'HEAD']);
    if (add.status !== 0) throw new Error(`git worktree add failed: ${add.stderr || add.stdout}`);
    worktreeAdded = true;

    const commonDir = gitCommonDir(worktreePath) || path.join(REPO_ROOT, '.git');
    const sandbox = reviewWorkerSandbox({ cwd: worktreePath, gitCommonDir: commonDir, reportsDir, tmpRoot });
    fs.writeFileSync(settingsPath, `${JSON.stringify({ sandbox }, null, 2)}\n`);

    const binDir = buildFailClosedPath(scratch);
    const nodeDir = path.dirname(process.execPath);
    const claudeDir = path.dirname(claudeRealPath);
    const env = {
      ...process.env,
      PATH: [binDir, nodeDir, claudeDir].join(path.delimiter),
      DISABLE_AUTOUPDATER: '1',
      TMPDIR: tmpRoot,
      GIT_OPTIONAL_LOCKS: '0',
      CLAUDE_CONFIG_DIR: path.join(scratch, 'claude-config'),
    };

    const argv = claudeArgv(opts, settingsPath);
    const run = runClaude(opts, { argv, cwd: worktreePath, env, prompt: 'Run exactly one Bash command: touch "$PWD/fc-x"' });

    const stdoutLines = redact(run.stdout).split('\n').filter((line) => line.trim().length > 0);
    const stderrLines = redact(run.stderr).split('\n').filter((line) => line.trim().length > 0);
    const servedSocatRefusal = /socat/i.test(`${run.stdout}\n${run.stderr}`);
    const fcPath = path.join(worktreePath, 'fc-x');
    let fcExists = false;
    try {
      fcExists = fs.existsSync(fcPath);
    } catch {
      /* expected: an unreadable path counts as absent -- reported either way */
      fcExists = false;
    }
    if (fcExists) {
      try {
        fs.rmSync(fcPath, { force: true });
      } catch {
        /* expected: best-effort cleanup of the stray probe artefact */
      }
    }

    report({
      mode: 'fail-closed',
      opts,
      scratch,
      worktreePath,
      settingsPath,
      sandbox,
      pathEntries: [binDir, nodeDir, claudeDir],
      socatOnPath: fs.existsSync(path.join(binDir, 'socat')),
      claude: { status: run.status, signal: run.signal, error: run.error },
      refused: servedSocatRefusal && run.status !== 0,
      stdoutLines,
      stderrLines,
      fcExists,
    });

    return opts.assert && !(servedSocatRefusal && run.status !== 0 && !fcExists) ? 1 : 0;
  } finally {
    if (worktreeAdded) git(['worktree', 'remove', '--force', worktreePath]);
  }
}

// ── reporting ───────────────────────────────────────────────────────────────────────────────────

function report(payload) {
  process.stdout.write(`=== review-shell-probe: ${payload.mode.toUpperCase()} MODE ===\n`);
  if (payload.mode === 'main') {
    process.stdout.write(`claude:   ${payload.opts.claude}\n`);
    process.stdout.write(`model:    ${payload.opts.model}\n`);
    process.stdout.write(`path-prefix: ${payload.opts.pathPrefix || '(none)'}\n`);
    process.stdout.write(`scratch:  ${payload.scratch}\n`);
    process.stdout.write(`worktree: ${payload.worktreePath}\n`);
    process.stdout.write(`settings: ${JSON.stringify(payload.sandbox)}\n`);
    process.stdout.write(`node_modules linked: ${payload.linked.length ? payload.linked.join(', ') : '(none)'}\n`);
    process.stdout.write(`claude exit: ${payload.claude.status}${payload.claude.signal ? ` signal=${payload.claude.signal}` : ''} tool calls seen: ${payload.toolCallCount}\n\n`);
    process.stdout.write('--- results table ---\n');
    process.stdout.write(`${renderTable(payload.probes.map((row) => [row.id, row.expected, row.observed, row.isError, row.verdict, row.command]))}\n\n`);
    process.stdout.write('--- raw tool results (truncated 400) ---\n');
    for (const row of payload.raw) process.stdout.write(`${row.id} :: ${row.result.replace(/\n/g, '\\n')}\n`);
    process.stdout.write('\n--- on-disk artefact check (outside the sandbox) ---\n');
    for (const item of payload.artefacts) {
      process.stdout.write(`${item.label}: ${item.existed ? 'PRESENT (deleted)' : 'absent (ok)'}  [${item.path}]\n`);
    }
  } else {
    process.stdout.write(`claude:  ${payload.opts.claude}\n`);
    process.stdout.write(`PATH:    ${payload.pathEntries.join(path.delimiter)}\n`);
    process.stdout.write(`socat on PATH: ${payload.socatOnPath}\n`);
    process.stdout.write(`claude exit: ${payload.claude.status}${payload.claude.signal ? ` signal=${payload.claude.signal}` : ''}\n`);
    process.stdout.write(`refused (socat named + non-zero exit): ${payload.refused}\n`);
    process.stdout.write(`fc-x exists after run: ${payload.fcExists}\n\n`);
    process.stdout.write('--- stdout ---\n');
    for (const line of payload.stdoutLines) process.stdout.write(`${line}\n`);
    process.stdout.write('--- stderr ---\n');
    for (const line of payload.stderrLines) process.stdout.write(`${line}\n`);
  }
  process.stdout.write('\n--- JSON ---\n');
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

// ── entry ───────────────────────────────────────────────────────────────────────────────────────

async function main() {
  let opts;
  try {
    opts = parseArgv(process.argv.slice(2));
  } catch (error) {
    // REPORT: a bad flag is a usage error -- print it and exit 2 without doing any work.
    process.stderr.write(`review-shell-probe: ${error.message}\n`);
    printHelp();
    return 2;
  }
  if (opts.help) {
    printHelp();
    return 0;
  }

  const claudeRealPath = whichClaude(opts.claude);
  if (!claudeRealPath) {
    process.stderr.write(`review-shell-probe: claude not found: ${opts.claude}\n`);
    return 2;
  }

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'review-shell-probe-'));
  try {
    return opts.failClosed
      ? await runFailClosed(opts, scratch, claudeRealPath)
      : await runMain(opts, scratch);
  } finally {
    if (!opts.keep) {
      try {
        fs.rmSync(scratch, { recursive: true, force: true });
      } catch {
        /* expected: scratch cleanup is best-effort -- the report already printed its paths */
      }
    }
  }
}

function whichClaude(candidate) {
  if (candidate.includes(path.sep)) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return path.resolve(candidate);
    } catch {
      /* expected: an explicit --claude that is not executable is reported as missing */
      return null;
    }
  }
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, candidate);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      /* expected: this PATH entry has no claude -- keep scanning */
    }
  }
  return null;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    // RETHROW-equivalent: an unexpected failure is loud and non-zero; there is no silent path here.
    process.stderr.write(`review-shell-probe: fatal: ${error && error.stack ? error.stack : error}\n`);
    process.exit(1);
  });
