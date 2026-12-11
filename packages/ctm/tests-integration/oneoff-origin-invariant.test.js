'use strict';

// THE OUTCOME invariant that backs the door lint. The lint catches a call SHAPE; this proves the FACT:
//
//   every `session_queue_origin` row that is an AUTOMATIC ROOT (source_kind='automatic' and
//   root_ctm_session_id = ctm_session_id) has an `oneoff_attempts` row naming the same session.
//
// Both spawners are driven over the REAL schema on a cloned temp database (tests/helpers/temp-db.js)
// with fake effects — no session is created, no port is opened, no git and no child process runs, and
// the request/resolver state lives under os.tmpdir(). Every id here is invented.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const fixRequest = require('../lib/landing/fix-request');
const fixSessions = require('../lib/landing-fix-sessions');
const fleetResolver = require('../lib/fleet-resolver');
const { createOneOffLedger } = require('../lib/oneoff/ledger');
const { withClonedDb } = require('../tests/helpers/temp-db');

const OWNER_INSTANCE = 'inst-oneoff-invariant';
const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* expected: best-effort scratch cleanup in tests */
    }
  }
});

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** The fixer tick's git, no git process: `rev-parse --git-common-dir` answers the scratch repo, and the
 *  spawn guard's branch probe (`rev-parse --verify --quiet refs/heads/…`) answers "no such branch" the
 *  way git does — empty output — so the attempt's own name is free. */
function fakeGit(repo) {
  return { runGit: async (args) => (Array.isArray(args) && args.includes('--verify') ? '' : repo) };
}

/**
 * Record the automatic root the way the prepared-create path does: an `automatic` root row keyed by
 * the session, owned by this instance. Writing the row HERE (rather than calling the real create)
 * is what makes the invariant a test of the ledger, not of session creation.
 */
function recordAutomaticRoot(db, sessionId) {
  // The origin row's ctm_sessions foreign key is enforced, so the session row comes first.
  db.prepare('INSERT OR IGNORE INTO ctm_sessions (id) VALUES (?)').run(sessionId);
  db.prepare(`INSERT INTO session_queue_origin
    (ctm_session_id, root_ctm_session_id, parent_ctm_session_id, birth_generation, owner_instance_id,
     source_kind, evidence_sha256, created_at)
    VALUES (?, ?, '', 0, ?, 'automatic', ?, ?)`)
    .run(sessionId, sessionId, OWNER_INSTANCE, 'a'.repeat(64), new Date(2026, 10, 15).toISOString());
}

/** The invariant: nothing automatic is left without a ledger row. Returns the offending session ids. */
function automaticRootsWithoutLedgerRow(db) {
  return db.prepare(`SELECT o.ctm_session_id AS id
    FROM session_queue_origin o
    LEFT JOIN oneoff_attempts a ON a.ctm_session_id = o.ctm_session_id
    WHERE o.source_kind = 'automatic' AND o.root_ctm_session_id = o.ctm_session_id AND a.id IS NULL`)
    .all().map((row) => row.id).sort();
}

test('a fixer spawn and a resolver spawn each leave their automatic root with a ledger row', async () => {
  // Both tables live on the CORE handle (lib/db-domain-tables.js: session_queue_origin and
  // oneoff_attempts are 'core'), which is also the handle the production wiring resolves.
  await withClonedDb(async () => {
    const db = dbModule.getDomainDb('core');
    const ledger = createOneOffLedger({ db });

    // --- the scratch landing world the fixer tick reads -------------------------------------------
    const repo = mkTmp('ctm-oneoff-repo-');
    const root = path.join(repo, 'landing');
    fixRequest.writeFixRequest(root, {
      kind: 'fix_forward',
      units: [{ kind: 'test', identityKey: 'test::t/a.test.js', phase: '', file: 't/a.test.js', cases: ['a case'], paths: ['t/a.test.js'] }],
    });

    let sessions = 0;
    const effects = {
      prepareWorkspace: async (args) => ({ cwd: path.join(repo, 'wt', args.worktreeName || 'wt'), branch: args.branchName }),
      resolvePick: async () => ({ model: 'claude-opus-5-5', source: 'queue_policy', argv: ['--model', 'claude-opus-5-5'] }),
      createSession: async (args) => {
        sessions += 1;
        const id = `sess-oneoff-auto-${sessions}`;
        recordAutomaticRoot(db, id);
        // The session row the ledger's foreign key does not need, but the origin row's does.
        assert.ok(args.cwd, 'the door hands the create a worktree path');
        return { sessionId: id };
      },
      sessionAlive: () => false,
      ledger,
    };

    // --- the RED FIXER spawn (lib/landing-fix-sessions.js through the door) ------------------------
    const tick = fixSessions.createFixSessionTick({ repoRoot: repo, effects, runGit: fakeGit(repo).runGit, ledger });
    const acted = await tick.tick();
    assert.equal(acted.length, 1, 'the fixture red produced exactly one fixer attempt');

    // --- the FLEET RESOLVER spawn (lib/fleet-resolver.js through the door) -------------------------
    const commonDir = mkTmp('ctm-oneoff-common-');
    const TIP = 'b'.repeat(40);
    const record = {
      jobId: 'job-oneoff-1',
      base: 'a'.repeat(40),
      tip: TIP,
      branch: fleetResolver.branchFor(TIP),
      trigger: 'conflict',
      conflictPaths: ['t/conflict.md'],
      agent: 'claude',
    };
    const started = await fleetResolver.start({ record, repoRoot: repo, commonDir, deps: effects });
    assert.equal(started.state, 'resolving', 'the resolver session started');

    // --- the invariant ----------------------------------------------------------------------------
    const automatic = db.prepare(`SELECT ctm_session_id AS id FROM session_queue_origin
      WHERE source_kind='automatic' AND root_ctm_session_id = ctm_session_id`).all();
    assert.equal(automatic.length, 2, 'the fixture produced two automatic roots (the fixer and the resolver)');
    assert.deepStrictEqual(automaticRootsWithoutLedgerRow(db), [], 'every automatic root has an oneoff_attempts row');

    // …and the rows carry the spawner/label each spawner promised.
    const rows = db.prepare('SELECT * FROM oneoff_attempts ORDER BY created_at ASC').all();
    assert.equal(rows.length, 2);
    const fixer = rows.find((row) => row.family === 'red_fixer');
    const resolver = rows.find((row) => row.family === 'fleet_resolver');
    assert.equal(fixer.spawner, 'merge_queue');
    assert.match(fixer.work_label, /^Fixing red on main( @ [0-9a-f]{0,12})?$/, 'the fixer label is the child label');
    assert.equal(fixer.state, 'running');
    assert.equal(resolver.spawner, 'fleet_sync');
    assert.match(resolver.work_label, /^Resolving sync conflict with origin @ [0-9a-f]{12}$/);
    assert.equal(resolver.state, 'running');
    assert.deepStrictEqual(JSON.parse(resolver.work_keys), [fleetResolver.jobKey(record)]);
  });
});

test('a resolver spawn that throws leaves NO automatic root unaccounted for', async () => {
  await withClonedDb(async () => {
    const db = dbModule.getDomainDb('core');
    const ledger = createOneOffLedger({ db });
    const repo = mkTmp('ctm-oneoff-repo-fail-');
    const commonDir = mkTmp('ctm-oneoff-common-fail-');
    const deps = {
      prepareWorkspace: async () => ({ cwd: path.join(repo, 'wt'), branch: 'sync/origin-bbbbbbbbbbbb' }),
      resolvePick: async () => ({ model: '', source: 'agent_default' }),
      createSession: async () => {
        const error = new Error('no slots available');
        error.code = 'no_slot';
        throw error;
      },
      ledger,
    };
    const TIP = 'c'.repeat(40);
    const record = {
      jobId: 'job-oneoff-2', base: 'a'.repeat(40), tip: TIP, branch: fleetResolver.branchFor(TIP),
      trigger: 'conflict', conflictPaths: ['t/conflict.md'], agent: 'claude',
    };
    const failed = await fleetResolver.start({ record, repoRoot: repo, commonDir, deps });
    assert.equal(failed.state, 'failed');
    assert.equal(failed.reason, 'no_slot', 'the resolver record keeps the error code');
    const row = db.prepare('SELECT * FROM oneoff_attempts').get();
    assert.equal(row.state, 'dropped');
    assert.equal(row.reason, 'spawn_failed:no_slot', 'the attempt ends dropped with the code');
    assert.equal(row.ctm_session_id, null, 'a failed spawn bound no session, so no automatic root exists');
    assert.deepStrictEqual(automaticRootsWithoutLedgerRow(db), []);
  });
});
