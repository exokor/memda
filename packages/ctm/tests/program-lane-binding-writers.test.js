'use strict';

// @test-inputs: ../lib/program/lane-create.js

// The lane-binding writers meta-test.
//
// The binding (`program_lanes.ctm_session_id`) has exactly ONE store writer, `programLaneRebind`, and
// only a fixed set of CALLERS may move it: `createLane` (NULL -> the session its launch produced) and
// the EM's rebind. This test is what makes a third caller impossible to add unnoticed: a new file that
// names the op fails here, so the reviewer sees the new writer in the diff instead of finding it in
// production (a duplicate start is an error, never a second child).
//
// WHICH FILES MAY NAME IT, AND HOW THE LIST MOVES:
//   - lib/program/lane-create.js   — the launch writer: the launch's CAS from NULL.
//   - lib/program/lane-rebind.js   — the EM rebind (`memda_program_adopt` with a `ticket_id`), the
//                                    second legal caller, in its own NEW module (never
//                                    lib/program/program-ops.js, which only branches to it).
//   - lib/program/lane-create-remote.js — the remote-launch writer (see ALLOWED_WRITERS below).
// An earlier change removed a writer this list used to carry: lib/program/reseat.js, whose re-seat
// was retired.
// A file that belongs on this list joins it in the SAME commit that gives it the write, never before.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// `<project>/lib`, resolved off this file (packages/ctm/tests... -> packages/ctm/lib), so
// the walk follows the checkout it runs in — the OSS export moves the project, not this file.
const LIB_DIR = path.join(__dirname, '..', 'lib');
// The store is skipped: it is where the op is DEFINED and dispatched (its PROGRAM_OPS list and OPS
// table name it), so counting it would make every legitimate writer look like a second one.
const STORE_FILE = 'storage/program-store.js';
// The op as a STRING LITERAL: what a caller writes to reach it over the store's wire (`mutate(op, …)` /
// the DB-owner action). An identifier of the same name, or prose about it, is not a caller — nothing in
// this tree may define such an identifier anyway, and the self-test below pins both directions.
const OP_LITERAL = /(['"`])programLaneRebind\1/;

/**
 * Drop JS comments, so prose about the op is never counted as a caller. The op is named in prose with a
 * markdown code-span (`` `programLaneRebind` `` — e.g. lib/program/lane-orphans.js's header), and
 * OP_LITERAL cannot tell that back-quoted span from a template-literal call, so the comment lines are
 * removed first. A real caller (`await mutate('programLaneRebind', …)`) is code, never inside a comment,
 * so this can only drop false positives: full-line `//` comments and `/* … *\/` blocks (a block's
 * continuation lines included). A code line is kept verbatim, so a caller with a trailing comment still
 * counts. (A back-quoted mention in lane-orphans.js — a READ module — is likewise dropped.)
 * @param {string} source one file's text
 * @returns {string} the text with comment-only lines removed
 */
function stripComments(source) {
  const kept = [];
  let inBlock = false;
  for (const line of source.split('\n')) {
    if (inBlock) { if (line.includes('*/')) inBlock = false; continue; }
    const trimmed = line.trimStart();
    if (trimmed.startsWith('//')) continue;
    if (trimmed.startsWith('/*')) { if (!line.includes('*/')) inBlock = true; continue; }
    kept.push(line);
  }
  return kept.join('\n');
}

// The allowed callers, as POSIX paths relative to lib/. Sorted, so the diff of a new writer is one line.
// The re-seat entry (`program/reseat.js`, the retired re-seat) was removed; `program/lane-rebind.js`
// was added in the same commit that gave it the write; `program/lane-create-remote.js` is the home's
// remote-launch writer (the same NULL -> session CAS the
// local path runs, in its own module).
const ALLOWED_WRITERS = Object.freeze([
  'program/lane-create-remote.js', 'program/lane-create.js', 'program/lane-rebind.js',
]);

/** Every `.js` file under `dir`, POSIX-relative to `dir`, in a stable (sorted) order. */
function walkLib(dir) {
  const out = [];
  const visit = (current, prefix) => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(path.join(current, entry.name), rel);
      else if (entry.isFile() && entry.name.endsWith('.js')) out.push(rel);
    }
  };
  visit(dir, '');
  return out;
}

/**
 * The lib files that name the op literal, skipping the store that defines it. Comment lines are dropped
 * first (see `stripComments`), so prose about the op is never reported as a caller.
 * @param {string[]} files lib-relative paths
 * @param {(rel:string)=>string} read how to read one (injected so the self-test never writes to the tree)
 */
function bindingWriters(files, read = (rel) => fs.readFileSync(path.join(LIB_DIR, rel), 'utf8')) {
  return files.filter((rel) => rel !== STORE_FILE && OP_LITERAL.test(stripComments(read(rel))));
}

test('self-test: the matcher sees the op as a quoted literal, and never as an identifier or prose', () => {
  // The walk is only as good as this predicate, so it is proved in both directions before it is trusted.
  for (const source of [
    "await mutate('programLaneRebind', { ticketId });",
    'await store("programLaneRebind", args);',
    'const op = `programLaneRebind`;',
  ]) assert.equal(OP_LITERAL.test(source), true, `missed the literal in: ${source}`);
  for (const source of [
    'function programLaneRebind(args) { return args; }',
    'const rebindProgramLaneRow = null;',
    '// programLaneRebind is the only writer of the binding (a comment is not a caller)',
  ]) assert.equal(OP_LITERAL.test(source), false, `false positive on: ${source}`);
});

test('self-test: the walk reports a THIRD file, and skips the store that defines the op', () => {
  const files = ['program/lane-create.js', 'program/lane-rebind.js', 'program/program-ops.js', STORE_FILE];
  const sources = {
    'program/lane-create.js': "await mutate('programLaneRebind', { ticketId, expectedCtmSessionId: null, ctmSessionId });",
    // The rebind module (the second legal caller): the walk itself must still REPORT every file that
    // names the op — the allow-list is applied only by the assertion below, never by the matcher.
    'program/lane-rebind.js': "await store('programLaneRebind', { ticketId, expectedCtmSessionId: sessionId, ctmSessionId: newSessionId });",
    // Any other file that names the op is reported too.
    'program/program-ops.js': "await mutate('programLaneRebind', { ticketId, expectedCtmSessionId, ctmSessionId });",
    [STORE_FILE]: "await db.prepare('UPDATE program_lanes SET ctm_session_id = ? WHERE ticket_id = ? AND ctm_session_id IS ?');",
  };
  const read = (rel) => sources[rel];
  assert.deepEqual(bindingWriters(files, read), ['program/lane-create.js', 'program/lane-rebind.js', 'program/program-ops.js'],
    'a third writer is reported, so a real one cannot land unnoticed');
  assert.deepEqual(bindingWriters(files, (rel) => (rel === 'program/program-ops.js' ? '// no literal here' : read(rel))),
    ['program/lane-create.js', 'program/lane-rebind.js'], 'and it stops being reported once the write is gone');
  // The store's own definition is never counted, whatever it contains.
  assert.deepEqual(bindingWriters([STORE_FILE], () => "mutate('programLaneRebind', args)"), []);
});

test('self-test: prose that names the op is not a caller, even when the comment back-quotes it', () => {
  // lib/program/lane-orphans.js names the op only in a comment (a back-quoted code-span in its header);
  // it is a READ module, never a writer, so the walk must not report it.
  const prose = [
    '// cleared the orphan\'s ticket, or a write that died between `programLaneRebind` and the member upsert',
    "/** ... moves only through `programLaneRebind`'s compare-and-swap ... */",
    "const LANE_HOLDER_SQL = 'SELECT 1 FROM program_lanes WHERE ctm_session_id = ?';",
  ].join('\n');
  assert.deepEqual(bindingWriters(['program/lane-orphans.js'], () => prose), [],
    'a comment is not a caller, even when it back-quotes the op');
  // ... and a real caller on its own line, beside such prose, is still reported.
  assert.deepEqual(bindingWriters(['program/x.js'], () => `${prose}\nawait mutate('programLaneRebind', args);`),
    ['program/x.js'], 'a caller on its own line still counts');
});

test('exactly the allowed callers name programLaneRebind in lib/ — nothing else may move a binding', () => {
  const files = walkLib(LIB_DIR);
  // A guard on the walk itself: an empty or half-read lib/ would pass the assertion below vacuously.
  assert.ok(files.length > 100, `the walk really walked lib/ (found ${files.length} .js files)`);
  assert.ok(files.includes(STORE_FILE), 'the store that defines the op is inside the walk');
  assert.deepEqual(bindingWriters(files), [...ALLOWED_WRITERS].sort(),
    'a new writer must be added to ALLOWED_WRITERS in the commit that adds the write');
});
