'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ORIGINAL_HOME = process.env.HOME;
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-test-home-'));
process.env.HOME = HOME;
const { readFile, executeLocalTool, setLspManager } = require('../tools/local-tools');
const TEST_DIR = path.join(HOME, '.memda-test-readfile');
const TEST_FILE = path.join(TEST_DIR, 'test.txt');
const TEST_BINARY = path.join(TEST_DIR, 'test.png');

process.on('exit', () => {
  process.env.HOME = ORIGINAL_HOME;
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
});

describe('readFile', () => {
  before(() => {
    fs.mkdirSync(TEST_DIR, { recursive: true });
    fs.writeFileSync(TEST_FILE, 'line1\nline2\nline3\nline4\nline5\n');
    // Create a fake binary file (just needs the extension)
    fs.writeFileSync(TEST_BINARY, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  after(() => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('reads a text file with line numbers', async () => {
    const result = await readFile(TEST_FILE);
    assert.ok(result.content, 'should have content');
    assert.ok(result.content.includes('1: line1'), 'should have line 1');
    assert.ok(result.content.includes('5: line5'), 'should have line 5');
    assert.equal(result.truncated, false);
  });

  it('supports offset parameter', async () => {
    const result = await readFile(TEST_FILE, { offset: 3 });
    assert.ok(result.content.includes('3: line3'), 'should start at line 3');
    assert.ok(!result.content.includes('1: line1'), 'should not have line 1');
  });

  it('supports limit parameter', async () => {
    const result = await readFile(TEST_FILE, { limit: 2 });
    assert.ok(result.content.includes('1: line1'), 'should have line 1');
    assert.ok(result.content.includes('2: line2'), 'should have line 2');
    assert.ok(!result.content.includes('3: line3'), 'should not have line 3');
    assert.equal(result.truncated, true);
  });

  it('returns error for missing file', async () => {
    const result = await readFile(path.join(HOME, 'nonexistent-xyz-999.txt'));
    assert.ok(result.error, 'should have error');
    assert.ok(result.error.includes('not found') || result.error.includes('File not found'),
      `Error should mention not found, got: ${result.error}`);
  });

  it('throws for path outside HOME', async () => {
    await assert.rejects(
      () => readFile('/etc/passwd'),
      /home directory/i,
      'Should reject paths outside HOME'
    );
  });

  it('rejects binary files', async () => {
    const result = await readFile(TEST_BINARY);
    assert.ok(result.error, 'should have error for binary');
    assert.ok(result.error.includes('binary') || result.error.includes('Binary'),
      `Error should mention binary, got: ${result.error}`);
  });

  it('reads directories as listings', async () => {
    const result = await readFile(TEST_DIR);
    assert.ok(result.content, 'should have content');
    assert.ok(result.content.includes('test.txt'), 'should list test.txt');
    assert.ok(result.content.includes('test.png'), 'should list test.png');
  });

  it('reports total_size', async () => {
    const result = await readFile(TEST_FILE);
    assert.ok(typeof result.total_size === 'number', 'should have total_size');
    assert.ok(result.total_size > 0, 'total_size should be positive');
  });
});

describe('executeLocalTool read_file', () => {
  before(() => {
    fs.mkdirSync(TEST_DIR, { recursive: true });
    fs.writeFileSync(TEST_FILE, 'hello world\n');
  });

  after(() => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('dispatches read_file correctly', async () => {
    const result = await executeLocalTool('read_file', { file_path: TEST_FILE });
    assert.ok(result.content, 'should have content');
    assert.ok(result.content.includes('hello world'), 'should contain file text');
  });

  it('dispatches read_file with offset and limit', async () => {
    const result = await executeLocalTool('read_file', {
      file_path: TEST_FILE,
      offset: 1,
      limit: 1,
    });
    assert.ok(result.content, 'should have content');
    assert.ok(result.content.includes('1: hello world'), 'should have line 1');
  });

  it('allows projectRoot-scoped temp files outside HOME', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-project-root-'));
    const filePath = path.join(projectRoot, 'sample.txt');
    try {
      fs.writeFileSync(filePath, 'alpha\n');
      const read = await executeLocalTool('read_file', { file_path: filePath, projectRoot });
      assert.ok(read.content.includes('alpha'));

      const edit = await executeLocalTool('edit_file', {
        file_path: filePath,
        old_string: 'alpha',
        new_string: 'beta',
        projectRoot,
      });
      assert.equal(edit.edited, true);
      assert.equal(fs.readFileSync(filePath, 'utf8'), 'beta\n');

      const nestedFile = path.join(projectRoot, 'nested', 'created.txt');
      const write = await executeLocalTool('write_file', {
        file_path: nestedFile,
        content: 'created\n',
        projectRoot,
      });
      assert.equal(write.written, true);
      assert.equal(fs.readFileSync(nestedFile, 'utf8'), 'created\n');
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('resolves projectRoot-scoped relative paths against the project root', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-project-relative-'));
    try {
      fs.writeFileSync(path.join(projectRoot, 'sample.txt'), 'alpha\n');

      const read = await executeLocalTool('read_file', { file_path: 'sample.txt', projectRoot });
      assert.ok(read.content.includes('alpha'));

      const edit = await executeLocalTool('edit_file', {
        file_path: 'sample.txt',
        old_string: 'alpha',
        new_string: 'beta',
        projectRoot,
      });
      assert.equal(edit.edited, true);
      assert.equal(fs.readFileSync(path.join(projectRoot, 'sample.txt'), 'utf8'), 'beta\n');

      const multi = await executeLocalTool('multi_edit', {
        file_path: 'sample.txt',
        edits: [{ old_string: 'beta', new_string: 'gamma' }],
        projectRoot,
      });
      assert.equal(multi.edits_applied, 1);
      assert.equal(multi.edits_failed, 0);
      assert.equal(fs.readFileSync(path.join(projectRoot, 'sample.txt'), 'utf8'), 'gamma\n');

      const write = await executeLocalTool('write_file', {
        file_path: 'nested/created.txt',
        content: 'created\n',
        projectRoot,
      });
      assert.equal(write.written, true);
      assert.equal(fs.readFileSync(path.join(projectRoot, 'nested', 'created.txt'), 'utf8'), 'created\n');
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('rejects HOME symlink escapes for nested writes', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-outside-home-'));
    const link = path.join(HOME, 'outside-link');
    try {
      fs.symlinkSync(outside, link, 'dir');
      await assert.rejects(
        () => executeLocalTool('write_file', {
          file_path: path.join(link, 'nested', 'escape.txt'),
          content: 'nope\n',
        }),
        /home directory/i,
      );
    } finally {
      try { fs.unlinkSync(link); } catch {}
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('returns null for unknown tools', async () => {
    const result = await executeLocalTool('nonexistent_tool', {});
    assert.equal(result, null);
  });

  it('passes sessionId through read/edit tools for stale edit detection', async () => {
    const sessionId = 'local-tools-stale-edit-test';
    fs.writeFileSync(TEST_FILE, 'hello world\n');
    await executeLocalTool('read_file', { file_path: TEST_FILE, sessionId });
    fs.writeFileSync(TEST_FILE, 'hello changed elsewhere\n');
    await assert.rejects(
      () => executeLocalTool('edit_file', {
        file_path: TEST_FILE,
        old_string: 'hello',
        new_string: 'hi',
        sessionId,
      }),
      /modified since last read/i,
    );
    require('../tools/file-tracker').clearSession(sessionId);
  });

  it('refreshes stale-edit tracking after its own edits', async () => {
    const sessionId = 'local-tools-own-edit-refresh-test';
    const filePath = path.join(TEST_DIR, 'own-edit.txt');
    fs.writeFileSync(filePath, 'alpha\nbeta\ngamma\n');
    try {
      await executeLocalTool('read_file', { file_path: filePath, sessionId });
      const first = await executeLocalTool('edit_file', {
        file_path: filePath,
        old_string: 'alpha',
        new_string: 'one',
        sessionId,
      });
      assert.equal(first.edited, true);

      const second = await executeLocalTool('edit_file', {
        file_path: filePath,
        old_string: 'beta',
        new_string: 'two',
        sessionId,
      });
      assert.equal(second.edited, true);
      assert.equal(fs.readFileSync(filePath, 'utf8'), 'one\ntwo\ngamma\n');
    } finally {
      require('../tools/file-tracker').clearSession(sessionId);
    }
  });

  it('treats repeated already-applied edit as a successful no-op', async () => {
    const sessionId = 'local-tools-idempotent-edit-test';
    const filePath = path.join(TEST_DIR, 'idempotent-edit.txt');
    fs.writeFileSync(filePath, 'alpha\n');
    try {
      await executeLocalTool('read_file', { file_path: filePath, sessionId });
      await executeLocalTool('edit_file', {
        file_path: filePath,
        old_string: 'alpha',
        new_string: 'beta',
        sessionId,
      });
      const repeated = await executeLocalTool('edit_file', {
        file_path: filePath,
        old_string: 'alpha',
        new_string: 'beta',
        sessionId,
      });
      assert.equal(repeated.edited, false);
      assert.equal(repeated.already_applied, true);
      assert.equal(fs.readFileSync(filePath, 'utf8'), 'beta\n');
    } finally {
      require('../tools/file-tracker').clearSession(sessionId);
    }
  });

  it('refreshes stale-edit tracking after multi_edit', async () => {
    const sessionId = 'local-tools-multi-edit-refresh-test';
    const filePath = path.join(TEST_DIR, 'multi-edit-refresh.txt');
    fs.writeFileSync(filePath, 'alpha\nbeta\ngamma\n');
    try {
      await executeLocalTool('read_file', { file_path: filePath, sessionId });
      const multi = await executeLocalTool('multi_edit', {
        file_path: filePath,
        edits: [{ old_string: 'alpha', new_string: 'one' }],
        sessionId,
      });
      assert.equal(multi.edits_applied, 1);

      const edit = await executeLocalTool('edit_file', {
        file_path: filePath,
        old_string: 'beta',
        new_string: 'two',
        sessionId,
      });
      assert.equal(edit.edited, true);
      assert.equal(fs.readFileSync(filePath, 'utf8'), 'one\ntwo\ngamma\n');
    } finally {
      require('../tools/file-tracker').clearSession(sessionId);
    }
  });

  it('appends severity-1 LSP diagnostics after edits when an LSP manager is available', async () => {
    const filePath = path.join(TEST_DIR, 'lsp-edit.txt');
    fs.writeFileSync(filePath, 'const value = 1;\n');
    const touched = [];
    const oldCodingFlag = process.env.MEMDA_CODING_LSP_AFTER_EDIT;
    const oldShortFlag = process.env.MEMDA_LSP_AFTER_EDIT;
    process.env.MEMDA_CODING_LSP_AFTER_EDIT = '1';
    process.env.MEMDA_LSP_AFTER_EDIT = '1';
    setLspManager({
      async touchFile(target, waitDiag) {
        touched.push({ target, waitDiag });
      },
      async diagnostics() {
        return {
          [filePath]: [
            { severity: 1, range: { start: { line: 0, character: 6 } }, message: 'Type error' },
            { severity: 2, range: { start: { line: 0, character: 0 } }, message: 'Warning ignored' },
          ],
        };
      },
    });
    try {
      const result = await executeLocalTool('edit_file', {
        file_path: filePath,
        old_string: 'const value = 1;',
        new_string: 'const value = "bad";',
      });

      assert.equal(result.edited, true);
      assert.equal(touched.length, 1);
      assert.equal(touched[0].waitDiag, true);
      assert.match(result.lsp_diagnostics, /<diagnostics/);
      assert.match(result.lsp_diagnostics, /ERROR \[1:7\] Type error/);
      assert.doesNotMatch(result.lsp_diagnostics, /Warning ignored/);
      assert.match(result.diagnostic_hint, /Fix them/);
    } finally {
      setLspManager(null);
      if (oldCodingFlag === undefined) delete process.env.MEMDA_CODING_LSP_AFTER_EDIT;
      else process.env.MEMDA_CODING_LSP_AFTER_EDIT = oldCodingFlag;
      if (oldShortFlag === undefined) delete process.env.MEMDA_LSP_AFTER_EDIT;
      else process.env.MEMDA_LSP_AFTER_EDIT = oldShortFlag;
    }
  });
});

describe('native local goal witness producer', () => {
  const { verifyLocalWitness } = require('../lib/goal-local-witness');
  const goalProofContext = {
    goalId: 'goal-native-witness-test',
    contractVersion: 2,
    objectiveHash: 'a'.repeat(64),
    attemptNo: 3,
    providerRunId: 'provider-run-native-witness',
  };

  function proofContext(projectRoot, toolCallId) {
    return { projectRoot, goalProofContext, toolCallId };
  }

  function sha256(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
  }

  function assertWitness(result, { projectRoot, path: relativePath, toolCallId, operation, before, after }) {
    assert.ok(result.localWitness, `${operation} should attach a native witness`);
    assert.equal(result.localWitness.operation, operation);
    assert.equal(result.localWitness.path, relativePath);
    assert.deepEqual(result.localWitness.before, before);
    assert.deepEqual(result.localWitness.after, after);
    const verified = verifyLocalWitness(result.localWitness, {
      context: { ...goalProofContext, toolCallId, projectRoot, path: relativePath },
    });
    assert.equal(verified.ok, true, `witness should verify (${verified.reason || ''})`);
    return verified.payload;
  }

  it('signs the actual edit, create, delete, and complete read observations', async (t) => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-local-witness-')));
    t.after(() => fs.rmSync(projectRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(projectRoot, '.memda'));
    const formatterPath = path.join(projectRoot, 'fixture-formatter.js');
    fs.writeFileSync(formatterPath, [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      'const target = process.argv[2];',
      "fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replace(/ = /g, '='));",
      '',
    ].join('\n'));
    fs.chmodSync(formatterPath, 0o755);
    fs.writeFileSync(path.join(projectRoot, '.memda', 'config.json'), JSON.stringify({
      formatters: { '.js': ['./fixture-formatter.js', '{file}'] },
    }));
    const previousAutoFormat = process.env.MEMDA_CODING_AUTO_FORMAT;
    process.env.MEMDA_CODING_AUTO_FORMAT = '1';
    t.after(() => {
      if (previousAutoFormat === undefined) delete process.env.MEMDA_CODING_AUTO_FORMAT;
      else process.env.MEMDA_CODING_AUTO_FORMAT = previousAutoFormat;
    });
    fs.mkdirSync(path.join(projectRoot, 'src'));
    const editPath = path.join(projectRoot, 'src', 'sum.js');
    const editBefore = Buffer.from('const sum = 1;\n');
    fs.writeFileSync(editPath, editBefore);
    const edit = await executeLocalTool('edit_file', {
      file_path: 'src/sum.js',
      old_string: 'sum = 1',
      new_string: 'sum = 2',
      projectRoot,
      goalProofContext: { goalId: 'forged-goal' },
      toolCallId: 'forged-tool-call',
    }, proofContext(projectRoot, 'ctx-edit-call'));
    assert.equal(edit.edited, true);
    assert.equal(edit.formatting.formatted, true);
    const editAfter = fs.readFileSync(editPath);
    const editedPayload = assertWitness(edit, {
      projectRoot, path: 'src/sum.js', toolCallId: 'ctx-edit-call', operation: 'modify',
      before: { exists: true, digest: sha256(editBefore) },
      after: { exists: true, digest: sha256(editAfter) },
    });
    assert.equal(editedPayload.after.digest, sha256(Buffer.from(edit.content)));
    assert.equal(edit.content, 'const sum=2;\n');
    assert.notEqual(editedPayload.after.digest, sha256(Buffer.from('const sum = 2;\n')));

    const createBefore = { exists: false, digest: null };
    const write = await executeLocalTool('write_file', {
      file_path: 'new-dir/nested.js', content: 'export const value = 1;\n', projectRoot,
    }, proofContext(projectRoot, 'ctx-create-call'));
    assert.equal(write.written, true);
    const createdPath = path.join(projectRoot, 'new-dir', 'nested.js');
    const createdBytes = fs.readFileSync(createdPath);
    assertWitness(write, {
      projectRoot, path: 'new-dir/nested.js', toolCallId: 'ctx-create-call', operation: 'create',
      before: createBefore,
      after: { exists: true, digest: sha256(createdBytes) },
    });

    const deletedBytes = fs.readFileSync(createdPath);
    const deleted = await executeLocalTool('delete_file', {
      file_path: 'new-dir/nested.js', projectRoot,
    }, proofContext(projectRoot, 'ctx-delete-call'));
    assert.equal(deleted.deleted, true);
    assertWitness(deleted, {
      projectRoot, path: 'new-dir/nested.js', toolCallId: 'ctx-delete-call', operation: 'delete',
      before: { exists: true, digest: sha256(deletedBytes) },
      after: { exists: false, digest: null },
    });

    const symlinkTarget = path.join(projectRoot, 'src', 'symlink-target.txt');
    const symlinkPath = path.join(projectRoot, 'src', 'symlink-to-target.txt');
    fs.writeFileSync(symlinkTarget, 'target remains\n');
    fs.symlinkSync(symlinkTarget, symlinkPath);
    const symlinkDelete = await executeLocalTool('delete_file', {
      file_path: 'src/symlink-to-target.txt', projectRoot,
    }, proofContext(projectRoot, 'ctx-delete-symlink'));
    assert.equal(symlinkDelete.deleted, true);
    assert.equal(fs.existsSync(symlinkPath), false);
    assert.equal(fs.readFileSync(symlinkTarget, 'utf8'), 'target remains\n');
    assert.equal(Object.hasOwn(symlinkDelete, 'localWitness'), false);
    assert.equal(symlinkDelete.proofUnavailable?.code, 'symlink_target');

    const readBytes = Buffer.from('alpha\nbeta\n');
    fs.writeFileSync(path.join(projectRoot, 'src', 'readme.txt'), readBytes);
    const read = await executeLocalTool('read_file', {
      file_path: 'src/readme.txt', projectRoot,
    }, proofContext(projectRoot, 'ctx-read-call'));
    assert.equal(read.truncated, false);
    assertWitness(read, {
      projectRoot, path: 'src/readme.txt', toolCallId: 'ctx-read-call', operation: 'read',
      before: { exists: true, digest: sha256(readBytes) },
      after: { exists: true, digest: sha256(readBytes) },
    });
  });

  it('ignores model-supplied proof identity and leaves ordinary native result shape unchanged', async (t) => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-local-witness-context-')));
    t.after(() => fs.rmSync(projectRoot, { recursive: true, force: true }));
    fs.writeFileSync(path.join(projectRoot, 'edit.txt'), 'before\n');
    const result = await executeLocalTool('edit_file', {
      file_path: 'edit.txt', old_string: 'before', new_string: 'after', projectRoot,
      goalProofContext: { ...goalProofContext, goalId: 'model-forged-goal' },
      toolCallId: 'model-forged-tool-call',
    }, proofContext(projectRoot, 'ctx-protected-tool-call'));
    assertWitness(result, {
      projectRoot, path: 'edit.txt', toolCallId: 'ctx-protected-tool-call', operation: 'modify',
      before: { exists: true, digest: sha256(Buffer.from('before\n')) },
      after: { exists: true, digest: sha256(fs.readFileSync(path.join(projectRoot, 'edit.txt'))) },
    });
    assert.equal(result.localWitness.goalId, goalProofContext.goalId);
    assert.equal(result.localWitness.toolCallId, 'ctx-protected-tool-call');

    const ordinary = await executeLocalTool('write_file', {
      file_path: 'ordinary.txt', content: 'ordinary\n', projectRoot,
      goalProofContext,
      toolCallId: 'untrusted-input-only',
    });
    assert.equal(ordinary.written, true);
    assert.equal(Object.hasOwn(ordinary, 'localWitness'), false);
    assert.equal(Object.hasOwn(ordinary, 'proofUnavailable'), false);

    const invalidProof = await executeLocalTool('write_file', {
      file_path: 'invalid-context.txt', content: 'still successful\n', projectRoot,
    }, {
      projectRoot,
      toolCallId: 'ctx-invalid-proof',
      goalProofContext: { goalId: 'incomplete-context' },
    });
    assert.equal(invalidProof.written, true);
    assert.equal(Object.hasOwn(invalidProof, 'localWitness'), false);
    assert.equal(invalidProof.proofUnavailable?.code, 'invalid_proof_context');
  });

  it('keeps successful no-op writes honest and never witnesses failed/no-op mutations', async (t) => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-local-witness-noop-')));
    t.after(() => fs.rmSync(projectRoot, { recursive: true, force: true }));
    const filePath = path.join(projectRoot, 'same.txt');
    fs.writeFileSync(filePath, 'same\n');
    const sameWrite = await executeLocalTool('write_file', {
      file_path: 'same.txt', content: 'same\n', projectRoot,
    }, proofContext(projectRoot, 'ctx-noop-write'));
    assert.equal(sameWrite.written, true);
    assert.equal(Object.hasOwn(sameWrite, 'localWitness'), false);
    assert.ok(sameWrite.proofUnavailable?.code);

    const sessionId = 'local-witness-noop-edit';
    await executeLocalTool('read_file', { file_path: 'same.txt', projectRoot, sessionId });
    await executeLocalTool('edit_file', {
      file_path: 'same.txt', old_string: 'same', new_string: 'changed', projectRoot, sessionId,
    }, proofContext(projectRoot, 'ctx-real-edit'));
    const repeated = await executeLocalTool('edit_file', {
      file_path: 'same.txt', old_string: 'same', new_string: 'changed', projectRoot, sessionId,
    }, proofContext(projectRoot, 'ctx-already-applied'));
    assert.equal(repeated.already_applied, true);
    assert.equal(Object.hasOwn(repeated, 'localWitness'), false);
    require('../tools/file-tracker').clearSession(sessionId);

    await assert.rejects(executeLocalTool('edit_file', {
      file_path: 'same.txt', old_string: 'absent text', new_string: 'not written', projectRoot,
    }, proofContext(projectRoot, 'ctx-failed-edit')));
  });

  it('keeps proof-unavailable pre-state diagnostics wrapped on an already-applied edit', async (t) => {
    const protectedRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-local-witness-protected-')));
    const operationRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-local-witness-operation-')));
    t.after(() => {
      fs.rmSync(protectedRoot, { recursive: true, force: true });
      fs.rmSync(operationRoot, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(operationRoot, 'already.txt'), 'current\n');
    const repeated = await executeLocalTool('edit_file', {
      file_path: 'already.txt',
      old_string: 'previous',
      new_string: 'current',
      projectRoot: operationRoot,
    }, proofContext(protectedRoot, 'ctx-invalid-protected-root'));
    assert.equal(repeated.already_applied, true);
    assert.equal(Object.hasOwn(repeated, 'localWitness'), false);
    assert.equal(repeated.proofUnavailable?.code, 'local_state_unsafe');
    assert.equal(Object.hasOwn(repeated, 'code'), false);
  });

  it('cancels a protected mutation when its pre-state read aborts before commit', async (t) => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-local-witness-abort-')));
    t.after(() => fs.rmSync(projectRoot, { recursive: true, force: true }));
    const filePath = path.join(projectRoot, 'target.txt');
    fs.writeFileSync(filePath, 'before\n');
    const controller = new AbortController();
    const promiseFs = require('node:fs/promises');
    const originalOpen = promiseFs.open;
    let abortedDuringRead = false;
    t.mock.method(promiseFs, 'open', async (openedPath, ...args) => {
      if (!abortedDuringRead && openedPath === filePath) {
        abortedDuringRead = true;
        controller.abort();
      }
      return originalOpen.call(promiseFs, openedPath, ...args);
    });

    await assert.rejects(executeLocalTool('write_file', {
      file_path: 'target.txt', content: 'after\n', projectRoot,
    }, {
      ...proofContext(projectRoot, 'ctx-aborted-write'),
      signal: controller.signal,
    }), (error) => error.code === 'ABORT_ERR' && error.name === 'AbortError');
    assert.equal(abortedDuringRead, true);
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'before\n');
  });

  for (const [mode, tool] of [
    'outside', 'inside',
  ].flatMap((m) => ['write_file', 'edit_file', 'delete_file'].map((x) => [m, x]))) {
    const inside = mode === 'inside';
    it(`${tool} rejects before any effect when the target directory is swapped for an ${inside ? 'in-root' : 'escaping'} symlink during the pre-state read`, async (t) => {
      const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-local-fence-root-')));
      const outsideRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-local-fence-outside-')));
      t.after(() => {
        fs.rmSync(projectRoot, { recursive: true, force: true });
        fs.rmSync(outsideRoot, { recursive: true, force: true });
      });
      const src = path.join(projectRoot, 'src');
      const moved = path.join(projectRoot, 'src-moved');
      const target = path.join(src, 'target.txt');
      const swapDest = inside ? path.join(projectRoot, 'other') : outsideRoot;
      const outsideFile = path.join(swapDest, 'target.txt');
      const outsideData = inside ? 'other data\n' : 'outside data\n';
      fs.mkdirSync(src);
      if (inside) fs.mkdirSync(swapDest);
      fs.writeFileSync(target, 'inside data\n');
      fs.writeFileSync(outsideFile, outsideData);
      const promiseFs = require('node:fs/promises');
      const originalOpen = promiseFs.open;
      let swapped = false;
      t.mock.method(promiseFs, 'open', async (openedPath, ...args) => {
        if (!swapped && openedPath === target) {
          swapped = true;
          fs.renameSync(src, moved);
          fs.symlinkSync(swapDest, src, 'dir');
        }
        return originalOpen.call(promiseFs, openedPath, ...args);
      });
      const input = {
        write_file: { file_path: 'src/target.txt', content: 'overwritten\n', projectRoot },
        edit_file: { file_path: 'src/target.txt', old_string: 'data', new_string: 'overwritten', projectRoot },
        delete_file: { file_path: 'src/target.txt', projectRoot },
      }[tool];
      let result;
      await assert.rejects(async () => {
        result = await executeLocalTool(tool, input, proofContext(projectRoot, `ctx-fence-${tool}`));
      }, inside
        ? (error) => error.code === 'MEMDA_LOCAL_TARGET_CHANGED'
        : (error) => /outside project directory/.test(error.message));
      assert.equal(swapped, true);
      assert.equal(result, undefined, 'no result and so no localWitness may be produced');
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), outsideData);
      assert.equal(fs.readFileSync(path.join(moved, 'target.txt'), 'utf8'), 'inside data\n');
    });
  }

  it('does not witness partial, line-capped, binary, directory, or oversized reads', async (t) => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-local-witness-read-limits-')));
    t.after(() => fs.rmSync(projectRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(projectRoot, 'folder'));
    fs.writeFileSync(path.join(projectRoot, 'two-lines.txt'), 'one\ntwo\n');
    fs.writeFileSync(path.join(projectRoot, 'long-line.txt'), `${'x'.repeat(2100)}\n`);
    fs.writeFileSync(path.join(projectRoot, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
    fs.writeFileSync(path.join(projectRoot, 'large.txt'), Buffer.alloc(1024 * 1024 + 1, 0x61));
    const cases = [
      ['two-lines.txt', { offset: 2 }],
      ['two-lines.txt', { limit: 1 }],
      ['long-line.txt', {}],
      ['binary.bin', {}],
      ['folder', {}],
      ['large.txt', {}],
    ];
    for (const [filePath, options] of cases) {
      const result = await executeLocalTool('read_file', {
        file_path: filePath, projectRoot, ...options,
      }, proofContext(projectRoot, `ctx-partial-${filePath}-${options.offset || options.limit || 'full'}`));
      if (filePath === 'long-line.txt') assert.equal(result.truncated, false);
      assert.equal(Object.hasOwn(result, 'localWitness'), false, `${filePath} must remain unbound`);
    }
  });

  it('reads local state through bounded no-follow descriptors and rejects unsafe races/targets', async (t) => {
    const { readLocalFileState } = require('../lib/goal-local-state');
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-local-state-')));
    const outsideRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-local-state-outside-')));
    t.after(() => {
      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(outsideRoot, { recursive: true, force: true });
    });
    const absent = await readLocalFileState(projectRoot, 'new.txt');
    assert.deepEqual(absent, { exists: false, digest: null });
    assert.deepEqual(await readLocalFileState(projectRoot, 'new-dir/nested/new.txt'), {
      exists: false, digest: null,
    });

    const target = path.join(projectRoot, 'observed.txt');
    fs.writeFileSync(target, 'first');
    const first = await readLocalFileState(projectRoot, 'observed.txt');
    assert.deepEqual(first, { exists: true, digest: sha256(Buffer.from('first')) });
    const replacement = path.join(projectRoot, 'replacement.tmp');
    fs.writeFileSync(replacement, 'replacement');
    fs.renameSync(replacement, target);
    const second = await readLocalFileState(projectRoot, 'observed.txt');
    assert.deepEqual(second, { exists: true, digest: sha256(Buffer.from('replacement')) });
    assert.notEqual(second.digest, first.digest);

    fs.symlinkSync(target, path.join(projectRoot, 'target-link.txt'));
    fs.symlinkSync(outsideRoot, path.join(projectRoot, 'outside-link'), 'dir');
    fs.writeFileSync(path.join(outsideRoot, 'secret.txt'), 'outside');
    await assert.rejects(readLocalFileState(projectRoot, 'target-link.txt'));
    await assert.rejects(readLocalFileState(projectRoot, 'outside-link/secret.txt'));
    await assert.rejects(readLocalFileState(projectRoot, '../outside/secret.txt'));

    const promiseFs = require('node:fs/promises');
    const originalOpen = promiseFs.open;
    const stableTarget = path.join(projectRoot, 'stable.txt');
    fs.writeFileSync(stableTarget, 'stable target');
    const targetRacePath = path.join(projectRoot, 'raced-target.txt');
    const targetReplacementPath = path.join(projectRoot, 'raced-target-replacement.tmp');
    fs.writeFileSync(targetRacePath, 'old target');
    fs.writeFileSync(targetReplacementPath, 'new target');
    const swapParent = path.join(projectRoot, 'swap-parent');
    const backupParent = path.join(projectRoot, 'swap-parent-before');
    const parentRaceTarget = path.join(swapParent, 'raced.txt');
    fs.mkdirSync(swapParent);
    fs.writeFileSync(parentRaceTarget, 'inside target');
    fs.writeFileSync(path.join(outsideRoot, 'raced.txt'), 'outside target');
    let siblingAdded = false;
    let targetSwapped = false;
    let parentSwapped = false;
    t.mock.method(promiseFs, 'open', async (filePath, ...args) => {
      if (!siblingAdded && filePath === stableTarget) {
        fs.writeFileSync(path.join(projectRoot, 'unrelated-sibling.txt'), 'sibling');
        siblingAdded = true;
      }
      if (!targetSwapped && filePath === targetRacePath) {
        fs.renameSync(targetReplacementPath, targetRacePath);
        targetSwapped = true;
      }
      if (!parentSwapped && filePath === parentRaceTarget) {
        fs.renameSync(swapParent, backupParent);
        fs.symlinkSync(outsideRoot, swapParent, 'dir');
        parentSwapped = true;
      }
      return originalOpen.call(promiseFs, filePath, ...args);
    });
    assert.deepEqual(await readLocalFileState(projectRoot, 'stable.txt'), {
      exists: true, digest: sha256(Buffer.from('stable target')),
    }, 'unrelated sibling creation does not invalidate the target descriptor');
    assert.equal(siblingAdded, true);
    await assert.rejects(
      readLocalFileState(projectRoot, 'raced-target.txt'),
      (error) => error.code === 'MEMDA_GOAL_LOCAL_STATE_CHANGED',
    );
    assert.equal(targetSwapped, true);
    await assert.rejects(
      readLocalFileState(projectRoot, 'swap-parent/raced.txt'),
      (error) => error.code === 'MEMDA_GOAL_LOCAL_STATE_CHANGED',
    );
    assert.equal(parentSwapped, true);

    const oversized = path.join(projectRoot, 'too-large.txt');
    fs.writeFileSync(oversized, Buffer.alloc(1024 * 1024 + 1));
    await assert.rejects(
      readLocalFileState(projectRoot, 'too-large.txt'),
      (error) => error.code === 'MEMDA_GOAL_LOCAL_STATE_TOO_LARGE',
    );
  });
});
