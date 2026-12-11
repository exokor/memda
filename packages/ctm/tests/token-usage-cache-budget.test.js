'use strict';

// CTM heap OOM fix, retained-state half. Two main-heap gaps remain after the chunked scan:
//   Gap 1: the retained `_cache` (lib/session-token-usage.js) was capped by COUNT, not bytes, and
//          each entry kept the whole `acc.seen` de-dup map (a 350 MB transcript ≈ 162k entries).
//   Gap 2: the read-pool worker replied with the whole cache entry (acc.seen structured-cloned back
//          to main on every cold seed).
// These tests pin the three properties the fix relies on:
//   (a) the cache is evicted LRU-first to stay under a BYTE budget,
//   (b) an over-ceiling accumulator is compacted, and an append after compaction still reads only
//       the appended bytes and matches a cold full scan,
//   (c) the worker reply is small (the bulk seen map is not shipped).
//
// Fixtures are visibly synthetic (Examplecorp / example.com / Exampleville placeholders, per
// CLAUDE.md "no real-life examples"); no real transcript, session or captured content is used.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const transcriptSource = require('../lib/transcript-source');
const claudeUsageScan = require('../lib/claude-usage-scan');
const {
  computeSessionTokenUsage,
  _resetCacheForTests,
  _cacheSizeForTests,
  _cacheBytesForTests,
  _peekCacheEntry,
  _slimCacheEntry,
  _estimateCacheEntryBytes,
  primeCache,
  _CACHE_BYTES_PER_SEEN_KEY,
  _CACHE_ENTRY_OVERHEAD_BYTES,
} = require('../lib/session-token-usage');
const usageOps = require('../lib/usage-read-pool-operations');

const MODEL = 'claude-sonnet-4-6';
const SEEN_MAX_ENV = 'CTM_TOKEN_USAGE_SEEN_MAX';
const BUDGET_ENV = 'CTM_TOKEN_USAGE_CACHE_BUDGET_BYTES';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Run `fn` with the two flag envs set (the libs read them live through lib/env-flags.js).
function withEnv(env, fn) {
  const prior = {};
  for (const [k, v] of Object.entries(env)) {
    prior[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(env)) {
      if (prior[k] === undefined) delete process.env[k];
      else process.env[k] = prior[k];
    }
  }
}

function assistant(id, input, output, cacheRead = 0, cacheCreate = 0) {
  return JSON.stringify({
    type: 'assistant',
    message: {
      id,
      role: 'assistant',
      model: MODEL,
      content: [{ type: 'text', text: '🙂 Examplecorp placeholder' }],
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheCreate,
      },
    },
  });
}

function scan(jsonlPath) {
  return computeSessionTokenUsage({ provider: 'claude', jsonlPath, model: MODEL });
}

// ---------------------------------------------------------------------------------------------
// (a) byte budget eviction
// ---------------------------------------------------------------------------------------------

test('cache evicts least-recently-used entries to stay under the byte budget', (t) => {
  const dir = tmpDir(t, 'ctm-cache-budget-');
  const recordBytes = 1 * _CACHE_BYTES_PER_SEEN_KEY + _CACHE_ENTRY_OVERHEAD_BYTES; // one seen key
  const budget = recordBytes * 8; // fits exactly eight 1-key entries
  const count = 20;

  const paths = [];
  for (let i = 0; i < count; i += 1) {
    const p = path.join(dir, `t-${i}.jsonl`);
    fs.writeFileSync(p, assistant(`msg-${i}`, 10, 5) + '\n', 'utf8');
    paths.push(p);
  }

  withEnv({ [BUDGET_ENV]: budget }, () => {
    _resetCacheForTests();
    for (const p of paths) scan(p);

    assert.ok(_cacheBytesForTests() <= budget,
      `retained estimate ${_cacheBytesForTests()} must stay under the ${budget}-byte budget`);
    assert.equal(_cacheBytesForTests(), recordBytes * 8, 'the retained bytes are the eight newest entries');
    assert.equal(_cacheSizeForTests(), 8, 'the cache holds exactly the eight entries the budget allows');
    assert.ok(_cacheSizeForTests() < count, 'the oldest entries were evicted');

    // Map order is LRU: the first twelve paths are gone, the last eight remain.
    assert.equal(_peekCacheEntry(paths[0]), null, 'the oldest entry was evicted first');
    assert.ok(_peekCacheEntry(paths[count - 1]), 'the most recent entry is retained');
    for (let i = 0; i < 12; i += 1) assert.equal(_peekCacheEntry(paths[i]), null, `entry ${i} evicted`);
    for (let i = 12; i < count; i += 1) assert.ok(_peekCacheEntry(paths[i]), `entry ${i} retained`);
  });
});

test('a re-set entry is not double-counted and is never the one evicted', (t) => {
  const dir = tmpDir(t, 'ctm-cache-reset-');
  const p = path.join(dir, 'one.jsonl');
  fs.writeFileSync(p, assistant('msg-a', 10, 5) + '\n', 'utf8');
  const one = _CACHE_BYTES_PER_SEEN_KEY + _CACHE_ENTRY_OVERHEAD_BYTES;

  withEnv({ [BUDGET_ENV]: one }, () => {
    _resetCacheForTests();
    scan(p);
    scan(p); // cache hit: re-inserts the same entry for LRU recency
    assert.equal(_cacheBytesForTests(), one, 'the running byte total counts the entry once');
    assert.equal(_cacheSizeForTests(), 1, 'a single entry is retained even at the budget floor');
    assert.ok(_peekCacheEntry(p), 'the just-set entry is never evicted');
  });
});

test('an incremental append that grows the reused accumulator in place is charged to the budget', (t) => {
  // The append path reuses the cached accumulator object (acc = cached.acc), so its seen map has
  // already grown when _cacheSet replaces the entry. The byte total must rise by the growth; a
  // re-estimate of the (already grown) previous entry would cancel it and leave the budget unbound.
  const dir = tmpDir(t, 'ctm-cache-grow-');
  const p = path.join(dir, 'grow.jsonl');
  fs.writeFileSync(p, assistant('msg-0', 10, 5) + '\n', 'utf8');
  const appended = 50;

  withEnv({ [BUDGET_ENV]: 64 * 1024 * 1024, [SEEN_MAX_ENV]: 100000 }, () => {
    _resetCacheForTests();
    scan(p);
    assert.equal(_cacheBytesForTests(), _CACHE_BYTES_PER_SEEN_KEY + _CACHE_ENTRY_OVERHEAD_BYTES);
    const accBefore = _peekCacheEntry(p).acc;

    let lines = '';
    for (let i = 1; i <= appended; i += 1) lines += assistant(`msg-${i}`, 10, 5) + '\n';
    fs.appendFileSync(p, lines, 'utf8');
    scan(p);

    assert.equal(_peekCacheEntry(p).acc, accBefore, 'the append reused the cached accumulator in place');
    assert.equal(_cacheBytesForTests(), (appended + 1) * _CACHE_BYTES_PER_SEEN_KEY + _CACHE_ENTRY_OVERHEAD_BYTES,
      'the running byte total counts the seen keys the append added');
    _resetCacheForTests();
    assert.equal(_cacheBytesForTests(), 0);
  });
});

test('evicting an entry that grew after it was set leaves the other entries charged', (t) => {
  const dir = tmpDir(t, 'ctm-cache-evict-grown-');
  const a = path.join(dir, 'a.jsonl');
  const b = path.join(dir, 'b.jsonl');
  fs.writeFileSync(a, assistant('a-0', 10, 5) + '\n', 'utf8');
  fs.writeFileSync(b, assistant('b-0', 10, 5) + '\n', 'utf8');
  const one = _CACHE_BYTES_PER_SEEN_KEY + _CACHE_ENTRY_OVERHEAD_BYTES;

  withEnv({ [BUDGET_ENV]: 64 * 1024 * 1024 }, () => {
    _resetCacheForTests();
    scan(a);
    scan(b);
    // Grow a's accumulator behind the cache's back (the shape an in-place reuse leaves), then evict it.
    const accA = _peekCacheEntry(a).acc;
    for (let i = 0; i < 40; i += 1) accA.seen[`synthetic-extra-${i}`] = { input: 1, output: 1, cacheRead: 0, cacheCreate: 0, model: MODEL };
    process.env[BUDGET_ENV] = String(one); // the next set forces eviction down to the newest entry
    scan(b); // cache hit on b: re-set, a (oldest) is evicted
    assert.equal(_peekCacheEntry(a), null, 'the oldest entry was evicted');
    assert.equal(_cacheBytesForTests(), one, 'b stays charged: a was refunded what it was charged, not its grown size');
  });
});

// ---------------------------------------------------------------------------------------------
// (b) compaction + incremental resume
// ---------------------------------------------------------------------------------------------

test('an over-ceiling accumulator is compacted, then an append reads only the new bytes and matches a cold scan', (t) => {
  const dir = tmpDir(t, 'ctm-cache-compact-');
  const p = path.join(dir, 'grow.jsonl');
  const initial = 2500;
  const lines = [];
  for (let i = 0; i < initial; i += 1) lines.push(assistant(`msg-${i}`, 1, 1));
  fs.writeFileSync(p, lines.join('\n') + '\n', 'utf8');

  const chunk = 4096;
  const realRead = transcriptSource.readTranscriptRangeSync;

  withEnv({ [SEEN_MAX_ENV]: 200, 'CTM_CLAUDE_SCAN_CHUNK_BYTES': chunk }, () => {
    _resetCacheForTests();
    const cold = scan(p);
    assert.ok(cold && cold.total === initial * 2, 'cold scan counted every record once');

    const coldEntry = _peekCacheEntry(p);
    const seenKeys = Object.keys(coldEntry.acc.seen).length;
    assert.ok(seenKeys < initial, `compaction trimmed the seen map (${seenKeys} < ${initial})`);
    assert.equal(seenKeys, claudeUsageScan.SEEN_TRAILING_DEFAULT,
      'the compacted map is the fixed trailing window (the max-prompt owner is inside it)');

    const offsetBefore = coldEntry.offset;
    const sizeBefore = fs.statSync(p).size;
    assert.equal(offsetBefore, sizeBefore, 'the checkpoint is the last complete line');

    // Append a re-emission of a RECENT id (inside the trailing window, so it must be de-duped) plus
    // ~1 MB of fresh records.
    const appended = [assistant(`msg-${initial - 1}`, 7, 3)];
    while (appended.length < 5500) appended.push(assistant(`msg-new-${appended.length}`, 2, 2));
    fs.appendFileSync(p, appended.join('\n') + '\n');
    const sizeAfter = fs.statSync(p).size;
    assert.ok(sizeAfter - offsetBefore > 1024 * 1024, `append is ~1 MB (${sizeAfter - offsetBefore} B)`);

    const readLens = [];
    transcriptSource.readTranscriptRangeSync = (file, start, end, opts) => {
      readLens.push(end - start);
      return realRead(file, start, end, opts);
    };
    let incremental;
    try {
      incremental = scan(p);
    } finally {
      transcriptSource.readTranscriptRangeSync = realRead;
    }

    assert.ok(incremental, 'the incremental scan produced a summary');
    assert.ok(readLens.length >= 1, 'the incremental scan read the appended span');
    assert.equal(readLens.reduce((a, b) => a + b, 0), sizeAfter - offsetBefore,
      'the incremental scan read exactly the appended bytes, not the whole file');
    assert.ok(Math.max(...readLens) <= chunk, `every read is <= ${chunk} B (max ${Math.max(...readLens)})`);

    _resetCacheForTests();
    const coldFull = scan(p);
    assert.deepEqual(incremental, coldFull,
      'append after compaction matches a cold full scan of the whole file (recent duplicate de-duped)');
  });
});

test('compaction is a no-op under the ceiling and preserves window evidence scalars', () => {
  const acc = claudeUsageScan.newAccumulator();
  for (let i = 0; i < 5; i += 1) acc.seen[`message:m${i}`] = { input: 1, output: 1, cacheRead: 0, cacheCreate: 0, model: 'x' };
  acc.maxSeenPromptOwner = 'message:m0';
  acc.maxPrompt = 42;
  acc.windowEvidence = { x: { maxPrompt: 42, anonymousMaxPrompt: 0, maxSeenPrompt: 42, maxSeenPromptOwner: 'message:m0', autoCompactAt: 99 } };

  assert.equal(claudeUsageScan.compactSeen(acc, { seenMax: 500 }), false, 'under the ceiling: untouched');
  assert.equal(Object.keys(acc.seen).length, 5, 'seen map unchanged under the ceiling');

  assert.equal(claudeUsageScan.compactSeen(acc, { seenMax: 2, trailing: 1 }), true, 'over the ceiling: compacted');
  const kept = Object.keys(acc.seen).sort();
  assert.deepEqual(kept, ['message:m0', 'message:m4'], 'keeps the owner entry + the trailing window');
  assert.equal(acc.maxPrompt, 42, 'the scalar window evidence is untouched');
  assert.equal(acc.windowEvidence.x.autoCompactAt, 99, 'per-model evidence is untouched');
  assert.deepEqual(claudeUsageScan.currentWindowEvidence({ ...acc, lastUsageModel: 'x' }),
    { maxPrompt: 42, autoCompactAt: 99 }, 'currentWindowEvidence is unchanged after compaction');
});

// ---------------------------------------------------------------------------------------------
// (c) worker reply size + slim-entry priming
// ---------------------------------------------------------------------------------------------

test('the read-pool reply drops the bulk seen map and stays under 64 KB', (t) => {
  const dir = tmpDir(t, 'ctm-cache-reply-');
  const p = path.join(dir, 'big.jsonl');
  const count = 3000;
  const lines = [];
  for (let i = 0; i < count; i += 1) lines.push(assistant(`msg-${i}`, 100 + i, 20));
  fs.writeFileSync(p, lines.join('\n') + '\n', 'utf8');

  withEnv({ [SEEN_MAX_ENV]: 200 }, () => {
    _resetCacheForTests();
    const res = usageOps.computeSessionTokenUsage({
      provider: 'claude', jsonlPath: p, model: MODEL, factsWindow: 200000,
    });

    assert.ok(res && res.summary, 'the reply carries a summary');
    assert.ok(res.cacheEntry && Number.isFinite(res.cacheEntry.offset), 'the reply carries the resume offset');
    const fullKeys = Object.keys(_peekCacheEntry(p).acc.seen).length;
    assert.ok(fullKeys > 200, `the retained (compacted) map is still large (${fullKeys} keys)`);

    const replyKeys = Object.keys(res.cacheEntry.acc.seen).length;
    assert.ok(replyKeys <= 4 + 128, `the reply keeps only the owner entries and a 128-key trailing window (${replyKeys})`);
    assert.ok(res.cacheEntry.acc.windowEvidence, 'the reply keeps per-model window evidence');

    const bytes = Buffer.byteLength(JSON.stringify(res), 'utf8');
    assert.ok(bytes < 64 * 1024, `serialized reply is ${bytes} B (< 64 KB)`);
  });
});

test('a slim entry primed on main resumes incrementally with the same totals as a full entry', (t) => {
  const dir = tmpDir(t, 'ctm-cache-slim-prime-');
  const p = path.join(dir, 'prime.jsonl');
  const lines = [];
  for (let i = 0; i < 400; i += 1) lines.push(assistant(`msg-${i}`, 3, 1));
  fs.writeFileSync(p, lines.join('\n') + '\n', 'utf8');

  withEnv({ [SEEN_MAX_ENV]: 200 }, () => {
    _resetCacheForTests();
    const first = scan(p);
    const full = _peekCacheEntry(p);
    const slim = _slimCacheEntry(full);
    assert.ok(slim.acc && Object.keys(slim.acc.seen).length < Object.keys(full.acc.seen).length,
      'the slim entry holds a reduced seen map');

    // Simulate the worker -> main handoff: a cold main cache primed with the slim entry.
    _resetCacheForTests();
    primeCache(p, slim);
    assert.ok(_peekCacheEntry(p), 'the slim entry is installed');

    fs.appendFileSync(p, assistant('msg-appended', 5, 2) + '\n');
    const resumed = scan(p);

    _resetCacheForTests();
    const coldFull = scan(p);
    assert.deepEqual(resumed, coldFull, 'the primed slim entry resumes to the correct totals');
    assert.equal(resumed.total, first.total + 5 + 2, 'only the appended record was added');
  });
});

test('slim/reply helpers tolerate the shapes they do not own (no throw, pass through)', () => {
  assert.equal(_slimCacheEntry(null), null, 'a null entry stays null');
  assert.equal(_slimCacheEntry(undefined), null, 'an absent entry stays null');
  const codexEntry = { size: 10, mtimeMs: 1, summary: { total: 3 } }; // Codex entries carry no acc
  assert.equal(_slimCacheEntry(codexEntry), codexEntry, 'an entry with no accumulator passes through unchanged');
  assert.equal(_estimateCacheEntryBytes(null), 0, 'a null entry estimates zero bytes');
  assert.equal(_estimateCacheEntryBytes({ summary: {} }), _CACHE_ENTRY_OVERHEAD_BYTES, 'an acc-less entry costs the overhead');

  // compactSeen on malformed accumulators is a no-op, never a throw.
  assert.equal(claudeUsageScan.compactSeen(null), false);
  assert.equal(claudeUsageScan.compactSeen({}), false);
  assert.equal(claudeUsageScan.compactSeen({ seen: null }), false);
  assert.equal(claudeUsageScan.compactSeen({ seen: [] }), false);
});
