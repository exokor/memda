'use strict';
/** SKILL.md metadata fields with production readers. */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-meta-'));
const SKILLS_DIR = path.join(TMP_DIR, 'skills');
fs.mkdirSync(SKILLS_DIR, { recursive: true });
process.env.HOME = TMP_DIR; // route USER_DIR + REGISTRY_DIR to this isolated path

const USER_SKILLS_DIR = path.join(TMP_DIR, '.memda', 'skills');
fs.mkdirSync(USER_SKILLS_DIR, { recursive: true });

function writeSkill(name, frontmatter) {
  const dir = path.join(USER_SKILLS_DIR, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\n${frontmatter}\n---\nbody`
  );
}

let loader;
let fallback;

describe('SKILL.md lane + model_policy', () => {
  before(() => {
    delete require.cache[require.resolve('../skills/skill-loader')];
    delete require.cache[require.resolve('../skills/skill-fallback')];
    loader = require('../skills/skill-loader');
    fallback = require('../skills/skill-fallback');
    loader.reloadSkills();
  });

  after(() => {
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
  });

  it('parses lane from frontmatter', () => {
    writeSkill('lane-test-prod', 'name: lane-test-prod\nlane: production');
    loader.reloadSkills();
    const s = loader.findSkill('lane-test-prod');
    assert.strictEqual(s.lane, 'production');
  });

  it('parses model_policy with primary + fallback', () => {
    writeSkill('mp-test',
      'name: mp-test\nmodel_policy:\n  primary: claude-haiku-4-5-20251001\n  fallback: claude-sonnet-4-6'
    );
    loader.reloadSkills();
    const s = loader.findSkill('mp-test');
    assert.strictEqual(s.model_policy.primary, 'claude-haiku-4-5-20251001');
    assert.strictEqual(s.model_policy.fallback, 'claude-sonnet-4-6');
  });

  it('lane defaults to null when absent', () => {
    writeSkill('plain', 'name: plain');
    loader.reloadSkills();
    const s = loader.findSkill('plain');
    assert.strictEqual(s.lane, null);
    assert.strictEqual(s.model_policy, null);
  });

  it('does not expose obsolete duplicate metadata fields', () => {
    writeSkill(
      'obsolete-fields',
      [
        'name: obsolete-fields',
        'auth_profile: work-slack',
        'capabilities: [chat]',
        'pluginApi: 0.1.0',
      ].join('\n'),
    );
    loader.reloadSkills();
    const s = loader.findSkill('obsolete-fields');
    assert.equal(Object.hasOwn(s, 'auth_profile'), false);
    assert.equal(Object.hasOwn(s, 'capabilities'), false);
    assert.equal(Object.hasOwn(s, 'pluginApi'), false);
  });

  it('skill-fallback uses model_policy when set', () => {
    writeSkill('fb-test',
      'name: fb-test\nmodel_policy:\n  primary: model-A\n  fallback: model-B'
    );
    loader.reloadSkills();
    const skill = { name: 'fb-test', id: 'sk-fb' };
    const candidates = fallback._resolveCandidates(skill, {});
    assert.deepStrictEqual(candidates, ['model-A', 'model-B']);
  });

  it('skill-fallback model_policy.fallback can be an array', () => {
    writeSkill('fb-arr-test',
      'name: fb-arr-test\nmodel_policy:\n  primary: m-A\n  fallback:\n    - m-B\n    - m-C'
    );
    loader.reloadSkills();
    const candidates = fallback._resolveCandidates({ name: 'fb-arr-test', id: 'sk-arr' }, {});
    assert.deepStrictEqual(candidates, ['m-A', 'm-B', 'm-C']);
  });

  it('skill-fallback opts.model_candidates wins over model_policy', () => {
    writeSkill('fb-override',
      'name: fb-override\nmodel_policy:\n  primary: from-policy'
    );
    loader.reloadSkills();
    const candidates = fallback._resolveCandidates(
      { name: 'fb-override', id: 'sk-ov' },
      { model_candidates: ['from-opts'] }
    );
    assert.deepStrictEqual(candidates, ['from-opts']);
  });
});
