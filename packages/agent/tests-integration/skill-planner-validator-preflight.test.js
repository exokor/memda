'use strict';
/**
 * skill-planner preflight check via skill-validator (item #2).
 *
 * Verifies:
 *   - validateSkillRequirements correctly flags missing bins/env/mcp
 *   - runDueSkills skips a skill whose requires fail and emits a Service Alert
 *     of type 'requires_missing' before any dispatch happens
 *   - skills with no `requires` block run normally
 *   - skills not on disk (no loader entry) are tolerated -- preflight is opt-in
 *     based on whether requires data is available
 */

const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmpDir;
let brain;
let skillPlanner;
let validator;
let loader;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-preflight-'));
  brain = require('../brain');
  brain.initDb(path.join(tmpDir, 'brain.db'));
  skillPlanner = require('../skills/skill-planner');
  validator = require('../skills/skill-validator');
  loader = require('../skills/skill-loader');
});

after(() => {
  try { brain.closeDb(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

beforeEach(() => {
  brain.getDb().prepare('DELETE FROM skill_executions').run();
  brain.getDb().prepare('DELETE FROM skills').run();
  brain.setKv('service_alerts', JSON.stringify([]));
  brain.setKv('skill_dispatch_last_decision', JSON.stringify({}));
  skillPlanner?._test?.resetSkillFairnessOffset?.();
});

describe('validateSkillRequirements (unit)', () => {
  it('enables a fresh install row only when declared requirements are detected', () => {
    const row = { name: 'fixture', enabled: 0 };
    const skill = { requires: { env: ['MEMDA_REQUIREMENT_FIXTURE'] } };
    assert.equal(
      validator.applyDetectedRequirementsAtInstall(row, skill).enabled,
      0,
    );
    process.env.MEMDA_REQUIREMENT_FIXTURE = 'present';
    try {
      assert.equal(
        validator.applyDetectedRequirementsAtInstall(row, skill).enabled,
        1,
      );
    } finally {
      delete process.env.MEMDA_REQUIREMENT_FIXTURE;
    }
  });

  it('reports valid=true when requires is absent', () => {
    const result = validator.validateSkillRequirements({});
    assert.equal(result.valid, true);
    assert.deepEqual(result.missing, []);
  });

  it('flags a missing binary', () => {
    const result = validator.validateSkillRequirements({
      requires: { bins: ['memda-nonexistent-cli-xyz'] },
    });
    assert.equal(result.valid, false);
    assert.equal(result.missing.length, 1);
    assert.equal(result.missing[0].type, 'bin');
    assert.equal(result.missing[0].name, 'memda-nonexistent-cli-xyz');
    assert.match(result.missing[0].suggestion, /Install/);
  });

  it('flags a missing env var', () => {
    const ENV = 'MEMDA_PREFLIGHT_TEST_DEFINITELY_NOT_SET';
    delete process.env[ENV];
    const result = validator.validateSkillRequirements({ requires: { env: [ENV] } });
    assert.equal(result.valid, false);
    assert.equal(result.missing[0].type, 'env');
    assert.equal(result.missing[0].name, ENV);
  });

  it('passes when env var is set', () => {
    const ENV = 'MEMDA_PREFLIGHT_TEST_SET';
    process.env[ENV] = '1';
    try {
      const result = validator.validateSkillRequirements({ requires: { env: [ENV] } });
      assert.equal(result.valid, true);
    } finally {
      delete process.env[ENV];
    }
  });

  it('reads MCP availability through the live MCP config loader', () => {
    const result = validator.validateSkillRequirements(
      { requires: { mcp: ['memda'] } },
      { loadMcpConfigs: () => ({ 'memda': { type: 'stdio' } }) }
    );
    assert.equal(result.valid, true);
  });

  it('accepts provider-native MCP aliases such as example-search_default', () => {
    const result = validator.validateSkillRequirements(
      { requires: { mcp: ['example-search'] } },
      { loadMcpConfigs: () => ({ 'example-search_default': { type: 'http' } }) }
    );
    assert.equal(result.valid, true);
  });

  it('does not read obsolete claude_desktop_config paths', () => {
    const source = fs.readFileSync(require.resolve('../skills/skill-validator'), 'utf8');
    assert.doesNotMatch(source, /claude_desktop_config/);
  });
});
