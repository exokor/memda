'use strict';

const fs = require('fs');
const path = require('path');

function _normalizePath(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return path.resolve(raw);
}

function _normalizeLogicalId(value) {
  return String(value || '').trim().replace(/[^a-zA-Z0-9_.:-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 160);
}

function _isWithin(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function normalizeBinding(binding = {}) {
  const logicalId = _normalizeLogicalId(binding.logicalId || binding.logical_id || binding.id || binding.name);
  const hostPath = _normalizePath(binding.hostPath || binding.host_path || binding.path || binding.root);
  if (!logicalId || !hostPath) return null;
  return {
    logicalId,
    logical_id: logicalId,
    id: logicalId,
    hostInstanceId: String(binding.hostInstanceId || binding.host_instance_id || binding.currentOwnerInstanceId || '').trim(),
    hostPath,
    host_path: hostPath,
    gitRemote: String(binding.gitRemote || binding.git_remote || binding.repoRemote || '').trim(),
  };
}

function normalizeBindings(bindings = []) {
  return (Array.isArray(bindings) ? bindings : [])
    .map(normalizeBinding)
    .filter(Boolean)
    .sort((a, b) => b.hostPath.length - a.hostPath.length);
}

function resolveWorkspaceForPath(cwd, bindings = []) {
  const target = _normalizePath(cwd);
  if (!target) return null;
  for (const binding of normalizeBindings(bindings)) {
    if (!_isWithin(binding.hostPath, target)) continue;
    const rel = path.relative(binding.hostPath, target);
    return {
      logicalId: binding.logicalId,
      relPath: rel,
      hostPath: binding.hostPath,
      resolvedPath: target,
      binding,
    };
  }
  return null;
}

function remapWorkspacePath(record = {}, bindings = [], options = {}) {
  const logicalId = _normalizeLogicalId(record.logicalId || record.logical_id || record.workspace_logical_id);
  const relPath = String(record.relPath || record.rel_path || record.workspace_rel_path || '').trim();
  const exists = options.exists || fs.existsSync;
  if (!logicalId) return { ok: false, reason: 'missing_logical_id' };
  const binding = normalizeBindings(bindings).find((item) => item.logicalId === logicalId);
  if (!binding) return { ok: false, reason: 'binding_not_found', logicalId };
  const target = path.resolve(binding.hostPath, relPath || '.');
  if (!exists(target)) {
    return { ok: false, reason: 'target_missing', logicalId, path: target, binding };
  }
  return { ok: true, logicalId, relPath, path: target, binding };
}

function remapMissingCwd(cwd, record = {}, bindings = [], options = {}) {
  const exists = options.exists || fs.existsSync;
  const original = _normalizePath(cwd);
  if (original && exists(original)) return { ok: true, path: original, reason: 'original_exists' };
  const explicit = remapWorkspacePath(record, bindings, { exists });
  if (explicit.ok) return { ...explicit, reason: 'workspace_binding' };
  return {
    ok: false,
    path: original,
    reason: explicit.reason === 'missing_logical_id' ? 'cwd_missing_no_binding' : explicit.reason,
    logicalId: explicit.logicalId || _normalizeLogicalId(record.logicalId || record.workspace_logical_id),
  };
}

module.exports = {
  normalizeBinding,
  normalizeBindings,
  resolveWorkspaceForPath,
  remapWorkspacePath,
  remapMissingCwd,
};
