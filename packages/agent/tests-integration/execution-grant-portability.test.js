'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const MODULE = path.resolve(__dirname, '../coding/execution-grant.js');

function childValid(grant, scope, env = process.env) {
  const script = [
    `const { validateExecutionGrant } = require(${JSON.stringify(MODULE)});`,
    `process.stdout.write(String(validateExecutionGrant(${JSON.stringify(grant)}, ${JSON.stringify(scope)})));`,
  ].join('\n');
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout === 'true';
}

test('signed execution grant survives JSON and process boundaries', () => {
  const { issueExecutionGrant } = require('../coding/execution-grant');
  const scope = {
    tool: 'run_shell', input: { command: 'gws sheets get abc' },
    cwd: '/tmp/project', projectRoot: '/tmp/project',
  };
  const grant = JSON.parse(JSON.stringify(issueExecutionGrant(scope, { permissionContextId: 'perm-1' })));

  assert.equal(childValid(grant, scope), true);
  const tamperedSig = `${grant.sig[0] === '0' ? '1' : '0'}${grant.sig.slice(1)}`;
  assert.equal(childValid({ ...grant, sig: tamperedSig }, scope), false);
  assert.equal(childValid(grant, { ...scope, input: { command: 'gws drive list' } }), false);
});

test('portable grant flag restores WeakSet-only behavior', () => {
  const previous = process.env.MEMDA_EXEC_GRANT_PORTABLE;
  process.env.MEMDA_EXEC_GRANT_PORTABLE = '0';
  delete require.cache[MODULE];
  const { issueExecutionGrant, validateExecutionGrant } = require(MODULE);
  const scope = { tool: 'run_shell', input: { command: 'custom cmd' }, cwd: '/tmp/p', projectRoot: '/tmp/p' };
  const grant = issueExecutionGrant(scope);
  assert.equal(validateExecutionGrant(grant, scope), true);
  assert.equal(validateExecutionGrant(JSON.parse(JSON.stringify(grant)), scope), false);
  if (previous === undefined) delete process.env.MEMDA_EXEC_GRANT_PORTABLE;
  else process.env.MEMDA_EXEC_GRANT_PORTABLE = previous;
  delete require.cache[MODULE];
});

test('portable grants expire', async () => {
  const previous = process.env.MEMDA_EXEC_GRANT_TTL_MS;
  process.env.MEMDA_EXEC_GRANT_TTL_MS = '5';
  delete require.cache[MODULE];
  const { issueExecutionGrant, validateExecutionGrant } = require(MODULE);
  const scope = { tool: 'run_shell', input: { command: 'custom cmd' }, cwd: '/tmp/p', projectRoot: '/tmp/p' };
  const grant = issueExecutionGrant(scope);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(validateExecutionGrant(JSON.parse(JSON.stringify(grant)), scope), false);
  if (previous === undefined) delete process.env.MEMDA_EXEC_GRANT_TTL_MS;
  else process.env.MEMDA_EXEC_GRANT_TTL_MS = previous;
  delete require.cache[MODULE];
});
