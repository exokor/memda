'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const LOADER = read('skills/skill-loader.js');

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

const FIELD_READERS = {
  name: ['api-memda.js', 'skills/skill-ownership.js'],
  description: ['api-memda.js', 'coding/capability-broker.js'],
  version: ['api-memda.js'],
  execution: ['skills/skill-ownership.js', 'skills/script-skill-runner.js'],
  entry: ['skills/script-skill-runner.js'],
  timeout_ms: ['skills/script-skill-runner.js', 'skills/skill-executor.js'],
  args: ['skills/script-skill-runner.js'],
  author: ['api-memda.js'],
  requires: ['skills/skill-validator.js', 'skills/skill-planner.js'],
  trigger: ['skills/skill-ownership.js'],
  invocation: ['api-memda.js', 'coding/tool-registry.js'],
  config: ['skills/script-skill-runner.js', 'coding/capability-broker.js'],
  tags: ['api-memda.js', 'coding/capability-broker.js'],
  permissions: ['skills/skill-executor.js', 'coding/tool-registry.js'],
  allowed_tools: ['skills/skill-executor.js', 'coding/capability-broker.js'],
  lane: ['api-memda.js'],
  model_policy: ['skills/skill-fallback.js'],
  retry: ['jobs/job-dispatch-decision.js', 'skills/skill-planner.js'],
  agents: ['skills/skill-ownership.js', 'coding/prompt-capabilities.js'],
};

const PARSER_MARKERS = {
  allowed_tools: ['meta.allowed_tools', "meta['allowed-tools']", 'meta.allowedTools'],
  agents: ['parsed.meta.agents', 'parsed.meta.agent', 'parsed.meta.compatibility'],
};

test('every parsed SKILL.md frontmatter field has a production reader', () => {
  for (const [field, readerPaths] of Object.entries(FIELD_READERS)) {
    const markers = PARSER_MARKERS[field] || [`parsed.meta.${field}`, `meta.${field}`];
    assert.ok(
      markers.some(marker => LOADER.includes(marker)),
      `skill-loader no longer parses canonical field "${field}"`,
    );

    const readerFound = readerPaths.some(relativePath => {
      const source = read(relativePath);
      return source.includes(`.${field}`)
        || source.includes(`['${field}']`)
        || source.includes(`["${field}"]`);
    });
    assert.ok(
      readerFound,
      `frontmatter field "${field}" has no production reader in ${readerPaths.join(', ')}`,
    );
  }
});

test('obsolete metadata fields are not parsed into loaded skills', () => {
  for (const field of ['auth_profile', 'capabilities', 'pluginApi']) {
    assert.doesNotMatch(
      LOADER,
      new RegExp(`^\\s+${field}:\\s*parsed\\.meta\\.${field}`, 'm'),
      `${field} must be removed or wired to a production reader`,
    );
  }
});
