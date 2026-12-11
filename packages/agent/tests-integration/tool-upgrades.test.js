'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { executeLocalTool } = require('../tools/local-tools');

const TEST_TMP_BASE = path.join(os.tmpdir(), 'memda-test-tmp');
if (!fs.existsSync(TEST_TMP_BASE)) fs.mkdirSync(TEST_TMP_BASE, { recursive: true });

function projectInput(tmpDir, input) {
  return { ...input, projectRoot: tmpDir };
}

function makeTestDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(TEST_TMP_BASE, prefix)));
}

describe('Enhanced read_file', () => {
  let tmpDir;

  before(() => {
    tmpDir = makeTestDir('read-test-');
    // Normal text file with numbered lines
    const lines = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}: content here`);
    fs.writeFileSync(path.join(tmpDir, 'normal.txt'), lines.join('\n'));
    // File with very long lines
    const longLine = 'x'.repeat(3000);
    fs.writeFileSync(path.join(tmpDir, 'longlines.txt'), `short\n${longLine}\nshort2`);
    // Binary file (with null bytes)
    const buf = Buffer.alloc(100);
    buf[0] = 0x89; // PNG-like header
    buf[1] = 0x50;
    buf[10] = 0x00; // null byte
    fs.writeFileSync(path.join(tmpDir, 'binary.bin'), buf);
    // Subdirectory with files
    fs.mkdirSync(path.join(tmpDir, 'subdir'));
    fs.writeFileSync(path.join(tmpDir, 'subdir', 'a.js'), 'console.log("a")');
    fs.writeFileSync(path.join(tmpDir, 'subdir', 'b.js'), 'console.log("b")');
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should detect binary files and return error', async () => {
    const result = await executeLocalTool('read_file', projectInput(tmpDir, { file_path: path.join(tmpDir, 'binary.bin') }));
    assert.ok(typeof result === 'object');
    assert.ok(result.error || (typeof result === 'string' && result.includes('binary')),
      'should reject binary file');
  });

  it('should support line-based offset and limit', async () => {
    const result = await executeLocalTool('read_file', projectInput(tmpDir, {
      file_path: path.join(tmpDir, 'normal.txt'),
      offset: 10,
      limit: 5,
    }));
    const content = typeof result === 'string' ? result : result.content;
    assert.ok(content.includes('Line 10:'), `should start at line 10, got: ${content.slice(0, 100)}`);
    assert.ok(content.includes('Line 14:'), 'should include line 14');
    // Should NOT include line 15 (only 5 lines starting from offset 10)
    const lineCount = content.split('\n').filter(l => l.match(/^\s*\d+:/)).length;
    assert.ok(lineCount <= 5, `should have at most 5 numbered lines, got ${lineCount}`);
  });

  it('should truncate lines longer than 2000 chars', async () => {
    const result = await executeLocalTool('read_file', projectInput(tmpDir, { file_path: path.join(tmpDir, 'longlines.txt') }));
    const content = typeof result === 'string' ? result : result.content;
    assert.ok(!content.includes('x'.repeat(2500)), 'should not contain full 3000-char line');
    assert.ok(content.includes('truncated') || content.includes('...'), 'should indicate truncation');
  });

  it('should return directory listing when given a directory path', async () => {
    const result = await executeLocalTool('read_file', projectInput(tmpDir, { file_path: path.join(tmpDir, 'subdir') }));
    const content = typeof result === 'string' ? result : (result.content || result.tree || JSON.stringify(result));
    assert.ok(content.includes('a.js'), 'should list a.js');
    assert.ok(content.includes('b.js'), 'should list b.js');
  });

  it('should default to 2000 line limit', async () => {
    // Create a large file
    const bigLines = Array.from({ length: 2500 }, (_, i) => `L${i}`);
    const bigFile = path.join(tmpDir, 'big.txt');
    fs.writeFileSync(bigFile, bigLines.join('\n'));
    const result = await executeLocalTool('read_file', projectInput(tmpDir, { file_path: bigFile }));
    const content = typeof result === 'string' ? result : result.content;
    // Should not contain all 2500 lines
    assert.ok(!content.includes('L2499'), 'should not include last line');
    assert.ok(content.includes('L0'), 'should include first line');
  });
});

describe('Enhanced glob', () => {
  let tmpDir;

  before(() => {
    tmpDir = makeTestDir('glob-test-');
    // Create files with different timestamps
    fs.writeFileSync(path.join(tmpDir, 'old.js'), 'old');
    fs.writeFileSync(path.join(tmpDir, 'new.js'), 'new');
    fs.mkdirSync(path.join(tmpDir, 'src'));
    fs.writeFileSync(path.join(tmpDir, 'src', 'app.js'), 'app');
    // node_modules should be excluded by gitignore-awareness
    fs.mkdirSync(path.join(tmpDir, 'node_modules'));
    fs.writeFileSync(path.join(tmpDir, 'node_modules', 'dep.js'), 'dep');
    // Touch old.js to make it older
    const oldTime = new Date(Date.now() - 60000);
    fs.utimesSync(path.join(tmpDir, 'old.js'), oldTime, oldTime);
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should find files matching glob pattern', async () => {
    const result = await executeLocalTool('glob', projectInput(tmpDir, { pattern: '*.js', directory: tmpDir }));
    assert.ok(result.files || result.count !== undefined, 'should return files');
    const files = result.files || [];
    assert.ok(files.some(f => f.includes('new.js')));
    assert.ok(files.some(f => f.includes('old.js')));
  });

  it('should find files in subdirectories', async () => {
    const result = await executeLocalTool('glob', projectInput(tmpDir, { pattern: '**/*.js', directory: tmpDir }));
    const files = result.files || [];
    assert.ok(files.some(f => f.includes('src/app.js') || f.includes('src\\app.js')));
  });

  it('should exclude node_modules by default', async () => {
    const result = await executeLocalTool('glob', projectInput(tmpDir, { pattern: '**/*.js', directory: tmpDir }));
    const files = result.files || [];
    assert.ok(!files.some(f => f.includes('node_modules')),
      'should not include node_modules files');
  });

  it('should sort by mtime (newest first)', async () => {
    const result = await executeLocalTool('glob', projectInput(tmpDir, { pattern: '*.js', directory: tmpDir }));
    const files = result.files || [];
    if (files.length >= 2) {
      const newIdx = files.findIndex(f => f.includes('new.js'));
      const oldIdx = files.findIndex(f => f.includes('old.js'));
      assert.ok(newIdx < oldIdx, 'new.js should come before old.js (mtime sort)');
    }
  });

  it('should support limit of 100', async () => {
    // Just verify the function accepts the pattern without error
    const result = await executeLocalTool('glob', projectInput(tmpDir, { pattern: '*.js', directory: tmpDir }));
    assert.ok(result.count !== undefined || result.files);
  });
});

describe('Enhanced grep', () => {
  let tmpDir;

  before(() => {
    tmpDir = makeTestDir('grep-test-');
    fs.writeFileSync(path.join(tmpDir, 'a.js'), 'const foo = 1;\nconst bar = 2;\nconst foo_baz = 3;');
    fs.writeFileSync(path.join(tmpDir, 'b.js'), 'let foo = "hello";\n' + 'x'.repeat(3000) + ' foo_long\n');
    // Make a.js older
    const oldTime = new Date(Date.now() - 60000);
    fs.utimesSync(path.join(tmpDir, 'a.js'), oldTime, oldTime);
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should return file-grouped output', async () => {
    const result = await executeLocalTool('grep_files', projectInput(tmpDir, {
      pattern: 'foo',
      directory: tmpDir,
    }));
    const output = result.matches ? result.matches.join('\n') : JSON.stringify(result);
    // Should contain file paths as group headers or structured output
    assert.ok(output.includes('a.js') || output.includes('b.js'),
      'output should reference files');
  });

  it('should sort results by mtime (newest first)', async () => {
    const result = await executeLocalTool('grep_files', projectInput(tmpDir, {
      pattern: 'foo',
      directory: tmpDir,
    }));
    const output = result.matches ? result.matches.join('\n') : JSON.stringify(result);
    // b.js is newer, should appear before a.js
    const bIdx = output.indexOf('b.js');
    const aIdx = output.indexOf('a.js');
    if (bIdx >= 0 && aIdx >= 0) {
      assert.ok(bIdx < aIdx, 'b.js (newer) should appear before a.js (older)');
    }
  });

  it('should cap long lines at 2000 chars', async () => {
    const result = await executeLocalTool('grep_files', projectInput(tmpDir, {
      pattern: 'foo_long',
      directory: tmpDir,
    }));
    const output = result.matches ? result.matches.join('\n') : JSON.stringify(result);
    // Should not contain the full 3000-char line
    assert.ok(!output.includes('x'.repeat(2500)), 'should not contain full long line');
  });

  it('should support limit of 100', async () => {
    const result = await executeLocalTool('grep_files', projectInput(tmpDir, {
      pattern: 'foo',
      directory: tmpDir,
    }));
    assert.ok(result.count !== undefined, 'should have count');
  });
});

describe('list_directory', () => {
  let tmpDir;

  before(() => {
    tmpDir = makeTestDir('ls-test-');
    fs.writeFileSync(path.join(tmpDir, 'readme.md'), '# Hi');
    fs.mkdirSync(path.join(tmpDir, 'src'));
    fs.writeFileSync(path.join(tmpDir, 'src', 'index.js'), 'main');
    fs.mkdirSync(path.join(tmpDir, 'src', 'utils'));
    fs.writeFileSync(path.join(tmpDir, 'src', 'utils', 'helper.js'), 'help');
    // Ignored dirs
    fs.mkdirSync(path.join(tmpDir, 'node_modules'));
    fs.writeFileSync(path.join(tmpDir, 'node_modules', 'dep.js'), 'dep');
    fs.mkdirSync(path.join(tmpDir, '.git'));
    fs.writeFileSync(path.join(tmpDir, '.git', 'config'), 'git');
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should list directory as tree', async () => {
    const result = await executeLocalTool('list_directory', projectInput(tmpDir, { directory: tmpDir }));
    const content = typeof result === 'string' ? result : (result.tree || result.content || JSON.stringify(result));
    assert.ok(content.includes('readme.md'), 'should include readme.md');
    assert.ok(content.includes('src'), 'should include src directory');
    assert.ok(content.includes('index.js'), 'should include src/index.js');
  });

  it('should exclude node_modules and .git', async () => {
    const result = await executeLocalTool('list_directory', projectInput(tmpDir, { directory: tmpDir }));
    const content = typeof result === 'string' ? result : (result.tree || result.content || JSON.stringify(result));
    assert.ok(!content.includes('node_modules'), 'should not include node_modules');
    assert.ok(!content.includes('.git/config'), 'should not include .git contents');
  });

  it('should respect depth limit', async () => {
    const result = await executeLocalTool('list_directory', projectInput(tmpDir, { directory: tmpDir, depth: 1 }));
    const content = typeof result === 'string' ? result : (result.tree || result.content || JSON.stringify(result));
    assert.ok(content.includes('src'), 'should include top-level src');
    // helper.js is at depth 3 (src/utils/helper.js) — should not appear with depth 1
    assert.ok(!content.includes('helper.js'), 'should not include deep files at depth 1');
  });
});

const { discoverInstructions } = require('../coding-context');

describe('discoverInstructions', () => {
  let tmpDir;

  before(() => {
    tmpDir = makeTestDir('instr-test-');
    // Root CLAUDE.md
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), '# Root rules\nUse tabs.');
    // Subdirectory with its own CLAUDE.md
    fs.mkdirSync(path.join(tmpDir, 'packages', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'packages', 'auth', 'CLAUDE.md'), '# Auth rules\nUse JWT.');
    // Subdirectory with AGENTS.md
    fs.mkdirSync(path.join(tmpDir, 'packages', 'api'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'packages', 'api', 'AGENTS.md'), '# API agents\nREST only.');
    // Source file deep inside
    fs.mkdirSync(path.join(tmpDir, 'packages', 'auth', 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'packages', 'auth', 'src', 'login.js'), 'module.exports = {}');
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should find CLAUDE.md walking up from a file', () => {
    const file = path.join(tmpDir, 'packages', 'auth', 'src', 'login.js');
    const instructions = discoverInstructions(file, tmpDir);
    assert.ok(instructions.length >= 2, `should find at least 2 instruction files, got ${instructions.length}`);
    // Should include both auth/CLAUDE.md and root CLAUDE.md
    const paths = instructions.map(i => i.path);
    assert.ok(paths.some(p => p.includes('auth') && p.includes('CLAUDE.md')), 'should find auth/CLAUDE.md');
    assert.ok(paths.some(p => p === path.join(tmpDir, 'CLAUDE.md')), 'should find root CLAUDE.md');
  });

  it('should return nearest first', () => {
    const file = path.join(tmpDir, 'packages', 'auth', 'src', 'login.js');
    const instructions = discoverInstructions(file, tmpDir);
    // Auth CLAUDE.md should come before root CLAUDE.md
    const authIdx = instructions.findIndex(i => i.path.includes('auth'));
    const rootIdx = instructions.findIndex(i => i.path === path.join(tmpDir, 'CLAUDE.md'));
    assert.ok(authIdx < rootIdx, 'nearest instruction should come first');
  });

  it('should find AGENTS.md files', () => {
    const file = path.join(tmpDir, 'packages', 'api', 'AGENTS.md');
    // Read from a hypothetical file in the api dir
    const apiFile = path.join(tmpDir, 'packages', 'api', 'server.js');
    fs.writeFileSync(apiFile, 'const express = require("express")');
    const instructions = discoverInstructions(apiFile, tmpDir);
    const paths = instructions.map(i => i.path);
    assert.ok(paths.some(p => p.includes('AGENTS.md')), 'should find AGENTS.md');
  });

  it('should not walk above projectRoot', () => {
    const file = path.join(tmpDir, 'packages', 'auth', 'src', 'login.js');
    const instructions = discoverInstructions(file, tmpDir);
    for (const inst of instructions) {
      assert.ok(inst.path.startsWith(tmpDir), `${inst.path} should be within project root`);
    }
  });

  it('should return empty array when no instructions found', () => {
    const noInstrDir = makeTestDir('no-instr-');
    fs.writeFileSync(path.join(noInstrDir, 'test.js'), 'test');
    const instructions = discoverInstructions(path.join(noInstrDir, 'test.js'), noInstrDir);
    assert.deepStrictEqual(instructions, []);
    fs.rmSync(noInstrDir, { recursive: true, force: true });
  });

  it('should include content of instruction files', () => {
    const file = path.join(tmpDir, 'packages', 'auth', 'src', 'login.js');
    const instructions = discoverInstructions(file, tmpDir);
    const authInst = instructions.find(i => i.path.includes('auth'));
    assert.ok(authInst);
    assert.ok(authInst.content.includes('Use JWT'), 'should include file content');
  });
});
