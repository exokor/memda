'use strict';

// A fake codex
// executable prints tool item pairs with real gaps between them, then an
// agent_message, then exits. runTask({ onProgress }) must receive progress
// events WHILE the child is still running (not only after it exits) and
// result.hasAnswer must be true.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const codex = require('../agent-runners/codex');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('codex runner streams cli_fallback_tool/cli_fallback_message progress before the process exits', async () => {
  const cwd = tmpDir('memda-codex-stream-cwd-');
  const binDir = tmpDir('memda-codex-stream-bin-');
  const codexHomeDir = tmpDir('memda-codex-stream-home-');
  fs.writeFileSync(path.join(codexHomeDir, 'auth.json'), '{}');
  const originalPath = process.env.PATH;
  const originalCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHomeDir;
  try {
    // Node script (not shell `sleep`) so it works identically on every CI host;
    // 200ms real gaps between the 3 command_execution pairs, as this test needs.
    const mockCodex = [
      '#!/usr/bin/env node',
      'function emit(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }',
      'let i = 0;',
      'const id = setInterval(() => {',
      '  i += 1;',
      '  emit({ type: "item.started", item: { id: `cmd-${i}`, type: "command_execution", command: `echo ${i}`, status: "in_progress" } });',
      '  emit({ type: "item.completed", item: { id: `cmd-${i}`, type: "command_execution", command: `echo ${i}`, aggregated_output: `${i}\\n`, exit_code: 0, status: "completed" } });',
      '  if (i >= 3) {',
      '    clearInterval(id);',
      '    emit({ type: "item.completed", item: { type: "agent_message", text: "codex streamed answer" } });',
      '  }',
      '}, 200);',
    ].join('\n');
    fs.writeFileSync(path.join(binDir, 'codex'), mockCodex);
    fs.chmodSync(path.join(binDir, 'codex'), 0o755);
    // Route through the real notarized node so `#!/usr/bin/env node` resolves
    // the same interpreter the test harness itself runs under.
    process.env.PATH = `${binDir}:${path.dirname(process.execPath)}:${originalPath}`;

    const events = [];
    const spawnedAt = Date.now();
    const result = await codex.runTask({
      prompt: 'do work',
      cwd,
      sessionId: 'codex-stream-session',
      // The CLI kill budget is the runner's own production default —
      // `timeoutMs: options.timeoutMs || 300000` (agent-runners/codex.js:242) —
      // so this happy path arms no smaller timer than production does. The
      // fake codex exits after ~600 ms of real work; the hang guard bounds it.
      onProgress: (event) => events.push({ event, atMs: Date.now() - spawnedAt }),
    });
    const exitedAtMs = Date.now() - spawnedAt;

    assert.equal(result.success, true);
    assert.equal(result.hasAnswer, true);
    assert.equal(result.output, 'codex streamed answer');

    const toolEvents = events.filter((e) => e.event.type === 'cli_fallback_tool');
    assert.ok(toolEvents.length >= 3, `expected >= 3 cli_fallback_tool events, got ${toolEvents.length}`);
    // The whole point of streaming: these arrived WHILE the child was still
    // running, not all bunched up right at/after exit.
    assert.ok(toolEvents[0].atMs < exitedAtMs - 100,
      `first cli_fallback_tool event (${toolEvents[0].atMs}ms) must precede process exit (${exitedAtMs}ms) by a real margin`);

    const messageEvents = events.filter((e) => e.event.type === 'cli_fallback_message');
    assert.equal(messageEvents.length, 1);
    assert.equal(messageEvents[0].event.text, 'codex streamed answer');
  } finally {
    process.env.PATH = originalPath;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(codexHomeDir, { recursive: true, force: true });
  }
});
