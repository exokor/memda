'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const {
  checkBinAvailable,
  runWithDegradation,
  validateSkillRequirements,
} = require('../skills/skill-validator');

describe('tool degradation (Item G)', () => {
  describe('checkBinAvailable', () => {
    it('returns ok=true for a binary that exists (sh)', () => {
      const r = checkBinAvailable('sh');
      assert.strictEqual(r.ok, true);
    });

    it('returns ok=false for a binary that does not exist', () => {
      const r = checkBinAvailable('this-binary-definitely-does-not-exist-xyz123');
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.missing, 'this-binary-definitely-does-not-exist-xyz123');
      assert.match(r.suggestion, /not on PATH/);
    });

    it('rejects empty/null binName', () => {
      assert.strictEqual(checkBinAvailable('').ok, false);
      assert.strictEqual(checkBinAvailable(null).ok, false);
      assert.strictEqual(checkBinAvailable(undefined).ok, false);
    });
  });

  describe('runWithDegradation', () => {
    it('runs an existing binary and returns stdout', () => {
      const r = runWithDegradation('echo', ['hello']);
      assert.strictEqual(r.ok, true);
      assert.match(r.stdout, /hello/);
    });

    it('returns ok=false when binary is missing (no throw)', () => {
      const r = runWithDegradation('this-binary-definitely-does-not-exist-xyz123');
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.missing, 'this-binary-definitely-does-not-exist-xyz123');
    });

    it('returns ok=false on non-zero exit (no throw)', () => {
      const r = runWithDegradation('sh', ['-c', 'exit 7']);
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.status, 7);
    });

    it('captures stderr on failure', () => {
      const r = runWithDegradation('sh', ['-c', 'echo errmsg >&2; exit 1']);
      assert.strictEqual(r.ok, false);
      assert.match(r.stderr || '', /errmsg/);
    });

    it('honors custom timeout', () => {
      // Sleep 5s with 100ms timeout — should fail
      const r = runWithDegradation('sh', ['-c', 'sleep 5'], { timeout: 100 });
      assert.strictEqual(r.ok, false);
    });
  });

  describe('validateSkillRequirements (existing — sanity preserved)', () => {
    it('passes when no requires field', () => {
      const r = validateSkillRequirements({});
      assert.strictEqual(r.valid, true);
      assert.deepStrictEqual(r.missing, []);
    });

    it('flags missing binaries', () => {
      const r = validateSkillRequirements({
        requires: { bins: ['this-binary-definitely-does-not-exist-xyz123'] },
      });
      assert.strictEqual(r.valid, false);
      assert.strictEqual(r.missing[0].type, 'bin');
    });

    it('flags missing env vars', () => {
      const envName = 'MEMDA_TOTALLY_UNUSED_ENV_VAR_FOR_TEST';
      delete process.env[envName];
      const r = validateSkillRequirements({
        requires: { env: [envName] },
      });
      assert.strictEqual(r.valid, false);
      assert.strictEqual(r.missing[0].type, 'env');
    });
  });
});
