'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
  extractClaudeOutput,
  buildClaudeArgs,
  defaultMaxTurns,
  DEFAULT_MAX_TURNS_BY_MODE,
} = require('../agent-runners/claude-code');
const { collectEmptyChangedFiles } = require('../coding-orchestrator');
const { isFrontendTask } = require('../coding-prompts');

// ─── H1: planner output unwrap in runner ─────────────────────────────

test('H1 extractClaudeOutput: unwraps successful JSON response', () => {
  const raw = '{"type":"result","subtype":"success","is_error":false,"result":"plan content here"}';
  const { text, runnerError } = extractClaudeOutput(raw, 'json');
  assert.strictEqual(text, 'plan content here');
  assert.strictEqual(runnerError, null);
});

test('H1 extractClaudeOutput: surfaces runner error for is_error=true with subtype', () => {
  const raw = '{"type":"result","subtype":"error_max_turns","is_error":true,"result":""}';
  const { text, runnerError } = extractClaudeOutput(raw, 'json');
  assert.strictEqual(text, '');
  assert.match(runnerError, /error_max_turns/);
});

test('H1 extractClaudeOutput: surfaces budget error with details from errors[]', () => {
  const raw = '{"type":"result","subtype":"error_max_budget_usd","is_error":true,"errors":["Reached maximum budget"]}';
  const { runnerError } = extractClaudeOutput(raw, 'json');
  assert.match(runnerError, /error_max_budget_usd/);
  assert.match(runnerError, /Reached maximum budget/);
});

test('H1 extractClaudeOutput: passes through non-json output unchanged', () => {
  const { text, raw: r, runnerError } = extractClaudeOutput('plain stdout from text mode', 'text');
  assert.strictEqual(text, 'plain stdout from text mode');
  assert.strictEqual(r, 'plain stdout from text mode');
  assert.strictEqual(runnerError, null);
});

// This used to
// pass malformed JSON through as `text` unchanged — the failure shape where a
// CLI prints something that isn't the expected JSON wrapper and it becomes the
// user-visible "answer". `outputFormat: 'json'` is an assertion that the caller
// EXPECTS a JSON wrapper; when the body isn't even JSON-shaped, that is a
// failure to surface (via runnerError), never a real answer.
test('H1 extractClaudeOutput: malformed JSON under outputFormat=json is never returned as an answer', () => {
  const { text, runnerError } = extractClaudeOutput('{this is not valid', 'json');
  assert.strictEqual(text, '');
  assert.match(runnerError, /non-JSON|malformed JSON/);
});

// ─── H2: tighter isFrontendTask regex ─────────────────────────────────

test('H2 isFrontendTask: positive matches on UI nouns and stacks', () => {
  const yes = [
    'build a website for my daughter',
    'design a portfolio site',
    'add a hero section',
    'build the landing page',
    'rebuild the nav bar',
    'style the gallery with tailwind',
    'add a React component for the dashboard',
    'set up a design system with tokens',
  ];
  for (const t of yes) assert.strictEqual(isFrontendTask([], t), true, `"${t}" should match`);
});

test('H2 isFrontendTask: rejects backend-y "design" usages', () => {
  const no = [
    'design a schema for users table',
    'design an algorithm for path finding',
    'design the API for the inventory service',
    'add an index to the users query',
    'fix the migration script',
    'build the backend service',
    'set up the cron job',
  ];
  for (const t of no) assert.strictEqual(isFrontendTask([], t), false, `"${t}" should NOT match`);
});

test('H2 isFrontendTask: standalone "design" no longer false-fires', () => {
  assert.strictEqual(isFrontendTask([], 'design something cool'), false);
  assert.strictEqual(isFrontendTask([], 'help me design this'), false);
});

test('H2 isFrontendTask: file extension always wins (overrides negative context)', () => {
  // schema.html — the html extension is decisive even if "schema" appears
  assert.strictEqual(isFrontendTask(['ui/schema.html'], 'design a schema'), true);
});

// ─── H4: per-mode max-turns defaults ──────────────────────────────────

test('H4 defaultMaxTurns: build mode gets the high budget', () => {
  assert.strictEqual(defaultMaxTurns('build'), 200);
});

test('H4 defaultMaxTurns: plan/review/analysis get the low budget', () => {
  assert.strictEqual(defaultMaxTurns('plan'), 30);
  assert.strictEqual(defaultMaxTurns('review'), 30);
  assert.strictEqual(defaultMaxTurns('analysis'), 30);
});

test('H4 defaultMaxTurns: unknown mode falls back to 50', () => {
  assert.strictEqual(defaultMaxTurns('whatever'), 50);
  assert.strictEqual(defaultMaxTurns(), 50);
});

test('H4 buildClaudeArgs: build mode produces --max-turns 200 by default', () => {
  const args = buildClaudeArgs('test', { mode: 'build', sessionId: 's' });
  const idx = args.indexOf('--max-turns');
  assert.notStrictEqual(idx, -1);
  assert.strictEqual(args[idx + 1], '200');
});

test('H4 buildClaudeArgs: explicit maxTurns overrides per-mode default', () => {
  const args = buildClaudeArgs('test', { mode: 'build', sessionId: 's', maxTurns: 75 });
  const idx = args.indexOf('--max-turns');
  assert.strictEqual(args[idx + 1], '75');
});

test('H4 buildClaudeArgs: plan mode produces --max-turns 30 by default', () => {
  const args = buildClaudeArgs('test', { mode: 'plan', sessionId: 's' });
  const idx = args.indexOf('--max-turns');
  assert.strictEqual(args[idx + 1], '30');
});

// ─── H5: empty-file detection ─────────────────────────────────────────

test('H5 collectEmptyChangedFiles: flags 0-byte tracked files', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-empty-'));
  try {
    fs.writeFileSync(path.join(tmp, 'index.html'), '');
    fs.writeFileSync(path.join(tmp, 'style.css'), 'body { margin: 0; }');
    const empties = await collectEmptyChangedFiles(tmp, ['index.html', 'style.css']);
    assert.deepStrictEqual(empties, ['index.html']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('H5 collectEmptyChangedFiles: skips dotfiles', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-empty-'));
  try {
    fs.writeFileSync(path.join(tmp, '.gitignore'), '');
    fs.writeFileSync(path.join(tmp, '.DS_Store'), '');
    const empties = await collectEmptyChangedFiles(tmp, ['.gitignore', '.DS_Store']);
    assert.deepStrictEqual(empties, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('H5 collectEmptyChangedFiles: skips known empty placeholders', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-empty-'));
  try {
    fs.mkdirSync(path.join(tmp, 'pkg'));
    fs.writeFileSync(path.join(tmp, 'pkg', '__init__.py'), '');
    fs.writeFileSync(path.join(tmp, '.gitkeep'), '');
    const empties = await collectEmptyChangedFiles(tmp, ['pkg/__init__.py', '.gitkeep']);
    assert.deepStrictEqual(empties, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('H5 collectEmptyChangedFiles: skips directories', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-empty-'));
  try {
    fs.mkdirSync(path.join(tmp, 'site'));
    const empties = await collectEmptyChangedFiles(tmp, ['site', 'site/']);
    assert.deepStrictEqual(empties, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('H5 collectEmptyChangedFiles: handles missing files gracefully', async () => {
  const empties = await collectEmptyChangedFiles('/nonexistent/path', ['gone.html']);
  assert.deepStrictEqual(empties, []);
});

// ─── H6: consolidated permissionMode ──────────────────────────────────

test('H6 buildClaudeArgs: bypassPermissions opts in and selects bypass permission mode', () => {
  const args = buildClaudeArgs('test', { mode: 'build', sessionId: 's', permissionMode: 'bypassPermissions' });
  assert.ok(args.includes('--allow-dangerously-skip-permissions'));
  const pmIdx = args.indexOf('--permission-mode');
  assert.notStrictEqual(pmIdx, -1);
  assert.strictEqual(args[pmIdx + 1], 'bypassPermissions');
});

test('H6 buildClaudeArgs: other permissionMode values pass through as --permission-mode', () => {
  const args = buildClaudeArgs('test', { mode: 'build', sessionId: 's', permissionMode: 'acceptEdits' });
  const idx = args.indexOf('--permission-mode');
  assert.notStrictEqual(idx, -1);
  assert.strictEqual(args[idx + 1], 'acceptEdits');
  assert.ok(!args.includes('--allow-dangerously-skip-permissions'));
});

test('H6 buildClaudeArgs: no permissionMode defaults to the restrictive "plan" posture', () => {
  // Previously this asserted NO --permission-mode flag at all, which would leave a spawned
  // `claude` in its own interactive ask-mode (see agent-runners/claude-code.js
  // buildClaudeArgs comment). An
  // absent permissionMode must now resolve to an explicit, non-interactive-safe
  // posture, never silence, and never bypassPermissions by default.
  const oldFlag = process.env.MEMDA_CLI_FALLBACK_STRICT_MCP;
  process.env.MEMDA_CLI_FALLBACK_STRICT_MCP = '0'; // isolate this assertion from the mcp-config args
  try {
    const args = buildClaudeArgs('test', { mode: 'build', sessionId: 's' });
    const idx = args.indexOf('--permission-mode');
    assert.notStrictEqual(idx, -1, 'an explicit --permission-mode must always be present');
    assert.strictEqual(args[idx + 1], 'plan');
    assert.ok(!args.includes('--allow-dangerously-skip-permissions'));
  } finally {
    if (oldFlag === undefined) delete process.env.MEMDA_CLI_FALLBACK_STRICT_MCP;
    else process.env.MEMDA_CLI_FALLBACK_STRICT_MCP = oldFlag;
  }
});
