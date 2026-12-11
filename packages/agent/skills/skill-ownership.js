'use strict';

const crypto = require('crypto');
const { normalizeTriggerScheduleConfig, stripSkillScheduleKeys } = require('./skill-schedule');

const OWNED_SOURCES = Object.freeze(new Set([
  'workspace',
  'user',
  'bundled',
  'registry',
  'project',
]));

const BORROWED_SOURCES = Object.freeze(new Set([
  'codex-user',
  'codex-project',
  'opencode-user',
  'opencode-project',
  'claude-user',
  'claude-project',
  'gemini-user',
  'gemini-project',
  'agents-user',
  'agents-project',
]));

const KNOWN_TRIGGER_TYPES = Object.freeze(new Set([
  'interval',
  'manual',
  'webhook',
  'event',
]));

const SOURCE_PRIORITY = Object.freeze(new Map([
  ['workspace', 0],
  ['project', 1],
  ['user', 2],
  ['bundled', 3],
  ['registry', 4],
  ['codex-project', 10],
  ['claude-project', 11],
  ['opencode-project', 12],
  ['gemini-project', 13],
  ['agents-project', 14],
  ['codex-user', 20],
  ['claude-user', 21],
  ['opencode-user', 22],
  ['gemini-user', 23],
  ['agents-user', 24],
]));

function normalizeAgent(value) {
  const normalized = String(value || '').trim().toLowerCase().replace(/_/g, '-');
  if (normalized === 'memda' || normalized === 'memda') return 'memda';
  if (normalized === '*' || normalized === 'all' || normalized === 'any') return 'all';
  if (normalized === 'claude-code') return 'claude';
  if (normalized === 'codex-cli') return 'codex';
  if (normalized === 'gemini-cli') return 'gemini';
  if (normalized === 'open-code' || normalized === 'opencode-cli') return 'opencode';
  return normalized || null;
}

function normalizeAgents(value) {
  if (value == null) return [];
  if (typeof value === 'object' && !Array.isArray(value) && value.agents != null) {
    return normalizeAgents(value.agents);
  }
  const values = Array.isArray(value)
    ? value.flat(Infinity)
    : typeof value === 'string'
      ? value.split(/[,\s]+/)
      : [value];
  return [...new Set(values.map(normalizeAgent).filter(Boolean))];
}

function agentDeclaration(skill) {
  if (!skill || typeof skill !== 'object') return { declared: false, agents: [] };

  if (skill._hasAgentDeclaration !== undefined) {
    return {
      declared: Boolean(skill._hasAgentDeclaration),
      agents: skill._hasAgentDeclaration
        ? normalizeAgents(skill._declaredAgents ?? skill.agents)
        : [],
    };
  }
  if (skill._agentsInferred === true) return { declared: false, agents: [] };

  const fields = ['agents', 'agent', 'compatible_agents', 'compatibleAgents'];
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(skill, field) && skill[field] != null) {
      return { declared: true, agents: normalizeAgents(skill[field]) };
    }
  }
  if (Object.prototype.hasOwnProperty.call(skill, 'compatibility') && skill.compatibility != null) {
    const value = typeof skill.compatibility === 'object'
      ? skill.compatibility.agents
      : skill.compatibility;
    return { declared: true, agents: normalizeAgents(value) };
  }
  return { declared: false, agents: [] };
}

function ownershipFor(skill, ownedSources) {
  const declaration = agentDeclaration(skill);
  if (declaration.declared) {
    const owned = declaration.agents.includes('memda') || declaration.agents.includes('all');
    return {
      owned,
      reason: owned ? 'declared_agent' : 'declared_other_agent',
      declared: true,
    };
  }

  const owned = ownedSources.has(String(skill?.source || ''));
  return {
    owned,
    reason: owned ? 'owned_source' : 'borrowed_source',
    declared: false,
  };
}

function skillOwnership(skill) {
  return ownershipFor(skill, OWNED_SOURCES);
}

function skillTelemetryName(skill) {
  const name = String(skill?.name || 'unknown');
  const explicitOwnership = skill?._ownership || skill?.ownership;
  let owned;
  if (explicitOwnership && typeof explicitOwnership.owned === 'boolean') {
    owned = explicitOwnership.owned;
  } else {
    const source = String(skill?.import_source_tool || skill?.source || '');
    owned = source ? skillOwnership({ ...skill, source }).owned : false;
  }
  if (owned) return name;
  const digest = crypto.createHash('sha256').update(name).digest('hex').slice(0, 16);
  return `borrowed:${digest}`;
}

// Cadence lives on `jobs` rows — a skill row
// never carries a schedule, so this mirror of the declared SKILL.md trigger
// block drops every schedule key (non-schedule config such as
// `model_candidates` survives; nothing left → null).
function deriveTriggerType(skill) {
  const rawType = skill?.trigger?.type;
  const type = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '';
  if (!KNOWN_TRIGGER_TYPES.has(type)) {
    const warning = type
      ? `unknown trigger.type "${type}"; defaulted to manual`
      : 'missing trigger.type; defaulted to manual';
    return {
      trigger_type: 'manual',
      trigger_config: null,
      derived_from: 'default',
      warning,
    };
  }

  const normalizedTrigger = normalizeTriggerScheduleConfig(type, skill.trigger);
  const config = stripSkillScheduleKeys(normalizedTrigger.config);
  return {
    trigger_type: type,
    trigger_config: config === null ? null : JSON.stringify(config),
    derived_from: 'trigger.type',
    warning: normalizedTrigger.warning,
  };
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => (
    `${JSON.stringify(key)}:${stableStringify(value[key])}`
  )).join(',')}}`;
}

function contentHashFor(entry) {
  const provided = entry?.contentHash
    || entry?.content_hash
    || entry?.import_content_hash;
  if (provided) return String(provided);
  const payload = stableStringify({
    description: entry?.description || '',
    instructions: entry?.instructions || '',
    source: entry?.source || '',
    trigger: entry?.trigger || {},
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function sourcePathFor(entry) {
  return String(entry?.filePath || entry?.sourcePath || entry?.dir || '');
}

function entryIdentity(entry) {
  return `${entry?.source || 'unknown'}:${sourcePathFor(entry) || entry?.name || 'unknown'}`;
}

function compareEntries(a, b, ownedSources) {
  const aOwned = ownershipFor(a, ownedSources).owned ? 0 : 1;
  const bOwned = ownershipFor(b, ownedSources).owned ? 0 : 1;
  if (aOwned !== bOwned) return aOwned - bOwned;
  const sourceDelta = (SOURCE_PRIORITY.get(a?.source) ?? 100)
    - (SOURCE_PRIORITY.get(b?.source) ?? 100);
  if (sourceDelta !== 0) return sourceDelta;
  const pathDelta = sourcePathFor(a).localeCompare(sourcePathFor(b));
  if (pathDelta !== 0) return pathDelta;
  return String(a?.name || '').localeCompare(String(b?.name || ''));
}

function desiredRow(entry) {
  const trigger = deriveTriggerType(entry);
  const execution = entry?.execution === 'script' ? 'script' : 'agent';
  const configuredEnabled = entry?.enabled ?? entry?.config?.enabled;
  const requires = entry?.requires || {};
  const installGated = ['bins', 'env', 'mcp'].some(key => {
    const value = requires[key];
    return Array.isArray(value) ? value.length > 0 : Boolean(value);
  });
  return {
    name: String(entry?.name || ''),
    description: String(entry?.description || ''),
    trigger_type: trigger.trigger_type,
    trigger_config: trigger.trigger_config,
    prompt_template: execution === 'script'
      ? `INTERNAL_SKILL:${entry.name}`
      : String(entry?.instructions || ''),
    execution,
    enabled: configuredEnabled === undefined
      ? (installGated ? 0 : 1)
      : (configuredEnabled ? 1 : 0),
    import_source_tool: String(entry?.source || ''),
    import_source_path: sourcePathFor(entry) || null,
    import_content_hash: contentHashFor(entry),
  };
}

function sameValue(left, right) {
  if (left == null && right == null) return true;
  return left === right;
}

function changedFields(existing, desired, { includeEnabled = false } = {}) {
  const fields = [
    'name',
    'description',
    'trigger_type',
    'trigger_config',
    'prompt_template',
    'execution',
    'import_source_tool',
    'import_source_path',
    'import_content_hash',
  ];
  if (includeEnabled) fields.push('enabled');
  return fields.filter(field => {
    if (
      field === 'prompt_template'
      && !Object.prototype.hasOwnProperty.call(existing || {}, field)
    ) {
      return false;
    }
    return !sameValue(existing?.[field], desired[field]);
  });
}

function updateOperation(existing, desired, why) {
  const changed = changedFields(existing, desired);
  if (changed.length === 0) return null;
  const changes = {};
  for (const field of changed) changes[field] = desired[field];
  changes.import_source_tool = desired.import_source_tool;
  changes.import_source_path = desired.import_source_path;
  changes.import_content_hash = desired.import_content_hash;
  return { id: existing.id, changes, why };
}

function makeDiagnostic(level, message, detail) {
  return {
    component: 'skills.ownership',
    level,
    message,
    detail,
  };
}

function planOwnedSkillSync({
  entries = [],
  dbRows = [],
  ownedSources = OWNED_SOURCES,
  now,
} = {}) {
  if (typeof now !== 'string' || !now) {
    throw new Error('planOwnedSkillSync requires an explicit now timestamp');
  }

  const sourceSet = ownedSources instanceof Set ? ownedSources : new Set(ownedSources || []);
  const result = {
    insert: [],
    update: [],
    archive: [],
    repair: [],
    skipped: [],
    shadowed: [],
    diagnostics: [],
  };

  const validEntries = [...entries].filter(item => item && item.name);
  const entriesByName = new Map();
  for (const item of validEntries) {
    const name = String(item.name);
    if (!entriesByName.has(name)) entriesByName.set(name, []);
    entriesByName.get(name).push(item);
  }

  const winners = [];
  for (const name of [...entriesByName.keys()].sort()) {
    const candidates = entriesByName.get(name).sort((a, b) => compareEntries(a, b, sourceSet));
    const winner = candidates[0];
    winners.push(winner);
    if (candidates.length > 1) {
      const shadow = {
        name,
        winner: entryIdentity(winner),
        losers: candidates.slice(1).map(entryIdentity),
      };
      result.shadowed.push(shadow);
      result.diagnostics.push(makeDiagnostic(
        'warn',
        `Shadowed skill "${name}"`,
        shadow,
      ));
    }
  }

  const rowsByName = new Map(dbRows.filter(Boolean).map(item => [String(item.name), item]));
  const matchedRowIds = new Set();
  const unmatchedOwnedWinners = [];

  for (const winner of winners) {
    const verdict = ownershipFor(winner, sourceSet);
    const existing = rowsByName.get(String(winner.name));
    if (!verdict.owned) {
      const skipped = {
        name: String(winner.name),
        source: String(winner.source || ''),
        reason: verdict.reason,
      };
      result.skipped.push(skipped);
      result.diagnostics.push(makeDiagnostic(
        'info',
        `Skipped borrowed skill "${winner.name}"`,
        skipped,
      ));
      // A borrowed skill is never adopted AND never archived. The
      // bulk import that turned every never-run borrowed row into an archived
      // 'borrowed_never_run' row is deleted, and migration 96 deletes what it
      // left behind. A borrowed row is simply not
      // ours: it is skipped, and its `enabled`/`archived_at` state is left alone.
      if (existing) matchedRowIds.add(existing.id);
      continue;
    }

    const desired = desiredRow(winner);
    const trigger = deriveTriggerType(winner);
    if (trigger.warning) result.repair.push({ name: desired.name, problem: 'no_trigger' });
    const descriptionLength = String(winner.description || '').trim().length;
    if (descriptionLength < 20) {
      result.repair.push({ name: desired.name, problem: 'thin_description' });
    }
    if (descriptionLength > 1024) {
      result.repair.push({ name: desired.name, problem: 'oversize_description' });
    }

    if (existing) {
      matchedRowIds.add(existing.id);
      const operation = updateOperation(existing, desired, 'metadata_changed');
      if (operation) result.update.push(operation);
    } else {
      unmatchedOwnedWinners.push({ winner, desired });
    }
  }

  const unmatchedRows = dbRows.filter(item => item && !matchedRowIds.has(item.id));
  const renameMatchedRows = new Set();
  for (const candidate of unmatchedOwnedWinners) {
    const rename = unmatchedRows
      .filter(row => !renameMatchedRows.has(row.id))
      .filter(row => {
        const rowSource = String(row.import_source_tool || '');
        return !rowSource || sourceSet.has(rowSource);
      })
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .find(row => (
        (row.import_content_hash
          && row.import_content_hash === candidate.desired.import_content_hash)
        || (row.import_source_path
          && row.import_source_path === candidate.desired.import_source_path)
      ));
    if (rename) {
      renameMatchedRows.add(rename.id);
      matchedRowIds.add(rename.id);
      const operation = updateOperation(rename, candidate.desired, 'renamed');
      if (operation) result.update.push(operation);
    } else {
      result.insert.push(candidate.desired);
    }
  }

  for (const existing of dbRows) {
    if (!existing || matchedRowIds.has(existing.id) || existing.archived_at) continue;
    // The ONLY archive reason left is 'disk_gone' — the row's skill
    // folder is no longer on disk. A borrowed row (an import_source_tool outside
    // the owned set) is not ours to archive: it is skipped above and left as it
    // is. Its `trigger_type` no longer buys it an exemption either, because no
    // skill is ever scheduled from a skill row (schedules are `jobs` rows).
    const source = String(existing.import_source_tool || '');
    if (source && !sourceSet.has(source)) continue;
    result.archive.push({
      id: existing.id,
      name: existing.name,
      reason: 'disk_gone',
      archived_at: now,
      restore_enabled: existing.enabled ? 1 : 0,
    });
  }

  result.insert.sort((a, b) => a.name.localeCompare(b.name));
  result.update.sort((a, b) => String(a.changes.name || a.id).localeCompare(String(b.changes.name || b.id)));
  result.archive.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  result.repair.sort((a, b) => (
    a.name.localeCompare(b.name) || a.problem.localeCompare(b.problem)
  ));
  result.skipped.sort((a, b) => a.name.localeCompare(b.name));
  result.shadowed.sort((a, b) => a.name.localeCompare(b.name));

  for (const item of result.archive) {
    result.diagnostics.push(makeDiagnostic(
      'warn',
      `Archived skill "${item.name}"`,
      item,
    ));
  }
  for (const item of result.repair) {
    result.diagnostics.push(makeDiagnostic(
      'warn',
      `Skill needs repair "${item.name}"`,
      item,
    ));
  }

  return result;
}

module.exports = {
  OWNED_SOURCES,
  BORROWED_SOURCES,
  skillOwnership,
  skillTelemetryName,
  deriveTriggerType,
  planOwnedSkillSync,
};
