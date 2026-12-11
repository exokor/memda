'use strict';

// `memory/prior-work.js` is a MEASUREMENT LIBRARY — the pointer it can
// render does NOT ship (no variant reached the 80% precision bar), so there is no flag and no recall
// step here. These cases cover the L2 lookup legs, the local time rule, the 16-slot merge, the git
// argv/timeout shape, the D0 decider's closed verdicts, the ONE pointer line, and the pure parts of
// the offline replay (bin/memory-prior-work-replay.js: argument parsing + the summary function).
//
// Everything runs against stubbed legs and stubbed seams: no provider, no port, no on-disk database, and
// no real `git` process (a `deps.execFile` stub records the argv). The one database is a throwaway
// in-memory FTS5 corpus, built in `before()` and closed in `after()`, used to exercise the data-derived
// term rule (no hand-written keyword list decides anything).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const pw = require('../memory/prior-work');
const replay = require('../bin/memory-prior-work-replay');

// ── the git argv (no shell, argv array) ─────────────────────────────────────────────────────────────
describe('the one git call', () => {
  it('builds an argv array — no shell string, one --grep per term', () => {
    const args = pw.gitArgs(['parser', 'timeout']);
    assert.ok(Array.isArray(args), 'argv is an array, never a single shell string');
    assert.equal(args[0], 'log');
    for (const flag of ['-i', '--fixed-strings', '--format=%ct%x09%s', '--since=180.days', '--no-merges']) {
      assert.ok(args.includes(flag), `argv carries ${flag}`);
    }
    const n = args.indexOf('-n');
    assert.equal(args[n + 1], String(pw.GIT_RAW_CAP));
    assert.deepEqual(args.filter((a) => a.startsWith('--grep=')), ['--grep=parser', '--grep=timeout']);
    assert.equal(args.some((a) => /[|;&$`]/.test(a)), false, 'no shell metacharacters in any argv entry');
  });

  it('parseGit reads `<ct>\\t<subject>` and stamps ms', () => {
    const rows = pw.parseGit('1700000000\tfix the parser timeout\n\n1700000100\tadd cache\n');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].ts, 1700000000 * 1000);
    assert.equal(rows[0].snippet, 'fix the parser timeout');
    assert.equal(rows[0].source, 'git');
  });

  it('rankGit orders by distinct-term overlap, then recency', () => {
    const rows = [
      { snippet: 'unrelated change', ts: 3000, source: 'git', session_id: null },
      { snippet: 'parser timeout in worker', ts: 1000, source: 'git', session_id: null },
      { snippet: 'parser tweak', ts: 2000, source: 'git', session_id: null },
    ];
    const ranked = pw.rankGit(rows, ['parser', 'timeout']);
    assert.equal(ranked[0].snippet, 'parser timeout in worker', 'two-term overlap wins');
    assert.equal(ranked[1].snippet, 'parser tweak');
  });

  it('lookupPriorWork runs ONE git call with cwd + timeout and reports the leg', async () => {
    const calls = [];
    const execFile = (cmd, args, opts, cb) => {
      calls.push({ cmd, args, opts });
      cb(null, '1700000000\tfix the parser timeout\n');
    };
    const out = await pw.lookupPriorWork({
      queries: ['parser timeout'],
      prompt: 'fix the parser timeout',
      promptAtMs: 1700000000 * 1000 + 60 * 60 * 1000,
      workspaceRoot: '/repo/fixture',
      deps: { execFile, brain: null, proj: {}, ctmCtx: {} },
    });
    assert.equal(calls.length, 1, 'exactly one git process per turn');
    assert.equal(calls[0].cmd, 'git');
    assert.equal(calls[0].opts.cwd, '/repo/fixture');
    assert.equal(calls[0].opts.timeout, pw.GIT_CALL_MS);
    assert.equal(calls[0].opts.stdio[0], 'ignore', 'stdin is never a pipe');
    assert.equal(out.git.ran, true);
    assert.equal(out.git.timedOut, false);
    assert.equal(out.hits.some((h) => h.source === 'git'), true, 'the git subject survives the merge');
    assert.equal(pw.renderPointer(out.hits.find((h) => h.source === 'git')).includes(', commit)'), true);
  });

  it('lookupPriorWork reports a git timeout and still returns the FTS hits', async () => {
    const execFile = (cmd, args, opts, cb) => cb(Object.assign(new Error('killed'), { killed: true }));
    const out = await pw.lookupPriorWork({
      queries: ['parser'], prompt: 'fix parser',
      promptAtMs: 9e12, workspaceRoot: '/repo/fixture',
      deps: { execFile, brain: null, proj: {}, ctmCtx: {} },
    });
    assert.equal(out.git.ran, true);
    assert.equal(out.git.timedOut, true);
    assert.deepEqual(out.hits, []);
  });

  it('skips the git leg entirely when workspaceRoot is missing', async () => {
    let called = 0;
    const execFile = () => { called += 1; };
    const out = await pw.lookupPriorWork({
      queries: ['parser'], prompt: 'fix parser', workspaceRoot: null,
      deps: { execFile, brain: null, proj: {}, ctmCtx: {} },
    });
    assert.equal(called, 0, 'no cwd ⇒ no git process');
    assert.equal(out.git.ran, false);
  });
});

// ── the time rule ───────────────────────────────────────────────────────────────────────────────────
describe('the local time rule', () => {
  const H = 60 * 60 * 1000;
  const promptTs = 1_700_000_000_000;

  it('drops a hit at or after the prompt, and any hit with no usable timestamp', () => {
    const kept = pw.applyTimeRule([
      { source: 'S1', session_id: 'other', ts: promptTs + H, snippet: 'future' },
      { source: 'S1', session_id: 'other', ts: promptTs, snippet: 'now' },
      { source: 'R', session_id: null, ts: null, snippet: 'undated' },
      { source: 'S1', session_id: 'other', ts: promptTs - 5 * H, snippet: 'yesterday' },
    ], { promptTs, turnSession: 'me' });
    assert.deepEqual(kept.map((h) => h.snippet), ['yesterday']);
  });

  it('drops the prompt\'s own session inside the 2 h lead-up, keeps it outside', () => {
    const kept = pw.applyTimeRule([
      { source: 'S1', session_id: 'me', ts: promptTs - H, snippet: 'own recent' },
      { source: 'S1', session_id: 'me', ts: promptTs - 3 * H, snippet: 'own older' },
      { source: 'S1', session_id: 'other', ts: promptTs - H, snippet: 'other recent' },
    ], { promptTs, turnSession: 'me' });
    assert.deepEqual(kept.map((h) => h.snippet), ['own older', 'other recent']);
  });
});

// ── the merge ───────────────────────────────────────────────────────────────────────────────────────
describe('the 16-slot merge', () => {
  it('reserves 8 slots for git and caps the total at 16, de-duplicating by source+session+clip', () => {
    const git = Array.from({ length: 12 }, (_, i) => (
      { source: 'git', session_id: null, ts: 1000 + i, snippet: `commit ${i}`, _rank: i }));
    const fts = Array.from({ length: 20 }, (_, i) => (
      { source: 'S1', session_id: `s${i}`, ts: 2000 + i, snippet: `note ${i}`, _rank: i }));
    const merged = pw.merge([...git, ...fts, { ...fts[0] }], pw.L2_TOP_HITS, pw.L2_GIT_SLOTS);
    assert.equal(merged.length, 16, 'the turn never carries more than 16 hits');
    assert.equal(merged.filter((h) => h.source === 'git').length, 8, 'exactly 8 git slots are reserved');
    assert.equal(merged.filter((h) => h.source !== 'git').length, 8);
    const ids = merged.map((h) => `${h.source}:${h.text}`);
    assert.equal(new Set(ids).size, ids.length, 'the duplicate fts[0] is dropped');
    for (const h of merged) assert.match(h.date, /^\d{4}-\d{2}-\d{2}$|^n\/a$/);
  });
});

// ── the query helpers: ONE data-derived rule, no word list ──────────────────────────────────────────
describe('query helpers drop terms by measured document frequency, not by a word list', () => {
  // Two throwaway in-memory FTS5 corpora with a known DF spread over 100 rows each:
  //   corpus: 'ubiquitous' 100, 'middling' 40, 'six' 6, 'five' 5, 'rare' 1
  //   other:  'elsewhere' 60
  // The rule asks the corpus itself (COUNT(*) … MATCH), so these assertions are about the rule.
  let db;
  before(() => {
    const Database = require('better-sqlite3');
    db = new Database(':memory:');
    db.exec('CREATE VIRTUAL TABLE corpus USING fts5(body)');
    db.exec('CREATE VIRTUAL TABLE other USING fts5(body)');
    const ins = db.prepare('INSERT INTO corpus(body) VALUES (?)');
    const ins2 = db.prepare('INSERT INTO other(body) VALUES (?)');
    for (let i = 0; i < 100; i += 1) {
      ins.run([i === 0 ? 'rare' : '', i < 40 ? 'middling' : '', i < 6 ? 'six' : '', i < 5 ? 'five' : '', 'ubiquitous', `filler${i}`].filter(Boolean).join(' '));
      ins2.run([i < 60 ? 'elsewhere' : '', 'ubiquitous', `filler${i}`].filter(Boolean).join(' '));
    }
  });
  after(() => { if (db) db.close(); });

  it('drops a term above the cut and keeps one below it, reading the corpus itself', () => {
    const df = pw.makeDfFilter([db], { maxFraction: 0.05, corpora: ['corpus'] });
    assert.equal(df.corpora, 1, 'the corpus was found');
    assert.equal(df.isDropped('ubiquitous'), true, 'DF 1.00 > 0.05');
    assert.equal(df.isDropped('middling'), true, 'DF 0.40 > 0.05');
    assert.equal(df.isDropped('rare'), false, 'DF 0.01 < 0.05');
  });

  it('drops the term when it is above the cut in ANY corpus the legs search', () => {
    const df = pw.makeDfFilter([db], { maxFraction: 0.05, corpora: ['corpus', 'other'] });
    assert.equal(df.corpora, 2);
    assert.equal(df.isDropped('elsewhere'), true, 'DF 0.60 in `other`, 0 in `corpus`');
    assert.equal(df.isDropped('rare'), false, 'below the cut in both');
  });

  it('is exact at the cut: cap = floor(fraction * N) + 1 decides, so count == cap is dropped', () => {
    const df = pw.makeDfFilter([db], { maxFraction: 0.05, corpora: ['corpus'] }); // N 100 -> cap 6
    assert.equal(df.isDropped('five'), false, 'count 5 < cap 6 -> kept');
    assert.equal(df.isDropped('six'), true, 'count 6 == cap 6 -> dropped');
  });

  it('fails open: a term absent from every corpus, and a connection with no corpus, keep the term', () => {
    const df = pw.makeDfFilter([db], { maxFraction: 0.05, corpora: ['corpus'] });
    assert.equal(df.isDropped('absent-from-corpus'), false, 'count 0 is not a dropped term');
    const none = pw.makeDfFilter([null, {}, undefined]);
    assert.equal(none.corpora, 0);
    for (const t of ['fixes', 'buggy', 'anything']) assert.equal(none.isDropped(t), false);
  });

  it('is the only thing that removes a term: the default filter leaves everything TERM_RE admits', () => {
    assert.equal(pw.STOP, undefined, 'no hand-written stop list is exported');
    // TERM_RE ([a-z][a-z0-9_-]{3,}) is the only length rule; nothing else is dropped by default.
    assert.deepEqual(pw.termsOf(['fixes the parser buggy']), ['fixes', 'parser', 'buggy']);
    assert.deepEqual(pw.keyNouns('parser parser cache cache cache timeout'), ['cache', 'parser', 'timeout']);
    assert.deepEqual(pw.longestNonStop('fixes parser timeout', 2), ['timeout', 'parser']);
  });

  it('threads an injected filter through termsOf / longestNonStop / keyNouns', () => {
    const df = { corpora: 1, isDropped: (t) => t === 'fixes' || t === 'parser' };
    assert.deepEqual(pw.termsOf(['fixes the parser buggy'], df), ['buggy']);
    assert.deepEqual(pw.keyNouns('parser parser cache cache cache timeout', 3, df), ['cache', 'timeout']);
    assert.deepEqual(pw.longestNonStop('fixes parser timeout', 2, df), ['timeout']);
  });

  it('names one measured constant, and its comment carries the measurement', () => {
    // The value IS the measurement (even 12/24 = 0.500, held-out odd 12/27 = 0.444, both >= the old
    // list's 11/24 and 11/27); pinning it here means a re-tune has to re-run df-rule.js, not guess.
    assert.equal(pw.DF_MAX_FRACTION, 0.05);
    assert.deepEqual(pw.DF_CORPORA, [
      'conversation_projection_fts_v2', 'conversation_text_fts_v2', 'knowledge_fts',
    ]);
  });
});

// ── the decider ─────────────────────────────────────────────────────────────────────────────────────
describe('the D0 decider', () => {
  const hits = [{ source: 'S1', date: '2026-01-02', text: 'earlier parser-timeout fix' }];

  it('parses a strict yes/no object and rejects anything else', () => {
    assert.deepEqual(pw.parseDecision('{"prior_work":"yes","hit":1}'), { verdict: 'yes', hitIndex: 1 });
    assert.deepEqual(pw.parseDecision('noise {"prior_work":"no","hit":null} tail'), { verdict: 'no', hitIndex: null });
    for (const bad of ['', 'I think yes', '{"prior_work":"maybe"}', '{"prior_work":true}', '[1,2]', '{oops']) {
      assert.equal(pw.parseDecision(bad), null, `rejects ${JSON.stringify(bad)}`);
    }
  });

  it('buildDeciderContent numbers the hits and bounds the prompt', () => {
    const content = pw.buildDeciderContent({ prompt: 'fix parser', hits });
    assert.equal(content.includes('PROMPT:'), true);
    assert.equal(content.includes('HITS:'), true);
    assert.equal(content.includes('1. [S1] 2026-01-02 earlier parser-timeout fix'), true);
    assert.equal(pw.buildDeciderContent({ prompt: 'p', hits: [] }).includes('(none)'), true);
  });

  it('yes ⇒ verdict yes; no ⇒ verdict no — both carry no prose', async () => {
    const yes = await pw.decidePriorWork({
      prompt: 'fix parser', hits, remainingMs: null,
      complete: async () => ({ content: '{"prior_work":"yes","hit":1}' }),
    });
    assert.equal(yes.verdict, 'yes');
    assert.equal(yes.hitIndex, 1);
    const no = await pw.decidePriorWork({
      prompt: 'fix parser', hits, remainingMs: null,
      complete: async () => ({ content: '{"prior_work":"no"}' }),
    });
    assert.equal(no.verdict, 'no');
  });

  it('a throwing or unparseable provider is `error` (fail closed), never a throw', async () => {
    const threw = await pw.decidePriorWork({
      prompt: 'p', hits, remainingMs: null,
      complete: async () => { throw new Error('provider down'); },
    });
    assert.equal(threw.verdict, 'error');
    const garbage = await pw.decidePriorWork({
      prompt: 'p', hits, remainingMs: null, complete: async () => ({ content: 'not json' }),
    });
    assert.equal(garbage.verdict, 'error');
    const noSeam = await pw.decidePriorWork({ prompt: 'p', hits, remainingMs: null, complete: null });
    assert.equal(noSeam.verdict, 'error');
  });

  it('is `skipped` below the 300 ms floor and never calls the seam', async () => {
    let called = 0;
    const out = await pw.decidePriorWork({
      prompt: 'p', hits, remainingMs: 200,
      complete: async () => { called += 1; return { content: '{"prior_work":"yes"}' }; },
    });
    assert.equal(out.verdict, 'skipped');
    assert.equal(called, 0);
  });

  it('a provider that never answers times out to `error`', async () => {
    const out = await pw.decidePriorWork({
      prompt: 'p', hits, remainingMs: pw.DECIDER_MIN_MS + 150,
      complete: () => new Promise(() => {}),
    });
    assert.equal(out.verdict, 'error');
  });

  it('an already-aborted caller signal is `error`', async () => {
    const controller = new AbortController();
    controller.abort();
    const out = await pw.decidePriorWork({
      prompt: 'p', hits, remainingMs: null, signal: controller.signal,
      complete: async () => ({ content: '{"prior_work":"yes"}' }),
    });
    assert.equal(out.verdict, 'error');
  });
});

// ── the pointer line ────────────────────────────────────────────────────────────────────────────────
describe('the ONE pointer line', () => {
  it('renders `<Prior work (<date>, <label>): <clip>` and labels each source', () => {
    assert.equal(
      pw.renderPointer({ source: 'S1', date: '2026-01-02', text: '  earlier   parser fix ' }),
      'Prior work (2026-01-02, session): earlier parser fix');
    assert.equal(pw.renderPointer({ source: 'R', date: '2026-01-02', text: 'x' }).includes(', note)'), true);
    assert.equal(pw.renderPointer({ source: 'git', date: '2026-01-02', text: 'x' }).includes(', commit)'), true);
  });

  it('clips the text to 160 chars and never leaks an id or path field', () => {
    const line = pw.renderPointer({ source: 'S3', date: '2026-01-02', text: 'y'.repeat(400), id: 'c-secret' });
    assert.equal(line.length <= 'Prior work (2026-01-02, session): '.length + pw.POINTER_TEXT_MAX, true);
    assert.equal(line.includes('c-secret'), false);
  });
});

// ── the offline replay CLI: its pure parts ──────────────────────────────────────────────────────────
describe('memory-prior-work-replay — argument parsing', () => {
  it('reads every documented flag', () => {
    const opts = replay.parseArgs([
      '--ledger', '/db/task-manager.db', '--telemetry', '/db/telemetry.db', '--brain', '/db/brain.db',
      '--prompts', '/tmp/turns.jsonl', '--since', '2026-11-01T00:00:00Z', '--repo', '/repo/x',
      '--limit', '25', '--json',
    ]);
    assert.equal(opts.ledger, '/db/task-manager.db');
    assert.equal(opts.telemetry, '/db/telemetry.db');
    assert.equal(opts.brain, '/db/brain.db');
    assert.equal(opts.prompts, '/tmp/turns.jsonl');
    assert.equal(opts.since, '2026-11-01T00:00:00Z');
    assert.equal(opts.repo, '/repo/x');
    assert.equal(opts.limit, 25);
    assert.equal(opts.json, true);
    assert.equal(opts.help, false);
  });

  it('defaults: limit 50, everything else null/false; -h sets help', () => {
    const opts = replay.parseArgs([]);
    assert.equal(opts.limit, replay.DEFAULT_LIMIT);
    assert.equal(opts.limit, 50);
    for (const k of ['ledger', 'telemetry', 'brain', 'prompts', 'since', 'repo']) assert.equal(opts[k], null, `${k} defaults null`);
    const bad = replay.parseArgs(['--limit', 'nonsense', '--json']);
    assert.equal(bad.limit, replay.DEFAULT_LIMIT, 'a non-positive/non-integer limit falls back to the default');
    assert.equal(replay.parseArgs(['-h']).help, true);
  });

  it('a bare flag with no value yields null, never undefined', () => {
    const opts = replay.parseArgs(['--brain']);
    assert.equal(opts.brain, null);
  });
});

describe('memory-prior-work-replay — parseSince', () => {
  it('parses an ISO timestamp, else falls back to `days` before `now`', () => {
    assert.equal(replay.parseSince('2026-11-01T00:00:00Z'), Date.parse('2026-11-01T00:00:00Z'));
    assert.equal(replay.parseSince(null, { now: 10 * 86400000, days: 7 }), 3 * 86400000);
    assert.equal(replay.parseSince('not a date', { now: 10 * 86400000, days: 7 }), 3 * 86400000);
  });
});

describe('memory-prior-work-replay — summarize', () => {
  it('counts the four verdicts and reports both latency distributions', () => {
    const rows = [
      { verdict: 'yes', lookup_ms: 10, decider_ms: 100 },
      { verdict: 'no', lookup_ms: 20, decider_ms: 200 },
      { verdict: 'no', lookup_ms: 30, decider_ms: 300 },
      { verdict: 'error', lookup_ms: 40, decider_ms: 400 },
      { verdict: 'skipped', lookup_ms: 50, decider_ms: 500 },
    ];
    const s = replay.summarize(rows);
    assert.equal(s.total, 5);
    assert.deepEqual(s.verdicts, { yes: 1, no: 2, error: 1, skipped: 1 });
    assert.equal(s.lookup_ms.samples, 5);
    assert.equal(s.lookup_ms.p50, 30);
    assert.equal(s.lookup_ms.p95, 50);
    assert.equal(s.decider_ms.p50, 300);
    assert.equal(s.decider_ms.p95, 500);
  });

  it('an unrecognised verdict is counted under `error`; empty rows are all-null', () => {
    const s = replay.summarize([{ verdict: 'wat', lookup_ms: 1, decider_ms: 2 }]);
    assert.equal(s.verdicts.error, 1);
    assert.deepEqual(replay.summarize([]), {
      total: 0,
      verdicts: { yes: 0, no: 0, error: 0, skipped: 0 },
      lookup_ms: { p50: null, p95: null, samples: 0 },
      decider_ms: { p50: null, p95: null, samples: 0 },
    });
    assert.deepEqual(replay.summarize(undefined).total, 0);
  });

  it('formatSummary prints all four counts and both p50/p95 pairs', () => {
    const text = replay.formatSummary(replay.summarize([
      { verdict: 'yes', lookup_ms: 10, decider_ms: 100 },
      { verdict: 'error', lookup_ms: 20, decider_ms: 200 },
    ]), { title: 'T' });
    assert.equal(text.includes('yes=1 no=0 error=1 skipped=0'), true);
    assert.equal(text.includes('lookup latency:  p50=10 ms p95=20 ms (n=2)'), true);
    assert.equal(text.includes('decider latency: p50=100 ms p95=200 ms (n=2)'), true);
  });

  it('percentile is nearest-rank over an ascending array and null when empty', () => {
    assert.equal(replay.percentile([1, 2, 3, 4, 5], 50), 3);
    assert.equal(replay.percentile([1, 2, 3, 4, 5], 95), 5);
    assert.equal(replay.percentile([], 50), null);
  });
});

describe('memory-prior-work-replay — record parsing', () => {
  it('parsePromptsJsonl keeps well-formed turns and drops malformed lines', () => {
    const records = replay.parsePromptsJsonl([
      '{"prompt":"fix parser","at_ms":1700000000000,"session_id":"s1"}',
      'not json',
      '{"no_prompt":true}',
      '{"prompt":"add cache","session_id":"s2"}',
      '',
    ].join('\n'));
    assert.equal(records.length, 2);
    assert.deepEqual(records[0], { prompt: 'fix parser', at_ms: 1700000000000, session_id: 's1' });
    assert.equal(records[1].at_ms, null, 'a missing at_ms is null, never NaN');
    assert.equal(records[1].session_id, 's2');
  });

  it('observationTaskKind returns only an in-set literal', () => {
    assert.equal(replay.observationTaskKind('{"observation":{"task_kind":"bug"}}'), 'bug');
    assert.equal(replay.observationTaskKind('{"observation":{"task_kind":"feature"}}'), 'feature');
    assert.equal(replay.observationTaskKind('{"observation":{"task_kind":"other"}}'), null);
    assert.equal(replay.observationTaskKind('{"observation":{"task_kind":"BUG"}}'), null, 'the stored literal is exact');
    assert.equal(replay.observationTaskKind('{"observation":{}}'), null);
    assert.equal(replay.observationTaskKind('not json'), null);
    assert.equal(replay.observationTaskKind(null), null);
  });

  it('sqliteDateToMs reads CTM\'s `datetime(\'now\')` shape as UTC', () => {
    assert.equal(replay.sqliteDateToMs('2026-11-01 12:00:00'), Date.parse('2026-11-01T12:00:00Z'));
    assert.equal(replay.sqliteDateToMs(''), null);
    assert.equal(replay.sqliteDateToMs('garbage'), null);
  });
});

describe('memory-prior-work-replay — replay loop (injected seams, no provider)', () => {
  it('runs lookup then decide per turn and stamps both latencies', async () => {
    const seen = [];
    const rows = await replay.replay({
      records: [
        { prompt: 'fix parser', at_ms: 1000, session_id: 's1' },
        { prompt: 'add cache', at_ms: 2000, session_id: 's2' },
      ],
      lookup: async (input) => { seen.push(['lookup', input.prompt]); return { hits: [{ source: 'S1', date: 'd', text: 'x' }], ms: 7, git: { ran: false } }; },
      decide: async (input) => { seen.push(['decide', input.prompt]); return { verdict: 'yes', hitIndex: 1, ms: 42 }; },
    });
    assert.deepEqual(seen, [['lookup', 'fix parser'], ['decide', 'fix parser'], ['lookup', 'add cache'], ['decide', 'add cache']]);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].verdict, 'yes');
    assert.equal(rows[0].lookup_ms, 7);
    assert.equal(rows[0].decider_ms, 42);
    const s = replay.summarize(rows);
    assert.equal(s.verdicts.yes, 2);
    assert.equal(s.lookup_ms.p50, 7);
  });

  it('a seam that omits a verdict is counted as `error` (fail closed)', async () => {
    const rows = await replay.replay({
      records: [{ prompt: 'p', at_ms: null, session_id: null }],
      lookup: async () => ({ hits: [], ms: 1 }),
      decide: async () => ({}),
    });
    assert.equal(rows[0].verdict, 'error');
  });
});
