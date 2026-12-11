'use strict';

const { afterEach, describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mail-lock-test-'));
process.env.MEMDA_MAIL_LOCK_PATH = path.join(tmpRoot, 'mail.lock');
process.env.MEMDA_MAIL_COOLDOWN_PATH = path.join(tmpRoot, 'mail-cooldown.json');
delete require.cache[require.resolve('../tools/local-tools')];

const {
  acquireMailAutomationLock,
  releaseMailAutomationLock,
  getMailAutomationCooldown,
  setMailAutomationCooldown,
  clearMailAutomationCooldown,
  withMailAutomationLock,
  MAIL_AUTOMATION_LOCK_PATH,
  MAIL_AUTOMATION_COOLDOWN_PATH,
} = require('../tools/local-tools');

function cleanup() {
  for (const file of [MAIL_AUTOMATION_LOCK_PATH, MAIL_AUTOMATION_COOLDOWN_PATH]) {
    try { fs.unlinkSync(file); } catch {}
  }
}

afterEach(cleanup);

describe('Mail automation host lock', () => {
  it('serializes Mail AppleEvent work across callers', () => {
    const first = acquireMailAutomationLock('mail_search');
    assert.strictEqual(first.ok, true);

    const second = acquireMailAutomationLock('mail_messages');
    assert.strictEqual(second.ok, false);
    assert.strictEqual(second.reason, 'busy');
    assert.strictEqual(second.operation, 'mail_search');

    releaseMailAutomationLock(first);
    const third = acquireMailAutomationLock('mail_messages');
    assert.strictEqual(third.ok, true);
    releaseMailAutomationLock(third);
  });

  it('blocks Mail automation during cooldown without running the action', async () => {
    setMailAutomationCooldown('previous Mail JXA timeout', 'mail_search');
    const cooldown = getMailAutomationCooldown();
    assert.ok(cooldown);

    let ran = false;
    const result = await withMailAutomationLock('mail_messages', async () => {
      ran = true;
      return { count: 1, messages: [] };
    });

    assert.strictEqual(ran, false);
    assert.strictEqual(result.count, 0);
    assert.strictEqual(result.mail_automation.blocked, true);
    assert.strictEqual(result.mail_automation.reason, 'cooldown');
    clearMailAutomationCooldown();
  });

  it('recovers stale legacy pid locks', () => {
    fs.writeFileSync(MAIL_AUTOMATION_LOCK_PATH, '999999', { mode: 0o644 });

    const lock = acquireMailAutomationLock('mail_search');
    assert.strictEqual(lock.ok, true);
    releaseMailAutomationLock(lock);
  });

  it('preserves live legacy pid locks', () => {
    fs.writeFileSync(MAIL_AUTOMATION_LOCK_PATH, String(process.pid), { mode: 0o644 });

    const lock = acquireMailAutomationLock('mail_search');
    assert.strictEqual(lock.ok, false);
    assert.strictEqual(lock.reason, 'busy');
    assert.strictEqual(lock.pid, process.pid);
    assert.strictEqual(fs.readFileSync(MAIL_AUTOMATION_LOCK_PATH, 'utf8'), String(process.pid));
  });
});
