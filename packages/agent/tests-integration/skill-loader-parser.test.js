'use strict';
/**
 * skill-loader js-yaml parser swap (item #1).
 *
 * Verifies:
 *   - existing bundled SKILL.md files still parse to the same fields
 *   - malformed YAML surfaces a console.warn + getParseErrors() entry
 *     instead of being dropped silently
 *   - missing 'name' field is rejected with a diagnostic
 *   - missing frontmatter is rejected with a diagnostic
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const loader = require('../skills/skill-loader');

let tmpRoot;

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skill-loader-'));
});

after(() => {
  loader.reloadSkills();
  if (tmpRoot && fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function writeSkillMd(name, content) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content);
  return dir;
}

test('parseSkillMd: handles standard SKILL.md frontmatter (multi-line, nested, arrays)', () => {
  const content = `---
name: example
description: >
  A multi-line
  description that spans
  several lines.
version: 1.2.3
execution: script
entry: run.js
trigger:
  type: interval
  schedule: "every 30m"
permissions:
  - brain:read
  - brain:write
tags: [example, demo, test]
config:
  days_back:
    type: number
    default: 3
---

# Body content

Some markdown text here.`;

  const parsed = loader.parseSkillMd(content);
  assert.equal(parsed.meta.name, 'example');
  assert.match(parsed.meta.description, /multi-line/);
  assert.equal(parsed.meta.version, '1.2.3');
  assert.equal(parsed.meta.execution, 'script');
  assert.equal(parsed.meta.entry, 'run.js');
  assert.equal(parsed.meta.trigger.type, 'interval');
  assert.equal(parsed.meta.trigger.schedule, 'every 30m');
  assert.deepEqual(parsed.meta.permissions, ['brain:read', 'brain:write']);
  assert.deepEqual(parsed.meta.tags, ['example', 'demo', 'test']);
  assert.equal(parsed.meta.config.days_back.default, 3);
  assert.match(parsed.body, /^# Body content/);
});

test('loadSkill: malformed YAML surfaces parse error diagnostic, not silent null', () => {
  loader.reloadSkills();
  // Tab in indentation is a classic YAML failure case.
  const dir = writeSkillMd('bad-yaml', '---\nname: bad\ntrigger:\n\ttype: interval\n---\n\nbody\n');

  // Capture console.warn output
  const warns = [];
  const origWarn = console.warn;
  console.warn = (msg) => { warns.push(String(msg)); };

  try {
    const result = loader.loadSkill(dir, 'test');
    assert.equal(result, null, 'malformed skill returns null');
    assert.ok(
      warns.some(w => w.includes('YAML parse error')),
      `expected a YAML parse error warning; got: ${JSON.stringify(warns)}`
    );
    const errors = loader.getParseErrors();
    const skillMdPath = path.join(dir, 'SKILL.md');
    assert.ok(errors[skillMdPath], 'parse error recorded in getParseErrors()');
    assert.ok(errors[skillMdPath].reason, 'reason field populated');
  } finally {
    console.warn = origWarn;
  }
});

test('loadSkill: missing name field is rejected with diagnostic', () => {
  loader.reloadSkills();
  const dir = writeSkillMd('no-name', '---\ndescription: skill without a name\nversion: 1.0.0\n---\n\nbody\n');

  const warns = [];
  const origWarn = console.warn;
  console.warn = (msg) => { warns.push(String(msg)); };

  try {
    const result = loader.loadSkill(dir, 'test');
    assert.equal(result, null);
    assert.ok(
      warns.some(w => w.includes("missing required 'name' field")),
      `expected name-required warning; got: ${JSON.stringify(warns)}`
    );
    const errors = loader.getParseErrors();
    assert.ok(errors[path.join(dir, 'SKILL.md')]);
  } finally {
    console.warn = origWarn;
  }
});

test('loadSkill: missing frontmatter is rejected with diagnostic', () => {
  loader.reloadSkills();
  const dir = writeSkillMd('no-frontmatter', '# Just markdown\n\nNo frontmatter here.\n');

  const warns = [];
  const origWarn = console.warn;
  console.warn = (msg) => { warns.push(String(msg)); };

  try {
    const result = loader.loadSkill(dir, 'test');
    assert.equal(result, null);
    assert.ok(
      warns.some(w => w.includes('missing frontmatter')),
      `expected missing-frontmatter warning; got: ${JSON.stringify(warns)}`
    );
  } finally {
    console.warn = origWarn;
  }
});

test('loadSkill: external agent-compatible markdown loads without Memda frontmatter', () => {
  loader.reloadSkills();
  const dir = writeSkillMd('plain-codex', '# Plain Codex Skill\n\nUse codex instructions.\n');

  const warns = [];
  const origWarn = console.warn;
  console.warn = (msg) => { warns.push(String(msg)); };

  try {
    const result = loader.loadSkill(dir, 'codex-project');
    assert.equal(result.name, 'plain-codex');
    assert.equal(result.description, 'Plain Codex Skill');
    assert.equal(result.execution, 'agent');
    assert.equal(result.source, 'codex-project');
    assert.deepEqual(result.agents, ['codex']);
    assert.match(result.instructions, /Use codex instructions/);
    assert.deepEqual(warns, []);
    assert.equal(loader.getParseErrors()[path.join(dir, 'SKILL.md')], undefined);
  } finally {
    console.warn = origWarn;
  }
});

test('loadSkill: codex markdown skill loads without Memda frontmatter', () => {
  loader.reloadSkills();
  const dir = writeSkillMd('plain-codex', '# Plain Codex Skill\n\nUse codex instructions.\n');

  const warns = [];
  const origWarn = console.warn;
  console.warn = (msg) => { warns.push(String(msg)); };

  try {
    const result = loader.loadSkill(dir, 'codex-user');
    assert.equal(result.name, 'plain-codex');
    assert.equal(result.description, 'Plain Codex Skill');
    assert.equal(result.execution, 'agent');
    assert.equal(result.source, 'codex-user');
    assert.match(result.instructions, /Use codex instructions/);
    assert.deepEqual(warns, []);
    assert.equal(loader.getParseErrors()[path.join(dir, 'SKILL.md')], undefined);
  } finally {
    console.warn = origWarn;
  }
});

test('loadSkill: external malformed frontmatter falls back to markdown instructions', () => {
  loader.reloadSkills();
  const dir = writeSkillMd('legacy-claude', '---\nname: [bad\n---\n# Legacy Claude Skill\n\nUse legacy instructions.\n');

  const warns = [];
  const origWarn = console.warn;
  console.warn = (msg) => { warns.push(String(msg)); };

  try {
    const result = loader.loadSkill(dir, 'claude-user');
    assert.equal(result.name, 'legacy-claude');
    assert.equal(result.description, 'Legacy Claude Skill');
    assert.match(result.instructions, /Use legacy instructions/);
    assert.deepEqual(warns, []);
    assert.equal(loader.getParseErrors()[path.join(dir, 'SKILL.md')], undefined);
  } finally {
    console.warn = origWarn;
  }
});

test('loadSkill: a successful load clears any prior parse error for that path', () => {
  loader.reloadSkills();
  const dir = writeSkillMd('rebound', '---\nname: rebound\ndescription: ok now\n---\nbody\n');

  // First, write a bad version to populate the error map.
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: rebound\ntrigger:\n\ttype: x\n---\nbody\n');
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    loader.loadSkill(dir, 'test');
    assert.ok(loader.getParseErrors()[path.join(dir, 'SKILL.md')]);

    // Now fix it.
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: rebound\ndescription: fixed\n---\nbody\n');
    const result = loader.loadSkill(dir, 'test');
    assert.equal(result.name, 'rebound');
    assert.equal(result.description, 'fixed');
    assert.equal(loader.getParseErrors()[path.join(dir, 'SKILL.md')], undefined,
      'parse error should be cleared after successful load');
  } finally {
    console.warn = origWarn;
  }
});

test('loadAllSkills discovers codex, opencode, and agent-compatible project skill dirs', () => {
  loader.reloadSkills();
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-opencode-skills-'));
  const cwd = path.join(projectRoot, 'packages', 'app');
  try {
    fs.mkdirSync(path.join(projectRoot, '.git'), { recursive: true });
    fs.mkdirSync(path.join(cwd, '.codex', 'skills', 'codex-style'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.codex', 'skills', 'codex-style', 'SKILL.md'), [
      '---',
      'name: codex-style',
      'description: Codex project skill',
      '---',
      'Use codex style.',
    ].join('\n'));
    fs.mkdirSync(path.join(cwd, '.opencode', 'skills', 'opencode-style'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.opencode', 'skills', 'opencode-style', 'SKILL.md'), [
      '---',
      'name: opencode-style',
      'description: OpenCode project skill',
      '---',
      'Use opencode style.',
    ].join('\n'));
    fs.mkdirSync(path.join(cwd, '.codex', 'skills', 'codex-style'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.codex', 'skills', 'codex-style', 'SKILL.md'), [
      '---',
      'name: codex-style',
      'description: Codex project skill',
      '---',
      'Use codex style.',
    ].join('\n'));
    fs.mkdirSync(path.join(projectRoot, '.agents', 'skills', 'agent-style'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, '.agents', 'skills', 'agent-style', 'SKILL.md'), [
      '---',
      'name: agent-style',
      'description: Agent-compatible project skill',
      '---',
      'Use agent style.',
    ].join('\n'));

    loader.reloadSkills();
    const skills = loader.loadAllSkills(cwd);
    assert.ok(skills.some(skill => skill.name === 'codex-style' && skill.source === 'codex-project'));
    assert.ok(skills.some(skill => skill.name === 'opencode-style' && skill.source === 'opencode-project'));
    assert.ok(skills.some(skill => skill.name === 'agent-style' && skill.source === 'agents-project'));
  } finally {
    loader.reloadSkills();
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('filterSkillsForAgent filters before de-duping same-named skills', () => {
  loader.reloadSkills();
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-agent-skill-filter-'));
  const cwd = path.join(projectRoot, 'app');
  try {
    fs.mkdirSync(path.join(projectRoot, '.git'), { recursive: true });
    fs.mkdirSync(path.join(cwd, '.codex', 'skills', 'ship-it'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.codex', 'skills', 'ship-it', 'SKILL.md'), [
      '---',
      'name: shared-name',
      'description: Codex version',
      '---',
      'Codex instructions.',
    ].join('\n'));
    fs.mkdirSync(path.join(cwd, '.claude', 'skills', 'ship-it'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.claude', 'skills', 'ship-it', 'SKILL.md'), [
      '---',
      'name: shared-name',
      'description: Claude version',
      '---',
      'Claude instructions.',
    ].join('\n'));

    const entries = loader.loadAllSkillEntries(cwd);
    const codex = loader.filterSkillsForAgent(entries, 'codex').find(skill => skill.name === 'shared-name');
    const claude = loader.filterSkillsForAgent(entries, 'claude').find(skill => skill.name === 'shared-name');

    assert.equal(codex.description, 'Codex version');
    assert.equal(codex.source, 'codex-project');
    assert.equal(claude.description, 'Claude version');
    assert.equal(claude.source, 'claude-project');
  } finally {
    loader.reloadSkills();
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('loadAllSkills caches separately per workspace directory', () => {
  loader.reloadSkills();
  const firstRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skills-first-'));
  const secondRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skills-second-'));
  try {
    fs.mkdirSync(path.join(firstRoot, '.git'), { recursive: true });
    fs.mkdirSync(path.join(secondRoot, '.git'), { recursive: true });
    fs.mkdirSync(path.join(firstRoot, '.memda', 'skills', 'first-only'), { recursive: true });
    fs.writeFileSync(path.join(firstRoot, '.memda', 'skills', 'first-only', 'SKILL.md'), [
      '---',
      'name: first-only',
      'description: First workspace skill',
      '---',
      'First instructions.',
    ].join('\n'));
    fs.mkdirSync(path.join(secondRoot, '.memda', 'skills', 'second-only'), { recursive: true });
    fs.writeFileSync(path.join(secondRoot, '.memda', 'skills', 'second-only', 'SKILL.md'), [
      '---',
      'name: second-only',
      'description: Second workspace skill',
      '---',
      'Second instructions.',
    ].join('\n'));

    const first = loader.loadAllSkills(firstRoot);
    const second = loader.loadAllSkills(secondRoot);
    assert.ok(first.some(skill => skill.name === 'first-only'));
    assert.equal(first.some(skill => skill.name === 'second-only'), false);
    assert.ok(second.some(skill => skill.name === 'second-only'));
    assert.equal(second.some(skill => skill.name === 'first-only'), false);
  } finally {
    loader.reloadSkills();
    fs.rmSync(firstRoot, { recursive: true, force: true });
    fs.rmSync(secondRoot, { recursive: true, force: true });
  }
});

test('all bundled SKILL.md files parse without errors', () => {
  loader.reloadSkills();
  const bundledDir = loader.BUNDLED_DIR;
  if (!fs.existsSync(bundledDir)) {
    return; // skip if no bundled dir in this checkout
  }

  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const skills = loader.loadAllSkills();
    const bundled = skills.filter(s => s.source === 'bundled');
    assert.ok(bundled.length > 0, 'expected at least one bundled skill to load');
    for (const s of bundled) {
      assert.ok(s.name, `bundled skill missing name: ${s.dir}`);
      assert.ok(typeof s.description === 'string', `${s.name}: description not string`);
      assert.ok(typeof s.execution === 'string', `${s.name}: execution not string`);
    }
    // No parse errors for any bundled file.
    const errors = loader.getParseErrors();
    const bundledErrors = Object.entries(errors).filter(([p]) => p.includes('_bundled'));
    assert.equal(bundledErrors.length, 0,
      `bundled skills should not have parse errors; got: ${JSON.stringify(bundledErrors)}`);
  } finally {
    console.warn = origWarn;
  }
});
