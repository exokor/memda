'use strict';

// Regression test for tools/dev-source-data-dirs.js (the fix for: a lane/worktree without its own
// .env refreshed a dev instance from the stale ~/.memda/data default instead of the primary
// install's configured data dirs).
//
// The world is built OUT of the repo: a temp "main checkout" (git repo) holding a `.env`, a LINKED
// worktree of it with no `.env`, a temp HOME, and a temp live-data dir. Nothing here touches the
// real HOME or the real repo: HOME is stubbed in before() and restored in after(), and the resolver
// is always given `cwd`/`home` explicitly.
//
// Run via the root runner: `node tools/with-test-slots.js -- node --test tests/dev-source-data-dirs.test.js`.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { resolveSourceDataDirs } = require('../tools/dev-source-data-dirs.js');

let scratch;
let savedHome;
let mainRepo;
let linkedWorktree;
let home;
const MAIN_CTM = () => path.join(scratch, 'main-data', 'ctm');
const MAIN_MEMDA = () => path.join(scratch, 'main-data', 'memda');

function git(cwd, args) {
  return execFileSync('git', ['-c', 'user.name=dev-test', '-c', 'user.email=dev-test@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
}

// The pre-fix tools/dev.sh rule (lines 395-403): explicit DEV_SOURCE_* override, else the checkout's
// own `$ROOT/.env`, else `$HOME/.memda/data`. It never consults the repository's MAIN checkout.
function oldRule({ env = {}, cwd, home: homeDir }) {
  const readEnv = (file) => {
    const out = {};
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { /* expected: no .env here */ return out; }
    for (const line of text.split('\n')) {
      const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
    return out;
  };
  const local = readEnv(path.join(cwd, '.env'));
  const ctm = env.DEV_SOURCE_CTM_DATA_DIR || local.CTM_DATA_DIR || path.join(homeDir, '.memda', 'data');
  const memda = env.DEV_SOURCE_MEMDA_DATA_DIR || local.MEMDA_DATA_DIR || path.join(homeDir, '.memda', 'data');
  return { ctmDir: ctm, memdaDir: memda };
}

before(() => {
  savedHome = process.env.HOME;
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-source-dirs-'));
  home = path.join(scratch, 'home');
  fs.mkdirSync(home, { recursive: true });
  // Stub HOME so os.homedir()-based defaults can never reach the real home; restored in after().
  process.env.HOME = home;

  mainRepo = path.join(scratch, 'repo');
  fs.mkdirSync(mainRepo, { recursive: true });
  git(mainRepo, ['init', '-q', '-b', 'main']);
  git(mainRepo, ['commit', '-q', '--allow-empty', '-m', 'init']);
  fs.writeFileSync(
    path.join(mainRepo, '.env'),
    `CTM_DATA_DIR=${MAIN_CTM()}\nMEMDA_DATA_DIR=${MAIN_MEMDA()}\n`,
  );

  linkedWorktree = path.join(scratch, 'repo-wt');
  git(mainRepo, ['worktree', 'add', '-q', linkedWorktree, '-b', 'wt']);
});

after(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

test('a linked worktree with no .env resolves the MAIN checkout .env', async () => {
  assert.equal(fs.existsSync(path.join(linkedWorktree, '.env')), false, 'the worktree must have no .env');

  const result = await resolveSourceDataDirs({ env: {}, cwd: linkedWorktree, home });

  assert.equal(result.ctmDir, MAIN_CTM());
  assert.equal(result.ctmRule, 'main-checkout .env');
  assert.equal(result.memdaDir, MAIN_MEMDA());
  assert.equal(result.memdaRule, 'main-checkout .env');
});

test('explicit DEV_SOURCE_* overrides win over every .env', async () => {
  const result = await resolveSourceDataDirs({
    env: {
      DEV_SOURCE_CTM_DATA_DIR: '/explicit/ctm',
      DEV_SOURCE_MEMDA_DATA_DIR: '/explicit/memda',
    },
    cwd: linkedWorktree,
    home,
  });

  assert.equal(result.ctmDir, '/explicit/ctm');
  assert.equal(result.ctmRule, 'DEV_SOURCE_CTM_DATA_DIR');
  assert.equal(result.memdaDir, '/explicit/memda');
  assert.equal(result.memdaRule, 'DEV_SOURCE_MEMDA_DATA_DIR');
});

test("a checkout's OWN .env wins over the main checkout's", async () => {
  const ownCtm = path.join(scratch, 'own-data', 'ctm');
  const ownMemda = path.join(scratch, 'own-data', 'memda');
  const checkout = path.join(scratch, 'own-checkout');
  fs.mkdirSync(checkout, { recursive: true });
  fs.writeFileSync(path.join(checkout, '.env'), `CTM_DATA_DIR=${ownCtm}\nMEMDA_DATA_DIR=${ownMemda}\n`);

  const result = await resolveSourceDataDirs({ env: {}, cwd: checkout, home });

  assert.equal(result.ctmDir, ownCtm);
  assert.equal(result.ctmRule, 'checkout .env');
  assert.equal(result.memdaDir, ownMemda);
  assert.equal(result.memdaRule, 'checkout .env');
});

test('with no .env anywhere, Memda falls back to the served live-data dir (instance-id.json)', async () => {
  const plain = path.join(scratch, 'plain');
  fs.mkdirSync(plain, { recursive: true });
  const liveData = path.join(scratch, 'live-data');
  fs.mkdirSync(liveData, { recursive: true });
  fs.writeFileSync(path.join(liveData, 'instance-id.json'), JSON.stringify({ instanceId: 'test' }));

  const result = await resolveSourceDataDirs({
    // The caller's own MEMDA_DATA_DIR (a lane or nested dev shell) never picks the source.
    env: { MEMDA_LIVE_DATA_DIR: liveData, MEMDA_DATA_DIR: path.join(scratch, 'ambient-memda') },
    cwd: plain,
    home,
  });

  assert.equal(result.memdaDir, liveData);
  assert.equal(result.memdaRule, 'served-brain live-data');
  // CTM has no served-brain rule: it goes straight to the default.
  assert.equal(result.ctmDir, path.join(home, '.memda', 'data'));
  assert.equal(result.ctmRule, 'default ~/.memda/data');
});

test('last resort is ~/.memda/data, under the HOME it was given (never the real HOME)', async () => {
  const plain = path.join(scratch, 'plain-default');
  fs.mkdirSync(plain, { recursive: true });

  const result = await resolveSourceDataDirs({ env: {}, cwd: plain, home });

  const expected = path.join(home, '.memda', 'data');
  assert.equal(result.ctmDir, expected);
  assert.equal(result.memdaDir, expected);
  assert.equal(result.ctmRule, 'default ~/.memda/data');
  assert.equal(result.memdaRule, 'default ~/.memda/data');
  assert.ok(result.ctmDir.startsWith(scratch), 'default must be under the passed HOME, not the real one');
});

test('the old dev.sh rule picked the default for the worktree case (demonstrates the defect)', async () => {
  const before = oldRule({ env: {}, cwd: linkedWorktree, home });
  const after = await resolveSourceDataDirs({ env: {}, cwd: linkedWorktree, home });

  // Old rule: the worktree has no .env, so it falls to ~/.memda/data — the stale stub.
  assert.equal(before.memdaDir, path.join(home, '.memda', 'data'));
  assert.equal(before.ctmDir, path.join(home, '.memda', 'data'));
  // New rule: the main checkout's configured dirs.
  assert.equal(after.memdaDir, MAIN_MEMDA());
  assert.equal(after.ctmDir, MAIN_CTM());
  assert.notEqual(before.memdaDir, after.memdaDir);
});
