// packages/agent/tests/patch.test.js
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {
  parsePatch,
  seekSequence,
  normalizeUnicode,
  resolvePatchPath,
  deriveNewContentsFromChunks,
  applyPatch,
} = require('../tools/patch');

// ── parsePatch ──

describe('parsePatch', () => {
  it('should parse Add File hunk', () => {
    const patch = `*** Begin Patch
*** Add File: src/new.js
+const x = 1;
+module.exports = x;
*** End Patch`;
    const { hunks } = parsePatch(patch);
    assert.strictEqual(hunks.length, 1);
    assert.strictEqual(hunks[0].type, 'add');
    assert.strictEqual(hunks[0].path, 'src/new.js');
    assert.ok(hunks[0].contents.includes('const x = 1;'));
    assert.ok(hunks[0].contents.includes('module.exports = x;'));
  });

  it('should parse Delete File hunk', () => {
    const patch = `*** Begin Patch
*** Delete File: src/old.js
*** End Patch`;
    const { hunks } = parsePatch(patch);
    assert.strictEqual(hunks.length, 1);
    assert.strictEqual(hunks[0].type, 'delete');
    assert.strictEqual(hunks[0].path, 'src/old.js');
  });

  it('should parse Update File hunk with chunks', () => {
    const patch = `*** Begin Patch
*** Update File: src/app.js
@@ function main()
 const a = 1;
-const b = 2;
+const b = 3;
 return a + b;
*** End Patch`;
    const { hunks } = parsePatch(patch);
    assert.strictEqual(hunks.length, 1);
    assert.strictEqual(hunks[0].type, 'update');
    assert.strictEqual(hunks[0].path, 'src/app.js');
    assert.strictEqual(hunks[0].chunks.length, 1);
    assert.deepStrictEqual(hunks[0].chunks[0].old_lines, ['const a = 1;', 'const b = 2;', 'return a + b;']);
    assert.deepStrictEqual(hunks[0].chunks[0].new_lines, ['const a = 1;', 'const b = 3;', 'return a + b;']);
    assert.strictEqual(hunks[0].chunks[0].change_context, 'function main()');
  });

  it('should parse Move File hunk', () => {
    const patch = `*** Begin Patch
*** Update File: src/old-name.js
*** Move to: src/new-name.js
@@ exports
 module.exports = x;
-const old = true;
+const old = false;
*** End Patch`;
    const { hunks } = parsePatch(patch);
    assert.strictEqual(hunks[0].type, 'update');
    assert.strictEqual(hunks[0].path, 'src/old-name.js');
    assert.strictEqual(hunks[0].move_path, 'src/new-name.js');
  });

  it('should parse multiple hunks', () => {
    const patch = `*** Begin Patch
*** Add File: src/a.js
+const a = 1;
*** Delete File: src/b.js
*** Update File: src/c.js
@@ line
 x
-old
+new
*** End Patch`;
    const { hunks } = parsePatch(patch);
    assert.strictEqual(hunks.length, 3);
    assert.strictEqual(hunks[0].type, 'add');
    assert.strictEqual(hunks[1].type, 'delete');
    assert.strictEqual(hunks[2].type, 'update');
  });

  it('should throw on missing Begin/End markers', () => {
    assert.throws(() => parsePatch('no markers here'), /Begin\/End markers/);
  });

  it('should strip heredoc wrapper', () => {
    const patch = `cat <<'EOF'
*** Begin Patch
*** Add File: src/x.js
+hello
*** End Patch
EOF`;
    const { hunks } = parsePatch(patch);
    assert.strictEqual(hunks.length, 1);
    assert.strictEqual(hunks[0].type, 'add');
  });

  it('should parse End of File marker', () => {
    const patch = `*** Begin Patch
*** Update File: src/app.js
@@ last function
 return x;
-}
+}
+
+function newFn() {}
*** End of File
*** End Patch`;
    const { hunks } = parsePatch(patch);
    assert.strictEqual(hunks[0].chunks[0].is_end_of_file, true);
  });
});

// ── seekSequence ──

describe('seekSequence', () => {
  it('should find exact match', () => {
    const lines = ['aaa', 'bbb', 'ccc', 'ddd'];
    assert.strictEqual(seekSequence(lines, ['bbb', 'ccc'], 0), 1);
  });

  it('should find trimmed match (pass 2: rstrip)', () => {
    const lines = ['aaa  ', 'bbb  ', 'ccc'];
    assert.strictEqual(seekSequence(lines, ['aaa', 'bbb'], 0), 0);
  });

  it('should find trim-both-ends match (pass 3)', () => {
    const lines = ['  aaa  ', '  bbb  ', 'ccc'];
    assert.strictEqual(seekSequence(lines, ['aaa', 'bbb'], 0), 0);
  });

  it('should find unicode-normalized match (pass 4)', () => {
    const lines = ['\u201Chello\u201D', 'world'];
    assert.strictEqual(seekSequence(lines, ['"hello"', 'world'], 0), 0);
  });

  it('should return -1 when not found', () => {
    const lines = ['aaa', 'bbb'];
    assert.strictEqual(seekSequence(lines, ['xyz'], 0), -1);
  });

  it('should respect startIndex', () => {
    const lines = ['aaa', 'bbb', 'aaa', 'bbb'];
    assert.strictEqual(seekSequence(lines, ['aaa', 'bbb'], 2), 2);
  });

  it('should return -1 for empty pattern', () => {
    assert.strictEqual(seekSequence(['a'], [], 0), -1);
  });

  it('should handle EOF anchor', () => {
    const lines = ['aaa', 'bbb', 'ccc', 'ddd', 'aaa', 'bbb'];
    // With eof=true, should match from end first
    assert.strictEqual(seekSequence(lines, ['aaa', 'bbb'], 0, true), 4);
  });
});

// ── normalizeUnicode ──

describe('normalizeUnicode', () => {
  it('should convert smart quotes to ASCII', () => {
    assert.strictEqual(normalizeUnicode('\u201Chello\u201D'), '"hello"');
    assert.strictEqual(normalizeUnicode('\u2018world\u2019'), "'world'");
  });

  it('should convert dashes', () => {
    assert.strictEqual(normalizeUnicode('a\u2014b'), 'a-b');
  });

  it('should convert ellipsis', () => {
    assert.strictEqual(normalizeUnicode('wait\u2026'), 'wait...');
  });

  it('should convert non-breaking space', () => {
    assert.strictEqual(normalizeUnicode('a\u00A0b'), 'a b');
  });
});

// ── deriveNewContentsFromChunks (requires temp files) ──

describe('deriveNewContentsFromChunks', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should apply a simple replacement chunk', () => {
    const filePath = path.join(tmpDir, 'test.js');
    fs.writeFileSync(filePath, 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    const chunks = [{
      old_lines: ['const b = 2;'],
      new_lines: ['const b = 99;'],
    }];
    const result = deriveNewContentsFromChunks(filePath, chunks);
    assert.ok(result.content.includes('const b = 99;'));
    assert.ok(result.content.includes('const a = 1;'));
    assert.ok(result.content.includes('const c = 3;'));
  });

  it('should apply chunk with context seeking', () => {
    const filePath = path.join(tmpDir, 'test.js');
    fs.writeFileSync(filePath, 'function foo() {\n  return 1;\n}\nfunction bar() {\n  return 2;\n}\n');
    const chunks = [{
      old_lines: ['  return 2;'],
      new_lines: ['  return 99;'],
      change_context: 'function bar()',
    }];
    const result = deriveNewContentsFromChunks(filePath, chunks);
    assert.ok(result.content.includes('return 99'));
    assert.ok(result.content.includes('return 1'));  // foo unchanged
  });

  it('should apply pure addition chunk', () => {
    const filePath = path.join(tmpDir, 'test.js');
    fs.writeFileSync(filePath, 'line1\nline2\n');
    const chunks = [{
      old_lines: [],
      new_lines: ['line3'],
    }];
    const result = deriveNewContentsFromChunks(filePath, chunks);
    assert.ok(result.content.includes('line3'));
  });

  it('should throw for missing context', () => {
    const filePath = path.join(tmpDir, 'test.js');
    fs.writeFileSync(filePath, 'const a = 1;\n');
    const chunks = [{
      old_lines: ['nonexistent line'],
      new_lines: ['new line'],
    }];
    assert.throws(() => deriveNewContentsFromChunks(filePath, chunks), /Failed to find/);
  });
});

// ── applyPatch (end-to-end, requires temp files) ──

describe('applyPatch', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-e2e-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should add a new file', async () => {
    const filePath = path.join(tmpDir, 'new.js');
    const patch = `*** Begin Patch
*** Add File: ${filePath}
+const x = 1;
+module.exports = x;
*** End Patch`;
    const result = await applyPatch(patch);
    assert.deepStrictEqual(result.added, [filePath]);
    assert.ok(fs.existsSync(filePath));
    assert.ok(fs.readFileSync(filePath, 'utf8').includes('const x = 1;'));
  });

  it('should delete a file', async () => {
    const filePath = path.join(tmpDir, 'delete-me.js');
    fs.writeFileSync(filePath, 'old content');
    const patch = `*** Begin Patch
*** Delete File: ${filePath}
*** End Patch`;
    const result = await applyPatch(patch);
    assert.deepStrictEqual(result.deleted, [filePath]);
    assert.ok(!fs.existsSync(filePath));
  });

  it('should update a file', async () => {
    const filePath = path.join(tmpDir, 'update.js');
    fs.writeFileSync(filePath, 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    const patch = `*** Begin Patch
*** Update File: ${filePath}
@@
 const a = 1;
-const b = 2;
+const b = 99;
 const c = 3;
*** End Patch`;
    const result = await applyPatch(patch);
    assert.deepStrictEqual(result.modified, [filePath]);
    const content = fs.readFileSync(filePath, 'utf8');
    assert.ok(content.includes('const b = 99;'));
  });

  it('should apply relative paths inside the provided baseDir', async () => {
    const filePath = path.join(tmpDir, 'relative.js');
    fs.writeFileSync(filePath, 'const value = "old";\n');
    const patch = `*** Begin Patch
*** Update File: relative.js
@@
-const value = "old";
+const value = "new";
*** End Patch`;
    const result = await applyPatch(patch, { baseDir: tmpDir });
    assert.deepStrictEqual(result.modified, [fs.realpathSync(filePath)]);
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'const value = "new";\n');
  });

  it('should reject relative patch paths that escape baseDir', async () => {
    assert.throws(() => resolvePatchPath('../outside.js', tmpDir), /outside project directory/);
    const patch = `*** Begin Patch
*** Add File: ../outside.js
+bad
*** End Patch`;
    await assert.rejects(() => applyPatch(patch, { baseDir: tmpDir }), /outside project directory/);
  });

  it('should allow absolute patch paths that resolve inside a symlinked baseDir', () => {
    const realRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-real-root-'));
    // Shared tmpdirs are the norm (CI runners, parallel worktrees), so the link
    // name must be unique per process: a fixed name -- or one derived from
    // Date.now(), which two concurrent runs of this file can share -- makes
    // symlinkSync throw EEXIST against the other run's link.
    const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-link-root-'));
    const linkRoot = path.join(linkParent, 'base');
    try {
      fs.symlinkSync(realRoot, linkRoot, 'dir');
      const target = path.join(realRoot, 'inside.js');
      const expected = path.join(fs.realpathSync(realRoot), 'inside.js');
      assert.equal(resolvePatchPath(target, linkRoot), expected);
    } finally {
      fs.rmSync(linkParent, { recursive: true, force: true });
      fs.rmSync(realRoot, { recursive: true, force: true });
    }
  });

  it('should reject patch paths that escape baseDir through a symlinked child', async () => {
    const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-outside-root-'));
    const linkPath = path.join(tmpDir, 'outside-link');
    try {
      fs.symlinkSync(outsideRoot, linkPath, 'dir');
    } catch (err) {
      fs.rmSync(outsideRoot, { recursive: true, force: true });
      if (['EPERM', 'EACCES', 'ENOTSUP'].includes(err.code)) return;
      throw err;
    }

    try {
      assert.throws(() => resolvePatchPath('outside-link/escape.js', tmpDir), /outside project directory/);
      const patch = `*** Begin Patch
*** Add File: outside-link/escape.js
bad
*** End Patch`;
      await assert.rejects(() => applyPatch(patch, { baseDir: tmpDir }), /outside project directory/);
    } finally {
      try { fs.unlinkSync(linkPath); } catch {}
      fs.rmSync(outsideRoot, { recursive: true, force: true });
    }
  });

  it('should handle multi-file patch', async () => {
    const file1 = path.join(tmpDir, 'a.js');
    const file2 = path.join(tmpDir, 'b.js');
    fs.writeFileSync(file1, 'old1\n');
    const patch = `*** Begin Patch
*** Update File: ${file1}
@@
-old1
+new1
*** Add File: ${file2}
+content2
*** End Patch`;
    const result = await applyPatch(patch);
    assert.strictEqual(result.modified.length, 1);
    assert.strictEqual(result.added.length, 1);
  });

  it('should move a file', async () => {
    const oldPath = path.join(tmpDir, 'old-name.js');
    const newPath = path.join(tmpDir, 'new-name.js');
    fs.writeFileSync(oldPath, 'const x = 1;\n');
    const patch = `*** Begin Patch
*** Update File: ${oldPath}
*** Move to: ${newPath}
@@
-const x = 1;
+const x = 2;
*** End Patch`;
    const result = await applyPatch(patch);
    assert.deepStrictEqual(result.modified, [newPath]);
    assert.ok(!fs.existsSync(oldPath));
    assert.ok(fs.existsSync(newPath));
    assert.ok(fs.readFileSync(newPath, 'utf8').includes('const x = 2;'));
  });
});
