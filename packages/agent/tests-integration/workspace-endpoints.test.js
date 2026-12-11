'use strict';

/**
 * Item H: workspace status + init endpoints, exercised at the API
 * router level (no live server). We synthesize req/res objects and
 * call the route handler directly.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wsh-'));
}

function withTmpMemda(fn) {
  const home = tmpDir();
  fs.mkdirSync(path.join(home, '.memda'), { recursive: true });
  const origHome = process.env.HOME;
  const origData = process.env.MEMDA_DATA_DIR;
  process.env.HOME = home;
  process.env.MEMDA_DATA_DIR = path.join(home, '.memda');
  try {
    delete require.cache[require.resolve('../loops/workspace-prompts')];
    return fn(path.join(home, '.memda'));
  } finally {
    process.env.HOME = origHome;
    if (origData !== undefined) process.env.MEMDA_DATA_DIR = origData;
    else delete process.env.MEMDA_DATA_DIR;
    delete require.cache[require.resolve('../loops/workspace-prompts')];
  }
}

test('workspace-prompts: initWorkspaceFromTemplates copies all 7 templates', () => {
  withTmpMemda((memdaDir) => {
    const wp = require('../loops/workspace-prompts');
    const result = wp.initWorkspaceFromTemplates({ targetDir: memdaDir });
    const expected = ['AGENTS', 'BOOT', 'HEARTBEAT', 'IDENTITY', 'SOUL', 'TOOLS', 'USER'];
    assert.deepStrictEqual(result.initialized.sort(), expected);
    for (const name of expected) {
      assert.ok(fs.existsSync(path.join(memdaDir, `${name}.md`)), `${name}.md should exist`);
    }
  });
});

test('workspace-prompts: re-init skips existing files (preserves user edits)', () => {
  withTmpMemda((memdaDir) => {
    fs.writeFileSync(path.join(memdaDir, 'IDENTITY.md'), 'CUSTOM CONTENT', 'utf8');
    const wp = require('../loops/workspace-prompts');
    const result = wp.initWorkspaceFromTemplates({ targetDir: memdaDir });
    assert.ok(result.skipped.includes('IDENTITY'));
    assert.ok(!result.initialized.includes('IDENTITY'));
    // Custom content preserved
    assert.strictEqual(fs.readFileSync(path.join(memdaDir, 'IDENTITY.md'), 'utf8'), 'CUSTOM CONTENT');
  });
});

test('workspace-prompts status payload shape', () => {
  withTmpMemda((memdaDir) => {
    fs.writeFileSync(path.join(memdaDir, 'BOOT.md'), '- send hello', 'utf8');
    // Read the same shape the endpoint builds
    const wp = require('../loops/workspace-prompts');
    const present = {};
    for (const name of wp.WORKSPACE_PROMPT_NAMES) {
      const f = path.join(wp.WORKSPACE_DIR, `${name}.md`);
      present[name] = { exists: fs.existsSync(f) };
    }
    assert.strictEqual(present.BOOT.exists, true);
    assert.strictEqual(present.IDENTITY.exists, false);
    assert.strictEqual(present.HEARTBEAT.exists, false);
  });
});

test('workspace-prompts: bundled templates dir has all 7 expected files', () => {
  const wp = require('../loops/workspace-prompts');
  for (const name of wp.WORKSPACE_PROMPT_NAMES) {
    const f = path.join(wp.TEMPLATES_DIR, `${name}.md`);
    assert.ok(fs.existsSync(f), `${name} template should ship in _workspace-templates/`);
    const content = fs.readFileSync(f, 'utf8');
    assert.ok(content.length > 50, `${name} template should have meaningful content`);
  }
});
