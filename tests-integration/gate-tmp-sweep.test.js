'use strict';

// The render-tmp-sweep contract: the gate's once-per-start scratch sweep must also
// collect the RENDER ARTIFACT dirs it leaves behind, not just its own
// `ctm-memda-gate.*` scratch.
//
// Why they exist at all: render_artifact_dir() gives each render phase a private
// `mktemp -d "${TMPDIR:-/tmp}/ctm-render-${phase}.XXXXXX"` -- and phase names
// already start with `ctm-render-`, so the real dir names are
// `ctm-render-ctm-render-<phase>.XXXXXX`. run_render_phase() removes the dir only
// after a PASSING phase: a failed phase keeps it as evidence, and so does a gate
// killed mid-phase. Nothing ever removed those later (a build-up that can reach dozens
// of `...smoke-curated.*` and `...smoke-image.*` dirs, several GB in total,
// under a GB per curated run).
//
// The sweep block in tools/test-gate.sh runs BEFORE argument parsing (line ~200,
// the `while [ $# -gt 0 ]` usage loop starts ~line 430), so the cheapest
// invocation that reaches it is a deliberate usage error: an unknown flag exits 2
// with the sweep already done. Both tests below drive that, and TMPDIR is
// redirected to a private mkdtemp so the real host tmp dir is never touched.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const { binScript } = require('../packages/shared/repo-root');

const REPO_ROOT = path.resolve(__dirname, '..');
// The bin directory NAME comes from the tree's own resolver (never the literal, which the OSS
// export renames to `tools/`) -- the same idiom tools/repo-root-join-lint.js enforces.
const GATE = binScript('test-gate.sh', __dirname, { root: REPO_ROOT });

const DAY_S = 24 * 60 * 60;
const HOUR_S = 60 * 60;
const THREE_DAYS_S = 3 * DAY_S;

// A dir has to exist (with its contents) before its mtime is set: creating a child
// bumps the parent's mtime, so age everything AFTER the tree is built.
function setAge(target, secondsOld, nowMs) {
  const epochSeconds = (nowMs - secondsOld * 1000) / 1000;
  fs.utimesSync(target, epochSeconds, epochSeconds);
}

// The fixture: two sweepable dirs (one gate scratch, one old render
// dir), one young render dir, and two things that must survive (a regular FILE from
// a different producer, and an unrelated dir).
function sweepFixture(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-sweep-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const nowMs = Date.now();

  const gateOld = path.join(tmpDir, 'ctm-memda-gate.old1');
  fs.mkdirSync(gateOld);

  const renderOld = path.join(tmpDir, 'ctm-render-ctm-render-smoke-curated.ABC123');
  fs.mkdirSync(renderOld);
  fs.writeFileSync(path.join(renderOld, 'artifact.txt'), 'evidence\n');

  const renderNew = path.join(tmpDir, 'ctm-render-ctm-render-smoke-image.NEW123');
  fs.mkdirSync(renderNew);

  const otherProducerFile = path.join(tmpDir, 'ctm-render-test-server-1-2-x.log');
  fs.writeFileSync(otherProducerFile, 'server log\n');

  const unrelated = path.join(tmpDir, 'unrelated-dir');
  fs.mkdirSync(unrelated);

  for (const stale of [gateOld, renderOld, otherProducerFile, unrelated]) setAge(stale, THREE_DAYS_S, nowMs);
  setAge(renderNew, HOUR_S, nowMs);

  return { tmpDir, nowMs, gateOld, renderOld, renderNew, otherProducerFile, unrelated };
}

// One unknown flag = exit 2 (usage), after the sweep block has already run.
function runGate(tmpDir) {
  return spawnSync('bash', [GATE, '--definitely-not-a-flag'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: tmpDir },
    timeout: 120000,
  });
}

test('the scratch sweep also removes stale render artifact dirs under TMPDIR', (t) => {
  const fx = sweepFixture(t);

  const result = runGate(fx.tmpDir);
  const combined = `${result.stdout || ''}${result.stderr || ''}`;
  assert.equal(result.status, 2, combined);

  assert.equal(fs.existsSync(fx.gateOld), false, 'the stale gate scratch dir is swept');
  assert.equal(fs.existsSync(fx.renderOld), false, 'the stale render artifact dir is swept');
  assert.equal(fs.existsSync(fx.renderNew), true, 'a render dir inside the retention window survives');
  assert.equal(fs.existsSync(fx.otherProducerFile), true, 'a different producer’s log FILE survives');
  assert.equal(fs.existsSync(fx.unrelated), true, 'an unrelated dir survives');

  assert.match(result.stderr, /\[test-gate\] swept 2 retained scratch dir\(s\)/);
});

test('a second gate start within the sweep interval sweeps nothing', (t) => {
  const fx = sweepFixture(t);

  const first = runGate(fx.tmpDir);
  assert.equal(first.status, 2, `${first.stdout || ''}${first.stderr || ''}`);

  // Older than the retention window, but created after the throttle stamp: only the
  // stamp can save it.
  const lateOld = path.join(fx.tmpDir, 'ctm-render-ctm-render-smoke-curated.DEF456');
  fs.mkdirSync(lateOld);
  setAge(lateOld, THREE_DAYS_S, fx.nowMs);

  const second = runGate(fx.tmpDir);
  assert.equal(second.status, 2, `${second.stdout || ''}${second.stderr || ''}`);
  assert.equal(fs.existsSync(lateOld), true, 'the throttled second start sweeps nothing');
  assert.doesNotMatch(second.stderr, /swept \d+ retained scratch dir/);
});
