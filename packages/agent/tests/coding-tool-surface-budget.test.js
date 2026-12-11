'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ToolRegistry,
  SKILL_HOT_SET_MAX,
  SKILL_DEFINITION_BYTE_CEILING,
  selectHotSkills,
} = require('../coding/tool-registry');

function fixtureSkills(count = 500) {
  return Array.from({ length: count }, (_, index) => ({
    name: `skill-${String(index).padStart(3, '0')}`,
    description: `Skill ${index} ${'x'.repeat(1400)}`,
    ownership: index % 5 === 0 ? 'borrowed' : 'owned',
    source: index % 5 === 0 ? 'codex-user' : 'bundled',
    last_run_at: index % 7 === 0 ? `2026-07-${String((index % 28) + 1).padStart(2, '0')}T00:00:00.000Z` : null,
    input_schema: {
      type: 'object',
      properties: {
        value: { type: 'string', description: `Value for skill ${index}` },
      },
    },
  }));
}

test('selectHotSkills is deterministic and prioritizes explicit, recent owned, owned, borrowed', () => {
  const skills = [
    { name: 'borrowed-explicit', ownership: 'borrowed' },
    { name: 'owned-z', ownership: 'owned' },
    { name: 'owned-a', ownership: 'owned' },
    { name: 'owned-recent', ownership: 'owned', last_run_at: '2026-07-29T00:00:00.000Z' },
    { name: 'borrowed-a', ownership: 'borrowed' },
  ];
  const args = {
    skills,
    promptHints: ['borrowed-explicit'],
    recentRuns: { 'owned-recent': '2026-07-29T00:00:00.000Z' },
    max: 4,
  };

  const first = selectHotSkills(args).map((skill) => skill.name);
  const second = selectHotSkills({
    ...args,
    skills: [...skills].reverse(),
  }).map((skill) => skill.name);

  assert.deepEqual(first, ['borrowed-explicit', 'owned-recent', 'owned-a', 'owned-z']);
  assert.deepEqual(second, first);
});

test('real ToolRegistry keeps a 500-skill catalog under the definition budget', async () => {
  const skills = fixtureSkills();
  const skillRunner = {
    listSkills: async () => skills,
    loadSkill: async (name) => ({ success: true, skill: { name, instructions: 'Use it.' } }),
    run: async (name, args) => ({ success: true, name, args }),
  };
  const registry = new ToolRegistry({ skillRunner });
  const definitions = await registry.getDefinitions({});
  const skillDefinitions = definitions.filter((definition) =>
    definition.name === 'load_skill'
    || definition.name === 'read_skill_file'
    || definition.name === 'skill'
    || definition.name === 'skill_search'
    || definition.name.startsWith('skill__')
  );
  const bytes = Buffer.byteLength(JSON.stringify(skillDefinitions));

  assert.ok(
    skillDefinitions.length <= SKILL_HOT_SET_MAX + 3,
    `expected <= ${SKILL_HOT_SET_MAX + 3} definitions, got ${skillDefinitions.length}`
  );
  assert.ok(
    bytes <= SKILL_DEFINITION_BYTE_CEILING,
    `expected <= ${SKILL_DEFINITION_BYTE_CEILING} bytes, got ${bytes}`
  );
  assert.equal(skillDefinitions.filter((definition) => definition.name.startsWith('skill__')).length, 7);
  assert.ok(skillDefinitions.some((definition) => definition.name === 'skill_search'));
});

test('a pathological skill schema cannot exceed the prompt-surface byte ceiling', async () => {
  const skills = fixtureSkills(20);
  skills[0].input_schema = {
    type: 'object',
    properties: {
      value: {
        type: 'string',
        description: 'oversized '.repeat(3000),
      },
    },
  };
  const registry = new ToolRegistry({
    skillRunner: { listSkills: async () => skills },
  });

  const definitions = await registry.getDefinitions({});
  const skillDefinitions = definitions.filter((definition) =>
    definition.name === 'load_skill'
    || definition.name === 'read_skill_file'
    || definition.name === 'skill'
    || definition.name === 'skill_search'
    || definition.name.startsWith('skill__')
  );

  assert.ok(
    Buffer.byteLength(JSON.stringify(skillDefinitions)) <= SKILL_DEFINITION_BYTE_CEILING
  );
});

test('prompt-named borrowed skill is admitted to the hot set and remains executable', async () => {
  const calls = [];
  const skills = [
    ...fixtureSkills(30),
    {
      name: 'bond-relative-value',
      description: 'Analyze relative value across bonds.',
      ownership: 'borrowed',
      source: 'codex-user',
      input_schema: { type: 'object', properties: {} },
    },
  ];
  const skillRunner = {
    listSkills: async () => skills,
    run: async (name, args) => {
      calls.push({ name, args });
      return { success: true };
    },
  };
  const registry = new ToolRegistry({ skillRunner });

  const definitions = await registry.getDefinitions({
    promptCapabilities: {
      skills: [{ name: 'bond-relative-value', available: true, source: 'codex-user' }],
    },
  });
  const named = definitions.find((definition) => definition.name === 'skill__bond_relative_value');

  assert.ok(named, 'explicitly requested borrowed skill must be in the hot set');
  assert.deepEqual(await registry.execute(named.name, { issuer: 'ACME' }), { success: true });
  assert.deepEqual(calls, [{ name: 'bond-relative-value', args: { issuer: 'ACME' } }]);
});

test('skill_search searches the full catalog rather than only the hot set', async () => {
  const skills = [
    ...fixtureSkills(30),
    {
      name: 'municipal-bond-screen',
      description: 'Screen municipal credit and tax-adjusted yield.',
      ownership: 'borrowed',
      source: 'codex-user',
    },
  ];
  const registry = new ToolRegistry({
    skillRunner: { listSkills: async () => skills },
  });
  await registry.getDefinitions({});

  const result = await registry.execute('skill_search', {
    query: 'municipal tax adjusted',
    ownership: 'borrowed',
    limit: 5,
  });

  assert.equal(result.success, true);
  assert.equal(result.total, 1);
  assert.deepEqual(result.skills.map((skill) => skill.name), ['municipal-bond-screen']);
});
