'use strict';
/**
 * Boot phase: read ~/.memda/BOOT.md, fire one LLM turn, expect BOOT_OK
 * acknowledgement. Port of OpenClaw's gateway/boot.ts (lines 36-100).
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runBootCheck, BOOT_OK_TOKEN, _buildBootPrompt } = require('../loops/boot');

let tmpDir;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-boot-'));
});

after(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

// A role with no stored model row is refused before the client is reached, and this
// file runs no brain -- so the cases that reach the LLM pin an explicit model, which is what they drive.
const BOOT_TEST_MODEL = 'boot-test-model';

function makeMockClient(captured = {}, replyText) {
  return {
    chat: async ({ system, messages }) => {
      captured.system = system;
      captured.messages = messages;
      return { content: replyText ?? `${BOOT_OK_TOKEN}` };
    },
  };
}

describe('runBootCheck', () => {
  test('missing BOOT.md → status:missing, no LLM call', async () => {
    const captured = {};
    const result = await runBootCheck({
      bootPath: path.join(tmpDir, 'absent.md'),
      client: makeMockClient(captured),
    });
    assert.equal(result.status, 'missing');
    assert.equal(captured.system, undefined);
  });

  test('blank BOOT.md → status:empty, no LLM call', async () => {
    const f = path.join(tmpDir, 'blank.md');
    fs.writeFileSync(f, '   \n  \n');
    const captured = {};
    const result = await runBootCheck({ bootPath: f, client: makeMockClient(captured) });
    assert.equal(result.status, 'empty');
    assert.equal(captured.system, undefined);
  });

  test('scaffolding BOOT.md → status:empty, no LLM call', async () => {
    const f = path.join(tmpDir, 'scaffold.md');
    fs.writeFileSync(f, '# Boot tasks\n- [ ]\n## Notes\n');
    const captured = {};
    const result = await runBootCheck({ bootPath: f, client: makeMockClient(captured) });
    assert.equal(result.status, 'empty');
    assert.equal(result.file_status, 'effectively-empty');
  });

  test('content BOOT.md → status:ran, prompt contains user content + BOOT_OK token', async () => {
    const f = path.join(tmpDir, 'content.md');
    const userInstructions = '# On every boot\n- Verify the calendar sync ran in the last hour\n- Tell me yesterday\'s top headline';
    fs.writeFileSync(f, userInstructions);
    const captured = {};
    const result = await runBootCheck({
      bootPath: f,
      model: BOOT_TEST_MODEL,
      client: makeMockClient(captured, `Calendar verified.\n${BOOT_OK_TOKEN}`),
    });
    assert.equal(result.status, 'ran');
    assert.equal(result.acknowledged, true);
    assert.match(captured.system, /BOOT\.md:/);
    assert.match(captured.system, /Verify the calendar sync/);
    assert.match(captured.system, new RegExp(BOOT_OK_TOKEN));
  });

  test('content BOOT.md but model forgets the token → acknowledged:false but status:ran', async () => {
    const f = path.join(tmpDir, 'content2.md');
    fs.writeFileSync(f, '# Today\n- Greet me');
    const result = await runBootCheck({
      bootPath: f,
      model: BOOT_TEST_MODEL,
      client: makeMockClient({}, 'Hi there!'),
    });
    assert.equal(result.status, 'ran');
    assert.equal(result.acknowledged, false);
  });

  test('LLM throws → status:failed, reason:llm-error', async () => {
    const f = path.join(tmpDir, 'content3.md');
    fs.writeFileSync(f, '# Boot\n- something to do');
    const result = await runBootCheck({
      bootPath: f,
      model: BOOT_TEST_MODEL,
      client: { chat: async () => { throw new Error('upstream timeout'); } },
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'llm-error');
    assert.match(result.error, /upstream timeout/);
  });

  test('boot prompt format includes the BOOT_OK token instruction', () => {
    const prompt = _buildBootPrompt('# Sample\n- task');
    assert.match(prompt, new RegExp(`reply with exactly: ${BOOT_OK_TOKEN}`));
    assert.match(prompt, /workspace contract/);
    assert.match(prompt, /# Sample/);
  });
});
