'use strict';

// Unit tests
// for the pure/testable half of bin/worker-trial.sh -- bin/worker-trial-lib.js. Covers
// argument parsing (including the primary-port refusal), the brief's `Test:` convention,
// git diff --stat / test-result parsing, results rendering, and the worker-status poll
// loop against a stubbed (in-process, no real socket) fetchStatus. The SAME poll loop
// against a real HTTP server on a leased port lives in
// tests-integration/worker-trial-runner.test.js -- tools/tier-placement-lint.js classifies
// any real `.listen()` as integration-shaped (binds-real-port-listen), and its baseline
// is a ratchet that must never grow, so that one subtest is a separate file rather than
// a baselined exception here. Never delegates for real -- no network to a live /ctm-dev
// instance, no paid API usage.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const lib = require('../bin/worker-trial-lib');

describe('worker-trial-lib: scratch path containment and delegate uncertainty', () => {
  it('keeps malicious route aliases inside the requested scratch root without changing API payloads', () => {
    const outDir = path.resolve('/tmp/trial-scratch');
    const paths = lib.buildTrialScratchPaths({
      outDir, briefSlug: 'brief', route: '../../../../../../tmp/escape/route', stamp: '20260930-120000',
    });
    const relative = path.relative(outDir, paths.worktreePath);
    assert.ok(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
    assert.equal(lib.buildDelegatePayload({ briefPath: '/wt/brief.md', cwd: '/wt', route: '../../../../../../tmp/escape/route', model: 'exact-model' }).route,
      '../../../../../../tmp/escape/route');
  });

  it('preserves an uncertain/accepted delegate worktree and cleans only a definite refusal', () => {
    assert.equal(lib.shouldRetainWorktreeAfterDelegate({ responseValid: false, httpStatus: 0, delegateResult: null }), true);
    assert.equal(lib.shouldRetainWorktreeAfterDelegate({ responseValid: true, httpStatus: 201, delegateResult: { ctm_session_id: 'worker-1' } }), true);
    assert.equal(lib.shouldRetainWorktreeAfterDelegate({ responseValid: true, httpStatus: 503, delegateResult: { error: 'route_throttled' } }), false);
    assert.equal(lib.shouldRetainWorktreeAfterDelegate({ responseValid: true, httpStatus: 503, delegateResult: { error: 'unknown_server_failure' } }), true);
  });
});

describe('worker-trial-lib: parseArgs', () => {
  it('parses a full valid argv into a structured options object', () => {
    const opts = lib.parseArgs([
      '--brief', '/a/brief1.md',
      '--brief', '/a/brief2.md',
      '--routes', 'anthropic-oauth:claude-sonnet-5,box-a-flash:qwen3.8-flash-next',
      '--worktree', '/repo',
      '--out', '/scratch/out',
      '--rounds', '2',
      '--timeout', '60',
      '--port', '9999',
    ]);
    assert.deepEqual(opts.briefs, ['/a/brief1.md', '/a/brief2.md']);
    assert.deepEqual(opts.routes, [
      { alias: 'anthropic-oauth', model: 'claude-sonnet-5' },
      { alias: 'box-a-flash', model: 'qwen3.8-flash-next' },
    ]);
    assert.equal(opts.worktreeSource, '/repo');
    assert.equal(opts.outDir, '/scratch/out');
    assert.equal(opts.rounds, 2);
    assert.equal(opts.timeoutMs, 60000);
    assert.equal(opts.port, 9999);
    assert.equal(opts.ctmDbPath, null);
    assert.equal(opts.parallel, 1); // default -- today's byte-for-byte serial behaviour
    assert.equal(opts.agent, 'claude');
    assert.equal(opts.workerProfile, 'legacy');
  });

  it('parses --parallel N', () => {
    const opts = lib.parseArgs([
      '--brief', '/a/brief1.md',
      '--routes', 'a:m',
      '--worktree', '/repo',
      '--out', '/scratch/out',
      '--port', '9999',
      '--parallel', '3',
    ]);
    assert.equal(opts.parallel, 3);
  });

  it('rejects a non-positive-integer --parallel', () => {
    assert.throws(
      () => lib.parseArgs(['--brief', '/a.md', '--routes', 'a:m', '--worktree', '/repo', '--out', '/o', '--port', '9999', '--parallel', '0']),
      /--parallel must be a positive integer/,
    );
    assert.throws(
      () => lib.parseArgs(['--brief', '/a.md', '--routes', 'a:m', '--worktree', '/repo', '--out', '/o', '--port', '9999', '--parallel', '1.5']),
      /--parallel must be a positive integer/,
    );
  });

  it('reads the port from DEV_CTM_PORT when --port is omitted', (t) => {
    const prior = process.env.DEV_CTM_PORT;
    process.env.DEV_CTM_PORT = '9998';
    t.after(() => {
      if (prior === undefined) delete process.env.DEV_CTM_PORT;
      else process.env.DEV_CTM_PORT = prior;
    });
    const opts = lib.parseArgs([
      '--brief', '/a/brief1.md',
      '--routes', 'a:m',
      '--worktree', '/repo',
      '--out', '/scratch/out',
    ]);
    assert.equal(opts.port, 9998);
    assert.equal(opts.rounds, 2); // default
    assert.equal(opts.timeoutMs, 900000); // default 900s
  });

  for (const port of [3456, 3457, 3459]) {
    it(`refuses primary/reserved port ${port}`, () => {
      assert.throws(
        () => lib.parseArgs(['--brief', '/a.md', '--routes', 'a:m', '--worktree', '/repo', '--out', '/o', '--port', String(port)]),
        /refusing port/,
      );
    });
  }

  it('requires at least one --brief', () => {
    assert.throws(
      () => lib.parseArgs(['--routes', 'a:m', '--worktree', '/repo', '--out', '/o', '--port', '9999']),
      /at least one --brief/,
    );
  });

  it('requires --routes and rejects a malformed entry', () => {
    assert.throws(
      () => lib.parseArgs(['--brief', '/a.md', '--worktree', '/repo', '--out', '/o', '--port', '9999']),
      /--routes/,
    );
    assert.throws(
      () => lib.parseArgs(['--brief', '/a.md', '--routes', 'no-colon', '--worktree', '/repo', '--out', '/o', '--port', '9999']),
      /missing ":model"/,
    );
  });

  it('rejects a non-integer --rounds and a non-positive --timeout', () => {
    assert.throws(
      () => lib.parseArgs(['--brief', '/a.md', '--routes', 'a:m', '--worktree', '/repo', '--out', '/o', '--port', '9999', '--rounds', '0']),
      /--rounds must be a positive integer/,
    );
    assert.throws(
      () => lib.parseArgs(['--brief', '/a.md', '--routes', 'a:m', '--worktree', '/repo', '--out', '/o', '--port', '9999', '--timeout', '0']),
      /--timeout must be a positive/,
    );
  });

  it('parses explicit agent and worker profile options', () => {
    const opts = lib.parseArgs([
      '--brief', '/a/brief.md', '--routes', 'route:model', '--worktree', '/repo', '--out', '/out', '--port', '9999',
      '--agent', 'codex', '--worker-profile', 'implementation',
    ]);
    assert.equal(opts.agent, 'codex');
    assert.equal(opts.workerProfile, 'implementation');
    // The read-only
    // `review` profile is a valid trial target too.
    assert.equal(lib.parseArgs([
      '--brief', '/a/brief.md', '--routes', 'route:model', '--worktree', '/repo', '--out', '/out', '--port', '9999',
      '--worker-profile', 'review',
    ]).workerProfile, 'review');
  });

  it('rejects invalid agent and worker profile before a trial can start', () => {
    const base = ['--brief', '/a.md', '--routes', 'route:model', '--worktree', '/repo', '--out', '/out', '--port', '9999'];
    assert.throws(() => lib.parseArgs([...base, '--agent', 'glm']), /--agent must be claude or codex/);
    assert.throws(() => lib.parseArgs([...base, '--worker-profile', 'custom']), /--worker-profile must be legacy, implementation or review/);
  });
});

describe('worker-trial-lib: delegate payload and receipts', () => {
  it('builds the actual delegate API body from explicit agent/profile and exact route/model', () => {
    assert.deepEqual(lib.buildDelegatePayload({
      briefPath: '/wt/.worker-trial/brief.md',
      cwd: '/wt',
      route: 'exact-route',
      model: 'exact-model-fp8',
      title: 'trial-title',
      agent: 'codex',
      workerProfile: 'implementation',
    }), {
      brief_path: '/wt/.worker-trial/brief.md',
      cwd: '/wt',
      route: 'exact-route',
      model: 'exact-model-fp8',
      title: 'trial-title',
      agent: 'codex',
      worker_profile: 'implementation',
    });
  });

  // (caller door): _cliDelegate must identify itself like the Memda
  // stdio proxy -- bearer from the runtime token env, caller id from --parent else
  // CODEX_THREAD_ID else CTM_SESSION_ID. The pure half is buildCallerIdentity; the
  // header + body wiring is asserted against a real leased-port HTTP server in
  // tests-integration/worker-trial-runner.test.js ("_cliDelegate sends the runtime
  // bearer and the caller id").
  describe('buildCallerIdentity (F1a-1 caller door: bearer + caller id for _cliDelegate)', () => {
    it('prefers an explicit --parent over every env id, and reads the token by runtime precedence', () => {
      const id = lib.buildCallerIdentity({
        parent: '  lead-explicit  ',
        env: { CTM_TOKEN: 'tok-a', CODEX_THREAD_ID: 'thread-1', CTM_SESSION_ID: 'sess-1' },
      });
      assert.equal(id.callerId, 'lead-explicit');
      assert.equal(id.token, 'tok-a');
    });

    it('falls back to CODEX_THREAD_ID before CTM_SESSION_ID (a resumed Codex process pins the thread id)', () => {
      const fromThread = lib.buildCallerIdentity({ env: { CODEX_THREAD_ID: 'thread-1', CTM_SESSION_ID: 'sess-1', MEMDA_CTM_TOKEN: 'tok-b' } });
      assert.equal(fromThread.callerId, 'thread-1');
      assert.equal(fromThread.token, 'tok-b');
      const fromSession = lib.buildCallerIdentity({ env: { CTM_SESSION_ID: 'sess-1', CTM_API_TOKEN: 'tok-c' } });
      assert.equal(fromSession.callerId, 'sess-1');
      assert.equal(fromSession.token, 'tok-c');
    });

    it('yields an empty token when no runtime token env is set (the CLI then sends no Authorization header)', () => {
      const id = lib.buildCallerIdentity({ env: { CODEX_THREAD_ID: 'thread-1' } });
      assert.equal(id.callerId, 'thread-1');
      assert.equal(id.token, '');
    });

    it('yields an empty caller id when neither --parent nor any env id is set (the door will refuse with no_caller)', () => {
      const id = lib.buildCallerIdentity({ env: { CTM_TOKEN: 'tok-a' } });
      assert.equal(id.callerId, '');
      assert.equal(id.token, 'tok-a');
    });

    it('trims a blank --parent to empty so the env fallback still applies', () => {
      const id = lib.buildCallerIdentity({ parent: '   ', env: { CTM_SESSION_ID: 'sess-1' } });
      assert.equal(id.callerId, 'sess-1');
    });
  });

  it('records returned harness/profile/generation and terminal report metadata without copying raw response data', () => {
    const receipt = lib.buildWorkerReceipt({
      delegateResult: { agent: 'claude', worker_profile: 'implementation', generation: 4, api_key: 'never-copy' },
      pollResult: { status: 'exited', timedOut: false, lastResult: {
        generation: 4, report_source: 'final_result', report_provisional: false, exitCode: 0, exitSignal: null,
        report_text: 'final report', authorization: 'never-copy',
      } },
      agent: 'codex',
      workerProfile: 'legacy',
    });
    assert.deepEqual(receipt, {
      harness: 'claude',
      workerProfile: 'implementation',
      generation: 4,
      expectedGeneration: 4,
      reportSource: 'final_result',
      reportProvisional: false,
      exitCode: 0,
      exitSignal: null,
      afterTestsStatus: 'ran',
    });
    assert.doesNotMatch(JSON.stringify(receipt), /never-copy/);
  });

  it('derives the harness from the explicit agent only when the response omits it', () => {
    assert.equal(lib.buildWorkerReceipt({ delegateResult: {}, pollResult: {}, agent: 'codex' }).harness, 'codex');
  });
});

describe('worker-trial-lib: groupByRoute (--parallel N combo grouping)', () => {
  it('groups the full brief list under every route, in route order', () => {
    const briefs = ['/a/b1.md', '/a/b2.md', '/a/b3.md'];
    const routes = [
      { alias: 'anthropic-oauth', model: 'claude-sonnet-5' },
      { alias: 'box-a-flash', model: 'qwen3.8-flash-next' },
    ];
    assert.deepEqual(lib.groupByRoute(briefs, routes), [
      { alias: 'anthropic-oauth', model: 'claude-sonnet-5', briefs: ['/a/b1.md', '/a/b2.md', '/a/b3.md'] },
      { alias: 'box-a-flash', model: 'qwen3.8-flash-next', briefs: ['/a/b1.md', '/a/b2.md', '/a/b3.md'] },
    ]);
  });

  it('returns an empty array for zero routes, and a group with an empty brief list for zero briefs', () => {
    assert.deepEqual(lib.groupByRoute(['/a.md'], []), []);
    assert.deepEqual(lib.groupByRoute([], [{ alias: 'a', model: 'm' }]), [{ alias: 'a', model: 'm', briefs: [] }]);
  });

  it('requires briefs and routes to be arrays', () => {
    assert.throws(() => lib.groupByRoute(null, []), /briefs must be an array/);
    assert.throws(() => lib.groupByRoute([], null), /routes must be an array/);
  });
});

describe('worker-trial-lib: sortEntriesByBriefRoute (deterministic results ordering)', () => {
  it('sorts by brief then route, regardless of input order', () => {
    const entries = [
      { brief: 'wp-b.md', route: 'r1' },
      { brief: 'wp-a.md', route: 'r2' },
      { brief: 'wp-a.md', route: 'r1' },
    ];
    assert.deepEqual(lib.sortEntriesByBriefRoute(entries), [
      { brief: 'wp-a.md', route: 'r1' },
      { brief: 'wp-a.md', route: 'r2' },
      { brief: 'wp-b.md', route: 'r1' },
    ]);
  });

  it('does not mutate the input array', () => {
    const entries = [{ brief: 'b', route: 'r2' }, { brief: 'b', route: 'r1' }];
    const copy = entries.slice();
    lib.sortEntriesByBriefRoute(entries);
    assert.deepEqual(entries, copy);
  });
});

describe('worker-trial-lib: parseBriefTestCommands', () => {
  it('extracts every "Test: <cmd>" line, ignoring everything else', () => {
    const text = [
      '# Task',
      'Do the thing.',
      'Test: node --test add.test.js',
      'Some other line mentioning Test: but not at line start -- ignored',
      '  Test:   npm test -- --grep foo  ',
      '',
    ].join('\n');
    assert.deepEqual(lib.parseBriefTestCommands(text), [
      'node --test add.test.js',
      'npm test -- --grep foo',
    ]);
  });

  it('returns an empty array when the brief names no test command', () => {
    assert.deepEqual(lib.parseBriefTestCommands('# Task\nJust do it.\n'), []);
  });
});

describe('worker-trial-lib: planNodeModulesLinks (throwaway-worktree dependency symlinks)', () => {
  it('plans a link for every known dependency root that exists at the source', () => {
    const present = new Set([
      '/src/node_modules',
      '/src/packages/ctm/node_modules',
      '/src/packages/agent/node_modules',
    ]);
    const plan = lib.planNodeModulesLinks({ sourceRoot: '/src', exists: (p) => present.has(p) });
    assert.deepEqual(plan, ['node_modules', 'packages/ctm/node_modules', 'packages/agent/node_modules']);
  });

  it('plans no links when none of the roots exist', () => {
    assert.deepEqual(lib.planNodeModulesLinks({ sourceRoot: '/src', exists: () => false }), []);
  });

  it('plans every known root when all exist, in NODE_MODULES_ROOTS order', () => {
    const plan = lib.planNodeModulesLinks({ sourceRoot: '/src', exists: () => true });
    assert.deepEqual(plan, lib.NODE_MODULES_ROOTS);
  });

  it('requires a sourceRoot', () => {
    assert.throws(() => lib.planNodeModulesLinks({ exists: () => true }), /sourceRoot is required/);
  });
});

describe('worker-trial-lib: findAncestorNodeModules (ancestor node_modules)', () => {
  // Repro of the real /ctm-dev run failure: the source worktree itself has no root
  // node_modules, but Node's own resolver walks past it to an ancestor several levels up
  // (this repo's box-a worktree resolves 'pg/lib/utils' from
  // /Users/example/ws/project/node_modules, two directories above the worktree root) -- a
  // module ONLY reachable that same way, never present at sourceRoot itself.
  it('finds a node_modules two levels above a sourceRoot with none of its own', () => {
    const present = new Set(['/repo/node_modules']);
    const found = lib.findAncestorNodeModules({
      sourceRoot: '/repo/.claude/worktrees/box-a',
      exists: (p) => present.has(p),
    });
    assert.equal(found, '/repo/node_modules');
  });

  it('never returns sourceRoot\'s own node_modules -- that is planNodeModulesLinks\' job', () => {
    // Only the sourceRoot's own node_modules exists; findAncestorNodeModules must not
    // report it (it starts searching ONE level above sourceRoot) -- otherwise the shell
    // script would double-link the same directory.
    const present = new Set(['/repo/.claude/worktrees/box-a/node_modules']);
    const found = lib.findAncestorNodeModules({
      sourceRoot: '/repo/.claude/worktrees/box-a',
      exists: (p) => present.has(p),
    });
    assert.equal(found, null);
  });

  it('returns null when no ancestor up to the filesystem root has one', () => {
    assert.equal(lib.findAncestorNodeModules({ sourceRoot: '/a/b/c', exists: () => false }), null);
  });

  it('requires a sourceRoot', () => {
    assert.throws(() => lib.findAncestorNodeModules({ exists: () => true }), /sourceRoot is required/);
  });
});

describe('worker-trial-lib: formatEntryLine (one outcome line per entry)', () => {
  it('formats a successful entry with pass/total tests and zero new failures', () => {
    const line = lib.formatEntryLine({
      brief: 'wp-a.md', route: 'box-a-flash', model: 'qwen3.8-flash-next', status: 'report_ready',
      turns: 11, wallMs: 68000, testsAfter: [{ pass: true }, { pass: true }], testsNewFailures: [],
    });
    assert.match(line, /brief=wp-a\.md/);
    assert.match(line, /route=box-a-flash/);
    assert.match(line, /status=report_ready/);
    assert.match(line, /turns=11/);
    assert.match(line, /wall_s=68\.0/);
    assert.match(line, /tests=2\/2/);
    assert.match(line, /new_failures=0/);
  });

  it('formats a delegate_failed entry (the bug reproduction: no tests run, no wall time) without throwing', () => {
    const line = lib.formatEntryLine({
      brief: 'wp-a.md', route: 'anthropic-oauth', model: 'claude-sonnet-5', status: 'delegate_failed',
      error: 'brief_path must be inside cwd', turns: 'unmeasured', wallMs: 0, testsAfter: [], testsNewFailures: [],
    });
    assert.match(line, /status=delegate_failed/);
    assert.match(line, /turns=unmeasured/);
    assert.match(line, /tests=n\/a/);
    assert.match(line, /error=brief_path must be inside cwd/);
  });

  it('never throws on a bare/partial entry', () => {
    assert.doesNotThrow(() => lib.formatEntryLine({}));
    assert.doesNotThrow(() => lib.formatEntryLine(null));
  });

  it('appends patch=<diffPatchPath> when set, and omits it when null', () => {
    const withPatch = lib.formatEntryLine({
      brief: 'wp-a.md', route: 'box-a-flash', model: 'qwen3.8-flash-next', status: 'report_ready',
      turns: 11, wallMs: 68000, testsAfter: [{ pass: true }], testsNewFailures: [],
      diffPatchPath: '/out/logs/wp-a-box-a-flash-20260101-000000.diff.patch',
    });
    assert.match(withPatch, /patch=\/out\/logs\/wp-a-box-a-flash-20260101-000000\.diff\.patch/);

    const withoutPatch = lib.formatEntryLine({
      brief: 'wp-a.md', route: 'anthropic-oauth', model: 'claude-sonnet-5', status: 'delegate_failed',
      turns: 'unmeasured', wallMs: 0, testsAfter: [], testsNewFailures: [], diffPatchPath: null,
    });
    assert.doesNotMatch(withoutPatch, /patch=/);
  });
});

describe('worker-trial-lib: git diff --stat / test-result parsing', () => {
  it('parses a typical summary line', () => {
    const stat = 'add.js | 4 ++++\nadd.test.js | 10 ++++++++++\n2 files changed, 14 insertions(+)\n';
    assert.deepEqual(lib.parseGitDiffStat(stat), { files: 2, insertions: 14, deletions: 0 });
  });

  it('parses insertions and deletions together, and an empty diff as all zero', () => {
    const stat = '3 files changed, 10 insertions(+), 2 deletions(-)\n';
    assert.deepEqual(lib.parseGitDiffStat(stat), { files: 3, insertions: 10, deletions: 2 });
    assert.deepEqual(lib.parseGitDiffStat(''), { files: 0, insertions: 0, deletions: 0 });
  });

  it('parses a "<rc>\\t<cmd>" TSV batch into pass/fail records', () => {
    const tsv = '0\tnode --test add.test.js\n1\tnpm test -- --grep foo\n';
    assert.deepEqual(lib.parseTestResultTsv(tsv), [
      { cmd: 'node --test add.test.js', rc: 0, pass: true },
      { cmd: 'npm test -- --grep foo', rc: 1, pass: false },
    ]);
  });

  it('newFailures compares failure SETS by command string, not counts', () => {
    const baseline = [{ cmd: 'a', rc: 1, pass: false }, { cmd: 'b', rc: 0, pass: true }];
    const after = [{ cmd: 'a', rc: 1, pass: false }, { cmd: 'b', rc: 1, pass: false }, { cmd: 'c', rc: 1, pass: false }];
    // 'a' already failed at baseline (pre-existing, not a regression); 'b' and 'c' are new.
    assert.deepEqual(lib.newFailures(baseline, after), ['b', 'c']);
  });
});

describe('worker-trial-lib: results rendering', () => {
  it('renders a markdown table with "pending" for unset review/fixRounds', () => {
    const entries = [{
      brief: 'wp-a.md', route: 'box-a-flash', model: 'qwen3.8-flash-next', status: 'report_ready',
      turns: 11, wallMs: 68000, diffStat: { files: 2, insertions: 14, deletions: 0 },
      testsNewFailures: [], review: null, fixRounds: null,
    }];
    const md = lib.renderMarkdownTable(entries);
    assert.match(md, /\| wp-a\.md \| box-a-flash \| qwen3\.8-flash-next \| report_ready \| 11 \| 68\.0 \| 2\/\+14\/-0 \| none \| pending \| pending \|/);
  });

  it('buildResultsJson wraps entries with meta verbatim', () => {
    const result = lib.buildResultsJson([{ brief: 'x' }], { runCount: 1 });
    assert.deepEqual(result, { meta: { runCount: 1 }, entries: [{ brief: 'x' }] });
  });
});

describe('worker-trial-lib: deriveTurns honesty fallback', () => {
  it('falls back to \'unmeasured\' when no db path and no report mention exist', () => {
    const info = lib.deriveTurns({ agentSessionId: 'nope', ctmDbPath: null, reportText: 'All done, looks great.' });
    assert.deepEqual(info, { turns: 'unmeasured', source: 'none' });
  });

  it('reads a turn count mentioned in the report text when no db is available', () => {
    const info = lib.deriveTurns({ agentSessionId: 'nope', ctmDbPath: null, reportText: 'Completed in 11 turns.' });
    assert.deepEqual(info, { turns: 11, source: 'report' });
  });

  it('never throws when --ctm-db points at a nonexistent file', () => {
    assert.doesNotThrow(() => lib.lookupJsonlPathFromDb('/nonexistent/db.sqlite', 'agent-1'));
    assert.equal(lib.lookupJsonlPathFromDb('/nonexistent/db.sqlite', 'agent-1'), null);
  });

  it('a positive workerStatusTurns wins over every other strategy, with source worker-status', () => {
    const info = lib.deriveTurns({
      agentSessionId: 'nope',
      ctmDbPath: null,
      reportText: 'Completed in 11 turns.',
      workerStatusTurns: 7,
    });
    assert.deepEqual(info, { turns: 7, source: 'worker-status' });
  });

  it('workerStatusTurns of 0 falls through to the existing report-text behaviour', () => {
    const info = lib.deriveTurns({
      agentSessionId: 'nope',
      ctmDbPath: null,
      reportText: 'Completed in 11 turns.',
      workerStatusTurns: 0,
    });
    assert.deepEqual(info, { turns: 11, source: 'report' });
  });

  it('an undefined workerStatusTurns falls through to \'unmeasured\' when nothing else derives a count', () => {
    const info = lib.deriveTurns({
      agentSessionId: 'nope',
      ctmDbPath: null,
      reportText: 'All done, looks great.',
      workerStatusTurns: undefined,
    });
    assert.deepEqual(info, { turns: 'unmeasured', source: 'none' });
  });
});

describe('worker-trial-lib: pollWorkerStatus (stubbed fetchStatus, no network)', () => {
  it('returns the terminal status once fetchStatus reports one', async () => {
    const statuses = ['starting', 'working', 'testing', 'report_ready'];
    let i = 0;
    const result = await lib.pollWorkerStatus({
      fetchStatus: async () => {
        const status = statuses[Math.min(i++, statuses.length - 1)];
        return status === 'report_ready' ? { status, report_provisional: false, exitCode: 0 } : { status };
      },
      timeoutMs: 60000,
      intervalMs: 1,
      sleep: async () => {}, // instant -- no real delay in a unit test
    });
    assert.equal(result.status, 'report_ready');
    assert.equal(result.timedOut, false);
    assert.equal(i, statuses.length);
  });

  it('waits until a ready report is final and the process has exited', async () => {
    const statuses = [
      { status: 'report_ready', report_provisional: true, exitCode: null, generation: 5 },
      { status: 'report_ready', report_provisional: false, exitCode: null, generation: 5 },
      { status: 'report_ready', report_provisional: false, exitCode: 0, generation: 5 },
    ];
    let i = 0;
    let nowMs = 0;
    const result = await lib.pollWorkerStatus({
      fetchStatus: async () => statuses[Math.min(i++, statuses.length - 1)],
      expectedGeneration: 5,
      timeoutMs: 20,
      intervalMs: 1,
      now: () => nowMs,
      sleep: async () => { nowMs += 1; },
    });
    assert.equal(result.status, 'report_ready');
    assert.equal(result.lastResult.exitCode, 0);
    assert.equal(i, 3);
  });

  it('ignores older-generation ready reports when waiting for an expected generation', async () => {
    const statuses = [
      { status: 'report_ready', report_provisional: false, exitCode: 0, generation: 6 },
      { status: 'report_ready', report_provisional: false, exitCode: 0, generation: 7 },
    ];
    let i = 0;
    const result = await lib.pollWorkerStatus({
      fetchStatus: async () => statuses[Math.min(i++, statuses.length - 1)],
      expectedGeneration: 7,
      timeoutMs: 20,
      intervalMs: 1,
      now: (() => { let t = 0; return () => t++; })(),
      sleep: async () => {},
    });
    assert.equal(result.status, 'report_ready');
    assert.equal(result.lastResult.generation, 7);
    assert.equal(i, 2);
  });

  it('reports failed as a terminal status', async () => {
    const result = await lib.pollWorkerStatus({
      fetchStatus: async () => ({ status: 'failed' }),
      timeoutMs: 60000,
      intervalMs: 1,
      sleep: async () => {},
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.timedOut, false);
  });

  it('can return clean exited status with readable final-result evidence', async () => {
    const result = await lib.pollWorkerStatus({
      fetchStatus: async () => ({ status: 'exited', exitCode: 0, report_source: 'final_result', last_message: 'final report available' }),
      timeoutMs: 60000,
      intervalMs: 1,
      sleep: async () => {},
    });
    assert.equal(result.status, 'exited');
    assert.equal(result.lastResult.report_source, 'final_result');
  });

  it('times out and reports the last non-terminal status seen, never throwing', async () => {
    let calls = 0;
    const result = await lib.pollWorkerStatus({
      fetchStatus: async () => { calls += 1; return { status: 'working' }; },
      timeoutMs: 0, // exhausted on the very first check
      intervalMs: 1,
      sleep: async () => {},
    });
    assert.equal(result.status, 'timeout');
    assert.equal(result.timedOut, true);
    assert.equal(result.lastResult.status, 'working');
    assert.equal(calls, 1);
  });
});

describe('worker-trial-lib: status request and timeout workspace safety', () => {
  it('requests report text on every worker-status poll', () => {
    assert.equal(lib.buildWorkerStatusUrl({ port: 9998, sessionId: 's-1' }),
      'http://127.0.0.1:9998/api/sessions/s-1/worker-status?include_report=1');
  });

  it('retains the worktree whenever worker exit is unknown or the requested generation was not observed', () => {
    assert.equal(lib.shouldRetainWorktree({ status: 'timeout', lastResult: { exitCode: null } }), true);
    assert.equal(lib.shouldRetainWorktree({ status: 'timeout', lastResult: {} }), true);
    assert.equal(lib.shouldRetainWorktree({ status: 'poll_error', lastResult: null }), true);
    assert.equal(lib.shouldRetainWorktree({ status: 'exited', lastResult: { exitCode: null } }), true);
    assert.equal(lib.shouldRetainWorktree({ status: 'timeout', lastResult: { exitCode: 0 } }), false);
    assert.equal(lib.shouldRetainWorktree({ status: 'report_ready', lastResult: { exitCode: 0 } }), false);
    assert.equal(lib.shouldRetainWorktree({ status: 'timeout', expectedGeneration: 8, lastResult: { generation: 7, exitCode: 0 } }), true);
  });
});
