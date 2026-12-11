'use strict';

const { before, beforeEach, after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const chatModule = require('../chat');
const providerAvailability = require('../llm/provider-availability').default;

let testDir;

before(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-capabilities-'));
  brain.initDb(path.join(testDir, 'brain.db'));
  brain.setOwner('name', 'Test User');
});

beforeEach(() => {
  chatModule._setClient(null);
  providerAvailability.clear();
  brain.clearCurrentLocation();
});

after(() => {
  chatModule._setClient(null);
  providerAvailability.clear();
  try { brain.closeDb(); } catch {}
  try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
});

test('chat preloads explicitly requested skill instructions from dollar hints', async () => {
  let seenSystem = '';
  const progressEvents = [];
  chatModule._setClient({
    type: 'deepseek',
    async chat(req) {
      seenSystem = req.system;
      return {
        content: 'Sample summary complete.',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 1, output: 1 },
        model: req.model,
        provider: 'deepseek',
      };
    },
  });

  const skillRunner = {
    async listSkills() {
      return [
        { name: 'demo-workflow', description: 'Sample workflow', source: 'codex-user' },
      ];
    },
    async loadSkill(name) {
      return {
        success: true,
        skill: {
          name,
          source: 'codex-user',
          path: '/skills/demo-workflow/SKILL.md',
          instructions: 'Follow the sample checklist before starting.',
        },
      };
    },
  };

  brain.setCurrentLocation({
    label: 'Exampleville, Example Region, Exampleland',
    source: 'ip_inferred',
    precision: 'coarse',
    captured_at: new Date(Date.now() - 1000).toISOString(),
    expires_at: new Date(Date.now() + 3600000).toISOString(),
    permission_state: 'unknown',
  });

  const result = await chatModule.chat('$demo-workflow run the sample task', {
    session_id: 'chat-capability-dollar-skill',
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    onProgress: event => progressEvents.push(event),
    promptCapabilities: {
      skills: [{
        name: 'demo-workflow',
        available: true,
        source: 'codex-user',
        prefix: '$',
        agentType: 'codex',
      }],
      mcp: { servers: [], tools: [] },
    },
    skillRunner,
    mcpClient: null,
  });

  assert.equal(result.reply, 'Sample summary complete.');
  assert.deepEqual(progressEvents.filter(e => e.type === 'skill_loaded').map(e => ({
    skill: e.skill,
    source: e.source,
    prefix: e.prefix,
    summary: e.summary,
  })), [{
    skill: 'demo-workflow',
    source: 'codex-user',
    prefix: '$',
    summary: 'Loaded skill: demo-workflow',
  }]);
  assert.deepEqual(result.loadedSkills, [{
    name: 'demo-workflow',
    source: 'codex-user',
    prefix: '$',
    status: 'loaded',
    error: '',
  }]);
  assert.match(seenSystem, /# Dynamic Capabilities/);
  assert.match(seenSystem, /Loaded Requested Skill Instructions/);
  assert.match(seenSystem, /Follow the sample checklist before starting/);
  assert.match(seenSystem, /run_skill/);
  assert.match(seenSystem, /load_skill/);
});

test('chat returns an actionable reply when a requested skill cannot be resolved', async () => {
  let providerCalled = false;
  chatModule._setClient({
    type: 'deepseek',
    async chat() {
      providerCalled = true;
      return {
        content: 'provider should not be called',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 1, output: 1 },
        model: 'deepseek-v4-pro',
        provider: 'deepseek',
      };
    },
  });

  const result = await chatModule.chat('$missing-skill do the thing', {
    session_id: 'chat-capability-missing-skill',
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    skillRunner: {
      async listSkills() { return []; },
      async loadSkill() { throw new Error('should not load'); },
    },
    mcpClient: null,
  });

  assert.equal(providerCalled, false);
  assert.match(result.reply, /could not resolve/i);
  assert.match(result.reply, /\$missing-skill/);
  assert.match(result.reply, /Use `\$skill-name` for Codex skills/);
  assert.equal(result.errorType, 'skill_not_found');
});
