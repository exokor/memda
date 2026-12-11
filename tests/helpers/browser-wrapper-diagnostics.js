'use strict';

// Test-only scaffolding (tests/helpers/, no production require): the stand-alone
// wrapper spawns in test-runner-adapter-spawn.test.js used to drain stderr with a bare
// resume(), which threw away the only evidence a wrapper leaves when it dies before its own
// readiness marker -- the readiness wait then burned its whole hang guard and reported a
// bare "not satisfied within Nms". Nothing here changes a spawn, a stdio shape, a signal or
// an outcome: `capture` keeps the caller's stderr pipe FLOWING while retaining a bounded
// per-wrapper tail, and `ready` is an ordinary waitFor predicate that turns "this wrapper
// already exited and its own marker is missing" into an immediate, fact-rich failure.

const fs = require('node:fs');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../tools/git-test-env');

// Fixed per-wrapper tail bound (characters): the same 4096 the file-local diagnostic sink
// (DIAGNOSTIC_STDERR_TAIL_CHARS) uses. Wrapper stderr is ASCII, so chars ~= bytes here.
const WRAPPER_STDERR_TAIL_CHARS = 4096;

// Keeps `child.stderr` draining (an unread pipe can stall the child) and stores its bounded
// tail on the caller's own join object, so a later failure can report what the wrapper said.
function capture(child, join) {
  child.stderr.on('data', (chunk) => {
    join.stderrTail = `${join.stderrTail || ''}${String(chunk)}`.slice(-WRAPPER_STDERR_TAIL_CHARS);
  });
  return join;
}

// Terminal joins for a spawned child, attached the moment the child exists. 'close' is the REAL
// terminal event (its stdio has been flushed and the process is gone); 'exit' only reports the
// native code/signal, so that is recorded separately. A spawn error is only RECORDED; both joins
// are settled by the real terminal events, and Node emits 'close' after a failed spawn as well.
function joinChild(child) {
  const state = { code: undefined, signal: undefined, error: null, exited: false };
  let resolveExit;
  let resolveClose;
  const exit = new Promise((resolve) => { resolveExit = resolve; });
  const close = new Promise((resolve) => { resolveClose = resolve; });
  child.once('exit', (code, signal) => { state.exited = true; state.code = code; state.signal = signal; resolveExit(state); });
 // The REAL terminal event. Node emits 'close' after a failed spawn too, so it is the only thing
 // that may satisfy the close join -- an 'error' is recorded, never mistaken for a close.
  child.once('close', (code, signal) => {
    if (!state.exited) { state.code = code; state.signal = signal; }
    resolveClose(state);
 // Exit witness fallback: a spawn failure can emit 'error' + 'close' with no 'exit' event, so an
 // un-satisfied exit join is settled by the real close rather than faked from the error.
    if (!state.exited) { state.exited = true; resolveExit(state); }
  });
  child.once('error', (error) => { state.error = error; });
  return { child, state, exit, close };
}

// waitFor predicate for one readiness marker per wrapper. Every join is checked against ITS
// OWN marker: a wrapper whose join already recorded its exit while its marker is still missing
// can never become ready, so it fails AT ONCE -- with the recorded code/signal/error and the
// bounded stderr tail -- instead of being polled to the caller's hang guard. A wrapper that
// exited only AFTER writing its own marker still counts as ready; whatever it broke then is
// the caller's own later assertion's business.
function ready(joins, markerPaths) {
  joins.forEach((join, index) => {
    if (!join.state.exited || fs.existsSync(markerPaths[index])) return;
    const { code, signal, error } = join.state;
    assert.fail(`browser token wrapper ${join.child.pid} exited before its readiness marker ${markerPaths[index]}: code=${code} signal=${signal} error=${error && error.message} stderr=${JSON.stringify(join.stderrTail || '')}`);
  });
  return markerPaths.every((marker) => fs.existsSync(marker));
}

// Per-worktree concurrency fixtures: `--exclusive browser` is namespaced by the
// nearest ancestor of the requesting process's cwd that holds a `.git` entry
// (tools/test-slot-broker/parts/01-project-observed.js `worktreeRootOf`), NOT by the cwd
// string itself. Two bare `mkdir` directories are therefore not two worktrees: with the
// host's TMPDIR inside any checkout, both resolve to that ONE ancestor and share a single
// `browser@<hash>` token, so a test that means to prove two independent namespaces instead
// proves serialisation. Making each fixture dir a REAL Git root here keeps the namespace
// independent of where the host points TMPDIR.
//
// sanitizedGitEnv() is mandatory for the same reason as everywhere else (tools/git-test-env.js): an ambient GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE would
// redirect this `git init` at the real checkout. `init` alone is enough -- the token mapper
// looks for the `.git` entry, never for a commit or an identity, so no commit and no
// user config is written.
function createWorktree(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const result = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8', env: sanitizedGitEnv() });
  assert.equal(result.status, 0, `fixture worktree ${dir}: git init -q failed: ${result.error || ''}${result.stderr || ''}`);
  return dir;
}

module.exports = { capture, joinChild, ready, createWorktree, WRAPPER_STDERR_TAIL_CHARS };
