'use strict';

// Both AES-256-GCM envelopes in this project must pin the
// authentication tag to the full 128 bits (`authTagLength: 16`). Node otherwise
// accepts a *truncated* tag when deciphering, so an attacker with a 4-byte forgery
// (2^32 guesses) can pass authentication.
//
// This test exercises each module through its own exported functions: the
// prompt-purge store through createPurgeIntent/readPurgeIntent (and the job
// envelope), the runtime goal input keyring through protect/reveal. A 4-byte
// truncated tag must be refused by the decipher path of BOTH modules.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const {
  createPurgeIntent,
  readPurgeIntent,
  readPurgeJob,
  startPurgeJob,
} = require('../lib/prompt-purge-store');
const { createRuntimeGoalInputKeyring } = require('../lib/runtime-goal-input-keyring');

const KEY = Buffer.alloc(32, 7);
const GCM_TAG_BYTES = 16;

function purgeFixture() {
  const db = new Database(':memory:');
  // The purge kernel tables are created lazily by ensureConversationKernelTables();
  // only the session row has to pre-exist.
  db.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, content_generation INTEGER NOT NULL DEFAULT 1)');
  db.prepare('INSERT INTO ctm_sessions(id) VALUES (?)').run('ctm-1');
  return db;
}

function purgeClosure() {
  return { ctmSessionIds: ['ctm-1'], sourceMessageIds: [], turns: [], attempts: [], impact: { versions: 1 } };
}

test('prompt purge intent round-trips with a full 16-byte GCM tag', () => {
  const db = purgeFixture();
  const intent = createPurgeIntent(db, purgeClosure(), { masterKey: KEY, now: 1000 });
  const stored = db.prepare('SELECT * FROM conversation_purge_intents WHERE intent_id=?').get(intent.intentId);
  assert.equal(stored.payload_tag.length, GCM_TAG_BYTES, 'payload tag must be the full 128 bits');
  const read = readPurgeIntent(db, intent.intentId, { masterKey: KEY, now: 1001 });
  assert.deepEqual(read.closure.ctmSessionIds, ['ctm-1']);
  assert.equal(read.generationEtag, intent.generationEtag);
});

test('prompt purge intent with a 4-byte truncated tag is refused', () => {
  const db = purgeFixture();
  const intent = createPurgeIntent(db, purgeClosure(), { masterKey: KEY, now: 1000 });
  const tag = db.prepare('SELECT payload_tag FROM conversation_purge_intents WHERE intent_id=?')
    .get(intent.intentId).payload_tag;
  db.prepare('UPDATE conversation_purge_intents SET payload_tag=? WHERE intent_id=?')
    .run(Buffer.from(tag).subarray(0, 4), intent.intentId);
  assert.throws(
    () => readPurgeIntent(db, intent.intentId, { masterKey: KEY, now: 1001 }),
    /authentication tag|Unsupported state|unable to authenticate/i,
  );
});

test('prompt purge job closure with a 4-byte truncated tag is refused', () => {
  const db = purgeFixture();
  const intent = createPurgeIntent(db, purgeClosure(), { masterKey: KEY, now: 1000 });
  const job = startPurgeJob(db, intent.intentId, {
    masterKey: KEY, ifMatch: intent.generationEtag, idempotencyKey: 'gcm-job', now: 1100,
  });
  assert.equal(readPurgeJob(db, job.jobId, { masterKey: KEY }).closure.ctmSessionIds[0], 'ctm-1');
  const tag = db.prepare('SELECT closure_tag FROM conversation_purge_jobs WHERE job_id=?')
    .get(job.jobId).closure_tag;
  db.prepare('UPDATE conversation_purge_jobs SET closure_tag=? WHERE job_id=?')
    .run(Buffer.from(tag).subarray(0, 4), job.jobId);
  assert.throws(
    () => readPurgeJob(db, job.jobId, { masterKey: KEY }),
    /authentication tag|Unsupported state|unable to authenticate/i,
  );
});

test('runtime goal input keyring round-trips with a full 16-byte GCM tag', () => {
  const keyring = createRuntimeGoalInputKeyring({
    activeKid: 'kid-1', keys: { 'kid-1': Buffer.alloc(32, 9).toString('base64') },
  });
  const envelope = keyring.protect({ text: 'durable answer' }, 'goal-aad');
  assert.equal(Buffer.from(envelope.tag, 'base64').length, GCM_TAG_BYTES, 'envelope tag must be the full 128 bits');
  assert.deepEqual(keyring.reveal(envelope, 'goal-aad'), { text: 'durable answer' });
});

test('runtime goal input keyring refuses a 4-byte truncated tag', () => {
  const keyring = createRuntimeGoalInputKeyring({
    activeKid: 'kid-1', keys: { 'kid-1': Buffer.alloc(32, 9).toString('base64') },
  });
  const envelope = keyring.protect({ text: 'durable answer' }, 'goal-aad');
  const truncated = { ...envelope, tag: Buffer.from(envelope.tag, 'base64').subarray(0, 4).toString('base64') };
  assert.throws(
    () => keyring.reveal(truncated, 'goal-aad'),
    /authentication tag|Unsupported state|unable to authenticate/i,
  );
});
