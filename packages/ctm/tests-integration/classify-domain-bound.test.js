'use strict';

// P0 read-pool OOM investigation follow-up: classifyDomain (db.js) used to run 6 GLOBAL regex
// `.match()` passes over the FULL `${title} ${content}`.toLowerCase() string, re-allocating a
// fresh RegExp per rule on every call. Fixed to (1) precompile the 6 rule regexes once at module
// scope and (2) sample a bounded prefix (CTM_CLASSIFY_DOMAIN_MAX_BYTES, default 64KB) before
// matching. This suite proves: no OOM / fast on a 200MB content string, same top-2 domains as
// the uncapped semantics for normal-size input, and that the bound is tunable/disableable.
//
// NOTE (scope): classifyDomain is NOT reachable from workers/read-pool-worker.js (db.js is never
// required there — see that worker's file-header comment: "Deliberately DB-free"). This fix
// targets the main-thread/db-owner callers (createPrompt, updatePrompt, autoTagAllPrompts), not
// the read-pool worker OOM itself.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tempDb = require('../tests/helpers/temp-db');

let tmp, previousHome, previousDataDir, previousMemdaSessionsDir, previousDisableDesktop, db;

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'classify-domain-bound-')));
  previousHome = process.env.HOME;
  previousDataDir = process.env.CTM_DATA_DIR;
  previousMemdaSessionsDir = process.env.MEMDA_SESSIONS_DIR;
  previousDisableDesktop = process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS;
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_SESSIONS_DIR = path.join(tmp, 'empty-memda-sessions');
  process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS = '1';
  fs.mkdirSync(process.env.MEMDA_SESSIONS_DIR, { recursive: true });
  db = require('../db');
  tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: db });
  assert.ok(db.getDbPath().startsWith(tmp), `test DB must be isolated under tmp, got ${db.getDbPath()}`);
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previousDataDir;
  if (previousMemdaSessionsDir === undefined) delete process.env.MEMDA_SESSIONS_DIR; else process.env.MEMDA_SESSIONS_DIR = previousMemdaSessionsDir;
  if (previousDisableDesktop === undefined) delete process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS; else process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS = previousDisableDesktop;
});

describe('classifyDomain bound + precompile', () => {
  it('bounded classification of a 200MB content string scans only the sample and does not OOM', () => {
    delete process.env.CTM_CLASSIFY_DOMAIN_MAX_BYTES;
    delete process.env.CTM_CLASSIFY_DOMAIN_SAMPLE_BOUND;
    // 200MB of dense coding-domain keyword content.
    const huge = 'function bug test refactor api endpoint '.repeat(5 * 1024 * 1024); // ~205MB
    // Work counter: O(sample), not O(content), means the text that is
    // lowercased and regex-scanned is the bounded prefix. Record the length of every string lowercased
    // during the call (classifyDomain lowercases exactly the text its rule regexes then scan).
    const originalToLowerCase = String.prototype.toLowerCase;
    const lowered = [];
    // eslint-disable-next-line no-extend-native -- scoped spy, restored in finally
    String.prototype.toLowerCase = function countingToLowerCase() {
      lowered.push(this.length);
      return originalToLowerCase.call(this);
    };
    let result;
    try {
      result = db.classifyDomain('giant session', huge);
    } finally {
      // eslint-disable-next-line no-extend-native -- restore the original
      String.prototype.toLowerCase = originalToLowerCase;
    }
    assert.ok(Array.isArray(result) && result.length > 0, 'returns a non-empty domain array');
    assert.ok(result.includes('coding'), `expected coding domain, got ${JSON.stringify(result)}`);
    assert.ok(lowered.length >= 1, 'sanity: the counter observed the lowercase pass');
    assert.ok(Math.max(...lowered) <= 65536,
      `classifyDomain scanned ${Math.max(...lowered)} chars of a ${huge.length}-char input; it must scan only the 64KB sample`);
  });

  it('same top-2 domains as the (conceptual) uncapped scan for normal-size input', () => {
    delete process.env.CTM_CLASSIFY_DOMAIN_MAX_BYTES;
    delete process.env.CTM_CLASSIFY_DOMAIN_SAMPLE_BOUND;
    const title = 'Fix the deploy pipeline';
    const content = 'We need to refactor the docker deploy script, fix the ssh config, and write a unit test for the api endpoint. Also update the changelog and draft a summary email.';
    // Content is well under the 64KB default sample bound, so the bounded path and an
    // uncapped scan see IDENTICAL text — this proves the bound doesn't alter small-input results.
    assert.ok(content.length < 65536);
    const result = db.classifyDomain(title, content);
    assert.deepEqual(result.slice().sort(), ['coding', 'ops'].sort());
  });

  it('CTM_CLASSIFY_DOMAIN_MAX_BYTES is tunable', () => {
    // Put a distinctive keyword only AFTER a 1MB run of filler, with the sample bound set well
    // below that offset — the keyword must NOT be found (proves the cap is a real, live-checked
    // sample bound, not a no-op).
    process.env.CTM_CLASSIFY_DOMAIN_MAX_BYTES = '1024';
    try {
      const filler = 'lorem ipsum dolor sit amet '.repeat(50000); // ~1.3MB, no domain keywords
      const content = `${filler} deploy docker kubernetes`; // keyword appears only past 1MB
      const result = db.classifyDomain('t', content);
      assert.ok(!result.includes('ops'), `keyword past the sample bound should not be seen, got ${JSON.stringify(result)}`);
    } finally {
      delete process.env.CTM_CLASSIFY_DOMAIN_MAX_BYTES;
    }
  });

  it('CTM_CLASSIFY_DOMAIN_SAMPLE_BOUND=0 disables the cap (keyword past the default sample IS found)', () => {
    process.env.CTM_CLASSIFY_DOMAIN_SAMPLE_BOUND = '0';
    try {
      const filler = 'lorem ipsum dolor sit amet '.repeat(50000); // ~1.3MB, past the 64KB default
      const content = `${filler} deploy docker kubernetes`;
      const result = db.classifyDomain('t', content);
      assert.ok(result.includes('ops'), `disabling the bound should scan the whole content, got ${JSON.stringify(result)}`);
    } finally {
      delete process.env.CTM_CLASSIFY_DOMAIN_SAMPLE_BOUND;
    }
  });

  it('regexes are precompiled at module scope (repeated calls do not allocate a new RegExp per call)', () => {
    // Work counter: count RegExp constructions while classifyDomain
    // runs. The old code did `new RegExp(patterns.source, 'gi')` per rule per call, which resolves
    // the global RegExp at call time and so passes through this construct trap.
    const OriginalRegExp = globalThis.RegExp;
    let constructed = 0;
    globalThis.RegExp = new Proxy(OriginalRegExp, {
      construct(target, args, newTarget) {
        constructed += 1;
        return Reflect.construct(target, args, newTarget === globalThis.RegExp ? target : newTarget);
      },
    });
    let results;
    try {
      void new RegExp('sanity');
      assert.equal(constructed, 1, 'sanity: the counter observes a RegExp construction');
      constructed = 0;
      results = new Set();
      for (let i = 0; i < 100; i += 1) {
        results.add(JSON.stringify(db.classifyDomain('t', 'deploy docker function test')));
      }
    } finally {
      globalThis.RegExp = OriginalRegExp;
    }
    assert.equal(constructed, 0, `100 classifyDomain calls constructed ${constructed} RegExp objects; the rule regexes must be precompiled at module scope`);
    assert.equal(results.size, 1, 'repeated calls classify identically (precompiled global regexes carry no lastIndex state across calls)');
  });
});
