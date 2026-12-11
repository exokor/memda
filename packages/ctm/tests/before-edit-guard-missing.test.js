'use strict';

// An install pass that drops a box's before-edit guard because
// no configured plugin contributes a pre-tool-use hook must be LOUD. Core retired its
// own `repo-scope` row and made the generic `plugin-pre-tool-use` row conditional on a plugin
// contribution (lib/agent-presets.js#resolveHookRows); a box that upgrades core with no such plugin
// silently lost the guard. These cases pin the typed warning on the plan/result and the one stderr
// line install() prints.
//
// The whole file is pure logic against a throwaway HOME: no child process, no port, no server.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ai = require('../lib/agent-hooks-installer');
const presets = require('../lib/agent-presets');

const PORT = 4599;

// The rows an older core wrote: the menu observer, core's own retired repo-scope deny, and the
// conditional generic seam (what a contributing plugin's row looks like).
const menuRow = (port = PORT) => ({ matcher: '.*', hooks: [{ type: 'command', command: `node "/x/bin/claude-hook.js" ${port} menu`, timeout: 30 }] });
const retiredRow = (port = PORT) => ({ matcher: 'Edit|Write|NotebookEdit|MultiEdit|Bash', hooks: [{ type: 'command', command: `node "/x/bin/claude-hook.js" ${port} repo-scope`, timeout: 30 }] });
const seamRow = (port = PORT) => ({ matcher: 'Write|Edit', hooks: [{ type: 'command', command: `node "/x/bin/claude-hook.js" ${port} plugin-pre-tool-use`, timeout: 30 }] });

function withTempHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-guard-missing-'));
  const orig = process.env.HOME;
  process.env.HOME = home;
  try { return fn(home); } finally {
    process.env.HOME = orig;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function writeSettings(home, hooks) {
  const p = path.join(home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ hooks }, null, 2) + '\n');
  return p;
}

/** Run fn, capturing every console.warn line (install()'s one stderr line goes there). */
function captureWarn(fn) {
  const lines = [];
  const orig = console.warn;
  console.warn = (...a) => lines.push(a.join(' '));
  try { return { result: fn(), lines }; } finally { console.warn = orig; }
}

/** Every CTM hook command in a Claude settings object, in file order. */
const ownCommands = (data) => Object.values(data.hooks || {}).flat()
  .flatMap((g) => (g && Array.isArray(g.hooks) ? g.hooks : []))
  .map((h) => h && h.command).filter(Boolean);

// ── Case 1: the retired row, no contribution ─────────────────────────────────────────────────────
test('a retired repo-scope row with no contribution warns, prints one stderr line, and is removed', () => withTempHome((home) => {
  const p = writeSettings(home, { PreToolUse: [menuRow(), retiredRow()] });
  const { result, lines } = captureWarn(() => ai.install('claude-code', PORT, { contributions: [] }));

  assert.strictEqual(result.warnings.length, 1, 'exactly one warning');
  assert.deepStrictEqual(result.warnings[0], {
    code: 'before_edit_guard_removed_no_plugin',
    removed: [{ event: 'PreToolUse', route: 'repo-scope' }],
    next_step: presets.BEFORE_EDIT_GUARD_NEXT_STEP,
  });
  assert.strictEqual(lines.length, 1, 'one stderr line');
  assert.match(lines[0], /before-edit guard retired from core/);
  assert.match(lines[0], /no configured plugin provides a pre-tool-use hook/);
  assert.match(lines[0], /edits are no longer checked/);
  assert.match(lines[0], /install a plugin that declares memda\.hooks\.preToolUse/);

  const after = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.ok(!ownCommands(after).some((c) => / repo-scope$/.test(c)), 'the retired row is gone');
  assert.ok(ownCommands(after).some((c) => / menu$/.test(c)), 'the menu row is still written');
  assert.strictEqual(ai.hookStatus('claude-code', PORT, { contributions: [] }).state, 'installed');
}));

// ── Case 2: a plugin seam row that this pass drops (regression) ──────────────────────────────────
test('a plugin seam row dropped when contributions fall to zero warns before_edit_guard_lost and is removed', () => withTempHome((home) => {
  const p = writeSettings(home, { PreToolUse: [menuRow(), seamRow()] });
  const { result, lines } = captureWarn(() => ai.install('claude-code', PORT, { contributions: [] }));

  assert.strictEqual(result.warnings.length, 1);
  assert.strictEqual(result.warnings[0].code, 'before_edit_guard_lost');
  assert.deepStrictEqual(result.warnings[0].removed, [{ event: 'PreToolUse', route: 'plugin-pre-tool-use' }]);
  assert.match(lines[0], /before-edit guard lost/);

  const after = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.ok(!ownCommands(after).some((c) => / plugin-pre-tool-use$/.test(c)), 'the seam row is removed');
}));

// ── Case 3: a box that never had a guard stays quiet ─────────────────────────────────────────────
test('a box that never had a guard installs quietly (no warning, no stderr line)', () => withTempHome((home) => {
  writeSettings(home, { Stop: [{ hooks: [{ type: 'command', command: 'echo user-stop', timeout: 5 }] }] });
  const { result, lines } = captureWarn(() => ai.install('claude-code', PORT, { contributions: [] }));
  assert.ok(!Object.prototype.hasOwnProperty.call(result, 'warnings'), 'no warnings field on the result');
  assert.deepStrictEqual(lines, [], 'nothing printed');
}));

// ── Case 4: a contribution exists — quiet, and the seam row is written ───────────────────────────
test('a contributing plugin leaves the retired row quiet and writes the seam row', () => withTempHome((home) => {
  const p = writeSettings(home, { PreToolUse: [menuRow(), retiredRow()] });
  const contributions = [{ matcher: 'Write|Edit' }];
  const { result, lines } = captureWarn(() => ai.install('claude-code', PORT, { contributions }));

  assert.ok(!Object.prototype.hasOwnProperty.call(result, 'warnings'), 'a contribution silences the warning');
  assert.deepStrictEqual(lines, []);
  const after = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.ok(!ownCommands(after).some((c) => / repo-scope$/.test(c)), 'the retired row is still removed');
  assert.ok(ownCommands(after).some((c) => / plugin-pre-tool-use$/.test(c)), 'the seam row is written');
  assert.strictEqual(ai.hookStatus('claude-code', PORT, { contributions }).state, 'installed');
}));

// ── The read-only plan carries the same warning ──────────────────────────────────────────────────
test('planInstall carries the typed warning on the plan (read-only)', () => withTempHome((home) => {
  writeSettings(home, { PreToolUse: [retiredRow()] });
  const plan = ai.planInstall('claude-code', PORT, { contributions: [] });
  assert.strictEqual(plan.warnings.length, 1);
  assert.strictEqual(plan.warnings[0].code, 'before_edit_guard_removed_no_plugin');
}));

// ── Detection shape: port-scoped, and the win32 exec form reads the same ─────────────────────────
test('detection is port-scoped and reads the win32 exec form', () => {
  const execRow = { matcher: 'Edit|Write', hooks: [{ type: 'command', command: process.execPath, args: ['/x/bin/claude-hook.js', String(PORT), 'repo-scope'], timeout: 30 }] };
  assert.deepStrictEqual(
    ai._internals.beforeEditGuardWarnings({ hooks: { PreToolUse: [execRow] } }, PORT, []).map((w) => w.code),
    ['before_edit_guard_removed_no_plugin'],
  );
  assert.deepStrictEqual(
    ai._internals.beforeEditGuardWarnings({ hooks: { PreToolUse: [retiredRow(PORT + 1)] } }, PORT, []),
    [],
    "another port's row is not this port's guard",
  );
  assert.deepStrictEqual(
    ai._internals.beforeEditGuardWarnings({ hooks: { PreToolUse: [menuRow()] } }, PORT, []),
    [],
    'the menu observer is not a guard',
  );
});

// ── The stderr line is a pure function of the warning ────────────────────────────────────────────
test('formatBeforeEditGuardWarning names the retirement and the next step', () => {
  const line = ai._internals.formatBeforeEditGuardWarning({ code: 'before_edit_guard_removed_no_plugin' });
  assert.match(line, /^\[agent-hooks\] before-edit guard retired from core/);
  assert.match(line, /Next step: install a plugin that declares memda\.hooks\.preToolUse, then re-run the hook install\.$/);
  const lost = ai._internals.formatBeforeEditGuardWarning({ code: 'before_edit_guard_lost' });
  assert.match(lost, /^\[agent-hooks\] before-edit guard lost/);
});
