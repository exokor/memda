'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

const SHELL_ACTION_PLAN_VERSION = 2;
const SHELL_PARSER_REVISION = 'shell-plan-2026-08-09.1';
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELLS = new Set(['bash', 'sh', 'zsh']);

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
}

function semanticPlan(plan = {}) {
  return {
    schemaVersion: SHELL_ACTION_PLAN_VERSION,
    parserRevision: SHELL_PARSER_REVISION,
    cwd: path.resolve(plan.cwd || process.cwd()),
    projectRoot: path.resolve(plan.projectRoot || plan.cwd || process.cwd()),
    actions: (plan.actions || []).map((action, index) => ({
      index,
      connectorBefore: action.connectorBefore || (index === 0 ? 'start' : 'sequence'),
      argv: (action.argv || []).map(String),
      launchChain: (action.launchChain || []).map(String),
      effectiveExecutable: String(action.effectiveExecutable || ''),
      effectiveArgv: (action.effectiveArgv || []).map(String),
      kind: String(action.kind || 'execute'),
      fileTargets: (action.fileTargets || []).map((target) => ({
        path: path.resolve(target.path),
        access: String(target.access || 'read'),
      })),
      dynamic: action.dynamic === true,
      opaqueReason: String(action.opaqueReason || ''),
    })),
    environmentDelta: stableValue(plan.environmentDelta || {}),
    hasDynamicExecution: plan.hasDynamicExecution === true,
  };
}

function hashShellActionPlan(plan = {}) {
  return crypto.createHash('sha256').update(JSON.stringify(stableValue(semanticPlan(plan)))).digest('hex');
}

function createShellActionPlan(plan = {}) {
  const semantic = semanticPlan(plan);
  return Object.freeze({
    ...semantic,
    provider: String(plan.provider || 'memda'),
    rawCommand: String(plan.rawCommand || ''),
    planHash: hashShellActionPlan(semantic),
  });
}

function validateShellActionPlan(plan) {
  return Boolean(
    plan
    && plan.schemaVersion === SHELL_ACTION_PLAN_VERSION
    && plan.parserRevision === SHELL_PARSER_REVISION
    && Array.isArray(plan.actions)
    && typeof plan.planHash === 'string'
    && plan.planHash === hashShellActionPlan(plan)
  );
}

function basename(token) {
  return path.basename(String(token || ''));
}

function consumeOptions(tokens, index, valueFlags = new Set()) {
  let cursor = index;
  while (cursor < tokens.length) {
    const token = tokens[cursor];
    if (token === '--') return cursor + 1;
    if (!token.startsWith('-') || token === '-') return cursor;
    if (valueFlags.has(token)) cursor += 2;
    else cursor += 1;
  }
  return cursor;
}

function normalizeShellActionTokens(inputTokens = []) {
  const original = inputTokens.map(String);
  let tokens = [...original];
  const launchChain = [];
  const environmentDelta = {};
  let opaqueReason = '';

  while (tokens.length && ASSIGNMENT.test(tokens[0])) {
    const assignment = tokens.shift();
    const split = assignment.indexOf('=');
    environmentDelta[assignment.slice(0, split)] = assignment.slice(split + 1);
  }

  let changed = true;
  while (tokens.length && changed) {
    changed = false;
    const executable = basename(tokens[0]);
    if (executable === 'command' || executable === 'exec') {
      launchChain.push(executable);
      const valueFlags = executable === 'exec' ? new Set(['-a', '--argv0']) : new Set();
      const cursor = consumeOptions(tokens, 1, valueFlags);
      if (executable === 'exec' && tokens.slice(1, cursor).some(token => token === '-a' || token === '--argv0')) {
        opaqueReason = 'exec_argv0';
      }
      tokens = tokens.slice(cursor);
      changed = true;
    } else if (executable === 'env') {
      launchChain.push(executable);
      let cursor = 1;
      while (cursor < tokens.length) {
        const token = tokens[cursor];
        if (ASSIGNMENT.test(token)) {
          const split = token.indexOf('=');
          environmentDelta[token.slice(0, split)] = token.slice(split + 1);
          cursor += 1;
        } else if (token === '-u' || token === '--unset' || token === '-C' || token === '--chdir') {
          if (token === '-C' || token === '--chdir') opaqueReason = 'env_chdir';
          cursor += 2;
        } else if (token === '-S' || token === '--split-string') {
          opaqueReason = 'env_split_string';
          cursor = tokens.length;
        } else if (token === '--' || token === '-i' || token === '--ignore-environment' || token === '-0' || token === '--null') {
          cursor += 1;
        } else if (token.startsWith('-') && !token.includes('=')) {
          opaqueReason = `unsupported_env_option:${token}`;
          cursor = tokens.length;
        } else break;
      }
      tokens = tokens.slice(cursor);
      changed = true;
    } else if (executable === 'timeout') {
      launchChain.push(executable);
      const cursor = consumeOptions(tokens, 1, new Set(['-k', '--kill-after', '-s', '--signal']));
      if (tokens[cursor - 1] === '--') opaqueReason = 'timeout_missing_duration';
      const durationIndex = cursor;
      tokens = tokens.slice(Math.min(tokens.length, durationIndex + 1));
      changed = true;
    } else if (executable === 'nice') {
      launchChain.push(executable);
      tokens = tokens.slice(consumeOptions(tokens, 1, new Set(['-n', '--adjustment'])));
      changed = true;
    } else if (executable === 'nohup') {
      launchChain.push(executable);
      tokens = tokens.slice(consumeOptions(tokens, 1));
      changed = true;
    } else if (executable === 'stdbuf') {
      launchChain.push(executable);
      tokens = tokens.slice(consumeOptions(tokens, 1, new Set(['-i', '--input', '-o', '--output', '-e', '--error'])));
      changed = true;
    }
  }

  const effectiveExecutable = basename(tokens[0]);
  return {
    original,
    tokens,
    launchChain,
    environmentDelta,
    effectiveExecutable,
    effectiveArgv: tokens.slice(1),
    opaqueReason: opaqueReason || (!effectiveExecutable ? 'missing_executable' : ''),
  };
}

function nestedShellSource(normalized) {
  if (!SHELLS.has(normalized.effectiveExecutable)) return '';
  const argv = normalized.effectiveArgv;
  const flagIndex = argv.findIndex((token) => /^-[A-Za-z]*c[A-Za-z]*$/.test(token));
  return flagIndex >= 0 ? String(argv[flagIndex + 1] || '') : '';
}

function xargsCommandTokens(normalized) {
  if (normalized.effectiveExecutable !== 'xargs') return null;
  const valueFlags = new Set(['-a', '--arg-file', '-E', '--eof', '-I', '--replace', '-L', '--max-lines', '-n', '--max-args', '-P', '--max-procs', '-s', '--max-chars']);
  const index = consumeOptions(normalized.tokens, 1, valueFlags);
  return normalized.tokens.slice(index);
}

function findExecTokens(normalized) {
  if (normalized.effectiveExecutable !== 'find') return null;
  const start = normalized.tokens.findIndex((token) => ['-exec', '-execdir', '-ok', '-okdir'].includes(token));
  if (start < 0) return null;
  const end = normalized.tokens.findIndex((token, index) => index > start && (token === ';' || token === '\\;' || token === '+'));
  return normalized.tokens.slice(start + 1, end < 0 ? normalized.tokens.length : end);
}

module.exports = {
  SHELL_ACTION_PLAN_VERSION,
  SHELL_PARSER_REVISION,
  createShellActionPlan,
  hashShellActionPlan,
  validateShellActionPlan,
  normalizeShellActionTokens,
  nestedShellSource,
  xargsCommandTokens,
  findExecTokens,
};
