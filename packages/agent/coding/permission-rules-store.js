'use strict';

const path = require('node:path');
const { wildcardMatch } = require('../tools/permission-rules');
const {
  SHELL_FORBIDDEN_FLOOR,
  SHELL_DESTRUCTIVE_ASK,
  destructiveAskEnabled,
  isPersistBanned,
} = require('../tools/shell-policy');

const KV_PREFIX = 'permission:always:';
const USER_SCOPE = '@user';
const _memoryRules = new Map();

class PermissionRulesStore {
  constructor({ brain = null, namespace = KV_PREFIX } = {}) {
    this.brain = brain;
    this.namespace = namespace;
  }

  list(projectRoot = '') {
    return this._load(projectRoot);
  }

  addAlways({ projectRoot = '', permission, pattern = '*', tool = '', fingerprint = '', metadata = {} } = {}) {
    if (!permission) throw new Error('permission is required');
    const rules = this._load(projectRoot);
    const normalized = {
      permission,
      pattern,
      tool,
      fingerprint: fingerprint || metadata.fingerprint || '',
      metadata,
      createdAt: new Date().toISOString(),
    };
    const exists = rules.some((rule) =>
      rule.permission === normalized.permission &&
      rule.pattern === normalized.pattern &&
      rule.tool === normalized.tool &&
      (rule.fingerprint || '') === normalized.fingerprint
    );
    if (!exists) {
      rules.push(normalized);
      this._save(projectRoot, rules);
    }
    return normalized;
  }

  persistAlwaysRule({ scope = 'project', projectRoot = '', permission = 'bash', tool = 'run_shell', tokens = [], commandClauses = [], command = '', metadata = {} } = {}) {
    if (permission === 'project_skill') {
      // A repository command skill: store the exact name#definition-hash pattern (never a
      // wildcard), or nothing when its definition asks to be confirmed every time.
      const exact = require('../tools/project-skill-approval').projectSkillAlwaysRule(metadata);
      if (exact.refused) return { ok: false, refused: true, reason: exact.reason };
      return this.addAlways({
        projectRoot: scope === 'user' ? USER_SCOPE : projectRoot,
        permission,
        pattern: exact.pattern,
        tool,
        fingerprint: '',
        metadata: { ...metadata, fingerprint: '', scope },
      });
    }
    const prefix = require('../tools/shell-analyzer').bashArityPrefix(tokens);
    const pattern = prefix.length ? `${prefix.join(' ')} *` : '*';
    const head = prefix.length ? path.basename(prefix[0]) : '';
    // Never let an "always" reply mint a durable auto-allow rule for a
    // destructive or forbidden-floor shell head — that would let a single user
    // click silently re-approve `rm`/`sudo`/etc for every future turn, defeating
    // the per-use ask (and the floor's "never approvable" guarantee).
    if (permission === 'bash' && destructiveAskEnabled() && head
      && (SHELL_FORBIDDEN_FLOOR.has(head) || SHELL_DESTRUCTIVE_ASK.has(head))) {
      return { ok: false, refused: true, reason: 'destructive-head' };
    }
    const persistShape = Array.isArray(commandClauses) && commandClauses.length > 0 ? commandClauses : tokens;
    if (permission === 'bash' && process.env.MEMDA_VERDICT_AUTHORITY !== '0' && isPersistBanned(persistShape, command)) {
      return { ok: false, refused: true, reason: 'persist_ban' };
    }
    return this.addAlways({
      projectRoot: scope === 'user' ? USER_SCOPE : projectRoot,
      permission,
      pattern,
      tool,
      fingerprint: '',
      metadata: { ...metadata, fingerprint: '', scope },
    });
  }

  findAlways({ projectRoot = '', permission, pattern = '*', tool = '', fingerprint = '' } = {}) {
    const roots = uniqueRoots(projectRoot);
    for (const root of roots) {
      for (const rule of this._load(root)) {
        // Defense against pre-existing KV rows persisted before this guard
        // existed: never honor a stored bash rule whose head is destructive or
        // floor, regardless of how it got into the store.
        if (rule.permission === 'bash' && isDestructiveOrFloorHead(rule.pattern)) continue;
        if (tool && rule.tool && rule.tool !== tool) continue;
        if (fingerprint) {
          if (rule.fingerprint && rule.fingerprint !== fingerprint) continue;
          if (!rule.fingerprint && !rule.metadata?.scope && !isExactLegacyMatch(rule, { permission, pattern, tool })) continue;
        }
        if (wildcardMatch(permission || '', rule.permission || '*') && wildcardMatch(pattern || '', rule.pattern || '*')) {
          return rule;
        }
      }
    }
    return null;
  }

  _load(projectRoot = '') {
    const key = this._key(projectRoot);
    const raw = this._getKv(key);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  _save(projectRoot = '', rules = []) {
    this._setKv(this._key(projectRoot), JSON.stringify(rules));
  }

  _key(projectRoot = '') {
    return this.namespace + normalizeRoot(projectRoot || 'global');
  }

  _getKv(key) {
    if (this.brain?.getKv) return this.brain.getKv(key);
    try {
      const brain = require('../brain');
      if (brain?.getKv) return brain.getKv(key);
    } catch {
      /* expected: require('../brain') throws when the brain module is unavailable and
         getKv throws when its DB is closed or busy; the caller falls through to the
         process-local _memoryRules map below, which is this store's documented
         no-brain backing. */
    }
    return _memoryRules.get(key) || '';
  }

  _setKv(key, value) {
    if (this.brain?.setKv) return this.brain.setKv(key, value);
    try {
      const brain = require('../brain');
      if (brain?.setKv) return brain.setKv(key, value);
    } catch {
      /* expected: require('../brain') throws when the brain module is unavailable and
         setKv throws when its DB is closed or busy; the rule is instead written to the
         process-local _memoryRules map below, so the caller's rule still applies for the
         life of this process rather than the save failing outright. */
    }
    _memoryRules.set(key, value);
    return null;
  }
}

function normalizeRoot(projectRoot) {
  if (!projectRoot || projectRoot === 'global') return 'global';
  return path.resolve(projectRoot);
}

function uniqueRoots(projectRoot) {
  const roots = [normalizeRoot(projectRoot), USER_SCOPE, 'global'];
  return [...new Set(roots)];
}

function isExactLegacyMatch(rule, request) {
  return !hasWildcard(rule.permission)
    && !hasWildcard(rule.pattern)
    && rule.permission === request.permission
    && rule.pattern === request.pattern
    && (!rule.tool || !request.tool || rule.tool === request.tool);
}

function hasWildcard(value) {
  return String(value || '').includes('*');
}

function isDestructiveOrFloorHead(pattern) {
  const head = path.basename(String(pattern || '').trim().split(/\s+/, 1)[0] || '');
  return Boolean(head) && (SHELL_FORBIDDEN_FLOOR.has(head) || SHELL_DESTRUCTIVE_ASK.has(head));
}

function clearMemoryRules() {
  _memoryRules.clear();
}

module.exports = {
  PermissionRulesStore,
  USER_SCOPE,
  clearMemoryRules,
};
