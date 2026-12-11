'use strict';

const { fetchSkillRegistry } = require('../../skill-registry-fetch');

async function run(task = {}) {
  const cfg = task.skill_config || task.config || task || {};
  const registryUrl = cfg.registryUrl || cfg.registry_url || cfg.url;
  return fetchSkillRegistry({ registryUrl });
}

module.exports = { run };
