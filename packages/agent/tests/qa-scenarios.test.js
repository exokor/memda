'use strict';

/**
 * QA scenario library validity tests.
 *
 * Asserts every markdown scenario in `packages/agent/qa/scenarios/` has the
 * required frontmatter contract (id, category, title, created date)
 * and structural sections. The runner (when shipped) will trust these
 * invariants; this test catches drift early.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const QA_ROOT = path.join(ROOT, 'qa');
const SCENARIOS_ROOT = path.join(QA_ROOT, 'scenarios');

const VALID_CATEGORIES = new Set(['agents', 'channels', 'character', 'tools', 'memory']);
const VALID_PRIORITIES = new Set(['low', 'medium', 'high']);
const VALID_STATUSES = new Set(['active', 'retired']);

function listScenarios() {
  const out = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.md') && entry.name !== 'README.md' && entry.name !== 'scenario-format.md') {
        out.push(full);
      }
    }
  }
  walk(SCENARIOS_ROOT);
  return out;
}

function parseFrontmatter(content) {
  const m = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m) return { frontmatter: null, body: content };
  const fm = {};
  for (const line of m[1].split('\n')) {
    const fieldMatch = line.match(/^(\w+):\s*(.+?)\s*$/);
    if (fieldMatch) {
      const [, key, val] = fieldMatch;
      // Naive YAML parse — strip quotes, parse list literals
      let parsed = val.trim();
      if (parsed.startsWith('[') && parsed.endsWith(']')) {
        parsed = parsed.slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean);
      } else if (parsed === 'true') parsed = true;
      else if (parsed === 'false') parsed = false;
      else if (/^-?\d+$/.test(parsed)) parsed = parseInt(parsed, 10);
      fm[key] = parsed;
    }
  }
  return { frontmatter: fm, body: m[2] };
}

// ─── Top-level structure ─────────────────────────────────────────

test('qa/ structure: README + scenario-format docs ship', () => {
  assert.ok(fs.existsSync(path.join(QA_ROOT, 'README.md')), 'qa/README.md must exist');
  assert.ok(fs.existsSync(path.join(QA_ROOT, 'scenario-format.md')), 'qa/scenario-format.md must exist');
  assert.ok(fs.existsSync(SCENARIOS_ROOT), 'qa/scenarios/ must exist');
});

test('qa/scenarios subdirs match VALID_CATEGORIES', () => {
  const subdirs = fs.readdirSync(SCENARIOS_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
  for (const d of subdirs) {
    assert.ok(VALID_CATEGORIES.has(d), `Unknown scenario category: ${d}`);
  }
});

test('qa/ ships at least 3 scenarios as starter templates', () => {
  const scenarios = listScenarios();
  assert.ok(scenarios.length >= 3, `Expected ≥3 starter scenarios, got ${scenarios.length}`);
});

// ─── Per-scenario validity ──────────────────────────────────────

const scenarios = listScenarios();
for (const file of scenarios) {
  const rel = path.relative(QA_ROOT, file);

  test(`scenario ${rel}: has frontmatter`, () => {
    const content = fs.readFileSync(file, 'utf8');
    const { frontmatter } = parseFrontmatter(content);
    assert.ok(frontmatter, `${rel}: missing YAML frontmatter`);
  });

  test(`scenario ${rel}: required fields present`, () => {
    const content = fs.readFileSync(file, 'utf8');
    const { frontmatter } = parseFrontmatter(content);
    assert.ok(frontmatter.id, `${rel}: missing id`);
    assert.ok(frontmatter.category, `${rel}: missing category`);
    assert.ok(frontmatter.title, `${rel}: missing title`);
    assert.ok(frontmatter.created, `${rel}: missing created date`);
  });

  test(`scenario ${rel}: id is kebab-case`, () => {
    const content = fs.readFileSync(file, 'utf8');
    const { frontmatter } = parseFrontmatter(content);
    assert.match(frontmatter.id, /^[a-z][a-z0-9-]*[a-z0-9]$/, `${rel}: id should be kebab-case`);
  });

  test(`scenario ${rel}: category in VALID_CATEGORIES`, () => {
    const content = fs.readFileSync(file, 'utf8');
    const { frontmatter } = parseFrontmatter(content);
    assert.ok(VALID_CATEGORIES.has(frontmatter.category), `${rel}: invalid category ${frontmatter.category}`);
  });

  test(`scenario ${rel}: priority in VALID_PRIORITIES (if set)`, () => {
    const content = fs.readFileSync(file, 'utf8');
    const { frontmatter } = parseFrontmatter(content);
    if (frontmatter.priority !== undefined) {
      assert.ok(VALID_PRIORITIES.has(frontmatter.priority), `${rel}: invalid priority ${frontmatter.priority}`);
    }
  });

  test(`scenario ${rel}: status in VALID_STATUSES (if set)`, () => {
    const content = fs.readFileSync(file, 'utf8');
    const { frontmatter } = parseFrontmatter(content);
    if (frontmatter.status !== undefined) {
      assert.ok(VALID_STATUSES.has(frontmatter.status), `${rel}: invalid status ${frontmatter.status}`);
    }
  });

  test(`scenario ${rel}: body has Setup / Inputs / Expected behavior / Scoring rubric sections`, () => {
    const content = fs.readFileSync(file, 'utf8');
    const { body } = parseFrontmatter(content);
    for (const section of ['## Setup', '## Inputs', '## Expected behavior', '## Scoring rubric']) {
      assert.ok(body.includes(section), `${rel}: body missing "${section}" section`);
    }
  });
}

// ─── ID uniqueness across all scenarios ─────────────────────────

test('scenario ids are unique across the whole library', () => {
  const seen = new Map();
  const dupes = [];
  for (const file of listScenarios()) {
    const content = fs.readFileSync(file, 'utf8');
    const { frontmatter } = parseFrontmatter(content);
    if (!frontmatter || !frontmatter.id) continue;
    if (seen.has(frontmatter.id)) {
      dupes.push({ id: frontmatter.id, files: [seen.get(frontmatter.id), file] });
    } else {
      seen.set(frontmatter.id, file);
    }
  }
  assert.deepStrictEqual(dupes, [], `Duplicate scenario ids: ${JSON.stringify(dupes, null, 2)}`);
});

test('scenario category in frontmatter matches the directory it lives in', () => {
  const violations = [];
  for (const file of listScenarios()) {
    const dirCategory = path.basename(path.dirname(file));
    const content = fs.readFileSync(file, 'utf8');
    const { frontmatter } = parseFrontmatter(content);
    if (frontmatter && frontmatter.category && frontmatter.category !== dirCategory) {
      violations.push({
        file: path.relative(QA_ROOT, file),
        dirCategory,
        frontmatterCategory: frontmatter.category,
      });
    }
  }
  assert.deepStrictEqual(violations, [], `Frontmatter category mismatches: ${JSON.stringify(violations, null, 2)}`);
});
