'use strict';

// resume-preflight.js caches
// transcriptHasConversation by (path, mtime, size) and tries the DB-provided
// jsonlPath before ever falling back to a readdirSync scan. Both are gated by
// CTM_LAUNCH_PLAN_CACHE (default on, '0' restores the pre-cache behavior).

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { findClaudeResumeTranscript, transcriptHasConversation } = require('../lib/resume-preflight');

function withTempHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-preflight-cache-'));
  try {
    return fn(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

let savedFlag;
beforeEach(() => { savedFlag = process.env.CTM_LAUNCH_PLAN_CACHE; });
afterEach(() => {
  if (savedFlag === undefined) delete process.env.CTM_LAUNCH_PLAN_CACHE;
  else process.env.CTM_LAUNCH_PLAN_CACHE = savedFlag;
});

describe('transcriptHasConversation stat-keyed cache', () => {
  test('a second call for an unchanged (path, mtime, size) key reuses the cached result instead of re-reading', () => withTempHome((home) => {
    process.env.CTM_LAUNCH_PLAN_CACHE = '1';
    const file = path.join(home, 't.jsonl');
    const real = '{"type":"user","message":{"role":"user","content":"hi"}}\n';
    const stub = '{"type":"mode","mode":"normal"}\n'.padEnd(real.length, ' ');
    fs.writeFileSync(file, real);

    // fs.utimesSync round-trips mtime with platform-dependent sub-millisecond
    // truncation, which makes "pin the stat, then rewrite" flaky across
    // filesystems. Stub fs.statSync itself instead, so the (mtimeMs, size)
    // the cache keys off of is fully deterministic and under test control —
    // only the file's real bytes (read via openSync/readSync, untouched here)
    // determine what a cache MISS would see.
    const fixedStat = { isFile: () => true, size: real.length, mtime: new Date(1700000000000), mtimeMs: 1700000000000 };
    const realStatSync = fs.statSync;
    fs.statSync = (target, ...rest) => (target === file ? fixedStat : realStatSync(target, ...rest));
    try {
      assert.strictEqual(transcriptHasConversation(file), true, 'first call computes from the real conversation content');
      fs.writeFileSync(file, stub); // same byte length, different content — stat is still `fixedStat`
      assert.strictEqual(transcriptHasConversation(file), true, 'cache must serve the stale result for an unchanged (path, mtime, size) key, even though the file now holds a stub');
    } finally {
      fs.statSync = realStatSync;
    }
  }));

  test('a changed mtime is a guaranteed cache miss and reflects the new content', () => withTempHome((home) => {
    process.env.CTM_LAUNCH_PLAN_CACHE = '1';
    const file = path.join(home, 't.jsonl');
    fs.writeFileSync(file, '{"type":"user","message":{"role":"user","content":"hi"}}\n');
    assert.strictEqual(transcriptHasConversation(file), true);

    fs.writeFileSync(file, '{"type":"mode","mode":"normal"}\n');
    // Force a distinguishable mtime (some filesystems have coarse mtime
    // resolution — bump it forward explicitly rather than relying on wall-clock drift).
    const bumped = new Date(fs.statSync(file).mtime.getTime() + 5000);
    fs.utimesSync(file, bumped, bumped);
    assert.strictEqual(transcriptHasConversation(file), false, 'a new mtime must miss the cache and see the new (stub) content');
  }));

  test('CTM_LAUNCH_PLAN_CACHE=0 disables caching — every call re-reads the file', () => withTempHome((home) => {
    process.env.CTM_LAUNCH_PLAN_CACHE = '0';
    const file = path.join(home, 't.jsonl');
    fs.writeFileSync(file, '{"type":"user","message":{"role":"user","content":"hi"}}\n');
    assert.strictEqual(transcriptHasConversation(file), true);

    const st = fs.statSync(file);
    const stub = '{"type":"mode","mode":"normal"}\n'.padEnd(fs.readFileSync(file, 'utf8').length, ' ');
    fs.writeFileSync(file, stub);
    fs.utimesSync(file, st.atime, st.mtime); // same (mtime, size) as before — cache would hit if enabled

    assert.strictEqual(transcriptHasConversation(file), false, 'flag off must always re-read, seeing the stub content');
  }));
});

describe('DB-first transcript resolution skips the readdirSync scan on a direct hit', () => {
  test('a resolvable stored jsonlPath never touches ~/.claude/projects', () => withTempHome((home) => {
    process.env.CTM_LAUNCH_PLAN_CACHE = '1';
    // The stored transcript lives OUTSIDE ~/.claude/projects entirely, and
    // ~/.claude/projects does not even exist — a scan attempt would be
    // harmless (caught) but readdirSync must never be CALLED at all on a
    // direct hit. Spy on fs.readdirSync to prove that.
    const file = path.join(home, 'stored-elsewhere', 'abc.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"summary"}\n');

    const realReaddirSync = fs.readdirSync;
    let calls = 0;
    fs.readdirSync = (...args) => { calls += 1; return realReaddirSync(...args); };
    try {
      const found = findClaudeResumeTranscript({
        resumeId: '99999999-9999-4999-8999-999999999999',
        jsonlPath: file,
        homeDir: home,
      });
      assert.ok(found, 'the direct DB-provided path must resolve');
      assert.strictEqual(found.path, file);
      assert.strictEqual(calls, 0, 'a resolvable direct candidate must never trigger the readdirSync scan');
    } finally {
      fs.readdirSync = realReaddirSync;
    }
  }));

  test('a missing/stale stored jsonlPath falls back to the readdirSync scan', () => withTempHome((home) => {
    process.env.CTM_LAUNCH_PLAN_CACHE = '1';
    const id = '88888888-8888-4888-8888-888888888888';
    const scannedFile = path.join(home, '.claude', 'projects', '-repo', `${id}.jsonl`);
    fs.mkdirSync(path.dirname(scannedFile), { recursive: true });
    fs.writeFileSync(scannedFile, '{"type":"summary"}\n');

    const found = findClaudeResumeTranscript({
      resumeId: id,
      jsonlPath: path.join(home, 'nonexistent', `${id}.jsonl`), // stale DB row
      homeDir: home,
    });
    assert.ok(found, 'the scan must recover a transcript the stored path missed');
    assert.strictEqual(found.path, scannedFile);
  }));

  test('CTM_LAUNCH_PLAN_CACHE=0 always scans, even when the direct path resolves', () => withTempHome((home) => {
    process.env.CTM_LAUNCH_PLAN_CACHE = '0';
    const file = path.join(home, 'stored-elsewhere', 'abc.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"summary"}\n');

    const realReaddirSync = fs.readdirSync;
    let calls = 0;
    fs.readdirSync = (...args) => { calls += 1; return realReaddirSync(...args); };
    try {
      const found = findClaudeResumeTranscript({
        resumeId: '77777777-7777-4777-8777-777777777777',
        jsonlPath: file,
        homeDir: home,
      });
      assert.ok(found);
      assert.ok(calls > 0, 'flag off must preserve the old always-scan behavior');
    } finally {
      fs.readdirSync = realReaddirSync;
    }
  }));
});
