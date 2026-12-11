'use strict';

const test = require('node:test');
const { before, after } = test;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { main, collectReaderRows, normaliseRow, classifyRow, compareRows, parseArgs, CLASS_NAMES } = require('../bin/codex-history-fidelity-report');

const TOOL = path.join(__dirname, '..', 'bin', 'codex-history-fidelity-report.js');
let dir; let cwd; let rollout; let painted;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fidelity-report-'));
  cwd = path.join(dir, 'cwd'); fs.mkdirSync(cwd);
  rollout = path.join(dir, 'rollout.jsonl');
  const records = [
    { type: 'event_msg', payload: { type: 'user_message', message: 'hello there' } },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'hi, done' } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', command: 'ls -la', aggregated_output: 'a\nb', exit_code: 0 } } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'ImageView' } } },
  ];
  fs.writeFileSync(rollout, records.map(record => JSON.stringify(record) + '\n').join(''));
  // The reader draws: "› hello there", "• hi, done", "$ ls -la", "  ⎿ a", "    b" (plus blank rows).
  painted = path.join(dir, 'painted.json');
  fs.writeFileSync(painted, JSON.stringify({ rows: [
    { a: '\u001b[1;36m› \u001b[0mhello there   ' }, '• hi, done', '   ', '• Ran ls -la', '  └ a', '    b', '  Worked for 3s',
  ] }));
});
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

// Calls the CLI entry in-process with collecting streams; returns { status, stdout, stderr }.
function run(args) {
  let stdout = ''; let stderr = '';
  const status = main(args, { stdout: { write(text) { stdout += text; } }, stderr: { write(text) { stderr += text; } } });
  return { status, stdout, stderr };
}
const base = () => ['--painted', painted, '--rollout', rollout, '--cols', '80'];

test('normaliseRow strips CSI, folds NBSP, trims trailing space, accepts strings and { a } objects', () => {
  assert.equal(normaliseRow('\u001b[1;36m› \u001b[0mhello   '), '› hello');
  assert.equal(normaliseRow({ a: '\u001b[2m  └ \u001b[0ma b \u001b[0m' }), '  └ a b');
  assert.equal(normaliseRow('\u001b[?25l   '), '');
  assert.equal(normaliseRow({ x: 1 }), '');
});

test('classifyRow: each class matches, first match wins', () => {
  const cases = {
    'ran-header': ['• Ran ls -la', '• Failed (exit 2) cat x'],
    'called-header': ['• Called server.tool({})', '• Failed server.tool'],
    'other-header': ['• Searched the web for x', '• Explored', '• Edited a.js (+1 -1)'],
    'assistant-first': ['• All done', '• Failed without a tool'],
    prompt: ['› hello'],
    hint: ['    + 4 lines (ctrl+t to expand)', '  + Show details'],
    'out-first': ['  └ output'],
    separator: ['  Worked for 1m 2s'],
    indent4: ['    more output'],
    indent2: ['  continuation'],
    other: ['plain', '$ ls'],
  };
  for (const name of CLASS_NAMES) assert.ok(cases[name], `a case for ${name}`);
  for (const [name, rows] of Object.entries(cases)) for (const row of rows) assert.equal(classifyRow(row), name, row);
  assert.equal(classifyRow(normaliseRow('\u001b[33m• Ran ls \u001b[0m   ')), 'ran-header', 'padded and styled');
});

test('compareRows counts per class by set membership', () => {
  const result = compareRows(['› a', '› b', '• x'], ['› a', '• x', '• y']);
  assert.deepEqual(result.classes.prompt, { matched: 1, total: 2 });
  assert.deepEqual(result.classes['assistant-first'], { matched: 1, total: 1 });
  assert.equal(result.matched, 2);
  assert.equal(result.total, 3);
  assert.deepEqual(result.misses.prompt, ['› b']);
});

test('the synthetic pair gives the hand-computed numbers in both directions (json and text)', () => {
  const json = run([...base(), '--json']);
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.equal(report.reader.state, 'ready');
  assert.equal(report.reader.rows, 5);
  const side = (result) => ({ matched: result.matched, total: result.total, classes: Object.fromEntries(Object.entries(result.classes).filter(([, v]) => v.total).map(([k, v]) => [k, `${v.matched}/${v.total}`])) });
  assert.deepEqual(side(report.paintedReproduced), { matched: 3, total: 6, classes: {
    'ran-header': '0/1', 'assistant-first': '1/1', prompt: '1/1', 'out-first': '0/1', separator: '0/1', indent4: '1/1' } });
  assert.deepEqual(side(report.readerPresent), { matched: 3, total: 5, classes: {
    'assistant-first': '1/1', prompt: '1/1', indent4: '1/1', indent2: '0/1', other: '0/1' } });
  assert.deepEqual(report.silentItemTypes, { ImageView: 1 });
  assert.equal(report.paintedReproduced.misses, undefined, 'no row text without --show-misses');
  assert.doesNotMatch(json.stdout, /hello there|Worked for/);

  const text = run(base());
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /painted rows reproduced by the reader\n[\s\S]*TOTAL\s+3\/6 \(50\.0%\)/);
  assert.match(text.stdout, /reader rows present in the painted rows\n[\s\S]*TOTAL\s+3\/5 \(60\.0%\)/);
  assert.match(text.stdout, /ran-header\s+0\/1/);
  assert.match(text.stdout, /item types with no rows\n\s+ImageView\s+1\n/);
  assert.doesNotMatch(text.stdout, /hello there|Worked for/);
});

test('--show-misses prints up to n unreproduced painted rows per class', () => {
  const out = run([...base(), '--show-misses', '1']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /unreproduced ran-header:\n\s+"• Ran ls -la"/);
  assert.doesNotMatch(out.stdout, /unreproduced prompt/);
});

test('an empty rollout reports its reader state and zero matches instead of throwing', () => {
  const missing = path.join(dir, 'empty.jsonl'); fs.writeFileSync(missing, '');
  const out = run(['--painted', painted, '--rollout', missing, '--cols', '80', '--json']);
  assert.equal(out.status, 0, out.stderr);
  const report = JSON.parse(out.stdout);
  assert.equal(report.reader.state, 'empty');
  assert.equal(report.paintedReproduced.matched, 0);
});

test('no network and no file written (temp dir listing unchanged, no network or process-spawning calls in the source)', () => {
  const before = fs.readdirSync(cwd); const dirBefore = fs.readdirSync(dir).sort();
  assert.equal(run(base()).status, 0);
  assert.deepEqual(fs.readdirSync(cwd), before);
  assert.deepEqual(fs.readdirSync(dir).sort(), dirBefore);
  assert.doesNotMatch(fs.readFileSync(TOOL, 'utf8'), new RegExp(['https?', 'fetch', 'node:net', 'writeFile', 'appendFile', 'child' + '_process', 'spaw' + 'n'].join('|')));
});

test('bad arguments exit 2 with a usage line', () => {
  for (const args of [[], ['--painted', painted], ['--painted', painted, '--rollout', rollout], [...base().slice(0, -1), 'abc'],
    [...base(), '--bogus', '1'], [...base(), '--show-misses', '-1'], ['--painted', path.join(dir, 'nope.json'), '--rollout', rollout, '--cols', '80'],
    ['--painted', painted, '--rollout', path.join(dir, 'nope.jsonl'), '--cols', '80']]) {
    const out = run(args);
    assert.equal(out.status, 2, args.join(' '));
    assert.match(out.stderr, /usage: codex-history-fidelity-report\.js/);
  }
});

test('a window call that throws is reported as state threw with its code, keeping rows read so far', () => {
  const error = Object.assign(new Error('Codex record metadata exceeds limit'), { code: 'CTM_CODEX_METADATA_LIMIT' });
  const none = collectReaderRows(() => { throw error; }, { cols: 80 });
  assert.equal(none.state, 'threw');
  assert.match(none.reason, /CTM_CODEX_METADATA_LIMIT: Codex record metadata exceeds limit/);
  assert.deepEqual(none.rows, []);
  let calls = 0;
  const later = collectReaderRows(() => {
    calls += 1;
    if (calls === 2) throw error;
    return { ok: true, state: 'ready', rows: ['› a'], olderCursor: 'c', reachedStart: false };
  }, { cols: 80 });
  assert.equal(later.state, 'threw');
  assert.deepEqual(later.rows, ['› a']);
});

test('--max-rows stops paging once that many reader rows are held and reports truncatedAt', () => {
  let calls = 0;
  const windowFn = () => { calls += 1; return { ok: true, state: 'ready', rows: ['r1', 'r2', 'r3'], olderCursor: 'c', reachedStart: false }; };
  const limited = collectReaderRows(windowFn, { cols: 80, maxRows: 5 });
  assert.equal(calls, 2);
  assert.equal(limited.truncatedAt, 6);
  assert.equal(limited.rows.length, 6);
  assert.equal(limited.state, 'ready');
  const out = run([...base(), '--max-rows', '1', '--json']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).reader.truncatedAt ?? null, null, 'a one-page rollout is read whole');
});

test('--tz is parsed as minutes east of UTC and reaches the reader as tzOffsetMinutes (the report also records it)', () => {
  assert.equal(parseArgs([...base(), '--tz', '-420']).tz, -420);
  assert.equal(parseArgs([...base(), '--tz', '330']).tz, 330);
  assert.equal(parseArgs(base()).tz, 0);
  assert.equal(parseArgs([...base(), '--tz', 'abc']), null);
  const seen = [];
  collectReaderRows((options) => { seen.push(options.tzOffsetMinutes); return { ok: true, state: 'ready', rows: [], olderCursor: null, reachedStart: true }; }, { cols: 80, tzOffsetMinutes: -420 });
  collectReaderRows((options) => { seen.push(options.tzOffsetMinutes); return { ok: true, state: 'ready', rows: [], olderCursor: null, reachedStart: true }; }, { cols: 80 });
  assert.deepEqual(seen, [-420, 0]);
  // end to end: a rollout whose task_complete draws a separator shows the offset's clock in the report's reader rows
  const tzRollout = path.join(dir, 'tz-rollout.jsonl');
  fs.writeFileSync(tzRollout, [
    { type: 'session_meta', payload: { history_mode: 'paginated' } },
    { type: 'event_msg', payload: { type: 'task_complete', completed_at: Date.UTC(2024, 0, 15, 7, 38) / 1000, duration_ms: 61_000 } },
  ].map(record => JSON.stringify(record) + '\n').join(''));
  const rows = (tz) => run(['--painted', painted, '--rollout', tzRollout, '--cols', '80', '--tz', String(tz), '--json']);
  assert.equal(rows(-420).status, 0);
  assert.equal(JSON.parse(rows(-420).stdout).tzMinutes, -420);
  const shown = (tz) => JSON.parse(run(['--painted', painted, '--rollout', tzRollout, '--cols', '80', '--tz', String(tz), '--json', '--show-misses', '5']).stdout).readerPresent.misses.separator;
  assert.deepEqual(shown(-420), ['  Worked for 1m 1s • 12:38 AM']);
  assert.deepEqual(shown(330), ['  Worked for 1m 1s • 1:08 PM']);
});
