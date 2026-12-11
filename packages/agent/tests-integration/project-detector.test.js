const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {
  detectProject, clearCache, cacheSize, findUp,
  detectNodeDetails, detectPythonDetails, MARKERS, CACHE_TTL_MS,
} = require('../tools/project-detector');

// Create temp directories for testing
function mkTempProject(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-pd-'));
  for (const [filePath, content] of Object.entries(files)) {
    const full = path.join(dir, filePath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

function rmDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

// Hermetic "no git anywhere": `detectVcs` looks for `.git` with findUp, which walks EVERY ancestor up
// to the filesystem root — so a fixture created under os.tmpdir() would silently "find" whatever
// repository happens to contain this run's temp root (in the gate, the checkout itself) and the
// premise would depend on the host. Intercepting the `.git` probes makes the premise explicit: only
// paths whose basename is `.git` answer false, every other filesystem check is delegated to the real
// implementation, and the patch is restored in a `finally` so no other test can observe it.
function withNoGit(fn) {
  const real = fs.existsSync;
  fs.existsSync = (candidate, ...rest) => (path.basename(String(candidate)) === '.git' ? false : real(candidate, ...rest));
  try { return fn(); } finally { fs.existsSync = real; }
}

describe('project-detector', () => {
  const tempDirs = [];

  function createProject(files) {
    const dir = mkTempProject(files);
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    clearCache();
  });

  afterEach(() => {
    for (const dir of tempDirs) rmDir(dir);
    tempDirs.length = 0;
    clearCache();
  });

  describe('findUp', () => {
    it('should find a file in the current directory', () => {
      const dir = createProject({ 'package.json': '{}' });
      assert.strictEqual(findUp(dir, 'package.json'), dir);
    });

    it('should find a file in a parent directory', () => {
      const dir = createProject({ 'package.json': '{}', 'src/.keep': '' });
      const subdir = path.join(dir, 'src');
      assert.strictEqual(findUp(subdir, 'package.json'), dir);
    });

    it('should return null when not found', () => {
      const dir = createProject({});
      assert.strictEqual(findUp(dir, 'nonexistent.xyz'), null);
    });
  });

  describe('detectProject - Node.js', () => {
    it('should detect a basic Node.js project', () => {
      const dir = createProject({
        'package.json': JSON.stringify({ name: 'test', dependencies: {} }),
      });
      const info = detectProject(dir);
      assert.strictEqual(info.type, 'node');
      assert.strictEqual(info.language, 'javascript');
      assert.strictEqual(info.packageManager, 'npm');
      assert.strictEqual(info.root, dir);
    });

    it('should detect TypeScript', () => {
      const dir = createProject({
        'package.json': JSON.stringify({ name: 'ts-project', dependencies: {} }),
        'tsconfig.json': '{}',
      });
      const info = detectProject(dir);
      assert.strictEqual(info.language, 'typescript');
    });

    it('should detect pnpm from lockfile', () => {
      const dir = createProject({
        'package.json': '{}',
        'pnpm-lock.yaml': '',
      });
      const info = detectProject(dir);
      assert.strictEqual(info.packageManager, 'pnpm');
    });

    it('should detect yarn from lockfile', () => {
      const dir = createProject({
        'package.json': '{}',
        'yarn.lock': '',
      });
      const info = detectProject(dir);
      assert.strictEqual(info.packageManager, 'yarn');
    });

    it('should detect React framework', () => {
      const dir = createProject({
        'package.json': JSON.stringify({ dependencies: { react: '^18.0.0' } }),
      });
      const info = detectProject(dir);
      assert.strictEqual(info.framework, 'react');
    });

    it('should detect Next.js (more specific than React)', () => {
      const dir = createProject({
        'package.json': JSON.stringify({ dependencies: { next: '13.0.0', react: '18.0.0' } }),
      });
      const info = detectProject(dir);
      assert.strictEqual(info.framework, 'next');
    });

    it('should detect Vue framework', () => {
      const dir = createProject({
        'package.json': JSON.stringify({ devDependencies: { vue: '^3.0.0' } }),
      });
      const info = detectProject(dir);
      assert.strictEqual(info.framework, 'vue');
    });
  });

  describe('detectProject - Go', () => {
    it('should detect a Go project', () => {
      const dir = createProject({ 'go.mod': 'module example.com/test\ngo 1.21\n' });
      const info = detectProject(dir);
      assert.strictEqual(info.type, 'go');
      assert.strictEqual(info.language, 'go');
      assert.strictEqual(info.packageManager, 'go');
    });
  });

  describe('detectProject - Rust', () => {
    it('should detect a Rust project', () => {
      const dir = createProject({ 'Cargo.toml': '[package]\nname = "test"\n' });
      const info = detectProject(dir);
      assert.strictEqual(info.type, 'rust');
      assert.strictEqual(info.language, 'rust');
      assert.strictEqual(info.packageManager, 'cargo');
    });
  });

  describe('detectProject - Python', () => {
    it('should detect a Python project from requirements.txt', () => {
      const dir = createProject({ 'requirements.txt': 'flask\n' });
      const info = detectProject(dir);
      assert.strictEqual(info.type, 'python');
      assert.strictEqual(info.language, 'python');
      assert.strictEqual(info.packageManager, 'pip');
    });

    it('should detect Poetry from pyproject.toml', () => {
      const dir = createProject({
        'pyproject.toml': '[tool.poetry]\nname = "test"\n',
      });
      const info = detectProject(dir);
      assert.strictEqual(info.type, 'python');
      assert.strictEqual(info.packageManager, 'poetry');
    });

    it('should detect Django framework', () => {
      const dir = createProject({
        'pyproject.toml': '[project]\ndependencies = ["django"]\n[tool.poetry]\n',
      });
      const info = detectProject(dir);
      assert.strictEqual(info.framework, 'django');
    });
  });

  describe('detectProject - unknown', () => {
    it('should return unknown for empty directory', () => {
      const dir = createProject({});
      const info = detectProject(dir);
      assert.strictEqual(info.type, 'unknown');
      assert.strictEqual(info.language, null);
      assert.strictEqual(info.framework, null);
    });
  });

  describe('detectProject - VCS', () => {
    it('should detect .git directory', () => {
      // A `.git` directory is a repository only when it IS one (git's own
      // is_git_directory(): HEAD plus objects or refs) -- see the ancestor
      // describe block below.
      const dir = createProject({
        '.git/HEAD': 'ref: refs/heads/main\n',
        '.git/objects/.keep': '',
        'package.json': '{}',
      });
      const info = detectProject(dir);
      assert.strictEqual(info.vcs, 'git');
    });

    it('should return null vcs when no .git', () => {
      // Controlled replication of the real failure shape: a `.git` on an ancestor
      // of the directory detection starts from (in the field, an uncontrolled
      // `.git` above os.tmpdir()). findUp walks EVERY ancestor to the filesystem
      // root by design, so this fixture's `isolated/` child is no proof of
      // absence on its own.
      const root = createProject({
        '.git/HEAD': 'ref: refs/heads/main\n',
        '.git/objects/.keep': '',
        'isolated/package.json': '{}',
      });
      const dir = path.join(root, 'isolated');

      // Red-proof, before any interception: with only real filesystem reads, findUp
      // walks past `dir` and does find the ancestor `.git`. This is the exact
      // false assumption the old fixture rested on, reproduced deterministically
      // instead of depending on what the host happens to have above os.tmpdir().
      assert.strictEqual(findUp(dir, '.git'), root);

      // State this negative case's filesystem world explicitly: withNoGit masks every
      // `.git` probe (delegating every other path to the real existsSync) and
      // restores fs.existsSync in its finally, so the verdict no longer depends on
      // the host or on whatever `.git` sits above os.tmpdir().
      const realExistsSync = fs.existsSync;
      withNoGit(() => {
        const info = detectProject(dir);
        assert.strictEqual(info.vcs, null);
        assert.strictEqual(info.root, dir, 'without a repository the fixture directory stays the project root');
      });
      assert.strictEqual(fs.existsSync, realExistsSync, 'the .git probe interception is restored');
    });

    it('should detect the repository from a subdirectory when .git is an ANCESTOR', () => {
      // The walk-up contract: `.git` is only ever at the repository root, so a nested directory must
      // still resolve it — and the reported project root is the repository, not the subdirectory.
      // A real repository marker (HEAD + objects): git rejects a `.git` dir without them.
      const dir = createProject({ '.git/HEAD': 'ref: refs/heads/main\n', '.git/objects/.keep': '', 'package.json': '{}', 'src/index.js': '' });
      const info = detectProject(path.join(dir, 'src'));
      assert.strictEqual(info.vcs, 'git');
      assert.strictEqual(info.root, dir);
    });
  });

  // A stray EMPTY `.git` one level ABOVE os.tmpdir() makes this suite's
  // fixtures look like repositories, so a "no .git" fixture would report
  // vcs 'git'. The detector applies git's own rules (an empty or partial
  // `.git` is not a repository and the walk skips it;
  // GIT_CEILING_DIRECTORIES stops the ascent). These cases own their ancestors
  // inside one mkdtemp sandbox, so the verdict no longer depends on the host
  // temp dir.
  describe('detectProject - VCS ancestors (a stray ancestor .git)', () => {
    let sandbox;
    let previousCeilings;

    function mkAncestorSandbox() {
      sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-pd-sandbox-'));
      const grandparent = path.join(sandbox, 'grandparent');
      const parent = path.join(grandparent, 'parent');
      const project = path.join(parent, 'project');
      fs.mkdirSync(project, { recursive: true });
      fs.writeFileSync(path.join(project, 'package.json'), '{}');
      return { grandparent, parent, project };
    }

    function writeRepo(dir) {
      fs.mkdirSync(path.join(dir, '.git', 'objects'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      fs.writeFileSync(path.join(dir, 'package.json'), '{}');
      return dir;
    }

    beforeEach(() => {
      previousCeilings = process.env.GIT_CEILING_DIRECTORIES;
      delete process.env.GIT_CEILING_DIRECTORIES;
    });

    afterEach(() => {
      if (previousCeilings === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = previousCeilings;
      if (sandbox) rmDir(sandbox);
      sandbox = null;
    });

    it('ignores an EMPTY .git directory in an ancestor', () => {
      const { grandparent, parent, project } = mkAncestorSandbox();
      fs.mkdirSync(path.join(parent, '.git'));
      fs.mkdirSync(path.join(grandparent, '.git'));
      const info = detectProject(project);
      assert.strictEqual(info.vcs, null);
      assert.strictEqual(info.type, 'node');
    });

    it('ignores a .git FILE that is not a gitdir pointer', () => {
      const { project } = mkAncestorSandbox();
      fs.writeFileSync(path.join(project, '.git'), 'not a gitdir pointer\n');
      assert.strictEqual(detectProject(project).vcs, null);
    });

    it('detects a real repository above the fixture (HEAD + objects)', () => {
      const { parent } = mkAncestorSandbox();
      const repo = writeRepo(path.join(parent, 'repo'));
      const nested = path.join(repo, 'sub');
      fs.mkdirSync(nested);
      const info = detectProject(nested);
      assert.strictEqual(info.vcs, 'git');
      assert.strictEqual(info.root, repo);
    });

    it('detects a worktree-style .git FILE pointing at an existing directory', () => {
      const { project, parent } = mkAncestorSandbox();
      fs.mkdirSync(path.join(parent, 'gitdir-store'));
      fs.writeFileSync(path.join(project, '.git'), 'gitdir: ../gitdir-store\n');
      assert.strictEqual(detectProject(project).vcs, 'git');
    });

    describe('with a GIT_CEILING_DIRECTORIES ceiling', () => {
      beforeEach(() => {
        const { parent } = mkAncestorSandbox();
        const repo = writeRepo(path.join(parent, 'repo'));
        sandboxNested = path.join(repo, 'sub');
        fs.mkdirSync(sandboxNested);
        process.env.GIT_CEILING_DIRECTORIES = repo;
      });
      let sandboxNested;

      it('does not look at a .git in the ceiling directory or above it', () => {
        assert.strictEqual(detectProject(sandboxNested).vcs, null);
      });
    });

    it('should detect .git in an ancestor directory from a nested child', () => {
      const dir = createProject({
        '.git/HEAD': 'ref: refs/heads/main\n',
        '.git/objects/.keep': '',
        'nested/child/package.json': JSON.stringify({ name: 'nested-child' }),
      });
      const child = path.join(dir, 'nested', 'child');

      // No mocks here: real findUp must still walk up past the child and find the
      // fixture's own .git, and detectProject must report that vcs. The fixture is a
      // VALID repository marker (HEAD + objects) with an unborn branch, so the walk
      // treats it as a real repository rather than skipping a bare/partial .git.
      // Branch is not asserted — an unborn HEAD names no existing branch.
      // The reported root stays `child` because the child's own package.json marks
      // a project inside the repository (project marker overrides the VCS root).
      assert.strictEqual(findUp(child, '.git'), dir);
      const info = detectProject(child);
      assert.strictEqual(info.vcs, 'git');
      assert.strictEqual(info.type, 'node');
      assert.strictEqual(info.root, child);
    });
  });

  describe('detectProject - subdirectory', () => {
    it('should detect project from a subdirectory', () => {
      const dir = createProject({
        'package.json': JSON.stringify({ dependencies: { express: '4.0.0' } }),
        'src/index.js': '',
      });
      const subdir = path.join(dir, 'src');
      const info = detectProject(subdir);
      assert.strictEqual(info.type, 'node');
      assert.strictEqual(info.root, dir);
      assert.strictEqual(info.framework, 'express');
    });
  });

  describe('caching', () => {
    it('should cache results', () => {
      const dir = createProject({ 'package.json': '{}' });
      detectProject(dir);
      assert.strictEqual(cacheSize(), 1);

      // Second call should use cache (same result)
      const info2 = detectProject(dir);
      assert.strictEqual(info2.type, 'node');
    });

    it('should bypass cache with noCache option', () => {
      const dir = createProject({ 'package.json': '{}' });
      detectProject(dir);
      assert.strictEqual(cacheSize(), 1);

      const info2 = detectProject(dir, { noCache: true });
      assert.strictEqual(info2.type, 'node');
      // Cache was refreshed (still size 1 — same key)
      assert.strictEqual(cacheSize(), 1);
    });

    it('should clear cache', () => {
      const dir = createProject({ 'package.json': '{}' });
      detectProject(dir);
      assert.strictEqual(cacheSize(), 1);
      clearCache();
      assert.strictEqual(cacheSize(), 0);
    });
  });

  describe('CACHE_TTL_MS', () => {
    it('should be 10 minutes', () => {
      assert.strictEqual(CACHE_TTL_MS, 10 * 60 * 1000);
    });
  });

  describe('MARKERS', () => {
    it('should include key marker files', () => {
      const files = MARKERS.map(m => m.file);
      assert.ok(files.includes('package.json'));
      assert.ok(files.includes('go.mod'));
      assert.ok(files.includes('Cargo.toml'));
      assert.ok(files.includes('pyproject.toml'));
      assert.ok(files.includes('requirements.txt'));
    });
  });
});
