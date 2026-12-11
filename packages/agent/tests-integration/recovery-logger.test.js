'use strict';
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-recov-log-'));
const ORIGINAL_DATA_DIR = process.env.MEMDA_DATA_DIR;
process.env.MEMDA_DATA_DIR = TMP_DIR;

let logger;

describe('recovery-logger (cross-cutting infra)', () => {
  before(() => {
    delete require.cache[require.resolve('../lib/recovery-logger')];
    logger = require('../lib/recovery-logger');
  });

  after(() => {
    logger.shutdown();
    if (ORIGINAL_DATA_DIR) process.env.MEMDA_DATA_DIR = ORIGINAL_DATA_DIR;
    else delete process.env.MEMDA_DATA_DIR;
    delete process.env.MEMDA_RECOVERY_LOG;
    delete process.env.MEMDA_RECOVERY_LOG_LEVEL;
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
  });

  beforeEach(() => {
    delete process.env.MEMDA_RECOVERY_LOG;
    delete process.env.MEMDA_RECOVERY_LOG_LEVEL;
    logger.shutdown();
    try { fs.rmSync(path.join(TMP_DIR, 'recovery.log'), { force: true }); } catch {}
    try { fs.rmSync(path.join(TMP_DIR, 'recovery.log.1'), { force: true }); } catch {}
  });

  it('writes a JSONL line with required fields', async () => {
    logger.info('test-component', 'sample_event', {
      details: { a: 1 },
      duration_ms: 42,
    });
    logger.shutdown(); // force flush

    const lines = fs.readFileSync(path.join(TMP_DIR, 'recovery.log'), 'utf8')
      .split('\n').filter(Boolean);
    assert.strictEqual(lines.length, 1);
    const obj = JSON.parse(lines[0]);
    assert.strictEqual(obj.level, 'info');
    assert.strictEqual(obj.component, 'test-component');
    assert.strictEqual(obj.event, 'sample_event');
    assert.strictEqual(obj.duration_ms, 42);
    assert.deepStrictEqual(obj.details, { a: 1 });
    assert.match(obj.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  it('readRecent returns parsed entries with limit', () => {
    for (let i = 0; i < 10; i++) {
      logger.info('reader-test', 'evt', { details: { i } });
    }
    const recent5 = logger.readRecent(5);
    assert.strictEqual(recent5.length, 5);
    assert.strictEqual(recent5[0].details.i, 5);
    assert.strictEqual(recent5[4].details.i, 9);
  });

  it('respects MEMDA_RECOVERY_LOG=0 (silent disable)', () => {
    process.env.MEMDA_RECOVERY_LOG = '0';
    logger.info('disabled-test', 'should_not_write', {});
    logger.shutdown();
    const exists = fs.existsSync(path.join(TMP_DIR, 'recovery.log'));
    if (exists) {
      const content = fs.readFileSync(path.join(TMP_DIR, 'recovery.log'), 'utf8');
      assert.ok(!content.includes('disabled-test'), 'should not have written when disabled');
    }
  });

  it('filters by minimum level', () => {
    process.env.MEMDA_RECOVERY_LOG_LEVEL = 'warn';
    logger.info('lvl-test', 'info_event');
    logger.warn('lvl-test', 'warn_event');
    logger.error('lvl-test', 'error_event');
    logger.shutdown();
    const lines = fs.readFileSync(path.join(TMP_DIR, 'recovery.log'), 'utf8')
      .split('\n').filter(Boolean);
    const events = lines.map(l => JSON.parse(l).event);
    assert.ok(!events.includes('info_event'));
    assert.ok(events.includes('warn_event'));
    assert.ok(events.includes('error_event'));
  });

  it('rotates when file exceeds 10MB', () => {
    // Pre-create a fake oversized log file
    const target = path.join(TMP_DIR, 'recovery.log');
    fs.writeFileSync(target, 'x'.repeat(11 * 1024 * 1024));
    // Trigger logger which should detect oversized and rotate
    logger.info('rotation-test', 'after_rotate', { details: { fresh: true } });
    logger.shutdown();
    assert.ok(fs.existsSync(`${target}.1`), 'rotated file should exist');
    // The new file should contain only our fresh entry
    const fresh = fs.readFileSync(target, 'utf8').split('\n').filter(Boolean);
    assert.strictEqual(fresh.length, 1);
    assert.strictEqual(JSON.parse(fresh[0]).event, 'after_rotate');
  });

  it('does not throw on bad input', () => {
    assert.doesNotThrow(() => logger.logEvent(null));
    assert.doesNotThrow(() => logger.logEvent(undefined));
    assert.doesNotThrow(() => logger.logEvent({}));
    assert.doesNotThrow(() => logger.logEvent({ level: 'totally-invalid', component: 'x', event: 'y' }));
  });

  it('getStats reports written + bufferDepth', () => {
    logger.info('stats-test', 'evt1');
    logger.info('stats-test', 'evt2');
    const before = logger.getStats();
    assert.ok(before.bufferDepth >= 0);
    logger.shutdown();
    const after = logger.getStats();
    assert.ok(after.written >= 2);
  });

  it('preserves all metadata fields when present', () => {
    logger.warn('meta-test', 'multi_field', {
      skill: 'my-skill',
      profile: 'work-slack',
      channel: 'telegram',
      duration_ms: 1500,
      details: { reason: 'rate_limit', attempt: 2 },
    });
    logger.shutdown();
    const lines = fs.readFileSync(path.join(TMP_DIR, 'recovery.log'), 'utf8')
      .split('\n').filter(Boolean);
    const obj = JSON.parse(lines[0]);
    assert.strictEqual(obj.skill, 'my-skill');
    assert.strictEqual(obj.profile, 'work-slack');
    assert.strictEqual(obj.channel, 'telegram');
    assert.strictEqual(obj.duration_ms, 1500);
    assert.deepStrictEqual(obj.details, { reason: 'rate_limit', attempt: 2 });
  });
});
