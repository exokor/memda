'use strict';

// The receive-side family note — ONE appended line when text that crossed a machine boundary
// names the OTHER build family's MCP tools.
//
// A pool can hold machines of two build families (`packages/shared/product-identity.js` PRODUCT_TOOL_PREFIX is
// this build's tool prefix; the open-source export renames it). A program/ask text is rendered by the
// SENDER, so an agent on the receiving machine reads a tool name that does not exist there. The rule
// is to rewrite NOTHING and append one note line; this test pins the detector, the note's
// exact wording, its "up to three … and N more" rule, its once-only rule, and — as importantly — the
// cases that must stay byte-identical.
//
// NEITHER BRAND IS SPELLED HERE: the own prefix comes from packages/shared/product-identity.js and the other
// family's spelling of a registered tool name from packages/shared/brand-family.js (the same helpers the module
// reads), so the same source is true after the export renames this build's literals.
//
// Run: node bin/run-test-suite.js tests/peer-family-note.test.js
//
// @test-inputs: ../lib/program/peer-family-note.js ../../shared/brand-family.js ../../shared/product-identity.js ../../installer/lib/brand.js

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');

const { appendFamilyNote, detectOtherFamilyTools, NOTE_LEAD } = require('../lib/program/peer-family-note');
const { familySpellings } = require('@memda/shared/brand-family');
const { PRODUCT_TOOL_PREFIX } = require('@memda/shared/product-identity');
const brand = require('create-memda/lib/brand');

const OWN_PREFIX = String(PRODUCT_TOOL_PREFIX);

/** The letters/digits of a brand spelling, lower-cased — "which family is this spelling made of". */
function brandKey(name) {
  return String(name).replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

/** The registered tool names, each as its pair: this build's spelling and the other family's. OWN is
 *  decided per name (the keep block holds the tools spelling verbatim in BOTH builds, so in the export
 *  the table's own `name` is the OTHER family's spelling) — exactly as the module decides it. */
const PAIRS = (brand.LEGACY && Array.isArray(brand.LEGACY.mcpToolNames) ? brand.LEGACY.mcpToolNames : [])
  .map((name) => {
    const variants = familySpellings(name);
    if (variants.length < 2) return null;
    const own = variants.find((variant) => variant.startsWith(OWN_PREFIX)) || variants[0];
    const other = variants.find((variant) => variant !== own);
    return own && other ? { own, other } : null;
  })
  .filter(Boolean);

/** The qualified form's middle part, per family (the server name is brand-spelled too). */
const SERVER_SPELLINGS = familySpellings(String((brand.LEGACY && brand.LEGACY.mcpServerName) || ''));
const OWN_SERVER = SERVER_SPELLINGS.find((spelling) => brandKey(spelling) === brandKey(OWN_PREFIX)) || SERVER_SPELLINGS[0];
const OTHER_SERVER = SERVER_SPELLINGS.find((spelling) => spelling !== OWN_SERVER);

/** The note, spelt out here so the module cannot drift from the brief's wording. */
const LEAD = 'Note added by this machine: the sender runs a different build family.';

test('the fixtures come from the brand helpers: two families, registered names and both spellings', () => {
  assert.ok(OWN_PREFIX, 'PRODUCT_TOOL_PREFIX must be a non-empty prefix');
  assert.ok(OTHER_SERVER && OTHER_SERVER !== OWN_SERVER, 'this build must know a second server family');
  assert.ok(PAIRS.length >= 4, `expected several registered tool pairs, got ${PAIRS.length}`);
  assert.equal(NOTE_LEAD, LEAD, 'the module and this test must agree on the note\'s leading sentence');
});

test('the other family\'s registered names match: plain, backticked, fenced, and the qualified form', () => {
  const pair = PAIRS[0];
  assert.deepEqual(detectOtherFamilyTools(`please call ${pair.other} now`), [pair.other]);
  assert.deepEqual(detectOtherFamilyTools(`run \`${pair.other}\` first`), [pair.other], 'inline code is looked inside');
  assert.deepEqual(detectOtherFamilyTools(`\`\`\`\n${pair.other}\n\`\`\``), [pair.other], 'a fenced block is looked inside');
  const qualified = `mcp__${OTHER_SERVER}__${pair.other}`;
  assert.deepEqual(detectOtherFamilyTools(`then ${qualified}`), [qualified]);
  assert.equal(
    appendFamilyNote(`then ${qualified}`),
    `then ${qualified}\n${LEAD} A tool it calls ${qualified} is mcp__${OWN_SERVER}__${pair.own} here.`,
  );
});

test('this build\'s OWN spelling of a registered name never matches', () => {
  for (const pair of PAIRS.slice(0, 5)) {
    assert.deepEqual(detectOtherFamilyTools(`call ${pair.own}`), [], `${pair.own} is this build's own name`);
    assert.equal(appendFamilyNote(`call ${pair.own}`), `call ${pair.own}`);
  }
});

test('look-alikes that are not registered tool names never match, and neither does a suffix-extended name', () => {
  const lookAlikes = ['memda_provider', 'memda_port', 'memda_url', 'memda_pid_mismatch'];
  for (const name of lookAlikes) {
    assert.deepEqual(detectOtherFamilyTools(`the key ${name} is set`), [], `${name} is not a registered tool`);
  }
  const pair = PAIRS[0];
  assert.deepEqual(detectOtherFamilyTools(`call ${pair.other}_v2`), [], 'a suffix-extended name is not a tool this build serves');
  assert.deepEqual(detectOtherFamilyTools(`call ${pair.other}x`), [], 'a name-character tail is not a token boundary');
});

test('a match inside a URL or a filesystem path run is refused', () => {
  const pair = PAIRS[0];
  assert.deepEqual(detectOtherFamilyTools(`docs at https://example.test/${pair.other} here`), []);
  assert.deepEqual(detectOtherFamilyTools(`see /usr/share/${pair.other}/readme`), []);
  assert.deepEqual(detectOtherFamilyTools(`see ~/${pair.other}`), []);
  // …but the same token as its own word (beside punctuation) is a real reference.
  assert.deepEqual(detectOtherFamilyTools(`(${pair.other}),`), [pair.other]);
});

test('nothing to note: the text comes back byte-identical (a non-string included)', () => {
  const plain = `no tool names here at all\n\njust prose`;
  assert.equal(appendFamilyNote(plain), plain);
  assert.equal(appendFamilyNote(''), '');
  assert.equal(appendFamilyNote(undefined), undefined);
  assert.equal(appendFamilyNote(null), null);
  // A text whose only match is in a URL is unchanged too — the detector, not just the renderer, refused it.
  assert.equal(appendFamilyNote(`see https://example.test/${PAIRS[0].other}`), `see https://example.test/${PAIRS[0].other}`);
});

test('the note: one pair, appended at the very end, and not one byte of the original changes', () => {
  const pair = PAIRS[0];
  const text = `# Lane brief\n\nRun ${pair.other} to pick the lane up.`;
  const noted = appendFamilyNote(text);
  assert.equal(noted, `${text}\n${LEAD} A tool it calls ${pair.other} is ${pair.own} here.`);
  assert.ok(noted.startsWith(text), 'the original text is a prefix of the answer, byte for byte');
});

test('the note keeps an existing trailing newline: no blank line is inserted', () => {
  const pair = PAIRS[0];
  const text = `Run ${pair.other}\n`;
  assert.equal(appendFamilyNote(text), `${text}${LEAD} A tool it calls ${pair.other} is ${pair.own} here.`);
});

test('up to three tools are named, then ", and N more"', () => {
  const pairs = PAIRS.slice(0, 4);
  assert.equal(pairs.length, 4, 'this assertion needs four distinct registered pairs');
  const text = pairs.map((pair) => pair.other).join(' ');
  const expected = `${LEAD} A tool it calls ${pairs[0].other} is ${pairs[0].own}; ${pairs[1].other} is ${pairs[1].own}; `
    + `${pairs[2].other} is ${pairs[2].own}, and 1 more here.`;
  assert.equal(appendFamilyNote(text), `${text}\n${expected}`);
  // Two matches name two, with no summary tail.
  const two = PAIRS.slice(0, 2);
  assert.equal(
    appendFamilyNote(two.map((pair) => pair.other).join(' ')),
    `${two.map((pair) => pair.other).join(' ')}\n${LEAD} A tool it calls ${two[0].other} is ${two[0].own}; ${two[1].other} is ${two[1].own} here.`,
  );
});

test('once only: a relay of a relay adds nothing on the second pass', () => {
  const pair = PAIRS[0];
  const once = appendFamilyNote(`call ${pair.other}`);
  assert.equal(appendFamilyNote(once), once, 'the note is present, so nothing is appended');
  // Even a SECOND other-family name arriving with a noted text does not add a second note.
  assert.equal(appendFamilyNote(`${once}\ncall ${PAIRS[1].other}`), `${once}\ncall ${PAIRS[1].other}`);
});

test('the detector reports each token once, in document order', () => {
  const [first, second] = PAIRS;
  assert.deepEqual(
    detectOtherFamilyTools(`${first.other} then ${second.other} then ${first.other}`),
    [first.other, second.other],
  );
});

test('the program.call answer: only prose fields take the note; a machine-read field equal to a tool name is untouched', () => {
  const { noteAnswerPayload } = require('../lib/program/tl-forward');
  const pair = PAIRS.find((p) => p.other && p.other.startsWith && !p.other.startsWith(OWN_PREFIX));
  assert.ok(pair, 'the brand table yields at least one other-family tool name');
  const payload = { ok: true, tool: pair.other, lanes: [{ id: 'lane-a', message: `run ${pair.other} next` }] };
  const noted = noteAnswerPayload(payload);
  assert.strictEqual(noted.tool, pair.other, 'a machine-read field is never touched');
  assert.ok(noted.lanes[0].message.startsWith(`run ${pair.other} next\n`), 'the original prose is unchanged');
  assert.ok(noted.lanes[0].message.includes(LEAD), 'the prose field takes the note');
  assert.strictEqual(noted.lanes[0].id, 'lane-a');
  const plain = { ok: true, lanes: [{ id: 'lane-a', message: 'nothing to note' }] };
  assert.strictEqual(noteAnswerPayload(plain), plain, 'nothing to note: the SAME object comes back');
});
