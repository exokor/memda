'use strict';

// The two read-only measurement scripts, driven through their modules (lib/writing-inventory.js,
// plus bin/writing-inventory.js for the one `knowledge` section it owns) so no child process is
// spawned and no port or live brain is touched.
//
//   A fixture brain in which every seeded row's `content` carries ZZ-MARKER-7: the inventory
//          text and --json carry the right counts and never the marker.
//   The replay's match counts, and LISTS' identity with the objects their modules export.
//   The fixture database file is byte-identical (sha256) after both functions ran.
//   Every handle this file opens is closed: the two read-only handles in after(), and each
//          fixture writer as soon as it is seeded.
//
// The fixtures are built through `tests/helpers/temp-brain-db.js` (`cloneDb`), which owns the one
// `initDb` this process is allowed: this file never requires `../brain` or a sqlite driver itself
// (both would classify it as an integration test — tools/tier-placement-lint.js), and it never calls
// `initDb` a second time, so the handle `cloneDb` hands back is the one it seeds and closes. The
// read-only handles come from the same opener the two CLIs use —
// `tests-integration/memory-usage-report.test.js` requires it the same way.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cloneDb } = require('./helpers/temp-brain-db');
const { openReadonly } = require('../bin/memory-usage-report');
const cli = require('../bin/writing-inventory');
const inventory = require('../lib/writing-inventory');
const writingCheck = require('../lib/writing-check');
const writingMetrics = require('../lib/writing-metrics');
const writingPack = require('../memory/writing-pack');
const styleReplay = require('../bin/style-list-replay');
// The structure profile, the ONE
// train/held-out split it must reuse (`splitOf`), and the ONE reported-precision round.
const writingStructure = require('../memory/writing-structure');
const { splitOf: pairSplitOf } = require('../memory/writing-pairs');
const { round: roundShare } = require('../memory/accept-support');
const { cleanExemplarText } = require('../lib/exemplar-text');

// The whole-message eval and its per-surface serve record.
// This file is ALREADY inside the closure that reaches packages/shared/github-paths.js, so these tests add
// no new test file to that hub's reach (tools/test-reach-lint.js); a fresh test file would push that
// census closer to its ceiling. The brain is the shared fixture
// (`tests/helpers/temp-brain-db.js` `cloneDb`) and the LLM is a stub — no network, no live brain.
// Every fixture text is invented. `describe`/`it`/`before`/`after` are the same node:test module.
const { describe, it, before, after } = test;
const assertStrict = require('node:assert/strict');
const {
  runMessageEval, decideMessageServe, renderMessageLayer, storeMessageServeRecord,
  readMessageServeVerdict, outputMetrics, MESSAGE_PAIRS_HEADER, MESSAGE_SERVE_KEY, MIN_HELDOUT,
} = require('../memory/writing-message-eval');
const { briefPromptSha } = require('../memory/writing-message-pairs');
// The pack's whole-message layer. The
// sentence-pair selector and its prompt identity are read here to pin the rule (message rows are never
// returned as sentence pairs), and the MCP schema module to pin the two new optional args.
const { selectPairs: selectPairsForTest, promptSha: sentencePromptSha } = require('../memory/writing-pairs');
const writingSchemas = require('../lib/mcp-writing-schemas');

const MARKER = 'ZZ-MARKER-7';
const BRAIN_FILENAME = 'brain.db';
const CTM_FILENAME = 'task-manager.db';
const STRUCTURE_MAIN_FILENAME = 'structure-main.db';
const STRUCTURE_HELDOUT_FILENAME = 'structure-heldout.db';
const LAST_RUN_KEY = 'writing-rules:last_run';

let tmpDir = null;
let brainDb = null;
let ctmDb = null;
let structureMainDb = null;
let structureHeldoutDb = null;
let brainPath = null;
let hashBefore = null;

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// The entry point the CLI itself runs: lib/writing-inventory.js with the `knowledge` section that
// only bin/writing-inventory.js holds (tests/knowledge-read-bounds.test.js keeps that query out
// of lib/, so the notes are injected rather than read there).
function brainInventory(db, dbPath) {
  return cli.collectInventory({ brainDb: db, brainPath: dbPath });
}

function insertMemory(db, row) {
  db.prepare(`INSERT INTO memories (id, source, source_channel, source_id, memory_type, direction, content, metadata, timestamp, archived_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.id, row.source || 'memda-writing', row.source_channel || null, row.source_id || null, row.memory_type,
    row.direction || 'outbound', row.content, row.metadata ? JSON.stringify(row.metadata) : null, row.timestamp,
    row.archived_at || null);
}

function insertKnowledge(db, row) {
  db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, status, first_seen, last_confirmed, metadata_json)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.id, row.category || 'preference', row.subject || 'owner', row.predicate || 'writing', row.object,
    row.status || 'active', row.first_seen || '2026-11-01T00:00:00.000Z', row.last_confirmed || '2026-11-17T00:00:00.000Z',
    JSON.stringify(row.metadata_json));
}

function seedBrain(db) {
  insertMemory(db, { id: 'ex-1', memory_type: 'writing_exemplar', source: 'memda-writing', content: `${MARKER} thank you, this is wonderful`, timestamp: '2026-11-17T10:00:00.000Z' });
  insertMemory(db, { id: 'ex-2', memory_type: 'writing_exemplar', source: 'memda-writing', content: `${MARKER} a second example kept from a draft`, timestamp: '2026-11-16T10:00:00.000Z' });

  insertMemory(db, { id: 'pair-1', memory_type: 'writing_pair', content: `${MARKER} the details, please`, timestamp: '2026-11-18T08:00:00.000Z', metadata: { register: 'message', neutral: `${MARKER} delve into the details`, origin: 'edit', split: 'train', revoked_at: null } });
  insertMemory(db, { id: 'pair-2', memory_type: 'writing_pair', content: `${MARKER} we should move quickly`, timestamp: '2026-11-18T07:00:00.000Z', metadata: { register: 'message', neutral: `${MARKER} furthermore we should leverage synergy`, origin: 'correction', split: 'heldout', revoked_at: null } });
  insertMemory(db, { id: 'pair-3', memory_type: 'writing_pair', content: `${MARKER} a document sentence`, timestamp: '2026-11-15T08:00:00.000Z', metadata: { register: 'document', neutral: `${MARKER} a synthetic document sentence`, origin: 'synthetic', split: 'train', revoked_at: null } });
  insertMemory(db, { id: 'pair-4', memory_type: 'writing_pair', content: `${MARKER} an archived pair`, timestamp: '2026-11-14T08:00:00.000Z', archived_at: '2026-11-14T09:00:00.000Z', metadata: { register: 'message', neutral: `${MARKER} an archived neutral side`, origin: 'edit', split: 'train', revoked_at: null } });

  insertMemory(db, { id: 'profile-1', memory_type: 'writing_profile', content: `${MARKER} short sentences`, timestamp: '2026-11-13T08:00:00.000Z' });
  insertMemory(db, { id: 'scorer-1', memory_type: 'writing_scorer', content: `${MARKER} weights`, timestamp: '2026-11-12T08:00:00.000Z' });

  insertMemory(db, { id: 'chat-1', memory_type: 'message_sent', source: 'slack', content: `${MARKER} we should delve into the tapestry of this work`, timestamp: '2026-11-17T12:00:00.000Z' });
  insertMemory(db, { id: 'chat-2', memory_type: 'message_sent', source: 'slack', content: `${MARKER} thank you for the thoughtful review`, timestamp: '2026-11-16T12:00:00.000Z' });
  insertMemory(db, { id: 'chat-3', memory_type: 'message_sent', source: 'slack', content: `${MARKER} let me know if you have questions`, timestamp: '2026-11-15T12:00:00.000Z' });

  insertMemory(db, { id: 'mail-1', memory_type: 'email_sent', content: `${MARKER} furthermore, the plan is ready and I am happy to adjust the wording`, timestamp: '2026-11-14T12:00:00.000Z' });
  insertMemory(db, { id: 'mail-2', memory_type: 'email_sent', content: `${MARKER} nothing to flag here`, timestamp: '2026-11-13T12:00:00.000Z' });

  // A sent text (imessage/sms): the fourth rule surface (`source IN ('imessage','sms')`).
  insertMemory(db, { id: 'text-1', memory_type: 'message_sent', source: 'imessage', content: `${MARKER} example text payload`, timestamp: '2026-11-17T18:00:00.000Z' });

  insertKnowledge(db, { id: 'note-1', object: `${MARKER} a stated chat rule`, status: 'active', last_confirmed: '2026-11-17T00:00:00.000Z', metadata_json: { agent_memory: { type: 'writing', applies_to: { surface: 'chat' }, origin: 'stated', scope_verified: true } } });
  insertKnowledge(db, { id: 'note-2', object: `${MARKER} a summarized email rule`, status: 'disputed', last_confirmed: '2026-11-16T00:00:00.000Z', metadata_json: { agent_memory: { type: 'writing', applies_to: { surface: 'email' }, origin: 'summarized', scope_verified: true } } });
  insertKnowledge(db, { id: 'note-3', object: `${MARKER} not a writing note`, status: 'active', metadata_json: { agent_memory: { type: 'preference', scope_verified: true } } });

  db.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)').run(LAST_RUN_KEY, JSON.stringify({ surface: 'chat', rows_read: 12, operations: { add: 1 } }));
}

function createCtmFixture(db) {
  db.exec(`CREATE TABLE turn_routes (
      session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, label TEXT, v1_family TEXT,
      tools_json TEXT NOT NULL DEFAULT '{}', sink_calls INTEGER NOT NULL DEFAULT 0,
      sink_denied INTEGER NOT NULL DEFAULT 0, check_calls INTEGER NOT NULL DEFAULT 0,
      sink_surface TEXT, deny_reasons_json TEXT,
      PRIMARY KEY (session_id, prompt_id))`);
  const insert = db.prepare(`INSERT INTO turn_routes
      (session_id, prompt_id, label, v1_family, tools_json, sink_calls, sink_denied, check_calls, sink_surface, deny_reasons_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insert.run('s1', 'p1', 'owner_prose', 'owner_prose', '{"memda_writing_check":1}', 1, 0, 1, 'slack', '{}');
  insert.run('s1', 'p2', 'owner_prose', null, '{}', 0, 1, 0, 'email', '{"check_missing":1}');
  insert.run('s2', 'p3', 'question', null, '{}', 0, 0, 2, null, '{"surface_mismatch":2,"check_missing":1}');
}

// ─── fixtures: the structure profile ─────────────────────────────────────
//
// Every fixture is fake text: no real name, message, address or id appears here. The profile is a pure
// function of the owner's TRAIN-split cleaned whole messages, so the fixtures pin the EXACT
// `structureFeatures` counts, the Wilson form rule (a closer in 40 of 60 served, in 2 of 60 refused),
// the 20-item floor, and train-only selection.

const STRUCTURE_WORDS = Object.freeze([
  'alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet',
  'kilo', 'lima', 'mike', 'november', 'oscar', 'papa', 'quebec', 'romeo', 'sierra', 'tango',
]);
const STRUCTURE_CLOSER = 'Example closer';

/** One long line (~22 prose words): never a "short" (<= 5 word) line, and always above the exemplar floor. */
function structureLine(seed) {
  return `The ${STRUCTURE_WORDS[seed % STRUCTURE_WORDS.length]} paragraph keeps a plain long line with`
    + ' enough ordinary words to read as a real block of simple prose today';
}

/** One paragraph of >= 150 words: long by the WORD rule, never by the paragraph-count rule. */
function structureLongBlock(seed) {
  return Array.from({ length: 9 }, (_, k) => `The ${STRUCTURE_WORDS[(seed + k) % STRUCTURE_WORDS.length]}`
    + ' block covers the beds the herbs the seeds and the garden notes in careful detail').join(' ');
}

/** One paragraph of ~22 prose words whose last line is long, so it contributes no closing form. */
function structureShortBlock(seed) {
  return `The ${STRUCTURE_WORDS[seed % STRUCTURE_WORDS.length]} note records a short remark about the beds`
    + ' and the planting days for the month so it reads as prose';
}

/** The 60 EMAIL items: 40 carry the short closer, 12 are long by words, 8 are neither. */
function structureEmailItems() {
  const items = [];
  for (let i = 0; i < 40; i += 1) items.push([structureLine(i), structureLine(i + 7), STRUCTURE_CLOSER].join('\n\n'));
  for (let i = 0; i < 12; i += 1) items.push(structureLongBlock(i));
  for (let i = 0; i < 8; i += 1) items.push(structureShortBlock(i));
  return items;
}

/**
 * One CHAT item: a long opening line, one bullet line and one ATX heading (`list_share` /
 * `heading_share`), and a last line that is the short closer only when `closer` is true.
 */
function structureChatItem(seed, closer) {
  return [structureLine(seed), '- one listed line', '## A heading line', closer ? STRUCTURE_CLOSER : structureLine(seed + 500)].join('\n\n');
}

/**
 * The 60 CHAT items: only 2 carry the short closer (the Wilson refusal case).
 */
function structureChatItems() {
  return Array.from({ length: 60 }, (_, i) => structureChatItem(i + 40, i < 2));
}

// The owner's own Slack self-DM: instruction, not voice (the candidateUnits skip). The alias row
// resolves it only while SLACK_OWNER_USER_ID names this fake owner id. The text is chosen to be
// DISTINCT from the 60 chat items and on the TRAIN side, so the skip test can never be vacuous.
const STRUCTURE_SELF_DM_CHANNEL = 'C-SELF-DM';
const STRUCTURE_SELF_DM_OWNER = 'U-SELF-DM-OWNER';

function structureSelfDmText() {
  const taken = new Set(structureChatItems());
  for (let n = 0; n < 200; n += 1) {
    const text = [
      `The ${STRUCTURE_WORDS[n % STRUCTURE_WORDS.length]} self note keeps a plain long line with enough ordinary words to read as a real block of simple prose today`,
      '- one listed line',
      '## A heading line',
      `The ${STRUCTURE_WORDS[(n + 5) % STRUCTURE_WORDS.length]} round off line stays well above the short form bound here for the profile`,
    ].join('\n\n');
    if (!taken.has(text) && pairSplitOf(text) === 'train') return text;
  }
  throw new Error('structure fixture: no distinct train-split self-DM text found');
}
const STRUCTURE_SELF_DM_TEXT = structureSelfDmText();

/** The 10 TEXT items: below the 20-item floor, so the profile is null. */
function structureTextItems() {
  return Array.from({ length: 10 }, (_, i) => structureLine(i + 800));
}

/** One plain long line (>= 20 prose words) on the TRAIN side, so a noise row is really counted when its
 * gate is off -- the surface predicate, the split, and the exemplar floor must all pass it. */
function structureTrainLine(label) {
  for (let n = 0; n < 200; n += 1) {
    const text = `The ${STRUCTURE_WORDS[n % STRUCTURE_WORDS.length]} ${label} note carries a plain long line`
      + ' with enough ordinary words to read as real prose today for the profile';
    if (pairSplitOf(text) === 'train') return text;
  }
  throw new Error(`structure fixture: no train-split ${label} line found`);
}
const STRUCTURE_INSTRUCTION_TEXT = structureTrainLine('instruction');
const STRUCTURE_AI_TEXT = structureTrainLine('assisted');

/** A below-the-floor line on the TRAIN side (the exemplar gate, not the split, must drop it). */
function structureTooShortText() {
  for (let n = 0; n < 200; n += 1) {
    const text = `short ${STRUCTURE_WORDS[n % STRUCTURE_WORDS.length]} note`;
    if (pairSplitOf(text) === 'train') return text;
  }
  throw new Error('structure fixture: no train-split short line found');
}
const STRUCTURE_TOO_SHORT_TEXT = structureTooShortText();

/** `count` keys of text every one of which `splitOf` puts in the HELD-OUT split. */
function structureHeldoutExtras(count) {
  const extras = [];
  for (let i = 0; extras.length < count && i < 2000; i += 1) {
    const text = [structureLine(i + 2000), structureLine(i + 2007)].join('\n\n');
    if (pairSplitOf(text) === 'heldout') extras.push(text);
  }
  return extras;
}

function seedStructureMain(db) {
  let index = 0;
  const stamp = () => `2026-11-${String(10 + (index % 18)).padStart(2, '0')}T0${index % 10}:00:00.000Z`;
  for (const content of structureEmailItems()) {
    insertMemory(db, { id: `s-email-${index}`, memory_type: 'email_sent', content, timestamp: stamp() });
    index += 1;
  }
  for (const content of structureChatItems()) {
    insertMemory(db, { id: `s-chat-${index}`, memory_type: 'message_sent', source: 'slack', content, timestamp: stamp() });
    index += 1;
  }
  // The owner's own Slack self-DM -- a chat-surface row that only the alias lookup can exclude.
  insertMemory(db, {
    id: 's-chat-selfdm', memory_type: 'message_sent', source: 'slack', source_channel: STRUCTURE_SELF_DM_CHANNEL,
    content: STRUCTURE_SELF_DM_TEXT, timestamp: stamp(),
  });
  db.prepare('INSERT INTO slack_conversation_aliases (user_id, channel_id) VALUES (?, ?)')
    .run(STRUCTURE_SELF_DM_OWNER, STRUCTURE_SELF_DM_CHANNEL);
  for (const content of structureTextItems()) {
    insertMemory(db, { id: `s-text-${index}`, memory_type: 'message_sent', source: 'imessage', content, timestamp: stamp() });
    index += 1;
  }
  // Noise on the chat surface: rows that match the surface predicate but must be dropped by the same
  // per-row gates `candidateUnits` applies (owner instruction, ai_assisted, the exemplar floor). Every
  // noise text is on the TRAIN side, so a missing gate really does move `n`.
  insertMemory(db, { id: 'noise-chat-instr', memory_type: 'message_sent', source: 'memda-chat', content: STRUCTURE_INSTRUCTION_TEXT, timestamp: '2026-11-09T00:00:00.000Z' });
  insertMemory(db, { id: 'noise-chat-ai', memory_type: 'message_sent', source: 'slack', content: STRUCTURE_AI_TEXT, metadata: { ai_assisted: true }, timestamp: '2026-11-09T00:00:00.000Z' });
  insertMemory(db, { id: 'noise-chat-short', memory_type: 'message_sent', source: 'slack', content: STRUCTURE_TOO_SHORT_TEXT, timestamp: '2026-11-09T00:00:00.000Z' });
}

function seedStructureHeldout(db) {
  let index = 0;
  for (const content of structureEmailItems()) {
    insertMemory(db, { id: `h-email-${index}`, memory_type: 'email_sent', content, timestamp: '2026-11-10T00:00:00.000Z' });
    index += 1;
  }
  for (const content of structureHeldoutExtras(6)) {
    insertMemory(db, { id: `h-extra-${index}`, memory_type: 'email_sent', content, timestamp: '2026-11-10T00:00:00.000Z' });
    index += 1;
  }
}

test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'writing-inventory-'));

  // The CTM fixture first: `cloneDb` opens it, each later clone closes the one before it (the helper's
  // contract is one `initDb` per process), so every writer is settled before either is hashed.
  const ctmHandle = cloneDb(tmpDir, { name: CTM_FILENAME });
  createCtmFixture(ctmHandle);

  const structureMain = cloneDb(tmpDir, { name: STRUCTURE_MAIN_FILENAME });
  seedStructureMain(structureMain);

  const structureHeldout = cloneDb(tmpDir, { name: STRUCTURE_HELDOUT_FILENAME });
  seedStructureHeldout(structureHeldout);

  const brainHandle = cloneDb(tmpDir, { name: BRAIN_FILENAME });
  seedBrain(brainHandle);
  brainHandle.close();

  brainPath = path.join(tmpDir, BRAIN_FILENAME);
  brainDb = openReadonly(brainPath);
  ctmDb = openReadonly(path.join(tmpDir, CTM_FILENAME));
  structureMainDb = openReadonly(path.join(tmpDir, STRUCTURE_MAIN_FILENAME));
  structureHeldoutDb = openReadonly(path.join(tmpDir, STRUCTURE_HELDOUT_FILENAME));
  hashBefore = sha256(brainPath);
});

test.after(() => {
  if (brainDb) brainDb.close();
  if (ctmDb) ctmDb.close();
  if (structureMainDb) structureMainDb.close();
  if (structureHeldoutDb) structureHeldoutDb.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('inventory reports every store with counts and never any row text', () => {
  const result = brainInventory(brainDb, brainPath);
  const text = inventory.renderInventoryText(result);
  const json = JSON.stringify(result, null, 2);

  assert.ok(!text.includes(MARKER), 'the text output must not carry row text');
  assert.ok(!json.includes(MARKER), 'the JSON output must not carry row text');

  const memories = result.brain.memories;
  assert.equal(memories.writing_exemplar.rows, 2);
  assert.equal(memories.writing_exemplar.live, 2);
  assert.equal(memories.writing_exemplar.newest, '2026-11-17T10:00:00.000Z');
  assert.equal(memories.writing_rule.rows, 0);
  assert.equal(memories.writing_rule.newest, null);
  assert.equal(memories.writing_pair.rows, 4);
  assert.equal(memories.writing_pair.live, 3);
  assert.deepEqual(memories.writing_pair.register, { message: 3, document: 1 });
  assert.deepEqual(memories.writing_pair.split, { train: 3, heldout: 1 });
  assert.equal(memories.writing_profile.rows, 1);
  assert.equal(memories.writing_scorer.rows, 1);

  assert.equal(result.brain.writing_notes.rows, 2);
  assert.equal(result.brain.writing_notes.live, 1);
  assert.deepEqual(result.brain.writing_notes.surface, { chat: 1, email: 1 });
  assert.deepEqual(result.brain.writing_notes.origin, { stated: 1, summarized: 1 });
  assert.deepEqual(result.brain.writing_notes.status, { active: 1, disputed: 1 });

  assert.equal(result.brain.owner_sent.chat.rows, 3);
  assert.equal(result.brain.owner_sent.email.rows, 2);
  assert.equal(result.brain.owner_sent.text.rows, 1, 'the owner\'s own texts are counted');
  assert.equal(result.brain.owner_sent.text.newest, '2026-11-17T18:00:00.000Z');
  assert.equal(result.brain.owner_sent.document.rows, 0);
  assert.equal(result.brain.owner_sent.document.newest, null);
  assert.equal(JSON.parse(result.brain.last_run).rows_read, 12);

  assert.match(text, /^brain /m);
  assert.match(text, /memories writing_pair\s+rows=4 live=3/);
  assert.match(text, /kv writing-rules:last_run\s+value=\{"surface":"chat"/);
});

test('inventory reports the turn-route ledger, and degrades to - without the table', () => {
  const ctm = inventory.collectCtmInventory(ctmDb, { path: 'ctm' });
  assert.deepEqual(ctm.by_label, { owner_prose: 2, question: 1 });
  assert.equal(ctm.both_halves, 1);
  assert.equal(ctm.sink_calls, 1);
  assert.equal(ctm.sink_denied, 1);
  assert.equal(ctm.check_calls, 3);
  assert.deepEqual(ctm.sink_surface, { slack: 1, email: 1, '-': 1 });
  assert.deepEqual(ctm.deny_reasons, { check_missing: 2, surface_mismatch: 2 });

  const text = inventory.renderInventoryText({ ...brainInventory(brainDb, brainPath), ctm });
  assert.ok(!text.includes(MARKER));
  assert.match(text, /turn_routes both-halves\s+rows=1/);

  // a database with no turn_routes table (the brain fixture) degrades to `-`, never an error
  const missing = inventory.collectCtmInventory(brainDb, { path: 'brain' });
  assert.equal(missing.available, false);
  assert.equal(missing.by_label, null);
  const missingText = inventory.renderInventoryText({ ...brainInventory(brainDb, brainPath), ctm: missing });
  assert.match(missingText, /turn_routes by label\s+counts=-/);
});

test('replay matches the seeded lists over the four populations', () => {
  const replay = inventory.replayLists(brainDb, { lists: styleReplay.LISTS, limit: 2000 });

  const ai = replay.lists.AI_ISMS;
  assert.equal(ai.kind, 'phrases');
  assert.equal(ai.entries, writingCheck.AI_ISMS.length);
  assert.equal(ai.populations.owner_chat.matched, 1);
  assert.equal(ai.populations.owner_chat.total, 3);
  assert.equal(ai.populations.owner_email.matched, 1);
  assert.equal(ai.populations.owner_email.total, 2);
  assert.equal(ai.populations.edit_pair_agent_side.matched, 2);
  assert.equal(ai.populations.edit_pair_agent_side.total, 3);
  assert.equal(ai.populations.writing_exemplar.matched, 0);
  assert.equal(ai.populations.writing_exemplar.total, 2);

  const chatter = replay.lists.CHATTER_RE;
  assert.equal(chatter.populations.owner_chat.matched, 1);
  assert.equal(chatter.populations.owner_email.matched, 1);

  // AI_ISM_PATTERNS is the exported carrier of the private NOT_ONLY_PATTERN (its last entry).
  const patterns = replay.lists.AI_ISM_PATTERNS;
  assert.equal(patterns.kind, 'patterns');
  assert.equal(patterns.entries, writingCheck.AI_ISMS.length + 1);

  const text = inventory.renderReplayText(replay);
  assert.ok(!text.includes(MARKER), 'the replay output must not carry row text');
  assert.match(text, /AI_ISMS entries=\d+ kind=phrases/);
});

test('the replay lists ARE the objects their modules export (a re-typed list fails)', () => {
  assert.strictEqual(styleReplay.LISTS.AI_ISMS, writingCheck.AI_ISMS);
  assert.strictEqual(styleReplay.LISTS.CHATTER_RE, writingCheck.CHATTER_RE);
  assert.strictEqual(styleReplay.LISTS.AI_ISM_PATTERNS, writingCheck.AI_ISM_PATTERNS);
  assert.strictEqual(styleReplay.LISTS.APPENDIX_RULE_RE, writingCheck.APPENDIX_RULE_RE);
  assert.strictEqual(styleReplay.LISTS.WARM_WORDS, writingMetrics.WARM_WORDS);
  assert.strictEqual(styleReplay.LISTS.WARM_EMOJI, writingMetrics.WARM_EMOJI);
  assert.strictEqual(styleReplay.LISTS.GENRE_KEYWORDS, writingPack.GENRE_KEYWORDS);
  // every key in LISTS is one of those objects -- nothing re-typed alongside them
  const shared = new Set([writingCheck, writingMetrics, writingPack].flatMap((mod) => Object.values(mod)));
  for (const [name, value] of Object.entries(styleReplay.LISTS)) {
    assert.ok(shared.has(value), `${name} must be the exported object itself`);
  }
});

test('the fixture database file is byte-identical after both functions ran', () => {
  assert.equal(sha256(brainPath), hashBefore);
});

// ─── the structure profile ────────────────────────────────────────────────────

test('structureFeatures counts exact words, paragraphs, lists, headings and first/last line', () => {
  // (1) a CRLF three-paragraph text: 8 words, 3 blocks, no list, no heading
  assert.deepEqual(writingStructure.structureFeatures('alpha beta gamma\r\n\r\ndelta epsilon\r\n\r\nzeta eta theta\r\n'), {
    words: 8, paragraphs: 3, list_lines: 0, heading_lines: 0,
    first_line: 'alpha beta gamma', last_line: 'zeta eta theta',
  });

  // (2) a `## ` ATX heading, two `- ` list lines and one `1) ` numbered line
  assert.deepEqual(writingStructure.structureFeatures('## Plan\n\nfirst body line\n\n- item one\n- item two\n1) third item\n\nclosing line here\n'), {
    words: 17, paragraphs: 4, list_lines: 3, heading_lines: 1,
    first_line: '## Plan', last_line: 'closing line here',
  });

  // (3) a single line: one paragraph, first line === last line
  assert.deepEqual(writingStructure.structureFeatures('just one short line'), {
    words: 4, paragraphs: 1, list_lines: 0, heading_lines: 0,
    first_line: 'just one short line', last_line: 'just one short line',
  });
});

test('structureFeatures normalizes CRLF, skips blank blocks, and only counts real ATX/list markers', () => {
  // CRLF and lone CR both normalize; a run of blank/whitespace-only lines is ONE separator
  const crlf = writingStructure.structureFeatures('one line here\r\n\r\n\r\n  \r\ntwo lines here\r');
  assert.deepEqual(crlf, {
    words: 6, paragraphs: 2, list_lines: 0, heading_lines: 0,
    first_line: 'one line here', last_line: 'two lines here',
  });
  // `*` bullet and a `2.` numbered line, indented; `#NoSpace` and `####### ` are NOT headings
  const mixed = writingStructure.structureFeatures('  * star item\n  2. numbered item\n#NoSpace\n####### seven hashes\n## Real heading\n');
  assert.equal(mixed.list_lines, 2, 'a `*` bullet and a `2.` line count; `-x` and `#NoSpace` do not');
  assert.equal(mixed.heading_lines, 1, 'only `## ` is an ATX heading');
  assert.equal(mixed.first_line, '* star item');
  assert.equal(mixed.last_line, '## Real heading');
  // empty / non-string / whitespace-only input has zero features and empty first/last lines
  const empty = { words: 0, paragraphs: 0, list_lines: 0, heading_lines: 0, first_line: '', last_line: '' };
  assert.deepEqual(writingStructure.structureFeatures(''), empty);
  assert.deepEqual(writingStructure.structureFeatures('   \n\n  \t \n'), empty);
  assert.deepEqual(writingStructure.structureFeatures(null), empty);
  assert.deepEqual(writingStructure.structureFeatures(undefined), empty);
});

test('structureProfile serves exactly the owner closing form seen in 40 of 60 items', () => {
  const items = structureEmailItems();
  assert.ok(items.every((text) => cleanExemplarText(text) === text), 'the fixture text is already clean, so seeded bytes are the profile input');
  const train = items.filter((text) => pairSplitOf(text) === 'train');
  assert.ok(train.length >= writingStructure.STRUCTURE_MIN_ITEMS, `fixture must clear the floor (train=${train.length})`);

  const profile = writingStructure.structureProfile({ surface: 'email', brainDb: structureMainDb });

  assert.equal(profile.n, train.length, 'n is the TRAIN-split item count');
  assert.equal(profile.closer.forms.length, 1, 'exactly one closing form clears the Wilson bound');
  assert.equal(profile.closer.forms[0].text, STRUCTURE_CLOSER.toLowerCase(), 'the form is the fixture closer in its normalized spelling');
  const trainClosers = train.filter((text) => text.endsWith(STRUCTURE_CLOSER)).length;
  assert.equal(profile.closer.forms[0].share, roundShare(trainClosers / train.length));
  assert.ok(profile.closer.share_short > 0.5, `the short closing line dominates (${profile.closer.share_short})`);
  assert.deepEqual(profile.opener.forms, [], 'every opening line is long, so no opening form is served');
  assert.equal(profile.opener.share_short, 0);

  assert.equal(profile.list_share, 0);
  assert.equal(profile.heading_share, 0);
  assert.equal(profile.paragraphs.p90, 3);
  assert.equal(profile.paragraphs.p10, 1);
  assert.ok(profile.words.p90 >= 150, 'a long-by-words item sets the top decile');
  assert.ok(profile.long_share > 0 && profile.long_share < 1, `some items are short (${profile.long_share})`);
  // the oracle uses the LITERAL numbers, not the module's own constants, so changing either
  // constant in the module is caught here rather than agreeing with itself
  const trainLong = train.filter((text) => {
    const f = writingStructure.structureFeatures(text);
    return f.paragraphs >= 3 || f.words >= 150;
  }).length;
  assert.equal(profile.long_share, roundShare(trainLong / train.length));
});

test('structureProfile refuses a closing form seen in only 2 of 60 items, and drops non-owner rows', () => {
  const priorOwner = process.env.SLACK_OWNER_USER_ID;
  try {
    // with no owner id the self-DM alias is unresolved, so that row is one MORE item -- the point of
    // this test is the other filters (owner instruction, ai_assisted, the exemplar floor).
    delete process.env.SLACK_OWNER_USER_ID;
    const chat = [...structureChatItems(), STRUCTURE_SELF_DM_TEXT];
    const train = chat.filter((text) => pairSplitOf(text) === 'train');

    const profile = writingStructure.structureProfile({ surface: 'chat', brainDb: structureMainDb });

    // the `memda-chat`, `ai_assisted` and too-short rows on this surface contribute nothing
    assert.equal(profile.n, train.length, 'only owner, non-ai-assisted, above-floor rows are items');
    assert.deepEqual(profile.closer.forms, [], '2 of 60 is below the Wilson 95% lower bound');
    assert.equal(profile.closer.share_short, roundShare(train.filter((text) => text.endsWith(STRUCTURE_CLOSER)).length / train.length));
    // every chat item carries one bullet line and one ATX heading
    assert.equal(profile.list_share, 1);
    assert.equal(profile.heading_share, 1);
  } finally {
    if (priorOwner === undefined) delete process.env.SLACK_OWNER_USER_ID;
    else process.env.SLACK_OWNER_USER_ID = priorOwner;
  }
});

test('structureProfile skips the owner\'s own Slack self-DM (the candidateUnits rule)', () => {
  const priorOwner = process.env.SLACK_OWNER_USER_ID;
  try {
    const chat = structureChatItems();
    const trainOnly = chat.filter((text) => pairSplitOf(text) === 'train').length;
    const selfDmIsTrain = pairSplitOf(STRUCTURE_SELF_DM_TEXT) === 'train' ? 1 : 0;

    process.env.SLACK_OWNER_USER_ID = STRUCTURE_SELF_DM_OWNER;
    const withoutSelfDm = writingStructure.structureProfile({ surface: 'chat', brainDb: structureMainDb });

    assert.equal(withoutSelfDm.n, trainOnly, 'the self-DM row resolves to a channel and is skipped');

    delete process.env.SLACK_OWNER_USER_ID;
    const withSelfDm = writingStructure.structureProfile({ surface: 'chat', brainDb: structureMainDb });
    assert.equal(withSelfDm.n - withoutSelfDm.n, selfDmIsTrain, 'the self-DM row is the only row the alias lookup removes');
  } finally {
    if (priorOwner === undefined) delete process.env.SLACK_OWNER_USER_ID;
    else process.env.SLACK_OWNER_USER_ID = priorOwner;
  }
});

test('structureProfile is null below the 20-item floor and on a surface with no owner rows', () => {
  assert.equal(writingStructure.structureProfile({ surface: 'text', brainDb: structureMainDb }), null, '10 items is below the floor');
  assert.equal(writingStructure.structureProfile({ surface: 'document', brainDb: structureMainDb }), null, 'no drive_doc_chunk rows');
  assert.equal(writingStructure.structureProfile({ surface: 'chat', brainDb: null }), null, 'no brain is never a guess');
  // the failure path of the row read: a brain without a `memories` table is empty, never a throw
  assert.equal(writingStructure.structureProfile({ surface: 'email', brainDb: { prepare() { throw new Error('no such table: memories'); } } }), null);
});

test('the structure module exports the constants verbatim', () => {
  assert.equal(writingStructure.STRUCTURE_LONG_PARAGRAPHS, 3);
  assert.equal(writingStructure.STRUCTURE_LONG_WORDS, 150);
  assert.equal(writingStructure.STRUCTURE_FORM_WILSON_MIN, 0.05);
  assert.equal(writingStructure.STRUCTURE_MIN_ITEMS, 20);
});

test('structureProfile is unchanged by held-out items', () => {
  const base = writingStructure.structureProfile({ surface: 'email', brainDb: structureMainDb });
  const withExtras = writingStructure.structureProfile({ surface: 'email', brainDb: structureHeldoutDb });
  assert.ok(base !== null);
  assert.deepEqual(withExtras, base, 'the held-out extras can not move a single field');

  // the extras really are on the held-out side, so the equality above is not vacuous
  const extras = structureHeldoutExtras(6);
  assert.equal(extras.length, 6);
  assert.ok(extras.every((text) => pairSplitOf(text) === 'heldout'));
});

test('structureProfile rejects an unknown surface rather than reading the wrong rows', () => {
  assert.throws(() => writingStructure.structureProfile({ surface: 'carrier-pigeon', brainDb: structureMainDb }), /surface must be one of/);
});

test('structureOn reads MEMDA_WRITING_STRUCTURE through the one env parser, default ON', () => {
  const prior = process.env.MEMDA_WRITING_STRUCTURE;
  try {
    assert.equal(writingStructure.structureOn(), true, 'default ON in source');
    process.env.MEMDA_WRITING_STRUCTURE = '0';
    assert.equal(writingStructure.structureOn(), false);
    process.env.MEMDA_WRITING_STRUCTURE = 'yes';
    assert.equal(writingStructure.structureOn(), true);
  } finally {
    if (prior === undefined) delete process.env.MEMDA_WRITING_STRUCTURE;
    else process.env.MEMDA_WRITING_STRUCTURE = prior;
  }
});

// ─── the whole-message eval ──────────────────────────────────────────────────
//
// The whole-message eval and its per-surface serve record. The tests live here rather
// than in a new file because this file is already inside the closure that
// reaches packages/shared/github-paths.js, so the block adds no new test file to that hub's reach. Every
// fixture is invented prose; MESSAGE_MARKER appears only in fixture ITEM text, so the test can prove the
// result carries no text. Each test takes a fresh WRITABLE clone of the shared brain fixture inside
// this file's own `tmpDir` (created by the root `test.before`, removed by the root `test.after`); the
// read-only handles that hook opens are never touched.

const MESSAGE_MARKER = 'ZQXJ';

const HELD_A = {
  brief: 'The 3 members sent seeds; a 12 page list is in the shared folder.\n'
    + 'Ask for a look before Thursday and for open questions.\n'
    + 'Book a 45 minute walk Friday and share the notes.',
  original: `The 3 members we asked have sent their seeds, and the 12 page list ${MESSAGE_MARKER} `
    + 'sits in the shared folder.\n\nPlease read it before Thursday and add any open questions.\n\n'
    + 'I will book a 45 minute walk for Friday morning and share the notes afterwards.\n\n'
    + 'Thanks for pushing this forward.',
};
const HELD_B = {
  brief: 'Two items before the planting.\nEach of the 7 beds needs a helper; confirm the 2 names.\n'
    + 'The planting guide is a 30 page draft.',
  original: `Two things before the planting next month, ${MESSAGE_MARKER}.\n\n`
    + 'First, the 7 garden beds each need a helper, and we should confirm the 2 names.\n\n'
    + 'Second, the planting guide is still a draft of about 30 pages.\n\n'
    + 'Let me know what you can take on.',
};
const TRAIN_MSG = {
  brief: 'Confirm the club walk and share the notes afterwards.',
  original: 'Confirm the club walk.\n\nShare the notes afterwards.\n\nThanks.',
};
const TRAIN_SENT = {
  neutral: 'Please read the list before Thursday.',
  original: 'Read the list before Thursday.',
};

// The eval refuses below `MIN_HELDOUT` held-out pairs (memory/writing-eval.js): these eight INVENTED
// whole-message pairs top HELD_A/HELD_B up to the floor so a judged-result test has a pool to score.
const FILLER_HELDOUT = Array.from({ length: 8 }, (_, index) => ({
  brief: `Status note ${index + 1}: the walk is booked and the notes are ready to share.`,
  original: `Status note ${index + 1}: the walk is booked.\n\nThe notes are ready to share.\n\nThanks.`,
}));

/** Every held-out item the fixture seeds (HELD_A/HELD_B plus the fillers). */
const HELDOUT_ITEMS = [HELD_A, HELD_B, ...FILLER_HELDOUT];

/** The drafter map over the whole held-out pool: each collapsed brief -> its original. */
function heldoutMap() {
  return new Map(HELDOUT_ITEMS.map((item) => [collapsed(item.brief), item.original]));
}

/** Collapse whitespace exactly as the pack's prompt renderer does to a value. */
function collapsed(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

/** Pull the numbered inputs back out of the prompt's `Inputs:` section. */
function extractInputs(prompt) {
  const marker = '\nInputs:\n';
  const at = prompt.indexOf(marker);
  assertStrict.notStrictEqual(at, -1, 'the prompt has an Inputs: section');
  return prompt.slice(at + marker.length).split('\n').filter(Boolean).map((line) => line.replace(/^\d+\.\s*/, ''));
}

/**
 * A stub drafter: answers with a JSON array (the harness reply contract). With `toOriginal` it
 * returns the item's ORIGINAL when the prompt carries the message-pairs block, and the collapsed
 * brief otherwise; `map` is keyed by the collapsed brief.
 */
function makeDrafter({ toOriginal = false, map = new Map() } = {}) {
  const prompts = [];
  const complete = async (messages) => {
    const prompt = String(messages[0].content);
    prompts.push(prompt);
    const inputs = extractInputs(prompt);
    const wantsOriginal = toOriginal && prompt.includes(MESSAGE_PAIRS_HEADER);
    return JSON.stringify(inputs.map((brief) => (wantsOriginal && map.has(brief) ? map.get(brief) : brief)));
  };
  return { complete, prompts };
}

describe('writing-message-eval', () => {
  let db;

  after(() => {
    try { if (db) db.close(); } catch { /* expected: a fixture handle that was already released */ }
  });

  /** One fresh fixture brain per test (unique file name; the previous handle is released first). */
  function freshBrain(name) {
    try { if (db) db.close(); } catch { /* expected: releasing the previous fixture handle */ }
    db = cloneDb(tmpDir, { name });
    return db;
  }

  function insertMemoryRow(row) {
    db.prepare(
      `INSERT INTO memories
         (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.id, row.source, row.source_id, row.source_channel ?? null, row.memory_type, row.direction ?? 'outbound',
      row.content, row.metadata ?? null, row.timestamp, Date.parse(row.timestamp) || null);
  }

  /** One whole-message pair row, the shape memory/writing-message-pairs.js writes. */
  function insertMessagePairRow({ id, surface = 'email', brief, original, split = 'heldout', timestamp }) {
    insertMemoryRow({
      id,
      source: 'memda-writing',
      source_id: `${id}:src`,
      memory_type: 'writing_pair',
      content: original,
      timestamp,
      metadata: JSON.stringify({
        register: 'message', surface, unit: 'message', neutral: brief, origin: 'synthetic',
        built_with: { model: null, prompt_sha: briefPromptSha() }, split, revoked_at: null,
      }),
    });
  }

  /** One sentence pair row (no `unit`), the shape the sentence build writes. */
  function insertSentencePairRow({ id, surface = 'email', neutral, original, split = 'train', timestamp }) {
    insertMemoryRow({
      id,
      source: 'memda-writing',
      source_id: `${id}:src`,
      memory_type: 'writing_pair',
      content: original,
      timestamp,
      metadata: JSON.stringify({ register: 'message', surface, neutral, origin: 'synthetic', split, revoked_at: null }),
    });
  }

  /**
   * The fixture: `HELDOUT_ITEMS.length` (= `MIN_HELDOUT`) held-out items (the eval refuses below
   * the floor), one train message pair and one train sentence pair.
   */
  function seedFixture() {
    insertMessagePairRow({ id: 'mp-held-a', brief: HELD_A.brief, original: HELD_A.original, timestamp: '2026-03-01T00:00:00Z' });
    insertMessagePairRow({ id: 'mp-held-b', brief: HELD_B.brief, original: HELD_B.original, timestamp: '2026-03-02T00:00:00Z' });
    FILLER_HELDOUT.forEach((item, index) => insertMessagePairRow({
      id: `mp-fill-${index + 1}`, brief: item.brief, original: item.original,
      timestamp: `2026-03-${String(10 + index).padStart(2, '0')}T00:00:00Z`,
    }));
    insertMessagePairRow({ id: 'mp-train', brief: TRAIN_MSG.brief, original: TRAIN_MSG.original, split: 'train', timestamp: '2026-03-03T00:00:00Z' });
    insertSentencePairRow({ id: 'sp-train', neutral: TRAIN_SENT.neutral, original: TRAIN_SENT.original, timestamp: '2026-03-04T00:00:00Z' });
  }

  it('A2 scores chrF 100, the gate serves message pairs, and store + read round-trips', async () => {
    freshBrain('me-case-a.db');
    seedFixture();
    const drafter = makeDrafter({ toOriginal: true, map: heldoutMap() });

    const result = await runMessageEval({ surface: 'email', brainDb: db, complete: drafter.complete });

    assertStrict.equal(result.available, MIN_HELDOUT);
    assertStrict.equal(result.n, MIN_HELDOUT);
    assertStrict.equal(result.pooled.arms.A2.chrf, 100, 'A2 writes the original back, so chrF is 100');
    assertStrict.ok(result.pooled.deltas.A2.ci95[0] > 0, 'A2 beats A1 with a positive lower bound');
    assertStrict.equal(result.pooled.deltas.A3.mean, 0, 'the structure layer alone does not move the score');

    const verdict = decideMessageServe(result);
    assertStrict.equal(verdict.serve_message_pairs, true);
    assertStrict.equal(verdict.serve_structure, false);
    assertStrict.equal(verdict.arm, 'A2');

    const record = await storeMessageServeRecord({ surface: 'email', record: verdict, brainDb: db });
    assertStrict.equal(record.prompt_sha, briefPromptSha());
    assertStrict.equal(record.built_at, result.built_at);

    const read = readMessageServeVerdict({ surface: 'email', brainDb: db });
    assertStrict.ok(read, 'the record round-trips through the kv write door');
    assertStrict.equal(read.serve_message_pairs, true);
    assertStrict.equal(read.arm, 'A2');
    assertStrict.equal(read.prompt_sha, briefPromptSha());
  });

  it('a drafter that always returns the brief ties every arm, and the gate serves neither', async () => {
    freshBrain('me-case-b.db');
    seedFixture();
    const drafter = makeDrafter({ toOriginal: false });

    const result = await runMessageEval({ surface: 'email', brainDb: db, complete: drafter.complete });

    for (const arm of ['A0', 'A1', 'A2', 'A3', 'A4']) {
      assertStrict.equal(result.pooled.arms[arm].chrf, result.pooled.arms.A1.chrf, `${arm} ties A1`);
    }
    for (const arm of ['A2', 'A3', 'A4']) {
      assertStrict.equal(result.pooled.deltas[arm].mean, 0);
      assertStrict.deepEqual(result.pooled.deltas[arm].ci95, [0, 0]);
    }
    const verdict = decideMessageServe(result);
    assertStrict.equal(verdict.serve_message_pairs, false);
    assertStrict.equal(verdict.serve_structure, false);
    assertStrict.equal(verdict.arm, null);
  });

  it('every arm receives a byte-identical brief', async () => {
    freshBrain('me-case-c.db');
    seedFixture();
    const drafter = makeDrafter({ toOriginal: true, map: heldoutMap() });

    await runMessageEval({ surface: 'email', brainDb: db, complete: drafter.complete, seeds: [1] });

    // One call per (item, arm), arms in order A0..A4.
    assertStrict.equal(drafter.prompts.length, MIN_HELDOUT * 5);
    const arms = ['A0', 'A1', 'A2', 'A3', 'A4'];
    for (let item = 0; item < MIN_HELDOUT; item += 1) {
      const perArm = arms.map((_, arm) => extractInputs(drafter.prompts[item * 5 + arm]));
      for (const inputs of perArm) {
        assertStrict.equal(inputs.length, 1);
        assertStrict.equal(inputs[0], perArm[0][0], 'the brief is byte-identical across arms');
      }
    }
    // Item 0 is the newest held-out row; every held-out item's brief is one collapsed fixture text.
    assertStrict.deepEqual(
      drafter.prompts.filter((_, index) => index % 5 === 0).map((prompt) => extractInputs(prompt)[0]).sort(),
      HELDOUT_ITEMS.map((item) => collapsed(item.brief)).sort(),
    );
  });

  it('the result carries no item text', async () => {
    freshBrain('me-case-d.db');
    seedFixture();
    const drafter = makeDrafter({ toOriginal: true, map: heldoutMap() });

    const result = await runMessageEval({ surface: 'email', brainDb: db, complete: drafter.complete });
    const serialized = JSON.stringify(result);

    assertStrict.ok(!serialized.includes(MESSAGE_MARKER), 'no fixture item text leaks into the result');
    assertStrict.ok(!serialized.includes(HELD_A.original.slice(0, 40)), 'no original text in the result');
    assertStrict.ok(!serialized.includes(collapsed(HELD_A.brief)), 'no brief text in the result');
  });

  it('the verdict reads null on a changed prompt sha and after a newer message-pair row', async () => {
    freshBrain('me-case-e.db');
    seedFixture();
    const record = await storeMessageServeRecord({
      surface: 'email', record: { serve_message_pairs: true, serve_structure: false, arm: 'A2' }, brainDb: db,
    });
    assertStrict.ok(readMessageServeVerdict({ surface: 'email', brainDb: db }), 'a fresh record reads back');
    assertStrict.equal(readMessageServeVerdict({ surface: 'chat', brainDb: db }), null, 'no record for another surface');

    // A changed prompt sha retires the record.
    const map = JSON.parse(db.prepare('SELECT value FROM kv_store WHERE key = ?').get(MESSAGE_SERVE_KEY).value);
    map.email.prompt_sha = 'deadbeefdeadbeef';
    db.prepare('UPDATE kv_store SET value = ? WHERE key = ?').run(JSON.stringify(map), MESSAGE_SERVE_KEY);
    assertStrict.equal(readMessageServeVerdict({ surface: 'email', brainDb: db }), null, 'a stale prompt sha reads null');

    // Restore, then a newer message-pair row makes it stale.
    map.email.prompt_sha = record.prompt_sha;
    db.prepare('UPDATE kv_store SET value = ? WHERE key = ?').run(JSON.stringify(map), MESSAGE_SERVE_KEY);
    assertStrict.ok(readMessageServeVerdict({ surface: 'email', brainDb: db }), 'the restored record reads back');
    insertMessagePairRow({
      id: 'mp-newer', brief: 'A newer brief.', original: 'A newer whole message.', split: 'train', timestamp: '2026-04-01T00:00:00Z',
    });
    assertStrict.equal(readMessageServeVerdict({ surface: 'email', brainDb: db }), null, 'a newer pair row reads null');
  });

  it('pooled deltas count each held-out item once, not seeds×items (no pseudo-replication)', async () => {
    freshBrain('me-case-f.db');
    seedFixture();
    const drafter = makeDrafter({ toOriginal: true, map: heldoutMap() });

    const result = await runMessageEval({ surface: 'email', brainDb: db, complete: drafter.complete, seeds: [1, 2, 3] });

    assertStrict.equal(result.n, MIN_HELDOUT);
    assertStrict.deepEqual(result.seeds, [1, 2, 3]);
    for (const arm of ['A2', 'A3', 'A4']) {
      assertStrict.equal(result.pooled.deltas[arm].n, MIN_HELDOUT, `pooled ${arm}.n is the item count, not seeds×items`);
    }
    // The pooled delta is the per-item mean across seeds; the drafter is deterministic, so every seed
    // agrees and the pooled mean equals each per-seed mean.
    for (const seed of [1, 2, 3]) {
      assertStrict.equal(result.per_seed[seed].deltas.A2.n, MIN_HELDOUT, 'per-seed n is the item count');
      assertStrict.equal(result.per_seed[seed].deltas.A2.mean, result.pooled.deltas.A2.mean);
    }
  });

  it('the serve record read/write require an open brainDb handle (staleness can never be skipped)', async () => {
    freshBrain('me-case-g.db');
    seedFixture();
    assertStrict.throws(() => readMessageServeVerdict({ surface: 'email' }), /brainDb/, 'no brainDb handle throws');
    assertStrict.throws(() => readMessageServeVerdict({ surface: 'email', brainDb: null }), /brainDb/, 'a null handle throws');
    assertStrict.throws(() => readMessageServeVerdict({ surface: 'email', brainDb: {} }), /brainDb/, 'a non-handle throws');
    await assertStrict.rejects(
      () => storeMessageServeRecord({ surface: 'email', record: { serve_message_pairs: true } }),
      /brainDb/,
      'the writer refuses without a handle',
    );
    await assertStrict.rejects(
      () => storeMessageServeRecord({ surface: 'email', record: { serve_message_pairs: true }, brainDb: null }),
      /brainDb/,
    );
  });

  it('closer_match uses writing-structure.js’s shared normalizer and word bound (one rule, not two)', () => {
    // Trailing punctuation is stripped before comparing, so the short closers match.
    assertStrict.equal(outputMetrics('Intro.\n\nThanks!', 'Intro.\n\nThanks').closer_match, 1);
    // A different short closer does not match.
    assertStrict.equal(outputMetrics('Intro.\n\nThanks', 'Intro.\n\nRegards').closer_match, 0);
    // A long last line never matches, even when the two are identical.
    assertStrict.equal(
      outputMetrics('one two three four five six', 'one two three four five six').closer_match, 0,
    );
    // The normalizer and the bound are the structure module's own, not a second copy.
    assertStrict.equal(writingStructure.normalizeForm('  Thanks!  '), 'thanks');
    assertStrict.equal(writingStructure.STRUCTURE_SHORT_LINE_WORDS, 5);
  });

  it('fewer than MIN_HELDOUT held-out pairs makes no LLM call and carries the reason', async () => {
    freshBrain('me-below-min.db');
    // Two HELD-OUT rows plus many TRAIN rows: the count that matters is the held-out one.
    insertMessagePairRow({ id: 'mp-few-a', brief: HELD_A.brief, original: HELD_A.original, timestamp: '2026-03-01T00:00:00Z' });
    insertMessagePairRow({ id: 'mp-few-b', brief: HELD_B.brief, original: HELD_B.original, timestamp: '2026-03-02T00:00:00Z' });
    for (let index = 0; index < 20; index += 1) {
      insertMessagePairRow({ id: `mp-train-${index}`, brief: `Train brief ${index}.`, original: `Train message ${index}.`, split: 'train', timestamp: '2026-02-01T00:00:00Z' });
    }
    let calls = 0;
    const complete = async () => { calls += 1; return JSON.stringify(['never asked for']); };

    // A cap larger than the pool must not rescue the run: the floor is on what is AVAILABLE.
    const result = await runMessageEval({ surface: 'email', brainDb: db, complete, seeds: [1, 2, 3], n: 50 });

    assertStrict.equal(calls, 0, 'the harness refuses before any complete call');
    assertStrict.equal(result.calls, 0);
    assertStrict.equal(result.n, 0);
    assertStrict.equal(result.available, 2, 'only the two HELD-OUT rows count');
    assertStrict.equal(result.insufficient, `2 held-out pairs < ${MIN_HELDOUT}`);
    assertStrict.equal(decideMessageServe(result).arm, null, 'nothing is served on a refusal');
  });

  it('decideMessageServe refuses a judged result below MIN_HELDOUT even with a positive ci95', () => {
    // A degenerate record: a single held-out pair, so its ci95 is a point with a positive lower bound.
    // A positive lower bound alone would have served; the floor refuses it (defence in depth for a
    // caller passing a result directly).
    const ev = (n, arm) => ({ n, pooled: { n, arms: {}, deltas: { [arm]: { mean: 3.8368, ci95: [3.8368, 3.8368], wins: n, n } } } });
    for (const arm of ['A2', 'A3', 'A4']) {
      const refused = decideMessageServe(ev(1, arm));
      assertStrict.equal(refused.serve_message_pairs, false, `n=1 ${arm} is refused`);
      assertStrict.equal(refused.serve_structure, false);
      assertStrict.equal(refused.arm, null);
    }
    assertStrict.equal(decideMessageServe(ev(MIN_HELDOUT - 1, 'A2')).arm, null, 'one below the floor is refused');
    // At the floor the same positive delta serves — the floor, not a blanket ban.
    const served = decideMessageServe(ev(MIN_HELDOUT, 'A2'));
    assertStrict.equal(served.serve_message_pairs, true);
    assertStrict.equal(served.serve_structure, false);
    assertStrict.equal(served.arm, 'A2');
  });

  it('covers the unlisted shapes: empty renders, an empty pool and the refusal paths', async () => {
    // renderMessageLayer: an empty layer renders ''; each half carries exactly its own header.
    assertStrict.equal(renderMessageLayer(), '');
    assertStrict.equal(renderMessageLayer({}), '');
    const pairsOnly = renderMessageLayer({ messagePairs: [{ neutral: 'b', original: 'o' }] });
    assertStrict.ok(pairsOnly.includes(MESSAGE_PAIRS_HEADER));
    assertStrict.ok(!pairsOnly.includes('words p10/p50/p90'));
    const structureOnly = renderMessageLayer({
      structure: { n: 3, words: { p10: 1, p50: 2, p90: 3 }, paragraphs: { p10: 1, p50: 1, p90: 2 }, long_share: 0, list_share: 0, heading_share: 0, opener: { share_short: 1 }, closer: { share_short: 0 } },
    });
    assertStrict.ok(structureOnly.includes('words p10/p50/p90: 1/2/3'));
    assertStrict.ok(!structureOnly.includes(MESSAGE_PAIRS_HEADER));

    // decideMessageServe on a result with no deltas refuses both.
    assertStrict.deepEqual(decideMessageServe({}), { serve_message_pairs: false, serve_structure: false, arm: null, delta: null, ci95_low: null, n: 0 });

    // An empty held-out pool scores nothing and refuses.
    freshBrain('me-empty.db');
    insertMessagePairRow({ id: 'mp-train-only', brief: TRAIN_MSG.brief, original: TRAIN_MSG.original, split: 'train', timestamp: '2026-03-03T00:00:00Z' });
    const drafter = makeDrafter({ toOriginal: true, map: new Map() });
    const empty = await runMessageEval({ surface: 'email', brainDb: db, complete: drafter.complete });
    assertStrict.equal(empty.available, 0);
    assertStrict.equal(empty.n, 0);
    assertStrict.equal(empty.calls, 0);
    assertStrict.equal(decideMessageServe(empty).arm, null);

    // `n` caps the pool and the call count follows.
    freshBrain('me-cap.db');
    seedFixture();
    const capped = await runMessageEval({ surface: 'email', brainDb: db, complete: drafter.complete, seeds: [1, 2], n: 1 });
    assertStrict.equal(capped.n, 1);
    assertStrict.equal(capped.calls, 2 * 5 * 1, 'two seeds, five arms, one item');

    // Refusal paths.
    await assertStrict.rejects(() => runMessageEval({ surface: 'email', brainDb: db }), /requires a complete/);
    await assertStrict.rejects(() => runMessageEval({ surface: 'nope', brainDb: db, complete: drafter.complete }), /surface must be one of/);
    await assertStrict.rejects(() => runMessageEval({ surface: 'email', complete: drafter.complete }), /brainDb/);
    await assertStrict.rejects(() => storeMessageServeRecord({ surface: 'nope', record: {}, brainDb: db }), /surface must be one of/);
    assertStrict.throws(() => readMessageServeVerdict({ surface: 'nope', brainDb: db }), /surface must be one of/);
  });
});

// ─── the pack's whole-message layer ──────────────────────────────────────────
//
// The pack's whole-message layer. The tests live here, not in a new file: this file is
// ALREADY inside the closure that reaches packages/shared/github-paths.js (tools/test-reach-lint.js), so the
// block adds no new test file to that hub's reach. Every fixture text below is invented prose; the
// brain is a fresh WRITABLE clone (`tests/helpers/temp-brain-db.js` `cloneDb`) so a serve record can
// be stored through `storeMessageServeRecord`. The layer decision itself lives in
// memory/writing-pack-message.js; the pack only calls it.

describe('writing pack message layer', () => {
  let db = null;

  after(() => {
    try { if (db) db.close(); } catch { /* expected: a fixture handle that was already released */ }
  });

  /** One fresh WRITABLE fixture brain per test (unique file name; the previous handle is released). */
  function freshBrain(name) {
    try { if (db) db.close(); } catch { /* expected: releasing the previous fixture handle */ }
    db = cloneDb(tmpDir, { name });
    return db;
  }

  function insertRow(row) {
    const timestamp = row.timestamp ?? stamp();
    db.prepare(
      `INSERT INTO memories
         (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.id, row.source, row.source_id ?? `${row.id}:src`, row.source_channel ?? null, row.memory_type,
      row.direction ?? 'outbound', row.content, row.metadata ?? null, timestamp, Date.parse(timestamp) || null);
  }

  /** One owner row on a pair surface ('email' -> email_sent, 'chat' -> slack message_sent). */
  function insertOwnerRow({ id, pairSurface, content, timestamp }) {
    if (pairSurface === 'email') insertRow({ id, source: 'email', memory_type: 'email_sent', content, timestamp });
    else insertRow({ id, source: 'slack', memory_type: 'message_sent', content, timestamp });
  }

  /** One whole-message pair row, the shape memory/writing-message-pairs.js writes. */
  function insertMessagePairRow({ id, surface, brief, original, split = 'train', timestamp, prompt_sha = briefPromptSha() }) {
    insertRow({
      id, source: 'memda-writing', memory_type: 'writing_pair', content: original, timestamp,
      metadata: JSON.stringify({
        register: 'message', surface, unit: 'message', neutral: brief, origin: 'synthetic',
        built_with: { model: null, prompt_sha }, split, revoked_at: null,
      }),
    });
  }

  /** One sentence pair row (no `unit`), the shape the sentence build writes. */
  function insertSentencePairRow({ id, surface = 'email', neutral, original, split = 'train', timestamp, prompt_sha = sentencePromptSha() }) {
    insertRow({
      id, source: 'memda-writing', memory_type: 'writing_pair', content: original, timestamp,
      metadata: JSON.stringify({
        register: 'message', surface, neutral, origin: 'synthetic',
        built_with: { model: null, prompt_sha }, split, revoked_at: null,
      }),
    });
  }

  // The fixture clock: distinct, monotonic, invented timestamps.
  let seq = 0;
  function stamp() {
    seq += 1;
    return `2026-05-${String(1 + (seq % 27)).padStart(2, '0')}T0${seq % 10}:00:00.000Z`;
  }

  /** The 60 email items: 52 of 60 are long by paragraph-count or word-count, so long_share is ~0.87. */
  function seedLongEmail() {
    for (const content of structureEmailItems()) {
      insertOwnerRow({ id: `wpm-email-${seq}`, pairSurface: 'email', content, timestamp: stamp() });
    }
  }

  /** The chat items: all short (one paragraph, ~22 words), so long_share is 0. */
  function seedShortChat() {
    for (let i = 0; i < 60; i += 1) {
      insertOwnerRow({ id: `wpm-chat-${seq}`, pairSurface: 'chat', content: structureShortBlock(i + 900), timestamp: stamp() });
    }
  }

  /** An invented whole message long enough that its rendered layer dwarfs a small budget. */
  function longMessage() {
    const parts = [];
    for (let i = 0; i < 12; i += 1) {
      parts.push(`Section ${i + 1}: the club reviews the beds, the herbs and the open questions in careful detail so the whole note reads as real long prose for the fixture.`);
    }
    return parts.join('\n\n');
  }

  function messageLayerGaps(pack) {
    return pack.coverage.gaps.filter((gap) => gap && gap.code === 'message_layer_unverified');
  }

  it('a long email request with a serve record serves both keys, rendered whole-or-nothing', async () => {
    freshBrain('wpm-case-a.db');
    seedLongEmail();
    const original = longMessage();
    insertMessagePairRow({ id: 'wpm-mp-a', surface: 'email', brief: 'Confirm the club walk and share the notes after.', original, timestamp: '2026-05-20T00:00:00Z' });

    // The fixture really is long-form by data, and the profile is non-null (>= 20 train items).
    const profile = writingStructure.structureProfile({ surface: 'email', brainDb: db });
    assertStrict.ok(profile && profile.long_share >= 0.10, `fixture long_share = ${profile && profile.long_share}`);

    await storeMessageServeRecord({
      surface: 'email',
      record: { serve_message_pairs: true, serve_structure: true, arm: 'A4', built_at: '2026-05-21T00:00:00Z' },
      brainDb: db,
    });

    const pack = writingPack.buildVoicePack({ surface: 'email', genre: '' });
    assertStrict.ok(Array.isArray(pack.message_pairs) && pack.message_pairs.length === 1, 'message_pairs present');
    assertStrict.equal(pack.message_pairs[0].original, original);
    assertStrict.ok(pack.structure && typeof pack.structure === 'object', 'structure present');
    assertStrict.equal(messageLayerGaps(pack).length, 0, 'a served layer carries no unverified gap');

    const layer = renderMessageLayer({ messagePairs: pack.message_pairs, structure: pack.structure });
    assertStrict.ok(layer.length > 1500, 'the fixture layer is large enough to check the budget');

    const roomy = writingPack.renderVoicePack(pack, { budget: 8000 });
    assertStrict.ok(roomy.includes(layer), 'the whole renderMessageLayer block is rendered verbatim');

    const tight = writingPack.renderVoicePack(pack, { budget: 900 });
    assertStrict.ok(!tight.includes(layer), 'a budget too small for the layer renders none of it');
    assertStrict.ok(!tight.includes('Message pairs ('), 'no partial message-pair header either');
  });

  it('a chat request below the long-form share, no length -> byte-identical with both flags off', () => {
    freshBrain('wpm-case-b.db');
    seedShortChat();
    const profile = writingStructure.structureProfile({ surface: 'chat', brainDb: db });
    assertStrict.ok(profile && profile.long_share < 0.10, `fixture long_share = ${profile && profile.long_share}`);

    const on = writingPack.buildVoicePack({ surface: 'slack', genre: '' });
    assertStrict.equal(Array.isArray(on.message_pairs), false, 'no message_pairs key');
    assertStrict.equal('structure' in on, false, 'no structure key');
    assertStrict.equal(messageLayerGaps(on).length, 0, 'no new gap for a non-long-form request');

    const priorPairs = process.env.MEMDA_WRITING_MESSAGE_PAIRS;
    const priorStructure = process.env.MEMDA_WRITING_STRUCTURE;
    try {
      process.env.MEMDA_WRITING_MESSAGE_PAIRS = '0';
      process.env.MEMDA_WRITING_STRUCTURE = '0';
      const off = writingPack.buildVoicePack({ surface: 'slack', genre: '' });
      assertStrict.deepEqual(on, off, 'the pack object is identical');
      assertStrict.equal(writingPack.renderVoicePack(on, { budget: 8000 }), writingPack.renderVoicePack(off, { budget: 8000 }),
        'the rendered text is byte-identical');
      // `length:'long'` with both flags off is STILL the HEAD pack, byte for byte.
      const forcedLong = writingPack.buildVoicePack({ surface: 'slack', genre: '', length: 'long' });
      assertStrict.deepEqual(forcedLong, off, 'both flags off -> the HEAD pack even for length:long');
    } finally {
      if (priorPairs === undefined) delete process.env.MEMDA_WRITING_MESSAGE_PAIRS; else process.env.MEMDA_WRITING_MESSAGE_PAIRS = priorPairs;
      if (priorStructure === undefined) delete process.env.MEMDA_WRITING_STRUCTURE; else process.env.MEMDA_WRITING_STRUCTURE = priorStructure;
    }
  });

  it('no serve record -> neither key and exactly one unverified gap; a stale record behaves the same', async () => {
    freshBrain('wpm-case-c.db');
    seedLongEmail();

    const none = writingPack.buildVoicePack({ surface: 'email', genre: '' });
    assertStrict.equal('message_pairs' in none, false);
    assertStrict.equal('structure' in none, false);
    assertStrict.equal(messageLayerGaps(none).length, 1, 'exactly one message_layer_unverified gap');
    assertStrict.equal(none.coverage.gaps.filter((gap) => gap.code === 'message_layer_unverified').length, 1);
    const gap = messageLayerGaps(none)[0];
    assertStrict.ok(typeof gap.detail === 'string' && gap.detail.length > 0);
    assertStrict.ok(typeof gap.next === 'string' && gap.next.length > 0);
    assertStrict.match(gap.detail, /email/, 'the detail names the surface, never owner text');

    // Store a fresh record, then make the pair store move: a newer message-pair row retires it (stale).
    insertMessagePairRow({ id: 'wpm-pair-old', surface: 'email', brief: 'An older brief.', original: 'An older whole message.', timestamp: '2026-05-20T00:00:00Z' });
    await storeMessageServeRecord({
      surface: 'email',
      record: { serve_message_pairs: true, serve_structure: true, arm: 'A4' },
      brainDb: db,
    });
    const served = writingPack.buildVoicePack({ surface: 'email', genre: '' });
    assertStrict.equal(messageLayerGaps(served).length, 0, 'a fresh record serves');
    assertStrict.ok(Array.isArray(served.message_pairs), 'message_pairs present while fresh');

    insertMessagePairRow({ id: 'wpm-pair-new', surface: 'email', brief: 'A newer brief.', original: 'A newer whole message.', timestamp: '2026-06-01T00:00:00Z' });
    const stale = writingPack.buildVoicePack({ surface: 'email', genre: '' });
    assertStrict.equal('message_pairs' in stale, false, 'a stale record serves nothing');
    assertStrict.equal('structure' in stale, false);
    assertStrict.equal(messageLayerGaps(stale).length, 1, 'a stale record reports the unverified gap');
  });

  it('content overlapping one fixture pair ranks that pair first', async () => {
    freshBrain('wpm-case-d.db');
    seedLongEmail();
    insertMessagePairRow({ id: 'wpm-pair-1', surface: 'email', brief: 'Alpha bravo charlie delta echo foxtrot.', original: 'Alpha bravo charlie delta echo foxtrot, all in one message.', timestamp: '2026-05-20T00:00:00Z' });
    insertMessagePairRow({ id: 'wpm-pair-2', surface: 'email', brief: 'Zulu yankee xray whiskey victor uniform.', original: 'Zulu yankee xray whiskey victor uniform, all in one message.', timestamp: '2026-05-19T00:00:00Z' });

    await storeMessageServeRecord({
      surface: 'email',
      record: { serve_message_pairs: true, serve_structure: false, arm: 'A2' },
      brainDb: db,
    });

    const pack = writingPack.buildVoicePack({ surface: 'email', genre: '', content: 'zulu yankee xray whiskey victor' });
    assertStrict.ok(Array.isArray(pack.message_pairs) && pack.message_pairs.length === 2);
    assertStrict.equal(pack.message_pairs[0].neutral, 'Zulu yankee xray whiskey victor uniform.',
      'the higher-overlap brief ranks first');

    // Without `content` the order is newest-first (so the ranking is the content, not the order).
    const undirected = writingPack.buildVoicePack({ surface: 'email', genre: '' });
    assertStrict.equal(undirected.message_pairs[0].neutral, 'Alpha bravo charlie delta echo foxtrot.');
  });

  it('length:long forces the layer on a chat fixture, served from its record', async () => {
    freshBrain('wpm-case-e.db');
    seedShortChat();
    insertMessagePairRow({ id: 'wpm-mp-chat', surface: 'chat', brief: 'Confirm the club walk.', original: 'Confirm the club walk and I will share the notes.', timestamp: '2026-05-20T00:00:00Z' });
    await storeMessageServeRecord({
      surface: 'chat',
      record: { serve_message_pairs: true, serve_structure: true, arm: 'A4' },
      brainDb: db,
    });

    const pack = writingPack.buildVoicePack({ surface: 'slack', genre: '', length: 'long' });
    assertStrict.ok(Array.isArray(pack.message_pairs) && pack.message_pairs.length === 1, 'length:long is considered');
    assertStrict.ok(pack.structure && typeof pack.structure === 'object');
    assertStrict.equal(messageLayerGaps(pack).length, 0);

    // The same request WITHOUT length:long (and below the share) is the HEAD pack: no layer, no gap.
    const plain = writingPack.buildVoicePack({ surface: 'slack', genre: '' });
    assertStrict.equal('message_pairs' in plain, false);
    assertStrict.equal(messageLayerGaps(plain).length, 0);
  });

  it('selectPairs never returns a unit:message row, even with the sentence prompt sha', () => {
    freshBrain('wpm-case-f.db');
    // A genuine sentence pair (no unit) is returned, so the exclusion below is not vacuous.
    insertSentencePairRow({ id: 'wpm-sp-train', neutral: 'Please read the list before Thursday.', original: 'Read the list before Thursday.' });
    // A message row wearing the SENTENCE prompt sha: before the rule it matched every sentence-pair filter.
    insertMessagePairRow({ id: 'wpm-mp-sneaky', surface: 'email', brief: 'A sneaky brief.', original: 'A sneaky whole message that must never be served as a sentence pair.', prompt_sha: sentencePromptSha() });

    const pairs = selectPairsForTest({ register: 'message', surface: 'email', brainDb: db });
    assertStrict.ok(pairs.some((pair) => pair.original === 'Read the list before Thursday.'), 'the real sentence pair is returned');
    assertStrict.equal(pairs.some((pair) => pair.original === 'A sneaky whole message that must never be served as a sentence pair.'), false,
      'a unit:message row is excluded even when its prompt sha matches');
  });

  it('the memda_writing_pack inputSchema lists length and content as optional', () => {
    const tool = writingSchemas.WRITING_TOOLS.find((entry) => entry.name === 'memda_writing_pack');
    assertStrict.ok(tool, 'the tool is declared');
    assertStrict.deepEqual(tool.inputSchema.properties.length.enum, ['long']);
    assertStrict.equal(tool.inputSchema.properties.content.type, 'string');
    assertStrict.equal(tool.inputSchema.required.includes('length'), false, 'length is optional');
    assertStrict.equal(tool.inputSchema.required.includes('content'), false, 'content is optional');
    // The output schema carries both new keys, optional.
    const out = writingSchemas.VOICE_PACK_OUTPUT_SCHEMA.properties;
    assertStrict.equal(out.message_pairs.type, 'array');
    assertStrict.equal(out.structure.type, 'object');
    assertStrict.equal(writingSchemas.VOICE_PACK_OUTPUT_SCHEMA.required.includes('message_pairs'), false);
    assertStrict.equal(writingSchemas.VOICE_PACK_OUTPUT_SCHEMA.required.includes('structure'), false);
  });

  it('covers the unlisted shapes: an unmapped surface, a no-brain handle and an unknown length', async () => {
    // A surface with no pair surface is never long-form: no keys, no gap, even with length:long.
    const unmapped = writingPack.buildVoicePack({ surface: 'carrier-pigeon', genre: '', length: 'long' });
    assertStrict.equal('message_pairs' in unmapped, false);
    assertStrict.equal('structure' in unmapped, false);
    assertStrict.equal(messageLayerGaps(unmapped).length, 0, 'an unmapped surface is never long-form');

    // messageLayerFor itself: no brain handle + length:long on a mapped surface -> the gap, no throw.
    const layer = require('../memory/writing-pack-message');
    const noBrain = layer.messageLayerFor({ surface: 'email', length: 'long', brainDb: null });
    assertStrict.equal(noBrain.gap && noBrain.gap.code, 'message_layer_unverified');
    assertStrict.equal('message_pairs' in noBrain, false);
    // Both flags off -> {} regardless of length.
    const priorPairs = process.env.MEMDA_WRITING_MESSAGE_PAIRS;
    const priorStructure = process.env.MEMDA_WRITING_STRUCTURE;
    try {
      process.env.MEMDA_WRITING_MESSAGE_PAIRS = '0';
      process.env.MEMDA_WRITING_STRUCTURE = '0';
      assertStrict.deepEqual(layer.messageLayerFor({ surface: 'email', length: 'long', brainDb: null }), {});
    } finally {
      if (priorPairs === undefined) delete process.env.MEMDA_WRITING_MESSAGE_PAIRS; else process.env.MEMDA_WRITING_MESSAGE_PAIRS = priorPairs;
      if (priorStructure === undefined) delete process.env.MEMDA_WRITING_STRUCTURE; else process.env.MEMDA_WRITING_STRUCTURE = priorStructure;
    }
  });
});

// A draft whose SHAPE is rare for the owner warns.
// `checkDraft` reports the four structure codes in the non-blocking channel it already has (`notes`),
// never in `violations`, so `ok` is untouched by them. The warnings exist only where a structure
// profile was served for the surface; with no profile the result carries no structure warning.
//
// `checkDraft` is pure, so every profile here is a literal object and every draft is invented text --
// no brain, no fixture, no I/O. The two cycle-free-leaf helpers the warnings are measured with arrive
// per call as `options.structureApi`, exactly as `memory/writing-check-run.js` passes them.
describe('writing check structure warnings', () => {
  const { WARNING_CODES, VIOLATION_CODES } = writingCheck;
  const structureLeaf = require('../memory/writing-message-read');
  const leafApi = { structureFeatures: structureLeaf.structureFeatures, normalizeForm: structureLeaf.normalizeForm };
  /** `checkDraft` with the leaf helpers beside any profile, the way the production caller passes them. */
  const checkDraft = (draft, options = {}) => writingCheck.checkDraft(
    draft, options.structure ? { structureApi: leafApi, ...options } : options,
  );

  /** The structure codes a result carries (an empty list is the expected, common case). */
  function structureCodes(result) {
    return result.notes.filter((note) => WARNING_CODES.includes(note.code)).map((note) => note.code);
  }

  /** `count` non-empty paragraphs of `words` invented tokens each, blank-line separated. */
  function block(count, words = 5) {
    return Array.from({ length: count }, (_, p) => Array.from({ length: words }, (_, w) => `w${p}x${w}`).join(' '))
      .join('\n\n');
  }

  /** The served profile with every field the four rules read; each test overrides what it needs. */
  function servedProfile(overrides = {}) {
    return {
      n: 60,
      long_share: 0.5,
      words: { p10: 100, p50: 200, p90: 300 },
      paragraphs: { p10: 1, p50: 2, p90: 5 },
      list_share: 0.05,
      heading_share: 0.1,
      opener: { share_short: 0.2, forms: [] },
      closer: { share_short: 0.6, forms: [{ text: 'example closer', share: 0.6 }] },
      ...overrides,
    };
  }

  /** A profile whose only reachable rule is `paragraphs` (wide word band, even list share, long closer). */
  function paragraphOnly() {
    return servedProfile({
      words: { p10: 1, p50: 100, p90: 4000 },
      list_share: 0.5,
      closer: { share_short: 0.4, forms: [{ text: 'example closer', share: 0.4 }] },
    });
  }

  it('a 9-paragraph draft against paragraphs.p90 = 5 warns, and ok is unchanged', () => {
    const draft = block(9);
    const checked = checkDraft(draft, { structure: paragraphOnly() });
    assertStrict.deepEqual(structureCodes(checked), ['structure_paragraphs_rare'], 'exactly the paragraph warning');
    assertStrict.match(
      checked.notes.find((note) => note.code === 'structure_paragraphs_rare').detail,
      /^9 paragraphs is outside the owner's 1–5 \(p10–p90\)$/,
      'the detail is numbers-only',
    );
    const bare = checkDraft(draft);
    assertStrict.equal(checked.ok, bare.ok, 'a warning never changes ok');
    assertStrict.deepEqual(checked.violations, bare.violations, 'and never reaches violations');
  });

  it('a draft inside every band produces no structure warning', () => {
    const inside = [block(2, 6), 'Example closer'].join('\n\n');
    const profile = servedProfile({
      words: { p10: 1, p50: 50, p90: 300 },
      paragraphs: { p10: 1, p50: 3, p90: 5 },
      list_share: 0.5,
    });
    assertStrict.deepEqual(structureCodes(checkDraft(inside, { structure: profile })), []);
    // The fixture is not vacuous: the SAME profile warns on a draft outside it.
    assertStrict.ok(
      structureCodes(checkDraft(block(9), { structure: profile })).includes('structure_paragraphs_rare'),
    );
  });

  it('with no structure option the result is exactly the baseline one', () => {
    const draft = [block(3, 7), 'Example closer'].join('\n\n');
    const baseline = checkDraft(draft);
    assertStrict.deepEqual(Object.keys(baseline), ['ok', 'metrics', 'violations', 'notes'], 'the baseline key set');
    assertStrict.equal(baseline.notes.length, 0);
    assertStrict.deepEqual(structureCodes(baseline), []);
    for (const value of [null, undefined, 'nope', 42, true, []]) {
      assertStrict.deepEqual(checkDraft(draft, { structure: value }), baseline, `structure=${JSON.stringify(value)}`);
    }
  });

  it('structure_closer_missing needs non-empty forms, a short-closing owner and an unmatched last line', () => {
    const draft = [block(2, 6), 'A closing line carrying none of the served forms'].join('\n\n');
    assertStrict.ok(structureCodes(checkDraft(draft, { structure: servedProfile() })).includes('structure_closer_missing'));
    const longCloser = checkDraft(draft, {
      structure: servedProfile({ closer: { share_short: 0.4, forms: [{ text: 'example closer', share: 0.4 }] } }),
    });
    assertStrict.equal(structureCodes(longCloser).includes('structure_closer_missing'), false, 'share_short < 0.5');
    const noForms = checkDraft(draft, { structure: servedProfile({ closer: { share_short: 0.6, forms: [] } }) });
    assertStrict.equal(structureCodes(noForms).includes('structure_closer_missing'), false, 'no served form');
    // The matched case is silent, and the match runs through the profile's OWN normalizer.
    const matched = checkDraft([block(2, 6), 'Example closer.'].join('\n\n'), { structure: servedProfile() });
    assertStrict.equal(structureCodes(matched).includes('structure_closer_missing'), false);
  });

  it("structure_list_rare is the owner's share for the DRAFT's own side of the binary", () => {
    const withList = [block(2, 6), '- one listed line'].join('\n\n');
    const withoutList = block(3, 6);
    assertStrict.ok(structureCodes(checkDraft(withList, { structure: servedProfile({ list_share: 0.05 }) })).includes('structure_list_rare'));
    assertStrict.ok(structureCodes(checkDraft(withoutList, { structure: servedProfile({ list_share: 0.95 }) })).includes('structure_list_rare'));
    assertStrict.equal(
      structureCodes(checkDraft(withoutList, { structure: servedProfile({ list_share: 0.05 }) })).includes('structure_list_rare'),
      false,
      'a draft with no list lines is common when the owner writes none',
    );
    assertStrict.equal(
      structureCodes(checkDraft(withList, { structure: servedProfile({ list_share: 0.5 }) })).includes('structure_list_rare'),
      false,
      '...and common on the other side too, above the floor',
    );
  });

  it('the four codes are warnings -- never in VIOLATION_CODES, never in violations, never in ok', () => {
    for (const code of WARNING_CODES) assertStrict.equal(VIOLATION_CODES.includes(code), false, code);
    assertStrict.equal(WARNING_CODES.length, 4);
    const draft = [
      ...Array.from({ length: 8 }, (_, p) => `w${p}x0 w${p}x1 w${p}x2`),
      '- one listed line',
      'a closing line carrying none of the served forms',
    ].join('\n\n');
    const result = checkDraft(draft, { structure: servedProfile() });
    assertStrict.deepEqual(new Set(structureCodes(result)), new Set(WARNING_CODES), 'all four warnings at once');
    assertStrict.equal(result.ok, true, 'a shape warning never fails the check');
    assertStrict.deepEqual(result.violations, []);
  });

  it('the memda_writing_check path forwards pack.structure to the check', async () => {
    // The injectable pack of `memory/writing-check-run.js#usePack` (the seam that module exposes); the
    // handler is the only caller that reads it, and nothing else in this file calls the handler.
    const checkRun = require('../memory/writing-check-run');
    const draft = block(9);
    const packOf = (structure) => ({
      band: null, rules: [], fact_budget: null, coverage: { complete: true, gaps: [] }, ...(structure ? { structure } : {}),
    });
    const helpers = (buildVoicePack) => ({
      buildVoicePack,
      openDb: () => null,
      writingPairsOn: () => false,
      writingRulesOn: () => false,
      ruleSurfaceOf: () => null,
      makePrivateQuoteLookup: () => null,
      DEFAULT_K: 5,
      PAIRS_INSTRUCTION: '',
    });
    const restore = () => checkRun.usePack({
      buildVoicePack: writingPack.buildVoicePack,
      openDb: writingPack.openDb,
      writingPairsOn: writingPack.writingPairsOn,
      makePrivateQuoteLookup: writingPack.makePrivateQuoteLookup,
      DEFAULT_K: writingPack.DEFAULT_K,
      PAIRS_INSTRUCTION: writingPack.PAIRS_INSTRUCTION,
      writingRulesOn: () => true,
      ruleSurfaceOf: () => null,
    });
    try {
      checkRun.usePack(helpers(() => packOf(paragraphOnly())));
      const served = await checkRun.runWritingCheck({ draft, evidence: false });
      assertStrict.ok(
        served.notes.some((note) => note.code === 'structure_paragraphs_rare'),
        'the served profile reaches the check through the handler',
      );
      // No `structure` key on the pack -- the serve record did not allow it -> no structure warning.
      checkRun.usePack(helpers(() => packOf(null)));
      const unserved = await checkRun.runWritingCheck({ draft, evidence: false });
      assertStrict.equal(
        unserved.notes.some((note) => String(note.code || '').startsWith('structure_')),
        false,
      );
    } finally {
      restore();
    }
  });

  it('covers unlisted shapes: a partial profile, an inclusive boundary, and a missing leaf api', () => {
    // A partial profile: only the field it carries can warn.
    assertStrict.deepEqual(
      structureCodes(checkDraft(block(9), { structure: { paragraphs: { p10: 2, p90: 4 } } })),
      ['structure_paragraphs_rare'],
    );
    // The served band is INCLUSIVE at both ends.
    assertStrict.deepEqual(structureCodes(checkDraft(block(3, 5), { structure: { words: { p10: 15, p90: 300 } } })), []);
    assertStrict.deepEqual(structureCodes(checkDraft(block(3, 5), { structure: { words: { p10: 1, p90: 15 } } })), []);
    // A profile without the helpers is LOUD, never a silent no-warning.
    assertStrict.throws(
      () => writingCheck.checkDraft(block(3, 5), { structure: { words: { p10: 1, p90: 300 } } }),
      /structureApi/,
    );
  });
});
