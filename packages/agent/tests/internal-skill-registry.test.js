'use strict';
/**
 * Item D — internal-skill plugin registry.
 *
 * Tests the registry shape, deregister closures, filesystem fallback,
 * and the auto-registered slack-ingest factory.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let registry;

describe('internal-skill registry', () => {
  before(() => {
    registry = require('../skills/internal-skill-registry');
  });

  beforeEach(() => {
    // Don't clear — slack-ingest auto-registers at module load and we
    // don't want to lose it across tests.
  });

  it('exports the expected API', () => {
    assert.strictEqual(typeof registry.registerInternalSkill, 'function');
    assert.strictEqual(typeof registry.resolveInternalSkill, 'function');
    assert.strictEqual(typeof registry.requireInternalSkill, 'function');
    assert.strictEqual(typeof registry.listRegisteredInternalSkills, 'function');
  });

  it('gives bundled child skills a bounded brain write-lock timeout and Memda process role', () => {
    const env = registry._test.buildBundledSkillEnv('demo-skill', {
      HOME: '/tmp/home',
      CTM_PROCESS_ROLE: 'ctm-primary',
    });
    assert.strictEqual(env.HOME, '/tmp/home');
    assert.strictEqual(env.CTM_PROCESS_ROLE, undefined);
    assert.strictEqual(env.MEMDA_INSTANCE_TAG, 'skill-demo-skill');
    assert.strictEqual(env.MEMDA_BUNDLED_SKILL_NAME, 'demo-skill');
    assert.strictEqual(env.MEMDA_PROCESS_ROLE, 'memda-bundled-skill:demo-skill');
    assert.strictEqual(env.MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS, '5000');
  });

  it('honors explicit bundled child write-lock timeout overrides', () => {
    const explicit = registry._test.buildBundledSkillEnv('demo-skill', {
      MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS: '1234',
      MEMDA_WORKER_SQLITE_WRITE_LOCK_TIMEOUT_MS: '5678',
    });
    assert.strictEqual(explicit.MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS, '1234');

    const workerFallback = registry._test.buildBundledSkillEnv('demo-skill', {
      MEMDA_WORKER_SQLITE_WRITE_LOCK_TIMEOUT_MS: '5678',
    });
    assert.strictEqual(workerFallback.MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS, '5678');
  });

  it('registers and resolves a factory', () => {
    const dereg = registry.registerInternalSkill('test-foo', async () => ({ ok: true }));
    const resolved = registry.resolveInternalSkill('test-foo');
    assert.ok(resolved);
    assert.strictEqual(resolved.source, 'registered');
    assert.strictEqual(typeof resolved.factory, 'function');
    dereg();
    assert.strictEqual(registry.resolveInternalSkill('test-foo'), null);
  });

  it('deregister closure restores prior registration if any', () => {
    const dereg1 = registry.registerInternalSkill('test-bar', async () => ({ v: 1 }));
    const dereg2 = registry.registerInternalSkill('test-bar', async () => ({ v: 2 }));
    // dereg2 should restore the v:1 factory
    dereg2();
    const resolved = registry.resolveInternalSkill('test-bar');
    assert.ok(resolved);
    dereg1();
    assert.strictEqual(registry.resolveInternalSkill('test-bar'), null);
  });

  it('rejects non-string names and non-function factories', () => {
    assert.throws(() => registry.registerInternalSkill(null, () => {}));
    assert.throws(() => registry.registerInternalSkill('', () => {}));
    assert.throws(() => registry.registerInternalSkill('x', null));
    assert.throws(() => registry.registerInternalSkill('x', 'not a function'));
  });

  it('auto-registers slack-ingest', () => {
    const resolved = registry.resolveInternalSkill('slack-ingest');
    assert.ok(resolved, 'slack-ingest should be auto-registered');
    assert.strictEqual(resolved.source, 'registered');
  });

  it('falls back to filesystem for unregistered bundled skills', () => {
    // Pick a real bundled skill that has SKILL.md but isn't explicitly
    // registered — slack-pull-live.js exists in skills/ as one such case.
    // We won't run it, just check resolution. If no such skill exists in
    // the test env, this test is conditional.
    const bundledDir = path.join(__dirname, '..', 'skills', '_bundled');
    if (!fs.existsSync(bundledDir)) return;
    const candidates = fs.readdirSync(bundledDir)
      .filter(d => fs.existsSync(path.join(bundledDir, d, 'run.js'))
                || fs.existsSync(path.join(bundledDir, d, 'index.js')));
    if (candidates.length === 0) return;

    const candidate = candidates[0];
    const resolved = registry.resolveInternalSkill(candidate);
    if (resolved) {
      assert.strictEqual(resolved.source, 'bundled');
      assert.ok(resolved.modPath);
    }
  });

  it('resolveInternalSkill returns null for unknown names', () => {
    assert.strictEqual(registry.resolveInternalSkill('definitely-not-real-skill-xyz'), null);
  });

  it('rejects path-traversal-shaped names defensively', () => {
    assert.strictEqual(registry.resolveInternalSkill('../../etc/passwd'), null);
    assert.strictEqual(registry.resolveInternalSkill('/absolute/path'), null);
    assert.strictEqual(registry.resolveInternalSkill('foo/../bar'), null);
    assert.strictEqual(registry.resolveInternalSkill('foo\\bar'), null);
    assert.strictEqual(registry.resolveInternalSkill(null), null);
    assert.strictEqual(registry.resolveInternalSkill(''), null);
  });

  it('requireInternalSkill throws helpful error when not found', () => {
    assert.throws(
      () => registry.requireInternalSkill('definitely-not-real-skill-xyz'),
      /not registered/,
    );
  });

  it('listRegisteredInternalSkills returns sorted names', () => {
    const dereg = registry.registerInternalSkill('aaa-test', async () => {});
    const list = registry.listRegisteredInternalSkills();
    assert.ok(list.includes('aaa-test'));
    assert.ok(list.includes('slack-ingest'));
    // Verify sorted
    const sorted = [...list].sort();
    assert.deepStrictEqual(list, sorted);
    dereg();
  });
});
