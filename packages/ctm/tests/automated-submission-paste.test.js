'use strict';

// CTM's submission ledger stores the text CTM WROTE into the PTY (never paste-wrapped), while Claude
// Code stores the same multi-line write wrapped in `<pasted_content id="hhhh">`. The hash join is
// one-sided: normalizeSubmissionText unwraps a sole paste block, so a wrapped stored row still hits
// its own ledger row. Ids and texts are invented — no real session id or ledger id appears here.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const {
  AUTOMATED_SOURCES,
  normalizeSubmissionText,
  submissionTextHash,
  createAutomatedSubmissionIndex,
  automatedSubmissionHit,
  setAutomationIndex,
  wiredAutomationHit,
  automationField,
} = require('../lib/automated-submission-index');

const SESSION = 'ctm-paste-fixture';

/** `\n\n<pasted_content id="hhhh">\n<body>\n</pasted_content id="hhhh">\n` — Claude Code's wrapper. */
const wrapped = (body) => `\n\n<pasted_content id="0b1c">\n${body}\n</pasted_content id="0b1c">\n`;

const PROGRAM_BODY = '[program merge] 2 updates - lane a: green\nlane b: queued';

function ledgerDb() {
  const d = new Database(':memory:');
  d.exec(`
    CREATE TABLE ctm_remote_submissions (
      message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, result_json TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE ctm_remote_submission_text (
      message_id TEXT PRIMARY KEY, text TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE program_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload_json TEXT NOT NULL
    );
  `);
  return d;
}

function seedSubmission(d, { messageId, source, text, sessionId = SESSION, updatedAt = 1000 }) {
  const result = source === undefined ? null : JSON.stringify({ source });
  d.prepare('INSERT INTO ctm_remote_submissions (message_id, session_id, result_json, created_at, updated_at) VALUES (?,?,?,?,?)')
    .run(messageId, sessionId, result, updatedAt, updatedAt);
  d.prepare('INSERT INTO ctm_remote_submission_text (message_id, text, created_at) VALUES (?,?,?)')
    .run(messageId, text, updatedAt);
}

test('a wrapped row normalises to the ledger body, and both hash the same', () => {
  assert.equal(normalizeSubmissionText(wrapped(PROGRAM_BODY)), PROGRAM_BODY);
  assert.equal(submissionTextHash(wrapped(PROGRAM_BODY)), submissionTextHash(PROGRAM_BODY));
  // Byte-identical to the PTY-write normalisation on the body itself (CRLF -> LF, then trim).
  assert.equal(normalizeSubmissionText(PROGRAM_BODY), PROGRAM_BODY);
  assert.equal(normalizeSubmissionText('\r\n' + PROGRAM_BODY + '\r\n'), PROGRAM_BODY);
  assert.equal(normalizeSubmissionText(wrapped('\r\n' + PROGRAM_BODY)), PROGRAM_BODY);
});

test('only a SOLE block is unwrapped — anything the owner composed keeps its own hash', () => {
  for (const text of [
    'hi ' + wrapped(PROGRAM_BODY),
    wrapped(PROGRAM_BODY) + '\nthanks',
    wrapped(PROGRAM_BODY) + '\n\n' + wrapped('[program other] 1 update - x'),
    'plain text with no wrapper',
  ]) {
    assert.notEqual(submissionTextHash(text), submissionTextHash(PROGRAM_BODY), JSON.stringify(text.slice(0, 40)));
    assert.equal(normalizeSubmissionText(text), text.replace(/\r\n?/g, '\n').trim());
  }
});

test('the wrapped stored row HITS the ledger row written from the body', () => {
  const d = ledgerDb();
  try {
    seedSubmission(d, { messageId: 'pe-4242', source: 'program-events', text: PROGRAM_BODY });
    const index = createAutomatedSubmissionIndex({ getDb: () => d });

    const hit = automatedSubmissionHit(index, SESSION, wrapped(PROGRAM_BODY));
    assert.ok(hit, 'the wrapped text must still join');
    assert.equal(hit.source, 'program-events');
    assert.equal(hit.messageId, 'pe-4242');

    // The unwrapped row hits too (unchanged behaviour), and a foreign text still misses.
    assert.equal(automatedSubmissionHit(index, SESSION, PROGRAM_BODY)?.messageId, 'pe-4242');
    assert.equal(automatedSubmissionHit(index, SESSION, wrapped(PROGRAM_BODY) + '\nthanks'), null);
    assert.equal(automatedSubmissionHit(index, 'ctm-paste-other-session', wrapped(PROGRAM_BODY)), null);
  } finally {
    d.close();
  }
});

test('automationField tags the wrapped user_prompt row, and only a user_prompt', () => {
  const d = ledgerDb();
  setAutomationIndex(null);
  try {
    seedSubmission(d, { messageId: 'pe-4242', source: 'program-events', text: PROGRAM_BODY });
    setAutomationIndex(createAutomatedSubmissionIndex({ getDb: () => d }));

    assert.deepEqual(
      automationField(SESSION, { kind: 'user_prompt', text: wrapped(PROGRAM_BODY) }),
      { automation: { source: 'program-events', messageId: 'pe-4242', sender: 'program update' } },
    );
    assert.deepEqual(automationField(SESSION, { kind: 'context_note', text: wrapped(PROGRAM_BODY) }), {});
    assert.deepEqual(wiredAutomationHit(SESSION, wrapped(PROGRAM_BODY))?.messageId, 'pe-4242');
  } finally {
    setAutomationIndex(null);
    d.close();
  }
});

test('the ledger source list is still the automated producers only', () => {
  assert.deepEqual([...AUTOMATED_SOURCES].sort(), ['landing-rewake', 'program-events', 'program-lane', 'session-ask']);
});
