'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parsePromptCapabilityHints,
  resolvePromptCapabilities,
  buildCapabilityContext,
  loadRequestedSkillInstructions,
} = require('../coding/prompt-capabilities');
const skillLoader = require('../skills/skill-loader');
const { buildAgentSystemPrompt } = require('../coding-prompts');

test('parsePromptCapabilityHints finds explicit skills without shell env vars', () => {
  const hints = parsePromptCapabilityHints('Use $focus-mode and @skill/ctm-dev with $DEV_CTM_PORT untouched.');

  assert.deepEqual(hints.skills.sort(), ['ctm-dev', 'focus-mode']);
});

test('resolvePromptCapabilities treats slash-prefixed skill calls as skill hints only when available', async () => {
  const resolved = await resolvePromptCapabilities({
    prompt: 'Use /focus-mode, then inspect /tmp/project.',
    cwd: '/repo',
    agentType: 'memda',
    skillLoader: {
      loadAllSkillEntries: () => [
        { name: 'focus-mode', description: 'Focus mode workflow', source: 'claude-user', agents: ['claude', 'memda'], filePath: '/skills/focus-mode/SKILL.md' },
      ],
      loadProjectSkills: () => [],
      filterSkillsForAgent: skillLoader.filterSkillsForAgent,
      isSkillCompatibleWithAgent: skillLoader.isSkillCompatibleWithAgent,
    },
  });

  assert.equal(resolved.skills.length, 1);
  assert.equal(resolved.skills[0].name, 'focus-mode');
  assert.equal(resolved.skills[0].requestedName, 'focus-mode');
  assert.equal(resolved.skills[0].available, true);
});

test('resolvePromptCapabilities does not treat builtin slash commands as skills', async () => {
  const resolved = await resolvePromptCapabilities({
    prompt: 'Run /review, then use /focus-mode if needed.',
    cwd: '/repo',
    agentType: 'memda',
    skillLoader: {
      loadAllSkillEntries: () => [
        { name: 'review', description: 'Should not shadow /review', source: 'codex-user', agents: ['memda'], filePath: '/skills/review/SKILL.md' },
        { name: 'focus-mode', description: 'Focus mode workflow', source: 'claude-user', agents: ['claude', 'memda'], filePath: '/skills/focus-mode/SKILL.md' },
      ],
      loadProjectSkills: () => [],
      filterSkillsForAgent: skillLoader.filterSkillsForAgent,
      isSkillCompatibleWithAgent: skillLoader.isSkillCompatibleWithAgent,
    },
  });

  assert.deepEqual(resolved.skills.map(skill => skill.name), ['focus-mode']);
});

test('resolvePromptCapabilities uses $ for Codex skills and / for Claude skills with the same name', async () => {
  const resolved = await resolvePromptCapabilities({
    prompt: 'Use $shared-skill and /shared-skill.',
    cwd: '/repo',
    agentType: 'memda',
    skillLoader: {
      loadAllSkillEntries: () => [
        { name: 'shared-skill', description: 'Codex version', source: 'codex-user', filePath: '/codex/shared/SKILL.md' },
        { name: 'shared-skill', description: 'Claude version', source: 'claude-user', filePath: '/claude/shared/SKILL.md' },
      ],
      loadProjectSkills: () => [],
      filterSkillsForAgent: skillLoader.filterSkillsForAgent,
      isSkillCompatibleWithAgent: skillLoader.isSkillCompatibleWithAgent,
    },
  });

  assert.deepEqual(resolved.skills.map(skill => [skill.prefix, skill.source, skill.description]), [
    ['$', 'codex-user', 'Codex version'],
    ['/', 'claude-user', 'Claude version'],
  ]);
});

test('resolvePromptCapabilities reports missing explicit prefixed skills', async () => {
  const resolved = await resolvePromptCapabilities({
    prompt: 'Use $missing-codex and /missing-claude.',
    cwd: '/repo',
    agentType: 'memda',
    skillLoader: {
      loadAllSkillEntries: () => [],
      loadProjectSkills: () => [],
      filterSkillsForAgent: skillLoader.filterSkillsForAgent,
      isSkillCompatibleWithAgent: skillLoader.isSkillCompatibleWithAgent,
    },
  });

  assert.deepEqual(resolved.skills.map(skill => ({
    name: skill.name,
    prefix: skill.prefix,
    agentType: skill.agentType,
    available: skill.available,
  })), [
    { name: 'missing-codex', prefix: '$', agentType: 'codex', available: false },
    { name: 'missing-claude', prefix: '/', agentType: 'claude', available: false },
  ]);
});

test('parsePromptCapabilityHints finds embedded skill XML names', () => {
  const hints = parsePromptCapabilityHints('<skill><name>tl-commit</name><path>/tmp/SKILL.md</path></skill>');

  assert.deepEqual(hints.skills, ['tl-commit']);
});

test('parsePromptCapabilityHints finds MCP server and named tool references', () => {
  const hints = parsePromptCapabilityHints('Use memda MCP and mcp:github.search_repositories plus mcp__linear__list_issues.');

  assert.ok(hints.mcpServers.includes('memda'));
  assert.ok(hints.mcpServers.includes('github'));
  assert.ok(hints.mcpServers.includes('linear'));
  assert.ok(hints.mcpTools.some(tool => tool.server === 'github' && tool.tool === 'search-repositories'));
  assert.ok(hints.mcpTools.some(tool => tool.server === 'linear' && tool.tool === 'list-issues'));
});

test('resolvePromptCapabilities marks requested skills available from loader', async () => {
  const resolved = await resolvePromptCapabilities({
    prompt: 'Please use $focus-mode.',
    cwd: '/repo',
    skillLoader: {
      loadAllSkills: () => [
        { name: 'focus-mode', description: 'Focus mode workflow', source: 'user', filePath: '/skills/focus-mode/SKILL.md' },
      ],
      loadProjectSkills: () => [],
    },
  });

  assert.equal(resolved.skills.length, 1);
  assert.equal(resolved.skills[0].available, true);
  assert.equal(resolved.skills[0].source, 'user');
});

test('resolvePromptCapabilities trusts configured skillRunner skill listings without source metadata', async () => {
  const resolved = await resolvePromptCapabilities({
    prompt: 'Please use $runner-skill.',
    cwd: '/repo',
    skillLoader: {
      loadAllSkills: () => [],
      loadProjectSkills: () => [],
      isSkillCompatibleWithAgent: skillLoader.isSkillCompatibleWithAgent,
    },
    skillRunner: {
      listSkills: async () => [
        { name: 'runner-skill', description: 'Runner public skill definition' },
      ],
    },
  });

  assert.equal(resolved.skills.length, 1);
  assert.equal(resolved.skills[0].name, 'runner-skill');
  assert.equal(resolved.skills[0].available, true);
  assert.equal(resolved.skills[0].description, 'Runner public skill definition');
});

test('resolvePromptCapabilities filters requested skills for the target agent', async () => {
  const resolved = await resolvePromptCapabilities({
    prompt: 'Please use $shared-name.',
    cwd: '/repo',
    agentType: 'codex',
    skillLoader: {
      loadAllSkillEntries: () => [
        { name: 'shared-name', description: 'Claude workflow', source: 'claude-user', filePath: '/claude/SKILL.md' },
        { name: 'shared-name', description: 'Codex workflow', source: 'codex-user', filePath: '/codex/SKILL.md' },
      ],
      loadProjectSkills: () => [],
      filterSkillsForAgent: skillLoader.filterSkillsForAgent,
      isSkillCompatibleWithAgent: skillLoader.isSkillCompatibleWithAgent,
    },
  });

  assert.equal(resolved.skills.length, 1);
  assert.equal(resolved.skills[0].available, true);
  assert.equal(resolved.skills[0].source, 'codex-user');
  assert.equal(resolved.skills[0].description, 'Codex workflow');
});

test('buildCapabilityContext teaches load_skill vs skill execution', () => {
  const context = buildCapabilityContext({
    skills: [{ name: 'focus-mode', available: true, description: 'Workflow', source: 'user' }],
    loadedSkills: [{
      name: 'focus-mode',
      source: 'user',
      instructions: 'Read the builder journal before starting.',
    }],
    mcp: { servers: ['memda'], tools: [{ server: 'memda', tool: 'memda-search-sessions' }] },
  });

  assert.match(context, /# Dynamic Capabilities/);
  assert.match(context, /Loaded Requested Skill Instructions/);
  assert.match(context, /Read the builder journal/);
  assert.match(context, /load_skill/);
  assert.match(context, /skill__name/);
  assert.match(context, /mcp_call/);
  assert.match(context, /memda/);
});

test('loadRequestedSkillInstructions preloads explicitly requested skill bodies', async () => {
  const resolution = await loadRequestedSkillInstructions({
    skills: [{ name: 'focus-mode', available: true, source: 'codex-user' }],
    mcp: { servers: [], tools: [] },
  }, {
    loadSkill: async (name, args) => ({
      success: true,
      skill: {
        name,
        source: 'codex-user',
        path: '/skills/focus-mode/SKILL.md',
        instructions: `loaded ${name} ${args.max_bytes}`,
      },
    }),
  }, { maxBytes: 1234 });

  assert.equal(resolution.loadedSkills.length, 1);
  assert.equal(resolution.loadedSkills[0].name, 'focus-mode');
  assert.equal(resolution.loadedSkills[0].source, 'codex-user');
  assert.match(resolution.loadedSkills[0].instructions, /loaded focus-mode 1234/);
});

test('loadRequestedSkillInstructions loads the resolved skill path when names collide', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-cap-path-'));
  try {
    const codexDir = path.join(tmp, 'codex');
    const claudeDir = path.join(tmp, 'claude');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, 'SKILL.md'), '---\nname: shared-skill\n---\nCodex body\n');
    fs.writeFileSync(path.join(claudeDir, 'SKILL.md'), '---\nname: shared-skill\n---\nClaude body\n');

    const resolution = await loadRequestedSkillInstructions({
      skills: [{
        name: 'shared-skill',
        available: true,
        source: 'claude-user',
        path: path.join(claudeDir, 'SKILL.md'),
        prefix: '/',
        agentType: 'claude',
      }],
    }, null);

    assert.equal(resolution.loadedSkills[0].source, 'claude-user');
    assert.match(resolution.loadedSkills[0].instructions, /Claude body/);
    assert.doesNotMatch(resolution.loadedSkills[0].instructions, /Codex body/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildAgentSystemPrompt injects dynamic capability context as channel context', () => {
  const prompt = buildAgentSystemPrompt({
    resolvedCwd: '/repo',
    runtimeContext: {
      promptCapabilities: {
        skills: [{ name: 'tl-commit', available: true, description: 'Review and commit', source: 'user' }],
        loadedSkills: [{ name: 'tl-commit', source: 'user', instructions: 'Run the TL review before commit.' }],
        mcp: { servers: ['github'], tools: [] },
      },
    },
  });

  assert.match(prompt, /# Dynamic Capabilities/);
  assert.match(prompt, /tl-commit/);
  assert.match(prompt, /Run the TL review before commit/);
  assert.match(prompt, /github/);
});
