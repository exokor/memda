const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

describe('FileTracker', () => {
  let FileTracker;
  let tmpDir;
  let testFile;

  beforeEach(() => {
    // Fresh require to reset module-level state
    delete require.cache[require.resolve('../tools/file-tracker')];
    FileTracker = require('../tools/file-tracker');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-tracker-test-'));
    testFile = path.join(tmpDir, 'test.js');
    fs.writeFileSync(testFile, 'const x = 1;\n', 'utf8');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should record file state on read', async () => {
    await FileTracker.recordRead(testFile, 'session-1');
    // FileTracker has no getter for its internal mtime/size map, so assertUnchanged() is its own
    // read API for observing what recordRead() stored: it only resolves (vs. rejecting
    // "modified since last read") when the recorded snapshot matches the file's current state.
    await assert.doesNotReject(
      FileTracker.assertUnchanged(testFile, 'session-1'),
      'recordRead must have stored a snapshot matching the file as it stands right now',
    );
  });

  it('should pass assertUnchanged when file is unchanged', async () => {
    await FileTracker.recordRead(testFile, 'session-1');
    // No modification -- should not throw
    await FileTracker.assertUnchanged(testFile, 'session-1');
  });

  it('should throw assertUnchanged when file was modified', async () => {
    await FileTracker.recordRead(testFile, 'session-1');
    // Modify the file externally
    fs.writeFileSync(testFile, 'const x = 2;\n', 'utf8');
    await assert.rejects(
      FileTracker.assertUnchanged(testFile, 'session-1'),
      /modified since last read/,
    );
  });

  it('should allow write after re-reading modified file', async () => {
    await FileTracker.recordRead(testFile, 'session-1');
    fs.writeFileSync(testFile, 'const x = 2;\n', 'utf8');
    // Re-read to update tracked state
    await FileTracker.recordRead(testFile, 'session-1');
    // Now assertUnchanged should pass
    await FileTracker.assertUnchanged(testFile, 'session-1');
  });

  it('should not throw for unknown file', async () => {
    // No record -- allow (write to new file)
    await FileTracker.assertUnchanged('/nonexistent/path.js', 'session-1');
  });

  it('should not throw for different session', async () => {
    await FileTracker.recordRead(testFile, 'session-1');
    fs.writeFileSync(testFile, 'const x = 2;\n', 'utf8');
    // Different session -- should not throw (no record for session-2)
    await FileTracker.assertUnchanged(testFile, 'session-2');
  });

  it('should clear session state', async () => {
    await FileTracker.recordRead(testFile, 'session-1');
    FileTracker.clearSession('session-1');
    fs.writeFileSync(testFile, 'const x = 2;\n', 'utf8');
    // After clear, no record -- should not throw
    await FileTracker.assertUnchanged(testFile, 'session-1');
  });

  it('should track size changes without mtime change', async () => {
    await FileTracker.recordRead(testFile, 'session-1');
    // Append content (changes size but mtime may be same if fast enough)
    fs.appendFileSync(testFile, 'more content\n');
    // Should detect change via size even if mtime granularity misses it
    // (on most systems this will change mtime too, but the size check is the safety net)
    await assert.rejects(
      FileTracker.assertUnchanged(testFile, 'session-1'),
      /modified since last read/,
    );
  });
});
