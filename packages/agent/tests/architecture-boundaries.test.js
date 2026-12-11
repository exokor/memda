'use strict';

/**
 * Architecture boundary tests — Item A of testing deep-dive.
 *
 * Static-analysis tests that assert structural invariants the codebase
 * relies on. After 8 deep-dives consolidated 5 registries (channel,
 * provider, adapter, skill-harness, compaction-hooks) + plugin SDK +
 * workspace persona files, these invariants are now load-bearing —
 * boundary tests protect that consolidation from silent drift.
 *
 * Mirrors OpenClaw's `test/architecture-smells.test.ts` +
 * `test/extension-import-boundaries.test.ts`. All tests read files as
 * text via fs (no runtime deps), run in <1s, pinpoint violators
 * precisely on failure.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

/** Recursively walk a directory, return all matching files. */
function walk(dir, predicate, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, predicate, results);
    else if (predicate(entry.name, full)) results.push(full);
  }
  return results;
}

function listPluginManifests() {
  // Matches the manifests Memda ships in {llm,channels,adapters} +
  // any memda.plugin.json in skills/_bundled (future Item A of plugin-SDK
  // future-proofing — currently 0 such files but allowed).
  return [
    ...walk(path.join(ROOT, 'llm'), (n) => n.endsWith('.plugin.json')),
    ...walk(path.join(ROOT, 'channels'), (n) => n.endsWith('.plugin.json')),
    ...walk(path.join(ROOT, 'adapters'), (n) => n.endsWith('.plugin.json')),
    ...walk(path.join(ROOT, 'skills/_bundled'), (n) => n === 'memda.plugin.json'),
  ];
}

function listProductionJsFiles() {
  // Production = packages/agent/* but NOT tests/, eval/benchmarks/, _bundled/skill code,
  // node_modules. Matches the import-boundary scope.
  return [
    ...walk(path.join(ROOT, 'llm'), (n) => n.endsWith('.js') && !n.endsWith('.test.js')),
    ...walk(path.join(ROOT, 'channels'), (n) => n.endsWith('.js') && !n.endsWith('.test.js')),
    ...walk(path.join(ROOT, 'adapters'), (n) => n.endsWith('.js') && !n.endsWith('.test.js')),
    ...walk(path.join(ROOT, 'loops'), (n) => n.endsWith('.js') && !n.endsWith('.test.js')),
    ...walk(path.join(ROOT, 'context'), (n) => n.endsWith('.js') && !n.endsWith('.test.js')),
    ...walk(path.join(ROOT, 'plugins'), (n) => n.endsWith('.js') && !n.endsWith('.test.js')),
    ...walk(path.join(ROOT, 'lib'), (n) => n.endsWith('.js') && !n.endsWith('.test.js')),
  ];
}

function listBundledSkillRunFiles() {
  return walk(path.join(ROOT, 'skills/_bundled'), (n) => n === 'run.js');
}

function readFile(p) {
  return fs.readFileSync(p, 'utf8');
}

function relPath(p) {
  return path.relative(ROOT, p);
}

// ─── Plugin manifest validity ──────────────────────────────────────

test('every plugin manifest has unique id across all manifests', () => {
  const seen = new Map();
  const dupes = [];
  for (const manifestPath of listPluginManifests()) {
    let parsed;
    try {
      parsed = JSON.parse(readFile(manifestPath));
    } catch (err) {
      assert.fail(`${relPath(manifestPath)}: invalid JSON — ${err.message}`);
    }
    if (!parsed.id) continue;
    if (seen.has(parsed.id)) {
      dupes.push({
        id: parsed.id,
        files: [relPath(seen.get(parsed.id)), relPath(manifestPath)],
      });
    } else {
      seen.set(parsed.id, manifestPath);
    }
  }
  assert.deepStrictEqual(dupes, [], `Duplicate plugin ids: ${JSON.stringify(dupes, null, 2)}`);
});

test('every plugin manifest has entry pointing to a real file', () => {
  const violations = [];
  for (const manifestPath of listPluginManifests()) {
    const parsed = JSON.parse(readFile(manifestPath));
    if (!parsed.entry) continue;
    const resolved = path.resolve(path.dirname(manifestPath), parsed.entry);
    if (!fs.existsSync(resolved)) {
      violations.push({ manifest: relPath(manifestPath), entry: parsed.entry });
    }
  }
  assert.deepStrictEqual(violations, [], `Missing entry files: ${JSON.stringify(violations, null, 2)}`);
});

test('every plugin manifest kind ∈ PLUGIN_KINDS frozen enum', () => {
  const { PLUGIN_KINDS } = require('../plugins/manifest-types');
  const allowed = new Set(PLUGIN_KINDS);
  const violations = [];
  for (const manifestPath of listPluginManifests()) {
    const parsed = JSON.parse(readFile(manifestPath));
    if (parsed.kind && !allowed.has(parsed.kind)) {
      violations.push({ manifest: relPath(manifestPath), kind: parsed.kind });
    }
  }
  assert.deepStrictEqual(violations, [], `Unknown kinds: ${JSON.stringify(violations, null, 2)}`);
});

test('every plugin manifest has pluginApi semver in supported range', () => {
  const { validateManifest } = require('../plugins/manifest-validator');
  const violations = [];
  for (const manifestPath of listPluginManifests()) {
    const parsed = JSON.parse(readFile(manifestPath));
    const result = validateManifest(parsed, { source: 'boundary-test' });
    if (!result.valid) {
      violations.push({
        manifest: relPath(manifestPath),
        errors: result.diagnostics.filter((d) => d.level === 'error').map((d) => d.message),
      });
    }
  }
  assert.deepStrictEqual(violations, [], `Invalid manifests: ${JSON.stringify(violations, null, 2)}`);
});

// ─── Skill _bundled boundary: don't reach into core internals ─────

test('skills/_bundled/<name>/run.js does not import from llm/ directly', () => {
  // Skills should go through the provider registry, not require llm/anthropic
  // directly. This protects plugin-SDK Item B's consolidation.
  const violations = [];
  for (const file of listBundledSkillRunFiles()) {
    const content = readFile(file);
    // Match require('../../../llm/...') or require('./../llm/...') etc.
    const matches = content.match(/require\s*\(\s*['"][^'"]*\/llm\/[^'"]+['"]\s*\)/g);
    if (matches && matches.length) {
      violations.push({ file: relPath(file), imports: matches });
    }
  }
  assert.deepStrictEqual(
    violations, [],
    `Skills must not import llm/ directly — go through llm/registry.js or llm/client.js:\n${JSON.stringify(violations, null, 2)}`
  );
});

test('skills/_bundled/<name>/run.js does not import from loops/', () => {
  // Skills are leaves in the dispatch graph; loops/ orchestrates them.
  // A skill importing a loop module signals an inverted dependency.
  const violations = [];
  for (const file of listBundledSkillRunFiles()) {
    const content = readFile(file);
    const matches = content.match(/require\s*\(\s*['"][^'"]*\/loops\/[^'"]+['"]\s*\)/g);
    if (matches && matches.length) {
      violations.push({ file: relPath(file), imports: matches });
    }
  }
  assert.deepStrictEqual(violations, [], `Skills must not import loops/:\n${JSON.stringify(violations, null, 2)}`);
});

// ─── Test/eval isolation from production ──────────────────────────

test('production code does not import from tests/', () => {
  const violations = [];
  for (const file of listProductionJsFiles()) {
    const content = readFile(file);
    const matches = content.match(/require\s*\(\s*['"][^'"]*\/tests\/[^'"]+['"]\s*\)/g);
    if (matches && matches.length) {
      violations.push({ file: relPath(file), imports: matches });
    }
  }
  assert.deepStrictEqual(violations, [], `Production code must not import tests/:\n${JSON.stringify(violations, null, 2)}`);
});

test('production code does not import from eval/benchmarks/', () => {
  const violations = [];
  for (const file of listProductionJsFiles()) {
    const content = readFile(file);
    const matches = content.match(/require\s*\(\s*['"][^'"]*\/eval\/benchmarks\/[^'"]+['"]\s*\)/g);
    if (matches && matches.length) {
      violations.push({ file: relPath(file), imports: matches });
    }
  }
  assert.deepStrictEqual(violations, [], `Production code must not import eval/benchmarks/ fixtures:\n${JSON.stringify(violations, null, 2)}`);
});

// ─── Registry entry isolation ──────────────────────────────────────

test('llm/<name>.js does not import from channels/ or adapters/', () => {
  const violations = [];
  const files = walk(path.join(ROOT, 'llm'), (n) => n.endsWith('.js') && !n.endsWith('.test.js'));
  for (const file of files) {
    const content = readFile(file);
    const banned = content.match(/require\s*\(\s*['"][^'"]*\/(channels|adapters)\/[^'"]+['"]\s*\)/g);
    if (banned && banned.length) {
      violations.push({ file: relPath(file), imports: banned });
    }
  }
  assert.deepStrictEqual(violations, [], `LLM providers must not depend on channels/adapters:\n${JSON.stringify(violations, null, 2)}`);
});

test('channels/<name>.js does not import from adapters/', () => {
  const violations = [];
  const files = walk(path.join(ROOT, 'channels'), (n) => n.endsWith('.js') && !n.endsWith('.test.js'));
  for (const file of files) {
    const content = readFile(file);
    const banned = content.match(/require\s*\(\s*['"][^'"]*\/adapters\/[^'"]+['"]\s*\)/g);
    if (banned && banned.length) {
      violations.push({ file: relPath(file), imports: banned });
    }
  }
  assert.deepStrictEqual(violations, [], `Channels must not depend on adapters:\n${JSON.stringify(violations, null, 2)}`);
});

test('agent-runners registry does not import agent-runtime', () => {
  const content = readFile(path.join(ROOT, 'agent-runners', 'index.js'));
  assert.equal(content.includes('../agent-runtime'), false);
});

test('chat core does not import task loop internals', () => {
  const content = readFile(path.join(ROOT, 'chat.js'));
  assert.equal(content.includes('./loops/tasks'), false);
});

test('agent runtime does not import coding-layer modules', () => {
  const files = walk(path.join(ROOT, 'agent-runtime'), (n) => n.endsWith('.js'));
  const violations = [];
  for (const file of files) {
    const content = readFile(file);
    const matches = content.match(/require\s*\(\s*['"][^'"]*\/coding\/[^'"]+['"]\s*\)/g);
    if (matches && matches.length) violations.push({ file: relPath(file), imports: matches });
  }
  assert.deepStrictEqual(violations, [], `agent-runtime must not import coding modules:\n${JSON.stringify(violations, null, 2)}`);
});

test('shell analyzer does not import local tool runner', () => {
  // The analyzer's own file, RESOLVED rather than joined: `../tools/shell-analyzer.js` is the same
  // walk from this directory in both layouts, where a join segment would name the export's bin dir.
  const content = readFile(require.resolve('../tools/shell-analyzer.js'));
  assert.equal(content.includes('./local-tools'), false);
});

// ─── Bundled skill structure ──────────────────────────────────────

// A bundled skill ships at least one visible file (SKILL.md, run.js, memda.plugin.json, …). A
// directory under skills/_bundled/ whose entries are ALL dotfiles has nothing shippable in it —
// a host artifact, not a skill — and must not fail the structure check on such a checkout.
// Pure fs, no child_process: this stays a unit-tier test.
function hasNoVisibleEntries(absDir) {
  return fs.readdirSync(absDir).every((name) => name.startsWith('.'));
}

test('every skills/_bundled/<name>/ has SKILL.md + (run.js OR memda.plugin.json)', () => {
  const violations = [];
  const bundledDir = path.join(ROOT, 'skills/_bundled');
  if (!fs.existsSync(bundledDir)) return;
  for (const entry of fs.readdirSync(bundledDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
    const skillDir = path.join(bundledDir, entry.name);
    if (hasNoVisibleEntries(skillDir)) continue;
    const hasSkillMd = fs.existsSync(path.join(skillDir, 'SKILL.md'));
    const hasRunJs = fs.existsSync(path.join(skillDir, 'run.js'));
    const hasManifest = fs.existsSync(path.join(skillDir, 'memda.plugin.json'));
    if (!hasSkillMd) {
      violations.push({ skill: entry.name, missing: 'SKILL.md' });
    }
    // Skills can be agent-execution (no run.js needed) OR script (needs run.js)
    // Check SKILL.md execution field to decide
    if (hasSkillMd) {
      const skillContent = readFile(path.join(skillDir, 'SKILL.md'));
      const isScript = /^\s*execution:\s*script/m.test(skillContent);
      if (isScript) {
        // entry: <path> — resolve relative to the skill dir (path can
        // be ../../../tools/foo.js for shared scripts).
        const entryMatch = skillContent.match(/^\s*entry:\s*(\S+)/m);
        const entryPath = entryMatch
          ? path.resolve(skillDir, entryMatch[1])
          : path.join(skillDir, 'run.js'); // default if no explicit entry
        if (!fs.existsSync(entryPath)) {
          violations.push({
            skill: entry.name,
            missing: `entry file (${entryMatch ? entryMatch[1] : 'run.js'} not found)`,
          });
        }
      }
    }
  }
  assert.deepStrictEqual(violations, [], `Bundled skill structure violations: ${JSON.stringify(violations, null, 2)}`);
});

// ─── Manifest-types contract ──────────────────────────────────────

test('PLUGIN_KINDS frozen enum is self-consistent', () => {
  const { PLUGIN_KINDS } = require('../plugins/manifest-types');
  // Frozen + non-empty + all strings
  assert.ok(Object.isFrozen(PLUGIN_KINDS));
  assert.ok(PLUGIN_KINDS.length > 0);
  for (const k of PLUGIN_KINDS) {
    assert.strictEqual(typeof k, 'string');
    assert.ok(k.length > 0);
  }
  // No duplicates
  assert.strictEqual(new Set(PLUGIN_KINDS).size, PLUGIN_KINDS.length);
});

// ─── ROUTING_REASONS frozen enum (Item B of provider-routing) ─────

test('ROUTING_REASONS frozen enum is self-consistent', () => {
  const { ROUTING_REASONS, ALL_REASONS } = require('../skills/routing-reason-codes');
  assert.ok(Object.isFrozen(ROUTING_REASONS));
  assert.ok(ALL_REASONS.length >= 9, `Expected ≥9 codes, got ${ALL_REASONS.length}`);
  for (const r of ALL_REASONS) {
    assert.strictEqual(typeof r, 'string');
  }
});
