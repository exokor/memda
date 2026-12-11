'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  normalizeBindings,
  remapMissingCwd,
  remapWorkspacePath,
  resolveWorkspaceForPath,
} = require('../lib/workspace-bindings');
// WP-4A: the portable repository-scope contracts are registered HERE, once — no new .test file is
// added. The fixture module owns the cases, this file only hangs them off `test`.
const { registerAgentMemoryRepositoryScopeContracts } = require('./helpers/agent-memory-repository-scope-contracts');

registerAgentMemoryRepositoryScopeContracts(test);

test('workspace binding resolution uses longest matching host path', () => {
  const bindings = normalizeBindings([
    { logicalId: 'tools', hostPath: '/srv/repos/tools' },
    { logicalId: 'tools-api', hostPath: '/srv/repos/tools/api' },
  ]);

  const resolved = resolveWorkspaceForPath('/srv/repos/tools/api/packages/app', bindings);
  assert.equal(resolved.logicalId, 'tools-api');
  assert.equal(resolved.relPath, path.join('packages', 'app'));
});

test('remapMissingCwd never guesses without a logical workspace id', () => {
  const result = remapMissingCwd('/missing/mac/path', {}, [
    { logicalId: 'tools', hostPath: '/srv/repos/tools' },
  ], { exists: () => false });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'cwd_missing_no_binding');
});

test('remapWorkspacePath maps logical id and relative path when target exists', () => {
  const result = remapWorkspacePath({
    workspace_logical_id: 'tools',
    workspace_rel_path: 'ctm',
  }, [
    { logical_id: 'tools', host_path: '/srv/repos/tools' },
  ], {
    exists: (candidate) => candidate === path.resolve('/srv/repos/tools/ctm'),
  });

  assert.equal(result.ok, true);
  assert.equal(result.logicalId, 'tools');
  assert.equal(result.path, path.resolve('/srv/repos/tools/ctm'));
});
