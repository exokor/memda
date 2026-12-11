'use strict';

const BACKEND_KEYS = Object.freeze(['CTM_DB_BACKEND', 'MEMDA_DB_BACKEND']);

function normalizeBackend(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized || 'sqlite';
}

function backendSelectorDrift(input = {}) {
  const persisted = input.persisted || {};
  const loaded = input.loaded || {};
  const keys = [];
  const effective = {};
  const expected = {};
  for (const key of BACKEND_KEYS) {
    expected[key] = normalizeBackend(persisted[key]);
    effective[key] = normalizeBackend(loaded[key]);
    if (expected[key] !== effective[key]) keys.push(key);
  }
  return { drifted: keys.length > 0, requiresReload: keys.length > 0, keys, expected, effective };
}

function parseLaunchctlEnvironment(output) {
  const environment = {};
  const source = String(output || '');
  for (const key of BACKEND_KEYS) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = source.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*=>\\s*([^\\n]+)`));
    if (match) environment[key] = match[1].trim();
  }
  return environment;
}

function launchdReloadPlan(input = {}) {
  const domain = String(input.domain || '');
  const label = String(input.label || '');
  const plistPath = String(input.plistPath || '');
  const drift = backendSelectorDrift(input);
  const commands = [];
  if (drift.requiresReload && domain && label && plistPath) {
    commands.push(['bootout', `${domain}/${label}`]);
    commands.push(['bootstrap', domain, plistPath]);
  }
  return { drift, commands };
}

module.exports = {
  BACKEND_KEYS,
  normalizeBackend,
  backendSelectorDrift,
  parseLaunchctlEnvironment,
  launchdReloadPlan,
};
