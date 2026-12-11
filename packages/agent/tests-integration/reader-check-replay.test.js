'use strict';

// A fixture replay with a canned reply, so each of the four planted defects
// has a stop on its span, deterministically, with no model call and no server:
// the stop shape, parseReaderResult/verifySpan, READER_INSTRUCTION and the
// comments shape are all exercised through the exported entry points.
//
// The fixture is synthetic only: an invented memo with four planted defects (one per stop kind), a
// reader description that makes the `missing` defect genuinely missing, a canned reader reply whose
// stops sit character-for-character on those defects, and a comments file with one
// comment that shares 8+ consecutive words with a stop span and one that does not. No real name, id
// or document text appears anywhere.
//
// Cases:
//   stops  the canned replay prints four stops, one per kind, each on its defect span (the
//          {kind, span, question, severity} shape, no `verified` field), and 0 < recall.rate < 1;
//   network  the --canned path makes no network call (the repo's external-network guard records zero
//          attempts, exercised in-process through the exported runReplay entry), and a child-process
//          smoke run of the CLI agrees;
//   dropped  an invented span is dropped and counted in dropped_unverified;
//   args   a missing --doc/--reader exits 2 with usage, a JSON `null` --reader exits 2 (not a
//          TypeError), and --help exits 0.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { blockExternalNetwork } = require('../tests/helpers/block-external-network');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'reader-check-replay.js');
const FIXTURES = path.join(__dirname, 'fixtures', 'reader-check');
const MEMO = path.join(FIXTURES, 'memo.txt');
const READER = path.join(FIXTURES, 'reader.json');
const COMMENTS = path.join(FIXTURES, 'comments.json');
const CANNED = path.join(FIXTURES, 'canned-reply.json');

// The four planted passages, copied character-for-character from the memo fixture. Each stop the
// canned reply names must sit exactly on one of them; one passage per stop kind.
const EXPECTED_DEFECTS = {
  unresolved: 'We reviewed the ZQ-7 rig before sign-off and found the cabling in good order.',
  no_point: 'The trial logged 3,204 checks in week one and 3,188 in week two.',
  missing: 'Whether the second region is in scope for this release remains open, and no recommendation has been given either way.',
  broken: 'In practice the pilot only ran at a single site, because the other two were never staffed.',
};

/** Whitespace normalisation: collapse runs to a single space and trim both ends. */
function normalizeWs(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

/** Run the CLI exactly as a caller would, and hand back the spawn result. */
function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

/** The one JSON object the script prints on stdout. */
function parseLine(result) {
  const lines = String(result.stdout || '').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1, `expected exactly one stdout line, got ${lines.length}: ${JSON.stringify(result.stdout)}`);
  return JSON.parse(lines[lines.length - 1]);
}

test('the canned replay puts one stop on each of the four planted defects and reports recall', () => {
  const result = runCli(['--doc', MEMO, '--reader', READER, '--canned', CANNED, '--comments', COMMENTS]);
  assert.equal(result.status, 0, `exit ${result.status}: ${result.stderr}`);

  const line = parseLine(result);
  assert.equal(line.status, 'ran');

  // Exactly the four defects, one stop per kind, each span on its defect passage.
  assert.equal(line.stops.length, 4, JSON.stringify(line.stops));
  for (const [kind, expectedSpan] of Object.entries(EXPECTED_DEFECTS)) {
    const matches = line.stops.filter((stop) => stop.kind === kind);
    assert.equal(matches.length, 1, `expected exactly one ${kind} stop, got ${matches.length}`);
    assert.equal(normalizeWs(matches[0].span), normalizeWs(expectedSpan), `${kind} span does not sit on its passage`);
    assert.ok(!('verified' in matches[0]), `${kind} stop still carries a verified field`);
  }

  // Recall over the comments file is computed and is strictly between 0 and 1.
  assert.ok(line.recall, 'recall is missing with --comments');
  assert.equal(line.recall.comments, 2);
  assert.equal(line.recall.matched, 1);
  assert.ok(line.recall.rate > 0 && line.recall.rate < 1, `rate ${line.recall.rate} is not strictly between 0 and 1`);
  assert.equal(line.recall.per_comment.length, 2);
});

test('the --canned path makes no network call (in-process runReplay, with the guard installed)', async () => {
  // Loaded inside the test so a failure reports this case rather than the whole file failing to load.
  const { runReplay } = require('../scripts/reader-check-replay');

  // runReplay is pure, so the test hands it already-parsed values: read the fixtures here.
  const doc = fs.readFileSync(MEMO, 'utf8');
  const reader = JSON.parse(fs.readFileSync(READER, 'utf8'));
  const comments = JSON.parse(fs.readFileSync(COMMENTS, 'utf8')).comments;
  const canned = fs.readFileSync(CANNED, 'utf8');

  const guard = blockExternalNetwork();
  let line;
  try {
    line = await runReplay({ doc, reader, comments, canned });
  } finally {
    guard.restore();
  }

  assert.deepEqual(guard.attempts, [], 'the --canned path made a network call');
  assert.equal(line.status, 'ran');
  assert.equal(line.stops.length, 4);
  assert.ok(line.recall && line.recall.rate > 0 && line.recall.rate < 1);
});

test('the CLI --canned smoke run exits 0 with the same four stops', () => {
  const result = runCli(['--doc', MEMO, '--reader', READER, '--canned', CANNED]);
  assert.equal(result.status, 0, `exit ${result.status}: ${result.stderr}`);

  const line = parseLine(result);
  assert.equal(line.status, 'ran');
  assert.equal(line.stops.length, 4);
  for (const kind of Object.keys(EXPECTED_DEFECTS)) {
    assert.equal(line.stops.filter((stop) => stop.kind === kind).length, 1, `missing ${kind} stop`);
  }
});

test('an invented span is dropped and counted, so one real + one invented span yields one stop', async () => {
  const { runReplay } = require('../scripts/reader-check-replay');
  const doc = fs.readFileSync(MEMO, 'utf8');
  const reader = JSON.parse(fs.readFileSync(READER, 'utf8'));
  const canned = JSON.stringify({
    stops: [
      {
        kind: 'broken',
        span: 'In practice the pilot only ran at a single site, because the other two were never staffed.',
        question: 'Which site count is correct?',
        severity: 2,
      },
      {
        kind: 'unresolved',
        span: 'This sentence does not appear in the memo at all.',
        question: 'What is this?',
        severity: 1,
      },
    ],
    answers: [],
  });

  const line = await runReplay({ doc, reader, canned });
  assert.equal(line.stops.length, 1, JSON.stringify(line.stops));
  assert.equal(line.stops[0].kind, 'broken');
  assert.equal(normalizeWs(line.stops[0].span), normalizeWs(EXPECTED_DEFECTS.broken));
  assert.equal(line.dropped_unverified, 1);
});

test('--comments is printed even when the array is empty (recall of 0, not omitted)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-replay-'));
  try {
    const emptyComments = path.join(dir, 'comments-empty.json');
    fs.writeFileSync(emptyComments, `${JSON.stringify({ comments: [] })}\n`);
    const result = runCli(['--doc', MEMO, '--reader', READER, '--canned', CANNED, '--comments', emptyComments]);
    assert.equal(result.status, 0, `exit ${result.status}: ${result.stderr}`);

    const line = parseLine(result);
    assert.ok(line.recall, 'recall is missing for an empty comments array');
    assert.equal(line.recall.comments, 0);
    assert.equal(line.recall.rate, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('args: a missing --doc or --reader exits 2 with usage, a JSON null --reader exits 2, --help exits 0', () => {
  const noDoc = runCli(['--reader', READER]);
  assert.equal(noDoc.status, 2);
  assert.match(noDoc.stderr, /Usage:/);
  assert.equal(noDoc.stdout, '');

  const noReader = runCli(['--doc', MEMO]);
  assert.equal(noReader.status, 2);
  assert.match(noReader.stderr, /Usage:/);

  // A --reader file holding JSON `null` is a clear failure, not a TypeError stack.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-replay-'));
  try {
    const nullReader = path.join(dir, 'reader-null.json');
    fs.writeFileSync(nullReader, 'null\n');
    const nullResult = runCli(['--doc', MEMO, '--reader', nullReader]);
    assert.equal(nullResult.status, 2);
    assert.match(nullResult.stderr, /Usage:/);
    assert.match(nullResult.stderr, /must be a JSON object/);
    assert.ok(!/TypeError/.test(nullResult.stderr), `expected a validation message, got: ${nullResult.stderr}`);
    assert.equal(nullResult.stdout, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
});
