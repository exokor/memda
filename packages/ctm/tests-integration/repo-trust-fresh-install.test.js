'use strict';

// The FRESH-INSTALL end-to-end proof.
//
// This drives a REAL CTM (`tests/helpers/server-fixture.js` boots the real `server.js` on a leased
// port — never 3456/3457) on a temp data dir, and the REAL `bin/land.js` from a temp git repo. It is
// the only place the boot seed (lib/repo-trust-first-run.js) is exercised against a real settings DB.
//
//   (a) FRESH: a temp data dir whose `.env` carries the first-run marker (`CTM_REPO_TRUST_FIRST_RUN=1`) is
//       seeded ON at boot — `repo_trust_enforce: true` and `trusted_repo_roots` = lib/trusted-repos.js
//       `proposedSeed()` — so an untrusted repo's `land submit` is REFUSED `repo_not_trusted` (the
//       message names Setup → "Trusted repos") and runs no gate. Once the owner trusts the repo
//       through the REAL admin route (`PUT /api/admin/settings/trusted_repo_roots`, a loopback
//       write), the same submit is accepted and the repo's gate runs.
//   (b) UPGRADE: a temp data dir whose `.env` exists WITHOUT the marker is NOT seeded — both keys stay
//       absent and the same submit is accepted with no refusal, no hold and no `[trusted-repos]`
//       line, exactly as the upgrade case pins.
//   (c) SECOND BOOT: booting the FRESH data dir again writes nothing and logs no `[repo-trust] first
//       run:` line (the flag is present ⇒ no-op).
//
// The opt-out `CTM_REPO_TRUST_FIRST_RUN=0` is REMOVED for the FRESH child explicitly, so the
// `.env` marker is the only thing that can turn the seed on.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { startServer } = require('../tests/helpers/server-fixture');
const { detachedFixtureNodeOptions } = require('../tests/helpers/detached-fixture-env');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const queue = require('../lib/landing/queue');
const trustedRepos = require('../lib/trusted-repos');
const { sampleProcessBirth } = require('../lib/process-birth');

const LAND = require.resolve('../bin/land.js');
const SETUP_JS = require.resolve('../../../tools/setup.js');
const ENV_FILE_PATH_JS = require.resolve('../lib/env-file-path');
const DATA_DIR_JS = require.resolve('../lib/data-dir');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const HANG_GUARD_MS = hangGuardMsFor(__filename);
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Repo Trust Install Fixture',
  GIT_AUTHOR_EMAIL: 'repo-trust-install@example.invalid',
  GIT_COMMITTER_NAME: 'Repo Trust Install Fixture',
  GIT_COMMITTER_EMAIL: 'repo-trust-install@example.invalid',
};
const GATE_SENTINEL = 'gate-ran.txt';

const TEMP_DIRS = [];
const OPEN_SERVERS = [];

after(async () => {
  for (const server of OPEN_SERVERS) {
    try { await server.stop(); } catch { /* expected: already stopped */ }
  }
  // Native death of every detached runner this file started, before any temp dir goes (see
  // tests-integration/landing-repo-trust.test.js `after()`).
  await waitFor(async () => {
    for (const pid of recordedRunnerPids()) {
      if ((await sampleProcessBirth(pid)).state !== 'dead') return false;
    }
    return true;
  }, { intervalMs: 100, label: 'every landing runner this file started has exited' });
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

// Every pid that may still write under a temp repo: the detached runner each `land submit` spawned.
function recordedRunnerPids() {
  const pids = new Set();
  for (const dir of TEMP_DIRS) {
    const repos = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    for (const name of repos) {
      const store = path.join(dir, name, '.git', 'landing');
      if (!fs.existsSync(store)) continue;
      try {
        for (const job of queue.listJobs(store)) pids.add(Number(job.runnerPid));
      } catch { /* expected: a partially-written store is simply skipped */ }
    }
  }
  return [...pids].filter((pid) => Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
}

// --- fixtures -------------------------------------------------------------------------------------

function mkTemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

// The first-run writer's output: `<dataDir>/.env`. `writeFreshSharedConfig`/`runIfNeeded` write the marker
// ONLY when they CREATE the file, so a fresh install's `.env` carries it and an existing one never
// does. These two helpers are exactly those two states.
function writeEnvFile(dataDir, { marker }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const lines = [
    '# Memda configuration',
    'MEMDA_OWNER_NAME=Repo Trust Fixture',
    ...(marker ? ['CTM_REPO_TRUST_FIRST_RUN=1'] : []),
  ];
  fs.writeFileSync(path.join(dataDir, '.env'), `${lines.join('\n')}\n`, { mode: 0o600 });
}

// A real git repo whose `.ctm.json` declares one cheap gate that writes a sentinel — the proof the
// repo-local policy was LOADED (an untrusted repo's policy is refused, so the sentinel never lands).
// The SUBMIT runs from a LINKED WORKTREE on `feat`, so the tip is not already in the target and the
// gate actually has to run (trust identity is the repo ROOT, which the linked worktree inherits).
function mkRepo(label) {
  const dir = mkTemp(`ctm-s3c3-fresh-${label}-`);
  const repo = path.join(dir, 'repo');
  const sentinel = path.join(dir, GATE_SENTINEL);
  fs.mkdirSync(repo);
  runGit(repo, ['init', '-q', '-b', 'main', '.']);
  runGit(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runGit(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({
    landing: {
      target: 'main',
      mode: 'serial',
      guard: false,
      gates: [{ name: 'sentinel', run: `printf ran > ${sentinel}`, timeoutSeconds: 60 }],
    },
  }, null, 2)}\n`);
  runGit(repo, ['add', '-A']);
  runGit(repo, ['commit', '-qm', 'base']);
  const wt = path.join(dir, 'wt-submit');
  runGit(repo, ['worktree', 'add', '-q', '-b', 'feat', wt]);
  fs.writeFileSync(path.join(wt, 'feat.txt'), 'feat\n');
  runGit(wt, ['add', '-A']);
  runGit(wt, ['commit', '-qm', 'feat']);
  return { repo, wt, sentinel };
}

function gitEnv() {
  return {
    ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
}

function runGit(cwd, args) {
  // sanitizedGitEnv() is called AT THE SPAWN SITE on purpose (tier-placement-lint's git-spawn rule
  // reads the call region): a fixture `git` must never inherit this host's GIT_DIR/GIT_WORK_TREE,
  // and must not read the host's global config.
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${res.stderr}`);
  return res.stdout;
}

// Boot the real CTM on `dataDir`. Sync lanes off; the opt-out is REMOVED so the `.env` marker is
// the only thing that can turn the boot seed on.
async function bootCtm(dataDir, tag, extraEnv = {}) {
  const server = await startServer({
    dataDir,
    readyTimeoutMs: HANG_GUARD_MS,
    env: {
      CTM_INSTANCE_ID: '',
      CTM_INSTANCE_TAG: tag,
      CTM_SYNC_SETTINGS_ENABLED: '0',
      CTM_SYNC_SESSIONS_ENABLED: '0',
      CTM_SYNC_POLL_INTERVAL_MS: '600000',
      // An explicit `undefined` is dropped by spawn: the child must see NO process-env opt-out.
      CTM_REPO_TRUST_FIRST_RUN: undefined,
      ...extraEnv,
    },
  });
  OPEN_SERVERS.push(server);
  return server;
}

function api(server, method, pathname, body) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(`${server.url}${pathname}`, {
      method,
      agent: false,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON body */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

async function publishedSetting(server, key) {
  const res = await api(server, 'GET', `/api/settings?key=${encodeURIComponent(key)}`);
  assert.equal(res.status, 200, `GET /api/settings?key=${key}: ${res.status} ${res.text.slice(0, 300)}`);
  return res.body && Object.prototype.hasOwnProperty.call(res.body, 'value') ? res.body.value : undefined;
}

function runLand(args, { cwd, baseUrl }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [LAND, ...args], {
      cwd,
      env: {
        ...gitEnv(),
        NODE_OPTIONS: detachedFixtureNodeOptions(),
        INVOCATION_ID: '',
        LAND_WARM: '0',
        CTM_TEST_PARENT_WATCHDOG_MS: '3600000',
        CTM_API_BASE_URL: baseUrl,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('exit', (code) => resolve({ code, out, err }));
  });
}

function payloadLine(text) {
  const line = String(text || '').split('\n').map((value) => value.trim()).filter(Boolean).pop();
  assert.ok(line, `expected a JSON payload, got ${JSON.stringify(text)}`);
  return JSON.parse(line);
}

function assertNoTrustRefusal(label, ...texts) {
  const blob = texts.join('\n');
  for (const needle of ['repo_not_trusted', 'is not trusted', 'not trusted:']) {
    assert.ok(!blob.includes(needle), `${label}: ${needle} must never appear:\n${blob.slice(0, 4000)}`);
  }
}

// --- (a) FRESH install ----------------------------------------------------------------------------

test('fresh install: a marked .env seeds enforcement ON and the repo-trust roots, and refuses an untrusted repo', async () => {
  const dataDir = mkTemp('ctm-s3c3-fresh-data-');
  writeEnvFile(dataDir, { marker: true });
  const server = await bootCtm(dataDir, 'ctm-s3c3-fresh');

  // The boot seed writes through the settings store; the published snapshot is refreshed at boot.
  await waitFor(async () => (await publishedSetting(server, trustedRepos.ENFORCE_KEY)) === true, {
    intervalMs: 100,
    label: 'repo_trust_enforce publishes true after the fresh boot',
  });
  assert.equal(await publishedSetting(server, trustedRepos.ENFORCE_KEY), true);
  assert.deepEqual(
    await publishedSetting(server, trustedRepos.SETTING_KEY),
    trustedRepos.proposedSeed(),
    'the seeded list is proposedSeed() — CTM\'s own repo root',
  );
  assert.match(
    server.getLog(),
    /\[repo-trust\] first run: enforcement ON, trusted: \[/,
    'exactly one [repo-trust] first-run line is logged',
  );

  // An untrusted repo's repo-local policy is refused, and no gate command runs.
  const { repo, wt, sentinel } = mkRepo('untrusted');
  const refused = await runLand(['submit', '--json'], { cwd: wt, baseUrl: server.url });
  assert.notEqual(refused.code, 0, `expected a refusal: ${refused.out}${refused.err}`);
  const refusedPayload = payloadLine(refused.out);
  assert.equal(refusedPayload.error.code, 'repo_not_trusted', `${refused.out}${refused.err}`);
  assert.ok(
    refusedPayload.error.message.includes('Trusted repos'),
    `the refusal names Setup → "Trusted repos": ${refusedPayload.error.message}`,
  );
  assert.equal(fs.existsSync(sentinel), false, 'zero gate commands ran for an untrusted repo');
  assert.equal(fs.existsSync(path.join(repo, '.git', 'landing', 'jobs')), false, 'no job was written');

  // The owner trusts the repo through the REAL admin route (loopback), then the same submit lands.
  const repoRoot = fs.realpathSync(repo);
  const put = await api(server, 'PUT', `/api/admin/settings/${trustedRepos.SETTING_KEY}`, {
    value: [...trustedRepos.proposedSeed(), repoRoot],
  });
  assert.equal(put.status, 200, `PUT ${trustedRepos.SETTING_KEY}: ${put.status} ${put.text.slice(0, 300)}`);
  await waitFor(async () => {
    const list = await publishedSetting(server, trustedRepos.SETTING_KEY);
    return Array.isArray(list) && list.includes(repoRoot);
  }, { intervalMs: 100, label: 'the trusted list publishes the repo root' });

  const accepted = await runLand(['submit', '--json'], { cwd: wt, baseUrl: server.url });
  assert.equal(accepted.code, 0, `an untrusted→trusted submit must be accepted: ${accepted.out}${accepted.err}`);
  const jobId = payloadLine(accepted.out).jobId;
  assert.ok(jobId, `the accepted submit returned a job id: ${accepted.out}`);
  const job = await waitForJob(repo, jobId);
  assert.equal(job.state, 'landed', `the job lands once the repo is trusted: ${JSON.stringify(job)}`);
  assert.equal(runGit(repo, ['rev-parse', 'main']).trim(), runGit(repo, ['rev-parse', 'feat']).trim(), 'the WORKTREE branch landed through the repo root');
});

// --- (b) UPGRADE install --------------------------------------------------------------------------

test('upgrade: an existing .env with NO marker seeds nothing — the same submit is accepted, unrefused', async () => {
  const dataDir = mkTemp('ctm-s3c3-upgrade-data-');
  writeEnvFile(dataDir, { marker: false });
  const server = await bootCtm(dataDir, 'ctm-s3c3-upgrade');

  assert.equal(await publishedSetting(server, trustedRepos.ENFORCE_KEY), undefined, 'repo_trust_enforce stays absent');
  assert.equal(await publishedSetting(server, trustedRepos.SETTING_KEY), undefined, 'trusted_repo_roots stays absent');
  assert.ok(
    !server.getLog().includes('[repo-trust] first run:'),
    `an unmarked .env must not seed:\n${server.getLog().slice(-2000)}`,
  );

  const { repo, wt } = mkRepo('upgrade');
  const submit = await runLand(['submit', '--json'], { cwd: wt, baseUrl: server.url });
  assert.equal(submit.code, 0, `an unflagged install must accept the submit: ${submit.out}${submit.err}`);
  const jobId = payloadLine(submit.out).jobId;
  assert.ok(jobId, 'a job id is returned');
  const job = await waitForJob(repo, jobId);
  assert.equal(job.state, 'landed', JSON.stringify(job));
  assert.ok(!job.hold, 'no hold with the flag absent');
  assertNoTrustRefusal('upgrade', submit.out, submit.err, String(job && job.error && job.error.code));
  assert.ok(!String(submit.err || '').includes('[trusted-repos]'), `no trust line on stderr: ${submit.err}`);
});

// --- (c) a second boot of the FRESH data dir is a no-op -------------------------------------------

test('second boot: the flag is present, so a re-boot writes nothing and logs no second line', async () => {
  const dataDir = mkTemp('ctm-s3c3-reboot-data-');
  writeEnvFile(dataDir, { marker: true });

  const first = await bootCtm(dataDir, 'ctm-s3c3-reboot-1');
  await waitFor(async () => (await publishedSetting(first, trustedRepos.ENFORCE_KEY)) === true, {
    intervalMs: 100, label: 'first boot seeds',
  });
  const seededList = await publishedSetting(first, trustedRepos.SETTING_KEY);
  await first.stop();

  const second = await bootCtm(dataDir, 'ctm-s3c3-reboot-2');
  assert.ok(
    !second.getLog().includes('[repo-trust] first run:'),
    `the second boot must not seed again:\n${second.getLog().slice(-2000)}`,
  );
  assert.equal(await publishedSetting(second, trustedRepos.ENFORCE_KEY), true, 'the seeded flag is untouched');
  assert.deepEqual(await publishedSetting(second, trustedRepos.SETTING_KEY), seededList, 'the seeded list is untouched');
});

// --- (d) the process env beats the .env line -------------------------------------------------------

test('a process-env CTM_REPO_TRUST_FIRST_RUN=0 beats a .env line CTM_REPO_TRUST_FIRST_RUN=1', async () => {
  const dataDir = mkTemp('ctm-s3c3-precedence-data-');
  writeEnvFile(dataDir, { marker: true });
  // The launcher's opt-out in the PROCESS env; the file says 1.  CTM's loader only fills UNSET
  // variables (server/init/01.js), so the process env wins and the seed must not run.
  const server = await bootCtm(dataDir, 'ctm-s3c3-precedence', { CTM_REPO_TRUST_FIRST_RUN: '0' });

  assert.equal(await publishedSetting(server, trustedRepos.ENFORCE_KEY), undefined, 'the process-env 0 disables the seed');
  assert.equal(await publishedSetting(server, trustedRepos.SETTING_KEY), undefined);
  assert.ok(
    !server.getLog().includes('[repo-trust] first run:'),
    `a process-env 0 must beat the .env 1:\n${server.getLog().slice(-2000)}`,
  );
});

// --- (f) a MIGRATED home is an upgrade, never a fresh install ------------------------------------------
// The migrator and the cut-over switch carry a home's settings table into the new install. Simulate the
// worst case: a home that has booted before (so `ctm_last_boot_at` is in its settings, with no trust
// key at all) then gets a FRESH-install `.env` carrying the marker, as an installer would write it over
// an adopted home. Its next boot must seed nothing.

test('migrated home: a home that booted before is never seeded, even when a fresh .env with the marker lands on it', async () => {
  const dataDir = mkTemp('ctm-s3c3-migrated-data-');
  writeEnvFile(dataDir, { marker: false });
  const before = await bootCtm(dataDir, 'ctm-s3c3-migrated-1');
  await waitFor(async () => (await publishedSetting(before, 'ctm_last_boot_at')) !== undefined,
    { intervalMs: 100, label: 'the first boot records ctm_last_boot_at' });
  assert.equal(await publishedSetting(before, trustedRepos.ENFORCE_KEY), undefined);
  await before.stop();

  writeEnvFile(dataDir, { marker: true });
  const after = await bootCtm(dataDir, 'ctm-s3c3-migrated-2');
  assert.equal(await publishedSetting(after, trustedRepos.ENFORCE_KEY), undefined, 'a home that booted before is not seeded');
  assert.equal(await publishedSetting(after, trustedRepos.SETTING_KEY), undefined);
  assert.ok(
    !after.getLog().includes('[repo-trust] first run:'),
    `a migrated home must never log a first-run seed:\n${after.getLog().slice(-2000)}`,
  );
});

// --- (e) a git-clone FIRST boot sees the marker in THIS process -------------------------------------
// server/init/01.js reads `.env` BEFORE init/12's tools/setup.js#runIfNeeded creates it, so on a data dir
// with no `.env` at all the marker would otherwise reach only the SECOND boot. runIfNeeded therefore
// also sets it in-process, and never over a launcher's explicit value (the dev/test opt-out `0`).
// (The server fixture always writes its own `.env` before boot, so this drives runIfNeeded directly.)

function runSetupChild(dataDir, extraEnv) {
  const script = [
    // The hermetic harness pins the child's data dir to its own fixture dir; point THIS run at the case's dir.
    "process.env.CTM_DATA_DIR = process.argv[2];",
    "const setup = require(process.argv[1]);",
    "setup._setConfigPathForTests(require('path').join(process.argv[2], 'memda-config.json'));",
    "const ran = setup.runIfNeeded();",
    "const envPath = require(process.argv[3]).resolveEnvFilePath({ repoRoot: process.argv[4], dataDir: require(process.argv[5]).getDataDir() });",
    "process.stdout.write('\\nRESULT ' + JSON.stringify({ ran, envPath, value: process.env.CTM_REPO_TRUST_FIRST_RUN || null }) + '\\n');",
  ].join('\n');
  const env = { ...process.env, CTM_DATA_DIR: dataDir, CTM_SKIP_DOTENV: '1', ...extraEnv };
  if (env.CTM_REPO_TRUST_FIRST_RUN === undefined) delete env.CTM_REPO_TRUST_FIRST_RUN;
  const res = spawnSync(process.execPath, ['-e', script, SETUP_JS, dataDir, ENV_FILE_PATH_JS, REPO_ROOT, DATA_DIR_JS], { env, encoding: 'utf8' });
  assert.equal(res.status, 0, `setup child failed: ${res.stderr}`);
  // runIfNeeded prints its own "[setup] ..." line, so read only the tagged result line.
  const line = res.stdout.split('\n').find((text) => text.startsWith('RESULT '));
  assert.ok(line, `no result line from the setup child: ${res.stdout}`);
  return JSON.parse(line.slice('RESULT '.length));
}

test('runIfNeeded on a data dir with no .env sets the marker for the CURRENT boot, never over a launcher 0', () => {
  const fresh = mkTemp('ctm-s3c3-firstboot-');
  const out = runSetupChild(fresh, { CTM_REPO_TRUST_FIRST_RUN: undefined });
  assert.equal(out.ran, true, 'runIfNeeded created the .env');
  assert.equal(out.value, '1', 'the first boot itself sees the fresh-install marker');
  assert.ok(out.envPath.startsWith(fs.realpathSync(fresh)) || out.envPath.startsWith(fresh), `the .env lands in the temp data dir: ${out.envPath}`);
  assert.match(fs.readFileSync(out.envPath, 'utf8'), /^CTM_REPO_TRUST_FIRST_RUN=1$/m);

  const optedOut = mkTemp('ctm-s3c3-firstboot-optout-');
  assert.equal(runSetupChild(optedOut, { CTM_REPO_TRUST_FIRST_RUN: '0' }).value, '0', 'a launcher 0 is never overwritten');

  // An existing .env (every install today): runIfNeeded does nothing, so nothing is marked.
  const existing = mkTemp('ctm-s3c3-firstboot-existing-');
  writeEnvFile(existing, { marker: false });
  const again = runSetupChild(existing, { CTM_REPO_TRUST_FIRST_RUN: undefined });
  assert.equal(again.ran, false);
  assert.equal(again.value, null, 'an existing install is never marked');
});

async function waitForJob(repo, id) {
  const root = path.join(repo, '.git', 'landing');
  let job = null;
  await waitFor(() => { job = queue.readJob(root, id); return Boolean(job && queue.isTerminal(job)); },
    { intervalMs: 100, label: `landing job ${id} settles` });
  return job;
}
