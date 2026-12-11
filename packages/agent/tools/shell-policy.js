'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadPermissionRuleLayers, wildcardMatch } = require('./permission-rules');

// Shell execution policy shared by the local tool runner and static analyzer.
// Keep this module dependency-free so shell analysis never imports local-tools.

const SHELL_ALLOWLIST = new Set([
  // File ops
  'ls', 'cat', 'head', 'tail', 'wc', 'find', 'file', 'stat', 'du', 'df',
  'mkdir', 'cp', 'mv', 'touch', 'tee', 'readlink', 'realpath',
  // Path utilities
  'cd', 'pwd', 'basename', 'dirname', 'which', 'type', 'command',
  // Search
  'grep', 'rg', 'ag', 'fzf',
  // Text processing
  'sort', 'uniq', 'cut', 'tr', 'awk', 'sed', 'jq', 'yq', 'diff', 'comm',
  'xargs', 'tee', 'fmt', 'column',
  // Network
  'curl', 'wget', 'ping', 'dig', 'host', 'nslookup',
  // Dev tools
  'git', 'node', 'npm', 'npx', 'python', 'python3', 'pip', 'pip3', 'pytest', 'bun', 'deno',
  'make', 'cargo', 'go', 'ruby', 'perl', 'tsc',
  // Cloud / infra
  'fly', 'docker', 'kubectl',
  // System info
  'date', 'echo', 'env', 'whoami', 'hostname', 'uname', 'uptime', 'ps', 'top',
  'id', 'groups', 'printenv', 'locale', 'lsof',
  // macOS specific
  'open', 'pbcopy', 'pbpaste', 'say', 'defaults', 'mdfind', 'mdls',
  'osascript', 'screencapture', 'sw_vers', 'system_profiler',
  // Archive
  'tar', 'zip', 'unzip', 'gzip', 'gunzip', 'xz', 'bzip2',
  // Misc utilities
  'less', 'more', 'true', 'false', 'yes', 'test', 'expr', 'seq', 'sleep',
  'md5', 'shasum', 'base64', 'xxd',
]);

// Commands that can NEVER run and cannot be approved (immutable floor).
const SHELL_FORBIDDEN_FLOOR = new Set([
  'sudo', 'su', 'dd', 'mkfs', 'fdisk', 'diskutil', 'shutdown', 'reboot',
]);
// Destructive commands that require an explicit user approval per use.
const SHELL_DESTRUCTIVE_ASK = new Set([
  'rm', 'rmdir', 'kill', 'killall', 'chmod', 'chown', 'chgrp',
]);
const SHELL_PERSIST_BAN = Object.freeze([
  { head: 'node', flags: ['-e', '--eval'] },
  { head: 'nodejs', flags: ['-e', '--eval'] },
  { head: 'python', flags: ['-c'] },
  { head: 'python3', flags: ['-c'] },
  { head: 'ruby', flags: ['-e'] },
  { head: 'perl', flags: ['-e'] },
  { head: 'bash', flags: ['-c'] },
  { head: 'sh', flags: ['-c'] },
  { head: 'zsh', flags: ['-c'] },
]);

function isPersistBanned(tokens = [], command = '') {
  if (!Array.isArray(tokens) || tokens.length < 1) return false;
  if (Array.isArray(tokens[0])) {
    return tokens.some((clause) => isPersistBanned(clause, command));
  }
  const head = path.basename(String(tokens[0] || ''));
  const shape = SHELL_PERSIST_BAN.find((entry) => entry.head === head);
  if (!shape) return false;
  const interpreterHeredoc = /^(?:python3?|nodejs?|ruby|perl|bash|sh|zsh)$/.test(head)
    && /(?:^|[\s;|&])<<-?\s*(?:['"])?[A-Za-z_][A-Za-z0-9_]*/m.test(String(command || ''));
  if (interpreterHeredoc) return true;
  return tokens.slice(1).some((token) => shape.flags.includes(token)
    || (/^(?:python3?|nodejs?|ruby|perl)$/.test(head) && String(token).startsWith('<<'))
    || (['bash', 'sh', 'zsh'].includes(head) && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(token)));
}
// Frozen union kept for read-only consumers and for the flag-off legacy path.
const SHELL_DENYLIST = new Set([...SHELL_FORBIDDEN_FLOOR, ...SHELL_DESTRUCTIVE_ASK]);
function destructiveAskEnabled() { return process.env.MEMDA_SHELL_DESTRUCTIVE_ASK !== '0'; }

const MEMDA_BIN_CACHE_TTL_MS = 60_000;
let _memdaBinCache = null;

function memdaBinHeads() {
  const binDir = require('@memda/shared/gws-paths').resolveGwsPaths({ env: process.env, homeDir: os.homedir() }).binDir;
  const now = Date.now();
  if (_memdaBinCache && _memdaBinCache.binDir === binDir && now - _memdaBinCache.checkedAt < MEMDA_BIN_CACHE_TTL_MS) {
    return [..._memdaBinCache.heads];
  }
  const heads = [];
  try {
    for (const name of fs.readdirSync(binDir)) {
      const filePath = path.join(binDir, name);
      try {
        const stat = fs.statSync(filePath);
        if (stat.isFile() && (stat.mode & 0o111) !== 0) heads.push(name);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  _memdaBinCache = { binDir, checkedAt: now, heads };
  return [...heads];
}

function commandHeadFromPattern(pattern) {
  const head = String(pattern || '').trim().split(/\s+/, 1)[0];
  return head && !/[?*]/.test(head) ? path.basename(head) : '';
}

function layeredHeadDecision(head, layers) {
  const rank = { allow: 0, ask: 1, deny: 2 };
  let decision = null;
  for (const rules of layers) {
    const match = rules.findLast((rule) => wildcardMatch('bash', rule.permission) && wildcardMatch(`${head} *`, rule.pattern));
    if (match && (!decision || rank[match.action] > rank[decision])) decision = match.action;
  }
  return decision;
}

function hasHeadLevelRule(head, rules) {
  return rules.some((rule) => {
    if (!wildcardMatch('bash', rule.permission)) return false;
    const pattern = String(rule.pattern || '').trim();
    return pattern === head || pattern === `${head} *`;
  });
}

function resolveShellPolicy({ projectRoot = '', projectTrusted = false } = {}) {
  const allow = new Set(SHELL_ALLOWLIST);
  for (const head of memdaBinHeads()) allow.add(head);
  if (process.env.MEMDA_SHELL_POLICY_LAYERS !== '0') {
    const { userRules, projectRules } = loadPermissionRuleLayers(projectRoot);
    const effectiveProjectRules = projectTrusted
      ? projectRules
      : projectRules.filter((rule) => rule.action !== 'allow');
    const heads = new Set([...userRules, ...effectiveProjectRules].map((rule) => commandHeadFromPattern(rule.pattern)).filter(Boolean));
    for (const head of heads) {
      if (layeredHeadDecision(head, [userRules, effectiveProjectRules]) === 'allow') allow.add(head);
      else if (hasHeadLevelRule(head, [...userRules, ...effectiveProjectRules])) allow.delete(head);
    }
  }
  return { allow, deny: new Set(SHELL_DENYLIST) };
}

function clearShellPolicyCaches() {
  _memdaBinCache = null;
}

module.exports = {
  SHELL_ALLOWLIST,
  SHELL_DENYLIST,
  SHELL_FORBIDDEN_FLOOR,
  SHELL_DESTRUCTIVE_ASK,
  SHELL_PERSIST_BAN,
  isPersistBanned,
  destructiveAskEnabled,
  resolveShellPolicy,
  memdaBinHeads,
  clearShellPolicyCaches,
};
