'use strict';

// @test-inputs: ../lib/api/*.js ../lib/api-router.js ../../../tools/generate-route-golden.js ../lib/create-intent-lease.js ../lib/auth-rules/init/*.js

// The GET-writer census.
//
// A header check cannot stop a GET (an <img> or a navigation from a `Referrer-Policy: no-referrer`
// page carries no Origin/Referer, and SameSite=Lax cookies ride a top-level navigation), so the
// only durable rule is "a GET handler does not write". This file is the ratchet for that rule:
//
//   1. GET_WRITERS_REVIEWED is the reviewed, closed list of GET routes that DO write something. Each
//      entry carries its reason with file:line. The test fails on a STALE entry (a route that is no
//      longer a live GET route), so the list cannot rot.
//   2. UNGUARDED_WRITER_CALLS pins every call site of the unguarded `noteCreateIntent` entry point
//      (the 120 s restart-guard lease) in the CTM source tree. A new call site — anywhere under lib/
//      or server/ — fails the test, and each pinned site is cross-checked against the live route
//      table so a route that becomes a GET is caught too.
//   3. GUARDED_GET_CALLS pins the guarded replacement so the fix itself cannot be silently reverted.
//
// The sweep this file ratchets (method + limits): the route registrations in lib/api/*.js and
// server/parts/*.js were scanned for inline writes inside the registration (0 hits), and the handler
// bodies of the 114 GET routes reached through `_deps` were scanned for write tokens. The limits are
// honest: a handler reached indirectly through another module, and the ~150 GET routes still to be
// swept, are NOT read one by one — this list and the two pins are what stop a
// reviewer's finding from silently coming back.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');

const CTM_ROOT = path.resolve(__dirname, '..');

// ------------------------------------------------------------------------------------------------
// The reviewed GET writers: GET routes that still write, with the reason and the write site.
// ------------------------------------------------------------------------------------------------
const GET_WRITERS_REVIEWED = {
  'GET /api/landing/status':
    'derived radar cache + one bounded CLI child: the status probe runs `node bin/land.js status --json` '
    + '(lib/api/landing.js:270 probeRepoWithCli, spawned at :246) which fills the repository\'s radar cache under '
    + '<repo>/.git/landing; the payload is fully determined by repository state (no lease, no queue action, no DB row, '
    + 'nothing an outside page can steer beyond naming a repository a live session already owns), and the spawn rate is '
    + 'bounded to one child per repository per 3000 ms by lib/api/landing.js:_probeCoalesced.',
  'GET /api/instance/migrate/export':
    'boot-shaped, idempotent writes only: the handler (server/parts/48-api-instance.js:766) builds the SHARED hosted '
    + 'runtime context, which re-seeds workspace_bindings on a 20 s TTL (db/parts/14-record-sync.js:89-113, called at '
    + 'server/parts/48-api-instance.js:415) and memoized-ensures the hosted schema (db/parts/06-current-hosted.js:155-165); '
    + 'the identity is a process snapshot after boot (db/parts/06-current-hosted.js:65) and `?include_db=1` VACUUMs a '
    + 'redacted, size-bounded snapshot into os.tmpdir() (db/parts/02-quick-check.js:204-245) rather than into CTM state. '
    + 'No lease, no queue action, no CLI spawn. The same context builder is reached by 8 other instance-status GETs, so '
    + 'this route is not a distinct writer. The route\'s plumbing changed, not its writes: concurrent calls for '
    + 'the same query are now in-flight shared (one VACUUM, lib/api/services.js route wrapper) and a REMOTE caller must be '
    + 'step-up-fresh (lib/auth-rules/init/02.js), while loopback is step-up-fresh by construction.',
};

// ------------------------------------------------------------------------------------------------
// The unguarded writer: every call site of `noteCreateIntent` in the source tree.
// ------------------------------------------------------------------------------------------------
const UNGUARDED_WRITER_CALLS = [
  {
    file: 'lib/api/misc-ops.js',
    anchor: "noteCreateIntent('POST /api/path-status', req)",
    route: 'POST /api/path-status',
  },
  {
    file: 'server/parts/51-compute-worktree.js',
    anchor: "S.noteCreateIntent('POST /api/worktrees/create', req)",
    route: 'POST /api/worktrees/create',
  },
  {
    file: 'lib/ws/terminal-attach.js',
    anchor: "noteCreateIntent('WS create', ctx)",
    route: 'WS create',
  },
];

// The definition module is excluded from the tree scan: its one internal call is the guarded wrapper
// itself, and this pin is what keeps that wrapper honest.
const WRITER_DEFINITION = {
  file: 'lib/create-intent-lease.js',
  anchors: ['function noteCreateIntent(route, ctxOrReq) {', 'noteCreateIntent(route, req);', 'function noteCreateIntentIfLocal(route, req) {'],
};

// The fix, pinned so it cannot be reverted silently.
const GUARDED_GET_CALLS = [
  { file: 'lib/api/misc-ops.js', anchor: "noteCreateIntentIfLocal('GET /api/projects', req)" },
  { file: 'lib/api/misc-ops.js', anchor: "noteCreateIntentIfLocal('GET /api/path-suggest', req)" },
  { file: 'server/parts/50-api-capabilities.js', anchor: "noteCreateIntentIfLocal('GET /api/worktrees/create-jobs/:id', req)" },
];

const SCAN_ROOTS = ['lib', 'server'];

function walkJs(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJs(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function read(rel) {
  return fs.readFileSync(path.join(CTM_ROOT, rel), 'utf8');
}

function relOf(full) {
  return path.relative(CTM_ROOT, full).split(path.sep).join('/');
}

function isComment(line) {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

let _liveRoutes = null;
function liveRoutes() {
  if (_liveRoutes) return _liveRoutes;
  const apiRouter = require(path.join(__dirname, '..', 'lib', 'api-router.js'));
  // tools/generate-route-golden.js is the repo's own loader for the route registry (it requires every
  // lib/api/*.js and runs its register()); the dynamic sites are declared in tests/dynamic-requires.json,
  // exactly as tests/route-auth-coverage.test.js spells it.
  require('../../../tools/generate-route-golden.js').buildTable();
  _liveRoutes = apiRouter.listRegisteredRoutes();
  return _liveRoutes;
}

function liveGetSpecs() {
  return new Set(liveRoutes().filter((route) => route.method === 'GET').map((route) => route.spec));
}

describe('GET-writer census', () => {
  it('the live route registry is actually read (the census is not vacuous)', () => {
    const routes = liveRoutes();
    assert.ok(routes.length > 100, `expected the live registry to be enumerated, got ${routes.length}`);
    assert.ok(liveGetSpecs().size > 50, `expected many live GET routes, got ${liveGetSpecs().size}`);
  });

  it('GET_WRITERS_REVIEWED is not stale: every reviewed writer is still a live GET route', () => {
    const gets = liveGetSpecs();
    for (const key of Object.keys(GET_WRITERS_REVIEWED)) {
      assert.match(key, /^GET \//, `${key} must be spelled 'GET <spec>'`);
      const spec = key.slice('GET '.length);
      assert.ok(gets.has(spec), `${key} is no longer a live GET route — drop the stale GET_WRITERS_REVIEWED entry`);
      assert.ok(GET_WRITERS_REVIEWED[key].length > 40, `${key} needs a reviewed reason with its file:line`);
    }
  });

  it('every GET writer that is NOT reviewed is a reviewed violation of "a GET does not write"', () => {
    // The map above is the whole allow-list. A new GET writer is added here on purpose, with its
    // reason, or it does not exist; this assertion documents the closed set's size so an accidental
    // broadening is visible in the diff.
    assert.deepEqual(Object.keys(GET_WRITERS_REVIEWED).sort(), [
      'GET /api/instance/migrate/export',
      'GET /api/landing/status',
    ]);
  });

  it('noteCreateIntent is called from exactly the pinned sites, and none of them is a GET', () => {
    const found = [];
    for (const root of SCAN_ROOTS) {
      for (const full of walkJs(path.join(CTM_ROOT, root))) {
        const rel = relOf(full);
        if (rel === WRITER_DEFINITION.file) continue;
        for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
          if (!line.includes('noteCreateIntent(')) continue;
          if (isComment(line)) continue;
          found.push({ file: rel, line: line.trim() });
        }
      }
    }

    const pinned = UNGUARDED_WRITER_CALLS.map((entry) => entry.anchor);
    for (const hit of found) {
      assert.ok(
        pinned.some((anchor) => hit.line.includes(anchor)),
        `${hit.file}: '${hit.line}' is an unpinned noteCreateIntent call site — a GET that notes a `
        + 'create intent postpones a restart for a page from another site. Use noteCreateIntentIfLocal '
        + '(lib/create-intent-lease.js) for a GET, or add the site to UNGUARDED_WRITER_CALLS with its method.',
      );
    }

    for (const entry of UNGUARDED_WRITER_CALLS) {
      assert.ok(read(entry.file).includes(entry.anchor), `${entry.file}: pin '${entry.anchor}' is stale`);
      if (!/^[A-Z]+ \//.test(entry.route)) {
        assert.equal(entry.route, 'WS create', 'only the WS create is method-less');
        continue;
      }
      const method = entry.route.slice(0, entry.route.indexOf(' '));
      const spec = entry.route.slice(method.length + 1);
      assert.notEqual(method, 'GET', `${entry.route} is pinned as a GET — move it to the guarded helper`);
      const live = liveRoutes().filter((route) => route.spec === spec);
      assert.ok(live.length > 0, `${entry.route} is pinned but not registered — the pin is stale`);
      assert.ok(
        live.some((route) => route.method === method),
        `${entry.route} is pinned but the live registry has no ${method} route for ${spec}`,
      );
      assert.ok(
        !live.some((route) => route.method === 'GET'),
        `${spec} is registered as a GET route while an unguarded noteCreateIntent call site still points at it`,
      );
    }
  });

  it('the guarded GET call sites are still in place, and the wrapper is still the guarded one', () => {
    for (const entry of GUARDED_GET_CALLS) {
      assert.ok(read(entry.file).includes(entry.anchor), `${entry.file}: the guard '${entry.anchor}' was reverted`);
    }
    for (const anchor of WRITER_DEFINITION.anchors) {
      assert.ok(read(WRITER_DEFINITION.file).includes(anchor), `${WRITER_DEFINITION.file}: '${anchor}' is missing`);
    }
  });
});
