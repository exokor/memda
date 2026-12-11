'use strict';

// The DeepSeek Harness (`dsh`) joins the composer's skill autocomplete.
// dsh reads `<name>/SKILL.md` from
// <project>/.dsh/skills, <project>/.agents/skills, $DSH_HOME/skills (default ~/.dsh/skills) and
// $DSH_AGENTS_HOME/skills (default: the shared ~/.agents/skills; a relocated one is dsh-only) -- the same set lib/skill-autocomplete-query.js
// feeds the composer: loadAllSkillEntries(cwd) then filterSkillsForAgent(entries, agent).
//
// Every root here is a temp dir; the real ~/.dsh, ~/.agents, ~/.codex and ~/.claude are never read
// (env is set in before() and restored in after(), per the test-hygiene rules).
//
// The CTM plugin tree is the second source of entries -- added by
// lib/skill-autocomplete.js, built into a temp data dir by the test below.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const autocomplete = require('../lib/skill-autocomplete');
const ctmPlugin = require('../lib/ctm-plugin');
const resolver = require('../lib/skill-intent-resolver');

const ENV_KEYS = ['HOME', 'USERPROFILE', 'DSH_HOME', 'DSH_AGENTS_HOME', 'CODEX_HOME'];

let savedEnv = {};
let home = '';
let project = '';
let dshHome = '';
let dshAgentsHome = '';
let codexHome = '';

function writeSkill(dir, name, description) {
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`);
}

function names(skills) {
  return skills.map((skill) => skill.name);
}

before(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skill-autocomplete-home-')));
  project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skill-autocomplete-project-')));
  dshHome = path.join(home, 'dsh-home');
  dshAgentsHome = path.join(home, 'dsh-agents-home');
  codexHome = path.join(home, 'codex-home');
  process.env.HOME = home;
  process.env.DSH_HOME = dshHome;
  process.env.DSH_AGENTS_HOME = dshAgentsHome;
  process.env.CODEX_HOME = codexHome;
  // A .git dir ends projectAncestors() at the temp project, so no real ancestor is walked.
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  writeSkill(path.join(dshHome, 'skills'), 'dsh-user-skill', 'from $DSH_HOME/skills');
  writeSkill(path.join(dshAgentsHome, 'skills'), 'dsh-agents-skill', 'from $DSH_AGENTS_HOME/skills');
  writeSkill(path.join(project, '.dsh', 'skills'), 'dsh-project-skill', 'from <project>/.dsh/skills');
  writeSkill(path.join(project, '.agents', 'skills'), 'dsh-agents-project-skill', 'from <project>/.agents/skills');
  writeSkill(path.join(codexHome, 'skills'), 'codex-user-skill', 'from $CODEX_HOME/skills');
  writeSkill(path.join(home, '.claude', 'skills'), 'claude-user-skill', 'from ~/.claude/skills');
  autocomplete.reloadSkills();
});

after(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  autocomplete.reloadSkills();
  for (const dir of [home, project]) fs.rmSync(dir, { recursive: true, force: true });
});

test('normalizeSkillAgentType maps dsh and the harness name to dsh', () => {
  assert.equal(autocomplete.normalizeSkillAgentType('dsh'), 'dsh');
  assert.equal(autocomplete.normalizeSkillAgentType('DSH'), 'dsh');
  assert.equal(autocomplete.normalizeSkillAgentType('deepseek-harness'), 'dsh');
  // Unchanged neighbours.
  assert.equal(autocomplete.normalizeSkillAgentType('codex'), 'codex');
  assert.equal(autocomplete.normalizeSkillAgentType('claude-code'), 'claude');
});

test('a dsh session lists $DSH_HOME/skills, <project>/.dsh/skills and the .agents roots', () => {
  const skills = autocomplete.loadAllSkillEntries(project);
  // filterSkillsForAgent returns a name-sorted, name-deduped list (its own contract).
  assert.deepEqual(names(autocomplete.filterSkillsForAgent(skills, 'dsh')), [
    'dsh-agents-project-skill',
    'dsh-agents-skill',
    'dsh-project-skill',
    'dsh-user-skill',
  ]);
  const byName = new Map(autocomplete.filterSkillsForAgent(skills, 'dsh').map((s) => [s.name, s]));
  assert.equal(byName.get('dsh-project-skill').source, 'dsh-project');
  assert.equal(byName.get('dsh-user-skill').source, 'dsh-user');
  assert.equal(byName.get('dsh-agents-project-skill').source, 'agents-project');
  assert.equal(byName.get('dsh-agents-skill').source, 'dsh-user', 'a relocated DSH_AGENTS_HOME is a dsh-only root');
  // A dsh session never sees another CLI's own root.
  assert.ok(!byName.has('codex-user-skill'));
  assert.ok(!byName.has('claude-user-skill'));
});

test('a dsh session falls back to ~/.dsh/skills and ~/.agents/skills with no env override', () => {
  delete process.env.DSH_HOME;
  delete process.env.DSH_AGENTS_HOME;
  try {
    const dirs = autocomplete.skillSearchLocations(project).map((loc) => loc.dir);
    assert.ok(dirs.includes(path.join(home, '.dsh', 'skills')), '~/.dsh/skills is a dsh root');
    assert.ok(dirs.includes(path.join(home, '.agents', 'skills')), '~/.agents/skills is a shared root');
  } finally {
    process.env.DSH_HOME = dshHome;
    process.env.DSH_AGENTS_HOME = dshAgentsHome;
  }
});

test('the Claude and Codex lists are unchanged by the dsh roots', () => {
  const skills = autocomplete.loadAllSkillEntries(project);
  assert.deepEqual(names(autocomplete.filterSkillsForAgent(skills, 'claude')), [
    'claude-user-skill',
    'dsh-agents-project-skill',
  ]);
  assert.deepEqual(names(autocomplete.filterSkillsForAgent(skills, 'codex')), [
    'codex-user-skill',
    'dsh-agents-project-skill',
  ]);
  assert.equal(autocomplete.isSkillCompatibleWithAgent({ source: 'agents-project' }, 'dsh'), true);
  assert.equal(autocomplete.isSkillCompatibleWithAgent({ source: 'dsh-user' }, 'codex'), false);
  assert.equal(autocomplete.isSkillCompatibleWithAgent({ source: 'dsh-user' }, 'dsh'), true);
});

test('dsh ranks its own project and user roots ahead of the shared .agents roots', () => {
  assert.equal(autocomplete.skillSourcePriorityForAgent('dsh-project', 'dsh'), 0);
  assert.equal(autocomplete.skillSourcePriorityForAgent('dsh-user', 'dsh'), 1);
  assert.equal(autocomplete.skillSourcePriorityForAgent('agents-project', 'dsh'), 2);
  assert.equal(autocomplete.skillSourcePriorityForAgent('agents-user', 'dsh'), 3);
  assert.equal(autocomplete.skillSourcePriorityForAgent('dsh-user', 'claude'), 20);
});

// The composer
// lists the CTM plugin's skills under the name the host resolves them by — `ctm:sa`, `ctm:delegate`,
// `ctm:fleet-sync` (the plugin is `ctm`),
// never the bare names a stale copy under a harness skill root would win — and the composer inserts the
// host's own invocation prefix (`/` claude, `$` codex).
//
// The tree is built into a temp data dir from the repo's own templates (the bytes the install ships).
// Nothing here writes a skill root: no ~/.claude, no ~/.codex, and the tree is dropped in finally.
test('a built CTM plugin tree lists ctm:sa and ctm:delegate with source ctm-plugin', async () => {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-plugin-tree-')));
  try {
    const tree = await ctmPlugin.ensureCtmPluginTree({ dataDir, packageVersion: '0.0.0-test' });
    assert.equal(ctmPlugin.getCtmPluginTree(), tree, 'ensure() publishes the tree this process lists');
    assert.deepEqual(tree.skills, ['delegate', 'fleet-sync', 'sa']);
    autocomplete.reloadSkills();

    const skills = autocomplete.loadAllSkillEntries(project);
    const forClaude = new Map(autocomplete.filterSkillsForAgent(skills, 'claude').map((s) => [s.name, s]));
    assert.equal(forClaude.get('ctm:sa').source, 'ctm-plugin');
    assert.equal(forClaude.get('ctm:delegate').source, 'ctm-plugin');
    assert.equal(forClaude.get('ctm:fleet-sync').source, 'ctm-plugin');
    assert.equal(
      forClaude.get('ctm:sa').filePath,
      path.join(tree.claudePluginDir, 'skills', 'sa', 'SKILL.md'),
    );
    // Both harnesses list every name; dsh, which CTM ships no plugin for, lists none of them.
    const forCodex = new Map(autocomplete.filterSkillsForAgent(skills, 'codex').map((s) => [s.name, s]));
    assert.equal(forCodex.get('ctm:sa').source, 'ctm-plugin');
    assert.equal(forCodex.get('ctm:delegate').source, 'ctm-plugin');
    assert.equal(forCodex.get('ctm:fleet-sync').source, 'ctm-plugin');
    const forDsh = names(autocomplete.filterSkillsForAgent(skills, 'dsh'));
    assert.ok(!forDsh.includes('ctm:sa') && !forDsh.includes('ctm:delegate'));
    // The qualified name is the ONLY name the plugin adds: no bare `sa`/`delegate` entry appears.
    assert.ok(!forClaude.has('sa') && !forClaude.has('delegate') && !forClaude.has('fleet-sync'));
    assert.ok(!forCodex.has('sa') && !forCodex.has('delegate') && !forCodex.has('fleet-sync'));

    // The prefix the composer inserts comes from the host, not from the entry.
    assert.equal(resolver.assessSkillForIntent(forClaude.get('ctm:sa'), { agent: 'claude' }).prefix, '/');
    assert.equal(resolver.assessSkillForIntent(forCodex.get('ctm:sa'), { agent: 'codex' }).prefix, '$');
    assert.equal(resolver.assessSkillForIntent(forCodex.get('ctm:delegate'), { agent: 'codex' }).prefix, '$');
  } finally {
    ctmPlugin._resetForTests();
    autocomplete.reloadSkills();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// The plugin tree is CTM's own install for that harness, so it ranks with the user's own
// `<agent>-user` root — above the shared `.agents` roots, and never below a stale copy.
test('the ctm-plugin source ranks with the agent user root, for claude and codex only', () => {
  assert.equal(autocomplete.skillSourcePriorityForAgent('ctm-plugin', 'claude'), autocomplete.skillSourcePriorityForAgent('claude-user', 'claude'));
  assert.equal(autocomplete.skillSourcePriorityForAgent('ctm-plugin', 'codex'), autocomplete.skillSourcePriorityForAgent('codex-user', 'codex'));
  assert.equal(autocomplete.skillSourcePriorityForAgent('ctm-plugin', 'dsh'), 20);
  assert.equal(autocomplete.isSkillCompatibleWithAgent({ source: 'ctm-plugin' }, 'claude'), true);
  assert.equal(autocomplete.isSkillCompatibleWithAgent({ source: 'ctm-plugin' }, 'codex'), true);
  assert.equal(autocomplete.isSkillCompatibleWithAgent({ source: 'ctm-plugin' }, 'dsh'), false);
});
