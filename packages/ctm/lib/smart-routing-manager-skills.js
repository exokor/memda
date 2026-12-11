'use strict';

const skillAutocomplete = require('./skill-autocomplete');

const MANAGER_EXECUTION = 'ctm-manager';
const MANAGER_AGENT = 'memda';
const DEFAULT_MANAGER_CAPABILITIES = Object.freeze([
  'smart-routing.query',
]);

const AGENT_ALIASES = Object.freeze({
  any: '',
  all: '',
  auto: '',
  '': '',
  claude: 'claude',
  'claude-code': 'claude',
  codex: 'codex',
  'codex-cli': 'codex',
  memda: 'memda',
  'memda': 'memda',
  memda: 'memda',
});

function normalizeCapability(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '.')
    .replace(/:+/g, '.')
    .replace(/[^a-z0-9.-]+/g, '.')
    .replace(/^\.+|\.+$/g, '');
}

function normalizeAgentFilter(value) {
  const raw = String(value || '').trim().toLowerCase();
  return AGENT_ALIASES[raw] !== undefined ? AGENT_ALIASES[raw] : '';
}

function parseManagerSkillInvocation(text) {
  const value = String(text || '').trim();
  if (!value) return null;
  const match = value.match(/^([/$])([A-Za-z0-9_.:-]{1,80})(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  return {
    prefix: match[1],
    name: String(match[2] || '').trim().toLowerCase(),
    args: String(match[3] || '').trim(),
  };
}

function supportedCapabilitySet(capabilities) {
  const values = Array.isArray(capabilities) && capabilities.length
    ? capabilities
    : DEFAULT_MANAGER_CAPABILITIES;
  return new Set(values.map(normalizeCapability).filter(Boolean));
}

function resolveManagerSkillInvocation(text, options = {}) {
  const parsed = parseManagerSkillInvocation(text);
  if (!parsed) return null;

  const supported = supportedCapabilitySet(options.supportedCapabilities);
  const entries = Array.isArray(options.entries)
    ? options.entries
    : skillAutocomplete.loadAllSkillEntries(options.workspaceDir);
  const skills = skillAutocomplete.filterSkillsForAgent(entries, MANAGER_AGENT);
  const candidates = skills.filter((entry) => {
    if (!entry || String(entry.name || '').toLowerCase() !== parsed.name) return false;
    if (String(entry.execution || '').trim().toLowerCase() !== MANAGER_EXECUTION) return false;
    if (entry.invocation && entry.invocation !== parsed.prefix) return false;
    return (Array.isArray(entry.capabilities) ? entry.capabilities : [])
      .map(normalizeCapability)
      .some((capability) => supported.has(capability));
  });
  if (!candidates.length) return null;

  const skill = candidates[0];
  const capabilities = (Array.isArray(skill.capabilities) ? skill.capabilities : [])
    .map(normalizeCapability)
    .filter((capability) => supported.has(capability));
  return {
    ...parsed,
    skill,
    capabilities,
  };
}

function hasCapability(invocation, capability) {
  const normalized = normalizeCapability(capability);
  return (Array.isArray(invocation?.capabilities) ? invocation.capabilities : [])
    .map(normalizeCapability)
    .includes(normalized);
}

function parseSmartRoutingQueryArgs(args) {
  const tokens = String(args || '').trim().split(/\s+/).filter(Boolean);
  const out = {
    agentType: '',
    availableOnly: false,
    unknown: [],
  };
  for (const rawToken of tokens) {
    const token = rawToken.replace(/^--?/, '').trim().toLowerCase();
    if (!token) continue;
    const agentType = normalizeAgentFilter(token);
    if (agentType || token === 'any' || token === 'all') {
      out.agentType = agentType;
      continue;
    }
    if (token === 'available' || token === 'dispatchable' || token === 'ready' || token === 'idle') {
      out.availableOnly = true;
      continue;
    }
    out.unknown.push(rawToken);
  }
  return out;
}

function smartRoutingStatusText(row) {
  if (!row) return '';
  if (row.queuedOnly) return row.unavailableReason || row.status || 'queued';
  if (row.dispatchable) return row.status || 'idle';
  return row.unavailableReason || row.status || 'unavailable';
}

function oneLine(value, maxLen = 120) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > maxLen ? `${text.slice(0, Math.max(0, maxLen - 3))}...` : text;
}

function markdownCell(value, maxLen) {
  const text = oneLine(value, maxLen);
  return text.replace(/\|/g, '\\|') || '-';
}

function sessionLabel(row) {
  const title = oneLine(row.title || row.id || 'session', 80);
  const context = [row.branch, row.cwd].filter(Boolean).join(' - ');
  return context ? `${title} (${context})` : title;
}

function smartRoutingSessionListMarkdown(rows, intent = {}, options = {}) {
  const allRows = Array.isArray(rows) ? rows : [];
  const filteredRows = options.availableOnly
    ? allRows.filter(row => row && row.dispatchable)
    : allRows;
  const available = filteredRows.filter(row => row && row.dispatchable).length;
  const agentType = options.agentType || intent.agentType || '';
  const labels = [];
  if (agentType) labels.push(`${agentType} only`);
  if (options.availableOnly) labels.push('available only');
  const suffix = labels.length ? ` (${labels.join(', ')})` : '';
  const lines = [
    `Smart routing sessions: ${available}/${filteredRows.length} available${suffix}.`,
  ];
  if (Array.isArray(options.unknown) && options.unknown.length) {
    lines.push(`Ignored query option(s): ${options.unknown.map(item => `\`${item}\``).join(', ')}.`);
  }
  lines.push('');

  if (filteredRows.length === 0) {
    lines.push('No matching active CTM sessions were found.');
    return lines.join('\n');
  }

  lines.push('| Status | Agent | Session | Summary | Link |');
  lines.push('|---|---|---|---|---|');
  const visibleRows = filteredRows.slice(0, Number(options.limit || 20) || 20);
  for (const row of visibleRows) {
    const summary = row.summary
      || row.latestPrompt
      || (row.summaryFreshness === 'updating' ? 'Summary updating from recent session history...' : 'No summary available yet.');
    const link = row.link ? `[open](${row.link})` : '-';
    lines.push([
      markdownCell(smartRoutingStatusText(row), 48),
      markdownCell(row.agentType || 'agent', 16),
      markdownCell(sessionLabel(row), 96),
      markdownCell(summary, 140),
      link,
    ].join(' | ').replace(/^/, '| ').replace(/$/, ' |'));
  }
  if (filteredRows.length > visibleRows.length) {
    lines.push('');
    lines.push(`${filteredRows.length - visibleRows.length} more session(s) omitted. Use an agent or availability filter to narrow the table.`);
  }
  return lines.join('\n');
}

module.exports = {
  DEFAULT_MANAGER_CAPABILITIES,
  MANAGER_EXECUTION,
  parseManagerSkillInvocation,
  parseSmartRoutingQueryArgs,
  resolveManagerSkillInvocation,
  hasCapability,
  smartRoutingSessionListMarkdown,
  smartRoutingStatusText,
  normalizeCapability,
  normalizeAgentFilter,
};
