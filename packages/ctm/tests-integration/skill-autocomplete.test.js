'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const skills = require('../lib/skill-autocomplete');

function writeSkill(dir, name, frontmatter = {}) {
  const skillDir = path.join(dir, name);
  fs.mkdirSync(skillDir, { recursive: true });
  const fields = {
    name,
    description: `${name} description`,
    ...frontmatter,
  };
  const yaml = Object.entries(fields)
    .map(([key, value]) => `${key}: ${Array.isArray(value) ? `[${value.join(', ')}]` : value}`)
    .join('\n');
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `---\n${yaml}\n---\n# ${name}\n`);
}

test('CTM skill autocomplete loads workspace skills without importing Memda modules', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-skill-autocomplete-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    skills.reloadSkills();
  });

  fs.writeFileSync(path.join(dir, '.git'), '');
  writeSkill(path.join(dir, '.codex', 'skills'), 'codex-only');
  writeSkill(path.join(dir, '.claude', 'skills'), 'claude-only');
  writeSkill(path.join(dir, '.agents', 'skills'), 'shared-agent', { agents: ['codex', 'claude'] });
  skills.reloadSkills();

  const entries = skills.loadAllSkillEntries(dir);
  const codex = skills.filterSkillsForAgent(entries, 'codex').map((s) => s.name);
  const claude = skills.filterSkillsForAgent(entries, 'claude').map((s) => s.name);

  assert.ok(codex.includes('codex-only'));
  assert.ok(codex.includes('shared-agent'));
  assert.equal(codex.includes('claude-only'), false);
  assert.ok(claude.includes('claude-only'));
  assert.ok(claude.includes('shared-agent'));
  assert.equal(claude.includes('codex-only'), false);
});

test('CTM skill autocomplete parses folded frontmatter descriptions', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-skill-frontmatter-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    skills.reloadSkills();
  });

  fs.writeFileSync(path.join(dir, '.git'), '');
  const skillDir = path.join(dir, '.codex', 'skills', 'folded-desc');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `---
name: folded-desc
description: >-
  First line
  second line
---
# folded-desc
`);
  skills.reloadSkills();

  const skill = skills.filterSkillsForAgent(skills.loadAllSkillEntries(dir), 'codex')
    .find((entry) => entry.name === 'folded-desc');

  assert.equal(skill.description, 'First line second line');
});

test('CTM skill autocomplete parses list frontmatter metadata', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-skill-metadata-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    skills.reloadSkills();
  });

  fs.writeFileSync(path.join(dir, '.git'), '');
  const skillDir = path.join(dir, '.codex', 'skills', 'finish-worktree');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `---
name: finish-worktree
description: Finish local work
capabilities:
  - git.review
  - git.commit
  - git.merge.main
invocation: $
---
# finish-worktree
`);
  skills.reloadSkills();

  const skill = skills.filterSkillsForAgent(skills.loadAllSkillEntries(dir), 'codex')
    .find((entry) => entry.name === 'finish-worktree');

  assert.deepEqual(skill.capabilities, ['git.review', 'git.commit', 'git.merge.main']);
  assert.equal(skill.invocation, '$');
});

test('Memda bundled skills include the Auto Manager query skill', () => {
  skills.reloadSkills();
  const entries = skills.loadAllSkillEntries();
  const querySkill = skills.filterSkillsForAgent(entries, 'memda')
    .find((entry) => entry.name === 'query');

  assert.ok(querySkill);
  assert.equal(querySkill.invocation, '/');
  assert.equal(querySkill.execution, 'ctm-manager');
  assert.ok(querySkill.capabilities.includes('smart-routing.query'));
});

test('skill autocomplete ranks typed name prefixes above popular fuzzy matches', () => {
  const items = [
    { name: 'alpha-app-submission', source: 'codex-user', frequency: 999 },
    { name: 'beta-meeting-action-items', source: 'codex-user', frequency: 500 },
    { name: 'ctm-perf', source: 'codex-user', frequency: 50 },
    { name: 'ctm-dev', source: 'codex-user', frequency: 1 },
    { name: 'ctm-render-test', source: 'codex-user', frequency: 2 },
  ];

  const ranked = skills.filterAndSortSkillAutocompleteItems(items, 'ctm', 'codex')
    .map((item) => item.name);

  assert.deepEqual(ranked.slice(0, 3), ['ctm-dev', 'ctm-perf', 'ctm-render-test']);
  assert.ok(ranked.indexOf('alpha-app-submission') > ranked.indexOf('ctm-render-test'));
  assert.ok(ranked.indexOf('beta-meeting-action-items') > ranked.indexOf('ctm-render-test'));
});

test('skill autocomplete treats exact hyphenated skill input as authoritative', () => {
  const items = [
    { name: 'ctm-perf', source: 'codex-user', frequency: 500 },
    { name: 'ctm-dev', source: 'codex-user', frequency: 1 },
    { name: 'alpha-app-submission', source: 'codex-user', frequency: 999 },
  ];

  const ranked = skills.filterAndSortSkillAutocompleteItems(items, '$ctm-dev', 'codex')
    .map((item) => item.name);

  assert.deepEqual(ranked, ['ctm-dev']);
  assert.deepEqual(skills.skillAutocompleteMatch('ctm-dev', 'ctm-dev'), {
    tier: 0,
    index: 0,
    gap: 0,
    lengthDelta: 0,
  });
});

test('skill autocomplete keeps usage as a tiebreaker only after match quality', () => {
  const items = [
    { name: 'build-commit-message', source: 'codex-user', frequency: 1 },
    { name: 'tl-commit', source: 'codex-user', frequency: 40 },
    { name: 'writing-commit-messages', source: 'codex-user', frequency: 100 },
    { name: 'customer-ticket-migration', source: 'codex-user', frequency: 1000 },
  ];

  const ranked = skills.filterAndSortSkillAutocompleteItems(items, 'commit', 'codex')
    .map((item) => item.name);

  assert.deepEqual(ranked.slice(0, 3), ['tl-commit', 'build-commit-message', 'writing-commit-messages']);
  assert.equal(ranked.at(-1), 'customer-ticket-migration');
});

// ---------------------------------------------------------------------------------------------
// The autocomplete's ONE new question — does the request name a session that runs on a REMOTE machine?
//
// A hub session whose work happens on a box (lib/remote-machine-create.js's mirror map) has a skill
// list that is not this hub's: names the box refused must not be offered, and names only that box has
// must be. The machine reader is INJECTED (lib/skill-autocomplete-query.js's configure/deps seam), so
// these tests never load the registry, and the db is a two-method stub for the one statement the query
// runs — no temp sqlite, no real `~/.claude` writes, no socket.
// ---------------------------------------------------------------------------------------------

const autocompleteQuery = require('../lib/skill-autocomplete-query');

/** The query runs exactly ONE statement (the skill_usage read), so this is the whole db contract. */
function fakeSkillUsageDb(rows = []) {
  return {
    statements: [],
    prepare(sql) {
      this.statements.push(sql);
      return { all: () => rows.slice() };
    },
  };
}

/** Two usage rows: one the machine held back, one that is fine everywhere. */
const USAGE_ROWS = [
  { skill_name: 'gone-skill', frequency: 9, last_used_at: 0 },
  { skill_name: 'keep-skill', frequency: 4, last_used_at: 0 },
];

/** The block shape: `heldBack` is what the box refused, `onBox` is what it has. */
const MACHINE_SKILLS_BLOCK = {
  heldBack: [
    { agent: 'claude', kind: 'skill', name: 'gone-skill', reason: 'platform' },
    { agent: 'codex', kind: 'skill', name: 'other-skill', reason: 'hub_home_path' },
  ],
  onBox: [
    { agent: 'claude', name: 'box-only', state: 'new_on_box', boxHash: 'sha256:x' },
    { agent: 'claude', name: 'box-same', state: 'same', boxHash: 'sha256:y', hubHash: 'sha256:y' },
    { agent: 'claude', name: 'box-shadow', state: 'shadows_hub', boxHash: 'sha256:z', hubHash: 'sha256:w', baseHash: 'sha256:z' },
    { agent: 'claude', name: 'gone-skill', state: 'new_on_box', boxHash: 'sha256:g' },
  ],
};

/** A reader pair in exactly the shape the production deps have (getMachineForSession + skillsFor). */
function fakeMachineReader({ machine = { instanceId: 'box-a', displayName: 'box-a' }, skills = MACHINE_SKILLS_BLOCK } = {}) {
  const calls = { sessions: [], machines: [] };
  return {
    calls,
    deps: {
      getMachineForSession(sessionId) { calls.sessions.push(sessionId); return machine; },
      skillsFor(instanceId) { calls.machines.push(instanceId); return skills; },
    },
  };
}

// The skill loader also reads the USER-level skill homes (HOME/.claude, CODEX_HOME, DSH_HOME, ...). A
// real box has its own skills there, and the query keeps only the top 20, so a test that compares two
// query paths would depend on how many skills the machine's user has. Point every home at the test's
// own temp dir for the test's lifetime (restored in t.after), so only the fixture's skills exist.
const SKILL_HOME_VARS = ['HOME', 'USERPROFILE', 'CODEX_HOME', 'DSH_HOME', 'DSH_AGENTS_HOME'];
function isolateSkillHomes(t, dir) {
  const saved = SKILL_HOME_VARS.map((name) => [name, process.env[name]]);
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  for (const name of SKILL_HOME_VARS) process.env[name] = name === 'DSH_AGENTS_HOME' ? path.join(home, '.agents') : home;
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

test('a null machine view is a pass-through — the same rows, in the same order', () => {
  const items = [{ name: 'a', source: 'skill' }, { name: 'b', source: 'session' }];
  assert.deepEqual(autocompleteQuery.applyMachineSkillView(items, null), items);
  assert.deepEqual(autocompleteQuery.applyMachineSkillView(items, { instanceId: 'x', skills: null }), items);
  assert.deepEqual(autocompleteQuery.applyMachineSkillView(items, undefined), items);
});

test('held-back names drop, box-local names are added as source:box', () => {
  const items = [
    { name: 'gone-skill', source: 'session' },
    { name: 'keep-skill', source: 'skill' },
  ];
  const out = autocompleteQuery.applyMachineSkillView(items, {
    instanceId: 'box-a', displayName: 'box-a', skills: MACHINE_SKILLS_BLOCK,
  });
  const byName = new Map(out.map((item) => [item.name, item]));

  assert.equal(byName.has('gone-skill'), false, 'the box held it back, so it is not on that machine');
  assert.ok(byName.has('keep-skill'), 'an untouched name survives');
  // `new_on_box` and `shadows_hub` are both "the box has its own copy"; `same` is already the hub's.
  assert.equal(byName.get('box-only').source, 'box');
  assert.deepEqual(byName.get('box-only').agents, ['claude']);
  assert.equal(byName.get('box-shadow').source, 'box');
  assert.equal(byName.has('box-same'), false, '`same` is the hub copy the list already carries');
  assert.equal(byName.has('gone-skill'), false, 'a held-back name is never re-added by the onBox half');
  assert.equal(items.length, 2, 'the caller\'s array is never mutated');
});

test('a local session (or none at all) resolves to no view', () => {
  const reader = fakeMachineReader({ machine: null });
  assert.equal(autocompleteQuery.machineSkillViewFor('local-session', reader.deps), null);
  assert.equal(autocompleteQuery.machineSkillViewFor('', reader.deps), null);
  assert.equal(autocompleteQuery.machineSkillViewFor(undefined, reader.deps), null);
  assert.deepEqual(reader.calls.sessions, ['local-session'], 'only a real session id is looked up');
  // A machine whose row has no skills block yet (never pushed, never read) is "no extra filtering".
  assert.equal(autocompleteQuery.machineSkillViewFor('s', fakeMachineReader({ skills: null }).deps), null);
});

test('a reader fault is no filtering, never a broken list', () => {
  const reader = fakeMachineReader();
  const view = autocompleteQuery.machineSkillViewFor('remote-session', reader.deps);
  assert.equal(view.instanceId, 'box-a');
  assert.equal(view.displayName, 'box-a');
  assert.deepEqual(reader.calls.machines, ['box-a']);

  const broken = {
    getMachineForSession() { throw new Error('registry exploded'); },
    skillsFor() { return MACHINE_SKILLS_BLOCK; },
  };
  assert.equal(autocompleteQuery.machineSkillViewFor('remote-session', broken), null);
});

test('a local session returns exactly what the machine-free path returned', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-skill-autocomplete-'));
  isolateSkillHomes(t, dir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = fakeSkillUsageDb(USAGE_ROWS);

  const baseline = autocompleteQuery.querySkillAutocomplete(db, { cwd: dir, query: '', includeSessionSeen: true });
  const withLocalSession = autocompleteQuery.querySkillAutocomplete(db, {
    cwd: dir, query: '', includeSessionSeen: true, sessionId: 'local-session',
  }, fakeMachineReader({ machine: null }).deps);
  assert.deepEqual(withLocalSession, baseline, 'naming a local session changes nothing');
  // …and the stub really is feeding the list, so "unchanged" is not "empty".
  assert.ok(baseline.some((item) => item.name === 'keep-skill'));
  assert.ok(baseline.some((item) => item.name === 'gone-skill'), 'a name the machine held back IS in the local list');
});

test('a remote session drops what the box held back and gains the box-only names', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-skill-autocomplete-'));
  isolateSkillHomes(t, dir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = fakeSkillUsageDb(USAGE_ROWS);
  const reader = fakeMachineReader();

  const baseline = autocompleteQuery.querySkillAutocomplete(db, { cwd: dir, query: '', includeSessionSeen: true });
  const remote = autocompleteQuery.querySkillAutocomplete(db, {
    cwd: dir, query: '', includeSessionSeen: true, sessionId: 'remote-session',
  }, reader.deps);

  assert.deepEqual(reader.calls.sessions, ['remote-session']);
  assert.deepEqual(reader.calls.machines, ['box-a']);
  const names = remote.map((item) => item.name);
  assert.equal(names.includes('gone-skill'), false, 'the box held it back, so it is not offered');
  assert.ok(names.includes('keep-skill'), 'the rest of the hub list is untouched');
  assert.deepEqual(remote.filter((item) => item.source === 'box').map((item) => item.name),
    ['box-only', 'box-shadow'], 'the box-local names, and only those, are added');
  // The result is exactly the pure filter over the local rows — the wiring adds no second rule.
  assert.deepEqual(
    remote.map((item) => item.name).sort(),
    autocompleteQuery.applyMachineSkillView(baseline, {
      instanceId: 'box-a', displayName: 'box-a', skills: MACHINE_SKILLS_BLOCK,
    }).map((item) => item.name).sort(),
  );
});

test('configure() carries the reader when no deps are passed, and clearing it restores today', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-skill-autocomplete-'));
  isolateSkillHomes(t, dir);
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    autocompleteQuery.configure(null);
  });
  const db = fakeSkillUsageDb(USAGE_ROWS);
  const reader = fakeMachineReader();

  autocompleteQuery.configure(reader.deps);
  const configured = autocompleteQuery.querySkillAutocomplete(db, {
    cwd: dir, query: '', includeSessionSeen: true, sessionId: 'remote-session',
  });
  assert.ok(configured.some((item) => item.name === 'box-only'), 'the configured reader was used');
  assert.equal(configured.some((item) => item.name === 'gone-skill'), false);

  autocompleteQuery.configure(null);
  const local = autocompleteQuery.querySkillAutocomplete(db, {
    cwd: dir, query: '', includeSessionSeen: true, sessionId: 'remote-session',
  });
  assert.ok(local.some((item) => item.name === 'gone-skill'), 'with the seam cleared, nothing is filtered');
});
