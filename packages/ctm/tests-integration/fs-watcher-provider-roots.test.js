'use strict';
/**
 * Phase 2 (near-realtime import): multi-root JsonlWatcher.
 *
 * The watcher historically covered ONLY ~/.claude/projects, so Codex rollouts
 * (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl) and Memda transcripts (flat
 * sessions dir) had no file events — their durable import rode the 8s poll and
 * their live tail the 60s stream-reconciliation. These tests pin the extension:
 *   - extraRoots with 'dated' (codex) and 'flat' (memda) layouts
 *   - provider-tagged events with per-root sessionId extraction
 *   - dated roots watch only the newest maxLeafDirs day dirs (fd bound)
 *   - new day dirs are picked up by the periodic scan
 *   - security invariants (symlink refusal) hold per root
 *   - back-compat: claude-only construction behaves exactly as before
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { JsonlWatcher } = require('../lib/fs-watcher');
const { waitFor } = require('../../../tools/wait-for');
// The root-dir watch tests below read a
// real fs.watch/FSEvents delivery, so a degraded host must skip them (the gate turns the
// skip into rc 3 INCONCLUSIVE), never report a host fault as an ordinary red test.
const { requireHostFsEvents, whileHostFsEvents } = require('../../../tools/host-precondition');

let rootTmp;
const watchers = [];

function makeTmpDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// rollout-<date>-<uuid>.jsonl — same shape session-history's
// CODEX_ROLLOUT_BASENAME_RE matches; the test extractor just pulls the uuid.
const ROLLOUT_UUID_RE = /rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
function testCodexIdFromPath(filePath) {
  const m = path.basename(filePath).match(ROLLOUT_UUID_RE);
  return m ? m[1].toLowerCase() : '';
}

function mkCodexRoot(base, days) {
  const root = path.join(base, 'codex-sessions');
  for (const day of days) fs.mkdirSync(path.join(root, day), { recursive: true });
  return root;
}

function track(w) { watchers.push(w); return w; }


describe('JsonlWatcher multi-root (codex/memda) support', () => {
  before(() => { rootTmp = makeTmpDir('fs-watcher-roots-'); });
  after(() => {
    for (const w of watchers.splice(0)) { try { w.stop(); } catch {} }
    try { fs.rmSync(rootTmp, { recursive: true, force: true }); } catch {}
  });

  it('flat root (memda): file change emits provider-tagged event with basename sessionId', async (t) => {
    const memdaDir = path.join(rootTmp, 'memda-flat');
    fs.mkdirSync(memdaDir, { recursive: true });
    const claudeDir = path.join(rootTmp, 'claude-projects-flatcase');
    fs.mkdirSync(claudeDir, { recursive: true });

    const w = track(new JsonlWatcher({
      projectsDir: claudeDir,
      extraRoots: [{ name: 'memda', dir: memdaDir, layout: 'flat' }],
    }));
    const events = [];
    w.on('file-new', (e) => events.push({ type: 'new', ...e }));
    w.on('file-change', (e) => events.push({ type: 'change', ...e }));
    w.start();
    await w._initialScanPromise;

    const file = path.join(memdaDir, 'memda-abc123.jsonl');
    fs.writeFileSync(file, '{"role":"user"}\n');
    // These two waits read a REAL fs.watch/FSEvents delivery: a miss on a degraded host
    // (fseventsd event-table overflow) re-probes the host and skips as INCONCLUSIVE instead of
    // reporting the host fault as a red test -- the same contract as the root-dir watches below.
    if (!(await whileHostFsEvents(t, () => waitFor(() => events.some((e) => e.type === 'new' && e.filePath === file), {
      label: 'memda file-new event',
    })))) return;
    const evt = events.find((e) => e.type === 'new' && e.filePath === file);
    assert.strictEqual(evt.provider, 'memda');
    assert.strictEqual(evt.sessionId, 'memda-abc123');

    fs.appendFileSync(file, '{"role":"assistant"}\n');
    if (!(await whileHostFsEvents(t, () => waitFor(() => events.some((e) => e.type === 'change' && e.filePath === file), {
      label: 'memda file-change event',
    })))) return;
    const chg = events.find((e) => e.type === 'change' && e.filePath === file);
    assert.strictEqual(chg.provider, 'memda');
    assert.strictEqual(chg.sessionId, 'memda-abc123');
  });

  it('dated root (codex): watches newest maxLeafDirs day dirs and extracts the rollout uuid', async () => {
    const base = path.join(rootTmp, 'codex-case');
    fs.mkdirSync(base, { recursive: true });
    const codexRoot = mkCodexRoot(base, ['2026/06/30', '2026/07/01', '2026/07/02']);
    const claudeDir = path.join(base, 'claude-projects');
    fs.mkdirSync(claudeDir, { recursive: true });

    const w = track(new JsonlWatcher({
      projectsDir: claudeDir,
      extraRoots: [{
        name: 'codex', dir: codexRoot, layout: 'dated', maxLeafDirs: 2,
        sessionIdFromPath: testCodexIdFromPath,
      }],
    }));
    const events = [];
    w.on('file-new', (e) => events.push({ type: 'new', ...e }));
    w.on('file-change', (e) => events.push({ type: 'change', ...e }));
    w.start();
    await w._initialScanPromise;

    // Only the newest 2 day dirs are watched (fd bound).
    const watched = w.watchedDirsSnapshot();
    const codexWatched = watched.filter((d) => d.startsWith(codexRoot));
    assert.deepStrictEqual(
      codexWatched.sort(),
      [path.join(codexRoot, '2026/07/01'), path.join(codexRoot, '2026/07/02')].sort(),
      `expected newest 2 day dirs, got ${JSON.stringify(codexWatched)}`,
    );

    const uuid = '5e552cf5-5e55-7d24-82e6-2156b0b9a399';
    const file = path.join(codexRoot, '2026/07/02', `rollout-2026-07-02T12-00-00-${uuid}.jsonl`);
    fs.writeFileSync(file, '{"type":"session_meta"}\n');
    await waitFor(() => events.some((e) => e.type === 'new' && e.filePath === file), { label: 'codex file-new event' });
    const evt = events.find((e) => e.type === 'new' && e.filePath === file);
    assert.strictEqual(evt.provider, 'codex');
    assert.strictEqual(evt.sessionId, uuid);

    fs.appendFileSync(file, '{"type":"event_msg"}\n');
    await waitFor(() => events.some((e) => e.type === 'change' && e.filePath === file), { label: 'codex file-change event' });
    assert.strictEqual(events.find((e) => e.type === 'change' && e.filePath === file).provider, 'codex');
  });

  it('dated root: a new day dir is attached by the periodic scan (rollover)', async () => {
    const base = path.join(rootTmp, 'codex-rollover');
    fs.mkdirSync(base, { recursive: true });
    const codexRoot = mkCodexRoot(base, ['2026/07/01']);
    const claudeDir = path.join(base, 'claude-projects');
    fs.mkdirSync(claudeDir, { recursive: true });

    const w = track(new JsonlWatcher({
      projectsDir: claudeDir,
      extraRoots: [{
        name: 'codex', dir: codexRoot, layout: 'dated', maxLeafDirs: 3,
        sessionIdFromPath: testCodexIdFromPath,
      }],
    }));
    const events = [];
    w.on('file-new', (e) => events.push(e));
    w.start();
    await w._initialScanPromise;

    // Day rollover: new dir appears after start.
    const newDay = path.join(codexRoot, '2026/07/02');
    fs.mkdirSync(newDay, { recursive: true });
    await w._scanAndWatch(); // what the 60s timer runs

    assert.ok(w.watchedDirsSnapshot().includes(newDay), 'new day dir attached by scan');

    const uuid = '5e552261-5e55-7d91-8423-290e97b28649';
    const file = path.join(newDay, `rollout-2026-07-02T18-00-00-${uuid}.jsonl`);
    fs.writeFileSync(file, '{"type":"session_meta"}\n');
    await waitFor(() => events.some((e) => e.filePath === file && e.provider === 'codex'), { label: 'codex event from rolled-over day dir' });
  });

  it('a file with no extractable sessionId is ignored (no event, no crash)', async () => {
    const base = path.join(rootTmp, 'codex-badname');
    fs.mkdirSync(base, { recursive: true });
    const codexRoot = mkCodexRoot(base, ['2026/07/02']);
    const claudeDir = path.join(base, 'claude-projects');
    fs.mkdirSync(claudeDir, { recursive: true });

    const w = track(new JsonlWatcher({
      projectsDir: claudeDir,
      extraRoots: [{
        name: 'codex', dir: codexRoot, layout: 'dated',
        sessionIdFromPath: testCodexIdFromPath,
      }],
    }));
    const events = [];
    w.on('file-new', (e) => events.push(e));
    w.start();
    await w._initialScanPromise;

    const good = path.join(codexRoot, '2026/07/02', 'rollout-2026-07-02T12-00-00-5e552cf5-5e55-7d24-82e6-2156b0b9a399.jsonl');
    const bad = path.join(codexRoot, '2026/07/02', 'not-a-rollout.jsonl');
    fs.writeFileSync(bad, '{}\n');
    fs.writeFileSync(good, '{}\n');
    await waitFor(() => events.some((e) => e.filePath === good), { label: 'event for the extractable rollout file' });
    assert.ok(!events.some((e) => e.filePath === bad), 'unextractable filename emits nothing');
  });

  it('symlinked extra root is refused (security invariant holds per root)', async () => {
    const base = path.join(rootTmp, 'symlink-case');
    fs.mkdirSync(base, { recursive: true });
    const realMemda = path.join(base, 'real-memda');
    fs.mkdirSync(realMemda, { recursive: true });
    const linkMemda = path.join(base, 'link-memda');
    fs.symlinkSync(realMemda, linkMemda);
    const claudeDir = path.join(base, 'claude-projects');
    fs.mkdirSync(claudeDir, { recursive: true });

    const errors = [];
    const w = track(new JsonlWatcher({
      projectsDir: claudeDir,
      extraRoots: [{ name: 'memda', dir: linkMemda, layout: 'flat' }],
    }));
    w.on('error', (e) => errors.push(e));
    const events = [];
    w.on('file-new', (e) => events.push(e));
    w.start();
    await w._initialScanPromise;

    assert.ok(errors.some((e) => /symlink/i.test(e.message)), 'symlinked root surfaces an error');
    fs.writeFileSync(path.join(realMemda, 's1.jsonl'), '{}\n');
    // Absence proof via a causal barrier, not a real window: every file event comes from
    // a watched dir (fs.watch or the rescan of _watchedDirs). The refused root contributes no
    // watched dir, and one full scan of every watched dir has completed after the write.
    const refusedDirs = [realMemda, linkMemda];
    for (const rec of w._watchedDirs.values()) {
      assert.ok(!refusedDirs.some((dir) => rec.dir === dir || rec.dir.startsWith(dir + path.sep)),
        `refused root must not be watched: ${rec.dir}`);
    }
    for (const [watchKey, rec] of Array.from(w._watchedDirs)) await w._scanWatchedDir(watchKey, rec);
    assert.strictEqual(events.length, 0, 'no events from the refused root');
  });

  it('attaches an explicitly enrolled symlinked Codex root and reports canonical health', async () => {
    const base = path.join(rootTmp, 'codex-symlink-enrollment');
    const realCodexSessions = mkCodexRoot(base, ['2026/07/02']);
    const linkedCodexSessions = path.join(base, 'linked-codex-sessions');
    fs.symlinkSync(realCodexSessions, linkedCodexSessions);
    const claudeDir = path.join(base, 'claude-projects');
    fs.mkdirSync(claudeDir, { recursive: true });

    const w = track(new JsonlWatcher({
      projectsDir: claudeDir,
      extraRoots: [{
        name: 'codex', dir: linkedCodexSessions, layout: 'dated',
        enrolled: true, allowRootSymlink: true,
        sessionIdFromPath: testCodexIdFromPath,
      }],
    }));
    const errors = [];
    const events = [];
    w.on('error', (error) => errors.push(error));
    w.on('file-new', (event) => events.push(event));
    w.start();
    await w._initialScanPromise;

    assert.equal(errors.length, 0, 'an enrolled relocation is accepted');
    assert.ok(w.watchedDirsSnapshot().some((dir) => dir.startsWith(realCodexSessions)));
    const health = w.rootHealthSnapshot().find((root) => root.name === 'codex');
    assert.equal(health.configuredPath, linkedCodexSessions);
    assert.equal(health.canonicalPath, fs.realpathSync(realCodexSessions));
    assert.equal(health.validationStatus, 'attached');
    assert.ok(health.dev > 0 && health.ino > 0);

    const uuid = '5e556556-5e55-7fd5-80ca-08c9ae88227c';
    const file = path.join(realCodexSessions, '2026/07/02', `rollout-2026-07-02T20-00-00-${uuid}.jsonl`);
    fs.writeFileSync(file, '{}\n');
    await waitFor(() => events.some((event) => event.sessionId === uuid), { label: 'event from the enrolled symlinked codex root' });
    assert.ok(w.rootHealthSnapshot().find((root) => root.name === 'codex').lastEventAt > 0);
  });

  it('reattaches an enrolled root when the configured symlink target changes', async () => {
    const base = path.join(rootTmp, 'codex-symlink-retarget');
    const first = mkCodexRoot(path.join(base, 'first'), ['2026/07/01']);
    const second = mkCodexRoot(path.join(base, 'second'), ['2026/07/02']);
    const linked = path.join(base, 'sessions');
    fs.mkdirSync(base, { recursive: true });
    fs.symlinkSync(first, linked);
    const claudeDir = path.join(base, 'claude-projects');
    fs.mkdirSync(claudeDir, { recursive: true });

    const w = track(new JsonlWatcher({
      projectsDir: claudeDir,
      extraRoots: [{ name: 'codex', dir: linked, layout: 'dated', enrolled: true, allowRootSymlink: true }],
    }));
    w.start();
    await w._initialScanPromise;
    assert.ok(w.watchedDirsSnapshot().some((dir) => dir.startsWith(first)));

    fs.unlinkSync(linked);
    fs.symlinkSync(second, linked);
    await w._scanAndWatch(); // what the 60s timer runs

    assert.ok(!w.watchedDirsSnapshot().some((dir) => dir.startsWith(first)), 'old inode watchers are detached');
    assert.ok(w.watchedDirsSnapshot().some((dir) => dir.startsWith(second)), 'new target is attached');
    assert.equal(w.rootHealthSnapshot().find((root) => root.name === 'codex').canonicalPath, fs.realpathSync(second));
  });

  it('missing extra root noops silently (codex not installed)', async () => {
    const base = path.join(rootTmp, 'missing-root');
    fs.mkdirSync(base, { recursive: true });
    const claudeDir = path.join(base, 'claude-projects');
    fs.mkdirSync(claudeDir, { recursive: true });

    const errors = [];
    const w = track(new JsonlWatcher({
      projectsDir: claudeDir,
      extraRoots: [{ name: 'codex', dir: path.join(base, 'nope'), layout: 'dated' }],
    }));
    w.on('error', (e) => errors.push(e));
    w.start();
    await w._initialScanPromise;
    assert.strictEqual(errors.length, 0);
  });

  it('ensureDir flat root (dsh): the initial scan creates the missing dir, so the first file gets a live event', async () => {
    const base = path.join(rootTmp, 'ensure-dir-root');
    const claudeDir = path.join(base, 'claude-projects');
    fs.mkdirSync(claudeDir, { recursive: true });
    const dshDir = path.join(base, 'dsh-transcripts');

    const w = track(new JsonlWatcher({
      projectsDir: claudeDir,
      extraRoots: [{ name: 'dsh', dir: dshDir, layout: 'flat', projectEntry: 'dsh', ensureDir: true }],
    }));
    const events = [];
    w.on('file-new', (e) => events.push(e));
    w.start();
    await w._initialScanPromise;
    assert.ok(fs.existsSync(dshDir), 'the initial scan tick created the ensureDir root');
    assert.ok(w.watchedDirsSnapshot().includes(dshDir), 'the created root is attached without waiting for the 60 s scan');

    const file = path.join(dshDir, '5e55e061-5e55-4b87-8899-a679ba61d81d.jsonl');
    fs.writeFileSync(file, '{"type":"user"}\n');
    await waitFor(() => events.some((e) => e.filePath === file), { label: 'dsh file-new event' });
    assert.strictEqual(events.find((e) => e.filePath === file).provider, 'dsh');
  });

  it('back-compat: claude-only construction emits provider "claude" and watches project subdirs', async () => {
    const base = path.join(rootTmp, 'claude-compat');
    const claudeDir = path.join(base, 'projects');
    const proj = path.join(claudeDir, '-tmp-proj');
    fs.mkdirSync(proj, { recursive: true });

    const w = track(new JsonlWatcher({ projectsDir: claudeDir }));
    const events = [];
    w.on('file-new', (e) => events.push(e));
    w.start();
    await w._initialScanPromise;

    const file = path.join(proj, 'aaaa1111-2222-3333-4444-555566667777.jsonl');
    fs.writeFileSync(file, '{}\n');
    await waitFor(() => events.some((e) => e.filePath === file), { label: 'claude file event' });
    const evt = events.find((e) => e.filePath === file);
    assert.strictEqual(evt.provider, 'claude');
    assert.strictEqual(evt.sessionId, 'aaaa1111-2222-3333-4444-555566667777');
    assert.strictEqual(evt.projectEntry, '-tmp-proj');
  });

  it('a root dir created AFTER start() attaches on the next periodic scan (late canonicalization)', async () => {
    // Real-world case: dev.sh / a fresh install creates the memda sessions dir
    // (or ~/.codex) only after CTM boots — the root must attach when it appears,
    // not stay dead until the next restart.
    const base = path.join(rootTmp, 'late-root');
    fs.mkdirSync(base, { recursive: true });
    const claudeDir = path.join(base, 'claude-projects');
    fs.mkdirSync(claudeDir, { recursive: true });
    const lateMemda = path.join(base, 'late-memda'); // does NOT exist yet

    const w = track(new JsonlWatcher({
      projectsDir: claudeDir,
      extraRoots: [{ name: 'memda', dir: lateMemda, layout: 'flat' }],
    }));
    const events = [];
    w.on('file-new', (e) => events.push(e));
    w.start();
    await w._initialScanPromise;
    assert.ok(!w.watchedDirsSnapshot().some((d) => d.includes('late-memda')), 'not attached before dir exists');

    fs.mkdirSync(lateMemda, { recursive: true });
    await w._scanAndWatch(); // what the 60s timer runs
    assert.ok(w.watchedDirsSnapshot().some((d) => d.includes('late-memda')), 'attached once the dir appears');

    const file = path.join(lateMemda, 'late-session.jsonl');
    fs.writeFileSync(file, '{}\n');
    await waitFor(() => events.some((e) => e.filePath === file && e.provider === 'memda'), { label: 'memda event from the late-created root' });
  });

  it('rescan safety net covers extra roots (event flows even without fs.watch)', async () => {
    const base = path.join(rootTmp, 'rescan-case');
    fs.mkdirSync(base, { recursive: true });
    const memdaDir = path.join(base, 'memda');
    fs.mkdirSync(memdaDir, { recursive: true });
    const claudeDir = path.join(base, 'claude-projects');
    fs.mkdirSync(claudeDir, { recursive: true });

    const w = track(new JsonlWatcher({
      projectsDir: claudeDir,
      extraRoots: [{ name: 'memda', dir: memdaDir, layout: 'flat' }],
    }));
    const events = [];
    w.on('file-new', (e) => events.push(e));
    w.start();
    await w._initialScanPromise;
    // Bypass fs.watch: write the file, then drive the rescan path directly.
    const file = path.join(memdaDir, 'w-rescan.jsonl');
    fs.writeFileSync(file, '{}\n');
    await waitFor(async () => {
      await w._rescanWatchedDirs();
      return events.some((e) => e.filePath === file && e.provider === 'memda');
    }, { label: 'memda event from a driven rescan' });
    assert.ok(events.some((e) => e.filePath === file && e.provider === 'memda'));
  });
});

/**
 * The watcher watched each *project* dir but never a provider ROOT, so a
 * brand-new project dir (a fresh worktree) stayed unreadable until the 60 s scan. These
 * tests pin the root-dir watch added per canonical root, and the 60 s scan as its backstop.
 */
describe('JsonlWatcher root-dir watch (new project dirs attach in seconds)', () => {
  before(() => { rootTmp = makeTmpDir('fs-watcher-rootwatch-'); });
  after(() => {
    for (const w of watchers.splice(0)) { try { w.stop(); } catch {} }
    try { fs.rmSync(rootTmp, { recursive: true, force: true }); } catch {}
  });

  // fs.watch on macOS is FSEvents — one stream per process, restarted whenever a watcher is
  // added or removed — and a directory created in the ~20 ms after a restart is DROPPED
  // (probing this window: drops at a 0 ms delay, clean at >= 20 ms). The 60 s scan is the
  // production backstop for that window, so a *timing* test has to establish a live stream first.
  //
  // The probe is a FILE written directly under the root. `handleChild` only ever attaches a
  // non-symlink DIRECTORY, so the probe adds no fs.watch — unlike the earlier probe-directory
  // barrier, whose probe was itself attached and so restarted the very stream it was proving.
  // Liveness is read off the root watch's own `events` counter (bumped for every raw callback,
  // before any filtering); each poll writes a fresh probe, so one that lands inside the restart
  // window is simply followed by the next — no fixed sleep, no timer of our own, no extra watcher.
  async function awaitRootWatchLive(w, rootDir) {
    const before = w._rootWatch.events;
    let probes = 0;
    await waitFor(() => {
      // A bounded probe count keeps a genuinely dead root watch from writing files for the whole
      // hang guard: this throws out of the predicate, which waitFor propagates immediately.
      if (probes > 100) throw new Error(`root watch delivered no event for ${probes} probe files under ${rootDir}`);
      fs.writeFileSync(path.join(rootDir, `root-watch-probe-${process.pid}-${probes++}`), '');
      return w._rootWatch.events > before;
    }, { label: 'root watch delivered a probe-file event (FSEvents stream is live)' });
  }

  it('a brand-new project dir + its first file are reported through the root watch (scan disabled)', async (t) => {
    if (!(await requireHostFsEvents(t))) return;
    const base = path.join(rootTmp, 'ac1a');
    const claudeDir = path.join(base, 'projects');
    fs.mkdirSync(path.join(claudeDir, '-existing-proj'), { recursive: true });

    const w = track(new JsonlWatcher({ projectsDir: claudeDir }));
    const events = [];
    w.on('file-new', (e) => events.push(e));
    w.start();
    await w._initialScanPromise;
    // A miss on these real deliveries re-probes the host: degraded mid-test -> INCONCLUSIVE.
    if (!(await whileHostFsEvents(t, () => awaitRootWatchLive(w, claudeDir)))) return;
    // Causal proof, not a latency bound: with the periodic scan disabled on THIS watcher, the root
    // watch is the only path that can attach a brand-new dir (the 60 s scan was the old one).
    w._scanAndWatch = () => {};

    // A new worktree appears, then its first session log — exactly the miss.
    const newProj = path.join(claudeDir, '-Users-example-ws-tools--claude-worktrees-opencode');
    const file = path.join(newProj, '5e55d7a2-5e55-21e0-30ba-ae4c8099e12e.jsonl');
    fs.mkdirSync(newProj, { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');

    if (!(await whileHostFsEvents(t, () => waitFor(() => events.some((e) => e.filePath === file), {
      label: 'file-new for a session in a brand-new project dir (root watch)',
    })))) return;
    const evt = events.find((e) => e.filePath === file);
    assert.strictEqual(evt.provider, 'claude');
    assert.strictEqual(evt.projectEntry, '-Users-example-ws-tools--claude-worktrees-opencode');
    assert.strictEqual(evt.sessionId, '5e55d7a2-5e55-21e0-30ba-ae4c8099e12e');
    assert.ok(w.watchedDirsSnapshot().includes(newProj), 'the new project dir is attached');
  });

  it('a dir created while the root watcher is closed/errored is still attached by the scan backstop', async () => {
    const base = path.join(rootTmp, 'ac1b');
    const claudeDir = path.join(base, 'projects');
    fs.mkdirSync(path.join(claudeDir, '-existing'), { recursive: true });

    const w = track(new JsonlWatcher({ projectsDir: claudeDir }));
    w.on('error', () => {});
    w.start();
    await w._initialScanPromise;

    const claudeRoot = w._roots.find((r) => r.name === 'claude');
    const rootWatcher = w._rootWatch.handles.get(claudeRoot);
    assert.ok(rootWatcher, 'the canonical projects root has a root watcher');
    // Put the root watcher in the state its 'error' handler leaves behind: closed, entry
    // dropped, reattach pending. (Driven directly so the assertion needs no sleep.)
    rootWatcher.close();
    w._rootWatch.handles.delete(claudeRoot);

    const lateProj = path.join(claudeDir, '-created-while-root-watch-down');
    fs.mkdirSync(lateProj, { recursive: true });
    await w._scanAndWatch(); // the unchanged 60 s backstop, run once
    assert.ok(w.watchedDirsSnapshot().includes(lateProj), 'the scan backstop attaches it');

    // stop() closes and drops the root watchers too (same closeHandles contract as the
    // per-dir watchers), so no root handle outlives the watcher.
    w.stop();
    assert.strictEqual(w._rootWatch.handles.size, 0, 'stop() drops every root watcher');
  });

  it('a symlinked child dir pointing outside the root is not attached by the root-watch path', async () => {
    const base = path.join(rootTmp, 'ac1c');
    const claudeDir = path.join(base, 'projects');
    fs.mkdirSync(claudeDir, { recursive: true });
    const outside = path.join(base, 'outside');
    fs.mkdirSync(path.join(outside, 'escaped-proj'), { recursive: true });

    const w = track(new JsonlWatcher({ projectsDir: claudeDir }));
    w.on('error', () => {});
    w.start();
    await w._initialScanPromise;

    const claudeRoot = w._roots.find((r) => r.name === 'claude');
    const link = path.join(claudeDir, 'linked-proj');
    fs.symlinkSync(path.join(outside, 'escaped-proj'), link);

    // Drive the root-watch path directly: the fs.watch callback is async, so an
    // "absence" claim needs a causal barrier (the call), not a sleep.
    await w._rootWatch.handleChild(claudeRoot, 'linked-proj');
    assert.ok(!w.watchedDirsSnapshot().includes(link), 'a symlinked child is never attached');
    // …and the pre-existing containment rule still holds across a full scan.
    await w._scanAndWatch();
    assert.ok(!w.watchedDirsSnapshot().includes(link), 'still unattached after a scan');
  });

  it('dated layout: a brand-new year/day dir under a Codex root attaches in < 2000 ms', async (t) => {
    if (!(await requireHostFsEvents(t))) return;
    const base = path.join(rootTmp, 'dated-rootwatch');
    fs.mkdirSync(base, { recursive: true });
    const codexRoot = mkCodexRoot(base, ['2026/07/02']);
    const claudeDir = path.join(base, 'claude-projects');
    fs.mkdirSync(claudeDir, { recursive: true });

    const w = track(new JsonlWatcher({
      projectsDir: claudeDir,
      extraRoots: [{
        name: 'codex', dir: codexRoot, layout: 'dated', maxLeafDirs: 3,
        sessionIdFromPath: testCodexIdFromPath,
      }],
    }));
    const events = [];
    w.on('file-new', (e) => events.push(e));
    w.start();
    await w._initialScanPromise;
    if (!(await whileHostFsEvents(t, () => awaitRootWatchLive(w, codexRoot)))) return;
    // Causal proof, not a latency bound: with the periodic scan disabled on THIS watcher, the root
    // watch is the only path that can attach a brand-new dir (the 60 s scan was the old one).
    w._scanAndWatch = () => {};

    // The root watcher only sees the top segment (2099); the leaf day dir under it is
    // found by the dated step the same tick re-runs.
    const uuid = '5e555fce-5e55-7794-8eb3-352bbb499f1f';
    const day = path.join(codexRoot, '2099/01/05');
    const file = path.join(day, `rollout-2099-01-05T09-00-00-${uuid}.jsonl`);
    fs.mkdirSync(day, { recursive: true });
    fs.writeFileSync(file, '{"type":"session_meta"}\n');

    if (!(await whileHostFsEvents(t, () => waitFor(() => events.some((e) => e.filePath === file), {
      label: 'codex file-new from a brand-new year/day dir (root watch)',
    })))) return;
    assert.strictEqual(events.find((e) => e.filePath === file).provider, 'codex');
    assert.strictEqual(events.find((e) => e.filePath === file).sessionId, uuid);
  });
});

/**
 * The root-watch attach gave the per-dir attach path a SECOND concurrent caller, so
 * `_ensureWatchedDirAsyncSteps`'s `_watchers.has(watchKey)` guard — checked before its first
 * `await` — could be passed by two attaches for the same brand-new dir, each creating an
 * fs.watch (one leaked OS handle; the map keeps only the last). The fix reserves the watchKey
 * synchronously (`_attaching`) before the first yield and releases it in a `finally`.
 */
describe('JsonlWatcher concurrent attach (one fs.watch per new dir)', () => {
  before(() => { rootTmp = makeTmpDir('fs-watcher-attach-race-'); });
  after(() => {
    for (const w of watchers.splice(0)) { try { w.stop(); } catch {} }
    try { fs.rmSync(rootTmp, { recursive: true, force: true }); } catch {}
  });

  it('two concurrent attaches for one new dir create exactly one fs.watch handle', async () => {
    const base = path.join(rootTmp, 'race');
    const claudeDir = path.join(base, 'projects');
    fs.mkdirSync(path.join(claudeDir, '-existing'), { recursive: true });

    // Count OS handles per directory through the injected watch seam: the attach walk awaits a
    // readdir before it reaches watch(), so two callers started in the same tick both get past
    // an un-reserved guard. A real fs.watch keeps the handle semantics.
    const created = new Map();
    const countingWatch = (dir, options, listener) => {
      created.set(dir, (created.get(dir) || 0) + 1);
      return fs.watch(dir, options, listener);
    };
    const w = track(new JsonlWatcher({ projectsDir: claudeDir, watch: countingWatch }));
    w.on('error', () => {});
    w.start();
    await w._initialScanPromise;

    const root = w._roots.find((r) => r.name === 'claude');
    const newProj = path.join(claudeDir, '-raced-proj');
    fs.mkdirSync(newProj, { recursive: true });
    const watchKey = '-raced-proj';

    await Promise.all([
      w._ensureWatchedDirAsync(root, newProj, watchKey, watchKey),
      w._ensureWatchedDirAsync(root, newProj, watchKey, watchKey),
    ]);

    assert.strictEqual(created.get(newProj), 1, `exactly one fs.watch for the raced dir (got ${created.get(newProj)})`);
    assert.ok(w._watchers.has(watchKey), 'the raced dir is attached');
    assert.ok(w.watchedDirsSnapshot().includes(newProj), 'the raced dir is in the watched set');
    assert.strictEqual(w._attaching.size, 0, 'no attach reservation outlives its attach');
  });
});
