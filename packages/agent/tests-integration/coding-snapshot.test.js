const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { SnapshotManager } = require('../tools/snapshot');

describe('SnapshotManager', () => {
  let tmpDir;
  let snap;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-test-'));
    snap = new SnapshotManager(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should capture and revert a single file', async () => {
    const file = path.join(tmpDir, 'a.js');
    fs.writeFileSync(file, 'original', 'utf8');
    await snap.capture(file);
    fs.writeFileSync(file, 'modified', 'utf8');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'modified');
    await snap.revert(file);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'original');
  });

  it('should support multiple captures (stack)', async () => {
    const file = path.join(tmpDir, 'b.js');
    fs.writeFileSync(file, 'v1', 'utf8');
    await snap.capture(file);
    fs.writeFileSync(file, 'v2', 'utf8');
    await snap.capture(file);
    fs.writeFileSync(file, 'v3', 'utf8');
    // First revert goes back to v2
    await snap.revert(file);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'v2');
    // Second revert goes back to v1
    await snap.revert(file);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'v1');
  });

  it('should revertAll to initial state', async () => {
    const fileA = path.join(tmpDir, 'a.js');
    const fileB = path.join(tmpDir, 'b.js');
    fs.writeFileSync(fileA, 'origA', 'utf8');
    fs.writeFileSync(fileB, 'origB', 'utf8');
    await snap.capture(fileA);
    await snap.capture(fileB);
    fs.writeFileSync(fileA, 'modA', 'utf8');
    fs.writeFileSync(fileB, 'modB', 'utf8');
    await snap.revertAll();
    assert.strictEqual(fs.readFileSync(fileA, 'utf8'), 'origA');
    assert.strictEqual(fs.readFileSync(fileB, 'utf8'), 'origB');
  });

  it('should throw on revert with no snapshot', async () => {
    await assert.rejects(
      snap.revert('/nonexistent/file.js'),
      /No snapshot/,
    );
  });

  it('should skip files larger than 10MB', async () => {
    const bigFile = path.join(tmpDir, 'big.bin');
    // Create a file just over 10MB
    fs.writeFileSync(bigFile, Buffer.alloc(10 * 1024 * 1024 + 1));
    const captured = await snap.capture(bigFile);
    assert.strictEqual(captured, false);
    await assert.rejects(snap.revert(bigFile), /No snapshot/);
  });

  it('should handle capture of nonexistent file (new file case)', async () => {
    const newFile = path.join(tmpDir, 'new.js');
    // File doesn't exist yet -- capture records null content
    snap.captureNew(newFile);
    fs.writeFileSync(newFile, 'created', 'utf8');
    // Revert should delete the file
    await snap.revert(newFile);
    assert.strictEqual(fs.existsSync(newFile), false);
  });

  it('should cleanup all snapshots', async () => {
    const file = path.join(tmpDir, 'c.js');
    fs.writeFileSync(file, 'original', 'utf8');
    await snap.capture(file);
    snap.cleanup();
    await assert.rejects(snap.revert(file), /No snapshot/);
  });

  it('should capture binary files as Buffer and revert correctly', async () => {
    const file = path.join(tmpDir, 'image.bin');
    // Create a binary file with null bytes
    const binaryData = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x00, 0x00, 0x01, 0x02]);
    fs.writeFileSync(file, binaryData);
    const captured = await snap.capture(file);
    assert.strictEqual(captured, true);
    // Modify the file
    fs.writeFileSync(file, Buffer.from([0xFF, 0xD8, 0xFF]));
    // Revert should restore original binary data
    await snap.revert(file);
    const restored = fs.readFileSync(file);
    assert.deepStrictEqual(restored, binaryData);
  });

  it('should generate summary with files and counts', async () => {
    const fileA = path.join(tmpDir, 'a.js');
    const fileB = path.join(tmpDir, 'b.js');
    fs.writeFileSync(fileA, 'line1\nline2\n', 'utf8');
    fs.writeFileSync(fileB, 'old\n', 'utf8');
    await snap.capture(fileA);
    await snap.capture(fileB);
    fs.writeFileSync(fileA, 'line1\nline2\nline3\n', 'utf8');
    fs.writeFileSync(fileB, 'new\n', 'utf8');
    const s = await snap.summary();
    assert.ok(Array.isArray(s.files));
    assert.strictEqual(s.files.length, 2);
    assert.strictEqual(typeof s.totalAdditions, 'number');
    assert.strictEqual(typeof s.totalDeletions, 'number');
    assert.ok(s.totalAdditions >= 1, 'should have at least 1 addition');
  });

  it('should report list of snapshotted files', async () => {
    const fileA = path.join(tmpDir, 'a.js');
    const fileB = path.join(tmpDir, 'b.js');
    fs.writeFileSync(fileA, 'a', 'utf8');
    fs.writeFileSync(fileB, 'b', 'utf8');
    await snap.capture(fileA);
    await snap.capture(fileB);
    const files = snap.files();
    assert.deepStrictEqual(files.sort(), [fileA, fileB].sort());
  });
});
