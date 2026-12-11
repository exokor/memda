'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { USER_DIR, parseSkillMd, reloadSkills } = require('../../skill-loader');

function safeName(value) {
  return String(value || '').trim().replace(/[^a-zA-Z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '');
}

async function run(task = {}) {
  const cfg = task.skill_config || task.config || task || {};
  const name = safeName(cfg.name || cfg.skill_name || '');
  if (!name) throw new Error('name is required');
  const targetRoot = path.resolve(cfg.target_dir || USER_DIR);
  const dir = path.join(targetRoot, name);
  const rel = path.relative(targetRoot, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('target escapes target_dir');
  fs.mkdirSync(dir, { recursive: true });
  const skillMd = [
    '---',
    `name: ${name}`,
    `description: ${String(cfg.description || 'New Memda skill').replace(/\n/g, ' ')}`,
    'execution: agent',
    'allowed_tools: []',
    'tags: []',
    '---',
    '',
    String(cfg.instructions || 'Describe when to use this skill and the exact workflow to follow.'),
    '',
  ].join('\n');
  parseSkillMd(skillMd);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), skillMd, 'utf8');
  reloadSkills();
  return { success: true, name, path: path.join(dir, 'SKILL.md') };
}

module.exports = { run };
