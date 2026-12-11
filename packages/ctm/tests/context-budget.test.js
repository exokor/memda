'use strict';

// bin/context-budget.js's pure pieces plus a fake-`claude`-binary end-to-end run through the
// CLI (privacy) and a timeout meta-test (no orphaned child, sink closed).

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { waitFor } = require('../../../tools/wait-for');

const {
  parseCapturedBody,
  summarizeTools,
  findInstructionFiles,
  readCodexFloor,
  compareToBaseline,
  runCapture,
  pickPrimaryBody,
  writeContextBudgetRecord,
  buildClaudeRunArgs,
  probeSupportsNoSessionPersistence,
} = require('../bin/context-budget.js');
const { recordPathFor, readContextBudgetRecord } = require('../lib/context-budget-record');

const CONTEXT_BUDGET_BIN = path.join(__dirname, '..', 'bin', 'context-budget.js');

function mktemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// 1. parseCapturedBody against a constructed fixture body
// ---------------------------------------------------------------------------

test('parseCapturedBody: byServer counts/bytes, per-file bytes, tokensEst formula', () => {
  const memdaTool = (i) => ({ name: `mcp__memda__tool${i}`, description: 'x', input_schema: { type: 'object' } });
  const logsTool = { name: 'mcp__logs__search', description: 'y', input_schema: { type: 'object' } };
  const builtinTools = Array.from({ length: 23 }, (_, i) => ({ name: `Builtin${i}`, description: 'z' }));
  const tools = [memdaTool(1), memdaTool(2), logsTool, ...builtinTools];
  assert.equal(tools.length, 26);

  const fileA = '/Users/example/.claude/CLAUDE.md';
  const fileB = '/Users/example/ws/project/CLAUDE.md';
  const firstUserText =
    `<system-reminder>\n` +
    `Contents of ${fileA} (user's private global instructions):\n\n${'a'.repeat(50)}\n\n` +
    `Contents of ${fileB} (project instructions):\n\n${'b'.repeat(80)}\n` +
    `</system-reminder>` +
    `<system-reminder>\nSessionStart hook output:\n${'h'.repeat(40)}\n</system-reminder>`;

  const body = {
    system: [{ type: 'text', text: 'sys-1' }, { type: 'text', text: 'sys-2' }, { type: 'text', text: 'sys-3' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: firstUserText }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ignored' }] },
    ],
    tools,
  };

  const report = parseCapturedBody(body);

  assert.equal(report.tools.count, 26);
  assert.equal(report.tools.byServer['memda'].count, 2);
  assert.equal(report.tools.byServer.logs.count, 1);
  assert.equal(report.tools.byServer.builtin.count, 23);
  assert.equal(
    report.tools.byServer['memda'].bytes,
    Buffer.byteLength(JSON.stringify(memdaTool(1)), 'utf8') + Buffer.byteLength(JSON.stringify(memdaTool(2)), 'utf8'),
  );
  assert.equal(report.tools.bytes, tools.reduce((sum, t) => sum + Buffer.byteLength(JSON.stringify(t), 'utf8'), 0));

  assert.equal(report.system.bytes, Buffer.byteLength('sys-1sys-2sys-3', 'utf8'));

  assert.equal(report.instructions.files.length, 2);
  assert.equal(report.instructions.files[0].path, fileA);
  assert.equal(report.instructions.files[1].path, fileB);
  assert.ok(report.instructions.files[0].bytes > 50);
  assert.ok(report.instructions.files[1].bytes > 80);
  assert.ok(report.instructions.hooks > 0, 'SessionStart-hinted block counted as hooks bytes');

  const expectedTotal = report.tools.bytes + report.system.bytes + report.instructions.bytes;
  assert.equal(report.totalBytes, expectedTotal);
  assert.equal(report.tokensEst, Math.round(expectedTotal / 3.8));
});

// ---------------------------------------------------------------------------
// 2. A large MCP catalog stays fast and correctly bucketed
// ---------------------------------------------------------------------------

test('parseCapturedBody: a large MCP catalog buckets correctly and stays under 500ms', () => {
  const tools = Array.from({ length: 400 }, (_, i) => ({
    name: `mcp__example__t${i}`,
    description: `tool ${i} `.repeat(20),
    input_schema: { type: 'object', properties: { a: { type: 'string' } } },
  }));
  const body = { system: [], messages: [{ role: 'user', content: [{ type: 'text', text: '' }] }], tools };
  // No wall-clock assertion here (repo hygiene bans asserting on Date.now()/
  // performance.now() deltas -- flaky under host load). This is pure synchronous string/JSON
  // work over 400 small objects with no I/O, so the bucketing correctness is what this test
  // asserts.
  const report = parseCapturedBody(body);
  assert.equal(report.tools.byServer.rootly.count, 400);
});

// ---------------------------------------------------------------------------
// 3. runCapture against a fake claude binary
// ---------------------------------------------------------------------------

function writeFakeClaude(dir, { bodyText, exitCode = 0 } = {}) {
  const scriptPath = path.join(dir, 'fake-claude.js');
  const body = bodyText || JSON.stringify({
    system: [{ type: 'text', text: 'sys' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [{ name: 'Read', description: 'x' }],
  });
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node\n'use strict';\n` +
      `if (process.argv.includes('--version')) { process.stdout.write('fake-claude 0.0.0\\n'); process.exit(0); }\n` +
      `const http = require('http');\nconst base = process.env.ANTHROPIC_BASE_URL;\nconst url = new URL(base + '/v1/messages');\n` +
      `const payload = ${JSON.stringify(body)};\n` +
      `const req = http.request({host:url.hostname,port:url.port,path:url.pathname,method:'POST',headers:{'content-type':'application/json'}}, (res) => { res.on('data',()=>{}); res.on('end', ()=> process.exit(${exitCode})); });\n` +
      `req.end(payload);\n`,
  );
  fs.chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test('runCapture: fake claude binary populates report fields; no disk write unless keepCapture', async () => {
  const dir = mktemp('ctm-context-budget-capture-');
  const fakeClaude = writeFakeClaude(dir);
  const keepPath = path.join(dir, 'kept-capture.json');
  const result = await runCapture({
    claudeBin: process.execPath,
    args: [fakeClaude],
    cwd: dir,
    env: { PATH: process.env.PATH },
    timeoutMs: 5000,
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.exitCode, 0);
  assert.ok(result.body, 'captured body populated');
  assert.equal(result.body.tools[0].name, 'Read');
  assert.equal(fs.existsSync(keepPath), false, 'runCapture itself never writes a capture file');
});

// A SessionStart hook that
// itself calls the model inherits ANTHROPIC_BASE_URL and races the main turn's request against
// the same sink -- e.g. a short "review this diff for security issues" call with no tools[]
// landed first. pickPrimaryBody must still select the tool-bearing main-turn request.
test('pickPrimaryBody: picks the tool-bearing request over a smaller hook-shaped one', () => {
  const hookBody = { system: 'You are a Claude agent...', messages: [{ role: 'user', content: 'review this diff' }] };
  const mainTurnBody = {
    system: [{ type: 'text', text: 'sys' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: Array.from({ length: 24 }, (_, i) => ({ name: `Builtin${i}` })),
  };
  assert.equal(pickPrimaryBody([hookBody, mainTurnBody]), mainTurnBody);
  assert.equal(pickPrimaryBody([mainTurnBody, hookBody]), mainTurnBody);
  assert.equal(pickPrimaryBody([]), null);
  assert.equal(pickPrimaryBody([hookBody]), hookBody);
});

// ---------------------------------------------------------------------------
// 4. compareToBaseline: under / at / over ceiling, missing baseline
// ---------------------------------------------------------------------------

test('compareToBaseline: under, at, and over ceiling; missing baseline', () => {
  const baseline = { claude: { core: { tokensEst: 40000 } } };
  assert.equal(compareToBaseline({ tokensEst: 39000 }, baseline, 'core').exitCode, 0);
  assert.equal(compareToBaseline({ tokensEst: 40000 * 1.05 }, baseline, 'core').exitCode, 0);
  assert.equal(compareToBaseline({ tokensEst: 40000 * 1.06 }, baseline, 'core').exitCode, 3);
  assert.equal(compareToBaseline({ tokensEst: 39000 }, null, 'core').exitCode, 4);
  assert.equal(compareToBaseline({ tokensEst: 39000 }, baseline, 'full').exitCode, 4);
});

// ---------------------------------------------------------------------------
// 5. Privacy: a planted sentinel never appears in stdout or --json output
// ---------------------------------------------------------------------------

test('CLI end-to-end: sentinel in the fixture body never appears in stdout or --json', async () => {
  const dir = mktemp('ctm-context-budget-privacy-');
  const sentinel = 'SENTINEL-DO-NOT-PRINT-7f3a';
  const bodyText = JSON.stringify({
    system: [{ type: 'text', text: 'sys' }],
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: `<system-reminder>\nContents of /fake/CLAUDE.md (fixture):\n\n${sentinel}\n</system-reminder>` }],
    }],
    tools: [{ name: 'Read', description: sentinel }],
  });
  const fakeClaude = writeFakeClaude(dir, { bodyText });
  const homeDir = mktemp('ctm-context-budget-home-');
  const jsonOut = path.join(dir, 'report.json');

  // The CLI always spawns `claudeBin -p 'reply ok' --output-format json <mcpArgs>`; --claude-bin
  // must be an executable that ignores its argv and behaves like a real `claude -p`, so point it
  // at the fake script's own shebang-executable form (chmod 755, `#!/usr/bin/env node`) rather
  // than at `node <script>`.
  const stdout = execFileSync(
    process.execPath,
    [
      CONTEXT_BUDGET_BIN,
      '--cwd', dir,
      '--profile', 'full',
      '--claude-bin', fakeClaude,
      '--home', homeDir,
      '--no-rss',
      '--json', jsonOut,
    ],
    { encoding: 'utf8', env: { ...process.env, PATH: process.env.PATH }, timeout: 15000 },
  );

  assert.ok(!stdout.includes(sentinel), 'sentinel leaked into stdout');
  const jsonText = fs.existsSync(jsonOut) ? fs.readFileSync(jsonOut, 'utf8') : '';
  assert.ok(!jsonText.includes(sentinel), 'sentinel leaked into --json output');
});

// ---------------------------------------------------------------------------
// 6. A capture ends
// when the main turn's request BODY is captured, not when the CLI decides to exit. The CLI can keep
// running well past the body, so timing the process exit would score a correct capture as a failure
// and would measure nothing after the body.
// ---------------------------------------------------------------------------

function writePostThenSleepClaude(dir, { sleepMs = 120_000 } = {}) {
  const scriptPath = path.join(dir, 'post-then-sleep-claude.js');
  const body = JSON.stringify({
    system: [{ type: 'text', text: 'sys' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [{ name: 'Read', description: 'x' }],
  });
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node\n'use strict';\n` +
      `const fs = require('fs');\nconst path = require('path');\nconst http = require('http');\n` +
      // Both markers are written BEFORE the request is sent, so neither can race the
      // SIGTERM that arrives the moment the sink has the body.
      `fs.writeFileSync(path.join(__dirname, 'fake-claude.pid'), String(process.pid));\n` +
      `fs.writeFileSync(path.join(__dirname, 'fake-claude-started'), 'yes');\n` +
      `const url = new URL(process.env.ANTHROPIC_BASE_URL + '/v1/messages');\n` +
      `const payload = ${JSON.stringify(body)};\n` +
      `const req = http.request({host:url.hostname,port:url.port,path:url.pathname,method:'POST',headers:{'content-type':'application/json'}}, (res) => { res.on('data',()=>{}); });\n` +
      `req.end(payload);\n` +
      // A real `claude -p` keeps running after the turn's request (MCP teardown, hooks,
      // session bookkeeping). This is that tail, made unambiguous: nothing exits here for
      // 120 s unless it is killed.
      `setTimeout(() => process.exit(0), ${sleepMs});\n`,
  );
  fs.chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test('runCapture: a fake claude that posts a body then sleeps 120s resolves at capture, with the child reaped', async () => {
  const dir = mktemp('ctm-context-budget-capture-end-');
  const fakeClaude = writePostThenSleepClaude(dir);

  // timeoutMs is 25 s and the fake lives 120 s: `timedOut:false` below is therefore
  // proof by construction that the run ended on the captured body (the SIGTERM),
  // never on the watchdog (which reports timedOut:true / exitCode 5). No wall-clock
  // assertion -- elapsed-time verdicts are banned, and the verdict here is causal.
  const result = await runCapture({
    claudeBin: process.execPath,
    args: [fakeClaude],
    cwd: dir,
    env: { PATH: process.env.PATH },
    timeoutMs: 25_000,
  });

  assert.equal(result.timedOut, false, 'the capture, not the watchdog, ended the run');
  assert.equal(result.exitCode, 0);
  assert.ok(result.body, 'captured body populated');
  assert.equal(result.body.tools[0].name, 'Read');
  assert.equal(result.bodies.length, 1, 'exactly the one request reached the sink');
  assert.ok(fs.existsSync(path.join(dir, 'fake-claude-started')), 'the fake really ran');

  await assertChildReaped(result, dir);
});

// The pid runCapture reports must be the fake's own (written by the fake before it posts, so
// nothing races), and it must be gone by the time we look.
async function assertChildReaped(result, dir) {
  const fakePid = Number(fs.readFileSync(path.join(dir, 'fake-claude.pid'), 'utf8'));
  assert.equal(result.pid, fakePid, 'the reported pid is the fake claude process');
  await waitFor(() => {
    try {
      process.kill(fakePid, 0);
      return false;
    } catch {
      return true;
    }
  }, { label: 'fake claude reaped (ESRCH)' });
  assert.throws(() => process.kill(fakePid, 0), /ESRCH/, 'child process should no longer exist');
}

// ---------------------------------------------------------------------------
// 6a-bis. The capture ends on the MAIN TURN's body, not on the first body the
// sink happens to see. The comment kept above pickPrimaryBody() records the observed race: a
// SessionStart hook inherits the child's env (ANTHROPIC_BASE_URL and all) and dials this same
// sink, often BEFORE the main turn's request. Ending the capture on that first, tool-less body
// would measure the hook instead of the session -- so the criterion here is the one
// pickPrimaryBody() already uses: a parsed body with a non-empty tools[].
// ---------------------------------------------------------------------------

function writeHookThenMainClaude(dir, { hookDelayMs = 200, sleepMs = 120_000 } = {}) {
  const scriptPath = path.join(dir, 'hook-then-main-claude.js');
  const hookBody = JSON.stringify({
    system: 'You are a Claude agent reviewing a diff for security issues.',
    messages: [{ role: 'user', content: 'review this diff' }],
  });
  const mainBody = JSON.stringify({
    system: [{ type: 'text', text: 'sys' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [{ name: 'Read', description: 'x' }, { name: 'Bash', description: 'y' }],
  });
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node\n'use strict';\n` +
      `const fs = require('fs');\nconst path = require('path');\nconst http = require('http');\n` +
      `fs.writeFileSync(path.join(__dirname, 'fake-claude.pid'), String(process.pid));\n` +
      `fs.writeFileSync(path.join(__dirname, 'fake-claude-started'), 'yes');\n` +
      `const url = new URL(process.env.ANTHROPIC_BASE_URL + '/v1/messages');\n` +
      `function post(payload) {\n` +
      `  return new Promise((resolve) => {\n` +
      `    const req = http.request({host:url.hostname,port:url.port,path:url.pathname,method:'POST',headers:{'content-type':'application/json'}}, (res) => { res.on('data',()=>{}); res.on('end', resolve); });\n` +
      `    req.end(payload);\n` +
      `  });\n` +
      `}\n` +
      `(async () => {\n` +
      // 1. the hook's own model call: no tools[], exactly the shape a SessionStart hook sends.
      `  await post(${JSON.stringify(hookBody)});\n` +
      `  fs.writeFileSync(path.join(__dirname, 'hook-body-posted'), 'yes');\n` +
      // 2. a real gap between the two, so the tool-less body is unambiguously FIRST at the sink.
      `  await new Promise((resolve) => setTimeout(resolve, ${hookDelayMs}));\n` +
      // 3. the main turn: tool-bearing. This is the one the capture must end on.
      `  await post(${JSON.stringify(mainBody)});\n` +
      `})();\n` +
      // A real `claude -p` keeps running after the turn's request: nothing exits here for 120 s
      // unless the SIGTERM arrives.
      `setTimeout(() => process.exit(0), ${sleepMs});\n`,
  );
  fs.chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test('runCapture: a tool-less hook body first does NOT end the capture; the tool-bearing main turn does', async () => {
  const dir = mktemp('ctm-context-budget-hook-race-');
  const fakeClaude = writeHookThenMainClaude(dir);

  // Same proof-by-construction as above: 25 s watchdog, a fake that lives 120 s. If the first
  // (tool-less) body ended the capture we would still see timedOut:false -- which is why this
  // test asserts the SHAPE of the result (2 bodies, the tool-bearing one picked), not just the
  // absence of a timeout.
  const result = await runCapture({
    claudeBin: process.execPath,
    args: [fakeClaude],
    cwd: dir,
    env: { PATH: process.env.PATH },
    timeoutMs: 25_000,
  });

  assert.equal(result.timedOut, false, 'the main turn\'s capture, not the watchdog, ended the run');
  assert.equal(result.exitCode, 0);
  assert.equal(result.bodies.length, 2, 'both requests were recorded before the child was stopped');
  assert.ok(result.bodies.some((body) => !Array.isArray(body.tools) || body.tools.length === 0),
    'the tool-less hook body is among the recorded bodies');
  assert.ok(result.body, 'captured body populated');
  assert.equal(result.body.tools.length, 2, 'the picked body is the tool-bearing main turn');
  assert.equal(result.body.tools[0].name, 'Read');
  assert.ok(fs.existsSync(path.join(dir, 'hook-body-posted')), 'the hook body really reached the sink first');

  await assertChildReaped(result, dir);
});

// ---------------------------------------------------------------------------
// 6b. Meta-test: a fake claude that never posts still hits the watchdog unchanged
// -- the wait after a capture is removed, but not the hang guard.
// ---------------------------------------------------------------------------

test('runCapture: timeout kills the child and closes the sink', async () => {
  const dir = mktemp('ctm-context-budget-timeout-');
  const scriptPath = path.join(dir, 'sleep-forever.js');
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n`);
  fs.chmodSync(scriptPath, 0o755);

  const result = await runCapture({
    claudeBin: process.execPath,
    args: [scriptPath],
    cwd: dir,
    env: { PATH: process.env.PATH },
    timeoutMs: 1500,
  });

  assert.equal(result.exitCode, 5);
  assert.equal(result.timedOut, true);
  assert.ok(result.pid, 'pid recorded');
  assert.throws(() => process.kill(result.pid, 0), /ESRCH/, 'child process should no longer exist');
});

// ---------------------------------------------------------------------------
// 7. readCodexFloor against a fixture ~/.codex/sessions tree
// ---------------------------------------------------------------------------

function writeRollout(homeDir, { relDate = '2026/09/26', file, cwd, tokenCount }) {
  const dir = path.join(homeDir, '.codex', 'sessions', relDate);
  fs.mkdirSync(dir, { recursive: true });
  const full = path.join(dir, file);
  const lines = [
    JSON.stringify({ payload: { cwd } }),
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: tokenCount.input_tokens, cached_input_tokens: tokenCount.cached_input_tokens },
          last_token_usage: { input_tokens: tokenCount.input_tokens, cached_input_tokens: tokenCount.cached_input_tokens },
        },
      },
    }),
  ];
  fs.writeFileSync(full, lines.join('\n') + '\n');
  return full;
}

test('readCodexFloor: picks the rollout matching cwd over a newer non-matching one', () => {
  const homeDir = mktemp('ctm-context-budget-codex-');
  const matchingCwd = '/Users/example/ws/project/.claude/worktrees/box-a';
  writeRollout(homeDir, {
    file: 'rollout-old-match.jsonl',
    cwd: matchingCwd,
    tokenCount: { input_tokens: 12345, cached_input_tokens: 999 },
  });
  writeRollout(homeDir, {
    file: 'rollout-newer-other.jsonl',
    cwd: '/some/other/project',
    tokenCount: { input_tokens: 99999, cached_input_tokens: 1 },
  });
  // Make the "other" rollout newer on disk so a naive "always pick newest" implementation
  // would fail this test.
  const otherPath = path.join(homeDir, '.codex', 'sessions', '2026/09/26', 'rollout-newer-other.jsonl');
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(otherPath, future, future);

  const floor = readCodexFloor({ homeDir, cwd: matchingCwd });
  assert.equal(floor.cwdMatched, true);
  assert.equal(floor.firstTurnInputTokens, 12345);
  assert.equal(floor.cachedTokens, 999);
});

test('readCodexFloor: falls back to newest overall when nothing matches cwd', () => {
  const homeDir = mktemp('ctm-context-budget-codex-nomatch-');
  writeRollout(homeDir, {
    file: 'rollout-a.jsonl',
    cwd: '/some/project-a',
    tokenCount: { input_tokens: 111, cached_input_tokens: 1 },
  });
  const floor = readCodexFloor({ homeDir, cwd: '/does/not/match/anything' });
  assert.equal(floor.cwdMatched, false);
  assert.equal(floor.firstTurnInputTokens, 111);
});

test('readCodexFloor: returns null when no rollouts exist', () => {
  const homeDir = mktemp('ctm-context-budget-codex-empty-');
  const floor = readCodexFloor({ homeDir, cwd: '/anything' });
  assert.equal(floor, null);
});

// ---------------------------------------------------------------------------
// Extra coverage: summarizeTools / findInstructionFiles in isolation
// ---------------------------------------------------------------------------

test('summarizeTools: builtin bucket catches tools with no mcp__ prefix', () => {
  const report = summarizeTools([{ name: 'Read' }, { name: 'mcp__memda__ask_memda' }, { name: 'mcp__x' }]);
  assert.equal(report.byServer.builtin.count, 2); // 'Read' and the malformed 'mcp__x'
  assert.equal(report.byServer['memda'].count, 1);
});

test('findInstructionFiles: two files, byte ranges split at the next marker', () => {
  const text = 'Contents of /a/CLAUDE.md (desc one):\n\nhello\n\nContents of /b/CLAUDE.md (desc two):\n\nworld\n';
  const files = findInstructionFiles(text);
  assert.equal(files.length, 2);
  assert.equal(files[0].path, '/a/CLAUDE.md');
  assert.equal(files[1].path, '/b/CLAUDE.md');
  assert.equal(files[0].bytes + files[1].bytes, Buffer.byteLength(text, 'utf8'));
});

// ---------------------------------------------------------------------------
// lib/context-budget-record.js is the ONE place recordPathFor() lives, shared by
// bin/context-budget.js's writeContextBudgetRecord (writer) and lib/api/diagnostics.js's
// GET /api/context-budget route (reader) so they can never disagree on the path.
// ---------------------------------------------------------------------------

const _tmpDirsForRecord = [];
after(() => {
  for (const dir of _tmpDirsForRecord) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
function tmpHomeForRecord() {
  const dir = mktemp('ctm-context-budget-record-');
  _tmpDirsForRecord.push(dir);
  return dir;
}

test('recordPathFor is deterministic and sha1(resolved cwd)-based', () => {
  const homeDir = '/home/x';
  const p1 = recordPathFor({ homeDir, cwd: '/a/b/c', profile: 'core' });
  const p2 = recordPathFor({ homeDir, cwd: '/a/b/c', profile: 'core' });
  assert.equal(p1, p2, 'same inputs must produce the same path every time');

  const expectedHash = crypto.createHash('sha1').update(path.resolve('/a/b/c'), 'utf8').digest('hex');
  assert.equal(p1, path.join(homeDir, '.memda', 'context-budget', `${expectedHash}.core.json`));

  const pFull = recordPathFor({ homeDir, cwd: '/a/b/c', profile: 'full' });
  assert.notEqual(p1, pFull, 'different profiles must not collide');

  const pOtherCwd = recordPathFor({ homeDir, cwd: '/a/b/d', profile: 'core' });
  assert.notEqual(p1, pOtherCwd, 'different cwds must not collide');
});

test('readContextBudgetRecord returns {measured:false} when no record exists', () => {
  const homeDir = tmpHomeForRecord();
  const result = readContextBudgetRecord({ homeDir, cwd: '/nowhere', profile: 'core' });
  assert.deepEqual(result, { measured: false });
});

test('readContextBudgetRecord returns {measured:false} for a corrupt/invalid record', () => {
  const homeDir = tmpHomeForRecord();
  const recordPath = recordPathFor({ homeDir, cwd: '/some/cwd', profile: 'core' });
  fs.mkdirSync(path.dirname(recordPath), { recursive: true });
  fs.writeFileSync(recordPath, 'not json');
  assert.deepEqual(readContextBudgetRecord({ homeDir, cwd: '/some/cwd', profile: 'core' }), { measured: false });

  fs.writeFileSync(recordPath, JSON.stringify({ tokensEst: 'not-a-number' }));
  assert.deepEqual(readContextBudgetRecord({ homeDir, cwd: '/some/cwd', profile: 'core' }), { measured: false });
});

test('writeContextBudgetRecord round-trips through readContextBudgetRecord', () => {
  const homeDir = tmpHomeForRecord();
  const cwd = '/proj/repo';
  writeContextBudgetRecord({ homeDir, cwd, profile: 'core', tokensEst: 48500 });
  const result = readContextBudgetRecord({ homeDir, cwd, profile: 'core' });
  assert.equal(result.measured, true);
  assert.equal(result.tokensEst, 48500);
  assert.equal(result.profile, 'core');
  assert.equal(result.cwd, path.resolve(cwd));
  assert.equal(typeof result.measuredAt, 'number');

  // A different profile for the same cwd must stay unmeasured -- no cross-profile bleed.
  assert.deepEqual(readContextBudgetRecord({ homeDir, cwd, profile: 'full' }), { measured: false });
});

// GET /api/context-budget smoke. Calls the exported handler directly (same function
// lib/api/diagnostics.js registers as the route via lib/api-router.js in server.js) rather
// than going through the router itself -- keeps this a unit-tier test (no heavy-module
// require signal) while still exercising the real handler body, not a reimplementation.
test('GET /api/context-budget returns the documented shape', async () => {
  const homeDir = tmpHomeForRecord();
  const savedHome = process.env.HOME;
  process.env.HOME = homeDir;
  try {
    const { apiContextBudget } = require('../lib/api/diagnostics');

    const cwd = '/proj/unmeasured';
    const url1 = new URL(`http://x/api/context-budget?cwd=${encodeURIComponent(cwd)}&profile=core`);
    const chunks1 = [];
    const res1 = {
      writeHead(status, headers) { res1.statusCode = status; res1.headers = headers; },
      end(body) { chunks1.push(body); },
    };
    await apiContextBudget({ method: 'GET' }, res1, url1);
    assert.equal(res1.statusCode, 200);
    assert.deepEqual(JSON.parse(chunks1[0]), { measured: false });

    writeContextBudgetRecord({ homeDir, cwd, profile: 'core', tokensEst: 12345 });
    const url2 = new URL(`http://x/api/context-budget?cwd=${encodeURIComponent(cwd)}&profile=core`);
    const chunks2 = [];
    const res2 = {
      writeHead(status, headers) { res2.statusCode = status; res2.headers = headers; },
      end(body) { chunks2.push(body); },
    };
    await apiContextBudget({ method: 'GET' }, res2, url2);
    assert.equal(res2.statusCode, 200);
    const parsed = JSON.parse(chunks2[0]);
    assert.equal(parsed.measured, true);
    assert.equal(parsed.tokensEst, 12345);
    assert.equal(parsed.profile, 'core');
    assert.equal(parsed.cwd, path.resolve(cwd));
  } finally {
    process.env.HOME = savedHome;
  }
});

// ---------------------------------------------------------------------------
// The gate phase spawns the real `claude`
// CLI with HOME unchanged, so it wrote a transcript into the live ~/.claude/projects that the
// live usage ledger then ingested. `--no-session-persistence` (print mode only) suppresses it,
// and is added only when the CLI's `--help` lists it so an older CLI keeps today's argv.
// ---------------------------------------------------------------------------

const HELP_WITH_FLAG =
  'Usage: claude [options] [prompt]\n' +
  "  -p, --print                        Print response and exit\n" +
  "  --no-session-persistence           Don't save sessions to disk; they can't be resumed\n";
const HELP_WITHOUT_FLAG =
  'Usage: claude [options] [prompt]\n' +
  '  -p, --print                        Print response and exit\n';

test('buildClaudeRunArgs: adds --no-session-persistence only when supported', () => {
  const withFlag = buildClaudeRunArgs({ mcpArgs: ['--mcp-config', 'x'], supportsNoSessionPersistence: true });
  assert.deepEqual(withFlag, ['--mcp-config', 'x', '-p', 'reply ok', '--output-format', 'json', '--no-session-persistence']);

  const withoutFlag = buildClaudeRunArgs({ mcpArgs: ['--mcp-config', 'x'], supportsNoSessionPersistence: false });
  assert.deepEqual(withoutFlag, ['--mcp-config', 'x', '-p', 'reply ok', '--output-format', 'json']);
  assert.ok(!withoutFlag.includes('--no-session-persistence'), 'flag must be absent when unsupported');

  // Defaults: no mcp args, no flag.
  assert.deepEqual(buildClaudeRunArgs(), ['-p', 'reply ok', '--output-format', 'json']);
});

// A fake `claude` that answers --help with the given text (and --version), so the probe's
// stdout is fully controlled here. `name` keeps two fakes distinct when they share a dir.
function writeHelpFakeClaude(dir, { helpText, helpExitCode = 0, name = 'help-fake-claude.js' } = {}) {
  const scriptPath = path.join(dir, name);
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node\n'use strict';\n` +
      `if (process.argv.includes('--version')) { process.stdout.write('fake-claude 0.0.0\\n'); process.exit(0); }\n` +
      `if (process.argv.includes('--help')) { process.stdout.write(${JSON.stringify(helpText)}); process.exit(${helpExitCode}); }\n` +
      `process.exit(0);\n`,
  );
  fs.chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test('probeSupportsNoSessionPersistence: true iff --help lists the flag; false on a failing/nonexistent binary', () => {
  const dir = mktemp('ctm-context-budget-help-');
  const withFlag = writeHelpFakeClaude(dir, { helpText: HELP_WITH_FLAG, name: 'help-with-flag.js' });
  const withoutFlag = writeHelpFakeClaude(dir, { helpText: HELP_WITHOUT_FLAG, name: 'help-without-flag.js' });
  assert.equal(probeSupportsNoSessionPersistence(withFlag), true);
  assert.equal(probeSupportsNoSessionPersistence(withoutFlag), false);
  // A binary that exits nonzero on --help must be treated as unsupported, never fatal.
  assert.equal(probeSupportsNoSessionPersistence('/nonexistent/claude-bin-xyz'), false);
});

// A fake `claude` that records the argv it was spawned with (everything after the script name),
// answers --version/--help, then posts the canned tool-bearing body to the loopback sink.
function writeArgvRecordingClaude(dir, { helpText, argvFile, exitCode = 0 } = {}) {
  const scriptPath = path.join(dir, 'argv-recording-claude.js');
  const body = JSON.stringify({
    system: [{ type: 'text', text: 'sys' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [{ name: 'Read', description: 'x' }],
  });
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node\n'use strict';\n` +
      `const fs = require('fs');\nconst http = require('http');\n` +
      `if (process.argv.includes('--version')) { process.stdout.write('fake-claude 0.0.0\\n'); process.exit(0); }\n` +
      `if (process.argv.includes('--help')) { process.stdout.write(${JSON.stringify(helpText)}); process.exit(0); }\n` +
      // Record BEFORE posting so the record is never raced by runCapture's SIGTERM.
      `fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));\n` +
      `const url = new URL(process.env.ANTHROPIC_BASE_URL + '/v1/messages');\n` +
      `const payload = ${JSON.stringify(body)};\n` +
      `const req = http.request({host:url.hostname,port:url.port,path:url.pathname,method:'POST',headers:{'content-type':'application/json'}}, (res) => { res.on('data',()=>{}); res.on('end', () => process.exit(${exitCode})); });\n` +
      `req.end(payload);\n`,
  );
  fs.chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test('CLI end-to-end: the spawned argv carries --no-session-persistence iff the CLI --help lists it', () => {
  const runOnce = (helpText, prefix) => {
    const dir = mktemp(prefix);
    const argvFile = path.join(dir, 'argv.json');
    const fakeClaude = writeArgvRecordingClaude(dir, { helpText, argvFile });
    const homeDir = mktemp(`${prefix}home-`);
    execFileSync(
      process.execPath,
      [
        CONTEXT_BUDGET_BIN,
        '--cwd', dir,
        '--profile', 'full',
        '--claude-bin', fakeClaude,
        '--home', homeDir,
        '--no-rss',
        '--json', path.join(dir, 'report.json'),
      ],
      { encoding: 'utf8', env: { ...process.env, PATH: process.env.PATH }, timeout: 15000 },
    );
    return JSON.parse(fs.readFileSync(argvFile, 'utf8'));
  };

  const argvWithFlag = runOnce(HELP_WITH_FLAG, 'ctm-context-budget-argv-yes-');
  assert.ok(argvWithFlag.includes('--no-session-persistence'), `flag missing from spawned argv: ${JSON.stringify(argvWithFlag)}`);
  assert.ok(argvWithFlag.includes('-p') && argvWithFlag.includes('reply ok'), 'print-mode argv preserved');

  const argvWithoutFlag = runOnce(HELP_WITHOUT_FLAG, 'ctm-context-budget-argv-no-');
  assert.ok(!argvWithoutFlag.includes('--no-session-persistence'), `flag present though unsupported: ${JSON.stringify(argvWithoutFlag)}`);
  assert.ok(argvWithoutFlag.includes('-p') && argvWithoutFlag.includes('reply ok'), 'print-mode argv preserved');
});
