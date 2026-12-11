'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { acquireDevInstanceLock } = require('../tests/dev-instance-lock');

function makeLockFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dev-lock-test-'));
  return {
    root,
    lockDir: path.join(root, 'lock'),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

// FAKE clock (§9-D): acquireDevInstanceLock (tests/dev-instance-lock.js) reads the global
// Date.now() (:27, :53) and sleeps via the global setTimeout (:13), so mock.timers drives it with
// its own defaults -- pollMs 250 (:52), initializationGraceMs 5000 (:10, :49), staleMs 10 min
// (:9), timeoutMs 5 min (:51). The lock directory's mtime is pinned to the fake now so the
// helper's age computation sees exactly the fake elapsed time.
const FAKE_NOW_MS = 1_700_000_000_000;
const DEFAULT_POLL_MS = 250;
const DEFAULT_INITIALIZATION_GRACE_MS = 5000;

async function tickOnePoll(t) {
  t.mock.timers.tick(DEFAULT_POLL_MS);
  // One real macrotask turn lets the helper's loop continuation run and arm its next sleep.
  await new Promise((resolve) => setImmediate(resolve));
}

async function assertLockBlocksUntilRemoved(t, fixture, owner) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: FAKE_NOW_MS });
  fs.mkdirSync(fixture.lockDir);
  if (owner) {
    fs.writeFileSync(path.join(fixture.lockDir, 'owner.json'), JSON.stringify(owner));
  }
  fs.utimesSync(fixture.lockDir, FAKE_NOW_MS / 1000, FAKE_NOW_MS / 1000);

  let settled = false;
  const acquired = acquireDevInstanceLock({ lockDir: fixture.lockDir });
  acquired.then(() => { settled = true; }, () => { settled = true; });

  // Every poll strictly inside the initialization grace window: the lock must stay blocked and
  // the contended directory must not be stolen (no owner.json of ours appears in it).
  const pollsInsideGrace = Math.floor((DEFAULT_INITIALIZATION_GRACE_MS - 1) / DEFAULT_POLL_MS);
  for (let poll = 0; poll < pollsInsideGrace; poll += 1) await tickOnePoll(t);
  assert.equal(settled, false, 'the lock is still pending inside the initialization grace window');
  assert.equal(fs.existsSync(fixture.lockDir), true, 'the contended lock directory was not stolen');
  const ownerPath = path.join(fixture.lockDir, 'owner.json');
  assert.deepEqual(
    fs.existsSync(ownerPath) ? JSON.parse(fs.readFileSync(ownerPath, 'utf8')) : null,
    owner,
    'the contended owner record is untouched',
  );

  fs.rmSync(fixture.lockDir, { recursive: true, force: true });
  for (let poll = 0; poll < 4 && !settled; poll += 1) await tickOnePoll(t);
  assert.equal(settled, true, 'the next poll after removal acquires the lock');
  const release = await acquired;
  assert.equal(release(), true);
}

test('a fresh ownerless lock directory is treated as initializing, not stolen', async (t) => {
  const fixture = makeLockFixture();
  try {
    await assertLockBlocksUntilRemoved(t, fixture, null);
  } finally {
    fixture.cleanup();
  }
});

test('a live owner in this process is not mistaken for a stale lock', async (t) => {
  const fixture = makeLockFixture();
  try {
    await assertLockBlocksUntilRemoved(t, fixture, {
      pid: process.pid,
      token: 'live-owner',
    });
  } finally {
    fixture.cleanup();
  }
});

test('a stale release cannot remove a successor lock', async () => {
  const fixture = makeLockFixture();
  try {
    const release = await acquireDevInstanceLock({ lockDir: fixture.lockDir, file: __filename });
    const ownerPath = path.join(fixture.lockDir, 'owner.json');
    const owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
    assert.ok(owner.token);

    fs.writeFileSync(ownerPath, JSON.stringify({
      ...owner,
      token: 'successor-owner',
    }));

    assert.equal(release(), false);
    assert.equal(fs.existsSync(fixture.lockDir), true);
    assert.equal(JSON.parse(fs.readFileSync(ownerPath, 'utf8')).token, 'successor-owner');
  } finally {
    fixture.cleanup();
  }
});
