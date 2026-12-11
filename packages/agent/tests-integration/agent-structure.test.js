'use strict';
const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

// ─── Agent variants: per-mode tool sets ─────────────────────────────────────

const {
  READ_ONLY_TOOLS,
  BUILD_TOOLS,
  REVIEW_TOOLS,
  getToolsForMode,
  CODING_TOOLS,
} = require('../coding-orchestrator');

describe('Agent Variants', () => {
  it('READ_ONLY_TOOLS should only contain read/search tools', () => {
    const names = READ_ONLY_TOOLS.map(t => t.name);
    assert.ok(names.includes('read_file'));
    assert.ok(names.includes('glob'));
    assert.ok(names.includes('grep_files'));
    assert.ok(!names.includes('write_file'));
    assert.ok(!names.includes('edit_file'));
    assert.ok(!names.includes('run_shell'));
    assert.ok(!names.includes('browser_screenshot'));
  });

  it('BUILD_TOOLS should include all tools', () => {
    const names = BUILD_TOOLS.map(t => t.name);
    assert.ok(names.includes('read_file'));
    assert.ok(names.includes('write_file'));
    assert.ok(names.includes('edit_file'));
    assert.ok(names.includes('run_shell'));
    assert.ok(names.includes('glob'));
    assert.ok(names.includes('grep_files'));
    assert.ok(names.includes('browser_screenshot'));
  });

  it('REVIEW_TOOLS should only contain read/search tools', () => {
    const names = REVIEW_TOOLS.map(t => t.name);
    assert.ok(names.includes('read_file'));
    assert.ok(names.includes('glob'));
    assert.ok(names.includes('grep_files'));
    assert.ok(!names.includes('write_file'));
    assert.ok(!names.includes('edit_file'));
    assert.ok(!names.includes('browser_screenshot'));
  });

  it('getToolsForMode returns correct tool set', () => {
    assert.deepStrictEqual(getToolsForMode('plan'), READ_ONLY_TOOLS);
    assert.deepStrictEqual(getToolsForMode('build'), BUILD_TOOLS);
    assert.deepStrictEqual(getToolsForMode('review'), REVIEW_TOOLS);
    // Default is BUILD
    assert.deepStrictEqual(getToolsForMode('unknown'), BUILD_TOOLS);
    assert.deepStrictEqual(getToolsForMode(), BUILD_TOOLS);
  });

  it('CODING_TOOLS still exported for backwards compat', () => {
    assert.ok(Array.isArray(CODING_TOOLS));
    assert.ok(CODING_TOOLS.length >= 6);
  });
});

// ─── Git-aware file tree snapshots ──────────────────────────────────────────

const { getProjectSnapshot, invalidateSnapshot } = require('../coding-context');

describe('getProjectSnapshot', () => {
  let tmpDir;

  // Create a temporary git repo for testing
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-test-'));
    execFileSync('git', ['init'], { env: sanitizedGitEnv(), cwd: tmpDir });
    execFileSync('git', ['config', 'user.email', 'test@test.com'], { env: sanitizedGitEnv(), cwd: tmpDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { env: sanitizedGitEnv(), cwd: tmpDir });
    // Create some files
    fs.writeFileSync(path.join(tmpDir, 'README.md'), '# Test');
    fs.writeFileSync(path.join(tmpDir, 'index.js'), 'console.log("hello")');
    fs.mkdirSync(path.join(tmpDir, 'src'));
    fs.writeFileSync(path.join(tmpDir, 'src', 'app.js'), 'module.exports = {}');
    // node_modules should be ignored -- the fixture's OWN .gitignore has to say so:
    // the hermetic test env sets GIT_CONFIG_GLOBAL=/dev/null (tools/lib-test-env.js
    // is hermetic), so a real developer's global excludesfile (which typically lists
    // node_modules) is deliberately not in play here, and this repo fixture never
    // committed one of its own before.
    fs.writeFileSync(path.join(tmpDir, '.gitignore'), 'node_modules/\n');
    fs.mkdirSync(path.join(tmpDir, 'node_modules'));
    fs.writeFileSync(path.join(tmpDir, 'node_modules', 'pkg.js'), 'ignored');
    // Add and commit
    execFileSync('git', ['add', '-A'], { env: sanitizedGitEnv(), cwd: tmpDir });
    execFileSync('git', ['commit', '-m', 'initial'], { env: sanitizedGitEnv(), cwd: tmpDir });
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should return tree string with tracked files', async () => {
    const snap = await getProjectSnapshot(tmpDir);
    assert.ok(snap.tree.includes('README.md'));
    assert.ok(snap.tree.includes('index.js'));
    assert.ok(snap.tree.includes('src/app.js'));
    // node_modules not tracked by git
    assert.ok(!snap.tree.includes('node_modules'));
  });

  it('should return file count', async () => {
    const snap = await getProjectSnapshot(tmpDir);
    assert.ok(snap.fileCount >= 3);
  });

  it('should include recently changed files', async () => {
    const snap = await getProjectSnapshot(tmpDir);
    assert.ok(Array.isArray(snap.recentlyChanged));
    assert.ok(snap.recentlyChanged.length > 0);
  });

  it('should include git status', async () => {
    // Modify a file to create unstaged change
    fs.writeFileSync(path.join(tmpDir, 'index.js'), 'console.log("modified")');
    invalidateSnapshot(tmpDir);
    const snap = await getProjectSnapshot(tmpDir);
    assert.ok(snap.gitStatus, 'should have gitStatus');
    assert.ok(snap.gitStatus.includes('index.js'));
  });

  it('should cache results (same object on second call)', async () => {
    invalidateSnapshot(tmpDir); // clear cache first
    const snap1 = await getProjectSnapshot(tmpDir);
    const snap2 = await getProjectSnapshot(tmpDir);
    assert.strictEqual(snap1, snap2, 'second call should return cached object');
  });

  it('should invalidate cache when invalidateSnapshot is called', async () => {
    const snap1 = await getProjectSnapshot(tmpDir);
    invalidateSnapshot(tmpDir);
    const snap2 = await getProjectSnapshot(tmpDir);
    assert.notStrictEqual(snap1, snap2, 'should be a new object after invalidation');
  });
});

// ─── Smart output truncation ────────────────────────────────────────────────

const { truncateOutput, cleanupTruncationFiles, TRUNCATION_DIR } = require('../tools/smart-truncation');

describe('Smart Truncation', () => {
  afterEach(() => {
    // Clean up any test files
    try { cleanupTruncationFiles(0); } catch {}
  });

  it('should return content unchanged when under limits', () => {
    const result = truncateOutput('short output', 'sess-1', 'tc-1');
    assert.strictEqual(result.content, 'short output');
    assert.strictEqual(result.truncated, false);
    assert.strictEqual(result.savedPath, undefined);
  });

  it('should truncate output over 50KB and save to file', () => {
    const bigOutput = 'x'.repeat(60 * 1024); // 60KB
    const result = truncateOutput(bigOutput, 'sess-2', 'tc-2');
    assert.strictEqual(result.truncated, true);
    assert.ok(result.savedPath, 'should have savedPath');
    assert.ok(result.content.length < bigOutput.length, 'content should be shorter');
    assert.ok(result.content.includes('Output truncated'), 'should include hint');
    assert.ok(result.content.includes('read_file'), 'hint should mention read_file');
    assert.ok(result.content.includes('grep_files'), 'hint should mention grep_files');
    // Verify file was saved
    assert.ok(fs.existsSync(result.savedPath));
    const saved = fs.readFileSync(result.savedPath, 'utf8');
    assert.strictEqual(saved, bigOutput);
  });

  it('should truncate output over 2000 lines and save to file', () => {
    const lines = Array.from({ length: 2500 }, (_, i) => `line ${i}`).join('\n');
    const result = truncateOutput(lines, 'sess-3', 'tc-3');
    assert.strictEqual(result.truncated, true);
    assert.ok(result.savedPath);
    // Should contain head and tail so final failure lines survive.
    const contentLines = result.content.split('\n');
    assert.ok(contentLines.length <= 2010, 'should have at most ~2000 lines + hint');
    assert.ok(result.content.includes('line 0'));
    assert.ok(result.content.includes('line 2499'));
    assert.ok(result.content.includes('lines omitted'));
  });

  it('should use delegate hint when task tool is available', () => {
    const bigOutput = 'x'.repeat(60 * 1024);
    const result = truncateOutput(bigOutput, 'sess-4', 'tc-4', { hasTaskTool: true });
    assert.strictEqual(result.truncated, true);
    assert.match(result.content, /Delegate to the explore agent/);
  });

  it('should clean up files older than retention period', () => {
    // Create a fake old file
    const dir = TRUNCATION_DIR;
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const oldFile = path.join(dir, 'old-test-file.txt');
    fs.writeFileSync(oldFile, 'old data');
    // Set mtime to 8 days ago
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldFile, eightDaysAgo, eightDaysAgo);
    // Clean up with 7-day retention
    cleanupTruncationFiles(7 * 24 * 60 * 60 * 1000);
    assert.ok(!fs.existsSync(oldFile), 'old file should be deleted');
  });

  it('should not clean up recent files', () => {
    const dir = TRUNCATION_DIR;
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const recentFile = path.join(dir, 'recent-test-file.txt');
    fs.writeFileSync(recentFile, 'recent data');
    cleanupTruncationFiles(7 * 24 * 60 * 60 * 1000);
    assert.ok(fs.existsSync(recentFile), 'recent file should NOT be deleted');
    fs.unlinkSync(recentFile); // manual cleanup
  });
});
