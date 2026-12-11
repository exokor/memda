'use strict';

// The
// COMPLETE workspace-bindings responsibility — parsing the configured registrations (env string or
// stored rows) into the public binding DTO, and building the status payload the instance route
// publishes.
//
// Why it is its own module: this responsibility is what pushed lib/hosted-primary-runtime.js over its
// file-size ceiling when the portable-repository proof field (`explicitLogicalId`) was added.
// The ratchet is corrected at the RESPONSIBILITY boundary — the whole parser and status builder move
// here, comments and all — never by minifying the file or raising a ceiling.
//
// The generic string/format policies this parser uses (`_string`, `_token`, `_limited`,
// `_splitList`, `_truthy`, `_isHosted`, `_normalizeCapabilities`, `DEFAULT_SCHEMA_VERSION`) stay
// owned by the hosted runtime and are INJECTED through createWorkspaceBindings: this module must
// never grow a second copy of them, so a binding label, a truncated field or a hosted-mode verdict
// cannot drift from the ones every other status payload in that file is built with. The returned DTO
// is exactly the one the hosted runtime published before, plus the new append-only field.

const path = require('path');

function createWorkspaceBindings({
  DEFAULT_SCHEMA_VERSION,
  _string,
  _token,
  _limited,
  _splitList,
  _truthy,
  _isHosted,
  _normalizeCapabilities,
}) {
  function _safePathLabel(value) {
    const raw = _string(value);
    if (!raw) return '';
    return raw.replace(/\s+/g, ' ').slice(0, 300);
  }

  function _pathRisk(value) {
    const p = _string(value);
    if (!p) return '';
    if (/\/(?:Dropbox|iCloud Drive|CloudStorage)\//i.test(p)) return 'cloud_sync_path';
    if (/^\/Volumes\//i.test(p)) return 'external_or_network_volume';
    if (/^(?:nfs|smb|afp):\/\//i.test(p)) return 'network_filesystem';
    return '';
  }

  // Was the
  // logical identity EXPLICITLY configured, or did this parser make it up? Only an explicit
  // registration can ever participate in portable repository memory: a generated `workspace-N` label
  // or a path basename names a position in a list, not a repository.
  //
  // "Explicit" is stricter than "present". The supplied value must ALREADY be its own canonical token
  // — trimmed, nonempty, and inside `_token`'s charset and length — because `_token` silently
  // lowercases, collapses every disallowed run to '-', strips its dashes and truncates. A raw label
  // that only survives that rewrite names something other than what was written, and two different raw
  // labels can sanitize onto ONE token; hashing such a label as proof would equate two repositories.
  // Returns the canonical id (equal to the raw value by construction) or '' when this is not proof.
  function _explicitLogicalId(value) {
    const raw = _string(value);
    if (!raw) return '';
    const canonical = _token(raw, '');
    return canonical && canonical === raw ? canonical : '';
  }

  function _bindingFromObject(raw, index, manifest) {
    if (!raw || typeof raw !== 'object') return null;
    const supplied = raw.logicalId || raw.logical_id || raw.id || raw.name;
    const logicalId = _token(supplied || `workspace-${index + 1}`, `workspace-${index + 1}`);
    const hostPath = _safePathLabel(raw.hostPath || raw.host_path || raw.path || raw.root || '');
    const risk = _pathRisk(hostPath);
    return {
      id: logicalId,
      name: _limited(raw.name || raw.label || logicalId, logicalId, 80),
      hostPath,
      repoRemote: _limited(raw.repoRemote || raw.repo_remote || raw.remote || '', '', 300),
      worktreePolicy: _token(raw.worktreePolicy || raw.worktree_policy || raw.policy || 'primary-owned', 'primary-owned'),
      currentOwnerInstanceId: _limited(raw.currentOwnerInstanceId || raw.current_owner_instance_id || manifest?.instanceId || '', '', 160),
      syncStatus: _token(raw.syncStatus || raw.sync_status || 'local_only', 'local_only'),
      conflictPolicy: _token(raw.conflictPolicy || raw.conflict_policy || 'owner_wins', 'owner_wins'),
      localEdgeCapabilities: _normalizeCapabilities(raw.localEdgeCapabilities || raw.local_edge_capabilities || raw.capabilities || ''),
      risk: risk || null,
      // Append-only: `id`/`name` above are unchanged; this says whether `id` was written by the
      // operator (true) or generated here (false). It is the ONLY field a portable-scope proof may
      // trust, and a `source:'db'` status is never proof whatever this says.
      explicitLogicalId: _explicitLogicalId(supplied) !== '',
    };
  }

  function _bindingFromToken(raw, index, manifest) {
    const token = _string(raw);
    if (!token) return null;
    const equalsIdx = token.indexOf('=');
    const namePart = equalsIdx >= 0 ? token.slice(0, equalsIdx) : '';
    const pathPart = equalsIdx >= 0 ? token.slice(equalsIdx + 1) : token;
    const hostPath = _safePathLabel(pathPart);
    const fallbackName = path.basename(hostPath || '') || `workspace-${index + 1}`;
    const id = _token(namePart || fallbackName, `workspace-${index + 1}`);
    const risk = _pathRisk(hostPath);
    return {
      id,
      name: _limited(namePart || fallbackName, id, 80),
      hostPath,
      repoRemote: '',
      worktreePolicy: 'primary-owned',
      currentOwnerInstanceId: _limited(manifest?.instanceId || '', '', 160),
      syncStatus: 'local_only',
      conflictPolicy: 'owner_wins',
      localEdgeCapabilities: [],
      risk: risk || null,
      // Only the explicit `<name>=<path>` spelling is proof — a bare `<path>` token has its name
      // generated from the basename, which is not a registration of anything.
      explicitLogicalId: _explicitLogicalId(namePart) !== '',
    };
  }

  function _parseWorkspaceBindingRaw(raw, manifest) {
    const text = _string(raw);
    if (!text) return [];
    if (text.startsWith('[')) {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) {
          return parsed.map((item, index) => _bindingFromObject(item, index, manifest)).filter(Boolean);
        }
      } catch {
        return [];
      }
    }
    return _splitList(text).map((item, index) => _bindingFromToken(item, index, manifest)).filter(Boolean);
  }

  function buildWorkspaceBindingsStatus(options = {}) {
    const env = options.env || process.env;
    const manifest = options.manifest || {};
    const raw = options.raw || env.CTM_WORKSPACE_BINDINGS_CONFIG || env.CTM_WORKSPACE_BINDINGS || '';
    const parsedBindings = _parseWorkspaceBindingRaw(raw, manifest);
    const dbBindings = Array.isArray(options.bindings) ? options.bindings : [];
    const bindings = dbBindings.length ? dbBindings.map((binding, index) => _bindingFromObject(binding, index, manifest)).filter(Boolean) : parsedBindings;
    const enabled = _truthy(env.CTM_WORKSPACE_BINDINGS_ENABLED) || bindings.length > 0;
    const warnings = [];
    if (enabled && !bindings.length) warnings.push('workspace_bindings_enabled_without_entries');
    if (_isHosted(manifest) && !enabled) warnings.push('hosted_primary_without_workspace_bindings');
    for (const binding of bindings) {
      if (binding.risk) warnings.push(`${binding.id}:${binding.risk}`);
    }
    return {
      ok: true,
      schemaVersion: DEFAULT_SCHEMA_VERSION,
      enabled,
      owner: 'primary',
      source: dbBindings.length ? 'db' : (raw ? 'env' : 'none'),
      instanceId: _limited(manifest.instanceId || env.CTM_INSTANCE_ID || '', '', 160),
      fields: [
        'logical_workspace_id',
        'host_path',
        'repo_remote',
        'worktree_policy',
        'current_owner_instance_id',
        'local_edge_capabilities',
      ],
      bindings,
      warnings,
    };
  }

  return { buildWorkspaceBindingsStatus };
}

module.exports = { createWorkspaceBindings };
