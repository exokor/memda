'use strict';

// Shared coding-agent fixture: every coding-turn test
// that needs a real git working tree hand-rolls its own `git init` + config +
// commit sequence per test (4 process spawns each). pristineWorld() builds
// that ONE pristine repo per process; cloneWorld() then reuses it via
// fs.cpSync (zero spawns) instead of re-running git for every test.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sanitizedGitEnv } = require('../../../../tools/git-test-env');

// Keyed by JSON.stringify(files): a process that asks for two different
// fixture file sets gets two independent pristine repos, each still built
// only once no matter how many tests request that exact set.
const _pristineWorldCache = new Map(); // key -> dir
let _exitCleanupRegistered = false;

function _writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files || {})) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

// pristineWorld({ files }) → cached dir. Built once per process (per distinct
// `files` set): git init + config user.email/user.name + add . + commit -m
// init, all under sanitizedGitEnv() (see tools/git-test-env.js's header -- a
// leaked GIT_DIR from an ambient invocation must never make this land in the
// real repo).
function pristineWorld({ files = { 'README.md': '# fixture\n' } } = {}) {
  const key = JSON.stringify(files);
  const cached = _pristineWorldCache.get(key);
  if (cached) return cached;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-world-pristine-'));
  _writeFiles(dir, files);

  const gitOpts = { cwd: dir, env: sanitizedGitEnv(), stdio: 'ignore' };
  execFileSync('git', ['init'], gitOpts);
  execFileSync('git', ['config', 'user.email', 'test@example.com'], gitOpts);
  execFileSync('git', ['config', 'user.name', 'Test User'], gitOpts);
  execFileSync('git', ['add', '.'], gitOpts);
  execFileSync('git', ['commit', '-m', 'init'], gitOpts);

  _pristineWorldCache.set(key, dir);
  if (!_exitCleanupRegistered) {
    _exitCleanupRegistered = true;
    process.on('exit', () => {
      for (const cachedDir of _pristineWorldCache.values()) {
        try { fs.rmSync(cachedDir, { recursive: true, force: true }); } catch { /* best-effort */ }
      }
    });
  }
  return dir;
}

// cloneWorld({ files, dirty }) → { dir, cleanup() }. Copies the pristine world
// with fs.cpSync (NO git spawn -- see tests/coding-world-helper.test.js's
// zero-spawn assertion), then writes `dirty` files on top (uncommitted
// working-tree changes a test wants to start from).
//
// `nested` is a list of relative directories to turn into their own git repo
// (git init + one empty commit) inside the clone -- a nested repository the
// outer repo sees only as an untracked directory. Spawns git only when the
// list is non-empty.
function cloneWorld({ files, dirty = {}, nested = [] } = {}) {
  const pristine = pristineWorld({ files });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-world-clone-'));
  fs.rmSync(dir, { recursive: true, force: true }); // cpSync creates the dir itself
  fs.cpSync(pristine, dir, { recursive: true });
  _writeFiles(dir, dirty);
  for (const rel of nested) {
    const nestedDir = path.join(dir, rel);
    fs.mkdirSync(nestedDir, { recursive: true });
    const nestedOpts = { cwd: nestedDir, env: sanitizedGitEnv(), stdio: 'ignore' };
    execFileSync('git', ['init', '-q'], nestedOpts);
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'nested'], nestedOpts);
  }

  let cleaned = false;
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
  return { dir, cleanup };
}

// fakeProvider(turns) → { chat, calls } -- same response shape hand-rolled by
// tests-integration/coding-turn-continue.test.js's makeWorkingProvider:
// { content, toolCalls: [{id, name, input}], stopReason: 'tool_use'|'end_turn',
// provider: 'fake-provider', model: 'fake-model' }. `turns` is consumed in
// order (one per chat() call); the last turn repeats for any call beyond the
// end of the array, matching that test's "keeps answering the same way once
// it's decided it's done" pattern.
function fakeProvider(turns = []) {
  const calls = [];
  let index = 0;
  const provider = {
    type: 'fake-provider',
    calls,
    async chat(params) {
      calls.push(params);
      const turn = turns.length ? turns[Math.min(index, turns.length - 1)] : {};
      index += 1;
      return {
        content: turn.content ?? '',
        toolCalls: turn.toolCalls ?? [],
        stopReason: turn.stopReason ?? 'end_turn',
        provider: turn.provider ?? 'fake-provider',
        model: turn.model ?? 'fake-model',
      };
    },
  };
  return provider;
}

module.exports = { pristineWorld, cloneWorld, fakeProvider };
