'use strict';
// The release-close rule: the release-close waits for the quarantine to be PROVEN inside V, split out of
// tests/landing-fix-sessions-nudge.test.js.
//
// This file exists because that suite sits at the 1500-line `lint/file-size.config.json` cap; this block
// was moved here VERBATIM (the repo's own remedy for a full file is a split, precedent:
// tests/landing-fix-claim-proof.test.js). The fixtures below are deliberately DUPLICATED from the original
// rather than imported, exactly as the nudge file's own header notes: a hidden cross-file dependency on
// another suite's module scope is worse than a duplicated cheap test helper.
//
// A fix request must not be release-closed before its quarantine is PROVEN inside V: `git merge-base
// --is-ancestor X X` exits 0, so without a strict-descent test a commit would count as its own
// ancestor (the `isAncestorMemo` `a === b` shortcut) and the queue could close a fix it had not yet
// landed. The rule (a fix request may be release-closed only when):
//   (a) V STRICTLY descends from `verifierTip` (`tip !== V` AND `isAncestor(tip, V)`), AND
//   (b) its quarantine is PROVEN inside V — EITHER (b1) the `quarantineJobId` job LANDED inside V
//       (`state:'landed'`, a non-empty `landedCommit` that is an ancestor of V), OR (b2) the quarantine
//       ledger read AT the request's `verifierTip` has an active row for one of the request's units (the
//       an audit: files ALREADY quarantined when the verify ran, so no job was minted —
//       `reason` null, `quarantineJobId` null, `advisory.ledgerNotHonoured`) — AND
//   (c) no unit is active in the ledger at V (`stillQuarantined`, unchanged).
// A missing `quarantineJobId`, a missing/unreadable job, a job that did not land, an unknown read, or no
// row at the tip ⇒ the request STAYS OPEN (fail closed: an open request costs a fixer session, a wrong
// close loses the fix). The no-`verifierTip` shapes (`overdue`, `quarantine_ledger`, export dest) keep
// their rules exactly.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const fixRequest = require('../lib/landing/fix-request');
const fixSessions = require('../lib/landing-fix-sessions');

// --- fixtures: copied verbatim from tests/landing-fix-sessions-nudge.test.js (see the header note) -------

const DAY = '2026-11-15';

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

/** A scratch landing world: `<repo>` is the injected "git common dir", `<repo>/landing` the root. */
function world() {
  const repo = mkTmp('ctm-red-fixer-');
  return { repo, root: path.join(repo, 'landing') };
}

/** `world()` with the landing root imported — these cases write `fence-state.json` before any request. */
function releaseWorld() {
  const w = world();
  fs.mkdirSync(w.root, { recursive: true });
  return w;
}

// The `git show <revision>:<path>` arm the release reader calls. `showFiles` is keyed by
// the repo-relative path (`tests/quarantine.json`); without it the checkout's own bytes are served (the
// steady state — the checkout IS V). A missing path throws, as `git show` exits non-zero; the reader reads
// that as "no ledger here", never as a release.
function showAt(repo, showFiles, spec) {
  const rel = String(spec || '').slice(String(spec || '').indexOf(':') + 1);
  if (showFiles) {
    const text = showFiles[rel];
    if (typeof text === 'string') return text;
  } else {
    const abs = path.join(repo, rel);
    if (fs.existsSync(abs)) return fs.readFileSync(abs, 'utf8');
  }
  throw new Error(`fatal: path '${rel}' does not exist in the requested revision`);
}

function unit(file, cases = ['a case']) {
  return { kind: 'test', identityKey: `test::${file}`, phase: '', file, cases, paths: [file] };
}

function writeRequest(root, { kind = 'fix_forward', file = 't/a.test.js', ...rest } = {}) {
  return fixRequest.writeFixRequest(root, { kind, units: [unit(file)], ...rest });
}

function readRequest(written) {
  return JSON.parse(fs.readFileSync(written.path, 'utf8'));
}

/** Recording stubs for every effect the tick reads (copied verbatim from the nudge suite). */
function effectsFor(calls, options = {}) {
  let sessions = 0;
  const effects = {
    prepareWorkspace: async (args) => {
      calls.push({ effect: 'prepareWorkspace', args });
      return { cwd: `${args.repoRoot}/fix-worktree`, branch: args.branchName };
    },
    resolvePick: async (args) => {
      calls.push({ effect: 'resolvePick', args });
      return { model: 'claude-opus-5-5', source: 'queue_policy', argv: ['--model', 'claude-opus-5-5'] };
    },
    createSession: async (args) => {
      calls.push({ effect: 'createSession', args });
      sessions += 1;
      return { sessionId: `fixer-${sessions}` };
    },
    sessionAlive: typeof options.sessionAlive === 'function' ? options.sessionAlive : () => false,
    sessionIdle: typeof options.sessionIdle === 'function' ? options.sessionIdle : () => false,
    sessionSpend: async (id) => {
      calls.push({ effect: 'sessionSpend', id });
      return { calls: typeof options.calls === 'function' ? options.calls(id) : (options.calls || 0), costMicros: 0 };
    },
    closeSession: async (id) => { calls.push({ effect: 'closeSession', id }); },
  };
  if (options.nudgeSession !== false) {
    effects.nudgeSession = async (id, opts) => {
      calls.push({ effect: 'nudgeSession', id, opts });
      return { sent: true };
    };
  }
  return effects;
}

// The ROOT quarantine ledger (`<repo>/tests/quarantine.json`) — the same discovery the reconciler uses
// (`tools/lib-repo-layout.js` `projectDirs`, never a spelled project dir).
function ledgerText(entries) {
  return `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;
}

const LEDGER_REL = path.join('tests', 'quarantine.json');

function writeQuarantineLedger(dir, entries) {
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tests', 'quarantine.json'), ledgerText(entries));
}

function quarantineEntry(file, test = 'a case') {
  return {
    file,
    test,
    evidence: 'tests/.deflake/known-flaky-20200102.json',
    owner: 'maintainer',
    created: '2026-11-15T00:00:00.000Z',
    expires: '2999-01-01T00:00:00.000Z',
  };
}

/** A runGit that mimics real git's `merge-base --is-ancestor`: a commit is its own ancestor, `pairs`
 *  names the (ancestor, descendant) relations that hold, and every other descent exits non-zero. */
function ancestryGit(repo, pairs = [], { showFiles = null, committedIso = `${DAY}T12:00:00.000Z` } = {}) {
  const related = new Set(pairs.map(([a, b]) => `${a}..${b}`));
  return async (args) => {
    if (args[0] === '--no-optional-locks' && args[1] === 'show' && args[2] === '-s') return committedIso;
    if (args[0] === '--no-optional-locks' && args[1] === 'show') return showAt(repo, showFiles, args[2]);
    if (args[0] === 'rev-parse' && args[1] === '--verify') throw new Error('exit 1');
    if (args[0] === 'rev-parse') return repo;
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
      const a = String(args[2]); const b = String(args[3]);
      if (a === b || related.has(`${a}..${b}`)) return '';
      throw new Error('exit 1');
    }
    throw new Error('exit 1');
  };
}

/**
 * Case (b2): `ancestryGit`, but `show <rev>:<path>` is served PER REVISION (`byRev[rev][rel]`), so the
 * ledger a read sees can DIFFER between the request's `verifierTip` and V — the b2 window (quarantined at
 * the tip, released by V). An unknown revision falls back to the checkout, exactly as `showAt` does.
 */
function revLedgerGit(repo, pairs = [], { byRev = {}, committedIso = `${DAY}T12:00:00.000Z` } = {}) {
  const related = new Set(pairs.map(([a, b]) => `${a}..${b}`));
  return async (args) => {
    if (args[0] === '--no-optional-locks' && args[1] === 'show' && args[2] === '-s') return committedIso;
    if (args[0] === '--no-optional-locks' && args[1] === 'show') {
      const spec = String(args[2] || '');
      const cut = spec.indexOf(':');
      const rel = cut >= 0 ? spec.slice(cut + 1) : spec;
      const files = byRev[cut >= 0 ? spec.slice(0, cut) : ''];
      if (files && typeof files[rel] === 'string') return files[rel];
      const abs = path.join(repo, rel);
      if (fs.existsSync(abs)) return fs.readFileSync(abs, 'utf8');
      throw new Error(`fatal: path '${rel}' does not exist in the requested revision`);
    }
    if (args[0] === 'rev-parse' && args[1] === '--verify') throw new Error('exit 1');
    if (args[0] === 'rev-parse') return repo;
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
      const a = String(args[2]); const b = String(args[3]);
      if (a === b || related.has(`${a}..${b}`)) return '';
      throw new Error('exit 1');
    }
    throw new Error('exit 1');
  };
}

/** The landing job record case (b1) reads: `<root>/jobs/<id>.json` (contract-1, as `queue.readJob` asserts). */
function writeJob(root, job) {
  fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'jobs', `${job.id}.json`), JSON.stringify({ contract: 1, ...job }));
}

const RELEASED = { reason: 'released', by: 'landing-fix-sessions', at: `${DAY}T12:00:00.000Z` };

describe('createFixSessionTick — release-close waits for the quarantine to be proven in V', () => {
  test('a quarantine_fix whose verifierTip == V (quarantine not landed) stays OPEN', async () => {
    const { repo, root } = releaseWorld();
    fixSessions._resetAncestryMemoForTests();
    const V = 'd'.repeat(40);
    // V == the request’s own `verifierTip`, the ledger at V names no row for
    // the request's file, and its `land-quarantine/*` job is still RUNNING.
    const req = writeRequest(root, {
      kind: 'quarantine_fix', file: 'tests/race.test.js', verifierTip: V, quarantineJobId: '01zzzzzzzzzzzzzz',
    });
    writeQuarantineLedger(repo, [quarantineEntry('tests/other.test.js')]);
    writeJob(root, { id: '01zzzzzzzzzzzzzz', kind: 'quarantine', state: 'running', branch: 'land-quarantine/x' });
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: V, lastVerdict: 'FAIL' }));

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: ancestryGit(repo),
      now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();

    assert.strictEqual(readRequest(req).closed, undefined,
      'tip === V is not proof the quarantine landed — the request stays open');
  });

  test('V strictly past verifierTip but the quarantine job has not landed stays OPEN', async () => {
    const { repo, root } = releaseWorld();
    fixSessions._resetAncestryMemoForTests();
    const tip = 'a'.repeat(40); const V = 'd'.repeat(40);
    const req = writeRequest(root, {
      kind: 'quarantine_fix', file: 'tests/behind.test.js', verifierTip: tip, quarantineJobId: 'job-behind',
    });
    writeQuarantineLedger(repo, []);
    writeJob(root, { id: 'job-behind', kind: 'quarantine', state: 'running' });
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: V }));

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: ancestryGit(repo, [[tip, V]]),
      now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();

    assert.strictEqual(readRequest(req).closed, undefined,
      'a strictly-descended fence is not enough while the quarantine job has not landed');
  });

  test('quarantine landed in V (landedCommit ancestor of V) and rows absent at V closes released', async () => {
    const { repo, root } = releaseWorld();
    fixSessions._resetAncestryMemoForTests();
    const tip = 'b'.repeat(40); const V = 'd'.repeat(40); const landed = 'c'.repeat(40);
    const req = writeRequest(root, {
      kind: 'quarantine_fix', file: 'tests/landed.test.js', verifierTip: tip, quarantineJobId: 'job-landed',
    });
    writeQuarantineLedger(repo, []);
    writeJob(root, {
      id: 'job-landed', kind: 'quarantine', state: 'landed', landedCommit: landed,
      branch: 'land-quarantine/0000000000000001-ctm',
    });
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: V }));

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }),
      runGit: ancestryGit(repo, [[tip, V], [landed, V]]), now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();

    assert.deepStrictEqual(readRequest(req).closed, RELEASED,
      '(b1): a landed quarantine inside V with no active row at V is a real release');
  });

  test('quarantine landed in V but rows still present at V stays OPEN', async () => {
    const { repo, root } = releaseWorld();
    fixSessions._resetAncestryMemoForTests();
    const tip = 'c'.repeat(40); const V = 'e'.repeat(40); const landed = '1'.repeat(40);
    const req = writeRequest(root, {
      kind: 'quarantine_fix', file: 'tests/still-row.test.js', verifierTip: tip, quarantineJobId: 'job-row',
    });
    writeQuarantineLedger(repo, [quarantineEntry('tests/still-row.test.js')]);
    writeJob(root, { id: 'job-row', kind: 'quarantine', state: 'landed', landedCommit: landed });
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: V }));

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }),
      runGit: ancestryGit(repo, [[tip, V], [landed, V]]), now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();

    assert.strictEqual(readRequest(req).closed, undefined,
      '(c) a unit still ACTIVE at V was skipped by V\'s verify, so the request stays open');
  });

  test('no quarantineJobId and no rows at verifierTip stays OPEN', async () => {
    const { repo, root } = releaseWorld();
    fixSessions._resetAncestryMemoForTests();
    const tip = '2'.repeat(40); const V = 'd'.repeat(40);
    const req = writeRequest(root, { kind: 'quarantine_fix', file: 'tests/no-job.test.js', verifierTip: tip });
    writeQuarantineLedger(repo, []);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: V }));

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: ancestryGit(repo, [[tip, V]]),
      now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();

    assert.strictEqual(readRequest(req).closed, undefined,
      'no `quarantineJobId` and no row at `verifierTip` is no proof the quarantine landed — fail closed');
  });

  test('no quarantineJobId but rows active at verifierTip and gone at V closes released (ledgerNotHonoured)', async () => {
    const { repo, root } = releaseWorld();
    fixSessions._resetAncestryMemoForTests();
    const tip = 'a'.repeat(40); const V = 'd'.repeat(40);
    const file = 'tests/not-honoured.test.js';
    // The audit shape: no `quarantineJobId` was minted because the file was ALREADY in the
    // ledger when the verify ran; the ledger AT the tip quarantines it and V has released it.
    const req = writeRequest(root, {
      kind: 'quarantine_fix', file, verifierTip: tip, advisory: { ledgerNotHonoured: [file] },
    });
    writeQuarantineLedger(repo, []); // the checkout has NO row
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: V }));
    const byRev = {
      [tip]: { [LEDGER_REL]: ledgerText([quarantineEntry(file)]) }, // quarantined when the verify ran
      [V]: { [LEDGER_REL]: ledgerText([]) }, // released by V
    };

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }),
      runGit: revLedgerGit(repo, [[tip, V]], { byRev }), now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();

    assert.deepStrictEqual(readRequest(req).closed, RELEASED,
      '(b2): a file quarantined at its verifierTip and released by V is a real release');
  });

  test('verifierTip == V stays OPEN even when rows are active at the tip', async () => {
    const { repo, root } = releaseWorld();
    fixSessions._resetAncestryMemoForTests();
    const V = 'd'.repeat(40);
    const file = 'tests/same-tip.test.js';
    const req = writeRequest(root, {
      kind: 'quarantine_fix', file, verifierTip: V, advisory: { ledgerNotHonoured: [file] },
    });
    writeQuarantineLedger(repo, []);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: V }));
    const byRev = { [V]: { [LEDGER_REL]: ledgerText([quarantineEntry(file)]) } }; // rows ACTIVE at tip == V

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }),
      runGit: revLedgerGit(repo, [], { byRev }), now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();

    assert.strictEqual(readRequest(req).closed, undefined,
      '(a): tip === V is the pre-landing window — active rows there never release it (strict descent)');
  });
});

// --- an OPEN overdue ALARM whose row is gone from the LANDING TARGET closes at once ---
//
// A test-booted CTM server in an OLD worktree (code from before the release-close) shares
// this repository's `<git common dir>/landing` store and re-minted `quarantine_fix` ALARMS (`reason:
// 'overdue'`, unit phase `'overdue'`) from its own stale `tests/quarantine.json` for rows main released on
// re-mint (reopened many times). The release-close could not retire a fresh
// re-mint until V was committed after its new `createdAt`.
// An alarm is decided on the LANDING TARGET's own ledger read and closed `row_absent_at_target` with a
// `checked` stamp naming the ref and ledgers read. It FAILS CLOSED: an unknown read closes nothing, a row
// still live at the target keeps the alarm open, and a DISPATCH request carrying the `overdue` stamp is
// untouched.
const reconcile = require('../lib/landing/quarantine-reconcile');

describe('createFixSessionTick — an overdue ALARM gone from the LANDING TARGET closes at once', () => {
  const V = 'd'.repeat(40);
  const FILE = 'tests/stale-overdue-alarm.test.js';
  const CASE = 'a case nobody ever released';
  // V's committer instant PREDATES every alarm written here: the alarm-lag window.
  const V_OLDER_THAN_ALARM = `${DAY}T12:00:00.000Z`;

  function alarmWrite(root) {
    return fixRequest.writeFixRequest(root, {
      kind: 'quarantine_fix',
      units: [reconcile.overdueUnitFor({ repoFile: FILE, test: CASE })],
      evidence: reconcile.overdueEvidenceFor({ repoFile: FILE, test: CASE, ledgerRel: LEDGER_REL }),
      reason: reconcile.OVERDUE_REASON,
      reopenClosed: true,
    });
  }

  /** The fixture shape: an alarm that was CLOSED and then re-minted by an OLD checkout's stale ledger. */
  async function reopenedAlarm(root) {
    const first = alarmWrite(root);
    const closed = await fixRequest.closeFixRequest(root, first.id, { reason: 'released', by: 'landing-fix-sessions' });
    assert.strictEqual(closed.code, 'closed', 'setup: the first close lands');
    const again = alarmWrite(root);
    assert.strictEqual(again.reopened, true, 'setup: the stale re-mint REOPENS the closed alarm');
    return again;
  }

  function tickFor(repo, runGit, extra = {}) {
    return fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit,
      readLandingTarget: async () => 'main',
      now: () => Date.parse(`${DAY}T12:00:00Z`), ...extra,
    });
  }

  test('the row is GONE at the landing target ⇒ the alarm closes `row_absent_at_target` on the next pass', async () => {
    const { repo, root } = releaseWorld();
    fixSessions._resetAncestryMemoForTests();
    const alarm = await reopenedAlarm(root);
    // The STALE WORKING TREE still carries the row (the old checkout's ledger); the target's ledger does not.
    writeQuarantineLedger(repo, [quarantineEntry(FILE, CASE)]);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: V }));
    const byRev = { [V]: { [LEDGER_REL]: ledgerText([]) }, 'refs/heads/main': { [LEDGER_REL]: ledgerText([]) } };

    await tickFor(repo, revLedgerGit(repo, [], { byRev, committedIso: V_OLDER_THAN_ALARM })).tick();

    const closed = readRequest(alarm).closed;
    assert.ok(closed, 'the alarm is closed on this very pass — no fence pass, no verifier pass');
    assert.strictEqual(closed.reason, 'row_absent_at_target', 'the close names the stale write');
    assert.strictEqual(closed.by, 'landing-fix-sessions');
    assert.strictEqual(closed.checked.ref, 'refs/heads/main', 'the close records the ref it read');
    assert.ok(closed.checked.ledgers.map((p) => path.normalize(p)).includes(path.normalize(LEDGER_REL)),
      `the close records the ledger it read (got ${JSON.stringify(closed.checked.ledgers)})`);
    assert.strictEqual(fixRequest.CLAIM_REASONS.includes(closed.reason), false, 'the close claims no fix');
  });

  test('the row is STILL LIVE at the landing target ⇒ the alarm stays OPEN', async () => {
    const { repo, root } = releaseWorld();
    fixSessions._resetAncestryMemoForTests();
    const alarm = await reopenedAlarm(root);
    writeQuarantineLedger(repo, []);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: V }));
    const byRev = {
      [V]: { [LEDGER_REL]: ledgerText([]) },
      'refs/heads/main': { [LEDGER_REL]: ledgerText([quarantineEntry(FILE, CASE)]) },
    };

    await tickFor(repo, revLedgerGit(repo, [], { byRev, committedIso: V_OLDER_THAN_ALARM })).tick();

    assert.strictEqual(readRequest(alarm).closed, undefined,
      'a row the target still names keeps the alarm open — the target read is its ONLY authority');
  });

  test('an UNKNOWN target read (unresolvable policy) closes NOTHING', async () => {
    const { repo, root } = releaseWorld();
    fixSessions._resetAncestryMemoForTests();
    const alarm = await reopenedAlarm(root);
    writeQuarantineLedger(repo, []);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: V }));
    const byRev = { [V]: { [LEDGER_REL]: ledgerText([]) } };

    await tickFor(repo, revLedgerGit(repo, [], { byRev, committedIso: V_OLDER_THAN_ALARM }), {
      readLandingTarget: async () => { throw new Error('policy unreadable'); },
    }).tick();

    assert.strictEqual(readRequest(alarm).closed, undefined,
      'a read this build cannot complete proves nothing — the alarm stays open (fail closed)');
  });

  test('a DISPATCH request CARRYING the `overdue` stamp is never closed through this path', async () => {
    const { repo, root } = releaseWorld();
    fixSessions._resetAncestryMemoForTests();
    const dispatch = writeRequest(root, { kind: 'quarantine_fix', file: FILE, reason: 'quarantine_ledger' });
    await fixRequest.recordEscalated(root, dispatch.id, { reason: reconcile.OVERDUE_REASON });
    writeQuarantineLedger(repo, []);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: V }));
    const byRev = { [V]: { [LEDGER_REL]: ledgerText([]) }, 'refs/heads/main': { [LEDGER_REL]: ledgerText([]) } };

    await tickFor(repo, revLedgerGit(repo, [], { byRev, committedIso: V_OLDER_THAN_ALARM })).tick();

    const closed = readRequest(dispatch).closed;
    assert.ok(!closed || closed.reason !== 'row_absent_at_target',
      'its unit is the DISPATCH phase, not the alarm phase — its release stays the release close\'s, gated on the fence');
  });
});

describe('the alarm predicates themselves', () => {
  const alarm = (over = {}) => ({
    id: 'a1', kind: 'quarantine_fix', reason: 'overdue',
    units: [{ phase: 'overdue', file: 'tests/a.test.js', cases: ['x'] }], ...over,
  });

  test('isOverdueAlarm reads the alarm shape only — never a dispatch request that carries the stamp', () => {
    assert.strictEqual(fixRequest.isOverdueAlarm(alarm()), true);
    assert.strictEqual(fixRequest.isOverdueAlarm(alarm({ reason: null, escalated: { reason: 'overdue' } })), true);
    assert.strictEqual(fixRequest.isOverdueAlarm(alarm({ units: [{ phase: '', file: 'f' }] })), false);
    assert.strictEqual(fixRequest.isOverdueAlarm(alarm({ verifierTip: 'a'.repeat(40) })), false);
    assert.strictEqual(fixRequest.isOverdueAlarm(alarm({ reason: 'quarantine_ledger' })), false);
    assert.strictEqual(fixRequest.isOverdueAlarm(null), false);
  });

  test('overdueAlarmReleasedAtTarget is FILE-level and fails closed', () => {
    const other = { known: true, active: [{ repoFile: 'tests/other.test.js' }] };
    assert.strictEqual(fixRequest.overdueAlarmReleasedAtTarget(alarm(), other), true);
    assert.strictEqual(fixRequest.overdueAlarmReleasedAtTarget(alarm(), { known: true, active: [{ repoFile: 'tests/a.test.js' }] }), false);
    assert.strictEqual(fixRequest.overdueAlarmReleasedAtTarget(alarm(), { known: false, active: [] }), false);
    assert.strictEqual(fixRequest.overdueAlarmReleasedAtTarget(alarm(), null), false);
    assert.strictEqual(fixRequest.overdueAlarmReleasedAtTarget(alarm({ units: [] }), other), false);
    assert.strictEqual(fixRequest.overdueAlarmReleasedAtTarget(alarm({ verifierTip: 'a'.repeat(40) }), other), false);
  });

  test('alarmReleaseCheck names the ref and ledgers, and refuses a read with no ref', () => {
    assert.deepStrictEqual(fixRequest.alarmReleaseCheck({ known: true, rev: 'refs/heads/main', ledgers: ['tests/quarantine.json'], destLedgers: [] }),
      { ref: 'refs/heads/main', ledgers: ['tests/quarantine.json'] });
    assert.strictEqual(fixRequest.alarmReleaseCheck({ known: true, ledgers: ['tests/quarantine.json'] }), null);
    assert.strictEqual(fixRequest.alarmReleaseCheck(null), null);
  });
});

// --- fixture-remint: the consumer-side defer of a stale quarantine_fix, folded in here because
// the tests/ tier is at its file-count ceiling. Wrapped in a block so its fixtures (copied, like this file's
// own, rather than shared) stay scoped to these cases. See lib/landing/quarantine-target-defer.js.
{
// fixture-remint: the CONSUMER-side defer of a `quarantine_fix` whose quarantine row is not
// live at the landing target (`lib/landing/quarantine-target-defer.js`, wired into the red-fixer tick in
// `lib/landing-fix-sessions/parts/02-is-ancestor.js`).
//
// THE GAP these cases pin: an OLD checkout's CTM server can still re-mint a FRESH open `quarantine_fix`
// (reason `quarantine_ledger`, no `verifierTip`, `createdAt` = now) for a file whose quarantine row the
// landing target released days ago. The release close cannot retire it (V's committer time is not later
// than the request's own `createdAt`) and nothing in the plan/claim/spawn path reads the ledgers, so the
// tick spawned one wasted fixer per re-mint. The tick now DEFERS such a request — hands the planner a list
// WITHOUT it — and writes NOTHING; the release close still retires it once V passes it.
//
// Unit tier: every effect is stubbed (no session, no port, no network, no git process — the one git read is
// injected), and everything runs over `os.tmpdir()` scratch roots (nothing is written in the tree).
const quarantineTargetDefer = require('../lib/landing/quarantine-target-defer');

const DAY = '2026-11-15';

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

/** A scratch landing world: `<repo>` is the injected "git common dir", `<repo>/landing` the root. */
function world() {
  const repo = mkTmp('ctm-quarantine-target-defer-');
  return { repo, root: path.join(repo, 'landing') };
}

function unit(file, cases = ['a case']) {
  return { kind: 'test', identityKey: `test::${file}`, phase: '', file, cases, paths: [file] };
}

function writeRequest(root, { kind = 'fix_forward', file = 't/a.test.js', ...rest } = {}) {
  return fixRequest.writeFixRequest(root, { kind, units: [unit(file)], ...rest });
}

function readRequest(written) {
  return JSON.parse(fs.readFileSync(written.path, 'utf8'));
}

/** Recording stubs for every effect the tick reads — no session is ever created for real. */
function effectsFor(calls, options = {}) {
  let sessions = 0;
  return {
    prepareWorkspace: async (args) => {
      calls.push({ effect: 'prepareWorkspace', args });
      return { cwd: `${args.repoRoot}/fix-worktree`, branch: args.branchName };
    },
    resolvePick: async (args) => {
      calls.push({ effect: 'resolvePick', args });
      return { model: 'claude-opus-5-5', source: 'queue_policy', argv: ['--model', 'claude-opus-5-5'] };
    },
    createSession: async (args) => {
      calls.push({ effect: 'createSession', args });
      sessions += 1;
      return { sessionId: `fixer-${sessions}` };
    },
    sessionAlive: typeof options.sessionAlive === 'function' ? options.sessionAlive : () => false,
    sessionIdle: typeof options.sessionIdle === 'function' ? options.sessionIdle : () => false,
    sessionSpend: async (id) => {
      calls.push({ effect: 'sessionSpend', id });
      return { calls: typeof options.calls === 'function' ? options.calls(id) : (options.calls || 0), costMicros: 0 };
    },
    closeSession: async (id) => { calls.push({ effect: 'closeSession', id }); },
  };
}

function createdSessions(calls) {
  return calls.filter((call) => call.effect === 'createSession');
}

// --- the TICK wiring: a stale re-mint is deferred, never closed ---------------------------------------

describe('createFixSessionTick — a quarantine_fix not live at the landing target is DEFERRED, never closed', () => {
  const TIP_LEDGER = path.posix.join('tests', 'quarantine.json');
  const AT_MAIN = { readLandingTarget: async () => 'main' };

  // A schema-complete ledger entry (`tools/quarantine-lib.js#REQUIRED_FIELDS`) for a far-future expiry.
  function ledgerEntry(file, test = 'a case') {
    return { file, test, evidence: 'tests/.deflake/x.log', owner: 'example-program', created: `${DAY}T11:00:00Z`, expires: '2099-01-01' };
  }

  // The injected git runner: `git show <rev>:tests/quarantine.json` answers the LANDING TARGET's ledger
  // (`entries`, or nothing when `null`), every other call answers the scratch checkout. No git process.
  function fakeGitTarget(repo, entries) {
    const calls = [];
    const runGit = async (args, options) => {
      calls.push({ args, cwd: options && options.cwd });
      const spec = String(args[args.length - 1] || '');
      if (args.includes('show') && spec.includes(':')) {
        const rel = spec.slice(spec.indexOf(':') + 1);
        if (entries && rel === TIP_LEDGER) return JSON.stringify({ entries });
        throw new Error(`fatal: path '${rel}' does not exist`);
      }
      if (args[0] === 'rev-parse' && args[1] === '--verify') throw new Error('fatal: not a valid ref');
      return repo;
    };
    return { runGit, calls };
  }

  // The stale re-mint: a quarantine_fix written for a released row, with no verifierTip and no fixer stamp.
  function staleRequest(root) {
    return writeRequest(root, { kind: 'quarantine_fix', file: 't/stale.test.js', reason: 'quarantine_ledger' });
  }

  test('1. the row is GONE at the target → no spawn, and the record is neither closed nor written', async () => {
    const { repo, root } = world();
    const written = staleRequest(root);
    const calls = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor(calls), runGit: fakeGitTarget(repo, []).runGit, ...AT_MAIN,
    });
    const acted = await tick.tick();
    assert.deepStrictEqual(createdSessions(calls), [], 'no fixer is spawned for a row the target released');
    assert.deepStrictEqual(acted, [], 'the pass acts on nothing');
    const record = readRequest(written);
    assert.strictEqual(record.closed, undefined, 'the stale request is DEFERRED, never closed');
    assert.strictEqual(record.fixer, undefined, 'and never stamped with a fixer');
  });

  test('2. the row is LIVE at the target → spawned as today', async () => {
    const { repo, root } = world();
    const written = staleRequest(root);
    const calls = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor(calls), runGit: fakeGitTarget(repo, [ledgerEntry('t/stale.test.js')]).runGit, ...AT_MAIN,
    });
    const acted = await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1, 'a live row still gets its fixer');
    assert.deepStrictEqual(acted, [written.id]);
  });

  test('3. an UNKNOWN read (known:false) defers nothing → spawned as today', async () => {
    const { repo, root } = world();
    const written = staleRequest(root);
    const calls = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor(calls), runGit: fakeGitTarget(repo, null).runGit, ...AT_MAIN,
    });
    const acted = await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1, 'a read that proves nothing never withholds a request');
    assert.deepStrictEqual(acted, [written.id]);
  });

  test('4. a request with a LIVE fixer attempt is still handed to the planner (never filtered)', async () => {
    const { repo, root } = world();
    const written = staleRequest(root);
    await fixRequest.recordAttempt(root, written.id, { sessionId: 'live-1', attempt: 1, at: `${DAY}T00:00:00.000Z`, outcome: 'started' });
    const seen = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([]), runGit: fakeGitTarget(repo, []).runGit, ...AT_MAIN,
      planFixerImpl: (requests, ...rest) => { seen.push(...requests.map((r) => r.id)); return fixSessions.planFixer(requests, ...rest); },
    });
    await tick.tick();
    assert.ok(seen.includes(written.id), 'the planner must still see the request to end/escalate its attempt');
  });

  test('5. a non-quarantine_fix request is never filtered', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { kind: 'fix_forward', file: 't/other.test.js' });
    const seen = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([]), runGit: fakeGitTarget(repo, []).runGit, ...AT_MAIN,
      planFixerImpl: (requests, ...rest) => { seen.push(...requests.map((r) => r.id)); return fixSessions.planFixer(requests, ...rest); },
    });
    await tick.tick();
    assert.ok(seen.includes(written.id), 'a fix_forward request is always handed to the planner');
  });
});

// --- the HELPER itself ---------------------------------------------------------------------------------

describe('quarantine-target-defer — the helper itself', () => {
  const quiet = { warn() {}, log() {} };
  const readerOf = (read) => async () => read;
  const request = (over = {}) => ({ id: 'r1', kind: 'quarantine_fix', reason: 'quarantine_ledger', units: [unit('t/a.test.js')], ...over });

  test('defers ONLY a re-minted request with no row and no live attempt; keeps the rest', async () => {
    const stale = request();
    const live = request({ id: 'r2', units: [unit('t/live.test.js')] });
    const stamped = request({ id: 'r3', fixer: { sessionId: 's', attempt: 1 } });
    const other = request({ id: 'r4', kind: 'fix_forward', reason: null });
    const closed = request({ id: 'r5', closed: { reason: 'released', by: 'x', at: `${DAY}T00:00:00.000Z` } });
    const res = await quarantineTargetDefer.deferUnliveQuarantineRequests([stale, live, stamped, other, closed], {
      readAtTarget: readerOf({ known: true, active: [{ repoFile: 't/live.test.js', test: 'x' }] }), logger: quiet,
    });
    assert.deepStrictEqual(res.deferred, ['r1']);
    assert.deepStrictEqual(res.kept.map((r) => r.id), ['r2', 'r3', 'r4', 'r5']);
    assert.strictEqual(res.known, true);
  });

  test('an unknown read, a throw, a missing reader, and a wrong reason all defer NOTHING', async () => {
    const stale = request();
    const noReason = request({ id: 'r2', reason: null });
    const unknown = await quarantineTargetDefer.deferUnliveQuarantineRequests([stale], { readAtTarget: readerOf({ known: false, active: [] }), logger: quiet });
    const threw = await quarantineTargetDefer.deferUnliveQuarantineRequests([stale], { readAtTarget: async () => { throw new Error('no git'); }, logger: quiet });
    const none = await quarantineTargetDefer.deferUnliveQuarantineRequests([stale], { readAtTarget: null, logger: quiet });
    const wrong = await quarantineTargetDefer.deferUnliveQuarantineRequests([noReason], { readAtTarget: readerOf({ known: true, active: [] }), logger: quiet });
    for (const res of [unknown, threw, none, wrong]) assert.deepStrictEqual(res.deferred, [], 'nothing is ever deferred without proof');
    assert.strictEqual(unknown.known, false);
    assert.deepStrictEqual(wrong.kept.map((r) => r.id), ['r2'], 'a request with no re-mint reason is handed on untouched');
  });

  test('a request naming no units is never called released', async () => {
    const res = await quarantineTargetDefer.deferUnliveQuarantineRequests([request({ units: [] })], {
      readAtTarget: readerOf({ known: true, active: [] }), logger: quiet,
    });
    assert.deepStrictEqual(res.deferred, []);
  });

  test('logs ONE line naming the count and ids (no paths) when anything is deferred', async () => {
    const lines = [];
    const logger = { log: (line) => lines.push(String(line)), warn: () => {} };
    await quarantineTargetDefer.deferUnliveQuarantineRequests([request(), request({ id: 'r2', units: [unit('t/b.test.js')] })], {
      readAtTarget: readerOf({ known: true, active: [] }), logger,
    });
    assert.strictEqual(lines.length, 1);
    assert.match(lines[0], /deferred 2 stale quarantine_fix request\(s\)/);
    assert.ok(lines[0].includes('r1') && lines[0].includes('r2'));
  });

  test('isDeferCandidate reads exactly the re-minted, open, unstamped shape', () => {
    assert.strictEqual(quarantineTargetDefer.isDeferCandidate(request()), true);
    assert.strictEqual(quarantineTargetDefer.isDeferCandidate(request({ fixer: { sessionId: 's' } })), false);
    assert.strictEqual(quarantineTargetDefer.isDeferCandidate(request({ kind: 'fix_forward' })), false);
    // The re-mint carried `overdue` from a landing-target ledger: deferrable.
    assert.strictEqual(quarantineTargetDefer.isDeferCandidate(request({ reason: 'overdue', evidence: { ledger: 'tests/quarantine.json' } })), true);
    // A destination-ledger overdue row is judged against the destination, never deferred here.
    assert.strictEqual(quarantineTargetDefer.isDeferCandidate(request({ reason: 'overdue', evidence: { ledger: 'tools/export/quarantine/oss/quarantine.json' } })), false);
    assert.strictEqual(quarantineTargetDefer.isDeferCandidate(request({ reason: 'export dest quarantine oss' })), false);
    assert.strictEqual(quarantineTargetDefer.isDeferCandidate(request({ closed: { reason: 'x' } })), false);
    assert.strictEqual(quarantineTargetDefer.isDeferCandidate(null), false);
  });
});
}
