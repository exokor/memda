'use strict';

// Tests for lib/worker-parity-report.js + bin/worker-parity-report.js. Small synthetic
// transcripts are written under an os.tmpdir() temp dir (H-7: no in-tree writes) and removed in
// after(). Record shapes mirror the real ones peeked at read-only: a Codex rollout carries a
// `payload` object per record, a Claude transcript carries a `message` object. No real transcript
// content is copied — every field here is invented for the fixture.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { analyzeTranscript, shellEditKind, narrationOnly, isRealPrompt } = require('../lib/worker-parity-report');
const { main } = require('../bin/worker-parity-report');

let dir;
let codexPath;
let claudePath;

function writeJsonl(file, records) {
  fs.writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

// Run the CLI in-process against a captured sink (main takes an output stream; no child process).
async function captureMain(argv) {
  const chunks = [];
  const sink = { write: (chunk) => { chunks.push(typeof chunk === 'string' ? chunk : chunk.toString()); return true; } };
  const code = await main(argv, sink);
  return { code, stdout: chunks.join('') };
}

test.before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-parity-report-'));
  codexPath = path.join(dir, 'rollout-fixture.jsonl');
  claudePath = path.join(dir, 'claude-fixture.jsonl');

  writeJsonl(codexPath, [
    { type: 'session_meta', payload: { model_provider: 'ctm-worker', source: 'exec' } },
    { type: 'turn_context', payload: { model: 'fixture-codex-model' } },
    { type: 'event_msg', payload: { type: 'task_started' } },
    { type: 'response_item', payload: { type: 'reasoning', id: 'rs_1' } },
    {
      type: 'response_item',
      payload: {
        type: 'custom_tool_call',
        name: 'apply_patch',
        call_id: 'c1',
        input: '*** Begin Patch\n*** Update File: src/x.js\n@@\n*** End Patch',
      },
    },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1', output: 'Done!' } },
    {
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'exec_command',
        call_id: 'c2',
        arguments: JSON.stringify({ cmd: "cat > src/x.js <<'EOF'\nhello\nEOF" }),
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'c2',
        output: 'Warning: truncated output (original token count: 5000)',
      },
    },
    {
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Now let me run the tests.' }] },
    },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Now let me run the tests.' } },
  ]);

  writeJsonl(claudePath, [
    { type: 'user', message: { role: 'user', content: 'Implement the thing.' } },
    {
      type: 'assistant',
      message: {
        id: 'm1',
        model: 'fixture-claude-model',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'plan' },
          { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: 'src/x.js' } },
        ],
        usage: { output_tokens: 12 },
      },
    },
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    },
    {
      type: 'assistant',
      message: {
        id: 'm2',
        model: 'fixture-claude-model',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: "sed -i '' 's/a/b/' src/x.js" } }],
        usage: { output_tokens: 8 },
      },
    },
    {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't2',
            is_error: true,
            content: "Permission to use Bash with command sed -i '' 's/a/b/' src/x.js has been denied.",
          },
        ],
      },
    },
  ]);
});

test.after(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test('codex fixture: every counter is exact', async () => {
  const r = await analyzeTranscript(codexPath);
  assert.equal(r.harness, 'codex-cli');
  assert.equal(r.model, 'fixture-codex-model');
  assert.deepEqual(r.tool_calls_by_name, { apply_patch: 1, exec_command: 1 });
  assert.equal(r.real_edits, 1);
  assert.equal(r.shell_edits, 1);
  assert.deepEqual(r.shell_edits_by_kind, { 'cat>': 1 });
  assert.equal(r.truncations, 1);
  assert.equal(r.outputs, 2);
  assert.equal(r.turns.length, 1);
  assert.equal(r.narration_only_turns, 1);
  assert.equal(r.reasoning_items, 1);
  assert.equal(r.permission_denials, 0);
  assert.equal(r.turns[0].end, 'complete');
  assert.equal(r.turns[0].has_tool, false);
  assert.equal(r.turns[0].narr, true);
});

test('claude fixture: every counter is exact', async () => {
  const r = await analyzeTranscript(claudePath);
  assert.equal(r.harness, 'claude-code');
  assert.equal(r.model, 'fixture-claude-model');
  assert.deepEqual(r.tool_calls_by_name, { Edit: 1, Bash: 1 });
  assert.equal(r.real_edits, 1);
  assert.equal(r.shell_edits, 1);
  assert.deepEqual(r.shell_edits_by_kind, { 'sed-i': 1 });
  assert.equal(r.truncations, 0);
  assert.equal(r.outputs, 2);
  assert.equal(r.turns.length, 1);
  assert.equal(r.narration_only_turns, 0);
  assert.equal(r.reasoning_items, 1);
  assert.equal(r.permission_denials, 1);
  assert.equal(r.turns[0].end, 'complete');
  assert.equal(r.turns[0].has_tool, true);
  assert.equal(r.turns[0].narr, false);
});

test('smoke: --json prints a parseable 2-element array', async () => {
  const { code, stdout } = await captureMain(['--transcript', codexPath, '--transcript', claudePath, '--json']);
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout);
  assert.equal(Array.isArray(parsed), true);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].harness, 'codex-cli');
  assert.equal(parsed[1].harness, 'claude-code');
});

test('bad args exit 2', async () => {
  const noArgs = await main([]);
  assert.equal(noArgs, 2);
  const unknown = await main(['--nope']);
  assert.equal(unknown, 2);
  const dangling = await main(['--transcript']);
  assert.equal(dangling, 2);
});

test('a missing file is reported per transcript and does not abort the run', async () => {
  const missing = path.join(dir, 'does-not-exist.jsonl');
  const { code, stdout } = await captureMain(['--transcript', missing, '--transcript', codexPath, '--json']);
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.length, 2);
  assert.match(parsed[0].error, /ENOENT/);
  assert.equal(parsed[1].harness, 'codex-cli');
  assert.equal(parsed[1].real_edits, 1);
});

test('shellEditKind, narrationOnly and isRealPrompt match the methodology', () => {
  assert.equal(shellEditKind("cat > src/x.js <<'EOF'"), 'cat>');
  assert.equal(shellEditKind('sed -i s/a/b/ f.js'), 'sed-i');
  assert.equal(shellEditKind('apply_patch <<EOF'), 'apply_patch');
  assert.equal(shellEditKind('cat > /tmp/scratch/out.txt'), null);
  assert.equal(shellEditKind('echo hi'), null);

  assert.equal(narrationOnly('Now let me run the tests.', false), true);
  assert.equal(narrationOnly('Here is the plan:', false), true);
  assert.equal(narrationOnly('Now let me run the tests.', true), false);
  assert.equal(narrationOnly('x'.repeat(200), false), false);

  assert.equal(isRealPrompt({ type: 'user', message: { content: 'do it' } }), true);
  assert.equal(isRealPrompt({ type: 'user', isMeta: true, message: { content: 'do it' } }), false);
  assert.equal(isRealPrompt({ type: 'user', message: { content: '<command-name>x</command-name>' } }), false);
  assert.equal(isRealPrompt({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } }), false);
});
