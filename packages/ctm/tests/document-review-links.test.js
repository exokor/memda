'use strict';

// document-review-links.js — the single reference-parsing engine that linkifies file
// paths (and now `path:line:col` and Python tracebacks) in terminal output and
// transcripts. Scope: parsing/classification only — no routing, no hrefs.
//
// Contract pinned here:
//   * splitReference('a.js:42:10') -> { path, line, col } with col additive-only
//   * findReferences() folds both the DOC_TOKEN_RE token form and the traceback
//     `File "path", line N` form into one sorted, non-overlapping list
//   * DOC_TOKEN_RE (via findReferences) still rejects prose

const assert = require('node:assert/strict');
const test = require('node:test');

const CTMDocLinks = require('../public/js/document-review-links');
const { splitReference, findReferences } = CTMDocLinks;

// --- splitReference gains col ---------------------------------------------------

test('splitReference parses path:line:col', () => {
  assert.deepEqual(splitReference('a.js:42:10'), { raw: 'a.js:42:10', path: 'a.js', line: 42, col: 10, label: 'a.js:42:10' });
});

test('splitReference parses path:line (no col)', () => {
  assert.deepEqual(splitReference('a.js:42'), { raw: 'a.js:42', path: 'a.js', line: 42, col: null, label: 'a.js:42' });
});

test('splitReference on a bare path defaults line to 1, col to null', () => {
  assert.deepEqual(splitReference('a.js'), { raw: 'a.js', path: 'a.js', line: 1, col: null, label: 'a.js' });
});

// --- Col is additive --------------------------------------------------------------

test('for inputs with no :col, the result (minus col) is byte-identical to the pre-col shape', () => {
  const corpus = [
    'a.js', 'a.js:42', 'docs/readme.md', 'path/to/file.py:7',
    'spaced.txt:3', 'trailing.txt.', 'no-line-file.rb', 'weird:name:without:digits',
  ];
  for (const input of corpus) {
    const result = splitReference(input);
    assert.equal(result.col, null, `${input} has no :col -> col is null`);
    const { col, ...rest } = result;
    assert.deepEqual(rest, { raw: result.raw, path: result.path, line: result.line, label: result.label },
      `${input}: shape minus col is exactly {raw, path, line, label}`);
  }
});

test('splitReference(value, fallbackLine) still honors fallbackLine when there is no :line at all', () => {
  const ref = splitReference('a.js', 9);
  assert.equal(ref.line, 9);
  assert.equal(ref.col, null);
});

test('_rawReference\'s contract (`${path}:${line}`) never reads col — reproduced here since the helper is private', () => {
  const ref = splitReference('a.js:42:10');
  const rebuilt = `${ref.path}:${Math.max(1, Number(ref.line) || 1)}`;
  assert.equal(rebuilt, 'a.js:42', '_rawReference output is unchanged by the col addition');
});

// --- DOC_TOKEN_RE accepts a second :\d+, still rejects prose ----------------

test('src/app.js:42:10 is matched as a single token (path:line:col)', () => {
  const refs = findReferences('error in src/app.js:42:10 during build');
  assert.equal(refs.length, 1);
  assert.equal(refs[0].path, 'src/app.js');
  assert.equal(refs[0].line, 42);
  assert.equal(refs[0].col, 10);
});

test('"etc." is not a doc reference', () => {
  assert.deepEqual(findReferences('it works, etc.'), []);
});

test('"v1.2.3" is not a doc reference', () => {
  assert.deepEqual(findReferences('bumped to v1.2.3 today'), []);
});

test('"see file.js, line 12" — file.js is still a valid bare reference, but the trailing ", line 12" prose is not swallowed into it', () => {
  const refs = findReferences('see file.js, line 12 for details');
  assert.equal(refs.length, 1);
  assert.equal(refs[0].path, 'file.js');
  assert.equal(refs[0].line, 1, 'the "12" in prose must not be misread as the line number');
});

test('"a.js:42:10:99" never lets the third numeric group leak into a match', () => {
  const refs = findReferences('look at a.js:42:10:99 now');
  for (const r of refs) {
    assert.ok(!r.raw.includes(':99'), 'the :99 segment must never end up inside a match');
    assert.ok(!r.path.includes(':99'), 'the :99 segment must never end up inside the path');
  }
});

// --- Traceback matcher --------------------------------------------------------

test('a Python traceback line is recognized and folded into findReferences', () => {
  const text = 'Traceback (most recent call last):\n  File "workflows/run.py", line 88, in main\n    do_stuff()';
  const refs = findReferences(text);
  const hit = refs.find((r) => r.path === 'workflows/run.py');
  assert.ok(hit, 'traceback File "..." line N is detected');
  assert.equal(hit.line, 88);
  assert.equal(hit.col, null);
});

test('the traceback matcher is narrow while quoted file paths remain valid', () => {
  assert.deepEqual(findReferences('I filed a form, line for approval was empty'), []);
  const refs = findReferences('The file "notes.txt" was helpful, line by line');
  assert.equal(refs.length, 1);
  assert.equal(refs[0].path, 'notes.txt');
  assert.equal(refs[0].line, 1);
});

test('findReferences keeps results sorted with no overlaps when both matchers could fire', () => {
  const text = 'see a.js:1 then File "b.py", line 2 then c.js:3';
  const refs = findReferences(text);
  const starts = refs.map((r) => r.start);
  assert.deepEqual(starts, [...starts].sort((a, b) => a - b), 'refs are sorted by start');
  for (let i = 1; i < refs.length; i++) {
    assert.ok(refs[i].start >= refs[i - 1].end, 'no two refs overlap');
  }
  assert.deepEqual(refs.map((r) => r.path), ['a.js', 'b.py', 'c.js']);
});

// --- REVIEW ADDITION: the seam, not just the parser ------------------------------------
// The first implementation passed its own parser tests while being broken end to end:
// _makeAnchor and the xterm activate() handler both re-parsed `ref.label` via
// splitReference. For the traceback form the label is the whole phrase
// (`File "run.py", line 88`), which round-trips to path === that phrase — a dead href and
// a click that fell through to "copy a garbage path". These tests pin the composition the
// production code actually performs: hrefForReference(rawReference(ref)).

test('SEAM: a traceback ref survives the rawReference -> splitReference round-trip', () => {
  const [ref] = findReferences('  File "workflows/run.py", line 88, in main');
  assert.equal(ref.path, 'workflows/run.py');
  assert.equal(ref.line, 88);
  // The label is the display phrase and must NOT be used for addressing.
  assert.equal(ref.label, 'File "workflows/run.py", line 88');
  const canonical = CTMDocLinks.rawReference(ref);
  assert.equal(canonical, 'workflows/run.py:88');
  const reparsed = splitReference(canonical);
  assert.equal(reparsed.path, 'workflows/run.py');
  assert.equal(reparsed.line, 88);
});

test('SEAM: hashForReference(rawReference(ref)) addresses the file, not the phrase', () => {
  const [ref] = findReferences('  File "workflows/run.py", line 88, in main');
  const hash = CTMDocLinks.hashForReference(CTMDocLinks.rawReference(ref), { cwd: '/repo' });
  const params = new URLSearchParams(hash.replace(/^#review&/, ''));
  assert.equal(params.get('path'), 'workflows/run.py');
  assert.equal(params.get('line'), '88');
});

test('SEAM: rawReference preserves col so the editor deep link can consume it', () => {
  assert.equal(CTMDocLinks.rawReference(splitReference('a.js:42:10')), 'a.js:42:10');
  assert.equal(CTMDocLinks.rawReference(splitReference('a.js:42')), 'a.js:42');
  assert.equal(CTMDocLinks.rawReference(splitReference('a.js')), 'a.js:1');
});

test('SEAM: rawReference round-trips a plain token unchanged in meaning', () => {
  for (const t of ['src/app.js:42', 'a/b/c.py:1', 'x.md:7']) {
    const r = splitReference(t);
    const back = splitReference(CTMDocLinks.rawReference(r));
    assert.equal(back.path, r.path);
    assert.equal(back.line, r.line);
  }
});

test('REVIEW: the traceback matcher honours the FILE_EXT_GROUP allowlist', () => {
  // `[^"]+\.\w+` alone would linkify an unknown extension, breaking the invariant that
  // only the 43 FILE_EXT_GROUP extensions ever become links.
  assert.deepEqual(findReferences('File "notes.foo", line 3'), []);
  assert.deepEqual(findReferences('File "archive.tar", line 9'), []);
  assert.equal(findReferences('File "mod.py", line 3').length, 1);
});


test('HTML navigation has direct href parity, fragment, sessionId, and native new-tab target', () => {
  const priorWindow = global.window;
  global.window = {
    FileContextMenu: require('../public/js/file-context-menu'),
    location: { pathname: '/m/' },
  };
  try {
    const target = CTMDocLinks.navigationTargetForReference(
      'docs/report.html:12:4#summary',
      { cwd: '/repo', sessionId: 'session-1' }
    );
    assert.equal(target.kind, 'html-preview');
    assert.equal(target.target, '_blank');
    assert.equal(
      target.href,
      '/api/reviews/file-preview?project=%2Frepo&path=docs%2Freport.html&sessionId=session-1#summary'
    );
    assert.ok(!target.href.startsWith('/index.html'), 'mobile HTML href addresses the API preview directly');
    assert.equal(target.reference.col, 4);
  } finally {
    if (priorWindow === undefined) delete global.window; else global.window = priorWindow;
  }
});

test('mobile source target preserves column in its desktop fallback href', () => {
  const priorWindow = global.window;
  global.window = {
    FileContextMenu: require('../public/js/file-context-menu'),
    location: { pathname: '/m/' },
  };
  try {
    const target = CTMDocLinks.navigationTargetForReference(
      'src/app.js:12:4',
      { cwd: '/repo', sessionId: 'session-1' }
    );
    assert.equal(target.kind, 'source');
    assert.ok(target.href.startsWith('/index.html?desktop=1#review&'));
    const params = new URLSearchParams(target.href.split('#review&')[1].replace(/#L\d+$/, ''));
    assert.equal(params.get('col'), '4');
    assert.equal(params.get('session'), 'session-1');
  } finally {
    if (priorWindow === undefined) delete global.window; else global.window = priorWindow;
  }
});

test('commit verification retries after an HTTP failure instead of negative-caching it', async () => {
  const priorFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls++;
    if (calls === 1) return { ok: false, status: 503, json: async () => ({}) };
    return {
      ok: true,
      status: 200,
      json: async () => ({ commits: { abcdef1: { short: 'abcdef1', subject: 'retry worked' } } }),
    };
  };
  try {
    await assert.rejects(CTMDocLinks.verifyCommits('/retry-project', ['abcdef1']), /HTTP 503/);
    const verified = await CTMDocLinks.verifyCommits('/retry-project', ['abcdef1']);
    assert.equal(calls, 2);
    assert.equal(verified.abcdef1.subject, 'retry worked');
  } finally {
    global.fetch = priorFetch;
  }
});

test('refused (403) commit verification is cached for a 10 min denial window, no retry', async () => {
  const priorFetch = global.fetch;
  const priorNow = Date.now;
  let calls = 0;
  let now = 1_000_000;
  global.fetch = async () => {
    calls++;
    return { ok: false, status: 403, json: async () => ({}) };
  };
  Date.now = () => now;
  try {
    // First call refuses and caches the denial; resolves to {} (no ok entries).
    const first = await CTMDocLinks.verifyCommits('/p', ['abcdef1']);
    assert.deepEqual(first, {});
    assert.equal(calls, 1);

    // Twenty more calls for the same cwd (same and different shas) hit the window.
    for (let i = 0; i < 20; i++) {
      const shas = i % 2 === 0 ? ['abcdef1'] : ['fedcba9'];
      const r = await CTMDocLinks.verifyCommits('/p', shas);
      assert.deepEqual(r, {});
    }
    assert.equal(calls, 1);

    // A different cwd is not blocked by '/p'.
    await CTMDocLinks.verifyCommits('/q', ['abcdef1']);
    assert.equal(calls, 2);

    // Advancing past the TTL lets '/p' fetch again.
    now += 10 * 60_000 + 1;
    await CTMDocLinks.verifyCommits('/p', ['abcdef1']);
    assert.equal(calls, 3);
  } finally {
    global.fetch = priorFetch;
    Date.now = priorNow;
  }
});

// --- (cross-box document review): one machine per open review ---------------------

test('contextForSession carries the session machine, and "" for a hub-local or unknown session', () => {
  const priorWindow = global.window;
  global.window = {
    _ctmState: {
      sessions: new Map([
        ['box-1-session', { meta: { cwd: '/repo', machine: 'box-1' } }],
        ['hub-session', { meta: { cwd: '/repo' } }],
      ]),
    },
  };
  try {
    assert.equal(CTMDocLinks.contextForSession('box-1-session').machine, 'box-1');
    assert.equal(CTMDocLinks.contextForSession('hub-session').machine, '');
    assert.equal(CTMDocLinks.contextForSession('missing-session').machine, '');
  } finally {
    if (priorWindow === undefined) delete global.window; else global.window = priorWindow;
  }
});

test('hashForReference / hashForCommit append machine= only for a box context', () => {
  const priorWindow = global.window;
  global.window = { FileContextMenu: require('../public/js/file-context-menu') };
  try {
    const box = CTMDocLinks.hashForReference({ path: 'docs/a.md', line: 3 }, { cwd: '/repo', sessionId: 's1', machine: 'box-1' });
    assert.match(box, /[?&]machine=box-1(&|$)/);
    const hub = CTMDocLinks.hashForReference({ path: 'docs/a.md', line: 3 }, { cwd: '/repo', sessionId: 's1' });
    assert.ok(!hub.includes('machine='), hub);

    const boxCommit = CTMDocLinks.hashForCommit('abcdef1', { cwd: '/repo', machine: 'box-1' });
    assert.match(boxCommit, /[?&]machine=box-1(&|$)/);
    const hubCommit = CTMDocLinks.hashForCommit('abcdef1', { cwd: '/repo' });
    assert.ok(!hubCommit.includes('machine='), hubCommit);
  } finally {
    if (priorWindow === undefined) delete global.window; else global.window = priorWindow;
  }
});

test('verifyCommits fetches verify-commits with machine= when the context names a box', async () => {
  const priorFetch = global.fetch;
  const seen = [];
  global.fetch = async (url) => {
    seen.push(String(url));
    return { ok: true, status: 200, json: async () => ({ commits: {} }) };
  };
  try {
    await CTMDocLinks.verifyCommits('/machine-box-cwd', ['aaa1111'], 'box-1');
    assert.deepEqual(seen, ['/api/reviews/verify-commits?machine=box-1']);
    // A hub context (no machine) is byte-identical to the URL without machine=.
    await CTMDocLinks.verifyCommits('/machine-hub-cwd', ['bbb2222'], '');
    assert.equal(seen[1], '/api/reviews/verify-commits');
  } finally {
    global.fetch = priorFetch;
  }
});
