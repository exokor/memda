'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { filterToolsForSkill } = require('../skills/skill-executor');
const { fetchSkillRegistry } = require('../skills/skill-registry-fetch');

test('filterToolsForSkill enforces allowed_tools metadata', () => {
  const tools = [
    { name: 'read_file' },
    { name: 'write_file' },
    { name: 'mcp__memda__search_memories' },
  ];
  const filtered = filterToolsForSkill(tools, {
    name: 'reader',
    allowed_tools: ['read_file', 'mcp__memda__search_memories'],
  });
  assert.deepEqual(filtered.map((tool) => tool.name), ['read_file', 'mcp__memda__search_memories']);
});

test('fetchSkillRegistry writes validated skills inside the registry dir', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skill-registry-'));
  const index = {
    skills: [{
      name: 'demo-skill',
      skillMd: [
        '---',
        'name: demo-skill',
        'description: Demo skill',
        'execution: agent',
        '---',
        '',
        'Do the demo.',
      ].join('\n'),
      files: [{ path: 'references/details.md', content: 'detail' }],
    }],
  };
  const fetchImpl = async () => ({ ok: true, text: async () => JSON.stringify(index) });

  try {
    const result = await fetchSkillRegistry({
      registryUrl: 'https://registry.example/index.json',
      allowlist: 'https://registry.example',
      registryDir: dir,
      fetchImpl,
    });
    assert.equal(result.count, 1);
    assert.equal(fs.existsSync(path.join(dir, 'demo-skill', 'SKILL.md')), true);
    assert.equal(fs.readFileSync(path.join(dir, 'demo-skill', 'references', 'details.md'), 'utf8'), 'detail');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
