'use strict';

// The owner's standing rule is injected into every CTM instruction
// surface from ONE source (@memda/shared/real-life-rule). This file pins the four CODE producers --
// the lane brief, the review brief, the worker prompt (both profiles) and the worker role prompt --
// and the plugin tree the installer writes. With CTM_REAL_LIFE_RULE=0 every producer must render
// byte-for-byte what it rendered before the rule existed.
//
// The tests compare against the rule module's own strings, never a copy, so they cannot drift from it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { REAL_LIFE_RULE_TITLE, REAL_LIFE_RULE_LINES, renderRealLifeRule } = require('@memda/shared/real-life-rule');
const { renderLaneBrief } = require('../lib/program/lane-create');
const { reviewBriefFor } = require('../lib/program/lane-review');
const { buildWorkerPrompt } = require('../lib/create/resolve-launch-params');
const { buildWorkerRoleArgs } = require('../lib/create/worker-role-profile');
const installer = require('../lib/coding-cli-skill-installer');
const ctmPlugin = require('../lib/ctm-plugin');

/** Run `fn` with CTM_REAL_LIFE_RULE forced, restoring the previous value (never leave env set). */
function withRuleFlag(value, fn) {
  const saved = process.env.CTM_REAL_LIFE_RULE;
  if (value === undefined) delete process.env.CTM_REAL_LIFE_RULE;
  else process.env.CTM_REAL_LIFE_RULE = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_REAL_LIFE_RULE;
    else process.env.CTM_REAL_LIFE_RULE = saved;
  }
}

const RULE_LINES = renderRealLifeRule({ heading: '' }).split('\n');
const ruleLineSet = new Set(RULE_LINES);

function laneBrief(args = {}) {
  return renderLaneBrief({
    program: { id: 'prg_1', label: 'Program Example' }, laneSlug: 'lane-one', ticketId: 'lane_1',
    laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 'the scope', sourceMd: 'the source',
    rulings: [], modelChoice: { model: 'm', tier: 'default' }, harness: 'claude-code',
    machine: 'example', workspace: { kind: 'git', path: '/repo/lane-one', branch: 'lane-one-abc123' },
    ...args,
  });
}

// ── The lane brief carries the titled rule before its scope ───────────────────────────────

test('renderLaneBrief carries the titled rule, after the header and before "## Scope"', () => {
  const brief = laneBrief();
  const lines = brief.split('\n');
  const titled = renderRealLifeRule({ heading: '## ' }).split('\n');
  const titleAt = lines.indexOf(`## ${REAL_LIFE_RULE_TITLE}`);
  const scopeAt = lines.indexOf('## Scope');
  assert.ok(titleAt > 0, 'the titled rule line is present');
  assert.ok(scopeAt > titleAt, 'the rule appears before the scope block');
  assert.deepEqual(lines.slice(titleAt, titleAt + titled.length), titled, 'the rule body is verbatim');
  // Nothing between the header and the rule but the one separator blank line.
  assert.equal(lines[titleAt - 1], '', 'one blank line above the rule');
  assert.equal(lines[titleAt + titled.length], '', 'one blank line below the rule');
});

// ── Both worker prompts carry the rule as their second line ───────────────────────────────

test('buildWorkerPrompt puts the rule on lines 2-10 for implementation and review', () => {
  for (const profile of ['implementation', 'review']) {
    const prompt = buildWorkerPrompt({ briefPath: '/tmp/brief.md', cwd: '/tmp/wt', reportPath: '/tmp/report.md', profile });
    const lines = prompt.split('\n');
    assert.match(lines[0], /Read the brief at \/tmp\/brief\.md first/, `${profile}: line 1 is the brief pointer`);
    assert.equal(lines[1], REAL_LIFE_RULE_TITLE, `${profile}: line 2 is the rule title`);
    assert.deepEqual(lines.slice(2, 10), [...REAL_LIFE_RULE_LINES], `${profile}: lines 3-10 are the rule body, exact`);
  }
});

// ── Both role prompts carry the rule's first line ─────────────────────────────────────────

test('buildWorkerRoleArgs appends the rule sentence to both role prompts', () => {
  for (const profile of ['implementation', 'review']) {
    const role = JSON.parse(buildWorkerRoleArgs({ allowedTools: ['Read'], reportPath: '/tmp/report.md', profile })[1])['ctm-implementation-worker'];
    assert.ok(role.prompt.includes(REAL_LIFE_RULE_LINES[0]), `${profile}: the rule's first line is present`);
    assert.match(role.prompt, /see the standing rule in your brief/, `${profile}: the sentence points at the brief`);
    // The role prompt stays a per-profile constant: no absolute path, no per-worker byte.
    assert.equal(/(?:^|\s)\//.test(role.prompt), false, `${profile}: still no absolute path`);
  }
});

// ── The flag off is byte-for-byte the pre-change output ───────────────────────────────────

test('CTM_REAL_LIFE_RULE=0 renders every producer exactly as before the rule', () => {
  // Lane brief: the flagged render is the rule-on render with the inserted block removed.
  const briefOn = laneBrief();
  const briefOff = withRuleFlag('0', () => laneBrief());
  assert.equal(briefOff.includes(REAL_LIFE_RULE_TITLE), false, 'no title with the flag off');
  assert.equal(briefOff, briefOn.replace(`${renderRealLifeRule({ heading: '## ' })}\n\n`, ''), 'flag off == rule removed');

  // Review brief.
  const reviewInput = { lane: { slug: 'lane-one', ticketId: 'lane_1', laneClass: 'risky', repoRoot: '/repo/lane-one' }, report: { state: 'ready', summary: 's' }, criteria: [] };
  const reviewOn = reviewBriefFor(reviewInput);
  const reviewOff = withRuleFlag('0', () => reviewBriefFor(reviewInput));
  assert.equal(reviewOff.includes(REAL_LIFE_RULE_TITLE), false, 'no title with the flag off');
  assert.equal(reviewOff, reviewOn.replace(`${renderRealLifeRule({ heading: '' })}\n`, ''), 'flag off == rule removed');

  // Worker prompt, both profiles.
  for (const profile of ['implementation', 'review']) {
    const opts = { briefPath: '/tmp/brief.md', cwd: '/tmp/wt', reportPath: '/tmp/report.md', profile };
    const on = buildWorkerPrompt(opts);
    const off = withRuleFlag('0', () => buildWorkerPrompt(opts));
    assert.equal(off.includes(REAL_LIFE_RULE_TITLE), false, `${profile}: no title with the flag off`);
    assert.equal(off, on.split('\n').filter((line) => !ruleLineSet.has(line)).join('\n'), `${profile}: flag off == rule lines removed`);
  }

  // Worker role prompt, both profiles.
  for (const profile of ['implementation', 'review']) {
    const role = (v) => JSON.parse(buildWorkerRoleArgs({ allowedTools: ['Read'], reportPath: '/tmp/report.md', profile })[1])['ctm-implementation-worker'].prompt;
    const on = role();
    const off = withRuleFlag('0', () => role());
    assert.equal(off.includes(REAL_LIFE_RULE_LINES[0]), false, `${profile}: no rule line with the flag off`);
    assert.equal(off, on.split('\n').slice(0, -1).join('\n'), `${profile}: flag off == the last line removed`);
  }
});

// ── The plugin tree the installer writes carries the block ────────────────────────────────

test('ensureCtmPluginTree writes SKILL.md files that carry the rule block', async (t) => {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-real-life-')));
  t.after(() => { ctmPlugin._resetForTests(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const tree = await ctmPlugin.ensureCtmPluginTree({
    dataDir, packageVersion: '9.9.9', templatesRoot: installer._internals.BUNDLED_TEMPLATES_ROOT,
  });
  const block = require('@memda/shared/real-life-rule').renderRealLifeRuleBlock();
  for (const agent of ['claude', 'codex']) {
    for (const name of tree.skills) {
      const file = path.join(tree.treeDir, agent, 'skills', name, 'SKILL.md');
      assert.ok(fs.existsSync(file), `${agent}/${name}: SKILL.md exists`);
      assert.ok(fs.readFileSync(file, 'utf8').includes(block), `${agent}/${name}: carries the rule block verbatim`);
    }
  }
});
