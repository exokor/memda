'use strict';

// The sources
// pref round-trip test — add/remove/hide/unhide via POST /api/reviews/sources, and the addRoot
// validation's 400 reason contract. One new tests-integration file per the
// test-file-count-lint headroom rule; the roots-depth and worktree-feed cases
// live in tests-integration/review-registry.test.js instead (registry-level, no HTTP needed).
// Also covers public/js/review-sources-panel.js's pure render core
// (no new test file — appended below).
//
// Boots a REAL server (tests/helpers/server-fixture.js, never ports 3456/3457) against a fresh
// mkdtemp dataDir, so ui_review_sources persists to an isolated DB, never the primary's.
//
// addRoot validation (lib/review-sources-api.js's validateReviewRoot) accepts a candidate outright once
// it's under HOME, checked BEFORE the temp-root check — this test's hermetic harness sets a
// fake $HOME under the system tmp dir (tests/env-guard.js / tools/lib-test-env.js), and the
// spawned server inherits that SAME $HOME (server-fixture.js never overrides it), so a fixture
// directory created under `os.homedir()` here is exactly what the server sees as "under home"
// too. Never touches the real $HOME, ~/.claude, or ~/.codex.

const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../tests/helpers/server-fixture');
const { testFetch } = require('../../../tools/test-http');

let DATA_DIR;
let server;
let BASE_URL;
let FIXTURE_ROOT;

before(async () => {
  DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-review-sources-http-'));
  server = await startServer({ dataDir: DATA_DIR });
  BASE_URL = server.url;
  // Under (the hermetic, fake) $HOME — see the file header comment.
  FIXTURE_ROOT = path.join(os.homedir(), 'ctm-review-sources-fixture-root');
  fs.mkdirSync(FIXTURE_ROOT, { recursive: true });
});

after(async () => {
  if (server) {
    await server.stop();
    server = null;
  }
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  if (FIXTURE_ROOT) fs.rmSync(FIXTURE_ROOT, { recursive: true, force: true });
});

async function postSources(patch) {
  const res = await testFetch(`${BASE_URL}/api/reviews/sources`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await res.json();
  return { status: res.status, data };
}

async function getTrackedProjects() {
  const res = await testFetch(`${BASE_URL}/api/reviews/tracked-projects`);
  return { status: res.status, data: await res.json() };
}

describe('POST /api/reviews/sources', () => {
  test('the scan compat shim is gone from GET /api/reviews/tracked-projects', async () => {
    const { status, data } = await getTrackedProjects();
    assert.equal(status, 200);
    assert.equal('scan' in data, false, 'the legacy `scan` compat key must be removed');
    assert.ok(data.sources, 'GET tracked-projects must still carry sources');
  });

  test('addRoot valid → 200 with roots containing it', async () => {
    const rootPath = fs.realpathSync(FIXTURE_ROOT);
    const { status, data } = await postSources({ addRoot: rootPath });
    assert.equal(status, 200, `expected 200, got ${status}: ${JSON.stringify(data)}`);
    const roots = (data.sources && data.sources.roots) || [];
    assert.ok(roots.some((r) => (r.path || r) === rootPath), `expected ${rootPath} in roots, got ${JSON.stringify(roots)}`);

    // Header contract: the header line reads "Roots: <path> (depth 2)".
    const { data: tracked } = await getTrackedProjects();
    const trackedRoots = (tracked.sources && tracked.sources.roots) || [];
    assert.ok(trackedRoots.some((r) => (r.path || r) === rootPath));

    // Clean up so later tests (and any subsequent discover() sweep) don't keep scanning it.
    await postSources({ removeRoot: rootPath });
  });

  // Names macOS's per-user temp root; the rule is "any existing tmpRoots entry", so the
  // case uses the first one this host has (/private/var/folders on macOS, /tmp on Linux, where a
  // missing /private/var/folders would correctly answer 'missing' -- a known
  // nightly-Linux host-portability caveat.
  const SYSTEM_TEMP_ROOT = ['/private/var/folders', '/tmp'].find((candidate) => fs.existsSync(candidate));
  test(`addRoot '${SYSTEM_TEMP_ROOT}' (a system temp root) returns 400 reason temp`, async () => {
    const { status, data } = await postSources({ addRoot: SYSTEM_TEMP_ROOT });
    assert.equal(status, 400);
    assert.equal(data.reason, 'temp');
  });

  test('addRoot for a missing path returns 400 reason missing', async () => {
    const { status, data } = await postSources({ addRoot: '/this/path/does/not/exist/at/all' });
    assert.equal(status, 400);
    assert.equal(data.reason, 'missing');
  });

  // HOME itself must never be accepted as a review root — it would scan the
  // whole home directory. The hermetic harness's fake $HOME can itself be a symlink (see the
  // file header comment), so realpath it the same way validateReviewRoot does internally.
  test('addRoot for HOME itself returns 400 reason home-root', async () => {
    const homeRealpath = fs.realpathSync(os.homedir());
    const { status, data } = await postSources({ addRoot: homeRealpath });
    assert.equal(status, 400);
    assert.equal(data.reason, 'home-root');
  });

  test('hide then unhide round-trips through snapshot', async () => {
    const fakePath = '/Users/example-nobody/not-a-real-repo-for-hide-test';

    const before1 = await postSources({});
    const initialHidden = (before1.data.sources && before1.data.sources.hidden) || 0;

    const hidden = await postSources({ hide: fakePath });
    assert.equal(hidden.status, 200);
    assert.equal(hidden.data.sources.hidden, initialHidden + 1);
    assert.ok((hidden.data.sources.hiddenPaths || []).includes(fakePath));

    const unhidden = await postSources({ unhide: fakePath });
    assert.equal(unhidden.status, 200);
    assert.equal(unhidden.data.sources.hidden, initialHidden);
    assert.ok(!(unhidden.data.sources.hiddenPaths || []).includes(fakePath));
  });

  test('setSources auto toggle round-trips through sources.auto', async () => {
    const off = await postSources({ auto: false });
    assert.equal(off.status, 200);
    assert.equal(off.data.sources.auto, false);

    const on = await postSources({ auto: true });
    assert.equal(on.status, 200);
    assert.equal(on.data.sources.auto, true);
  });
});

// --- public/js/review-sources-panel.js's pure render core -----------------------------
// The module is a plain requireable node module too (same UMD-ish shape as
// file-context-menu.js), so its render functions are unit-tested directly here rather than
// through a browser — no DOM, no fetch, just string-in/string-out.
describe('review-sources-panel.js pure render core', () => {
  const ReviewSourcesPanel = require('../public/js/review-sources-panel');

  test('formatSourcesLine: no roots configured omits the Roots segment', () => {
    const line = ReviewSourcesPanel.formatSourcesLine({ fromSessions: 3, roots: [] }, false);
    assert.match(line, /^Sources: 3 repos from sessions &middot; <button/);
    assert.doesNotMatch(line, /Roots:/);
  });

  test('formatSourcesLine: a configured root renders "Roots: ~/<path> (depth 2)"', () => {
    const line = ReviewSourcesPanel.formatSourcesLine({ fromSessions: 1, roots: [{ path: '/Users/example-x/ws', repos: 9 }] }, true);
    assert.match(line, /1 repo from sessions/);
    assert.match(line, /Roots: ~\/ws \(depth 2\)/);
    assert.match(line, /aria-expanded="true"/);
  });

  test('formatSourcesPanel: closed renders an empty placeholder div', () => {
    const html = ReviewSourcesPanel.formatSourcesPanel({}, false, '');
    assert.equal(html, '<div class="cr-sources-panel" id="cr-sources-panel"></div>');
  });

  test('formatSourcesPanel: open renders roots/hidden/rejected/error sections', () => {
    const html = ReviewSourcesPanel.formatSourcesPanel({
      auto: false,
      roots: [{ path: '/Users/example-x/ws', repos: 2 }],
      hiddenPaths: ['/Users/example-x/ws/hidden-repo'],
      rejected: [{ reason: 'temp', count: 4 }],
    }, true, 'boom');
    assert.match(html, /id="cr-sources-panel"/);
    assert.doesNotMatch(html, /checked>/, 'auto:false must not render the checkbox checked');
    assert.match(html, /~\/ws.*2 repos/s);
    assert.match(html, /Hidden: 1/);
    assert.match(html, /hidden-repo/);
    assert.match(html, /temp: 4/);
    assert.match(html, /cr-sources-error">boom/);
  });

  test('formatHideButton escapes the path into a data attribute', () => {
    const html = ReviewSourcesPanel.formatHideButton('/a/b"c');
    assert.match(html, /data-rsp-action="hide"/);
    assert.match(html, /data-rsp-value="\/a\/b&quot;c"/);
  });
});


// ---- folded from review-root-predicate-agreement.test.js (test-file-count ceiling: add tests to an existing file) ----
// A past code review found:
// review-root ADMISSION (lib/review-repo-admission.js, the registry's filter) and review-root
// VALIDATION (lib/review-sources-api.js `validateReviewRoot`, the POST /api/reviews/sources guard)
// used to be two independent answers to "is this a usable review root?":
//
//   * admission checked `scratchRoot`, then `tmpRoots`, BEFORE home-containment — so a tmp root that
//     CONTAINS $HOME (the hermetic harness's fake HOME lives under os.tmpdir(), and
//     `/private/var/folders` is one of defaultAdmissionEnv()'s tmpRoots on macOS) made every repo
//     under the user's own home read `temp`;
//   * validation checked home-containment FIRST — so the same path was accepted.
//
// An earlier integration test worked around the disagreement by forcing POST /api/reviews/refresh.
// There is now ONE classification (review-repo-admission.js `tmpOrScratchReason`), called by both, so
// the two cannot drift again. The rule: a tmp root that contains HOME is not scratch space and does
// not apply; `scratchRoot` still wins first.
//
// The fixture is a real (mkdtemp'd) tree, because `validateReviewRoot` is async and stats the path
// itself. $HOME is redirected for the duration and restored in after(), per the test hygiene rules.
require('node:test').describe('review-root predicate agreement', () => {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  const { admitReviewRepo, defaultAdmissionEnv, tmpOrScratchReason } = require('../lib/review-repo-admission');
  const { validateReviewRoot } = require('../lib/review-sources-api');

  const made = [];
  let savedHome = '';
  let home = '';
  let repo = '';
  let otherTmp = '';
  let junk = '';
  let scratchRoot = '';

  function mkTempDir(parent, prefix) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(parent, prefix)));
    made.push(dir);
    return dir;
  }

  /** A real directory that looks like a git toplevel to the pure admission filter. */
  function initDir(dir) {
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    return dir;
  }

  test.before(() => {
    savedHome = process.env.HOME;
    const homeRoot = mkTempDir(os.tmpdir(), 'ctm-root-predicate-home-');
    home = initDir(path.join(homeRoot, 'home'));
    process.env.HOME = home; // os.homedir() honours $HOME on POSIX — defaultAdmissionEnv() reads it
    repo = initDir(path.join(home, 'proj'));
    otherTmp = mkTempDir(os.tmpdir(), 'ctm-root-predicate-scratch-');
    junk = initDir(path.join(otherTmp, 'leaked-mkdtemp'));
    scratchRoot = initDir(path.join(home, 'scratchpad'));
  });

  test.after(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    for (const dir of made) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
    }
  });

  /** The admission env `defaultAdmissionEnv()` produces in production, plus the fs facts injected. */
  function realEnv(overrides = {}) {
    return {
      ...defaultAdmissionEnv(),
      realpath: (p) => { try { return fs.realpathSync(p); } catch { return null; } },
      gitFacts: (p) => ({ toplevel: p, gitDir: path.join(p, '.git'), commonDir: path.join(p, '.git') }),
      hidden: new Set(),
      ...overrides,
    };
  }

  const reason = (result) => (result.ok ? null : result.reason);

  // ---------------------------------------------------------------------------------------------

  test('a repo under a fake HOME that itself lives under a tmp root is ACCEPTED by both', async () => {
    const admission = admitReviewRepo(repo, realEnv());
    const validation = await validateReviewRoot(repo);
    assert.equal(admission.ok, true,
      `admission must not call the user's own home "temp": ${JSON.stringify(admission)}`);
    assert.equal(validation.ok, true, `validateReviewRoot accepts it too: ${JSON.stringify(validation)}`);
    assert.equal(admission.realpath, fs.realpathSync(repo));
  });

  test('the tmp root that CONTAINS HOME is skipped; only a tmp root outside HOME applies', () => {
    // `/private/var/folders` (a default tmpRoot) contains this fixture's HOME — it must be inert.
    const env = realEnv();
    assert.equal(env.tmpRoots.some((root) => home === root || home.startsWith(root + path.sep)), true,
      'the fixture reproduces the same shape: HOME really is nested inside a tmp root');
    assert.equal(reason(admitReviewRepo(repo, env)), null);

    // A tmp root that does NOT contain HOME still classifies its own descendants as temp.
    assert.equal(tmpOrScratchReason(junk, { home, tmpRoots: [otherTmp], scratchRoot: null }), 'temp');
  });

  test('a path under a tmp root outside HOME is temp for BOTH callers', async () => {
    const env = { home, tmpRoots: [otherTmp], scratchRoot: null };
    assert.equal(reason(admitReviewRepo(junk, realEnv(env))), 'temp');
    const validation = await validateReviewRoot(junk, env);
    assert.deepEqual(validation, { ok: false, reason: 'temp' });
  });

  test('scratchRoot wins first and reads scratch for BOTH callers', async () => {
    const env = { home, tmpRoots: [otherTmp], scratchRoot };
    assert.equal(reason(admitReviewRepo(scratchRoot, realEnv(env))), 'scratch');
    const validation = await validateReviewRoot(scratchRoot, env);
    assert.deepEqual(validation, { ok: false, reason: 'scratch' });
  });

  test('a scratch root nested INSIDE a tmp root still reads scratch, not temp', async () => {
    const nested = initDir(path.join(otherTmp, 'inner-scratch'));
    const env = { home, tmpRoots: [otherTmp], scratchRoot: otherTmp };
    assert.equal(reason(admitReviewRepo(nested, realEnv(env))), 'scratch');
    assert.deepEqual(await validateReviewRoot(nested, env), { ok: false, reason: 'scratch' });
  });

  test('validateReviewRoot keeps its own extra reasons (missing, home-root, outside-home)', async () => {
    assert.deepEqual(await validateReviewRoot(path.join(home, 'does-not-exist')), { ok: false, reason: 'missing' });
    assert.deepEqual(await validateReviewRoot(home), { ok: false, reason: 'home-root' });
    const outside = mkTempDir(os.tmpdir(), 'ctm-root-predicate-outside-');
    const validation = await validateReviewRoot(outside, { home, tmpRoots: [otherTmp], scratchRoot: null });
    assert.deepEqual(validation, { ok: false, reason: 'outside-home' });
    // …and a regular file is not a directory (still `missing`, unchanged).
    const file = path.join(home, 'a-file.txt');
    fs.writeFileSync(file, 'x');
    assert.deepEqual(await validateReviewRoot(file), { ok: false, reason: 'missing' });
  });

  test('the shared classification is reachable from the admission module alone', () => {
    // The single implementation both callers use — exported so a future drift is a test failure, not a
    // review comment.
    assert.equal(typeof tmpOrScratchReason, 'function');
    assert.equal(tmpOrScratchReason(junk, { home, tmpRoots: [otherTmp] }), 'temp');
    assert.equal(tmpOrScratchReason(repo, { home, tmpRoots: [os.tmpdir(), otherTmp] }), null);
    assert.equal(tmpOrScratchReason(repo, {}), null, 'no roots at all classifies nothing');
    assert.equal(tmpOrScratchReason(repo, { home, tmpRoots: [null, ''] }), null, 'blank roots are ignored');
  });
});
