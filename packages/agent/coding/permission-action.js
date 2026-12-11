'use strict';

const path = require('node:path');
const { createActionEnvelope } = require('@memda/shared/permission-kernel');

const FILE_ACCESS = Object.freeze({
  read_file: 'read',
  write_file: 'write',
  edit_file: 'write',
  multi_edit: 'write',
  apply_patch: 'write',
  write_outside_root: 'write',
});

function fileTargets(tool, input, root) {
  if (!FILE_ACCESS[tool]) return [];
  const raw = input.file_path || input.path || input.target || '';
  if (!raw) return [];
  const resolved = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(root || process.cwd(), raw);
  return [{ path: resolved, access: FILE_ACCESS[tool] }];
}

function mcpIdentity(tool, input) {
  if (tool === 'mcp_call') return { server: input.server || '', tool: input.tool || '' };
  if (String(tool).startsWith('mcp__')) {
    const [, server = '', ...parts] = String(tool).split('__');
    return { server, tool: parts.join('__') };
  }
  return { server: '', tool: '' };
}

function createMemdaActionEnvelope({
  tool = '', input = {}, cwd = '', projectRoot = '', sessionId = '',
  turnId = '', callId = '', approvalId = '', env = {},
} = {}) {
  const root = projectRoot || cwd || '';
  return createActionEnvelope({
    provider: 'memda',
    actor: 'coding-agent',
    tool,
    command: tool === 'run_shell' ? String(input.command || '') : '',
    cwd: input.cwd || cwd || root,
    projectRoot: root,
    files: fileTargets(tool, input, root),
    networkTargets: [input.url, input.host, input.hostname, input.domain].filter(Boolean),
    mcp: mcpIdentity(tool, input),
    env,
    input,
    sessionId,
    turnId,
    callId,
    approvalId,
  });
}

module.exports = { createMemdaActionEnvelope };
