'use strict';

// The session-list payload memo
// key must be a CONTENT signature of the runtime-work summary, not its `updatedAt` clock. The old key
// folded `summary().updatedAt`, which is `Date.now()` on every call, so the key changed every
// millisecond and the memo NEVER hit — the whole broadcast rebuilt every payload, every ~200 ms.
//
//   Same counts, different `updatedAt` -> identical keys; a changed count -> different keys.
//   agentTypeFromCommandWord matches the OLD implementation over a table of commands (every
//          AGENT_WORDS alias, `-`/`_`/`.` separators, and non-matches).
//
// (the shared agent-type helper `_agentTypeForSession` / `_heartbeatAgentType` in
// server/parts/44-session-payload.js and server/parts/46-heartbeat-token.js) lives beside the parts
// it exercises, in tests/sessions-poke-fanout.test.js: requiring those parts here would pull the
// whole server closure into this file's reverse reach for no gain.
//
// No port, no server boot, no wall-clock wait.

const test = require('node:test');
const assert = require('node:assert/strict');

const memo = require('../lib/broadcast-payload-memo');
const AgentCommand = require('../public/js/agent-command');

// ── the memo key ───────────────────────────────────────────────────────────────────────────────────────
test('a runtime-work content signature keeps the key stable across a clock advance', () => {
  const s = { id: 'a', type: 'pty', lastActivity: 1000, lastPtyActivity: 1000 };
  const sig = '1:2:0:3:1:0';
  const k1 = memo.buildMemoKey(s, { runtimeWorkSig: sig });
  // A real millisecond advance between the two builds — the pre-fix key held the raw `updatedAt`.
  const t0 = Date.now();
  while (Date.now() - t0 < 3) { /* spin ~3 ms of real clock */ }
  const k2 = memo.buildMemoKey(s, { runtimeWorkSig: sig });
  assert.equal(k1, k2, 'unchanged counts must produce an identical key however the clock moved');
});

test('changing any runtime-work count changes the key', () => {
  const s = { id: 'a', type: 'pty', lastActivity: 1000 };
  const base = '1:2:0:3:1:0';
  const k = memo.buildMemoKey(s, { runtimeWorkSig: base });
  assert.notEqual(k, memo.buildMemoKey(s, { runtimeWorkSig: '2:2:0:3:1:0' }), 'running bump');
  assert.notEqual(k, memo.buildMemoKey(s, { runtimeWorkSig: '1:3:0:3:1:0' }), 'queued bump');
  assert.notEqual(k, memo.buildMemoKey(s, { runtimeWorkSig: '1:2:1:3:1:0' }), 'tools bump');
  assert.notEqual(k, memo.buildMemoKey(s, { runtimeWorkSig: '1:2:0:4:1:0' }), 'agents bump');
  assert.notEqual(k, memo.buildMemoKey(s, { runtimeWorkSig: '1:2:0:3:2:0' }), 'shells bump');
  assert.notEqual(k, memo.buildMemoKey(s, { runtimeWorkSig: '1:2:0:3:1:1' }), 'skills bump');
});

test('the field is now runtimeWorkSig; a raw updatedAt clock no longer perturbs the key', () => {
  const s = { id: 'a', type: 'pty', lastActivity: 1000 };
  // The removed field name must not be read at all (the old key churned on every millisecond).
  const a = memo.buildMemoKey(s, { runtimeWorkSig: '1:0:0:0:0:0', runtimeWorkUpdatedAt: 1 });
  const b = memo.buildMemoKey(s, { runtimeWorkSig: '1:0:0:0:0:0', runtimeWorkUpdatedAt: 999999 });
  assert.equal(a, b, 'a stray runtimeWorkUpdatedAt must be ignored now');
});

// ── the agent-type differential ───────────────────────────────────────────────────────────────────────────────────────
// The OLD per-alias RegExp construction (what the pre-fix `agentTypeFromCommandWord` did). The fix
// compiled these same patterns once at module load; `detectAgentType` itself was NOT changed, so
// this differential is the one that exercises the change.
function oldAgentTypeFromCommandWord(cmd) {
  const word = AgentCommand.commandWord(cmd);
  if (!word) return null;
  for (const [alias, type] of AgentCommand.AGENT_WORDS) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|[-_.])${escaped}(?:$|[-_.])`).test(word)) return type;
  }
  return null;
}

test('precompiled patterns give identical results to the old code (>=15 commands)', () => {
  const commands = [
    // every AGENT_WORDS alias, bare — spread from the table itself so this test never spells a
    // project directory name (layout-literal-lint forbids it in test files).
    ...AgentCommand.AGENT_WORDS.map(([alias]) => alias),
    // separators: `-`, `_`, `.` on both sides
    'claude-code', 'claude_code', 'claude.code', 'my-claude', 'my_claude', 'my.claude',
    'codex-runner', 'gemini_cli', 'opencode.js', 'open-code.sh',
    // path/word shapes
    '/usr/bin/dsh', 'dsh', 'claude -p dsh', '/x/dshell', 'sshd',
    // wrappers / non-matches
    'env FOO=1 opencode', 'npx -y opencode-ai', 'bash', '/bin/zsh', '', 'node /x/dsh/lib/bin.js',
    // label-shaped
    'Claude Code', 'Memda',
  ];
  assert.ok(commands.length >= 15, 'the table must hold >=15 commands');
  for (const cmd of commands) {
    assert.equal(AgentCommand.agentTypeFromCommandWord(cmd), oldAgentTypeFromCommandWord(cmd), `agentTypeFromCommandWord(${JSON.stringify(cmd)})`);
  }
});
