'use strict';

// Direct unit test for packages/agent/brain/memories.js.
//
// brain/memories.js is a dependency-injection factory: createMemoriesModule(deps)
// returns the memory-CRUD surface. Before this file it had fan-in 1 (brain.js) and
// was only ever exercised transitively through a real SQLite brain. Everything here
// runs against FAKE collaborators — no database, no brain.js require — so the module
// stays in the unit tier (tools/classify-test-tier.js).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const createMemoriesModule = require('../brain/memories.js');
// Hardening: the refusing quoting helper and its predicate live beside it.
const { quoteBrandLiteral, sourcePredicate, sourceSpellings } = require('../brain/current-state-memory.js');

// --- fakes -----------------------------------------------------------------

// A fake better-sqlite3 handle. `routes` maps a substring of the SQL to the
// statement stub returned for it; every prepare() is recorded so a test can
// assert WHICH query the module issued, not just that it issued one.
function makeFakeDb(routes = {}) {
  const prepared = [];
  return {
    prepared,
    inTransaction: false,
    transaction(fn) { const wrapped = () => fn(); wrapped.immediate = () => fn(); return wrapped; },
    prepare(sql) {
      prepared.push(sql);
      for (const [needle, stub] of Object.entries(routes)) {
        if (sql.includes(needle)) return stub;
      }
      throw new Error(`fake db: no route for SQL: ${sql.slice(0, 120)}`);
    },
  };
}

function makeDeps(overrides = {}) {
  const calls = {
    logWrite: [],
    emit: [],
    recordWrite: [],
    recordRead: [],
    provenance: [],
    stripNoise: [],
  };
  const deps = {
    getDb: () => overrides.db,
    getKv: () => null,
    logWrite: (...args) => calls.logWrite.push(args),
    _emitBrainEvent: (...args) => calls.emit.push(args),
    _kvShadow: {
      recordWrite: (...args) => calls.recordWrite.push(args),
      recordRead: (...args) => calls.recordRead.push(args),
    },
    _tableExists: () => true,
    _shadowPrimaryStart: () => 12345,
    _stripNoise: (text) => { calls.stripNoise.push(text); return text; },
    findEntityFuzzy: () => null,
    registerPromptArtifactProvenance: (...args) => calls.provenance.push(args),
    PROJECT_JOURNAL_OPEN_WORK_LIMIT: 25,
    ...overrides.deps,
  };
  return { deps, calls };
}

// --- tests -----------------------------------------------------------------

describe('brain/memories.js factory contract', () => {
  it('returns the documented memory-CRUD surface', () => {
    const { deps } = makeDeps();
    const mod = createMemoriesModule(deps);

    for (const name of [
      'insertMemory', 'getMemory', 'listMemories', 'searchMemories', 'updateMemory',
      'updateMemoryMetadata', 'archiveMemory', 'countMemories', 'touchMemory',
      'mirrorMemoryToShadow', 'detectRuleHostHygiene', 'resetMemoriesFtsProbe',
      'supersedeOpenCodingJournals', 'decayImportance',
    ]) {
      assert.strictEqual(typeof mod[name], 'function', `${name} should be an exported function`);
    }
    // Non-function exports the module also owns.
    assert.ok(mod._MEMORY_STOPWORDS instanceof Set);
    assert.ok(Array.isArray(mod._CODING_SESSION_MEMORY_SOURCES));
    assert.ok(mod.RULE_HOST_HYGIENE_INTENT_RE instanceof RegExp);
  });

  it('fails at construction time when the deps object is missing entirely', () => {
    // The factory destructures its dependency bag. Calling it with nothing throws
    // right here rather than handing back an object whose methods die later with a
    // deep TypeError at the first getDb() call.
    assert.throws(() => createMemoriesModule(), TypeError);
  });

  it('exposes independent per-instance FTS probe state', () => {
    const { deps } = makeDeps();
    const a = createMemoriesModule(deps);
    const b = createMemoriesModule(deps);
    assert.notStrictEqual(a.resetMemoriesFtsProbe, b.resetMemoriesFtsProbe);
  });
});

describe('brain/memories.js insertMemory argument validation', () => {
  const required = [
    ['source', {}, 'Memory requires source'],
    ['memory_type', { source: 's' }, 'Memory requires memory_type'],
    ['content', { source: 's', memory_type: 't' }, 'Memory requires content'],
    ['timestamp', { source: 's', memory_type: 't', content: 'c' }, 'Memory requires timestamp'],
  ];

  for (const [field, mem, message] of required) {
    it(`throws "${message}" when ${field} is absent`, () => {
      const { deps } = makeDeps({ db: null });
      const mod = createMemoriesModule(deps);
      assert.throws(() => mod.insertMemory(mem), { message });
    });
  }

  it('validates before it ever touches the database', () => {
    // getDb() explodes; the validation error must win, proving ordering.
    const { deps } = makeDeps();
    deps.getDb = () => { throw new Error('getDb must not be reached'); };
    const mod = createMemoriesModule(deps);
    assert.throws(() => mod.insertMemory({ source: 's' }), { message: 'Memory requires memory_type' });
  });
});

describe('brain/memories.js insertMemory dedup branch', () => {
  function scenario({ provenance }) {
    const existingRow = { id: 'existing-1', source: 'slack', content: 'hi' };
    const selectArgs = [];
    const db = makeFakeDb({
      'SELECT id FROM memories WHERE source': {
        get: (...args) => { selectArgs.push(args); return { id: 'existing-1' }; },
      },
      'SELECT * FROM memories WHERE id = ?': { get: () => existingRow },
    });
    const { deps, calls } = makeDeps({ db });
    const mod = createMemoriesModule(deps);
    const result = mod.insertMemory({
      source: 'slack',
      source_id: 'msg-42',
      memory_type: 'message',
      content: 'hello',
      timestamp: '2026-01-01T00:00:00Z',
      ...(provenance ? { provenance: { promptId: 'p1' } } : {}),
    });
    return { result, calls, selectArgs, db, existingRow };
  }

  it('returns null and never INSERTs when source+source_id already exists', () => {
    const { result, db, selectArgs } = scenario({ provenance: false });
    assert.strictEqual(result, null);
    assert.deepStrictEqual(selectArgs[0], ['slack', 'msg-42']);
    assert.ok(!db.prepared.some((sql) => sql.includes('INSERT OR IGNORE INTO memories')),
      'dedup hit must not reach the INSERT');
  });

  it('still mirrors the pre-existing row to the shadow store, non-durably', () => {
    const { calls, existingRow } = scenario({ provenance: false });
    assert.strictEqual(calls.recordWrite.length, 1);
    const [op, args, opts] = calls.recordWrite[0];
    assert.strictEqual(op, 'insertMemory');
    assert.deepStrictEqual(args, [existingRow, 'existing-1']);
    assert.strictEqual(opts.durable, false);
    assert.strictEqual(opts.primaryStart, 12345);
  });

  it('registers provenance against the EXISTING artifact id when provenance is supplied', () => {
    const { calls } = scenario({ provenance: true });
    assert.strictEqual(calls.provenance.length, 1);
    assert.deepStrictEqual(calls.provenance[0][0], {
      promptId: 'p1',
      artifactStore: 'memories',
      artifactType: 'message',
      artifactId: 'existing-1',
    });
  });

  it('does not register provenance when the caller supplied none', () => {
    const { calls } = scenario({ provenance: false });
    assert.strictEqual(calls.provenance.length, 0);
  });

  it('emits no brain event and writes no log line on a dedup hit', () => {
    const { calls } = scenario({ provenance: false });
    assert.deepStrictEqual(calls.emit, []);
    assert.deepStrictEqual(calls.logWrite, []);
  });
});

describe('brain/memories.js mirrorMemoryToShadow', () => {
  it('returns false without touching the db when id is falsy', () => {
    const { deps, calls } = makeDeps();
    deps.getDb = () => { throw new Error('getDb must not be reached'); };
    const mod = createMemoriesModule(deps);
    assert.strictEqual(mod.mirrorMemoryToShadow(''), false);
    assert.strictEqual(calls.recordWrite.length, 0);
  });

  it('returns false when the row is gone', () => {
    const db = makeFakeDb({ 'SELECT * FROM memories WHERE id = ?': { get: () => undefined } });
    const { deps, calls } = makeDeps({ db });
    const mod = createMemoriesModule(deps);
    assert.strictEqual(mod.mirrorMemoryToShadow('nope'), false);
    assert.strictEqual(calls.recordWrite.length, 0);
  });

  it('defaults to a DURABLE mirror when no opts are given', () => {
    const row = { id: 'm1' };
    const db = makeFakeDb({ 'SELECT * FROM memories WHERE id = ?': { get: () => row } });
    const { deps, calls } = makeDeps({ db });
    const mod = createMemoriesModule(deps);
    assert.strictEqual(mod.mirrorMemoryToShadow('m1'), true);
    assert.strictEqual(calls.recordWrite[0][2].durable, true);
  });
});

describe('brain/memories.js getMemory', () => {
  it('presents content_raw as the effective raw when the column is NULL', () => {
    const db = makeFakeDb({
      'SELECT * FROM memories WHERE id = ?': { get: () => ({ id: 'm1', content: 'clean', content_raw: null }) },
    });
    const { deps, calls } = makeDeps({ db });
    const mod = createMemoriesModule(deps);
    const row = mod.getMemory('m1');
    assert.strictEqual(row.content_raw, 'clean');
    assert.strictEqual(calls.recordRead[0][0], 'getMemory');
  });

  it('leaves a stored content_raw alone', () => {
    const db = makeFakeDb({
      'SELECT * FROM memories WHERE id = ?': { get: () => ({ id: 'm1', content: 'clean', content_raw: 'RAW  noise' }) },
    });
    const { deps } = makeDeps({ db });
    assert.strictEqual(createMemoriesModule(deps).getMemory('m1').content_raw, 'RAW  noise');
  });
});

describe('brain/memories.js supersedeOpenCodingJournals guards', () => {
  it('returns 0 without a db round-trip when either id is blank', () => {
    const { deps, calls } = makeDeps();
    deps.getDb = () => { throw new Error('getDb must not be reached'); };
    const mod = createMemoriesModule(deps);
    assert.strictEqual(mod.supersedeOpenCodingJournals('', 'succ'), 0);
    assert.strictEqual(mod.supersedeOpenCodingJournals('sess', '   '), 0);
    assert.strictEqual(calls.recordWrite.length, 0);
  });

  it('returns the UPDATE changes count and shadows the call', () => {
    const db = makeFakeDb({ 'UPDATE memories INDEXED BY': { run: () => ({ changes: 3 }) } });
    const { deps, calls } = makeDeps({ db });
    const mod = createMemoriesModule(deps);
    assert.strictEqual(mod.supersedeOpenCodingJournals('sess-1', 'sess-2', '2026-01-01T00:00:00Z'), 3);
    assert.strictEqual(calls.recordWrite[0][0], 'supersedeOpenCodingJournals');
    assert.deepStrictEqual(calls.recordWrite[0][1], ['sess-1', 'sess-2', '2026-01-01T00:00:00Z']);
  });
});

describe('brain/memories.js _memoryQueryTerms', () => {
  const { deps } = makeDeps();
  const { _memoryQueryTerms } = createMemoriesModule(deps);

  it('keeps high-signal terms and drops stopwords', () => {
    assert.deepStrictEqual(
      _memoryQueryTerms('what do you know about Alex Example and the launch checklist'),
      ['know', 'alex', 'example', 'launch', 'checklist'],
    );
  });

  it('falls back to the stopwords when the query is nothing but stopwords', () => {
    assert.deepStrictEqual(_memoryQueryTerms('what do you know'), ['know']);
    assert.deepStrictEqual(_memoryQueryTerms('the and or'), ['the', 'and', 'or']);
  });

  it('de-duplicates while preserving first-seen order', () => {
    assert.deepStrictEqual(_memoryQueryTerms('portkey portkey gateway portkey'), ['portkey', 'gateway']);
  });

  it('appends extraTerms (aliases/emails) after the query terms', () => {
    assert.deepStrictEqual(
      _memoryQueryTerms('gateway', ['  Alex@Example.COM ', '', null]),
      ['gateway', 'alex@example.com'],
    );
  });

  it('caps the term list at 12', () => {
    const many = Array.from({ length: 30 }, (_, i) => `term${i}`).join(' ');
    assert.strictEqual(_memoryQueryTerms(many).length, 12);
  });

  it('drops single-character tokens as noise', () => {
    assert.deepStrictEqual(_memoryQueryTerms('x portkey y'), ['portkey']);
  });

  it('returns [] for an empty query', () => {
    assert.deepStrictEqual(_memoryQueryTerms(''), []);
    assert.deepStrictEqual(_memoryQueryTerms(null), []);
  });
});

describe('brain/memories.js _memoryRecallHint', () => {
  const { deps } = makeDeps();
  const { _memoryRecallHint } = createMemoriesModule(deps);

  it('reads trigger_hint out of a JSON string', () => {
    assert.strictEqual(_memoryRecallHint('{"trigger_hint":"  deploy state  "}'), 'deploy state');
  });

  it('reads trigger_hint out of an object', () => {
    assert.strictEqual(_memoryRecallHint({ trigger_hint: 'restart' }), 'restart');
  });

  it('returns empty string for malformed JSON, null, or a hint-less payload', () => {
    assert.strictEqual(_memoryRecallHint('{not json'), '');
    assert.strictEqual(_memoryRecallHint(null), '');
    assert.strictEqual(_memoryRecallHint('{"other":1}'), '');
  });
});

describe('brain/memories.js _conversationSourceForProvider', () => {
  const { deps } = makeDeps();
  const { _conversationSourceForProvider, _CODING_SOURCE_SET } = createMemoriesModule(deps);

  it('maps each known provider to its coding-session source', () => {
    assert.strictEqual(_conversationSourceForProvider('claude'), 'claude-code-jsonl');
    assert.strictEqual(_conversationSourceForProvider('openai'), 'codex-jsonl');
    assert.strictEqual(_conversationSourceForProvider('gemini'), 'gemini-jsonl');
    assert.strictEqual(_conversationSourceForProvider('opencode'), 'opencode-jsonl');
    assert.strictEqual(_conversationSourceForProvider('memda'), 'memda-jsonl');
  });

  it('falls back to conversation-v2 for anything else', () => {
    assert.strictEqual(_conversationSourceForProvider('anthropic'), 'conversation-v2');
    assert.strictEqual(_conversationSourceForProvider(undefined), 'conversation-v2');
  });

  it('every mapped provider source is inside the coding-source set', () => {
    for (const provider of ['claude', 'openai', 'gemini', 'opencode', 'memda']) {
      assert.ok(_CODING_SOURCE_SET.has(_conversationSourceForProvider(provider)),
        `${provider} source must be recognised as a coding-session source`);
    }
    assert.ok(!_CODING_SOURCE_SET.has('conversation-v2'));
  });
});

describe('brain/memories.js rule-host hygiene', () => {
  const { deps } = makeDeps();
  const mod = createMemoriesModule(deps);
  let previous;

  before(() => {
    previous = process.env.MEMDA_RULE_HOST_HYGIENE;
    process.env.MEMDA_RULE_HOST_HYGIENE = '1';
  });

  after(() => {
    if (previous === undefined) delete process.env.MEMDA_RULE_HOST_HYGIENE;
    else process.env.MEMDA_RULE_HOST_HYGIENE = previous;
  });

  it('extracts hostnames from URLs and bare dotted names, de-duplicated', () => {
    assert.deepStrictEqual(
      mod._ruleHostExtractHosts('never access https://exampleco.example.com/path or example.com.'),
      ['exampleco.example.com', 'example.com'],
    );
  });

  it('finds no hosts in host-free prose', () => {
    assert.deepStrictEqual(mod._ruleHostExtractHosts('never access the staging box'), []);
  });

  it('redacts the full URL first so no dangling path survives', () => {
    assert.strictEqual(
      mod._ruleHostRedact('see https://evil.example.com/a/b now', ['evil.example.com']),
      'see [restricted host] now',
    );
  });

  it('detects a prohibition rule naming a host and returns redacted prose', () => {
    const out = mod.detectRuleHostHygiene({
      category: 'rule',
      subject: 'CTM dev',
      predicate: 'is denylisted for',
      object: 'https://exampleco.example.com/x',
    });
    assert.deepStrictEqual(out.hosts, ['exampleco.example.com']);
    assert.strictEqual(out.object, '[restricted host]');
    assert.strictEqual(out.predicate, 'is denylisted for');
    assert.deepStrictEqual(JSON.parse(out.metadataJson).restricted_hosts, ['exampleco.example.com']);
  });

  it('merges into existing metadata_json restricted_hosts without duplicating', () => {
    const out = mod.detectRuleHostHygiene({
      category: 'rule',
      subject: '',
      predicate: 'prohibits',
      object: 'evil.example.com',
      metadata_json: '{"restricted_hosts":["evil.example.com","old.example.org"],"keep":true}',
    });
    const meta = JSON.parse(out.metadataJson);
    assert.deepStrictEqual(meta.restricted_hosts, ['evil.example.com', 'old.example.org']);
    assert.strictEqual(meta.keep, true);
  });

  it('returns null when the row is not a rule', () => {
    assert.strictEqual(mod.detectRuleHostHygiene({
      category: 'fact', predicate: 'prohibits', object: 'evil.example.com',
    }), null);
  });

  it('returns null when there is no prohibition intent', () => {
    assert.strictEqual(mod.detectRuleHostHygiene({
      category: 'rule', predicate: 'is hosted at', object: 'evil.example.com',
    }), null);
  });

  it('returns null when a prohibition names no host', () => {
    assert.strictEqual(mod.detectRuleHostHygiene({
      category: 'rule', predicate: 'prohibits', object: 'the staging box',
    }), null);
  });

  it('is disabled by MEMDA_RULE_HOST_HYGIENE=0 and re-read per call', () => {
    process.env.MEMDA_RULE_HOST_HYGIENE = '0';
    try {
      assert.strictEqual(mod._ruleHostHygieneEnabled(), false);
      assert.strictEqual(mod.detectRuleHostHygiene({
        category: 'rule', predicate: 'prohibits', object: 'evil.example.com',
      }), null);
    } finally {
      process.env.MEMDA_RULE_HOST_HYGIENE = '1';
    }
    assert.strictEqual(mod._ruleHostHygieneEnabled(), true);
  });
});

// `timestamp` is a free-form string
// whose shape depends on the source channel (ISO from CTM, RFC-2822 from mail), so
// every insert also stores the parsed epoch-ms in `occurred_at_ms` for the
// redesign's chronology readers — NULL, never a guess, when it does not parse.
describe('brain/memories.js insertMemory occurred_at_ms', () => {
  function insert(timestamp) {
    const runArgs = [];
    const db = makeFakeDb({
      'INSERT OR IGNORE INTO memories': {
        run: (...args) => { runArgs.push(args); return { changes: 1 }; },
      },
      'SELECT * FROM memories WHERE id = ?': { get: () => ({ id: 'row-1' }) },
    });
    const { deps } = makeDeps({ db });
    const mod = createMemoriesModule(deps);
    const result = mod.insertMemory({
      source: 'slack', memory_type: 'message', content: 'hello', timestamp,
    });
    const sql = db.prepared.find((s) => s.includes('INSERT OR IGNORE INTO memories'));
    return { result, sql, bound: runArgs[0] };
  }

  it('binds occurred_at_ms as the last INSERT column', () => {
    const { result, sql, bound } = insert('2026-01-01T00:00:00Z');
    assert.ok(result && result.id, 'a fresh memory returns its id');
    assert.match(sql, /trigger_hint, occurred_at_ms\)/);
    assert.strictEqual(bound.length, 16, '16 placeholders in the INSERT');
    assert.strictEqual(bound[bound.length - 1], Date.parse('2026-01-01T00:00:00Z'));
  });

  it('parses an RFC-2822 timestamp (mail-channel shape)', () => {
    const { bound } = insert('Wed, 22 Apr 2026 10:00:00 -0700');
    assert.strictEqual(bound[bound.length - 1], Date.parse('Wed, 22 Apr 2026 10:00:00 -0700'));
  });

  it('stores NULL for an unparseable timestamp', () => {
    const { bound } = insert('yesterday-ish');
    assert.strictEqual(bound[bound.length - 1], null);
  });
});

// Hardening: the brand spelling -> SQL literal interpolation is
// rendered through ONE helper that REFUSES anything outside `^[a-z0-9-]+$`, because the spellings
// come from the brand table (packages/shared/brand-family.js) and never from a row or a request. These tests
// prove the refusal (not an escape), the acceptance of every real spelling, and both window states.
describe('brain/current-state-memory.js quoteBrandLiteral refusal', () => {
  it('renders each real brand spelling as one single-quoted SQL literal', () => {
    for (const spelling of ['memda-coding', 'memda-diary', 'memda-coding', 'memda-diary']) {
      assert.strictEqual(quoteBrandLiteral(spelling), `'${spelling}'`);
    }
  });

  // Every value here is REFUSED -- including `memda'coding`, which the OLD inline escape
  // (`replace(/'/g, "''")`) would happily have turned into a quoted literal. That one proves the
  // helper refuses rather than escapes.
  const refused = [
    "memda'coding",                       // a hostile value the old escape TOLERATED
    "memda' OR 1=1 --",                   // classic injection payload
    "memda'; DROP TABLE memories; --",
    'Memda-coding',                       // uppercase
    'memda_coding',                       // underscore
    'memda.coding',                       // dot
    'memda coding',                       // whitespace
    'memda;coding',                       // semicolon
    '/*memda*/',                          // comment marker
    "memda'--",                           // quote + SQL line comment
    'memda\ncoding',                      // newline
    'ｍemda-coding',                  // unicode homoglyph (fullwidth 'm')
    '',                                   // empty string
  ];

  for (const value of refused) {
    it(`refuses ${JSON.stringify(value)}`, () => {
      assert.throws(() => quoteBrandLiteral(value), (err) => {
        assert.strictEqual(err.constructor, Error, 'a plain Error');
        assert.match(err.message, /quoteBrandLiteral/, 'the helper is named');
        return true;
      });
    });
  }

  it('refuses a non-string of every kind', () => {
    for (const value of [null, undefined, 42, true, {}, [], () => {}]) {
      assert.throws(() => quoteBrandLiteral(value), /quoteBrandLiteral/);
    }
  });

  it('never interpolates the refused value verbatim: no raw newline reaches the message', () => {
    try {
      quoteBrandLiteral('memda\ncoding');
      assert.fail('quoteBrandLiteral must refuse a newline-carrying value');
    } catch (err) {
      assert.ok(!err.message.includes('\n'), 'the newline is JSON-escaped, not raw');
    }
  });
});

describe('brain/current-state-memory.js sourcePredicate (window CLOSED)', () => {
  let savedWindow;
  before(() => {
    savedWindow = process.env.CTM_BRAND_WINDOW;
    delete process.env.CTM_BRAND_WINDOW;
  });
  after(() => {
    if (savedWindow === undefined) delete process.env.CTM_BRAND_WINDOW;
    else process.env.CTM_BRAND_WINDOW = savedWindow;
  });

  it('collapses to the single literal and `=`', () => {
    assert.deepStrictEqual(sourceSpellings('memda-coding'), ['memda-coding']);
    assert.strictEqual(sourcePredicate('source', 'memda-coding'), "source = 'memda-coding'");
    assert.strictEqual(sourcePredicate('source', 'memda-diary'), "source = 'memda-diary'");
  });
});

describe('brain/current-state-memory.js sourcePredicate (window OPEN)', () => {
  let savedWindow;
  before(() => {
    savedWindow = process.env.CTM_BRAND_WINDOW;
    process.env.CTM_BRAND_WINDOW = '1';
  });
  after(() => {
    if (savedWindow === undefined) delete process.env.CTM_BRAND_WINDOW;
    else process.env.CTM_BRAND_WINDOW = savedWindow;
  });

  it('widens to `IN (...)` and renders every real spelling through the one helper', () => {
    const coding = sourceSpellings('memda-coding');
    const diary = sourceSpellings('memda-diary');
    // The brand table adds the peer family's spelling; the own spelling stays first.
    assert.ok(coding.length > 1, 'the window open widens the coding list');
    assert.strictEqual(coding[0], 'memda-coding');
    assert.ok(diary.length > 1, 'the window open widens the diary list');
    assert.strictEqual(diary[0], 'memda-diary');

    // EVERY real spelling is accepted by the refusing helper and renders to a correct literal.
    for (const spelling of [...coding, ...diary]) {
      assert.match(spelling, /^[a-z0-9-]+$/, 'a real spelling is a brand literal');
      assert.strictEqual(quoteBrandLiteral(spelling), `'${spelling}'`);
    }

    const codingList = coding.map((s) => quoteBrandLiteral(s)).join(', ');
    const diaryList = diary.map((s) => quoteBrandLiteral(s)).join(', ');
    assert.strictEqual(sourcePredicate('source', 'memda-coding'), `source IN (${codingList})`);
    assert.strictEqual(sourcePredicate('source', 'memda-diary'), `source IN (${diaryList})`);
    assert.ok(sourcePredicate('source', 'memda-coding').startsWith('source IN ('));
  });
});

// Follow-up: the three literals recorded as residue, two of them exclusion lists.
// A tracker records the SQL the module prepares (and the args it binds) so both directions are
// MEASURED: with the window shut the statement must be byte-identical to the literal it replaced, and
// a peer spelling must appear only while the window is open. Layout-agnostic: every expected spelling
// is read from the same reader the module uses, never restated.
const EXCLUDED_CODING_SOURCES = Object.freeze([
  'claude-code-jsonl', 'codex-jsonl', 'gemini-jsonl', 'opencode-jsonl', 'memda-jsonl',
]);

function trackDb(routes) {
  const fake = makeFakeDb(routes);
  const seen = [];
  const prepare = fake.prepare.bind(fake);
  fake.prepare = (sql) => {
    const stmt = prepare(sql);
    const record = { sql, args: null };
    seen.push(record);
    for (const method of ['get', 'all', 'run']) {
      if (typeof stmt[method] !== 'function') continue;
      const call = stmt[method].bind(stmt);
      stmt[method] = (...args) => { record.args = args; return call(...args); };
    }
    return stmt;
  };
  return { fake, seen };
}

const flat = (sql) => sql.replace(/\s+/g, ' ').trim();
const summarySql = (seen) => flat(seen.find((r) => r.sql.includes('project_memory_summary')).sql);
const exclusionArgs = (seen, needle) => seen.find((r) => r.sql.includes(needle)).args;
const notIn = (sql) => (sql.match(/NOT IN \(([^)]*)\)/) || [])[1];

describe('brain/memories.js exclusions (window CLOSED)', () => {
  let savedWindow;
  before(() => {
    savedWindow = process.env.CTM_BRAND_WINDOW;
    delete process.env.CTM_BRAND_WINDOW;
  });
  after(() => {
    if (savedWindow === undefined) delete process.env.CTM_BRAND_WINDOW;
    else process.env.CTM_BRAND_WINDOW = savedWindow;
  });

  it('getProjectMemorySummary keeps its pin and its single literal, byte for byte', () => {
    assert.deepStrictEqual(sourceSpellings('memda-consolidation'), ['memda-consolidation']);
    const { fake, seen } = trackDb({ 'FROM memories': { get: () => null } });
    createMemoriesModule(makeDeps({ db: fake }).deps).getProjectMemorySummary('/repo');
    assert.strictEqual(summarySql(seen),
      "SELECT * FROM memories INDEXED BY idx_memories_project_summary WHERE archived_at IS NULL"
      + " AND source = 'memda-consolidation' AND memory_type = 'project_memory_summary'"
      + ' AND source_channel = ? LIMIT 1');
  });

  it('the FTS leg and the LIKE leg bind the literal list, in order', () => {
    const fts = trackDb({ sqlite_master: { get: () => ({ name: 'memories_fts' }) }, 'FROM (SELECT rowid': { all: () => [] } });
    createMemoriesModule(makeDeps({ db: fts.fake }).deps)._searchMemoriesFts(['alpha'], { limit: 5 });
    assert.strictEqual(notIn(fts.seen[fts.seen.length - 1].sql), '?,?,?,?,?');
    assert.deepStrictEqual(exclusionArgs(fts.seen, 'FROM (SELECT rowid').slice(2, 7), [...EXCLUDED_CODING_SOURCES]);

    const like = trackDb({
      sqlite_master: { get: () => undefined },
      conversation_projection_fts_v2: { all: () => [] },
      'match_score FROM memories': { all: () => [] },
    });
    createMemoriesModule(makeDeps({ db: like.fake }).deps).searchMemories({ query: 'alpha', limit: 5 });
    assert.strictEqual(notIn(like.seen[like.seen.length - 1].sql), '?,?,?,?,?');
    assert.deepStrictEqual(exclusionArgs(like.seen, 'match_score FROM memories').slice(2, 7), [...EXCLUDED_CODING_SOURCES]);
  });
});

describe('brain/memories.js exclusions (window OPEN)', () => {
  let savedWindow;
  before(() => {
    savedWindow = process.env.CTM_BRAND_WINDOW;
    process.env.CTM_BRAND_WINDOW = '1';
  });
  after(() => {
    if (savedWindow === undefined) delete process.env.CTM_BRAND_WINDOW;
    else process.env.CTM_BRAND_WINDOW = savedWindow;
  });

  it('admits the peer spelling in all three sites, and drops the pin on the partial index', () => {
    const peer = (name) => sourceSpellings(name).filter((s) => s !== name);
    assert.ok(peer('memda-consolidation').length > 0, 'the window open widens the summary source');
    assert.ok(peer('memda-jsonl').length > 0, 'the window open widens the transcript source');

    const summary = trackDb({ 'FROM memories': { get: () => null } });
    createMemoriesModule(makeDeps({ db: summary.fake }).deps).getProjectMemorySummary('/repo');
    const sql = summarySql(summary.seen);
    assert.ok(!sql.includes('INDEXED BY'), 'the pin is dropped while the window is open');
    const rendered = sourceSpellings('memda-consolidation').map((s) => quoteBrandLiteral(s)).join(', ');
    assert.strictEqual(sql, `SELECT * FROM memories WHERE archived_at IS NULL AND source IN (${rendered})`
      + " AND memory_type = 'project_memory_summary' AND source_channel = ? LIMIT 1");

    const like = trackDb({
      sqlite_master: { get: () => undefined },
      conversation_projection_fts_v2: { all: () => [] },
      'match_score FROM memories': { all: () => [] },
    });
    createMemoriesModule(makeDeps({ db: like.fake }).deps).searchMemories({ query: 'alpha', limit: 5 });
    const args = exclusionArgs(like.seen, 'match_score FROM memories');
    const widened = EXCLUDED_CODING_SOURCES.flatMap((name) => sourceSpellings(name));
    assert.strictEqual(notIn(like.seen[like.seen.length - 1].sql), widened.map(() => '?').join(','));
    assert.strictEqual(args.length, 2 + widened.length + 1);
    for (const spelling of widened) assert.ok(args.includes(spelling), `binds ${spelling}`);
  });
});
