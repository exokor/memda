'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.MEMDA_RECOVERY_LOG = '0';

const loader = require('../skills/skill-loader');
const {
  clearDiagnostics,
  listDiagnostics,
} = require('../plugins/diagnostics');

let roots = [];

function tempRoot(prefix = 'memda-loader-ownership-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function writeSkill(dir, meta = {}, body = 'Use the fixture instructions.') {
  fs.mkdirSync(dir, { recursive: true });
  const frontmatter = [
    '---',
    `name: ${meta.name || path.basename(dir)}`,
    `description: ${meta.description || 'A sufficiently descriptive fixture skill'}`,
  ];
  if (meta.agents) {
    frontmatter.push(`agents: [${meta.agents.join(', ')}]`);
  }
  if (meta.compatibility) {
    frontmatter.push(`compatibility: ${meta.compatibility}`);
  }
  frontmatter.push('---', body);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), frontmatter.join('\n'));
}

describe('skill loader ownership and discovery', () => {
  beforeEach(() => {
    loader.reloadSkills();
    clearDiagnostics();
  });

  afterEach(() => {
    loader.reloadSkills();
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('foreign source defaults no longer claim Memda compatibility', () => {
    assert.deepEqual(loader.skillCompatibleAgentsForSource('codex-user'), ['codex']);
    assert.deepEqual(loader.skillCompatibleAgentsForSource('claude-project'), ['claude']);
    assert.deepEqual(loader.skillCompatibleAgentsForSource('opencode-user'), ['opencode']);
    assert.deepEqual(loader.skillCompatibleAgentsForSource('gemini-project'), ['gemini']);
    assert.deepEqual(
      loader.skillCompatibleAgentsForSource('agents-user'),
      ['claude', 'codex', 'gemini', 'opencode'],
    );
  });

  it('an explicit compatibility string adopts a foreign skill', () => {
    const root = tempRoot();
    const dir = path.join(root, 'declared-memda');
    writeSkill(dir, { compatibility: 'Memda' });
    const skill = loader.loadSkill(dir, 'codex-user');
    assert.equal(skill._ownership.owned, true);
    assert.equal(skill._ownership.reason, 'declared_agent');
    assert.deepEqual(skill.agents, ['memda']);
  });

  it('an explicit other-agent declaration borrows an owned-directory skill', () => {
    const root = tempRoot();
    const dir = path.join(root, 'declared-codex');
    writeSkill(dir, { agents: ['codex'] });
    const skill = loader.loadSkill(dir, 'user');
    assert.equal(skill._ownership.owned, false);
    assert.equal(skill._ownership.reason, 'declared_other_agent');
  });

  it('loadOwnedSkills includes declared foreign skills and excludes undeclared foreign skills', () => {
    const root = tempRoot();
    fs.mkdirSync(path.join(root, '.git'));
    writeSkill(path.join(root, '.memda', 'skills', 'owned-local'));
    writeSkill(path.join(root, '.memda', 'skills', 'declared-away'), { agents: ['codex'] });
    writeSkill(path.join(root, '.codex', 'skills', 'borrowed-local'));
    writeSkill(path.join(root, '.codex', 'skills', 'declared-local'), { agents: ['memda'] });

    const names = new Set(loader.loadOwnedSkills(root).map(skill => skill.name));
    assert.equal(names.has('owned-local'), true);
    assert.equal(names.has('declared-local'), true);
    assert.equal(names.has('borrowed-local'), false);
    assert.equal(names.has('declared-away'), false);
  });

  it('loadAllSkillEntriesWithOwnership stamps every raw entry', () => {
    const root = tempRoot();
    fs.mkdirSync(path.join(root, '.git'));
    writeSkill(path.join(root, '.memda', 'skills', 'owned-entry'));
    writeSkill(path.join(root, '.codex', 'skills', 'borrowed-entry'));

    const entries = loader.loadAllSkillEntriesWithOwnership(root)
      .filter(skill => ['owned-entry', 'borrowed-entry'].includes(skill.name));
    assert.equal(entries.length, 2);
    assert.equal(entries.find(skill => skill.name === 'owned-entry')._ownership.owned, true);
    assert.equal(entries.find(skill => skill.name === 'borrowed-entry')._ownership.owned, false);
  });

  it('owned entries win same-name collisions and emit a shadow diagnostic', () => {
    const root = tempRoot();
    fs.mkdirSync(path.join(root, '.git'));
    writeSkill(
      path.join(root, '.codex', 'skills', 'skill-creator'),
      { name: 'skill-creator', description: 'Borrowed collision fixture description' },
    );

    const winner = loader.loadAllSkills(root).find(skill => skill.name === 'skill-creator');
    assert.ok(winner);
    assert.equal(winner.source, 'bundled');
    assert.ok(
      listDiagnostics({ component: 'skills.ownership' })
        .some(item => item.message.includes('Shadowed skill "skill-creator"')),
    );
  });

  it('metadata-only loading omits instructions, hashes content, and caps injected metadata', () => {
    const root = tempRoot();
    const dir = path.join(root, 'oversized');
    const name = `name-${'x'.repeat(80)}`;
    const description = 'd'.repeat(1200);
    writeSkill(dir, { name, description });

    const originalWarn = console.warn;
    console.warn = () => {};
    let skill;
    try {
      skill = loader.loadSkillMetaOnly(dir, 'user');
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(skill);
    assert.equal(Object.hasOwn(skill, 'instructions'), false);
    assert.equal(skill.name.length, 64);
    assert.equal(skill.description.length, 1024);
    assert.match(skill.contentHash, /^[a-f0-9]{64}$/);
    const messages = listDiagnostics({ component: 'skills.loader' })
      .map(item => item.message);
    assert.ok(messages.some(message => message.includes('name capped at 64')));
    assert.ok(messages.some(message => message.includes('description capped at 1024')));
  });

  it('follows symlinked skill directories', () => {
    const root = tempRoot();
    const targetRoot = tempRoot('memda-loader-symlink-target-');
    writeSkill(path.join(targetRoot, 'symlinked-skill'));
    fs.symlinkSync(
      path.join(targetRoot, 'symlinked-skill'),
      path.join(root, 'symlinked-skill'),
      'dir',
    );

    const skills = loader.loadSkillsFromDir(root, 'codex-user');
    assert.ok(skills.some(skill => skill.name === 'symlinked-skill'));
  });

  it('scans one extra directory level for plugin-layout skills', () => {
    const root = tempRoot();
    writeSkill(path.join(root, 'plugin-package', 'nested-skill'));
    const skills = loader.loadSkillsFromDir(root, 'codex-user');
    assert.ok(skills.some(skill => skill.name === 'nested-skill'));
  });
});
