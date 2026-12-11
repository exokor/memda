'use strict';

// The managed agent-instruction block:
//   * defers to a repository's own instructions,
//   * can be opted out of with `MEMDA_MANAGED_AGENT_INSTRUCTIONS=0`,
//   * and announces the file it rewrote.
//
// Every test uses a fixture HOME (fs.mkdtemp) — the real ~/.claude and ~/.codex are NEVER read or
// written here. `process.env` is set inside test callbacks and restored in `finally`.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Literal specifiers only (dynamic-require-lint, layout-literal-lint).
const contract = require('../mcp-protocol-contract.js');
const { ensureAgentMemoryInstructions } = require('../lib/mcp-integration');
const SKILL_TEMPLATES = {
  claude: require.resolve('../skills/_templates/delegate-worker/templates/claude/SKILL.md'),
  codex: require.resolve('../skills/_templates/delegate-worker/templates/codex/SKILL.md'),
};

// The exact sentence the managed block must carry, verbatim.
const PRECEDENCE_SENTENCE = "A repository's own instructions (its CLAUDE.md / AGENTS.md) take precedence over this block; where a project names its own integration path, follow it instead of memda_landing_submit.";

const FLAG = 'MEMDA_MANAGED_AGENT_INSTRUCTIONS';

function managedBlock() {
  return contract.buildManagedAgentInstructions({
    beginMarker: '<!-- memda-memory-routing:start -->',
    endMarker: '<!-- memda-memory-routing:end -->',
    stdioScript: '/tmp/memda-mcp-stdio.js',
    mcpUrl: 'http://localhost:3457/mcp',
  });
}

let home;
before(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-managed-instructions-')); });
after(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ } });

/** Run `fn` with the flag set to `value` (or removed for `undefined`) and the env restored after. */
function withFlag(value, fn) {
  const saved = process.env[FLAG];
  try {
    if (value === undefined) delete process.env[FLAG];
    else process.env[FLAG] = value;
    return fn();
  } finally {
    if (saved === undefined) delete process.env[FLAG];
    else process.env[FLAG] = saved;
  }
}

/** Run `fn` capturing every console.warn line, restoring console.warn after. */
function captureWarnings(fn) {
  const saved = console.warn;
  const lines = [];
  console.warn = (...args) => { lines.push(args.join(' ')); };
  try {
    fn();
  } finally {
    console.warn = saved;
  }
  return lines;
}

test('the managed block carries the precedence sentence, near the top of the delegation section', () => {
  const block = managedBlock();
  assert.ok(block.includes(PRECEDENCE_SENTENCE), 'the managed block must carry the sentence verbatim');
  const header = block.indexOf('## Memda Coding Delegation');
  const sentence = block.indexOf(PRECEDENCE_SENTENCE);
  assert.ok(header >= 0, 'the delegation section header is present');
  assert.ok(sentence > header, 'the sentence sits inside the delegation section, not above it');
  // "near the top of the section": it precedes the shared guidance body it qualifies.
  assert.ok(sentence < block.indexOf('Lead contract (advice, not enforcement).'),
    'the sentence comes before the lead contract body');
});

test('the sentence rides ONLY the managed block -- LEAD_CONTRACT, SERVER_INSTRUCTIONS and the skill templates stay byte-identical', () => {
  // LEAD_CONTRACT is reused verbatim by the MCP `initialize` instructions and both /delegate
  // SKILL.md templates (pinned in tests/lead-contract.test.js), so the sentence must not go there.
  assert.ok(!contract.LEAD_CONTRACT.includes(PRECEDENCE_SENTENCE),
    'LEAD_CONTRACT must not carry the managed-block sentence');
  assert.ok(!contract.SERVER_INSTRUCTIONS.includes(PRECEDENCE_SENTENCE),
    'SERVER_INSTRUCTIONS (and its pinned first 512 characters) must not carry it');
  for (const agent of ['claude', 'codex']) {
    assert.ok(!fs.readFileSync(SKILL_TEMPLATES[agent], 'utf8').includes(PRECEDENCE_SENTENCE),
      `${agent} SKILL.md must not carry the managed-block sentence`);
  }
  // The managed block still carries LEAD_CONTRACT verbatim (the pin is untouched).
  assert.ok(managedBlock().includes(contract.LEAD_CONTRACT));
});

test('the write is ON by default and `=0` skips it, removing nothing', () => {
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  const target = path.join(claudeDir, 'CLAUDE.md');

  // Default ON: the block is written.
  const added = withFlag(undefined, () => ensureAgentMemoryInstructions(3457, { homeDir: home }))
    .find((row) => row.tool === 'Claude Code Memory Instructions');
  assert.equal(added.action, 'added');
  assert.equal(added.configPath, target);
  const written = fs.readFileSync(target, 'utf8');
  assert.ok(written.includes(PRECEDENCE_SENTENCE));

  // Opt out with a user-authored file: `=0` must not touch it.
  const custom = '# User rules\n\nKeep this exact line.\n';
  fs.writeFileSync(target, custom, 'utf8');
  const skipped = withFlag('0', () => ensureAgentMemoryInstructions(3457, { homeDir: home }))
    .find((row) => row.tool === 'Claude Code Memory Instructions');
  assert.equal(skipped.action, 'skipped');
  assert.equal(fs.readFileSync(target, 'utf8'), custom, 'the file is left byte-identical when opted out');

  // Opt out with a stale managed block: `=0` removes nothing.
  const stale = `# User rules\n\n${contract.buildManagedAgentInstructions({
    beginMarker: '<!-- memda-memory-routing:start -->',
    endMarker: '<!-- memda-memory-routing:end -->',
    stdioScript: '/tmp/old.js',
    mcpUrl: 'http://localhost:1/mcp',
  })}`;
  fs.writeFileSync(target, stale, 'utf8');
  const skippedStale = withFlag('0', () => ensureAgentMemoryInstructions(3457, { homeDir: home }))
    .find((row) => row.tool === 'Claude Code Memory Instructions');
  assert.equal(skippedStale.action, 'skipped');
  assert.equal(fs.readFileSync(target, 'utf8'), stale, 'a stale block is removed by nothing when opted out');

  // Flag back ON: the stale block is refreshed again.
  const refreshed = withFlag(undefined, () => ensureAgentMemoryInstructions(3457, { homeDir: home }))
    .find((row) => row.tool === 'Claude Code Memory Instructions');
  assert.equal(refreshed.action, 'updated');
  assert.ok(fs.readFileSync(target, 'utf8').includes(PRECEDENCE_SENTENCE));
});

test('a real change logs one line naming the file and the opt-out', () => {
  const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-managed-instructions-log-'));
  try {
    const claudeDir = path.join(home2, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const target = path.join(claudeDir, 'CLAUDE.md');

    const added = withFlag(undefined, () => captureWarnings(() => ensureAgentMemoryInstructions(3457, { homeDir: home2 })));
    assert.equal(added.length, 1, `exactly one notice per changed file; got ${JSON.stringify(added)}`);
    assert.ok(added[0].includes(target), 'the notice names the rewritten file');
    assert.ok(added[0].includes('Memda-managed'), 'the notice says the managed block was updated');
    assert.ok(added[0].includes(`${FLAG}=0`), 'the notice states how to opt out');

    // No change (already configured) => no second notice.
    const again = withFlag(undefined, () => captureWarnings(() => ensureAgentMemoryInstructions(3457, { homeDir: home2 })));
    assert.deepEqual(again, [], 'an unchanged block logs nothing');

    // Opted out => no notice, even though the block is stale.
    fs.writeFileSync(target, '<!-- memda-memory-routing:start -->\nstale\n<!-- memda-memory-routing:end -->\n', 'utf8');
    const off = withFlag('0', () => captureWarnings(() => ensureAgentMemoryInstructions(3457, { homeDir: home2 })));
    assert.deepEqual(off, [], 'an opted-out run logs nothing');
  } finally {
    try { fs.rmSync(home2, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
  }
});
