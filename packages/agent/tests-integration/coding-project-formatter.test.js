'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { detectProjectFormatter, formatEditedFile } = require('../coding/project-formatter');

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-formatter-'));
  fs.mkdirSync(path.join(root, 'node_modules', '.bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ devDependencies: { prettier: 'test' } }));
  const bin = path.join(root, 'node_modules', '.bin', 'prettier');
  fs.writeFileSync(bin, '#!/usr/bin/env node\nconst fs=require("fs");const p=process.argv.at(-1);const s=fs.readFileSync(p,"utf8");fs.writeFileSync(p,s.replace(/\\s+/g," ").trim()+"\\n");\n');
  fs.chmodSync(bin, 0o755);
  return root;
}

test('project formatter uses only the project-local Prettier dependency and rereads content', async (t) => {
  const root = project();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'src', 'example.js');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'const   value = 1;   \n');

  const detected = detectProjectFormatter(file, { projectRoot: root });
  assert.equal(detected.name, 'prettier');
  assert.equal(detected.command, path.join(root, 'node_modules', '.bin', 'prettier'));
  const result = await formatEditedFile(file, { projectRoot: root });
  assert.equal(result.formatted, true);
  assert.equal(result.content, 'const value = 1;\n');
  assert.equal(fs.readFileSync(file, 'utf8'), result.content);
});

test('project formatter respects the per-project opt-out', async (t) => {
  const root = project();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.memda'), { recursive: true });
  fs.writeFileSync(path.join(root, '.memda', 'config.json'), JSON.stringify({ autoFormat: false }));
  const file = path.join(root, 'example.js');
  fs.writeFileSync(file, 'const   value = 1;\n');

  const result = await formatEditedFile(file, { projectRoot: root });
  assert.equal(result.attempted, false);
  assert.equal(result.reason, 'project_opt_out');
  assert.equal(result.content, 'const   value = 1;\n');
});

test('project formatter stays off when no project-local formatter exists', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-no-formatter-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { format: 'prettier --write .' } }));
  const file = path.join(root, 'example.js');
  fs.writeFileSync(file, 'const   value = 1;\n');

  const result = await formatEditedFile(file, { projectRoot: root });
  assert.equal(result.attempted, false);
  assert.equal(result.reason, 'no_project_formatter');
});

test('write_file, edit_file, and multi_edit return the project-formatted file content', async (t) => {
  const root = project();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { executeLocalTool } = require('../tools/local-tools');
  const ctx = { cwd: root, projectRoot: root };

  const written = await executeLocalTool('write_file', {
    file_path: path.join(root, 'write.js'), content: 'const   written = 1;  \n',
  }, ctx);
  assert.equal(written.content, 'const written = 1;\n');
  assert.equal(written.formatting.formatter, 'prettier');

  const editPath = path.join(root, 'edit.js');
  fs.writeFileSync(editPath, 'const target = 1;\n');
  const edited = await executeLocalTool('edit_file', {
    file_path: editPath, old_string: 'target = 1', new_string: 'target   =   2',
  }, ctx);
  assert.equal(edited.content, 'const target = 2;\n');

  const multiPath = path.join(root, 'multi.js');
  fs.writeFileSync(multiPath, 'const a = 1;\nconst b = 2;\n');
  const multi = await executeLocalTool('multi_edit', {
    file_path: multiPath,
    edits: [
      { old_string: 'a = 1', new_string: 'a   =   3' },
      { old_string: 'b = 2', new_string: 'b   =   4' },
    ],
  }, ctx);
  assert.equal(multi.content, 'const a = 3; const b = 4;\n');
  assert.equal(multi.formatting.formatter, 'prettier');
});
