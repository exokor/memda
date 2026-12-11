'use strict';

// The reused fixture-root helper's own contract.
//
// Every acquisition here points the helper at a PRIVATE tmpdir (created in before()), never the
// host's real $TMPDIR, so this file can never contend with -- or leave locks in -- the families the
// gate meta-tests use.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { acquireStableTempRoot, releaseStableTempRoot, releaseAllStableTempRoots } =
  require('./helpers/stable-temp-root');

const HELPER_PATH = path.join(__dirname, 'helpers', 'stable-temp-root.js');

let tmpRoot;
// A second PROCESS that acquires a root of its own and holds it until told to let go. Used to
// prove that releasing a path can never reach into a slot another process has since claimed.
let holderScript;
before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stable-temp-root-test-'));
  holderScript = path.join(tmpRoot, 'holder.cjs');
  fs.writeFileSync(holderScript, [
    "'use strict';",
    `const { acquireStableTempRoot } = require(${JSON.stringify(HELPER_PATH)});`,
    'const [family, tmpdir] = process.argv.slice(2);',
    "const { root, slot, release } = acquireStableTempRoot(family, { tmpdir });",
    "process.stdout.write(`${JSON.stringify({ root, slot, resolved: require('node:fs').realpathSync(root) })}\\n`);",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => {",
    "  if (!chunk.includes('release')) return;",
    '  release();',
    "  process.stdout.write('released\\n');",
    '  process.exit(0);',
    '});',
    '',
  ].join('\n'));
});
after(() => {
  releaseAllStableTempRoots();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// Spawns the holder above and resolves once it reports the root it is holding.
function spawnHolder(family) {
  const child = spawn(process.execPath, [holderScript, family, tmpRoot], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const ready = new Promise((resolve, reject) => {
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const line = buffer.split('\n')[0];
      if (line && buffer.includes('\n')) {
        try {
          resolve(JSON.parse(line));
        } catch (error) {
          reject(error);
        }
      }
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`holder exited before it held a root (code ${code}): ${stderr}`)));
  });
  const stopped = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code));
  });
  return { child, ready, stopped, stderr: () => stderr };
}

function acquire(family, options = {}) {
  return acquireStableTempRoot(family, { tmpdir: tmpRoot, ...options });
}

function familyDir(family) {
  return path.join(tmpRoot, 'ctm-stable', family);
}

function deadPid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', () => resolve(child.pid));
  });
}

function runChild(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('two acquisitions in one process get different slots', () => {
  const first = acquire('two-slots');
  const second = acquire('two-slots');
  try {
    assert.notEqual(first.slot, second.slot);
    assert.equal(first.root, path.join(familyDir('two-slots'), String(first.slot)));
    assert.equal(fs.existsSync(first.root), true);
    assert.equal(fs.existsSync(second.root), true);
  } finally {
    first.release();
    second.release();
  }
  assert.deepEqual(fs.readdirSync(familyDir('two-slots')), [], 'both roots and locks are released');
});

test('release is idempotent and can also be driven by path', () => {
  const acquired = acquire('idempotent');
  releaseStableTempRoot(acquired.root);
  assert.equal(fs.existsSync(acquired.root), false);
  assert.equal(fs.existsSync(`${acquired.root}.lock`), false);
  assert.doesNotThrow(() => {
    acquired.release();
    acquired.release();
    releaseStableTempRoot(acquired.root);
  });
});

test('releaseAllStableTempRoots releases every acquisition still held', () => {
  const first = acquire('release-all');
  const second = acquire('release-all');
  releaseAllStableTempRoots();
  assert.equal(fs.existsSync(first.root), false);
  assert.equal(fs.existsSync(second.root), false);
  assert.deepEqual(fs.readdirSync(familyDir('release-all')), []);
});

test('a release by realpath drops the held entry, so releaseAll cannot reach a re-acquired slot', async () => {
  const family = 'realpath-release';
  const held = acquire(family);
  // The teardowns in test-gate-classes/summary pass fs.realpathSync(root) -- /private/var/... on
  // macOS -- while the acquisition recorded the os.tmpdir() spelling (/var/...). Resolving must
  // still find the entry, or the path release silently leaks it into the file-level safety net.
  releaseStableTempRoot(fs.realpathSync(held.root));
  assert.equal(fs.existsSync(held.root), false, 'the path release removed the root it held');

  // Another process (a second gate running the same file in another worktree -- the normal case on
  // this host) claims the freed slot while our process still has any stale bookkeeping.
  const holder = spawnHolder(family);
  const held2 = await holder.ready;
  try {
    assert.equal(held2.slot, held.slot, 'the freed slot is the one the next process claims');
    releaseAllStableTempRoots();
    assert.equal(fs.existsSync(held2.resolved), true,
      "releaseAll must never delete a root this process no longer holds -- it is another process's live fixture");
    assert.equal(fs.existsSync(`${held2.root}.lock`), true,
      "releaseAll must never delete another process's lock");
  } finally {
    holder.child.stdin.write('release\n');
    const code = await holder.stopped;
    assert.equal(code, 0, `holder failed: ${holder.stderr()}`);
  }
  assert.deepEqual(fs.readdirSync(familyDir(family)), [], 'the holder released cleanly');
});

test('a release of a path this process never acquired is a no-op', () => {
  const unheld = path.join(familyDir('unheld'), '7');
  fs.mkdirSync(unheld, { recursive: true });
  fs.writeFileSync(path.join(unheld, 'keep.txt'), 'not ours\n');
  try {
    releaseStableTempRoot(unheld);
    releaseStableTempRoot(`${unheld}.lock`);
    releaseStableTempRoot(path.join(familyDir('unheld'), 'never-existed'));
    assert.equal(fs.existsSync(path.join(unheld, 'keep.txt')), true,
      'a path this process does not hold must survive its release');
  } finally {
    fs.rmSync(familyDir('unheld'), { recursive: true, force: true });
  }
});

test('the release closure refuses to remove a lock whose owner.json names another live pid', async () => {
  const acquired = acquire('foreign-owner');
  const lockDir = `${acquired.root}.lock`;
  const foreign = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  try {
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: foreign.pid, at: Date.now() }));
    acquired.release();
    assert.equal(fs.existsSync(acquired.root), true,
      "another process's live fixture must survive our release");
    assert.equal(fs.existsSync(lockDir), true, "another process's lock must survive our release");
  } finally {
    foreign.kill('SIGKILL');
    fs.rmSync(acquired.root, { recursive: true, force: true });
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
});

test('a lock whose owner.json names a dead pid is reclaimed', async () => {
  const pid = await deadPid();
  const lockDir = path.join(familyDir('dead-owner'), '0.lock');
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid, at: Date.now() }));

  const acquired = acquire('dead-owner');
  try {
    assert.equal(acquired.slot, 0, "the crashed owner's slot must be reclaimed, not skipped");
    assert.equal(JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8')).pid, process.pid);
  } finally {
    acquired.release();
  }
});

test('an old lock with no readable owner.json is reclaimed; a fresh one is not', () => {
  const staleBase = familyDir('stale-owner');
  fs.mkdirSync(path.join(staleBase, '0.lock'), { recursive: true });
  fs.writeFileSync(path.join(staleBase, '0.lock', 'owner.json'), 'not json at all');
  const longAgo = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(path.join(staleBase, '0.lock'), longAgo, longAgo);
  const reclaimed = acquire('stale-owner');
  try {
    assert.equal(reclaimed.slot, 0);
  } finally {
    reclaimed.release();
  }

  const freshBase = familyDir('fresh-owner');
  fs.mkdirSync(path.join(freshBase, '0.lock'), { recursive: true });
  const skipped = acquire('fresh-owner');
  try {
    assert.equal(skipped.slot, 1, 'a lock we cannot read is only reclaimable once it is old');
  } finally {
    skipped.release();
  }
});

test('every slot busy throws instead of falling back to mkdtemp', () => {
  const first = acquire('saturated', { maxSlots: 2 });
  const second = acquire('saturated', { maxSlots: 2 });
  try {
    assert.throws(() => acquire('saturated', { maxSlots: 2 }),
      /stable temp root: all 2 slots busy for saturated/);
  } finally {
    first.release();
    second.release();
  }
  assert.doesNotThrow(() => acquire('saturated', { maxSlots: 2 }).release());
});

test('an invalid family is refused', () => {
  for (const family of ['Upper', 'has_underscore', '-leading', '', 'has space', 7, null, undefined]) {
    assert.throws(() => acquireStableTempRoot(family, { tmpdir: tmpRoot }), /invalid family/);
  }
  assert.doesNotThrow(() => acquire('valid-family-9').release());
});

test('the root is empty on acquire even when stale files were left in it', () => {
  const stale = path.join(familyDir('dirty-root'), '0');
  fs.mkdirSync(stale, { recursive: true });
  fs.writeFileSync(path.join(stale, 'left-behind.txt'), 'stale\n');

  const acquired = acquire('dirty-root');
  try {
    assert.equal(acquired.slot, 0);
    assert.deepEqual(fs.readdirSync(acquired.root), []);
  } finally {
    acquired.release();
  }
});

test('8 concurrent processes never hold the same slot at the same time', async () => {
  const script = path.join(tmpRoot, 'slot-worker.cjs');
  fs.writeFileSync(script, [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `const { acquireStableTempRoot } = require(${JSON.stringify(HELPER_PATH)});`,
    'const [iterations, maxSlots, tmpdir] = process.argv.slice(2);',
    '(async () => {',
    '  for (let i = 0; i < Number(iterations); i += 1) {',
    "    const { root, slot, release } = acquireStableTempRoot('concurrent', { maxSlots: Number(maxSlots), tmpdir });",
    "    const check = path.join(root, 'owner-check');",
    '    fs.writeFileSync(check, String(process.pid));',
    '    await new Promise((resolve) => setTimeout(resolve, 3));',
    "    if (fs.readFileSync(check, 'utf8') !== String(process.pid)) {",
    "      const lockDir = path.join(tmpdir, 'ctm-stable', 'concurrent', `${slot}.lock`);",
    "      let lockOwner;",
    "      try { lockOwner = fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'); } catch (error) { lockOwner = `unreadable(${error.code})`; }",
    "      let lockMtime;",
    "      try { lockMtime = String(fs.statSync(lockDir).mtimeMs); } catch (error) { lockMtime = error.code; }",
    "      throw new Error(`slot ${slot} was shared: owner-check=${fs.readFileSync(check, 'utf8')} self=${process.pid} lockOwner=${lockOwner} lockMtime=${lockMtime} now=${Date.now()}`);",
    '    }',
    '    release();',
    '  }',
    "  process.stdout.write('ok\\n');",
    '})().catch((error) => {',
    "  process.stderr.write(String((error && error.stack) || error) + '\\n');",
    '  process.exitCode = 1;',
    '});',
    '',
  ].join('\n'));

  const results = await Promise.all(Array.from({ length: 8 }, () => runChild([script, '20', '8', tmpRoot])));
  for (const [index, result] of results.entries()) {
    assert.equal(result.code, 0, `child ${index} failed: ${result.stderr}`);
    assert.match(result.stdout, /^ok$/m, `child ${index} did not finish its 20 acquisitions`);
  }
  assert.deepEqual(fs.readdirSync(familyDir('concurrent')), [], 'every child released its last slot');
});
