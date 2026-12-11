'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const retention = require('../lib/transcript-retention-check');

let dir;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-')); });
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
test.beforeEach(() => retention._resetCacheForTest());

function write(name, text) { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; }
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const paths = (user, local = path.join(dir, 'none-local.json')) => ({ claudeSettingsPath: user, claudeLocalSettingsPath: local, managedSettingsPath: '' });

test('30 warns naming the file, 99999 is ok, no file defaults to 30', () => {
  const f30 = write('s30.json', '{"cleanupPeriodDays":30}');
  const r30 = retention.readClaudeRetention(paths(f30));
  assert.deepEqual(r30, { days: 30, source: 'user', file: f30 });
  const warn = retention.buildTranscriptRetentionCheck({ retention: r30, counts: { archived: 4 } });
  assert.equal(warn.state, 'warning');
  assert.equal(warn.method, 'transcript_retention');
  assert.ok(warn.detail.includes('s30.json'));
  assert.equal(warn.counts.archived, 4);
  assert.ok(!/pin|survivor|lost/i.test(warn.detail), 'the detail names archived, trashed and cold transcripts only');
  const f99 = write('s99.json', '{"cleanupPeriodDays":99999}');
  assert.equal(retention.buildTranscriptRetentionCheck({ retention: retention.readClaudeRetention(paths(f99)) }).state, 'ok');
  const none = retention.readClaudeRetention(paths(path.join(dir, 'missing.json')));
  assert.equal(none.days, 30);
  assert.equal(none.source, 'default');
});

test('unreadable JSON is an error record, never a throw from the collector', async () => {
  const bad = write('bad.json', '{nope');
  assert.throws(() => retention.readClaudeRetention(paths(bad)), { code: 'retention_settings_unreadable' });
  const rec = await retention.collectTranscriptRetentionCheck({ runOwnerOp: async () => [], paths: paths(bad) });
  assert.equal(rec.state, 'error');
  assert.ok(rec.detail.includes('bad.json'));
});

test('local settings outrank user settings', () => {
  const user = write('u.json', '{"cleanupPeriodDays":30}');
  const local = write('l.json', '{"cleanupPeriodDays":500}');
  assert.equal(retention.readClaudeRetention(paths(user, local)).source, 'local');
});

test('the check only reads (bytes unchanged)', async () => {
  const f = write('ro.json', '{"cleanupPeriodDays":30}\n');
  const before = sha(f);
  await retention.collectTranscriptRetentionCheck({
    runOwnerOp: async () => [{ state: 'archived', n: 2 }, { state: 'cold', n: 1 }, { state: 'original_trashed', n: 3 }],
    paths: paths(f),
  });
  assert.equal(sha(f), before);
});

test('collector folds manifest counts and survives a slow or failing owner', async () => {
  const f = write('c.json', '{"cleanupPeriodDays":99999}');
  const ok = await retention.collectTranscriptRetentionCheck({
    runOwnerOp: async (op, payload) => { assert.equal(op, 'transcriptManifestOp'); assert.equal(payload.method, 'countsByState'); return [{ state: 'archived', n: 5 }, { state: 'original_trashed', n: 2 }, { state: 'survivor', n: 1 }, { state: 'pinned', n: 4 }]; },
    paths: paths(f),
  });
  assert.deepEqual(ok.counts, { archived: 5, cold: 0, trashed: 2 });
  const slow = await retention.collectTranscriptRetentionCheck({ runOwnerOp: () => new Promise(() => {}), budgetMs: 20, paths: paths(f) });
  assert.equal(slow.state, 'error');
  const fail = await retention.collectTranscriptRetentionCheck({ runOwnerOp: async () => { throw new Error('owner down'); }, paths: paths(f) });
  assert.match(fail.detail, /owner down/);
});

test('launch helper: explicit value only, cached, no user source', () => {
  const f = write('l2.json', '{"cleanupPeriodDays":1234}');
  assert.equal(retention.effectiveCleanupPeriodDays(paths(f)), 1234);
  fs.writeFileSync(f, '{"cleanupPeriodDays":5}');
  assert.equal(retention.effectiveCleanupPeriodDays(paths(f)), 1234, 'cached for 60 s');
  retention._resetCacheForTest();
  assert.equal(retention.effectiveCleanupPeriodDays(paths(path.join(dir, 'absent.json'))), null);
  assert.deepEqual(retention.launchArgs(['project', 'local'], 40), ['--settings', '{"cleanupPeriodDays":40}']);
  assert.deepEqual(retention.launchArgs(['user', 'project'], 40), []);
  assert.deepEqual(retention.launchArgs(['project'], null), []);
});
