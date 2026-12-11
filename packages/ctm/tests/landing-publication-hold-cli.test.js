'use strict';

// @test-inputs: ../lib/landing/publication-hold-cli.js ../lib/landing/publication-hold-queue.js ../lib/landing/publication-hold-ledger.js ../lib/program/hold-reseed.js ../lib/program/hold-propagate.js ../lib/landing/hold-ledger-cli.js ../lib/landing/unaccounted-alarm.js ../lib/landing/target-publish-policy-async.js ../../../tools/program-precheck-mode.js ../lib/program/lane-marker.js ../bin/land.js ../lib/landing/resolve-cli.js ../lib/api/landing.js ../lib/api/program-publication-hold.js

// The CLI-side guard the `land submit` / `land resolve` processes run, plus the ENTRY-INVENTORY pin:
//
//   * `laneHoldOf` reads the lane marker the checkout's own git dir carries (the same rule
//     lib/program/lane-marker.js writes it by) and believes it only for the branch being submitted;
//   * `assertNotPublicationHeld` passes outside the hold's scope, admits a submit the SERVER proved (the
//     `CTM_LANDING_PUBLICATION_ADMISSION` env pair), and otherwise throws the typed
//     `program_publication_held` refusal;
//   * a marker that CARRIES `publicationHold` is still read exactly as before by the hook's own
//     reader (tools/program-precheck-mode.js ignores unknown keys);
//   * `cmdSubmit`/`cmdResolve` really call the guard, and `handleLandingSubmit` calls its guard dep
//     BEFORE `runLandSubmit` — so a lane-reachable enqueue verb added later without the call fails here.
//
// Tier: unit. Plain directories under os.tmpdir() built with fs alone — no `git`, no child process, no
// port. `process.env` is set only inside the one flag test and restored in the same test.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, describe } = require('node:test');

const {
  laneHoldOf, assertNotPublicationHeld, admissionFromEnv, programFromEnv, MARKER_FILENAME, ADMISSION_ENV, PROGRAM_ENV,
} = require('../lib/landing/publication-hold-cli');
const { writeLaneMarker } = require('../lib/program/lane-marker');
const { NEXT_STEP } = require('../lib/program/publication-hold');
const precheck = require('../../../tools/program-precheck-mode');

const PROGRAM = 'prg_0123456789abcdef';
const TICKET = 'lane_0123456789abcdef';
const BRANCH = 'lane-one-abc123';
const TEMP_DIRS = [];

function tempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TEMP_DIRS.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

/** A checkout whose `.git` is a real directory, with a raw marker written straight to disk. */
function checkoutWithMarker(publicationHold, overrides = {}) {
  const dir = tempDir('ctm-hold-cli-');
  fs.mkdirSync(path.join(dir, '.git'));
  const marker = {
    version: 1, programId: PROGRAM, ticketId: TICKET, branch: BRANCH, atMs: 1762387200000,
    ...(publicationHold === undefined ? {} : { publicationHold }),
    ...overrides,
  };
  fs.writeFileSync(path.join(dir, '.git', MARKER_FILENAME), JSON.stringify(marker, null, 2), 'utf8');
  return dir;
}

const HELD = { held: true, at: '2026-11-24T00:00:00.000Z', reason: 'freeze' };
const PUBLISH_AUTO = { remote: 'origin', branch: 'main', auto: true };

// --- laneHoldOf -------------------------------------------------------------------------------------

describe('laneHoldOf', () => {
  test('no marker -> null', async () => {
    const dir = tempDir('ctm-hold-none-');
    fs.mkdirSync(path.join(dir, '.git'));
    assert.equal(await laneHoldOf(dir, BRANCH), null);
  });

  test('not a checkout -> null', async () => {
    assert.equal(await laneHoldOf(tempDir('ctm-hold-bare-'), BRANCH), null);
  });

  test('a held marker naming this branch is read whole', async () => {
    const dir = checkoutWithMarker(HELD);
    const out = await laneHoldOf(dir, BRANCH);
    assert.equal(out.programId, PROGRAM);
    assert.equal(out.ticketId, TICKET);
    assert.equal(out.held, true);
    assert.equal(out.branch, BRANCH);
  });

  test('a marker that names ANOTHER branch is not believed', async () => {
    const dir = checkoutWithMarker(HELD);
    assert.equal(await laneHoldOf(dir, 'other-branch'), null);
  });

  test('a marker with no publicationHold reads held:false', async () => {
    const dir = checkoutWithMarker(undefined);
    const out = await laneHoldOf(dir, BRANCH);
    assert.equal(out.held, false);
    assert.equal(out.publicationHold, null);
  });

  test('a linked-worktree `gitdir:` pointer file is followed', async () => {
    const dir = tempDir('ctm-hold-linked-');
    const gitDir = path.join(dir, 'real-git-dir');
    fs.mkdirSync(gitDir);
    fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${gitDir}\n`, 'utf8');
    fs.writeFileSync(path.join(gitDir, MARKER_FILENAME), JSON.stringify({ version: 1, programId: PROGRAM, ticketId: TICKET, branch: BRANCH, publicationHold: HELD }), 'utf8');
    const out = await laneHoldOf(dir, BRANCH);
    assert.equal(out.held, true);
    assert.equal(out.programId, PROGRAM);
  });
});

// --- admissionFromEnv -------------------------------------------------------------------------------

describe('admissionFromEnv', () => {
  test('a grant admission naming a program parses', () => {
    const env = { [ADMISSION_ENV]: JSON.stringify({ kind: 'grant', grantId: 'g-1', standing: true, programId: PROGRAM }) };
    assert.deepEqual(admissionFromEnv(env), { kind: 'grant', grantId: 'g-1', standing: true, programId: PROGRAM });
  });

  test('malformed JSON, a wrong kind and a missing programId are all no admission', () => {
    assert.equal(admissionFromEnv({ [ADMISSION_ENV]: '{not json' }), null);
    assert.equal(admissionFromEnv({ [ADMISSION_ENV]: JSON.stringify({ kind: 'read', programId: PROGRAM }) }), null);
    assert.equal(admissionFromEnv({ [ADMISSION_ENV]: JSON.stringify({ kind: 'grant' }) }), null);
  });
});

// --- the program stamp a batch's own `land submit` child reads ---------------------------

describe('programFromEnv (the batch env stamp)', () => {
  test('{"id"} parses; a missing/blank id, arrays and malformed JSON are all no stamp', () => {
    assert.deepEqual(programFromEnv({ [PROGRAM_ENV]: JSON.stringify({ id: PROGRAM }) }), { id: PROGRAM, ticketId: '' });
    assert.deepEqual(programFromEnv({ [PROGRAM_ENV]: JSON.stringify({ id: PROGRAM, ticketId: TICKET }) }), { id: PROGRAM, ticketId: TICKET });
    assert.equal(programFromEnv({ [PROGRAM_ENV]: JSON.stringify({ id: '   ' }) }), null);
    assert.equal(programFromEnv({ [PROGRAM_ENV]: JSON.stringify({}) }), null);
    assert.equal(programFromEnv({ [PROGRAM_ENV]: JSON.stringify([PROGRAM]) }), null);
    assert.equal(programFromEnv({ [PROGRAM_ENV]: '{not json' }), null);
    assert.equal(programFromEnv({}), null);
  });

  test('a NO-marker submit still stamps the batch env\'s program', async () => {
    // A batch job runs from the CTM checkout: no lane marker, so the env is the only program identity.
    const dir = tempDir('ctm-hold-batchenv-');
    fs.mkdirSync(path.join(dir, '.git'));
    const env = { [PROGRAM_ENV]: JSON.stringify({ id: PROGRAM }) };
    assert.deepEqual(
      await assertNotPublicationHeld({ cwd: dir, branch: 'program-batch/b_1', config: { publish: PUBLISH_AUTO }, env }),
      { program: { id: PROGRAM, ticketId: '' } },
    );
  });

  test('the lane MARKER wins over the env when both name a program', async () => {
    const dir = checkoutWithMarker(undefined);
    const env = { [PROGRAM_ENV]: JSON.stringify({ id: 'prg_other' }) };
    const out = await assertNotPublicationHeld({ cwd: dir, branch: BRANCH, config: { publish: PUBLISH_AUTO }, env });
    assert.equal(out.program.id, PROGRAM, 'the marker is believed, not the env');
  });
});

// --- assertNotPublicationHeld ----------------------------------------------------------------------

describe('assertNotPublicationHeld', () => {
  test('no marker -> null (unchanged behaviour)', async () => {
    const dir = tempDir('ctm-hold-pass-');
    fs.mkdirSync(path.join(dir, '.git'));
    assert.equal(await assertNotPublicationHeld({ cwd: dir, branch: BRANCH, config: { publish: PUBLISH_AUTO }, env: {} }), null);
  });

  test('a held marker whose queue does not auto-publish -> the program alone, no refusal', async () => {
    const dir = checkoutWithMarker(HELD);
    assert.deepEqual(
      await assertNotPublicationHeld({ cwd: dir, branch: BRANCH, config: { publish: { remote: 'origin', branch: 'main', auto: false } }, env: {} }),
      { program: { id: PROGRAM, ticketId: TICKET } },
      'no refusal, but the lane still STAMPS the job it is about to write',
    );
  });

  test('an unheld marker still stamps the job with its own program', async () => {
    const dir = checkoutWithMarker(undefined);
    assert.deepEqual(
      await assertNotPublicationHeld({ cwd: dir, branch: BRANCH, config: { publish: PUBLISH_AUTO }, env: {} }),
      { program: { id: PROGRAM, ticketId: TICKET } },
    );
  });

  test('a held marker with no admission throws the typed refusal', async () => {
    const dir = checkoutWithMarker(HELD);
    await assert.rejects(
      () => assertNotPublicationHeld({ cwd: dir, branch: BRANCH, config: { publish: PUBLISH_AUTO }, env: {} }),
      (error) => {
        assert.equal(error.code, 'program_publication_held');
        assert.equal(error.programId, PROGRAM);
        assert.equal(error.next_step, NEXT_STEP);
        assert.match(error.message, /report ready with push \{remote_url, ref, sha\} and wait for the owner's grant/);
        return true;
      },
    );
  });

  test('a server admission for THIS program admits and is recorded with `at`', async () => {
    const dir = checkoutWithMarker(HELD);
    const env = { [ADMISSION_ENV]: JSON.stringify({ kind: 'grant', grantId: 'g-1', standing: false, programId: PROGRAM }) };
    const out = await assertNotPublicationHeld({ cwd: dir, branch: BRANCH, config: { publish: PUBLISH_AUTO }, env });
    assert.equal(out.admission.kind, 'grant');
    assert.equal(out.admission.grantId, 'g-1');
    assert.equal(out.admission.programId, PROGRAM);
    assert.ok(!Number.isNaN(Date.parse(out.admission.at)), 'the recorded admission carries an ISO `at`');
  });

  test('an admission naming ANOTHER program is refused', async () => {
    const dir = checkoutWithMarker(HELD);
    const env = { [ADMISSION_ENV]: JSON.stringify({ kind: 'grant', grantId: 'g-1', standing: false, programId: 'prg_other' }) };
    await assert.rejects(
      () => assertNotPublicationHeld({ cwd: dir, branch: BRANCH, config: { publish: PUBLISH_AUTO }, env }),
      (error) => error.code === 'program_publication_held',
    );
  });

  test('the flag CTM_PROGRAM_PUBLICATION_HOLD=0 disables the guard', async () => {
    const dir = checkoutWithMarker(HELD);
    const saved = process.env.CTM_PROGRAM_PUBLICATION_HOLD;
    process.env.CTM_PROGRAM_PUBLICATION_HOLD = '0';
    try {
      assert.equal(await assertNotPublicationHeld({ cwd: dir, branch: BRANCH, config: { publish: PUBLISH_AUTO }, env: {} }), null);
    } finally {
      if (saved === undefined) delete process.env.CTM_PROGRAM_PUBLICATION_HOLD;
      else process.env.CTM_PROGRAM_PUBLICATION_HOLD = saved;
    }
  });
});

// --- the marker writer and the hook's reader tolerate the new key ---------------------------

describe('the marker key round-trips and the precheck reader ignores it', () => {
  test('writeLaneMarker mirrors a held hold and omits the key otherwise', async () => {
    const dir = tempDir('ctm-hold-writer-');
    fs.mkdirSync(path.join(dir, '.git'));
    const markerPath = path.join(dir, '.git', MARKER_FILENAME);

    await writeLaneMarker({ worktreePath: dir, programId: PROGRAM, ticketId: TICKET, branch: BRANCH, publicationHold: HELD });
    const held = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    assert.equal(held.publicationHold.held, true);
    assert.equal(held.publicationHold.reason, 'freeze');
    assert.equal(held.version, 1);

    await writeLaneMarker({ worktreePath: dir, programId: PROGRAM, ticketId: TICKET, branch: BRANCH });
    const plain = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    assert.equal('publicationHold' in plain, false, 'no hold -> the key is absent, byte-identical to before');
  });

  test('tools/program-precheck-mode.js still answers PRECHECK for a marker carrying publicationHold', async () => {
    const dir = tempDir('ctm-hold-precheck-');
    fs.mkdirSync(path.join(dir, '.git'));
    await writeLaneMarker({ worktreePath: dir, programId: PROGRAM, ticketId: TICKET, branch: BRANCH, publicationHold: HELD });
    const decision = precheck.resolvePrecheckMode({ gitDir: path.join(dir, '.git'), branch: BRANCH, tree: 'f'.repeat(40) });
    assert.equal(decision.mode, precheck.MODE_PRECHECK);
    assert.equal(decision.reason, 'lane_branch');
    assert.equal(decision.programId, PROGRAM);
  });
});

// --- entry-inventory pin -------------------------------------------------------------------------

describe('entry inventory: every lane-reachable enqueue verb calls the guard', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

  test('bin/land.js cmdSubmit and lib/landing/resolve-cli.js cmdResolve call assertNotPublicationHeld', () => {
    assert.match(read('bin/land.js'), /assertNotPublicationHeld\(/, 'cmdSubmit must run the CLI guard');
    assert.match(read('lib/landing/resolve-cli.js'), /assertNotPublicationHeld\(/, 'cmdResolve must run the CLI guard');
  });

  test('the guard is NOT inside resolveOwnJob / submitPrecheck (import and owner-merge share them)', () => {
    const submit = read('lib/landing/submit.js');
    assert.doesNotMatch(submit, /assertNotPublicationHeld/, 'the shared submit helpers must not carry the guard');
  });

  test('handleLandingSubmit calls its guard dep before runLandSubmit', () => {
    const landing = read('lib/api/landing.js');
    // The guard is a DEP of the module — resolved with `_dep(...)` and
    // invoked — because lib/api/landing.js must hold no static edge to the guard module; the real
    // `createLandingPublicationGuard(...)` is built in the composition root (server/init/13.js).
    const guardAt = landing.indexOf("_dep('publicationHoldGuard')");
    const callAt = landing.indexOf('await guard({ sessionId');
    const runAt = landing.indexOf("const run = _dep('runLandSubmit')");
    assert.ok(guardAt > -1, 'the submit handler must resolve the publication-hold guard dep');
    assert.ok(callAt > -1, 'the submit handler must CALL the guard dep');
    assert.ok(runAt > -1, 'the submit handler must resolve runLandSubmit');
    assert.ok(guardAt > runAt, 'the guard verdict is decided before the CLI child is resolved/run');
  });
});

// --- the queue-side freeze -------------------------------------------------------------------

// The runner's own question — "is this queued job publication-held right now?". Same
// marker, same reader as the submit guard (`laneHoldOf`), one extra decision on top: does this JOB fall
// under the rule at all (an ordinary lane job, no admission, an auto-publishing queue, the flag on)?
const {
  isPublicationHeldJob, isOrdinaryLaneJob, createPublicationHeldFilter, heldJobIds, PUBLICATION_HOLD_WAIT_REASON,
  // The forwarded-release lease (`RELEASE_LEASE_MS`, the predicate) — pinned in the lease block below.
  RELEASE_LEASE_MS, releaseLeaseExpired,
} = require('../lib/landing/publication-hold-queue');

/** An ordinary `land submit` job (buildJobRecord writes NO `kind`) whose submitter is `cwd`. */
function laneJob(cwd, overrides = {}) {
  return { id: 'job_1', branch: BRANCH, state: 'queued', submittedBy: { session: 'sess-1', pid: 1, cwd }, ...overrides };
}

const AUTO_CONFIG = { publish: PUBLISH_AUTO };

describe('isPublicationHeldJob (the runner\'s queue-side freeze)', () => {
  test('a marker-held lane\'s ordinary queued job is held', async () => {
    const dir = checkoutWithMarker(HELD);
    assert.equal(await isPublicationHeldJob(laneJob(dir), { config: AUTO_CONFIG, env: {} }), true);
  });

  test('no marker / an unheld marker / a marker naming another branch -> not held', async () => {
    const none = tempDir('ctm-hold-q-none-');
    fs.mkdirSync(path.join(none, '.git'));
    assert.equal(await isPublicationHeldJob(laneJob(none), { config: AUTO_CONFIG, env: {} }), false);

    const released = checkoutWithMarker(undefined);
    assert.equal(await isPublicationHeldJob(laneJob(released), { config: AUTO_CONFIG, env: {} }), false);

    const held = checkoutWithMarker(HELD);
    assert.equal(await isPublicationHeldJob(laneJob(held, { branch: 'another-branch' }), { config: AUTO_CONFIG, env: {} }), false);
  });

  test('a queue that does not auto-publish, or no publish block at all -> not held', async () => {
    const dir = checkoutWithMarker(HELD);
    assert.equal(await isPublicationHeldJob(laneJob(dir), { config: { publish: { remote: 'origin', branch: 'main', auto: false } }, env: {} }), false);
    assert.equal(await isPublicationHeldJob(laneJob(dir), { config: {}, env: {} }), false);
    assert.equal(await isPublicationHeldJob(laneJob(dir), { config: null, env: {} }), false);
  });

  test('a job carrying a publicationAdmission is NOT held (the owner granted it)', async () => {
    const dir = checkoutWithMarker(HELD);
    const admitted = laneJob(dir, { publicationAdmission: { kind: 'grant', grantId: 'g-1', standing: false, programId: PROGRAM } });
    assert.equal(await isPublicationHeldJob(admitted, { config: AUTO_CONFIG, env: {} }), false);
  });

  test('the flag CTM_PROGRAM_PUBLICATION_HOLD=0 turns the whole predicate off', async () => {
    const dir = checkoutWithMarker(HELD);
    assert.equal(await isPublicationHeldJob(laneJob(dir), { config: AUTO_CONFIG, env: { CTM_PROGRAM_PUBLICATION_HOLD: '0' } }), false);
  });

  test('runner-internal kinds are exempt; a session-submitted resolve is not', async () => {
    const dir = checkoutWithMarker(HELD);
    for (const kind of ['sync', 'revert', 'regenerate', 'quarantine']) {
      assert.equal(await isPublicationHeldJob(laneJob(dir, { kind }), { config: AUTO_CONFIG, env: {} }), false, `${kind} must be exempt`);
    }
    // The queue's OWN resolve (no session) has no lane to speak for it; a `land resolve` for a session
    // does, and its marker has the last word.
    assert.equal(await isPublicationHeldJob(laneJob(dir, { kind: 'resolve', submittedBy: { session: null, pid: 1, cwd: dir } }), { config: AUTO_CONFIG, env: {} }), false);
    assert.equal(await isPublicationHeldJob(laneJob(dir, { kind: 'resolve' }), { config: AUTO_CONFIG, env: {} }), true);
  });

  test('a job with no submitter cwd is never held (fail-safe)', async () => {
    const dir = checkoutWithMarker(HELD);
    assert.equal(await isPublicationHeldJob({ id: 'x', branch: BRANCH, submittedBy: {} }, { config: AUTO_CONFIG, env: {} }), false);
    assert.equal(await isPublicationHeldJob({ id: 'x', branch: BRANCH }, { config: AUTO_CONFIG, env: {} }), false);
  });

  test('isOrdinaryLaneJob: absent kind is a lane job, the four internal kinds are not', () => {
    assert.equal(isOrdinaryLaneJob({ id: 'a' }), true);
    assert.equal(isOrdinaryLaneJob({ id: 'a', kind: null }), true);
    assert.equal(isOrdinaryLaneJob({ id: 'a', kind: 'sync' }), false);
    assert.equal(isOrdinaryLaneJob({ id: 'a', kind: 'regenerate' }), false);
    assert.equal(isOrdinaryLaneJob(null), false);
  });
});

describe('createPublicationHeldFilter (one marker read per pass)', () => {
  test('the verdict is memoised per (cwd, branch) until the filter is dropped', async () => {
    const dir = checkoutWithMarker(HELD);
    const filter = createPublicationHeldFilter({ config: AUTO_CONFIG, env: {} });
    assert.equal(await filter.isHeld(laneJob(dir)), true);

    // The hold is released mid-pass (the key is GONE). A filter built for THIS pass keeps its
    // memoised verdict; a fresh filter (the next pass) sees the release.
    await writeLaneMarker({ worktreePath: dir, programId: PROGRAM, ticketId: TICKET, branch: BRANCH });
    assert.equal(await filter.isHeld(laneJob(dir)), true, 'the pass keeps the marker read it started with');
    assert.equal(await createPublicationHeldFilter({ config: AUTO_CONFIG, env: {} }).isHeld(laneJob(dir)), false, 'the next pass sees the release');
  });

  test('a memoised held verdict never overrides a job\'s own admission', async () => {
    const dir = checkoutWithMarker(HELD);
    const filter = createPublicationHeldFilter({ config: AUTO_CONFIG, env: {} });
    assert.equal(await filter.isHeld(laneJob(dir)), true);
    const admitted = laneJob(dir, { publicationAdmission: { kind: 'grant', grantId: 'g-1', standing: false, programId: PROGRAM } });
    assert.equal(await filter.isHeld(admitted), false);
  });

  test('the waiting reason is the one the display shows', () => {
    assert.equal(PUBLICATION_HOLD_WAIT_REASON, 'publication_hold');
  });
});

describe('heldJobIds (the one call a runner pass makes)', () => {
  test('returns only the ids the rule holds, and [] for an empty/absent list', async () => {
    const heldDir = checkoutWithMarker(HELD);
    const plainDir = tempDir('ctm-hold-q-plain-');
    fs.mkdirSync(path.join(plainDir, '.git'));
    const jobs = [
      laneJob(heldDir, { id: 'a' }),
      laneJob(plainDir, { id: 'b' }),
      { id: 'c', branch: BRANCH, kind: 'sync', submittedBy: { session: null, cwd: heldDir } },
    ];
    assert.deepEqual(await heldJobIds(jobs, { config: AUTO_CONFIG, env: {} }), ['a']);
    assert.deepEqual(await heldJobIds([], { config: AUTO_CONFIG, env: {} }), []);
    assert.deepEqual(await heldJobIds(undefined, { config: AUTO_CONFIG, env: {} }), []);
  });
});

// --- the CTM-side alarm reads the policy through a CHILD, never sync git --------------

// The alarm (`lib/landing/unaccounted-alarm.js`) is armed INSIDE CTM's server process
// (`lib/api/fleet.js`), so its held-id read must never run `loadTargetLandingConfig`'s synchronous git
// children (lib/landing/config.js → lib/landing/git.js#runGitRaw → spawnSync) on the event loop. These
// cases pin the fix: the policy comes from an injectable async reader, and the module holds no sync
// loader edge at all.
const unaccountedAlarm = require('../lib/landing/unaccounted-alarm');

/** The exact store `readQueue`/`readJob` read: `<root>/queue.json` + `<root>/jobs/<id>.json`. */
function holdStore(jobs) {
  const root = tempDir('ctm-hold-store-');
  fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'queue.json'), JSON.stringify({ contract: 1, order: jobs.map((job) => job.id) }), 'utf8');
  for (const job of jobs) {
    fs.writeFileSync(path.join(root, 'jobs', `${job.id}.json`), JSON.stringify({ contract: 1, ...job }), 'utf8');
  }
  return root;
}

describe('readPublicationHeldIds (async policy child; no sync git on CTM\'s thread)', () => {
  test('the injected async reader is used and `loadTargetLandingConfig` is never called', async () => {
    const heldDir = checkoutWithMarker(HELD);
    const root = holdStore([laneJob(heldDir, { id: 'job_1' })]);
    const configModule = require('../lib/landing/config');
    const original = configModule.loadTargetLandingConfig;
    let syncReads = 0;
    let calls = 0;
    // Stub the SYNC loader so a hidden call would be both counted and fatal. The alarm must not reach it.
    configModule.loadTargetLandingConfig = () => {
      syncReads += 1;
      throw new Error('sync policy read on the alarm path');
    };
    try {
      const ids = await unaccountedAlarm.readPublicationHeldIds(root, {
        readPolicy: async (cwd) => {
          calls += 1;
          assert.equal(cwd, heldDir, 'the policy is read from the job\'s own submitter worktree');
          return { ok: true, publish: PUBLISH_AUTO };
        },
      });
      assert.deepEqual(ids, ['job_1']);
    } finally {
      configModule.loadTargetLandingConfig = original;
    }
    assert.equal(calls, 1, 'the injected reader is the one that ran');
    assert.equal(syncReads, 0, 'the synchronous policy loader never ran on this path');
  });

  test('an unreadable policy is "not held"; a branch-less job is skipped before the marker read', async () => {
    const heldDir = checkoutWithMarker(HELD);
    const root = holdStore([
      laneJob(heldDir, { id: 'job_1' }),
      // No `branch`: `laneHoldOf` would resolve it with `git.currentBranch(cwd)` — a SYNCHRONOUS git
      // spawn — so the alarm's reader must drop it before the predicate ever sees it.
      { id: 'job_2', state: 'queued', submittedBy: { session: 's', pid: 1, cwd: heldDir } },
    ]);
    const unreadable = async () => ({ ok: false, code: 'policy_unreadable' });
    assert.deepEqual(await unaccountedAlarm.readPublicationHeldIds(root, { readPolicy: unreadable }), []);
    const auto = async () => ({ ok: true, publish: PUBLISH_AUTO });
    assert.deepEqual(await unaccountedAlarm.readPublicationHeldIds(root, { readPolicy: auto }), ['job_1']);
    assert.deepEqual(await unaccountedAlarm.readPublicationHeldIds(''), [], 'no root -> no held ids');
  });

  test('the alarm module holds no synchronous policy-loader edge (source pin)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib/landing/unaccounted-alarm.js'), 'utf8');
    assert.doesNotMatch(src, /require\(['"]\.\/config['"]\)/, 'the CTM-side alarm must not require the sync policy loader');
    assert.match(src, /readTargetPublishPolicy/, 'it reads the policy through the async child reader');
    assert.match(src, /typeof job\.branch === 'string'/, 'a branch-less job is filtered before the marker read');
  });
});

// --- the landing-root hold LEDGER ---------------------------------------------------------

// The runner reads a PROGRAM-STAMPED job's hold (a batch/forward job carries no lane marker on the box
// that queues it) from `<landing root>/program-publication-holds.json`. Three facts, one module: how a
// root resolves, how the document is read (missing = readable+empty; torn/foreign-version = unreadable),
// and how an entry is written (merged by program id, atomically, never a delete).
const {
  readHoldLedger, writeHoldEntry, resolveLandingRoot, LEDGER_FILENAME, LEDGER_VERSION,
} = require('../lib/landing/publication-hold-ledger');

function ledgerRootDir() {
  const dir = tempDir('ctm-hold-ledger-');
  return dir;
}

describe('readHoldLedger / writeHoldEntry', () => {
  test('a missing ledger is a readable, EMPTY ledger ({ok:true, programs:{}, rev:0})', async () => {
    const root = ledgerRootDir();
    // `rev` is the document's monotonic revision — an absent document reads as 0.
    assert.deepEqual(await readHoldLedger(root), { ok: true, programs: {}, rev: 0 });
  });

  test('a written entry round-trips, and a second write MERGES by program id', async () => {
    const root = ledgerRootDir();
    const first = await writeHoldEntry(root, PROGRAM, { held: true, at: '2026-11-24T00:00:00.000Z', reason: 'freeze', by: 'sess-fixture' });
    assert.equal(first.ok, true);
    assert.equal(first.path, path.join(root, LEDGER_FILENAME));

    await writeHoldEntry(root, 'prg_other', { held: true, reason: 'other' });
    let doc = await readHoldLedger(root);
    assert.equal(doc.ok, true);
    assert.deepEqual(Object.keys(doc.programs).sort(), [PROGRAM, 'prg_other'].sort());
    assert.equal(doc.programs[PROGRAM].held, true);
    assert.equal(doc.programs[PROGRAM].reason, 'freeze');

    // Release is a MERGE, never a delete: `held:false` on one program keeps the other's row.
    await writeHoldEntry(root, PROGRAM, { held: false, reason: '' });
    doc = await readHoldLedger(root);
    assert.equal(doc.programs[PROGRAM].held, false);
    assert.equal(doc.programs.prg_other.held, true, 'the other program\'s row is untouched');
  });

  test('the on-disk document carries the version and a writtenAt the writer stamped', async () => {
    const root = ledgerRootDir();
    await writeHoldEntry(root, PROGRAM, { held: true }, { now: () => Date.parse('2026-11-24T09:00:00.000Z') });
    const raw = JSON.parse(fs.readFileSync(path.join(root, LEDGER_FILENAME), 'utf8'));
    assert.equal(raw.version, LEDGER_VERSION);
    assert.equal(raw.programs[PROGRAM].held, true);
    assert.equal(raw.programs[PROGRAM].writtenAt, '2026-11-24T09:00:00.000Z');
  });

  test('a torn / non-object / foreign-version ledger is UNREADABLE (ok:false)', async () => {
    const root = ledgerRootDir();
    fs.writeFileSync(path.join(root, LEDGER_FILENAME), '{torn', 'utf8');
    assert.deepEqual(await readHoldLedger(root), { ok: false, programs: {}, rev: 0 });

    fs.writeFileSync(path.join(root, LEDGER_FILENAME), JSON.stringify([1, 2, 3]), 'utf8');
    assert.equal((await readHoldLedger(root)).ok, false);

    fs.writeFileSync(path.join(root, LEDGER_FILENAME), JSON.stringify({ version: 99, programs: {} }), 'utf8');
    assert.equal((await readHoldLedger(root)).ok, false, 'a version this reader does not know is unreadable');
  });

  test('a write with no root / no program id is refused, not thrown', async () => {
    assert.deepEqual(await writeHoldEntry('', PROGRAM, { held: true }), { ok: false, path: null, entry: null });
    assert.equal((await writeHoldEntry(ledgerRootDir(), '   ', { held: true })).ok, false);
  });
});

describe('resolveLandingRoot (async fs, no git child)', () => {
  test('a main checkout (.git is a directory) resolves to <git dir>/landing', async () => {
    const dir = tempDir('ctm-hold-root-main-');
    fs.mkdirSync(path.join(dir, '.git'));
    // The git COMMON dir of a main checkout IS `.git` (state.landingDir joins 'landing' onto it).
    assert.equal(await resolveLandingRoot(dir), path.join(dir, '.git', 'landing'));
  });

  test('a linked worktree (.git is a `gitdir:` pointer + `commondir`) resolves to <common dir>/landing', async () => {
    const dir = tempDir('ctm-hold-root-linked-');
    const gitDir = path.join(dir, '.git', 'worktrees', 'wt1');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.git', 'worktrees', 'wt1', 'commondir'), '../..\n', 'utf8');
    // The linked checkout is `dir/wt`; its `.git` is the pointer file into `dir/.git/worktrees/wt1`.
    const wt = path.join(dir, 'wt');
    fs.mkdirSync(wt);
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gitDir}\n`, 'utf8');
    assert.equal(await resolveLandingRoot(wt), path.join(dir, '.git', 'landing'));
  });

  test('a non-checkout / no cwd resolves to null', async () => {
    assert.equal(await resolveLandingRoot(tempDir('ctm-hold-root-none-')), null);
    assert.equal(await resolveLandingRoot(''), null);
  });
});

// --- the runner's predicate for a program-stamped job -------------------------------------

const {
  isPublicationHeldJob: isHeldJob, publicationHoldReason, PUBLICATION_HOLD_WAIT_REASON: WAIT, PUBLICATION_HOLD_UNVERIFIED_REASON: UNVERIFIED,
  // The pass snapshot and the take-time recompute — the two halves of the freshness contract.
  heldPassSnapshot, heldJobIdsFromFacts,
} = require('../lib/landing/publication-hold-queue');

/** A job the batch/forward path stamped: no marker, a program id, an ordinary lane job. */
function stampedJob(programId, overrides = {}) {
  return { id: 'job_p', branch: 'program-batch/b_1', state: 'queued', submittedBy: { session: 's', pid: 1, cwd: '/nowhere' }, program: { id: programId, ticketId: '' }, ...overrides };
}

describe('the queue predicate for a program-stamped job', () => {
  test('a held ledger entry holds the job with `publication_hold`', async () => {
    const readLedger = async () => ({ ok: true, programs: { [PROGRAM]: { held: true, reason: 'freeze' } } });
    assert.equal(await isHeldJob(stampedJob(PROGRAM), { config: AUTO_CONFIG, env: {}, readLedger }), true);
    assert.equal(await publicationHoldReason(stampedJob(PROGRAM), { config: AUTO_CONFIG, env: {}, readLedger }), WAIT);
  });

  test('a `held:false` entry RELEASES it', async () => {
    const readLedger = async () => ({ ok: true, programs: { [PROGRAM]: { held: false } } });
    assert.equal(await isHeldJob(stampedJob(PROGRAM), { config: AUTO_CONFIG, env: {}, readLedger }), false);
  });

  test('NO entry for the program holds it, unverified (fail closed inside scope)', async () => {
    const readLedger = async () => ({ ok: true, programs: {} });
    assert.equal(await publicationHoldReason(stampedJob(PROGRAM), { config: AUTO_CONFIG, env: {}, readLedger }), UNVERIFIED);
  });

  test('an UNREADABLE ledger holds it, unverified', async () => {
    const readLedger = async () => ({ ok: false, programs: {} });
    assert.equal(await publicationHoldReason(stampedJob(PROGRAM), { config: AUTO_CONFIG, env: {}, readLedger }), UNVERIFIED);
    // An injected reader that THROWS is the same "cannot verify", never a crash.
    const throwing = async () => { throw new Error('disk on fire'); };
    assert.equal(await publicationHoldReason(stampedJob(PROGRAM), { config: AUTO_CONFIG, env: {}, readLedger: throwing }), UNVERIFIED);
  });

  test('an UNSTAMPED job is never held, whatever the ledger says (fail-safe)', async () => {
    const readLedger = async () => ({ ok: true, programs: { [PROGRAM]: { held: true } } });
    const plain = { id: 'job_plain', branch: 'plain', state: 'queued', submittedBy: { session: 's', pid: 1, cwd: '/nowhere' } };
    assert.equal(await isHeldJob(plain, { config: AUTO_CONFIG, env: {}, readLedger }), false);
  });

  test('the ledger is read from the job\'s own root when the caller names one', async () => {
    const dir = tempDir('ctm-hold-queueroot-');
    await writeHoldEntry(dir, PROGRAM, { held: true, reason: 'freeze' });
    assert.equal(await isHeldJob(stampedJob(PROGRAM, { repo: dir }), { config: AUTO_CONFIG, env: {} }), true);
  });

  test('a held MARKER wins over a released ledger (the marker is the lane\'s own word)', async () => {
    const dir = checkoutWithMarker(HELD);
    await writeHoldEntry(path.join(dir, 'landing'), PROGRAM, { held: false });
    const job = laneJob(dir, { program: { id: PROGRAM, ticketId: TICKET } });
    assert.equal(await publicationHoldReason(job, { config: AUTO_CONFIG, env: {} }), WAIT);
  });

  // The released-marker rule, tightened. A RELEASED marker is normally final, but
  // a READABLE `held:true` ledger on a PROGRAM-STAMPED job still holds it — a marker MIRROR can fail (the
  // hold route reports `mirror_failures`), and the landing-root ledger is the runner-side authority.
  test('a RELEASED marker yields to a readable `held:true` ledger (a failed mirror must not free a held program)', async () => {
    const dir = checkoutWithMarker(undefined);
    const readLedger = async () => ({ ok: true, programs: { [PROGRAM]: { held: true, reason: 'freeze' } } });
    const job = laneJob(dir, { program: { id: PROGRAM, ticketId: TICKET } });
    assert.equal(await publicationHoldReason(job, { config: AUTO_CONFIG, env: {}, readLedger }), WAIT);
    // The memoised filter applies the SAME rule, so a runner pass and this read cannot disagree.
    assert.equal(await createPublicationHeldFilter({ config: AUTO_CONFIG, env: {}, readLedger }).isHeld(job), true);
  });

  test('a RELEASED marker with NO ledger entry is NOT held (the marker is the verified source)', async () => {
    const dir = checkoutWithMarker(undefined);
    const readLedger = async () => ({ ok: true, programs: {} });
    const job = laneJob(dir, { program: { id: PROGRAM, ticketId: TICKET } });
    assert.equal(await publicationHoldReason(job, { config: AUTO_CONFIG, env: {}, readLedger }), null);
    assert.equal(await createPublicationHeldFilter({ config: AUTO_CONFIG, env: {}, readLedger }).isHeld(job), false);
  });

  test('a RELEASED marker with an UNREADABLE ledger (or a `held:false` entry) is NOT held', async () => {
    const dir = checkoutWithMarker(undefined);
    const job = laneJob(dir, { program: { id: PROGRAM, ticketId: TICKET } });
    assert.equal(await publicationHoldReason(job, { config: AUTO_CONFIG, env: {}, readLedger: async () => ({ ok: false, programs: {} }) }), null);
    assert.equal(await publicationHoldReason(job, { config: AUTO_CONFIG, env: {}, readLedger: async () => ({ ok: true, programs: { [PROGRAM]: { held: false } } }) }), null);
  });

  test('a RELEASED marker on a job with NO program id never consults the ledger', async () => {
    const dir = checkoutWithMarker(undefined);
    let calls = 0;
    const readLedger = async () => { calls += 1; return { ok: false, programs: {} }; };
    assert.equal(await isHeldJob(laneJob(dir), { config: AUTO_CONFIG, env: {}, readLedger }), false);
    assert.equal(calls, 0, 'no program id -> the ledger is never read');
  });

  test('the flag off / a non-auto queue / an admitted job turn the whole program rule off', async () => {
    const readLedger = async () => ({ ok: false, programs: {} });
    assert.equal(await isHeldJob(stampedJob(PROGRAM), { config: AUTO_CONFIG, env: { CTM_PROGRAM_PUBLICATION_HOLD: '0' }, readLedger }), false);
    assert.equal(await isHeldJob(stampedJob(PROGRAM), { config: { publish: { auto: false } }, env: {}, readLedger }), false);
    assert.equal(await isHeldJob(stampedJob(PROGRAM, { publicationAdmission: { kind: 'grant', grantId: 'g' } }), { config: AUTO_CONFIG, env: {}, readLedger }), false);
  });

  test('heldJobIds resolves a mixed queue through the same pass filter', async () => {
    const readLedger = async () => ({ ok: true, programs: { [PROGRAM]: { held: true } } });
    const jobs = [stampedJob(PROGRAM, { id: 'a' }), stampedJob('prg_free', { id: 'b' })];
    // 'prg_free' has no entry -> unverified -> held too; a released program is the only free one.
    assert.deepEqual(await heldJobIds(jobs, { config: AUTO_CONFIG, env: {}, readLedger }), ['a', 'b']);
    const released = async () => ({ ok: true, programs: { [PROGRAM]: { held: false }, prg_free: { held: false } } });
    assert.deepEqual(await heldJobIds(jobs, { config: AUTO_CONFIG, env: {}, readLedger: released }), []);
  });
});

// --- the periodic hold re-assert (lib/program/hold-reseed.js) ---------------------------
//
// The leaf module is exercised over a FAKE core handle (the three `prepare()` shapes it reads) plus a
// REAL temp checkout, so this file stays fs-only: no sqlite, no git, no child process. The LEDGER itself
// is the real one (`writeHoldEntry` / `readHoldLedger`), so the on-disk contract is what is asserted.
const { createHoldReseedStep, reseedProgram, HOLD_WARN_INTERVAL_MS } = require('../lib/program/hold-reseed');

/** A core handle answering exactly the three reads `hold-reseed` makes (and nothing else). */
function fakeCoreDb(programs, lanes) {
  return {
    prepare(sql) {
      if (/FROM programs WHERE state = 'active'/.test(sql)) return { all: () => programs };
      if (/publication_hold_json FROM programs/.test(sql)) {
        return { get: (id) => programs.find((row) => String(row.id) === String(id)) || null };
      }
      if (/FROM program_lanes/.test(sql)) {
        return { all: (id) => lanes.filter((row) => String(row.program_id) === String(id)) };
      }
      throw new Error(`unexpected sql: ${sql}`);
    },
  };
}

/** A main-checkout worktree (its `.git` a real dir) and the landing root `resolveLandingRoot` yields. */
function reseedWorktree() {
  const dir = tempDir('ctm-hold-reseed-');
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

function gitLane(programId, worktreePath, branch = 'lane-r') {
  return {
    ticket_id: 'lane_r1',
    program_id: programId,
    placement_json: JSON.stringify({ workspace: { kind: 'git', path: worktreePath, branch } }),
  };
}

describe('hold-reseed (re-assert active programs\' holds into their landing roots)', () => {
  test('a program that is NOT held gets an explicit held:false entry (a positive fact, never a delete)', async () => {
    const wt = reseedWorktree();
    const root = path.join(wt, '.git', 'landing');
    const db = fakeCoreDb([{ id: PROGRAM, publication_hold_json: null }], [gitLane(PROGRAM, wt)]);
    const out = await reseedProgram(db, { id: PROGRAM }, {});
    assert.deepEqual(out.written, [root]);
    assert.deepEqual(out.failures, []);
    const doc = await readHoldLedger(root);
    assert.equal(doc.ok, true);
    assert.deepEqual(
      { held: doc.programs[PROGRAM].held, by: doc.programs[PROGRAM].by },
      { held: false, by: 'watchdog' },
    );
  });

  test('a HELD program is re-asserted as held:true carrying its reason', async () => {
    const wt = reseedWorktree();
    const hold = JSON.stringify({ held: true, reason: 'freeze' });
    const db = fakeCoreDb([{ id: PROGRAM, publication_hold_json: hold }], [gitLane(PROGRAM, wt)]);
    await reseedProgram(db, { id: PROGRAM }, {});
    const doc = await readHoldLedger(path.join(wt, '.git', 'landing'));
    assert.deepEqual(
      { held: doc.programs[PROGRAM].held, reason: doc.programs[PROGRAM].reason },
      { held: true, reason: 'freeze' },
    );
  });

  test('a steady state writes NOTHING; a LOST ledger file is cured on the next pass', async () => {
    const wt = reseedWorktree();
    const root = path.join(wt, '.git', 'landing');
    const db = fakeCoreDb([{ id: PROGRAM, publication_hold_json: null }], [gitLane(PROGRAM, wt)]);
    await reseedProgram(db, { id: PROGRAM }, {});
    const steady = await reseedProgram(db, { id: PROGRAM }, {});
    assert.deepEqual(steady.written, [], 'an unchanged entry is not rewritten');
    assert.deepEqual(steady.skipped, [root]);
    fs.rmSync(path.join(root, LEDGER_FILENAME));
    assert.deepEqual((await reseedProgram(db, { id: PROGRAM }, {})).written, [root], 'the lost file is re-seeded');
  });

  test('a FOLDER workspace lane has no landing root and is skipped', async () => {
    const wt = reseedWorktree();
    const lane = { ticket_id: 'lane_r1', program_id: PROGRAM, placement_json: JSON.stringify({ workspace: { kind: 'folder', path: wt } }) };
    const out = await reseedProgram(fakeCoreDb([{ id: PROGRAM, publication_hold_json: null }], [lane]), { id: PROGRAM }, {});
    assert.deepEqual(out.written, []);
    assert.equal(fs.existsSync(path.join(wt, '.git', 'landing')), false);
  });

  test('the tick re-asserts at most once per program per interval; the flag off is a no-op', async () => {
    const wt = reseedWorktree();
    const db = fakeCoreDb([{ id: PROGRAM, publication_hold_json: null }], [gitLane(PROGRAM, wt)]);
    let clock = Date.parse('2026-11-24T00:00:00.000Z');
    const step = createHoldReseedStep({ db, now: () => clock, env: {}, intervalMs: 60_000 });
    assert.equal((await step.tickOnce()).written, 1, 'the first tick seeds the root');
    const inside = await step.tickOnce();
    assert.deepEqual({ written: inside.written, skipped: inside.skipped }, { written: 0, skipped: 0 }, 'inside the interval: no read, no write');
    clock += 60_001;
    const past = await step.tickOnce();
    assert.deepEqual({ written: past.written, skipped: past.skipped }, { written: 0, skipped: 1 }, 'past the interval: re-read, nothing changed');

    const off = createHoldReseedStep({ db, now: () => clock, env: { CTM_PROGRAM_PUBLICATION_HOLD: '0' }, intervalMs: 60_000 });
    assert.equal(await off.tickOnce(), null, 'the flag off does nothing at all');
  });

  test('the leaf module holds NO sync child-process edge (the incident this must not repeat)', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'program', 'hold-reseed.js'), 'utf8');
    assert.equal(/require\(['"]node:child_process['"]\)|execSync|spawnSync|execFileSync/.test(source), false);
  });
});

// --- the `home` binding on a ledger entry ------------------------------------------------
//
// A program's hold belongs to ONE box — its HOME. `deps.home` stamps the writer's box id; `deps.requireHome`
// refuses a write whose existing row is already a DIFFERENT box. An unbound row (`home:''`) is claimable.

describe('writeHoldEntry home binding', () => {
  test('deps.home stamps the entry, and the same box may rewrite it', async () => {
    const root = ledgerRootDir();
    const first = await writeHoldEntry(root, PROGRAM, { held: true, reason: 'freeze' }, { home: 'box-h' });
    assert.equal(first.ok, true);
    assert.equal(first.entry.home, 'box-h');
    const again = await writeHoldEntry(root, PROGRAM, { held: false, reason: '' }, { home: 'box-h' });
    assert.equal(again.ok, true);
    assert.equal((await readHoldLedger(root)).programs[PROGRAM].home, 'box-h');
  });

  test('a write from another box is refused hold_home_mismatch and the entry is UNCHANGED', async () => {
    const root = ledgerRootDir();
    await writeHoldEntry(root, PROGRAM, { held: true, reason: 'freeze' }, { home: 'box-h' });
    const clash = await writeHoldEntry(root, PROGRAM, { held: false, reason: 'yank' }, { home: 'box-m', requireHome: 'box-m' });
    assert.equal(clash.ok, false);
    assert.equal(clash.error, 'hold_home_mismatch');
    assert.equal(clash.home, 'box-h');
    const doc = await readHoldLedger(root);
    assert.deepEqual(
      { held: doc.programs[PROGRAM].held, reason: doc.programs[PROGRAM].reason, home: doc.programs[PROGRAM].home },
      { held: true, reason: 'freeze', home: 'box-h' },
    );
  });

  test('the HOME box itself may rewrite (requireHome matches), and a FIRST write is never refused', async () => {
    const root = ledgerRootDir();
    const first = await writeHoldEntry(root, PROGRAM, { held: true, reason: 'freeze' }, { home: 'box-h', requireHome: 'box-h' });
    assert.equal(first.ok, true, 'a first write has no existing row to clash with');
    const release = await writeHoldEntry(root, PROGRAM, { held: false }, { home: 'box-h', requireHome: 'box-h' });
    assert.equal(release.ok, true);
    assert.equal((await readHoldLedger(root)).programs[PROGRAM].held, false);
  });

  test('an UNBOUND row (home absent / empty) is claimable by any writer', async () => {
    const root = ledgerRootDir();
    // A write that names no home leaves the row unbound...
    const unbound = await writeHoldEntry(root, PROGRAM, { held: true });
    assert.equal(unbound.entry.home, '');
    // ...so a later box that DOES know its id may claim it (no hold_home_mismatch).
    const claimed = await writeHoldEntry(root, PROGRAM, { held: false }, { home: 'box-m', requireHome: 'box-m' });
    assert.equal(claimed.ok, true);
    assert.equal((await readHoldLedger(root)).programs[PROGRAM].home, 'box-m');
  });
});

// --- the `land hold-ledger` verb (lib/landing/hold-ledger-cli.js) -------------------------
//
// The receiver-side writer the `landing.forward` stage `hold` runs. Exercised directly over an injected
// opts shape (`{flags, values, positionals}` — the same shape bin/land.js hands a command function) and a
// REAL temp checkout, so the on-disk ledger is what is asserted. A verb's output is read through the
// INJECTED `write`/`writeErr` sinks the module offers — never by replacing `process.stdout.write`: that
// stream carries the node test reporter's own subtest bookkeeping, and swallowing its writes makes the
// reporter mark this passing suite failed.

const holdLedgerCli = require('../lib/landing/hold-ledger-cli');

/** A main checkout (`.git` is a real dir) so `resolveLandingRoot` yields `<dir>/.git/landing`. */
function holdRepo() {
  const dir = tempDir('ctm-hold-ledger-cli-');
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

/** The opts shape bin/land.js builds — `--json` in `flags`, option values in `values`, verb words in
 *  `positionals` — plus the sinks this file reads the verb's output from (`write`/`writeErr`). */
function opts({ positionals = [], values = {}, json = true } = {}) {
  const out = [];
  const err = [];
  return {
    flags: new Set(json ? ['json'] : []),
    values,
    positionals,
    write: (text) => { out.push(String(text)); },
    writeErr: (text) => { err.push(String(text)); },
    out: () => out.join(''),
    errText: () => err.join(''),
  };
}

/** Run one verb over its own injected opts; returns the exit code and the two captured streams. */
async function run(o, cwd) {
  const code = await holdLedgerCli.cmdHoldLedger(o, cwd);
  return { code, out: o.out(), err: o.errText() };
}

describe('hold-ledger CLI', () => {
  test('record writes one entry (home + by `forward:<from>`) and exits 0', async () => {
    const repo = holdRepo();
    const res = await run(opts({
      positionals: ['record'],
      values: { repo, program: PROGRAM, held: 'true', at: '2026-11-24T00:00:00.000Z', reason: 'freeze', from: 'box-h' },
    }), repo);
    assert.equal(res.code, 0, res.err);
    const payload = JSON.parse(res.out);
    assert.deepEqual(
      { ok: payload.ok, program: payload.program, held: payload.held, home: payload.home },
      { ok: true, program: PROGRAM, held: true, home: 'box-h' },
    );
    const doc = await readHoldLedger(path.join(repo, '.git', 'landing'));
    assert.deepEqual(
      { held: doc.programs[PROGRAM].held, home: doc.programs[PROGRAM].home, by: doc.programs[PROGRAM].by, reason: doc.programs[PROGRAM].reason },
      { held: true, home: 'box-h', by: 'forward:box-h', reason: 'freeze' },
    );
  });

  test('a record from ANOTHER box is refused (exit 1, hold_home_mismatch) and writes nothing', async () => {
    const repo = holdRepo();
    await run(opts({ positionals: ['record'], values: { repo, program: PROGRAM, held: 'true', from: 'box-h' } }), repo);
    const clash = await run(opts({ positionals: ['record'], values: { repo, program: PROGRAM, held: 'false', from: 'box-m' } }), repo);
    assert.equal(clash.code, 1);
    assert.equal(JSON.parse(clash.out).error, 'hold_home_mismatch');
    assert.equal((await readHoldLedger(path.join(repo, '.git', 'landing'))).programs[PROGRAM].held, true, 'the entry is unchanged');
  });

  test('a malformed record is a usage refusal (exit 2) and writes nothing', async () => {
    const repo = holdRepo();
    const bad = [
      { values: { program: PROGRAM, held: 'true', from: 'box-h' }, why: 'no --repo' },
      { values: { repo, held: 'true', from: 'box-h' }, why: 'no --program' },
      { values: { repo, program: 'bad id!', held: 'true', from: 'box-h' }, why: 'bad program id' },
      { values: { repo, program: PROGRAM, held: 'yes', from: 'box-h' }, why: 'non-boolean --held' },
      { values: { repo, program: PROGRAM, held: 'true', at: 'nope', from: 'box-h' }, why: 'bad --at' },
      { values: { repo, program: PROGRAM, held: 'true', reason: 'x'.repeat(holdLedgerCli.REASON_MAX + 1), from: 'box-h' }, why: 'long --reason' },
      { values: { repo, program: PROGRAM, held: 'true' }, why: 'no --from' },
    ];
    for (const entry of bad) {
      const res = await run(opts({ positionals: ['record'], values: entry.values }), repo);
      assert.equal(res.code, 2, `${entry.why}: ${res.err}`);
    }
    assert.equal(fs.existsSync(path.join(repo, '.git', 'landing', LEDGER_FILENAME)), false, 'not one refused record wrote a ledger');
  });

  test('a --repo that is not a checkout is a usage refusal (exit 2)', async () => {
    const notRepo = tempDir('ctm-hold-ledger-nonrepo-');
    const res = await run(opts({ positionals: ['record'], values: { repo: notRepo, program: PROGRAM, held: 'true', from: 'box-h' } }), notRepo);
    assert.equal(res.code, 2);
  });

  test('show prints the ledger read-only (exit 0), and its own usage refusals exit 2', async () => {
    const repo = holdRepo();
    await run(opts({ positionals: ['record'], values: { repo, program: PROGRAM, held: true, held_redundant: 'true', from: 'box-h' } }), repo);
    await run(opts({ positionals: ['record'], values: { repo, program: PROGRAM, held: 'true', from: 'box-h' } }), repo);
    const shown = await run(opts({ positionals: ['show'], values: { repo } }), repo);
    assert.equal(shown.code, 0);
    const payload = JSON.parse(shown.out);
    assert.equal(payload.ok, true);
    assert.equal(payload.programs[PROGRAM].held, true);
    assert.match(shown.out, new RegExp(LEDGER_FILENAME));

    // No --repo, and a repo with no landing root, are both usage refusals.
    assert.equal((await run(opts({ positionals: ['show'], values: {} }), repo)).code, 2);
    assert.equal((await run(opts({ positionals: ['show'], values: { repo: tempDir('ctm-hold-ledger-nonrepo2-') } }), repo)).code, 2);
  });

  test('cmdHoldLedger: an unknown subcommand and no subcommand are usage (2); help is 0', async () => {
    assert.equal((await run(opts({ positionals: ['bogus'] }), process.cwd())).code, 2);
    assert.equal((await run(opts({ positionals: [] }), process.cwd())).code, 2);
    assert.equal((await run(opts({ positionals: ['help'] }), process.cwd())).code, 0);
  });
});

// --- `lib/program/hold-propagate.js` — the sender half ------------------------------------
//
// Everything is injected: the role child, the async git and the CTM bridge client. No child process and
// no network are started.

const holdPropagate = require('../lib/program/hold-propagate');

/** The role payload `land integrator status --json` prints (lib/landing/integrator-cli.js#status). */
function rolePayload(role, boxId, integrator) {
  return { contract: 2, ok: true, role, integrator, integratorConfigured: true, boxId, repair: null, ahead: 0, behind: 0, target: 'main' };
}

/** An execFile spy answering only the role read — records its calls so "exactly one / zero children" is
 *  assertable. */
function roleChild(payload) {
  const calls = [];
  const execFile = (file, argv, options, callback) => {
    calls.push({ file, argv, options });
    callback(null, `${JSON.stringify(payload)}\n`, '');
  };
  return { calls, execFile };
}

const MIRROR_ROLE = { role: 'mirror', integrator: 'box-i', boxId: 'box-h', configured: true };

/** An async git runner answering only `landing.integratorMachine` (unset when `value` is blank) — so the
 * machine read never spawns a real git in these unit tests. */
function machineGit(value = '') {
  return async (cwd, args) => (Array.isArray(args) && args.some((arg) => String(arg).includes('integratorMachine')) ? value : '');
}

describe('hold-propagate', () => {
  test('readRole is ONE async child and maps the payload; localBoxId reads the box id', async () => {
    const child = roleChild(rolePayload('mirror', 'box-h', 'box-i'));
    const role = await holdPropagate.readRole('/repo', { execFile: child.execFile });
    assert.deepEqual(role, MIRROR_ROLE);
    assert.equal(child.calls.length, 1);
    assert.deepEqual(child.calls[0].argv.slice(1), ['integrator', 'status', '--json']);
    const boxId = await holdPropagate.localBoxId('/repo', { execFile: roleChild(rolePayload('mirror', 'box-h', 'box-i')).execFile });
    assert.equal(boxId, 'box-h');
  });

  test('readRole answers null (never throws) on an unreadable repo, an empty repo, and a bad child', async () => {
    assert.equal(await holdPropagate.readRole('', {}), null);
    const badChild = { execFile: (file, argv, options, callback) => callback({ code: 3 }, '', '') };
    assert.equal(await holdPropagate.readRole('/repo', { execFile: badChild.execFile }), null);
  });

  test('integratorRepoOf prefers the injected path, else the async git config', async () => {
    assert.equal(await holdPropagate.integratorRepoOf('/repo', { integratorRepo: '/mnt/tools' }), '/mnt/tools');
    const seen = [];
    const git = async (cwd, args) => { seen.push({ cwd, args }); return '/mnt/checked-out-tools\n'; };
    assert.equal(await holdPropagate.integratorRepoOf('/repo', { git }), '/mnt/checked-out-tools');
    assert.deepEqual(seen[0].args, ['config', '--get', 'landing.integratorRepo']);
    // An unset key (git exit 1) or no git at all is null, never a throw.
    assert.equal(await holdPropagate.integratorRepoOf('/repo', { git: async () => { throw new Error('exit 1'); } }), null);
  });

  test('sendHold ships the exact `landing.forward {stage:hold}` args and normalizes the reply', async () => {
    const sent = [];
    // The receiver answers `{ok:true, rev}` ONLY after its `land hold-ledger record` child
    // exited 0 AND printed `{ok:true}` — i.e. after the ledger document's rename completed.
    const callBridge = async (request) => { sent.push(request); return { ok: true, result: { status: 0, ok: true, rev: 4, stdout: '{"ok":true,"rev":4}\n' } }; };
    const out = await holdPropagate.sendHold(
      { repo: '/mnt/tools', programId: PROGRAM, held: false, at: '2026-11-24T00:00:00.000Z', reason: 'x', from: 'box-h', machine: 'box-i' },
      { callBridge, callerSessionId: 'sess-1' },
    );
    assert.deepEqual(out, { sent: true, acked: true, rev: 4, failures: [] });
    assert.deepEqual(sent[0], {
      callerSessionId: 'sess-1',
      op: 'landing.forward',
      args: { stage: 'hold', repo: '/mnt/tools', programId: PROGRAM, held: false, at: '2026-11-24T00:00:00.000Z', reason: 'x', from: 'box-h' },
      machine: 'box-i',
      deadlineMs: holdPropagate.PROPAGATE_DEADLINE_MS,
    });
    // A hub refusal is `{sent:false, acked:false, failures:[{code,message}]}` — never a throw.
    const refused = await holdPropagate.sendHold({ repo: '/mnt/tools', programId: PROGRAM, held: true, from: 'box-h' }, { callBridge: async () => ({ ok: false, error: { code: 'op_failed', message: 'nope' } }) });
    assert.equal(refused.sent, false);
    assert.equal(refused.acked, false);
    assert.equal(refused.failures[0].code, 'op_failed');
    // The op ANSWERED but its child did NOT write (a `hold_home_mismatch`): `sent` is true —
    // the op reached the integrator — but `acked` is false and the refusal is REPORTED, never a success.
    const unacked = await holdPropagate.sendHold(
      { repo: '/mnt/tools', programId: PROGRAM, held: true, from: 'box-h' },
      { callBridge: async () => ({ ok: true, result: { status: 1, ok: false, error: 'hold_home_mismatch', stdout: '{"ok":false,"error":"hold_home_mismatch"}\n' } }) },
    );
    assert.equal(unacked.sent, true, 'the op did reach the integrator');
    assert.equal(unacked.acked, false, 'but its ledger write did not finish');
    assert.equal(unacked.failures[0].code, 'hold_home_mismatch');
  });

  test('propagateHold: a MIRROR ships to the integrator box and reports the ACK', async () => {
    const sent = [];
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, at: null, reason: '', role: MIRROR_ROLE },
      { integratorRepo: '/mnt/tools', git: machineGit(''), callBridge: async (request) => { sent.push(request); return { ok: true, result: { status: 0, ok: true, rev: 2 } }; } },
    );
    assert.deepEqual(
      { sent: out.sent, acked: out.acked, skipped: out.skipped, state: out.state, boxId: out.boxId, rev: out.rev, failures: out.failures },
      { sent: true, acked: true, skipped: null, state: 'acknowledged', boxId: 'box-h', rev: 2, failures: [] },
    );
    assert.equal(typeof out.at, 'string', 'the acknowledgement is stamped with the instant it arrived');
    assert.equal(sent[0].args.repo, '/mnt/tools', 'the payload repo is the integrator checkout, not this box\'s');
    assert.equal(sent[0].args.from, 'box-h', 'the entry is homed on THIS box');
    assert.equal(sent[0].machine, 'box-i');
    // A delivery that reached the box but was REFUSED there is `state:'failed'`, never a success.
    const refused = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: MIRROR_ROLE },
      { integratorRepo: '/mnt/tools', git: machineGit(''), callBridge: async () => ({ ok: true, result: { status: 1, ok: false, error: 'hold_home_mismatch' } }) },
    );
    assert.equal(refused.state, 'failed');
    assert.equal(refused.acked, false);
    assert.equal(refused.failures[0].code, 'hold_home_mismatch');
  });

  test('propagateHold: the bounded deadline answers `pending` when the integrator never acks', async () => {
    // The leg stays open for ever: the sender must answer at its own deadline, and say `pending` — NOT a
    // success, so the EM's call reports `effective:false` and the watchdog re-sends.
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: MIRROR_ROLE },
      { integratorRepo: '/mnt/tools', git: machineGit(''), deadlineMs: 5, callBridge: () => new Promise(() => {}) },
    );
    assert.deepEqual(
      { sent: out.sent, acked: out.acked, skipped: out.skipped, state: out.state, failures: out.failures },
      { sent: false, acked: false, skipped: 'pending', state: 'pending', failures: [] },
    );
  });

  test('a box that IS the integrator does NOT send — its local write already seeded the ledger', async () => {
    let called = false;
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: { role: 'integrator', integrator: 'box-i', boxId: 'box-i', configured: true } },
      { integratorRepo: '/mnt/tools', callBridge: async () => { called = true; return { ok: true, result: {} }; } },
    );
    // This box's OWN ledger write IS the acknowledgement — `local`, acked, no send at all.
    assert.deepEqual(
      { sent: out.sent, acked: out.acked, skipped: out.skipped, state: out.state, boxId: out.boxId, rev: out.rev, failures: out.failures },
      { sent: false, acked: true, skipped: 'integrator', state: 'local', boxId: 'box-i', rev: null, failures: [] },
    );
    assert.equal(called, false, 'no bridge call from the integrator box');
  });

  test('propagateHold reads the role ONCE: a caller-supplied `null` role does not re-spawn', async () => {
    const child = roleChild(rolePayload('mirror', 'box-h', 'box-i'));
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: null },
      { execFile: child.execFile, integratorRepo: '/mnt/tools', callBridge: async () => ({ ok: true, result: {} }) },
    );
    assert.equal(out.sent, false);
    assert.equal(out.skipped, 'role_unreadable');
    assert.equal(child.calls.length, 0, 'a known-unreadable role is not read a second time');
    // With role UNDEFINED the read runs — exactly once.
    const child2 = roleChild(rolePayload('mirror', 'box-h', 'box-i'));
    await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true },
      { execFile: child2.execFile, integratorRepo: '/mnt/tools', git: machineGit(''), callBridge: async () => ({ ok: true, result: {} }) },
    );
    assert.equal(child2.calls.length, 1);
  });

  test('propagateHold reports each way a send cannot be made, and never throws', async () => {
    const deps = { callBridge: async () => ({ ok: true, result: {} }), integratorRepo: '/mnt/tools', git: machineGit('') };
    const cases = [
      [{}, 'invalid_request'],
      [{ repo: '/repo' }, 'invalid_request'],
      [{ repo: '/repo', programId: PROGRAM, role: null }, 'role_unreadable'],
      [{ repo: '/repo', programId: PROGRAM, role: { role: 'mirror', integrator: 'box-i', boxId: '', configured: true } }, 'box_id_unset'],
      [{ repo: '/repo', programId: PROGRAM, role: { role: 'mirror', integrator: null, boxId: 'box-h', configured: true } }, 'integrator_unset'],
    ];
    for (const [request, skipped] of cases) {
      const out = await holdPropagate.propagateHold(request, deps);
      assert.equal(out.sent, false, JSON.stringify(request));
      assert.equal(out.skipped, skipped, `${JSON.stringify(request)} -> ${out.skipped}`);
      assert.ok(Array.isArray(out.failures));
    }
    // No integrator checkout path (git config unset) is its own refusal.
    const unset = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, role: MIRROR_ROLE },
      { callBridge: async () => ({ ok: true, result: {} }), git: async () => { throw new Error('exit 1'); } },
    );
    assert.equal(unset.skipped, 'integrator_repo_unset');
    // A bridge that THROWS is a reported refusal, not an escape.
    const boom = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, role: MIRROR_ROLE },
      { integratorRepo: '/mnt/tools', git: machineGit(''), callBridge: async () => { throw new Error('hub down'); } },
    );
    assert.equal(boom.sent, false);
    assert.equal(boom.skipped, 'refused');
    assert.match(boom.failures[0].message, /hub down/);
  });
});

// --- the reseed tick is the hold's RETRY and stamps `home` ---------------------------------

describe('hold-reseed home + forward', () => {
  test('reseedProgram stamps home from deps.readRole and forwards changed entries only', async () => {
    const wt = reseedWorktree();
    const root = path.join(wt, '.git', 'landing');
    const db = fakeCoreDb([{ id: PROGRAM, publication_hold_json: JSON.stringify({ held: true, reason: 'freeze' }) }], [gitLane(PROGRAM, wt)]);
    const readRole = async () => ({ role: 'mirror', integrator: 'box-i', boxId: 'box-h', configured: true });
    const forwards = [];
    const propagate = async (request) => { forwards.push(request); return { sent: true, failures: [] }; };
    const first = await reseedProgram(db, { id: PROGRAM }, { readRole, propagate });
    assert.deepEqual(first.written, [root]);
    assert.deepEqual(first.sent, [wt]);
    assert.equal(forwards.length, 1);
    assert.equal(forwards[0].held, true);
    assert.equal((await readHoldLedger(root)).programs[PROGRAM].home, 'box-h');
    // A steady state (nothing changed, no retry) forwards nothing.
    const steady = await reseedProgram(db, { id: PROGRAM }, { readRole, propagate });
    assert.deepEqual(steady.written, []);
    assert.deepEqual(steady.sent, []);
    assert.equal(forwards.length, 1, 'an unchanged entry is not re-sent');
    // `sendAnyway` (the step's retry after a failed send) re-sends even an unchanged entry.
    const retry = await reseedProgram(db, { id: PROGRAM }, { readRole, propagate, sendAnyway: true });
    assert.deepEqual(retry.sent, [wt]);
    assert.equal(forwards.length, 2);
  });

  test('reseedProgram with NO propagate/readRole spawns nothing (the bare call, as before propagation)', async () => {
    const wt = reseedWorktree();
    const db = fakeCoreDb([{ id: PROGRAM, publication_hold_json: null }], [gitLane(PROGRAM, wt)]);
    const out = await reseedProgram(db, { id: PROGRAM }, {});
    assert.deepEqual(out.sent, []);
    assert.deepEqual(out.sendFailures, []);
    assert.equal(out.written.length, 1, 'the local write still happens');
  });

  test('the tick re-sends a program whose last forward FAILED, and reports the failure count', async () => {
    const wt = reseedWorktree();
    const db = fakeCoreDb([{ id: PROGRAM, publication_hold_json: null }], [gitLane(PROGRAM, wt)]);
    let clock = Date.parse('2026-11-24T00:00:00.000Z');
    let attempt = 0;
    const propagate = async () => { attempt += 1; return attempt === 1 ? { sent: false, failures: [{ code: 'op_failed', message: 'x' }] } : { sent: true, failures: [] }; };
    const step = createHoldReseedStep({
      db, now: () => clock, env: {}, intervalMs: 60_000,
      readRole: async () => ({ role: 'mirror', integrator: 'box-i', boxId: 'box-h', configured: true }),
      propagate,
    });
    const first = await step.tickOnce();
    assert.equal(first.send_failures, 1);
    assert.equal(first.sent, 0);
    clock += 60_001;
    const second = await step.tickOnce();
    assert.equal(second.sent, 1, 'the retry re-sent the unchanged entry');
    assert.equal(second.send_failures, 0);
  });
});

// --- a hold that cannot be DELIVERED is reported (rate-limited) ----------------------------
//
// The forward seam (`deps.propagate`) folds a failed delivery into `sendFailures` — and before this
// change the tick dropped it on the floor, so a dead path was invisible for ever. Every failure now
// gets one warn line, rate-limited to one per (programId, failure code) per HOLD_WARN_INTERVAL_MS, on
// the tick's own injectable clock.

describe('hold-reseed reports an undeliverable hold, rate-limited', () => {
  test('HOLD_WARN_INTERVAL_MS is one hour', () => {
    assert.equal(HOLD_WARN_INTERVAL_MS, 3_600_000);
  });

  test('one warn per (program, code) per hour — quiet inside the bound, loud past it', async () => {
    const wt = reseedWorktree();
    const db = fakeCoreDb([{ id: PROGRAM, publication_hold_json: null }], [gitLane(PROGRAM, wt)]);
    let clock = Date.parse('2026-11-24T00:00:00.000Z');
    const warns = [];
    const propagate = async () => ({ sent: false, failures: [{ code: 'role_unreadable', message: 'no role answered' }] });
    const step = createHoldReseedStep({
      db, now: () => clock, env: {}, intervalMs: 1, warn: (line) => warns.push(line),
      readRole: async () => ({ role: 'mirror', integrator: 'box-i', boxId: 'box-h', configured: true }),
      propagate,
    });

    const first = await step.tickOnce();
    assert.equal(first.send_failures, 1);
    assert.equal(warns.length, 1, 'the first failed delivery is reported');
    assert.match(warns[0], new RegExp(`\\[hold-reseed\\] program ${PROGRAM}: hold not delivered to the integrator`));
    assert.match(warns[0], /role_unreadable/);
    assert.ok(warns[0].includes(wt), 'the line names the repo that could not be reached');

    clock += HOLD_WARN_INTERVAL_MS - 1;
    await step.tickOnce();
    assert.equal(warns.length, 1, 'the same pair inside the hour stays quiet');

    clock += 1;
    await step.tickOnce();
    assert.equal(warns.length, 2, 'past the hour the same pair is reported again');
  });

  test('distinct failure codes warn independently', async () => {
    const wt = reseedWorktree();
    const db = fakeCoreDb([{ id: PROGRAM, publication_hold_json: null }], [gitLane(PROGRAM, wt)]);
    let clock = Date.parse('2026-11-24T00:00:00.000Z');
    const warns = [];
    const propagate = async () => ({
      sent: false,
      failures: [{ code: 'role_unreadable', message: 'no role' }, { code: 'op_failed', message: 'boom' }],
    });
    const step = createHoldReseedStep({
      db, now: () => clock, env: {}, intervalMs: 1, warn: (line) => warns.push(line),
      readRole: async () => ({ role: 'mirror', integrator: 'box-i', boxId: 'box-h', configured: true }),
      propagate,
    });

    assert.equal((await step.tickOnce()).send_failures, 2);
    assert.equal(warns.length, 2, 'one line per distinct code');
    assert.match(warns[0], /role_unreadable/);
    assert.match(warns[1], /op_failed/);
    clock += 5_000;
    await step.tickOnce();
    assert.equal(warns.length, 2, 'both codes stay quiet inside the hour');
  });

  test('a delivered hold warns nothing at all', async () => {
    const wt = reseedWorktree();
    const db = fakeCoreDb([{ id: PROGRAM, publication_hold_json: null }], [gitLane(PROGRAM, wt)]);
    const warns = [];
    const step = createHoldReseedStep({
      db, now: () => 0, env: {}, intervalMs: 1, warn: (line) => warns.push(line),
      readRole: async () => ({ role: 'mirror', integrator: 'box-i', boxId: 'box-h', configured: true }),
      propagate: async () => ({ sent: true, failures: [] }),
    });
    const out = await step.tickOnce();
    assert.equal(out.sent, 1);
    assert.deepEqual(warns, []);
  });
});

// --- the ledger REVISION (`rev`) — the take's freshness proof ------------------------------
//
// A runner pass reads the ledger ONCE and draws LATER. Every write bumps a monotonic `rev`, so a pass
// that re-reads the document just before its draw can prove whether anything landed in the window. These
// tests pin the writer's counter, the reader's normalizer and the recompute's contract.

describe('the ledger revision proves the take is fresh', () => {
  test('writeHoldEntry bumps rev monotonically; readHoldLedger reports it', async () => {
    const root = ledgerRootDir();
    const first = await writeHoldEntry(root, PROGRAM, { held: true, reason: 'freeze' });
    assert.equal(first.rev, 1, 'a document written for the first time is rev 1');
    assert.equal((await readHoldLedger(root)).rev, 1);
    const second = await writeHoldEntry(root, 'prg_other', { held: false, reason: '' });
    assert.equal(second.rev, 2, 'every write bumps the document revision, not just a program\'s own');
    assert.equal((await readHoldLedger(root)).rev, 2);
  });

  test('a document written before revisions existed (no rev) reads as rev 0, and its first write makes it 1', async () => {
    const root = ledgerRootDir();
    fs.writeFileSync(path.join(root, LEDGER_FILENAME), JSON.stringify({ version: LEDGER_VERSION, programs: {} }), 'utf8');
    assert.equal((await readHoldLedger(root)).rev, 0);
    assert.equal((await writeHoldEntry(root, PROGRAM, { held: false })).rev, 1);
  });

  test('the CLI record payload carries the new rev (the sender mirrors it)', async () => {
    const repo = tempDir('ctm-hold-rev-repo-');
    fs.mkdirSync(path.join(repo, '.git'));
    const out = [];
    const code = await holdLedgerCli.cmdHoldLedger(
      { flags: new Set(['json']), values: { repo, program: PROGRAM, held: 'false', from: 'box-h' }, positionals: ['record'], write: (t) => out.push(t) },
      repo,
    );
    assert.equal(code, 0);
    assert.equal(JSON.parse(out.join('')).rev, 1);
  });

  test('heldJobIdsFromFacts recomputes from a FRESH ledger, so a write under the take is honoured', async () => {
    const job = stampedJob(PROGRAM);
    // The pass read a RELEASED ledger (rev 1) — nothing held.
    const pass = await heldPassSnapshot([job], { config: AUTO_CONFIG, env: {}, root: '/r', readLedger: async () => ({ ok: true, programs: { [PROGRAM]: { held: false, by: 'watchdog' } }, rev: 1 }) });
    assert.deepEqual(pass.ids, []);
    assert.deepEqual(pass.revs, { '/r': 1 });
    // A HOLD landed between the pass read and the take (rev 2): the recompute excludes the job.
    assert.deepEqual(heldJobIdsFromFacts(pass.facts, () => ({ ok: true, programs: { [PROGRAM]: { held: true, reason: 'freeze' } }, rev: 2 })), [job.id]);
    // The reverse: a RELEASE landing under the take lets the job through.
    const held0 = await heldPassSnapshot([job], { config: AUTO_CONFIG, env: {}, root: '/r', readLedger: async () => ({ ok: true, programs: { [PROGRAM]: { held: true } }, rev: 5 }) });
    assert.deepEqual(held0.ids, [job.id]);
    assert.deepEqual(heldJobIdsFromFacts(held0.facts, () => ({ ok: true, programs: { [PROGRAM]: { held: false, by: 'watchdog' } }, rev: 6 })), []);
    // An UNREADABLE fresh document fails closed for the program member, exactly as the pass read would.
    assert.deepEqual(heldJobIdsFromFacts(held0.facts, () => ({ ok: false, programs: {}, rev: 0 })), [job.id]);
  });
});

// --- a forwarded RELEASE is a LEASE --------------------------------------------------------
//
// An entry written through the `hold` stage (`by` = `forward:<box>`) with `held:false` is believed only
// for `RELEASE_LEASE_MS`; the owner re-states it well inside that bound (the reseed tick), so an
// abandoned home box cannot keep a repository's jobs open for ever.

/** A ledger entry as `land hold-ledger record` writes it for a forwarded release. */
function forwardedRelease(writtenAt, overrides = {}) {
  return { held: false, at: null, reason: '', writtenAt, by: 'forward:box-h', home: 'box-h', ...overrides };
}

describe('the forwarded-release lease', () => {
  const T0 = Date.parse('2026-11-24T00:00:00.000Z');

  test('only a FORWARDED release expires — a local write and any held entry never do', () => {
    assert.equal(releaseLeaseExpired(forwardedRelease('2026-11-24T00:00:00.000Z'), { now: T0 + RELEASE_LEASE_MS + 1 }), true);
    assert.equal(releaseLeaseExpired(forwardedRelease('2026-11-24T00:00:00.000Z'), { now: T0 + RELEASE_LEASE_MS - 1 }), false, 'inside the lease');
    assert.equal(releaseLeaseExpired({ held: false, writtenAt: '2020-01-01T00:00:00.000Z', by: 'watchdog' }, { now: T0 }), false, 'a locally written release is durable');
    assert.equal(releaseLeaseExpired({ held: false, writtenAt: '2020-01-01T00:00:00.000Z', by: '' }, { now: T0 }), false);
    assert.equal(releaseLeaseExpired({ held: true, writtenAt: '2020-01-01T00:00:00.000Z', by: 'forward:box-h' }, { now: T0 }), false, 'a live hold is never expired');
  });

  test('an unreadable writtenAt fails closed, and `leaseMs` shrinks the bound (tests)', () => {
    assert.equal(releaseLeaseExpired(forwardedRelease(null), { now: T0 }), true);
    assert.equal(releaseLeaseExpired(forwardedRelease('not-a-date'), { now: T0 }), true);
    assert.equal(releaseLeaseExpired(forwardedRelease('2026-11-24T00:00:00.000Z'), { now: T0 + 100, leaseMs: 50 }), true);
    assert.equal(releaseLeaseExpired(forwardedRelease('2026-11-24T00:00:00.000Z'), { now: T0 + 100, leaseMs: 500 }), false);
  });

  test('the runner reads an expired forwarded release as `publication_hold_unverified`', async () => {
    const job = stampedJob(PROGRAM);
    const fresh = async () => ({ ok: true, programs: { [PROGRAM]: forwardedRelease('2026-11-24T00:00:00.000Z') }, rev: 1 });
    assert.equal(await publicationHoldReason(job, { config: AUTO_CONFIG, env: {}, readLedger: fresh, now: T0 + 60_000 }), null, 'inside the lease the release holds');
    assert.equal(await publicationHoldReason(job, { config: AUTO_CONFIG, env: {}, readLedger: fresh, now: T0 + RELEASE_LEASE_MS + 1 }), UNVERIFIED, 'past the lease the runner stops believing it');
    assert.equal(await publicationHoldReason(job, { config: AUTO_CONFIG, env: {}, readLedger: fresh, now: T0 }), null);
  });

  test('the reseed tick RE-SENDS a released program on the refresh cadence, and never re-sends a held one', async () => {
    const wt = reseedWorktree();
    let clock = Date.parse('2026-11-24T00:00:00.000Z');
    const forwards = [];
    const propagate = async (request) => { forwards.push(request); return { sent: true, failures: [] }; };
    const released = fakeCoreDb([{ id: PROGRAM, publication_hold_json: null }], [gitLane(PROGRAM, wt)]);
    const step = createHoldReseedStep({
      db: released, now: () => clock, env: {}, intervalMs: 60_000,
      readRole: async () => MIRROR_ROLE, propagate,
    });
    await step.tickOnce();
    assert.equal(forwards.length, 1, 'the first tick seeds the (released) entry and sends it once');
    assert.equal(forwards[0].held, false);
    clock += 60_001;
    await step.tickOnce();
    assert.equal(forwards.length, 1, 'inside the refresh window a steady release is not re-sent');
    clock += 180_000;
    await step.tickOnce();
    assert.equal(forwards.length, 2, 'the release is refreshed well inside the lease');
    clock += 60_000;
    await step.tickOnce();
    assert.equal(forwards.length, 2, 'and not before the next window');

    // A HELD program is never sent on a cadence — only its own change/retry does.
    const held = fakeCoreDb([{ id: PROGRAM, publication_hold_json: JSON.stringify({ held: true, reason: 'freeze' }) }], [gitLane(PROGRAM, wt)]);
    const heldForwards = [];
    const heldStep = createHoldReseedStep({
      db: held, now: () => clock, env: {}, intervalMs: 60_000,
      readRole: async () => MIRROR_ROLE,
      propagate: async (request) => { heldForwards.push(request); return { sent: true, failures: [] }; },
    });
    await heldStep.tickOnce();
    assert.equal(heldForwards.length, 1, 'the change is sent');
    clock += 600_000;
    const steady = await heldStep.tickOnce();
    assert.equal(heldForwards.length, 1, 'a steady HELD program is never refreshed');
    assert.equal(steady.refreshed, 0);
  });
});

// --- the hold route's response shape --------------------------------------------------------
//
// The POST body is built by the PURE `holdResponse`, so the acknowledgement contract ("effective" only
// when every landing root is in force at the integrator) is pinned here without sqlite.
//
// The contract is imported from its own zero-require leaf, NOT from the route module
// (`lib/api/program-publication-hold.js`): the route module requires `../../db`, and dragging the whole
// session/transcript stack into this unit test trips test-reach-lint `hubFilesOver25Pct`. The route module
// re-exports the same objects, so this is the identical implementation.

const holdRoute = require('../lib/program/hold-response');

describe('the hold route response', () => {
  const HOLD = { held: true, at: '2026-11-24T00:00:00.000Z', reason: 'freeze', by_session: 'sess-fixture' };
  /** `mirrorHoldToLanes`'s value for one root in `state`. */
  function mirrorResult(state, extra = {}) {
    return {
      mirrored: ['/wt'], mirrorFailures: [], ledgerWritten: ['/r'], ledgerFailures: [],
      integratorSent: state === 'local' ? [] : ['/wt'],
      integratorAcked: state === 'local' || state === 'acknowledged' ? ['/wt'] : [],
      integratorFailures: state === 'failed' ? [{ worktreePath: '/wt', code: 'hold_home_mismatch', message: 'x' }] : [],
      roots: [{ root: '/r', worktree_path: '/wt', role: 'mirror', integrator: { state, ...(state === 'failed' ? { code: 'hold_home_mismatch' } : {}) } }],
      ...extra,
    };
  }

  test('`effective:true` exactly when every landing root is local|acknowledged', () => {
    for (const state of ['local', 'acknowledged']) {
      const body = holdRoute.holdResponse(HOLD, mirrorResult(state));
      assert.equal(body.effective, true, state);
      assert.equal(body.ok, true);
      assert.equal(body.next_step, undefined, 'an effective hold needs no next step');
    }
    for (const state of ['pending', 'failed']) {
      const body = holdRoute.holdResponse(HOLD, mirrorResult(state));
      assert.equal(body.effective, false, state);
      assert.equal(body.ok, true, 'a non-effective set is still recorded, never an error');
      assert.equal(body.next_step, holdRoute.NEXT_STEP, state);
      assert.equal(body.landing_roots.length, 1);
      assert.equal(body.landing_roots[0].integrator.state, state);
    }
  });

  test('one pending root among several makes the whole set non-effective', () => {
    const result = mirrorResult('acknowledged');
    result.roots.push({ root: '/other', worktree_path: '/wt2', role: 'mirror', integrator: { state: 'pending' } });
    const body = holdRoute.holdResponse(HOLD, result);
    assert.equal(body.effective, false);
    assert.deepEqual(body.landing_roots.map((r) => r.integrator.state), ['acknowledged', 'pending']);
    assert.deepEqual(body.integrator_acked, ['/wt']);
  });

  test('NO landing root at all is not effective, and says so in its own words', () => {
    const body = holdRoute.holdResponse(HOLD, { mirrored: [], mirrorFailures: [], ledgerWritten: [], ledgerFailures: [], integratorSent: [], integratorAcked: [], integratorFailures: [], roots: [] });
    assert.equal(body.effective, false);
    assert.equal(body.next_step, holdRoute.NEXT_STEP_NO_ROOT);
    assert.deepEqual(body.landing_roots, []);
  });

  test('a release is reported the same way, and the body always carries the recorded hold', () => {
    const release = { held: false, at: null, reason: '', by_session: 'sess-fixture' };
    const ok = holdRoute.holdResponse(release, mirrorResult('acknowledged'));
    assert.equal(ok.effective, true);
    assert.equal(ok.hold.held, false, 'the stored release is echoed whatever the mirror did');
    const late = holdRoute.holdResponse(release, mirrorResult('pending'));
    assert.equal(late.effective, false);
    assert.match(late.next_step, /re-sends it every few minutes/);
  });
});
