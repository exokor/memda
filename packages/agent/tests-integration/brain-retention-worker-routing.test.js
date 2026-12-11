'use strict';

// The hourly brain-retention job runs in the runtime worker, whose brain is read-only. The
// sweep must be delivered to the brain owner (brainCall), not run on the read-only handle
// (where every DELETE threw and was swallowed into an `err:` string). Isolated temp brain.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const parentBrainOwner = require('../lib/parent-brain-owner-client');

let dir;
let savedEnv;
let savedAvailable;
let savedCall;
const calls = [];

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-retention-routing-'));
  const dbPath = path.join(dir, 'retain.db');
  try { brain.closeDb(true); } catch (e) { /* expected: no brain open yet */ }
  brain.initDb(dbPath); // creates the schema; then reopen read-only like the runtime worker
  brain.setKv('embedding:active_model', 'nomic-embed-text');
  require('../embeddings').createEmbeddingTables(); // false when sqlite-vec is unavailable: the orphan sweep then no-ops
  brain.closeDb(true);
  savedEnv = process.env.MEMDA_BRAIN_OPEN;
  process.env.MEMDA_BRAIN_OPEN = 'readonly';
  brain.initReadonlyDb(dbPath);
  assert.equal(brain.getDb().readonly, true, 'precondition: brain is read-only');
  savedAvailable = parentBrainOwner.isAvailable;
  savedCall = parentBrainOwner.brainCall;
  parentBrainOwner.isAvailable = () => true;
  parentBrainOwner.brainCall = async (method, args) => { calls.push([method, args]); return 0; };
});

after(() => {
  parentBrainOwner.isAvailable = savedAvailable;
  parentBrainOwner.brainCall = savedCall;
  if (savedEnv === undefined) delete process.env.MEMDA_BRAIN_OPEN; else process.env.MEMDA_BRAIN_OPEN = savedEnv;
  try { brain.closeDb(true); } catch (e) { /* expected: already closed */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* expected: best-effort temp cleanup */ }
});

test('brain-retention worker job routes each table to the brain owner as its own op when the brain is read-only', async () => {
  const { runSchedulerJob } = require('../lib/scheduler-worker-jobs');
  const result = await runSchedulerJob('brain-retention', {});
  assert.doesNotMatch(JSON.stringify(result), /err:/, 'no per-table err: strings');
  // One short owner op per owner-run table (never a single nine-prune op), same order as the TTL table.
  const ownerKeys = brain.BRAIN_RETENTION_STEPS.filter((step) => step.owner).map((step) => step.key);
  assert.equal(ownerKeys.length, 6);  // initiative_log + task_runs dropped in migration 97
  assert.deepEqual(calls.filter(([m]) => m === 'runBrainRetentionStep'), ownerKeys.map((key) => ['runBrainRetentionStep', [key, {}]]),
    'exactly one owner call per table, through brainCall, not run on the read-only handle');
  assert.equal(calls.some(([m]) => m === 'runBrainRetention'), false, 'the all-tables op is not used by the job');
  assert.equal(calls.every(([m]) => ['runBrainRetentionStep', 'embeddingsDeleteForEntity'].includes(m)), true,
    'orphan embeddings reach the owner only as per-entity embeddingsDeleteForEntity ops');
});

test('a failing table is reported as err: for that table only and the sweep continues', async () => {
  const outcome = await brain.brainRetentionJob(async (method, key) => {
    if (key === 'activity_log') throw new Error('boom');
    return 3;
  });
  assert.equal(outcome.activity_log, 'err:boom');
  assert.equal(outcome.pending_questions, 3);
  assert.equal(outcome.model_usage_ledger, 3);
  assert.deepEqual(Object.keys(outcome), brain.BRAIN_RETENTION_STEPS.map((step) => step.key));
});
