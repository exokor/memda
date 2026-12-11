'use strict';
const S = require('../state');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const TRIAGE_MARKER = 'TRIAGE_FAIL';
const WARM_LAUNCHER_SLEEP_MS = 600000;



function mkTelemetryWorld() {
  const dir = S.mkTmp('landing-telemetry-');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  S.initRepo(repo);
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
  // The gate itself lives outside the repo: it must be impossible for a branch under test to be the
  // thing that produced the record these cases read.
  const gate = path.join(dir, 'selection-gate.sh');
  fs.writeFileSync(gate, `#!/bin/sh\nset -eu\nprintf '%s' '${JSON.stringify(S.TELEMETRY_RECORD)}' > "$LAND_SELECTION_OUT"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({
    landing: {
      target: 'main',
      mode: 'serial',
      guard: false,
      gates: [{ name: 'selection', run: `/bin/sh ${gate}`, timeoutSeconds: 60 }],
    },
  }, null, 2)}\n`);
  S.runOk(repo, ['add', '-A']);
  S.runOk(repo, ['commit', '-qm', 'base']);
  return { dir, repo, gate, base: S.runOk(repo, ['rev-parse', 'main']).trim() };
}

async function telemetryJob(world) {
  S.makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
  const wt1 = S.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
  const submit = await S.landAsync(world, wt1, ['submit', '--json'], {});
  assert.strictEqual(submit.code, 0, submit.err);
  const jobId = S.payloadOf(submit).jobId;
  const job = await S.waitTerminal(world, jobId);
  assert.strictEqual(job.state, 'landed', JSON.stringify(job));
  return { jobId, job };
}

// `node` must be on PATH for the generated launcher command (`rerunOnBase` spawns `/bin/sh -c "node
// tests/run-hermetic.js …"`, exactly as tools/test-gate.sh does), and the pinned node is not
// necessarily the one the test process inherited PATH from.
function nodePathEnv() {
  return { PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ''}` };
}

// A repository whose gate runs the fixture launcher above. `fixture` is the content of the ONE
// committed test file (the marker makes it fail), `triage` the `.ctm.json#landing.triage` value, and
// `gateScript`/`gates` override the gate for the lint-only case. Everything is committed at base, so
// the target's committed policy is what the runner reads.
function mkTriageWorld(opts = {}) {
  const dir = S.mkTmp('landing-triage-');
  const repo = path.join(dir, 'repo');
  const gatesDir = path.join(dir, 'gates');
  const sentinelDir = path.join(dir, 'sentinel');
  fs.mkdirSync(repo);
  fs.mkdirSync(gatesDir);
  fs.mkdirSync(sentinelDir);
  S.initRepo(repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
  fs.mkdirSync(path.join(repo, S.AGENT_DIR, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(repo, S.AGENT_DIR, 'tests', 'run-hermetic.js'), S.FIXTURE_RUNNER);
  fs.writeFileSync(path.join(repo, S.AGENT_DIR, 'tests', 'fixture.test.js'), opts.fixture === undefined ? `${TRIAGE_MARKER}\n` : opts.fixture);
  fs.writeFileSync(path.join(gatesDir, 'gate.sh'), opts.gateScript === undefined ? S.FIXTURE_GATE : opts.gateScript);
  const landing = {
    target: 'main',
    mode: 'serial',
    guard: false,
    gates: opts.gates || [{ name: 'fixture', run: `/bin/sh ${path.join(gatesDir, 'gate.sh')}`, timeoutSeconds: 30 }],
    ...(opts.triage === undefined ? {} : { triage: opts.triage }),
  };
  fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({ landing }, null, 2)}\n`);
  S.runOk(repo, ['add', '-A']);
  S.runOk(repo, ['commit', '-qm', 'base']);
  return { dir, repo, gatesDir, sentinelDir, base: S.runOk(repo, ['rev-parse', 'main']).trim() };
}

// A job whose failure is main's debt has TWO possible endings, by flag: with on it LANDS
// (`landed_base_red`, terminal); with `LAND_NO_NEW_FAILURES=0` it is queued again as `base_broken`,
// waiting for the target to move. Wait for whichever of the two outcomes this world is supposed to
// produce, so a case never depends on how many drain iterations the runner needed.
async function waitSettled(world, jobId, timeoutMs = 60000) {
  return S.waitUntil(() => {
    const job = S.jobs(world).find((candidate) => candidate.id === jobId);
    if (!job) return null;
    if (S.TERMINAL.includes(job.state)) return job;
    return job.state === 'queued' && job.reason === 'base_broken' ? job : null;
  }, timeoutMs, `job ${jobId} to be decided (terminal, or queued as base_broken)`);
}

// Run `fn` with `overrides` set in this process's env, restoring every key afterwards.
// The runner is a CHILD process (`land submit` — or a local `land run --once`) that inherits this
// process's env, so a flag set here is what the runner reads; a top-level write would leak into every
// other file sharing this process (tools/env-mutation-lint.js), so it is set and restored in place.
async function withEnv(overrides, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(overrides)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// The detached runner's own stderr, which is where `progress()` goes (bin/land.js spawnRunner).
function runnerLogs(world) {
  const dir = path.join(S.landingDir(world), 'logs');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.startsWith('runner-'));
  } catch (error) {
    /* expected: no runner has started in this world yet */
    return '';
  }
  return names.sort().map((name) => fs.readFileSync(path.join(dir, name), 'utf8')).join('\n');
}

function baseBrokenMetrics(world) {
  return S.metricLines(world).filter((line) => line.reason === 'base_broken');
}

// ================================================================================================
// Refusal events, the batched train, the half-split
// bisection and the adaptive window.
//
// Every case here pre-seeds the queue (`seedJob`) and then starts the runner with one real
// `land submit`, so the batch the runner builds is the batch the case intended — no case depends on
// winning a race against the runner's first `takeNextBatch`.
// ================================================================================================
// The batch's own train worktree, keyed by the TRAIN id: `<repo>/.worktrees/land-<trainId>`.
function trainWorktreeNames(world) {
  try {
    return fs.readdirSync(path.join(world.repo, '.worktrees')).sort();
  } catch (error) {
    /* expected: no train worktree was ever created in this world */
    return [];
  }
}

// The warm RUN in a real worktree ----------------
//
// `runDelta` is driven here against a REAL scratch repository and the REAL `train.runShell`, so the
// three things a stub cannot prove are the assertions: the planted launcher really runs inside
// `land-warm-run`, it really sees the background tenant flag, and aborting really takes its process
// group with it. Only the launcher ROUTING is injected (`train.launcherFor` maps a test path to this
// repository's own runner, which a scratch world cannot contain) — the brief allows exactly that.
//
// The launcher: writes an absolute marker path (outside the worktree, so the tree stays clean), then
// sleeps far longer than the abort the case performs.
function warmLauncher(markerPath, tag) {
  return [
    '#!/usr/bin/env node',
    "'use strict';",
    '// fixture launcher — never a real runner.',
    "const fs = require('fs');",
    `fs.writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({ tag: ${JSON.stringify(tag)}, pid: process.pid, ppid: process.ppid, background: process.env.CTM_TEST_SLOT_BACKGROUND, cwd: process.cwd(), argv: process.argv.slice(2) }) + '\\n');`,
    'setTimeout(() => { /* the case aborts long before this */ }, 120000);',
    '',
  ].join('\n');
}

function longWarmLauncher(markerPath) {
  return [
    '#!/usr/bin/env node',
    "'use strict';",
    '// EM fixture launcher — never a real runner.',
    "const fs = require('fs');",
    `fs.writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({ pid: process.pid, background: process.env.CTM_TEST_SLOT_BACKGROUND, cwd: process.cwd() }) + '\\n');`,
    `setTimeout(() => { /* the runner must abort this long before it fires */ }, ${WARM_LAUNCHER_SLEEP_MS});`,
    '',
  ].join('\n');
}
exports.mkTelemetryWorld = mkTelemetryWorld;
exports.telemetryJob = telemetryJob;
exports.nodePathEnv = nodePathEnv;
exports.mkTriageWorld = mkTriageWorld;
exports.waitSettled = waitSettled;
exports.withEnv = withEnv;
exports.runnerLogs = runnerLogs;
exports.baseBrokenMetrics = baseBrokenMetrics;
exports.trainWorktreeNames = trainWorktreeNames;
exports.warmLauncher = warmLauncher;
exports.longWarmLauncher = longWarmLauncher;
