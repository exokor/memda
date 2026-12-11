'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const brain = require('../brain.js');

let testDir;
let testDbPath;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skills-test-'));
  testDbPath = path.join(testDir, 'test-brain.db');
  brain.initDb(testDbPath);
  brain.setOwner('name', 'Test User');
}

function teardownTestDb() {
  try { brain.closeDb(); } catch (_) {}
  if (testDir && fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

// ── Brain Skills CRUD ────────────────────────────────────────────

describe('Skills CRUD', () => {
  before(() => setupTestDb());
  after(() => teardownTestDb());

  it('insertSkill creates a skill and returns id', () => {
    const result = brain.insertSkill({
      name: 'test-skill',
      description: 'A test skill',
      trigger_type: 'interval',
      trigger_config: JSON.stringify({ interval_ms: 60000 }),
      prompt_template: 'Do something',
    });
    assert.ok(result.id, 'should return an id');
  });

  it('insertSkill honors an explicit enabled=0', () => {
    const result = brain.insertSkill({
      name: 'disabled-at-insert',
      description: 'Disabled before first run',
      enabled: 0,
    });
    assert.equal(brain.getSkill(result.id).enabled, 0);
  });

  it('getSkill retrieves the created skill', () => {
    const skill = brain.getSkillByName('test-skill');
    assert.ok(skill);
    assert.equal(skill.name, 'test-skill');
    assert.equal(skill.description, 'A test skill');
    assert.equal(skill.enabled, 1);
    assert.equal(skill.success_count, 0);
    assert.equal(skill.failure_count, 0);
  });

  it('listSkills returns all skills', () => {
    const skills = brain.listSkills({});
    assert.ok(skills.length >= 1);
  });

  it('listSkills filters by enabled', () => {
    brain.insertSkill({ name: 'disabled-skill', description: 'disabled' });
    const skill = brain.getSkillByName('disabled-skill');
    brain.updateSkill(skill.id, { enabled: 0 });

    const enabled = brain.listSkills({ enabled: 1 });
    const disabled = brain.listSkills({ enabled: 0 });
    assert.ok(enabled.every(s => s.enabled === 1));
    assert.ok(disabled.every(s => s.enabled === 0));
    assert.ok(disabled.length >= 1);
  });

  it('updateSkillStats increments success_count', () => {
    const skill = brain.getSkillByName('test-skill');
    brain.updateSkillStats(skill.id, true);
    const updated = brain.getSkill(skill.id);
    assert.equal(updated.success_count, 1);
    assert.equal(updated.last_result, 'success');
    assert.ok(updated.last_run);
  });

  it('updateSkillStats increments failure_count', () => {
    const skill = brain.getSkillByName('test-skill');
    brain.updateSkillStats(skill.id, false);
    const updated = brain.getSkill(skill.id);
    assert.equal(updated.failure_count, 1);
    assert.equal(updated.last_result, 'failure');
  });

  it('insertSkillExecution creates an execution record', () => {
    const skill = brain.getSkillByName('test-skill');
    const result = brain.insertSkillExecution({
      skill_id: skill.id,
      status: 'success',
      memories_created: 3,
      duration_ms: 1500,
    });
    assert.ok(result.id);
  });

  it('listSkillExecutions returns executions for a skill', () => {
    const skill = brain.getSkillByName('test-skill');
    const execs = brain.listSkillExecutions({ skill_id: skill.id, limit: 10 });
    assert.ok(execs.length >= 1);
    assert.equal(execs[0].status, 'success');
    assert.equal(execs[0].memories_created, 3);
  });

  it('insertSkill with duplicate name throws', () => {
    assert.throws(() => brain.insertSkill({ name: 'test-skill', description: 'dup' }));
  });

  it('updateSkill rejects invalid fields', () => {
    const skill = brain.getSkillByName('test-skill');
    assert.throws(() => brain.updateSkill(skill.id, { id: 'evil' }), /Invalid update fields/);
  });
});

// ── Tool Executor ────────────────────────────────────────────────

describe('Tool Executor', () => {
  const { executeTool, getToolDefinitions } = require('../skills/tool-executor');

  it('getToolDefinitions returns array of tools', () => {
    const defs = getToolDefinitions();
    assert.ok(defs.length >= 3, `Expected at least 3 tools, got ${defs.length}`);
    const names = defs.map(d => d.name);
    assert.ok(names.includes('http_fetch'));
    assert.ok(names.includes('read_file'));
    assert.ok(names.includes('shell_exec'));
  });

  it('executeTool returns error for unknown tool', async () => {
    const result = await executeTool('nonexistent', {});
    assert.equal(result.success, false);
    assert.ok(result.error.includes('Unknown tool'));
  });

  it('executeTool read_file returns error for nonexistent file', async () => {
    const result = await executeTool('read_file', { file_path: '/nonexistent/path/file.txt' });
    assert.equal(result.success, false);
    assert.ok(result.error);
  });

  it('executeTool shell_exec with echo returns stdout', async () => {
    const result = await executeTool('shell_exec', { command: 'echo', args: ['hello'] });
    assert.equal(result.success, true);
    assert.ok(result.result.stdout.includes('hello'));
  });

  it('executeTool shell_exec rejects disallowed command', async () => {
    const result = await executeTool('shell_exec', { command: 'rm', args: ['-rf', '/'] });
    assert.equal(result.success, false);
    assert.ok(result.error.includes('not allowed'));
  });

  it('executeTool shell_exec rejects command without name', async () => {
    const result = await executeTool('shell_exec', { command: '' });
    assert.equal(result.success, false);
    assert.ok(result.error.includes('required'));
  });

  it('executeTool shell_exec refuses a path, even one ending in an allowed name', async () => {
    const result = await executeTool('shell_exec', { command: '/tmp/x/cat', args: ['/etc/hosts'] });
    assert.equal(result.success, false);
    assert.match(result.error, /not a path/);
  });

  it('executeTool shell_exec no longer allows curl or find', async () => {
    for (const command of ['curl', 'find']) {
      const result = await executeTool('shell_exec', { command, args: [] });
      assert.equal(result.success, false, command);
      assert.ok(result.error.includes('not allowed'), command);
    }
  });

  it('executeTool shell_exec runs ls from its fixed binary', async () => {
    const result = await executeTool('shell_exec', { command: 'ls', args: ['/'] });
    assert.equal(result.success, true, result.error);
    assert.ok(result.result.stdout.length > 0);
  });

  it('executeTool http_fetch rejects non-http URLs', async () => {
    const result = await executeTool('http_fetch', { url: 'file:///etc/passwd' });
    assert.equal(result.success, false);
    assert.ok(result.error.includes('Only http/https'));
  });

  it('executeTool read_file rejects paths outside home', async () => {
    const result = await executeTool('read_file', { file_path: '/etc/passwd' });
    assert.equal(result.success, false);
    assert.ok(result.error.includes('home directory'));
  });
});

// ── Claude Code Reader ────────────────────────────────────────────

describe('Claude Code Reader', () => {
  const { readMcpConfig, readClaudeSkills, suggestSkillsFromClaudeCode } = require('../skills/claude-code-reader');

  it('readMcpConfig returns an array', () => {
    const configs = readMcpConfig();
    assert.ok(Array.isArray(configs));
  });

  it('readClaudeSkills returns an array', () => {
    const skills = readClaudeSkills();
    assert.ok(Array.isArray(skills));
  });

  it('suggestSkillsFromClaudeCode returns object with expected keys', () => {
    const result = suggestSkillsFromClaudeCode();
    assert.ok(result);
    assert.ok(Array.isArray(result.mcpServers));
    assert.ok(Array.isArray(result.claudeSkills));
    assert.ok(Array.isArray(result.suggestions));
  });
});
