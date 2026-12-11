'use strict';

// The isolated broker harness the probe was run with,
// rebuilt as a real test.
//
//   RETIRED as an assertion (review correction). With capacity 1, one
//          holder holding the single slot and three waiters poll the admission
//          mutex on a fixed cadence; the `.admission*` fs.watch events/s is
//          REPORTED, not asserted. The design deliberately keeps the legacy `.admission`
//          dir claim NESTED inside the kernel lock for old trees, so the
//          `.admission*` events per transaction are the same in both protocols
//          and the per-second rate only tracks the poll rate. In this
//          same harness, the base and new protocols produce essentially the same
//          events per transaction -- so the rate does not discriminate. What the
//          design targets is unique paths, which this case bounds.
//   A COUNT, not a rate: at most 2 unique paths per waiter process
//          (`WAITER_COUNT * 2`), plus the shared `.admission` and
//          `.admission.lock` (`+ 2`) -- no time denominator anywhere.
//   A BASE broker (an earlier revision of the broker, next to
//          copies of the CURRENT helper modules it requires) and a NEW broker
//          run acquisition loops on the SAME dir concurrently, each marking a
//          shared O_EXCL file for the whole of fn(); 0 overlaps over the
//          acquisitions each completed.
//
// WHY THE ACTORS SPEAK TO _withAdmissionLock DIRECTLY: the admission mutex is
// the producer under test, and acquire()'s idle gate would silently skip
// its polls on a busy host -- the very host this runs on. `_withAdmissionLock`
// is the transaction every poll of every waiter goes through, and it is the site
// that changes, so the harness drives it directly and measures the filesystem.
//
// The whole file is skipped with a visible reason on non-darwin: the rule is the
// darwin O_EXLOCK path (Linux has no O_EXLOCK, and every other platform keeps
// today's mkdir-only admission), so there is nothing to measure there.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync, spawn } = require('node:child_process');
const { waitFor } = require('../tools/wait-for');
// This test's fences are read off a real
// fs.watch; a degraded host must report INCONCLUSIVE (rc 3), never a red test.
const { requireHostFsEvents } = require('../tools/host-precondition');

const REPO_ROOT = path.resolve(__dirname, '..');
const BROKER_MODULE = path.join(REPO_ROOT, 'tools', 'test-slot-broker.js');
// The tree an earlier probe compared against.
const BASE_BROKER_COMMIT = 'deadbeef00';
const DARWIN = process.platform === 'darwin';
const NON_DARWIN_SKIP = 'the admission path measured here is darwin-only (the O_EXLOCK kernel lock); Linux has no O_EXLOCK and keeps the legacy mkdir path';

const POLLS_PER_WAITER = 48;   // A FIXED work count, never a duration
const WAITER_POLL_MS = 250;    // the cadence between polls INSIDE the actor process
const WAITER_COUNT = 3;
const EXCLUSION_TARGET = 200;  // Exactly 200 acquisitions each
const HELPER_MODULES = [
  'test-host-sample.js',
  'test-admission-queue.js',
  'test-admission-policy.js',
  'test-process-registry.js',
  'test-logical-slot-mutation.js',
  'test-broker-context.js',
];

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// The two actor sources live in a temp dir, never in the repo: this file's
// scope is the broker plus its own tests, and a test that writes into bin/ would
// be a second producer of the churn it is measuring.
const CHURN_ACTOR = `
'use strict';
const fs = require('node:fs');
const { HostSlotBroker } = require(process.argv[2]);
const dir = process.argv[3];
const mode = process.argv[4];
// A FIXED poll count, never a duration: the actor's wall-clock runtime is a
// function of the host, but its WORK is the same on a loaded and an idle host.
const polls = Number(process.argv[5]);
const pollMs = Number(process.argv[6]);
const readiness = process.argv[7];

// The deterministic instrument: every path this process MINTS under the
// broker dir (the only calls that can produce a path fseventsd has not seen).
// renameSync and writeFileSync never mint an unseen path here -- they land on
// '.admission', on owner.json inside a counted container, or as
// '<container>/lease' -- so mkdirSync (non-recursive: the fixed name) plus
// mkdtempSync (the fallback and every earlier name) is the whole population.
const created = new Set();
const realFs = require('node:fs');
const spyFs = new Proxy(realFs, {
  get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver);
    if (typeof value !== 'function') return value;
    if (property === 'mkdirSync') {
      return (dirPath, ...rest) => {
        const produced = value.apply(target, [dirPath, ...rest]);
        if (!(rest[0] && rest[0].recursive)) created.add(String(dirPath));
        return produced;
      };
    }
    if (property === 'mkdtempSync') {
      return (prefix, ...rest) => { const produced = value.apply(target, [prefix, ...rest]); created.add(String(produced)); return produced; };
    }
    return value.bind(target);
  },
});
const broker = new HostSlotBroker({ dir, capacity: 1, fs: spyFs, owner: { pid: process.pid, ppid: process.ppid, worktree: dir, phase: mode } });
const request = { cpuSlots: 1, memoryBytes: 1 };
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

(async () => {
  if (mode === 'holder') {
    // The single slot, held until this process is killed: the waiters can never
    // be granted one, so every event measured below belongs to the admission
    // mutex rather than to a successful lease. The readiness file is the causal
    // signal the parent waits on; the teardown SIGKILLs this process.
    broker._claimDir(broker._slotPath(0), broker._ownerSnapshot('hold', request));
    fs.writeFileSync(readiness, String(process.pid));
    setInterval(() => {}, 1000);
    return;
  }
  let attempts = 0;
  // A "transaction" is one completed _withAdmissionLock: every one of them is
  // what produces (or, after the change, fails to produce) filesystem churn.
  let transactions = 0;
  let lockMisses = 0;
  for (let i = 0; i < polls; i += 1) {
    attempts += 1;
    const result = broker._withAdmissionLock('poll', request, () => { transactions += 1; return broker._tryAcquireVectorLocked('poll', request); });
    if (result === null) lockMisses += 1;
    await sleep(pollMs);
  }
  process.stdout.write(JSON.stringify({ attempts, transactions, lockMisses, createdPaths: created.size, created: [...created] }) + '\\n');
})();
`;

const EXCLUSION_ACTOR = `
'use strict';
const fs = require('node:fs');
const { HostSlotBroker } = require(process.argv[2]);
const dir = process.argv[3];
const marker = process.argv[4];
const target = Number(process.argv[5]);
const broker = new HostSlotBroker({ dir, capacity: 1, owner: { pid: process.pid, ppid: process.ppid, worktree: dir, phase: 'exclusion' } });
const request = { cpuSlots: 1, memoryBytes: 1 };
let acquisitions = 0;
let overlaps = 0;
let lockMisses = 0;
// A pure work count: no deadline. The file's own hang guard catches a livelock.
while (acquisitions < target) {
  const outcome = broker._withAdmissionLock('exclusion', request, () => {
    try {
      fs.writeFileSync(marker, String(process.pid), { flag: 'wx' });
    } catch (error) {
      // O_EXCL: somebody else is inside fn() right now. This is the overlap
      // the mixed-protocol pair must never produce.
      if (error && error.code === 'EEXIST') { overlaps += 1; return 'overlap'; }
      throw error;
    }
    const until = Date.now() + 2;
    while (Date.now() < until) { /* hold the critical section long enough to be observable */ }
    fs.unlinkSync(marker);
    return 'ok';
  });
  if (outcome === null) { lockMisses += 1; continue; }
  if (outcome === 'ok') acquisitions += 1;
}
process.stdout.write(JSON.stringify({ acquisitions, overlaps, lockMisses }) + '\\n');
`;

function spawnActor(scriptPath, args, { env } = {}) {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: env ? { ...process.env, ...env } : process.env,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, done };
}

// Every actor prints exactly one JSON line; a crashed or wedged actor is a test
// failure, never a silent zero.
function parseActorResult(result, label) {
  assert.equal(result.code, 0, `${label} exited ${result.code} (signal ${result.signal}): ${result.stderr}`);
  const line = result.stdout.trim().split('\n').filter(Boolean).pop();
  assert.ok(line, `${label} printed no result line`);
  return JSON.parse(line);
}

async function withActors(actors, body) {
  try {
    return await body();
  } finally {
    for (const actor of actors) {
      if (actor.child.exitCode === null && actor.child.signalCode === null) actor.child.kill('SIGKILL');
    }
  }
}

test('admission churn is bounded in a private broker dir', { skip: DARWIN ? false : NON_DARWIN_SKIP }, async (t) => {
  if (!(await requireHostFsEvents(t))) return;
  const root = makeTmpDir('slot-broker-churn-');
  const dir = path.join(root, 'slots');
  const actorDir = makeTmpDir('slot-broker-churn-actors-');
  fs.mkdirSync(dir, { recursive: true });
  const actorPath = path.join(actorDir, 'churn-actor.js');
  fs.writeFileSync(actorPath, CHURN_ACTOR);
  const readiness = path.join(root, 'holder.ready');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(actorDir, { recursive: true, force: true });
  });

  const waiters = [];
  const actors = [];
  const holder = spawnActor(actorPath, [BROKER_MODULE, dir, 'holder', String(POLLS_PER_WAITER), String(WAITER_POLL_MS), readiness]);
  actors.push(holder);
  await withActors(actors, async () => {
    await waitFor(() => fs.existsSync(readiness), { label: 'holder readiness' }); // the slot is held before any waiter starts
    // The watcher runs BEFORE the waiters, so there is no warm-up window to
    // sleep through: every event the waiters produce is observed.
    const observed = [];
    const watcher = fs.watch(dir, (eventType, filename) => {
      observed.push(filename === undefined || filename === null ? '' : String(filename));
    });
    try {
      // Start fence: FSEvents can deliver events from BEFORE the watch began (a watcher that starts
      // late is handed the holder's own `.claim-<pid>` and slot file), and it delivers in
      // order -- so everything observed up to this fence predates the waiters and is dropped.
      fs.writeFileSync(path.join(dir, 'aa-fence'), '');
      await waitFor(() => observed.includes('aa-fence'), { label: 'fs.watch saw the start fence' });
      observed.length = 0;
      for (let i = 0; i < WAITER_COUNT; i += 1) {
        const waiter = spawnActor(actorPath, [BROKER_MODULE, dir, 'waiter', String(POLLS_PER_WAITER), String(WAITER_POLL_MS), readiness]);
        waiters.push(waiter);
        actors.push(waiter);
      }

      const results = await Promise.all(waiters.map((waiter, i) => waiter.done.then((result) => parseActorResult(result, `waiter ${i}`))));
      // Causal fence: FSEvents delivers in order, so once the fence is seen,
      // every event produced by the waiters above has already arrived -- no
      // sleep-based settle. 'zz-fence' is excluded from every count below.
      fs.writeFileSync(path.join(dir, 'zz-fence'), '');
      await waitFor(() => observed.includes('zz-fence'), { label: 'fs.watch saw the fence' });

      const counted = observed.filter((name) => name && name !== 'zz-fence' && name !== 'aa-fence');
      const admissionEvents = counted.filter((name) => name.startsWith('.admission'));
      const uniqueNames = new Set(counted);
      const sortedNames = [...uniqueNames].sort();
      const mintedPaths = results.reduce((sum, result) => sum + result.createdPaths, 0);
      const attempts = results.reduce((sum, result) => sum + result.attempts, 0);
      const transactions = results.reduce((sum, result) => sum + result.transactions, 0);
      const eventsPerTransaction = admissionEvents.length / transactions;
      // Evidence for the report: the polling really happened, and this is what
      // the waiters actually created (their own list, independent of fs.watch).
      // It is REPORTED here, never asserted (see the header for why).
      t.diagnostic(`the old path is retired (the legacy dir claim is kept for old trees); reported, not asserted: .admission* events ${admissionEvents.length} = ${eventsPerTransaction.toFixed(2)}/transaction; unique fs.watch names ${uniqueNames.size} (bound ${WAITER_COUNT * 2 + 3}); names[0..20] ${JSON.stringify(sortedNames.slice(0, 20))}; paths minted ${mintedPaths} (bound ${WAITER_COUNT * 2}); waiter polls ${attempts}, admission transactions ${transactions}`);
      t.diagnostic(`minted sample: ${JSON.stringify(results[0].created.slice(0, 8))}`);

      assert.equal(attempts, WAITER_COUNT * POLLS_PER_WAITER, 'every waiter ran its fixed poll count');
      assert.ok(transactions > 0, 'the waiters really took the admission mutex');
      assert.ok(admissionEvents.length > 0, 'the mutex was really taken in this window (a zero here would make the bound vacuous)');
      // Reported twice: through fs.watch (the case's own instrument) and through
      // the waiters' deterministic count of the paths they actually minted.
      // Both are pure COUNTS -- no per-second denominator.
      // +3, not +2: besides .admission and .admission.lock, the broker's co-located port-block
      // registry (`<dir>/port-blocks`, created once on the first port-bearing claim) is one more
      // FIXED name -- it never grows with polls, so the churn bound itself is unchanged.
      assert.ok(uniqueNames.size <= WAITER_COUNT * 2 + 3, `${uniqueNames.size} unique fs.watch names (at most 2 per waiter, plus .admission, .admission.lock and port-blocks)`);
      // One fixed staging name per process, so the WHOLE window mints at
      // most two paths per waiter no matter how many polls it runs.
      assert.ok(mintedPaths <= WAITER_COUNT * 2, `${mintedPaths} paths minted over ${attempts} polls (at most 2 per waiter)`);
    } finally {
      watcher.close();
    }
  });
});

test('a base broker and a new broker exclude each other on one dir', { skip: DARWIN ? false : NON_DARWIN_SKIP }, async (t) => {
  let baseSource;
  try {
    baseSource = execFileSync('git', ['show', `${BASE_BROKER_COMMIT}:bin/test-slot-broker.js`], { cwd: REPO_ROOT, encoding: 'utf8' });
  } catch (error) {
    t.skip(`base broker ${BASE_BROKER_COMMIT} is not in this clone: ${error.message}`);
    return;
  }

  const root = makeTmpDir('slot-broker-exclusion-');
  const dir = path.join(root, 'slots');
  const baseBin = path.join(root, 'base-bin');
  const actorDir = path.join(root, 'actors');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(baseBin, { recursive: true });
  fs.mkdirSync(actorDir, { recursive: true });
  const marker = path.join(root, 'inside.marker');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // The base broker's own tree is not checked out here, so it gets ITS file from
  // git and the CURRENT copies of the helper modules it requires (that is,
  // "a base broker ... next to copies of the CURRENT helper modules it requires").
  fs.writeFileSync(path.join(baseBin, 'test-slot-broker.js'), baseSource);
  for (const helper of HELPER_MODULES) {
    fs.copyFileSync(path.join(REPO_ROOT, 'tools', helper), path.join(baseBin, helper));
  }
  const actorPath = path.join(actorDir, 'exclusion-actor.js');
  fs.writeFileSync(actorPath, EXCLUSION_ACTOR);

  const baseActor = spawnActor(actorPath, [path.join(baseBin, 'test-slot-broker.js'), dir, marker, String(EXCLUSION_TARGET)]);
  const newActor = spawnActor(actorPath, [BROKER_MODULE, dir, marker, String(EXCLUSION_TARGET)]);
  await withActors([baseActor, newActor], async () => {
    const [base, fresh] = await Promise.all([baseActor.done, newActor.done]);
    const baseResult = parseActorResult(base, 'base actor');
    const newResult = parseActorResult(fresh, 'new actor');
    t.diagnostic(`base ${JSON.stringify(baseResult)} new ${JSON.stringify(newResult)} over ${EXCLUSION_TARGET} acquisitions each`);
    assert.equal(baseResult.overlaps, 0, 'the base broker never found another holder inside fn()');
    assert.equal(newResult.overlaps, 0, 'the new broker never found another holder inside fn()');
    assert.equal(baseResult.acquisitions, EXCLUSION_TARGET, 'the base protocol ran its fixed acquisition count');
    assert.equal(newResult.acquisitions, EXCLUSION_TARGET, 'the new protocol ran its fixed acquisition count');
  });
});
