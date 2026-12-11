'use strict';
// The contract under test:
// Claude hook wrapper sends `work_class` on a PostToolUse body — the class
// computed INSIDE the wrapper from the RAW hook input, so a `sed -i` edit is seen — and a classifier
// failure omits the field without failing the hook (exit 0).
//
// Everything here drives the REAL wrapper (bin/claude-hook.js, located by PROBE through
// packages/shared/repo-root.js, so the tools -> memda-oss export stays green) against a throwaway local HTTP
// server on an ephemeral port, exactly as the existing claude-hook tests do.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const { WORK_CLASSES } = require('@memda/shared/lead-work-class');

// The wrapper, named as a MODULE SPECIFIER (which both trees' transforms own) rather than as a
// repo-layout literal: `binScript()` resolves the REPO-ROOT bin directory, and this project's own
// entry scripts live in the project's own bin directory beside this file.
const HOOK = require.resolve('../bin/claude-hook.js');

// One spawned wrapper against one throwaway server. Resolves once the child exited AND the server is
// closed (no abandoned probe listener, no pending connection). `env` carries the extra
// environment a case needs (the classifier-failure preload).
function runHook(route, hookPayload, { env = {} } = {}) {
  return new Promise((resolve, reject) => {
    let posted = null;
    const srv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        posted = { path: req.url, raw };
        res.setHeader('Connection', 'close');
        res.end('{}');
      });
      req.on('error', reject);
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const child = spawn(process.execPath, [HOOK, String(srv.address().port), route], {
        env: { ...process.env, CTM_SESSION_ID: 'lead-wc', ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { err = (err + chunk.toString()).slice(-2048); });
      child.on('error', reject);
      child.on('close', (code) => {
        srv.closeAllConnections();
        srv.close(() => resolve({ code, out, err, posted }));
      });
      child.stdin.end(JSON.stringify(hookPayload));
    });
  });
}

function postToolUse(toolName, toolInput) {
  return {
    hook_event_name: 'PostToolUse', session_id: 'sess-wc', cwd: '/tmp/wc',
    prompt_id: 'p-wc-1', tool_name: toolName, tool_use_id: 't-wc-1', tool_input: toolInput,
  };
}

function bodyOf(posted) {
  assert.ok(posted, 'the wrapper posted no hook body');
  return JSON.parse(posted.raw);
}

test('a PostToolUse Bash `sed -i x src/a.js` sends work_class "edit" and no command text', async () => {
  const { code, posted, err } = await runHook('PostToolUse', postToolUse('Bash', { command: 'sed -i x src/a.js' }));
  assert.equal(code, 0, `the hook exits 0 (stderr: ${err})`);
  assert.equal(posted.path, '/hook/claude/PostToolUse');
  const body = bodyOf(posted);
  assert.equal(body.work_class, 'edit');
  assert.ok(WORK_CLASSES.includes(body.work_class), 'work_class is one of the classifier enum');
  assert.equal(body.prompt_id, 'p-wc-1', 'prompt_id still crosses');
  // The typed fields stay the structured locations: no command text, no tool_input.command.
  assert.deepEqual(Object.keys(body.tool_input).sort(), ['cwd', 'filePath', 'file_path', 'workdir']);
  assert.equal(body.tool_input.command, undefined);
  // The pre-existing raw `payload` blob (the raw hook JSON minus two free-text fields) is untouched by
  // this change; the fields this change adds carry no command text of their own.
  const typed = JSON.stringify({ ...body, payload: undefined });
  assert.ok(!typed.includes('sed -i'), `no command text among the typed fields: ${typed}`);
  assert.ok(!typed.includes('src/a.js'), `no command path among the typed fields: ${typed}`);
});

test('the class comes from the RAW input — a redirect and a test command classify as edit/test', async () => {
  const edit = await runHook('PostToolUse', postToolUse('Bash', { command: 'echo hi > scratch/out.txt' }));
  assert.equal(bodyOf(edit.posted).work_class, 'edit');
  const testRun = await runHook('PostToolUse', postToolUse('Bash', { command: 'npm test' }));
  assert.equal(bodyOf(testRun.posted).work_class, 'test');
  const read = await runHook('PostToolUse', postToolUse('Read', { file_path: 'src/a.js' }));
  assert.equal(bodyOf(read.posted).work_class, 'read');
  // A lead-doc edit is its own class and is NOT a worker class (the notice must not count it).
  const leadDoc = await runHook('PostToolUse', postToolUse('Edit', { file_path: 'docs/notes.md' }));
  assert.equal(bodyOf(leadDoc.posted).work_class, 'lead-doc');
});

test('only PostToolUse carries work_class', async () => {
  const prompt = await runHook('start', {
    hook_event_name: 'UserPromptSubmit', session_id: 'sess-wc', cwd: '/tmp/wc', prompt_id: 'p-wc-1', prompt: 'x',
  });
  assert.equal(bodyOf(prompt.posted).work_class, undefined);
  const stop = await runHook('stop', { hook_event_name: 'Stop', session_id: 'sess-wc', cwd: '/tmp/wc' });
  assert.equal(bodyOf(stop.posted).work_class, undefined);
});

test('a classifier exception sends no work_class field and the hook still exits 0', async () => {
  // The ONLY way to make the pure classifier throw from a spawned wrapper is to hand the wrapper a
  // broken module: a preload replaces it with one whose `classifyToolCall` throws. That exercises the
  // wrapper's own catch, not a simulation of the call site.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hook-wc-preload-'));
  const preload = path.join(dir, 'broken-classifier.cjs');
  fs.writeFileSync(preload, [
    "'use strict';",
    "const Module = require('module');",
    'const load = Module._load;',
    'Module._load = function (request, parent, isMain) {',
    "  if (String(request).includes('lead-work-class')) {",
    "    return { classifyToolCall() { throw new Error('classifier exploded'); } };",
    '  }',
    '  return load.apply(this, arguments);',
    '};',
    '',
  ].join('\n'));
  try {
    const { code, posted } = await runHook('PostToolUse', postToolUse('Bash', { command: 'sed -i x src/a.js' }), {
      env: { NODE_OPTIONS: `--require ${preload}` },
    });
    assert.equal(code, 0, 'the hook exits 0 even when the classifier throws');
    const body = bodyOf(posted);
    assert.ok(!('work_class' in body), `no work_class field: ${JSON.stringify(body.work_class)}`);
    assert.equal(body.tool_name, 'Bash', 'every other field is unchanged');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
