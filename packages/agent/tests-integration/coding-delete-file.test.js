'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  LOCAL_TOOL_DEFINITIONS,
  deleteFile,
} = require('../tools/local-tools');
const { ToolExecutionController } = require('../coding/tool-execution-controller');

test('delete_file is a provider-visible, approval-gated tool', async () => {
  const definition = LOCAL_TOOL_DEFINITIONS.find((tool) => tool.name === 'delete_file');
  assert.ok(definition, 'delete_file must be exposed to the provider');
  assert.deepEqual(definition.input_schema.required, ['file_path']);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-delete-permission-'));
  const target = path.join(root, 'scratch.csv');
  fs.writeFileSync(target, 'scratch');
  const permissionRequests = [];
  const controller = new ToolExecutionController({
    cwd: root,
    projectRoot: root,
    toolRegistry: { execute: async () => ({ ok: true }) },
    permissionService: {
      async authorize(request) {
        permissionRequests.push(request);
        return { decision: 'deny', source: 'test', reason: 'approval required' };
      },
    },
  });

  const result = await controller.execute({ name: 'delete_file', input: { file_path: target } });
  assert.equal(result.denied, true);
  assert.equal(permissionRequests.length, 1);
  assert.equal(permissionRequests[0].tool, 'delete_file');
  assert.equal(fs.existsSync(target), true, 'a denied delete must not touch the file');
});

test('delete_file only removes files inside the project and protects root/.git', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-delete-root-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-delete-outside-'));
  const target = path.join(root, 'scratch.csv');
  const gitFile = path.join(root, '.git', 'config');
  fs.mkdirSync(path.dirname(gitFile));
  fs.writeFileSync(target, 'scratch');
  fs.writeFileSync(gitFile, 'protected');

  const removed = await deleteFile(target, { projectRoot: root });
  assert.equal(removed.deleted, true);
  assert.equal(fs.existsSync(target), false);

  await assert.rejects(() => deleteFile(root, { projectRoot: root }), /project root/i);
  await assert.rejects(() => deleteFile(gitFile, { projectRoot: root }), /\.git/i);
  await assert.rejects(() => deleteFile(path.join(outside, 'escape.txt'), { projectRoot: root }), /outside/i);
});

test('delete_file removes an in-project symlink, never its target or an outside target', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-delete-symlink-root-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-delete-symlink-outside-'));
  const target = path.join(root, 'target.txt');
  const link = path.join(root, 'link.txt');
  const outsideTarget = path.join(outside, 'outside.txt');
  const outsideLink = path.join(root, 'outside-link.txt');
  fs.writeFileSync(target, 'keep');
  fs.writeFileSync(outsideTarget, 'keep outside');
  fs.symlinkSync(target, link);
  fs.symlinkSync(outsideTarget, outsideLink);

  const removed = await deleteFile(link, { projectRoot: root });
  assert.equal(removed.deleted, true);
  assert.equal(fs.existsSync(link), false);
  assert.equal(fs.existsSync(target), true, 'deleting a link must not delete its target');

  await assert.rejects(() => deleteFile(outsideLink, { projectRoot: root }), /outside/i);
  assert.equal(fs.existsSync(outsideLink), true);
  assert.equal(fs.existsSync(outsideTarget), true);
});

test('destructive shell denial names delete_file instead of delegating cleanup', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-delete-denial-'));
  const controller = new ToolExecutionController({
    cwd: root,
    projectRoot: root,
    toolRegistry: { execute: async () => ({ ok: true }) },
    permissionService: {
      async authorize() {
        return { decision: 'deny', source: 'denylist', reason: 'Denied: rm (destructive operation)' };
      },
    },
  });

  const result = await controller.execute({
    name: 'run_shell',
    input: { command: 'rm -rf .hcscratch' },
  });
  assert.equal(result.denied, true);
  assert.match(result.result.remediation, /delete_file/i);
  assert.ok(result.result.alternatives.some((item) => item.tool === 'delete_file'));
});
