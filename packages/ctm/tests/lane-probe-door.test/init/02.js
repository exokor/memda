// @test-inputs: ../../../lib/api/lane-probe.js ../../../lib/lane-probe/door.js ../../../lib/storage/probe-receipt-store.js ../../../lib/lane-probe/sandbox.js ../../../lib/lane-probe/tokens.js ../../../lib/lane-probe/flags.js ../../../lib/migrations/v91-probe-receipts.js ../../../../shared/sqlite-write-lock.js ../../../../../tools/fast-precommit.js ../../../../../tools/lib-test-env.js ../../../bin/ctm-probe-mcp.js ../../helpers/source-slice.js
'use strict';
const S = require('../state');
const pdriveShim = require('../parts/01-drive-shim');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const ROUTE_SESSION = 'sess-route';



S.describe('route: POST /api/lane-probe/related', () => {
  /** A repo with a twin `get_items` definition and only `pkg/a.py`'s body changed. */
  function repoWithChange() {
    const { dir, git } = S.relatedRepos.make();
    fs.mkdirSync(path.join(dir, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pkg/a.py'), 'class A:\n    def get_items(self):\n        return 1\n');
    fs.writeFileSync(path.join(dir, 'pkg/b_reverse.py'), 'class B:\n    def get_items(self):\n        return 2\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'c');
    fs.writeFileSync(path.join(dir, 'pkg/a.py'), 'class A:\n    def get_items(self):\n        return 111\n');
    return dir;
  }
  /** Point ctxFor at `cwd` for one call, then restore the file-level stub. */
  async function callRelatedAt(cwd, options) {
    S.api.configure({ ctxFor: () => ({ session: { id: ROUTE_SESSION, role: 'worker', cwd } }) });
    try {
      const { res, state } = pdriveShim.syntheticRes();
      await S.api.handleRelated(pdriveShim.syntheticReq(options), res);
      let json = null;
      try { json = JSON.parse(state.body); } catch { /* expected: only a JSON route body is asserted */ }
      return { status: state.statusCode, json };
    } finally {
      S.api.configure({ ctxFor: () => pdriveShim.routeStubCtx() });
    }
  }

  S.it('auth: no token is 401 probe_token_invalid', async () => {
    const { status, json } = await callRelatedAt('/repo', { body: '{}' });
    assert.equal(status, 401);
    assert.equal(json.reason, 'probe_token_invalid');
  });

  S.it('auth: a wrong token is 401 probe_token_invalid', async () => {
    const { status, json } = await callRelatedAt('/repo', { token: 'not-a-real-token', body: '{}' });
    assert.equal(status, 401);
    assert.equal(json.reason, 'probe_token_invalid');
  });

  S.it('auth: the loopback gate refuses a non-loopback socket with 401', async () => {
    const { status, json } = await callRelatedAt('/repo', { token: S.routeToken, body: '{}', remoteAddress: '10.1.2.3' });
    assert.equal(status, 401);
    assert.equal(json.reason, 'probe_token_invalid');
  });

  S.it('a valid token answers the engine result for the session cwd (sites present)', async () => {
    const dir = repoWithChange();
    const { status, json } = await callRelatedAt(dir, { token: S.routeToken, body: '{}' });
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.ok, true, JSON.stringify(json));
    assert.equal(json.base, 'HEAD');
    const site = json.sites.find((s) => s.path === 'pkg/b_reverse.py');
    assert.ok(site, `expected pkg/b_reverse.py in ${JSON.stringify(json.sites)}`);
    assert.equal(site.relation, 'same_name_def');
    assert.equal(site.via, 'get_items');
    assert.equal(site.line, 2);
  });

  S.it('a non-git cwd is a 200 engine refusal (not_git), never a 5xx', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-related-nogit-'));
    S.relatedScratch.push(dir);
    const { status, json } = await callRelatedAt(dir, { token: S.routeToken, body: '{}' });
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.ok, false);
    assert.equal(json.reason, 'not_git');
  });

  S.it('flag off answers 200 related_sites_disabled and computes nothing', async () => {
    const previous = process.env.CTM_RELATED_SITES;
    process.env.CTM_RELATED_SITES = '0';
    try {
      // A cwd that WOULD produce sites proves nothing ran: the refusal short-circuits.
      const dir = repoWithChange();
      const { status, json } = await callRelatedAt(dir, { token: S.routeToken, body: '{}' });
      assert.equal(status, 200);
      assert.equal(json.ok, false);
      assert.equal(json.reason, 'related_sites_disabled');
    } finally {
      if (previous === undefined) delete process.env.CTM_RELATED_SITES;
      else process.env.CTM_RELATED_SITES = previous;
    }
  });

  S.it('the related route constant is the registered path', () => {
    assert.equal(S.api.RELATED_PATH, '/api/lane-probe/related');
  });

  // A TIMED-OUT or KILLED git call must not look like `git grep`'s
  // "no match" (exit 1). The pre-fix runner resolved `{code:1}` for a killed child (code null), which
  // the engine reads as "no match" and silently drops sites. It must now reject, so the route answers
  // `git_failed`. The stub is hermetic: only the `grep` call is killed; the setup calls are canned.
  S.it('a killed/timed-out git call is 200 git_failed, never a silent "no match"', async () => {
    const dir = repoWithChange();
    S.api.configure({
      ctxFor: () => ({ session: { id: ROUTE_SESSION, role: 'worker', cwd: dir } }),
      execFileAsync: async (file, args) => {
        const argv = Array.isArray(args) ? args.slice(3) : [];
        // execFile's timeout/kill shape: killed, a signal, and NO numeric exit code.
        if (argv.includes('grep')) {
          const error = new Error('Command failed: git grep (killed by timeout)');
          error.killed = true;
          error.signal = 'SIGTERM';
          error.code = null;
          throw error;
        }
        if (argv[0] === 'rev-parse') return { stdout: 'true\n', stderr: '' };
        if (argv[0] === 'ls-files') return { stdout: '', stderr: '' };
        if (argv.includes('diff')) {
          // The added line DEFINES a symbol (>= 4 chars), so the engine reaches its `git grep` phase.
          return { stdout: 'diff --git a/pkg/a.py b/pkg/a.py\n--- a/pkg/a.py\n+++ b/pkg/a.py\n@@ -3,1 +3,1 @@\n-        return 1\n+    def get_items_changed(self):\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });
    try {
      const { res, state } = pdriveShim.syntheticRes();
      await S.api.handleRelated(pdriveShim.syntheticReq({ token: S.routeToken, body: '{}' }), res);
      const json = JSON.parse(state.body);
      assert.equal(state.statusCode, 200, state.body);
      assert.equal(json.ok, false, `a killed git call must not read as "no match": ${state.body}`);
      assert.equal(json.reason, 'git_failed', state.body);
    } finally {
      S.api.configure({ execFileAsync: null, ctxFor: () => pdriveShim.routeStubCtx() });
    }
  });

  // A session with no cwd must not fall back to CTM's OWN repository.
  S.it('a session with no cwd is 200 no_cwd, never CTM\'s own tree', async () => {
    S.api.configure({ ctxFor: () => ({ session: { id: ROUTE_SESSION, role: 'worker' } }) });
    try {
      const { res, state } = pdriveShim.syntheticRes();
      await S.api.handleRelated(pdriveShim.syntheticReq({ token: S.routeToken, body: '{}' }), res);
      const json = JSON.parse(state.body);
      assert.equal(state.statusCode, 200, state.body);
      assert.equal(json.ok, false);
      assert.equal(json.reason, 'no_cwd');
      assert.equal(json.detail, 'session has no cwd');
    } finally {
      S.api.configure({ ctxFor: () => pdriveShim.routeStubCtx() });
    }
  });
});

// ===================================================================================================
// Regression: the db handle the door's ctx carries is the FLIP-AWARE one
// ===================================================================================================
//
// A fresh dev instance once answered every `probe_run` with
// `deps_unavailable: no such table: probe_receipts`: `probe_receipts` is
// classified `'core'` (lib/db-domain-tables.js), so after the domain split the BASE handle `getDb()`
// returns holds only `_retired_split__probe_receipts`. The ctx must carry `dbFor('probe_receipts')`,
// the accessor db/parts/05-migrate-to.js resolves `program_lanes` through, resolved per request.
//
// The db module is stubbed through the module's own `dbModule` seam (the same `configure()` sparse
// merge the other seams use), so nothing here opens a real database file.

S.describe('the door ctx carries the flip-aware db handle for probe_receipts', () => {
  S.it('ctxFor hands the door the handle dbFor("probe_receipts") returns, resolved per call', () => {
    const asked = [];
    const handles = [{ prepare: () => ({}) }, { prepare: () => ({}) }];
    let served = 0;
    S.api.configure({ ctxFor: null, dbModule: { dbFor: (table) => { asked.push(table); return handles[served++]; } } });
    try {
      assert.equal(S.api.ctxFor('sess-db-wiring').db, handles[0], 'the ctx db is the dbFor() handle');
      assert.equal(S.api.ctxFor('sess-db-wiring').db, handles[1], 'resolved per call, never cached at load');
      assert.deepEqual(asked, ['probe_receipts', 'probe_receipts']);
      assert.equal(S.api.PROBE_TABLE, 'probe_receipts', 'the table this route reads/writes');
    } finally {
      S.api.configure({ ctxFor: () => pdriveShim.routeStubCtx(), dbModule: null });
    }
  });

  S.it('the production branch resolves dbFor(PROBE_TABLE) and never the base getDb()', () => {
    const source = S.readLogicalSource(path.join(S.__dirname, '..', 'lib', 'api', 'lane-probe.js'));
    const code = S.maskStringsAndComments(source);
    assert.match(source, /PROBE_TABLE = 'probe_receipts'/, 'the door table is named once');
    assert.match(code, /\.dbFor\(/, 'the production ctx resolves its db through dbFor');
    assert.doesNotMatch(code, /getDb\(\)/, 'the base handle must never be the door’s db (code, not prose)');
  });

  // Both platform edges are INJECTED, never required here. The masked view cannot see a
  // module specifier (masking blanks string contents), so this pins the seam READS instead —
  // `register()` and `probeDb()` must go through `_deps`, never through a module-scope binding — and
  // the reach lint (`tools/test-reach-lint.js`, hubFilesOver25Pct) is the authority for the absence of
  // the two static requires themselves. See lib/api/lane-probe.js's header.
  S.it('both platform edges are read from the configure() seam, not captured at module scope', () => {
    const code = S.maskStringsAndComments(
      S.readLogicalSource(path.join(S.__dirname, '..', 'lib', 'api', 'lane-probe.js')),
    );
    assert.match(code, /_deps && _deps\.registerApiRoutes/, 'register() takes its api-router binding from the seam');
    assert.match(code, /_deps && _deps\.dbModule/, 'probeDb() takes its db module from the seam');
    // A module-scope binding would read as a bare `const { registerApiRoutes } = require` / a bare
    // `require(...).dbFor(` — neither shape may appear once the seam owns them.
    assert.doesNotMatch(code, /const \{ registerApiRoutes \} = require/, 'no module-scope api-router binding');
    assert.doesNotMatch(code, /require\([^)]*\)\s*\.\s*dbFor\(/, 'no module-scope db require at the probeDb() call site');
  });

  // The receipt WRITE is owner-routed. Production `ctxFor`
  // must hand the door a seam that calls `dbModule.insertProbeReceipt(row)` — never a raw INSERT on
  // the ctx's own read handle. The read handle stays `dbFor('probe_receipts')`.
  S.it('ctxFor wires insertReceipt to dbModule.insertProbeReceipt, never to the ctx db handle', async () => {
    const ownerCalls = [];
    const prepared = [];
    const handle = {
      prepare: (sql) => { prepared.push(sql); return { run: () => {}, get: () => ({ calls: 0, wallMs: 0 }), all: () => [] }; },
    };
    S.api.configure({
      ctxFor: null,
      dbModule: {
        dbFor: () => handle,
        insertProbeReceipt: (row) => { ownerCalls.push(row); return { ...row, id: 'PR-0000000000ff' }; },
      },
    });
    try {
      const ctx = S.api.ctxFor('sess-owner-write');
      assert.equal(typeof ctx.insertReceipt, 'function', 'production ctxFor always sets the owner seam');
      assert.equal(ctx.db, handle, 'the read handle is still dbFor(probe_receipts)');

      const stored = ctx.insertReceipt({ requester_session: 'sess-owner-write', kind: 'probe' });
      assert.equal(stored.id, 'PR-0000000000ff');
      assert.equal(ownerCalls.length, 1, 'the write went through dbModule.insertProbeReceipt');
      assert.equal(ownerCalls[0].requester_session, 'sess-owner-write');
      assert.deepEqual(prepared, [], 'the seam prepares no SQL on ctx.db');

      // …and the DOOR really uses the seam: `recordReceipt` calls `ctx.insertReceipt` when it is a
      // function, so the row never runs as a raw INSERT on this thread's handle.
      const receipt = await S.door.recordReceipt(ctx, {
        kind: 'probe', rev_label: 'head', rev_sha: S.HEAD, exit_code: 0, duration_ms: 1, output: 'x\n',
      });
      assert.equal(receipt.receipt_id, 'PR-0000000000ff');
      assert.equal(ownerCalls.length, 2, 'the door routed its receipt write through the seam');
      assert.deepEqual(prepared, [], 'the door prepared no INSERT on the ctx read handle');
    } finally {
      S.api.configure({ ctxFor: () => pdriveShim.routeStubCtx(), dbModule: null });
    }
  });
});

// ===================================================================================================
// The receipt WRITE survives a core.db write lock held by another thread
// ===================================================================================================
//
// The diagnosed defect: the receipt INSERT ran on
// CTM's SERVING thread, whose core.db write lock waits 0 ms (db/parts/03-write-lock.js), so any
// db-owner core transaction — a real hold of up to ~3.4 s — refused it with SQLITE_WRITE_LOCK_BUSY.
// The fix routes the write through the db-owner worker, whose recipe waits 5,000 ms / 3 ms poll, and
// the door reaches it through `ctx.insertReceipt`.
//
// This test pins the MECHANISM on a real file-backed db: one round with the worker recipe (5,000 ms)
// must succeed while another THREAD holds the cooperative lock, and one CONTROL round with the
// serving-thread recipe (0 ms) must be refused with SQLITE_WRITE_LOCK_BUSY — i.e. the test really
// reproduces the defect it claims to fix.
//
// The holder must be a real second thread: packages/shared/sqlite-write-lock.js keeps the held-entry map in a
// module global, so a holder on THIS thread would just re-enter (depth++) and prove nothing. The
// holder code is eval'd, so nothing is written into the tree.

S.LOCK_MODULE_PATH = S.__require.resolve('@memda/shared/sqlite-write-lock');
S.DATABASE_MODULE_PATH = S.__require.resolve('better-sqlite3');

S.LOCK_TEST_DIRS = [];
test.after(() => {
  for (const dir of S.LOCK_TEST_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

test('a receipt write through the owner seam (5,000 ms) succeeds under another thread\'s hold', async () => {
  const { outcome, thrown, rows, events } = await pdriveShim.runReceiptUnderContention(5000);
  assert.equal(thrown, null, `no throw expected, saw: ${thrown && thrown.message}`);
  assert.equal(outcome.ok, true, 'runProbe answers ok while the core write lock is held by another thread');
  assert.equal(outcome.receipts.length, 1, 'exactly one receipt');
  assert.match(outcome.receipts[0].receipt_id, /^PR-[0-9a-f]{12}$/);
  assert.equal(rows.length, 1, 'the row is really in probe_receipts');
  assert.equal(rows[0].id, outcome.receipts[0].receipt_id);
  assert.equal(rows[0].requester_session, 'sess-probe');
  // Contention really happened: the write's own lock event waited for the holder, so this round is
  // not a vacuous pass (a lock nobody held would report waitedMs ≈ 0).
  const waited = Math.max(0, ...events.map((event) => Number(event.waitedMs) || 0));
  assert.ok(waited >= 300, `the write must have waited on the holder (waitedMs=${waited})`);
});

test('CONTROL: the serving-thread recipe (0 ms) is refused with SQLITE_WRITE_LOCK_BUSY', async () => {
  const { outcome, thrown, rows } = await pdriveShim.runReceiptUnderContention(0);
  assert.equal(outcome, undefined, 'the 0 ms recipe must not produce a success outcome');
  assert.ok(thrown, 'the insert must throw rather than wait');
  assert.equal(thrown.code, 'SQLITE_WRITE_LOCK_BUSY', `expected SQLITE_WRITE_LOCK_BUSY, saw ${thrown.code}: ${thrown.message}`);
  assert.equal(rows.length, 0, 'nothing was written');
});

// ===================================================================================================
// The stdio shim: bin/ctm-probe-mcp.js ("one door", one tool)
// ===================================================================================================
//
// Driven through `callTool` with `global.fetch` stubbed — no port, no child process, no CTM (the real
// stdio round trip is exercised by the dev verification; a spawned shim over a leased port is the
// integration-tier shape, tests-integration/chrome-door-shim.test.js). What is pinned here is the
// shim's refusal contract: a door refusal must surface as `reason: detail`, whatever HTTP status the
// door chose, and ONLY a transport failure or a non-JSON reply may read `probe_door_unreachable`.
//
// Regression: the wrong-token call in the dev verification answered `probe_door_unreachable: door answered HTTP
// 401`, losing the door's own `probe_token_invalid`.

S.shim = require('../../../bin/ctm-probe-mcp');

S.describe('the stdio shim surfaces a door refusal', () => {
  S.it('a non-2xx JSON refusal reaches the caller as "reason: detail" (401 probe_token_invalid)', async () => {
    const detail = 'X-CTM-Probe-Token is missing or does not name a live session';
    const { result } = await pdriveShim.driveShim({ stub: () => pdriveShim.doorReply(401, { ok: false, reason: 'probe_token_invalid', detail }) });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, `probe_token_invalid: ${detail}`);
  });

  S.it('a non-2xx bad_request (400/413) surfaces its own reason too', async () => {
    const { result } = await pdriveShim.driveShim({ stub: () => pdriveShim.doorReply(400, { ok: false, reason: 'bad_request', detail: 'request body is not valid JSON' }) });
    assert.equal(result.content[0].text, 'bad_request: request body is not valid JSON');
  });

  S.it('a refusal with no detail is still the reason, with no trailing colon', async () => {
    const { result } = await pdriveShim.driveShim({ stub: () => pdriveShim.doorReply(403, { ok: false, reason: 'origin_not_allowed' }) });
    assert.equal(result.content[0].text, 'origin_not_allowed');
  });

  S.it('a non-JSON non-2xx reply stays probe_door_unreachable (with the status)', async () => {
    const { result } = await pdriveShim.driveShim({ stub: () => pdriveShim.doorReply(502, '<html>bad gateway</html>') });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, 'probe_door_unreachable: door answered HTTP 502');
  });

  S.it('a transport failure stays probe_door_unreachable', async () => {
    const { result } = await pdriveShim.driveShim({ stub: () => { throw new Error('fetch failed'); } });
    assert.equal(result.content[0].text, 'probe_door_unreachable: fetch failed');
  });

  S.it('a 2xx ok:false body (door_unavailable / budget_exhausted) is not an unreachable door', async () => {
    const { result } = await pdriveShim.driveShim({ stub: () => pdriveShim.doorReply(200, { ok: false, reason: 'door_unavailable', detail: 'CTM_PROBE_DOOR=0 on this machine' }) });
    assert.equal(result.content[0].text, 'door_unavailable: CTM_PROBE_DOOR=0 on this machine');
  });

  S.it('a 2xx ok:true body is the tool result, not an error', async () => {
    const receipt = { ok: true, receipts: [{ receipt_id: 'PR-0000000000aa', exit: 0 }], budget: { calls_left: 7, wall_ms_left: 600000 } };
    const { result } = await pdriveShim.driveShim({ stub: () => pdriveShim.doorReply(200, receipt) });
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.content[0].text), receipt);
  });

  S.it('the token rides the header, never the body', async () => {
    const { calls } = await pdriveShim.driveShim({ token: 'tok-from-file\n', stub: () => pdriveShim.doorReply(200, { ok: true, receipts: [] }) });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.endsWith(S.shim.RUN_PATH));
    assert.equal(calls[0].options.headers[S.shim.TOKEN_HEADER], 'tok-from-file');
    assert.equal(JSON.parse(calls[0].options.body).session, undefined);
  });

  S.it('an empty token file is refused before any request is made', async () => {
    const { result, calls } = await pdriveShim.driveShim({ token: '\n', stub: () => pdriveShim.doorReply(200, { ok: true }) });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /^probe_token_invalid: token file .* is empty$/);
    assert.equal(calls.length, 0);
  });
});

S.describe('the shim lists and serves related_sites only with --related-sites', () => {
  S.it('without the flag tools/list is exactly today\'s single tool, byte for byte', () => {
    assert.deepEqual(S.shim.listTools({ relatedSites: false }), [S.shim.probeRunTool()]);
    assert.deepEqual(S.shim.listTools(undefined), [S.shim.probeRunTool()]);
    assert.equal(S.shim.instructionsFor({ relatedSites: false }), S.shim.INSTRUCTIONS_SENTENCE);
  });

  S.it('with the flag tools/list is probe_run then related_sites', () => {
    assert.deepEqual(S.shim.listTools({ relatedSites: true }).map((t) => t.name), ['probe_run', 'related_sites']);
  });

  S.it('the related_sites entry matches (name, description, empty schema)', () => {
    const tool = S.shim.relatedSitesTool();
    assert.equal(tool.name, 'related_sites');
    assert.equal(
      tool.description,
      'List code sites related to your current uncommitted change (other definitions of the functions you changed, files sharing rare names or strings with your changed lines, callers of rare changed names). Give each one a disposition in your work ledger.',
    );
    assert.deepEqual(tool.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
  });

  S.it('the instructions gain exactly one sentence when the flag is on', () => {
    assert.equal(
      S.shim.instructionsFor({ relatedSites: true }),
      `${S.shim.INSTRUCTIONS_SENTENCE} ${S.shim.RELATED_INSTRUCTIONS_SENTENCE}`,
    );
  });

  S.it('parseArgs/resolveConfig read --related-sites, and an unknown argument still throws', () => {
    assert.equal(S.shim.parseArgs(['--related-sites']).relatedSites, true);
    assert.equal(S.shim.parseArgs([]).relatedSites, false);
    assert.equal(S.shim.resolveConfig(['--token-file', '/x', '--port', '3456', '--related-sites']).relatedSites, true);
    assert.equal(S.shim.resolveConfig(['--token-file', '/x', '--port', '3456']).relatedSites, false);
    assert.throws(() => S.shim.parseArgs(['--nope']), /unknown argument/);
  });

  S.it('a tools/call related_sites POSTs {} to /related with the token header and returns the JSON', async () => {
    const payload = { ok: true, version: 1, base: 'HEAD', sites: [{ path: 'pkg/b.py', line: 2 }] };
    const { result, calls } = await pdriveShim.driveShimTool({ name: 'related_sites', relatedSites: true, token: 'tok-rel\n', stub: () => pdriveShim.doorReply(200, payload) });
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.content[0].text), payload);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.endsWith(S.shim.RELATED_PATH));
    assert.equal(calls[0].options.headers[S.shim.TOKEN_HEADER], 'tok-rel');
    assert.deepEqual(JSON.parse(calls[0].options.body), {});
  });

  S.it('a related_sites refusal is a tool result (related_sites_disabled)', async () => {
    const { result } = await pdriveShim.driveShimTool({
      name: 'related_sites',
      relatedSites: true,
      stub: () => pdriveShim.doorReply(200, { ok: false, reason: 'related_sites_disabled', detail: 'CTM_RELATED_SITES=0 on this machine' }),
    });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, 'related_sites_disabled: CTM_RELATED_SITES=0 on this machine');
  });

  S.it('related_sites is refused with the existing probe_tool_refused text when the flag was absent', async () => {
    const { result, calls } = await pdriveShim.driveShimTool({ name: 'related_sites', relatedSites: false, stub: () => { throw new Error('must not fetch'); } });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, 'probe_tool_refused: unknown tool "related_sites"');
    assert.equal(calls.length, 0, 'nothing is fetched when the tool is not listed');
  });

  S.it('an unknown tool name is still probe_tool_refused', async () => {
    const { result, calls } = await pdriveShim.driveShimTool({ name: 'nope', relatedSites: true, stub: () => { throw new Error('must not fetch'); } });
    assert.equal(result.content[0].text, 'probe_tool_refused: unknown tool "nope"');
    assert.equal(calls.length, 0);
  });
});