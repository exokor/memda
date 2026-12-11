'use strict';

const path = require('node:path');

const AUDIT_OUTCOMES = new Set(['pass', 'ask', 'deny', 'unavailable']);
const AUDIT_DECISIONS = new Set(['allow', 'ask', 'deny']);
const BROAD_BASH_VALUE = 'bash command';
const INLINE_FLAGS = new Set(['-e', '-c', '--eval']);
const SAFE_CANDIDATES = Object.freeze({
  'git:diff': '^Bash command git(?:\\s+--no-pager)?\\s+diff(?:\\s|$)',
  'git:log': '^Bash command git(?:\\s+--no-pager)?\\s+log(?:\\s|$)',
  'git:show': '^Bash command git(?:\\s+--no-pager)?\\s+show(?:\\s|$)',
  'git:status': '^Bash command git(?:\\s+--no-pager)?\\s+status(?:\\s|$)',
  'npm:test': '^Bash command npm\\s+(?:run\\s+)?test(?:\\s|$)',
});

function boundedToken(value, fallback = 'unknown') {
  const normalized = String(value || '').trim().toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return normalized || fallback;
}

function shellTokens(command) {
  const matches = String(command || '').slice(0, 20_000)
    .match(/"[^"]*"|'[^']*'|[^\s]+/g) || [];
  return matches
    .map(token => token.replace(/^(['"])([\s\S]*)\1$/, '$2'))
    .filter(Boolean)
    .slice(0, 128);
}

function skipEnvironmentPrefix(tokens) {
  let index = 0;
  if (path.basename(tokens[index] || '') === 'env') index++;
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index] || '')) index++;
  return tokens.slice(index);
}

function gitSubcommand(tokens) {
  const valueOptions = new Set(['-C', '--git-dir', '--work-tree', '--namespace']);
  for (let index = 1; index < tokens.length; index++) {
    const token = tokens[index];
    if (valueOptions.has(token)) {
      index++;
      continue;
    }
    if (token.startsWith('--git-dir=') || token.startsWith('--work-tree=')
        || token.startsWith('--namespace=')) continue;
    if (token.startsWith('-')) continue;
    return boundedToken(token, 'other');
  }
  return 'other';
}

function normalizeApprovalActionFamily(context = {}) {
  const tokens = skipEnvironmentPrefix(shellTokens(context.command));
  const executable = boundedToken(path.basename(tokens[0] || ''), 'unknown');
  if (executable === 'git') return `git:${gitSubcommand(tokens)}`;
  if (['node', 'python', 'python3', 'ruby', 'perl'].includes(executable)) {
    return INLINE_FLAGS.has(tokens[1]) ? `${executable}:inline` : executable;
  }
  if (['npm', 'pnpm', 'yarn'].includes(executable)) {
    const command = tokens.slice(1).find(token => !token.startsWith('-')) || 'other';
    const family = command === 'run'
      ? (tokens.slice(2).find(token => !token.startsWith('-')) || 'other')
      : command;
    return `${executable}:${boundedToken(family, 'other')}`;
  }
  return executable;
}

function normalizedRuleValue(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function isBroadBashApprovalRule(rule = {}) {
  return [rule.command_signature, rule.pattern].some(value => (
    normalizedRuleValue(value) === BROAD_BASH_VALUE
  ));
}

function createBroadRuleObservation(input = {}) {
  if (!isBroadBashApprovalRule(input.rule)) return null;
  const hardFloorOutcome = AUDIT_OUTCOMES.has(input.hardFloorOutcome)
    ? input.hardFloorOutcome
    : 'unavailable';
  const decision = AUDIT_DECISIONS.has(input.decision) ? input.decision : 'ask';
  return Object.freeze({
    schemaVersion: 1,
    ruleId: Math.max(0, Number(input.rule?.id) || 0),
    actionFamily: normalizeApprovalActionFamily(input.context),
    hardFloorOutcome,
    decision,
    humanApprovedEvidence: input.humanApprovedEvidence === true,
    candidateEnabled: false,
  });
}

function createDisabledNarrowCandidates(observations, options = {}) {
  const minimum = Math.max(2, Math.min(100, Number(options.minimumHumanApprovals) || 3));
  const grouped = new Map();
  for (const row of Array.isArray(observations) ? observations : []) {
    if (!row || row.humanApprovedEvidence !== true || row.decision !== 'allow'
        || row.hardFloorOutcome !== 'pass' || !SAFE_CANDIDATES[row.actionFamily]) continue;
    const key = `${Number(row.ruleId) || 0}:${row.actionFamily}`;
    const current = grouped.get(key) || {
      ruleId: Number(row.ruleId) || 0,
      actionFamily: row.actionFamily,
      evidenceCount: 0,
    };
    current.evidenceCount++;
    grouped.set(key, current);
  }
  return Object.freeze([...grouped.values()]
    .filter(candidate => candidate.evidenceCount >= minimum)
    .sort((left, right) => left.actionFamily.localeCompare(right.actionFamily))
    .map(candidate => Object.freeze({
      ...candidate,
      pattern: SAFE_CANDIDATES[candidate.actionFamily],
      enabled: false,
      activationRequired: true,
    })));
}

module.exports = {
  BROAD_BASH_VALUE,
  createBroadRuleObservation,
  createDisabledNarrowCandidates,
  isBroadBashApprovalRule,
  normalizeApprovalActionFamily,
};
