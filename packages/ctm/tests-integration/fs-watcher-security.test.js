'use strict';
/**
 * Security tests for lib/fs-watcher.js symlink + path-traversal hardening.
 *
 * Invariants under test (the same hardening an upstream Tauri history viewer's
 * watcher commands apply: reject symlinked roots and
 * canonicalize path access):
 *   - A symlinked projects root must not start the watcher.
 *   - A symlinked project sub-directory must be skipped during scan.
 *   - A symlinked .jsonl file must not be indexed or emit file-new.
 *   - A regular project dir with regular JSONL files must work as before.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { JsonlWatcher, canonicalizeStrict, isInside } = require('../lib/fs-watcher');
const { waitFor } = require('../../../tools/wait-for.js');

let rootTmp; // parent temp dir, cleaned after tests

function makeTmpDir(prefix) {
  // Use realpath so downstream comparisons are against canonical paths —
  // macOS `/var/...` resolves to `/private/var/...`, and the watcher
  // canonicalizes its root on start(). Indexed file paths come back in
  // canonical form, so the test fixtures must match.
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe('JsonlWatcher security hardening', () => {
  before(() => {
    rootTmp = makeTmpDir('fs-watcher-sec-');
  });

  after(() => {
    try { fs.rmSync(rootTmp, { recursive: true, force: true }); } catch {}
  });

  it('canonicalizeStrict returns null for symlinked paths', () => {
    const target = makeTmpDir('canon-target-');
    const linkPath = path.join(rootTmp, 'canon-link-' + Date.now());
    fs.symlinkSync(target, linkPath);

    assert.strictEqual(canonicalizeStrict(linkPath), null,
      'symlinked path must not canonicalize');
    assert.strictEqual(canonicalizeStrict(target), fs.realpathSync(target),
      'regular dir canonicalizes to its realpath');
  });

  it('isInside correctly identifies contained paths', () => {
    assert.strictEqual(isInside('/a/b', '/a/b'), true);
    assert.strictEqual(isInside('/a/b', '/a/b/c'), true);
    assert.strictEqual(isInside('/a/b', '/a/bc'), false,
      'prefix match without separator must not count as inside');
    assert.strictEqual(isInside('/a/b', '/a'), false);
    assert.strictEqual(isInside('/a/b/', '/a/b/c'), true,
      'trailing separator on root is tolerated');
  });

  it('emits error and refuses to watch when projects root is a symlink', async () => {
    const target = makeTmpDir('projects-target-');
    const linkPath = path.join(rootTmp, 'projects-link-' + Date.now());
    fs.symlinkSync(target, linkPath);

    const w = new JsonlWatcher({ projectsDir: linkPath });
    let err = null;
    w.on('error', (e) => { err = e; });
    w.start();
    await w._initialScanPromise;
    // error is emitted synchronously inside start()
    assert.ok(err, 'error should have been emitted');
    assert.match(err.message, /refusing to watch/, 'error mentions refusal');
    assert.match(err.message, /symlink (?:or cannot be canonicalized|to canonical target)/, 'error explains why');
    w.stop();
  });

  it('silently noops when projects root does not exist', async () => {
    const bogus = path.join(rootTmp, 'does-not-exist-' + Date.now());
    const w = new JsonlWatcher({ projectsDir: bogus });
    let err = null;
    w.on('error', (e) => { err = e; });
    w.start();
    await w._initialScanPromise;
    assert.strictEqual(err, null, 'missing dir is not an error (user may not use Claude Code yet)');
    w.stop();
  });

  it('skips symlinked project sub-directories during scan', async () => {
    const projectsDir = makeTmpDir('projects-root-');
    // Real project: regular dir with a regular JSONL
    const realProject = path.join(projectsDir, 'real-project');
    fs.mkdirSync(realProject);
    const realFile = path.join(realProject, 'session-1.jsonl');
    fs.writeFileSync(realFile, '{"type":"user"}\n');

    // Malicious: a symlink at the project-dir level pointing elsewhere
    const evilTarget = makeTmpDir('evil-target-');
    fs.writeFileSync(path.join(evilTarget, 'leaked-data.jsonl'), '{"evil":true}\n');
    fs.symlinkSync(evilTarget, path.join(projectsDir, 'symlinked-project'));

    const w = new JsonlWatcher({ projectsDir });
    w.start();
    await w._initialScanPromise;
    // The watcher doesn't block on initial scan; give it a tick.
    await new Promise(r => setImmediate(r));

    const known = w.getKnownFiles();
    const keys = [...known.keys()];
    assert.ok(keys.includes(realFile), 'regular project file must be indexed');
    assert.ok(!keys.some(k => k.includes('symlinked-project')),
      'no file from symlinked project dir may be indexed');
    assert.ok(!keys.some(k => k.includes('leaked-data')),
      'file inside the symlink target must not appear under its real path either');

    w.stop();
  });

  it('skips symlinked JSONL files inside a real project dir', async (t) => {
    const projectsDir = makeTmpDir('projects-root-');
    const project = path.join(projectsDir, 'p1');
    fs.mkdirSync(project);

    // Real JSONL — should be indexed
    const realFile = path.join(project, 'real.jsonl');
    fs.writeFileSync(realFile, '{"type":"user"}\n');

    // Malicious JSONL symlink pointing to /etc/passwd-equivalent
    const leakTarget = path.join(rootTmp, 'sensitive-' + Date.now() + '.jsonl');
    fs.writeFileSync(leakTarget, '{"secret":"don\'t index me"}\n');
    fs.symlinkSync(leakTarget, path.join(project, 'sneaky.jsonl'));

    const w = new JsonlWatcher({ projectsDir });
    t.after(() => w.stop());
    w.start();
    // The initial promise covers one scan slice, not its budgeted continuations.
    // Wait for the real file and the completed walk before checking the symlink's absence.
    await waitFor(() => w.getKnownFiles().has(realFile)
      && w._scanTickInFlight === false && w._scanContinuationGen === null,
    { label: 'regular file indexed and security fixture scan completed' });

    const known = w.getKnownFiles();
    const keys = [...known.keys()];
    assert.ok(keys.includes(realFile), 'regular .jsonl indexed');
    assert.ok(!keys.some(k => k.endsWith('sneaky.jsonl')),
      'symlinked .jsonl must not be indexed');

  });

  it('emits file-new for a regular JSONL and ignores a symlinked sibling', async () => {
    const projectsDir = makeTmpDir('projects-root-');
    const project = path.join(projectsDir, 'p2');
    fs.mkdirSync(project);

    const w = new JsonlWatcher({ projectsDir });
    const newEvents = [];
    w.on('file-new', (evt) => newEvents.push(evt));
    w.start();
    // The watcher's attach walk is part of the awaited initial tick, and a root it had not watched yet is
    // picked up by the 1 s rescan tick; the file-new poll below is the causal wait either way, so no
    // "give it a tick to register" delay is needed.
    await w._initialScanPromise;

    // Create a real .jsonl — should fire file-new
    const realFile = path.join(project, 'new-real.jsonl');
    fs.writeFileSync(realFile, '{"type":"user"}\n');

    // Create a symlinked .jsonl — should NOT fire file-new
    const leakTarget = path.join(rootTmp, 'leak2-' + Date.now() + '.jsonl');
    fs.writeFileSync(leakTarget, '{"evil":true}\n');
    fs.symlinkSync(leakTarget, path.join(project, 'new-sneaky.jsonl'));

    // Wait for debounce + emit (tools/wait-for.js: the tier hang guard is the only deadline).
    await waitFor(() => newEvents.some(e => e.filePath === realFile), { label: 'file-new for the regular JSONL' });

    const realEvents = newEvents.filter(e => e.filePath === realFile);
    const sneakyEvents = newEvents.filter(e => e.filePath.endsWith('new-sneaky.jsonl'));
    assert.ok(realEvents.length >= 1, 'regular file emits file-new');
    assert.strictEqual(sneakyEvents.length, 0, 'symlinked file never emits file-new');

    w.stop();
  });
});
