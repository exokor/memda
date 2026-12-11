'use strict';


const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { codexReadinessMode } = require('../lib/codex-readiness-flag');

describe('codexReadinessMode', () => {
  test('unset / blank / 1 / true -> readiness', () => {
    assert.equal(codexReadinessMode({}), 'readiness');
    assert.equal(codexReadinessMode({ CTM_CODEX_APPSERVER_READINESS: '' }), 'readiness');
    assert.equal(codexReadinessMode({ CTM_CODEX_APPSERVER_READINESS: '1' }), 'readiness');
    assert.equal(codexReadinessMode({ CTM_CODEX_APPSERVER_READINESS: 'true' }), 'readiness');
    assert.equal(codexReadinessMode({ CTM_CODEX_APPSERVER_READINESS: 'TRUE' }), 'readiness');
  });

  test('0 / off / false -> off', () => {
    assert.equal(codexReadinessMode({ CTM_CODEX_APPSERVER_READINESS: '0' }), 'off');
    assert.equal(codexReadinessMode({ CTM_CODEX_APPSERVER_READINESS: 'off' }), 'off');
    assert.equal(codexReadinessMode({ CTM_CODEX_APPSERVER_READINESS: 'false' }), 'off');
    assert.equal(codexReadinessMode({ CTM_CODEX_APPSERVER_READINESS: 'OFF' }), 'off');
  });

  test('exact proxy strings pass through unchanged', () => {
    assert.equal(codexReadinessMode({ CTM_CODEX_APPSERVER_READINESS: 'proxy-shadow' }), 'proxy-shadow');
    assert.equal(codexReadinessMode({ CTM_CODEX_APPSERVER_READINESS: 'proxy-canary' }), 'proxy-canary');
  });

  test('an unrecognized value falls back to readiness with one warning', () => {
    const warnings = [];
    const prevWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      assert.equal(codexReadinessMode({ CTM_CODEX_APPSERVER_READINESS: 'bogus-mode' }), 'readiness');
    } finally {
      console.warn = prevWarn;
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /bogus-mode/);
  });

  test('defaults to process.env when no env object is passed', () => {
    const prev = process.env.CTM_CODEX_APPSERVER_READINESS;
    delete process.env.CTM_CODEX_APPSERVER_READINESS;
    try {
      assert.equal(codexReadinessMode(), 'readiness');
    } finally {
      if (prev === undefined) delete process.env.CTM_CODEX_APPSERVER_READINESS;
      else process.env.CTM_CODEX_APPSERVER_READINESS = prev;
    }
  });
});

describe('both call sites import the one parser', () => {
  test('server.js imports codexReadinessMode for the proxy-mode gate', () => {
    const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
    assert.match(source, /require\(['"]\.\/lib\/codex-readiness-flag['"]\)/);
    assert.match(source, /codexReadinessMode\(process\.env\)/);
  });

  test('lib/codex-app-server-readiness.js imports codexReadinessMode for APPSERVER_READINESS_ENABLED', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'codex-app-server-readiness.js'), 'utf8');
    assert.match(source, /require\(['"]\.\/codex-readiness-flag['"]\)/);
    assert.match(source, /codexReadinessMode\(process\.env\)\s*!==\s*'off'/);
  });
});

describe('manifest default matches the parser default (real, not tautological)', () => {
  const { FEATURES } = require('../lib/feature-manifest');
  const entries = FEATURES.filter(f => f.env === 'CTM_CODEX_APPSERVER_READINESS');

  test('exactly one manifest entry for CTM_CODEX_APPSERVER_READINESS', () => {
    assert.equal(entries.length, 1);
  });

  test('stage is one this registry\'s resolveBoolean() actually resolves default-ON for empty env', () => {
    const entry = entries[0];
    // Review fix: stage:'experimental' was wrong — tools/lib-feature-registry-core.js's
    // resolveBoolean() forces EVERY 'experimental' entry to `raw === '1'` (i.e.
    // default-OFF), regardless of what `defaultOn` says. codexReadinessMode({}) is
    // 'readiness' (non-off) for an empty env, so the only stage whose registry
    // semantics agree is the `!== '0'` default-ON polarity — the same one
    // CTM_APPROVAL_DURABLE_ANSWER (and other stable/ops-with-defaultOn:true flags)
    // use. 'experimental' would make this entry permanently drift (see the
    // driftEntries() test below) and make the "defaultOn reflects the parser default"
    // assertion here a tautology (comparing an unreachable field to itself).
    assert.equal(entry.stage, 'stable');
    assert.equal(entry.defaultOn, true);
  });

  test('resolveBoolean(entry) with an EMPTY env equals codexReadinessMode({}) !== \'off\' (the real claim)', () => {
    const { createFeatureRegistry } = require('../../../tools/lib-feature-registry-core');
    const reg = createFeatureRegistry({ env: {}, warn: () => {} });
    reg.registerFeature(entries[0]);
    const resolved = reg.feature(entries[0].id);
    assert.equal(resolved, codexReadinessMode({}) !== 'off');
    assert.equal(resolved, true); // pin the concrete value too, not just self-consistency
  });

  test('driftEntries() reports ZERO drift for this entry with an empty env', () => {
    const { createFeatureRegistry } = require('../../../tools/lib-feature-registry-core');
    const reg = createFeatureRegistry({ env: {}, warn: () => {} });
    reg.registerFeature(entries[0]);
    const drifted = reg.driftEntries().filter(d => d.id === entries[0].id);
    assert.deepEqual(drifted, []);
  });

  test('the process-wide singleton (lib/feature-registry.js, real 1000+-entry registry) also reports zero drift for this entry with the env var unset', () => {
    const registry = require('../lib/feature-registry');
    const entry = entries[0];
    const prev = process.env[entry.env];
    delete process.env[entry.env];
    try {
      assert.equal(registry.feature(entry.id), true);
      const drifted = registry.driftEntries().filter(d => d.id === entry.id);
      assert.deepEqual(drifted, []);
    } finally {
      if (prev === undefined) delete process.env[entry.env];
      else process.env[entry.env] = prev;
    }
  });

  test('the manifest note documents the proxy-mode string values resolveBoolean() has no shape for', () => {
    const entry = entries[0];
    assert.match(entry.note || '', /proxy-shadow/);
    assert.match(entry.note || '', /proxy-canary/);
  });
});

describe('anti-goal — lib/codex-app-server-client.js stays but is unwired', () => {
  test('no non-test file requires lib/codex-app-server-client', () => {
    const root = path.join(__dirname, '..');
    const skipDirs = new Set(['node_modules', '.git', 'tests', 'tests-integration', 'tests-e2e', 'coverage']);
    const requirers = [];
    (function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (skipDirs.has(entry.name)) continue;
          walk(path.join(dir, entry.name));
          continue;
        }
        if (!entry.name.endsWith('.js')) continue;
        const full = path.join(dir, entry.name);
        if (path.resolve(full) === path.resolve(root, 'lib', 'codex-app-server-client.js')) continue;
        const source = fs.readFileSync(full, 'utf8');
        if (/require\(['"][^'"]*codex-app-server-client['"]\)/.test(source)) requirers.push(path.relative(root, full));
      }
    })(root);
    assert.deepEqual(requirers, []);
  });

  test('lib/codex-app-server-client.js source documents itself as unwired', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'codex-app-server-client.js'), 'utf8');
    assert.match(source, /UNWIRED/);
  });
});
