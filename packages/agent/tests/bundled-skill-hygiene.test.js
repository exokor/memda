'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { parseSkillMd } = require('../skills/skill-loader');

function bundledMetadata(name) {
  const file = path.join(__dirname, '..', 'skills', '_bundled', name, 'SKILL.md');
  const parsed = parseSkillMd(fs.readFileSync(file, 'utf8'));
  assert.ok(parsed, `failed to parse ${file}`);
  return parsed;
}

// The model-trainer skill is no longer bundled: it ships as a plugin, which core
// loads through api.skills.addDir(). Its Ollama requirement is asserted by that plugin's
// own tests, outside the core tree.

// A skill has no schedule — cadence lives on
// `jobs` rows (`action_kind='skill'`). No bundled SKILL.md may declare one, so
// the boot-time sync can never mirror a cadence back into `skills.trigger_config`.
test('no bundled SKILL.md declares a cadence', () => {
  const { SKILL_SCHEDULE_CONFIG_KEYS } = require('../skills/skill-schedule');
  const dir = path.join(__dirname, '..', 'skills', '_bundled');
  const names = fs.readdirSync(dir).filter((name) => {
    try { return fs.statSync(path.join(dir, name, 'SKILL.md')).isFile(); } catch { return false; }
  });
  assert.ok(names.length > 0, 'the bundled skills directory must not be empty');
  for (const name of names) {
    const { meta } = bundledMetadata(name);
    const trigger = meta.trigger || {};
    assert.notEqual(trigger.type, 'interval',
      `${name} declares trigger.type: interval; an interval type with no cadence is re-materialized as a default job`);
    if (trigger.type !== undefined) {
      assert.equal(trigger.type, 'manual', `${name} must declare trigger.type: manual`);
    }
    for (const key of SKILL_SCHEDULE_CONFIG_KEYS) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(trigger, key), false,
        `${name} declares schedule key "${key}"; schedule it as a job instead`,
      );
    }
  }
});
