'use strict';

function buildEnvironmentPosture({
  mode = '',
  permissionService = null,
  sandbox = {},
  writableRoots = [],
  projectRoot = '',
  headless = false,
  headlessPolicy = '',
} = {}) {
  const readOnly = mode === 'plan' || mode === 'review' || mode === 'summary';
  const writes = readOnly
    ? 'read-only this run'
    : writableRoots.length > 0
      ? `project root + ${writableRoots.join(', ')}`
      : 'confined to project root';
  const sandboxEnabled = sandbox.enabled ?? sandbox.sandboxWrites ?? sandbox.shellSandboxEnabled ?? false;
  const networkAllowed = sandbox.networkAllowed ?? true;
  const backend = sandbox.backend ? ` (${sandbox.backend})` : '';
  const rootList = writableRoots.length ? writableRoots.join(', ') : (projectRoot || '(none)');
  const shell = sandboxEnabled
    ? `OS-sandboxed${backend} - writable roots: ${rootList}; network ${networkAllowed ? 'allowed' : 'blocked'}`
    : 'unsandboxed';
  const approvalMode = headless
    ? `headless policy: ${headlessPolicy || permissionService?.headlessPolicy || 'deny'}`
    : 'interactive - unlisted/destructive commands pause for the user';
  return [
    '# Environment posture',
    `Writes: ${writes}${projectRoot ? ` (${projectRoot})` : ''}`,
    `Shell: ${shell}`,
    `Approvals: ${approvalMode}`,
    'If the sandbox blocks something you need, say what and why - do not work around it.',
  ].join('\n');
}

module.exports = {
  buildEnvironmentPosture,
};
