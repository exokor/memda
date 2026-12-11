'use strict';

const crypto = require('crypto');

const MIGRATION_PACK_VERSION = 1;

function _json(value) {
  return JSON.stringify(value == null ? null : value);
}

function _sha256(value) {
  return crypto.createHash('sha256').update(_json(value)).digest('hex');
}

function _array(value) {
  return Array.isArray(value) ? value : [];
}

function _string(value, max = 1000) {
  return String(value || '').trim().slice(0, max);
}

function _safeWorkspaceBinding(binding = {}) {
  const logicalId = _string(binding.logicalId || binding.logical_id || binding.id, 160);
  const hostInstanceId = _string(binding.hostInstanceId || binding.host_instance_id || binding.currentOwnerInstanceId, 160);
  const hostPath = _string(binding.hostPath || binding.host_path || binding.path, 1000);
  if (!logicalId || !hostPath) return null;
  return {
    logicalId,
    hostInstanceId,
    hostPath,
    gitRemote: _string(binding.gitRemote || binding.git_remote || binding.repoRemote, 1000),
  };
}

function _safeStartupTask(task = {}) {
  const sessionId = _string(task.sessionId || task.session_id || task.ctm_session_id || task.id, 220);
  if (!sessionId) return null;
  return {
    sessionId,
    label: _string(task.label || task.title, 500),
    cmd: _string(task.cmd, 1000),
    args: _array(task.args).map((arg) => String(arg)).slice(0, 100),
    cwd: _string(task.cwd, 1000),
    modelId: task.model_id == null ? null : _string(task.model_id, 240),
    type: _string(task.type || 'pty', 80) || 'pty',
    chatSessionId: task.chat_session_id == null ? null : _string(task.chat_session_id, 240),
    branch: _string(task.branch, 500),
    worktreePath: _string(task.worktree_path, 1000),
    workspaceLogicalId: _string(task.workspace_logical_id || task.workspaceLogicalId, 160),
    workspaceRelPath: _string(task.workspace_rel_path || task.workspaceRelPath, 1000),
    originInstanceId: _string(task.origin_instance_id || task.originInstanceId, 160),
    currentOwnerInstanceId: _string(task.current_owner_instance_id || task.currentOwnerInstanceId, 160),
    leaseGeneration: Number(task.leaseGeneration || task.lease_generation || 0) || 0,
    status: _string(task.status || 'parked', 80) || 'parked',
    createdAt: _string(task.created_at || task.createdAt, 120),
    parkedAt: _string(task.parked_at || task.parkedAt, 120),
  };
}

function _safeManifest(manifest = {}) {
  return {
    instanceId: _string(manifest.instanceId || manifest.instance_id, 160),
    role: _string(manifest.role || (manifest.primary === false ? 'edge' : 'primary'), 80),
    executionHost: {
      kind: _string(manifest.executionHost && manifest.executionHost.kind, 80),
      publicOrigin: _string(manifest.executionHost && manifest.executionHost.publicOrigin, 1000),
    },
    ctm: {
      dbBackend: _string(manifest.ctm && manifest.ctm.dbBackend, 120),
    },
  };
}

function _safeFileMember(file = {}) {
  const name = _string(file.name || file.path || file.relativePath, 240);
  const kind = _string(file.kind || 'artifact', 80);
  const encoding = _string(file.encoding || 'base64', 40);
  const data = String(file.data || '').trim();
  if (!name || encoding !== 'base64' || !data) return null;
  let size = Number(file.size || 0) || 0;
  let sha256 = _string(file.sha256, 120);
  try {
    const buf = Buffer.from(data, 'base64');
    size = buf.length;
    sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  } catch {}
  return {
    name,
    kind,
    relativePath: _string(file.relativePath || file.relative_path || name, 500),
    mediaType: _string(file.mediaType || file.media_type || 'application/octet-stream', 120),
    encoding,
    size,
    sha256,
    data,
  };
}

function _fileManifest(file) {
  if (!file) return null;
  return {
    name: file.name,
    kind: file.kind,
    relativePath: file.relativePath,
    mediaType: file.mediaType,
    encoding: file.encoding,
    size: file.size,
    sha256: file.sha256,
  };
}

function createMigrationPack(input = {}) {
  const manifest = _safeManifest(input.manifest || {});
  const files = _array(input.files).map(_safeFileMember).filter(Boolean);
  const sections = {
    workspaceBindings: _array(input.workspaceBindings).map(_safeWorkspaceBinding).filter(Boolean),
    startupTasks: _array(input.startupTasks).map(_safeStartupTask).filter(Boolean),
    syncSchema: input.syncSchema && typeof input.syncSchema === 'object' ? input.syncSchema : {},
  };
  const checksums = {};
  for (const [name, value] of Object.entries(sections)) checksums[name] = _sha256(value);
  checksums.files = _sha256(files.map(_fileManifest));
  return {
    kind: 'ctm-hosted-migration-pack',
    version: MIGRATION_PACK_VERSION,
    exportedAt: _string(input.exportedAt || new Date().toISOString(), 120),
    sourceInstanceId: _string(input.sourceInstanceId || manifest.instanceId, 160),
    manifest,
    sections,
    files,
    checksums,
  };
}

function validateMigrationPack(pack = {}) {
  const errors = [];
  if (!pack || typeof pack !== 'object') errors.push('pack_not_object');
  if (pack.kind !== 'ctm-hosted-migration-pack') errors.push('invalid_kind');
  if (pack.version !== MIGRATION_PACK_VERSION) errors.push('unsupported_version');
  const sections = pack.sections && typeof pack.sections === 'object' ? pack.sections : {};
  const checksums = pack.checksums && typeof pack.checksums === 'object' ? pack.checksums : {};
  for (const name of ['workspaceBindings', 'startupTasks', 'syncSchema']) {
    const actual = _sha256(sections[name] == null ? (name === 'syncSchema' ? {} : []) : sections[name]);
    if (checksums[name] !== actual) errors.push(`checksum_mismatch:${name}`);
  }
  const files = _array(pack.files).map(_safeFileMember).filter(Boolean);
  const actualFiles = _sha256(files.map(_fileManifest));
  if ((checksums.files || _sha256([])) !== actualFiles) errors.push('checksum_mismatch:files');
  for (const file of files) {
    try {
      const actual = crypto.createHash('sha256').update(Buffer.from(file.data, 'base64')).digest('hex');
      if (actual !== file.sha256) errors.push(`file_checksum_mismatch:${file.name}`);
    } catch {
      errors.push(`file_invalid_base64:${file.name}`);
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    version: pack.version || 0,
    sourceInstanceId: _string(pack.sourceInstanceId || pack.manifest?.instanceId, 160),
    files: files.map(_fileManifest),
  };
}

module.exports = {
  MIGRATION_PACK_VERSION,
  createMigrationPack,
  validateMigrationPack,
};
