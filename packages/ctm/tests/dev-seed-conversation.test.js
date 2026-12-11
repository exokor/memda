'use strict';

// Pure-generator + guard tests for bin/dev-seed-conversation.js (the dev-only Conv-view seeder).
// No server, no fs writes: only the deterministic transcript builder and the target guard.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  assertDevTarget, createRng, solidPng, generateTranscript, parseArgs, DEFAULTS,
} = require('../bin/dev-seed-conversation');

const SID = '11111111-2222-4333-8444-555555555555';

function humanPrompts(lines) {
  return lines.filter((l) => l.type === 'user' && !l.isMeta && !l.isCompactSummary
    && !(Array.isArray(l.message.content) && l.message.content.some((c) => c.type === 'tool_result')));
}

describe('dev-seed-conversation generator', () => {
  it('is deterministic for the same seed and differs for another seed', () => {
    const a = generateTranscript({ turns: 30, images: 2, seed: 7, sessionId: SID, cwd: '/w' });
    const b = generateTranscript({ turns: 30, images: 2, seed: 7, sessionId: SID, cwd: '/w' });
    const c = generateTranscript({ turns: 30, images: 2, seed: 8, sessionId: SID, cwd: '/w' });
    assert.equal(JSON.stringify(a.lines), JSON.stringify(b.lines));
    assert.notEqual(JSON.stringify(a.lines), JSON.stringify(c.lines));
  });

  it('emits the requested turns, images and compactions with bounded per-turn shape', () => {
    const { lines, stats, imagePrompts } = generateTranscript({ turns: 60, images: 4, seed: 3, sessionId: SID, cwd: '/w' });
    assert.equal(stats.turns, 60);
    assert.equal(humanPrompts(lines).length, 60);
    assert.equal(stats.images, 4);
    assert.equal(imagePrompts.length, 4);
    const imageBlocks = lines.filter((l) => Array.isArray(l.message?.content) && l.message.content.some((c) => c.type === 'image'));
    assert.equal(imageBlocks.length, 4);
    imageBlocks.forEach((l, i) => assert.match(l.message.content[0].text, new RegExp(`^\\[Image #${i + 1}\\] `)));
    assert.equal(stats.compactions, 3);
    assert.equal(lines.filter((l) => l.type === 'system' && l.subtype === 'compact_boundary').length, 3);
    assert.equal(lines.filter((l) => l.isCompactSummary === true).length, 3);
    assert.ok(stats.contextNotes > 0, 'some turns carry context notes');
    assert.ok(stats.failedTools > 0 && stats.failedTools < stats.toolCalls, 'some, not all, tool calls fail');
    for (const ms of stats.durationsMs) assert.ok(ms >= 5000 && ms <= 900000, `duration ${ms} out of range`);
    assert.ok(stats.thinking <= 60 * 5 && stats.toolCalls <= 60 * 8);
    // every line carries the session id and a strictly chained parentUuid (boundaries restart the chain)
    lines.forEach((l, i) => {
      assert.equal(l.sessionId, SID);
      if (i > 0 && l.subtype !== 'compact_boundary') assert.equal(l.parentUuid, lines[i - 1].uuid);
    });
    // tool_result rows answer the tool_use immediately before them
    lines.forEach((l, i) => {
      const tr = Array.isArray(l.message?.content) && l.message.content.find((c) => c.type === 'tool_result');
      if (tr) assert.equal(lines[i - 1].message.content[0].id, tr.tool_use_id);
    });
    // timestamps never go backwards
    const times = lines.map((l) => Date.parse(l.timestamp));
    for (let i = 1; i < times.length; i += 1) assert.ok(times[i] >= times[i - 1], `timestamp regressed at ${i}`);
  });

  it('defaults to 240 turns and 6 images', () => {
    assert.equal(DEFAULTS.turns, 240);
    assert.equal(DEFAULTS.images, 6);
    const { stats } = generateTranscript({ sessionId: SID, imagePng: () => Buffer.from('x') });
    assert.equal(stats.turns, 240);
    assert.equal(stats.images, 6);
  });

  it('builds a valid 800x500 PNG', () => {
    const png = solidPng(800, 500, [10, 20, 30]);
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR');
    assert.equal(png.readUInt32BE(16), 800);
    assert.equal(png.readUInt32BE(20), 500);
    assert.ok(png.length < 64 * 1024, 'solid PNG stays small');
  });

  it('PRNG is seeded', () => {
    const a = createRng(42); const b = createRng(42);
    assert.deepEqual([a.next(), a.next(), a.uuid()], [b.next(), b.next(), b.uuid()]);
  });
});

describe('dev-seed-conversation guard', () => {
  it('refuses the primary ports', () => {
    assert.throws(() => assertDevTarget({ port: 3456, dataDir: '/tmp/memda-dev-3456' }), /primary/);
    assert.throws(() => assertDevTarget({ port: 3457, dataDir: '/tmp/memda-dev-4402' }), /primary/);
  });
  it('refuses a non-dev data dir', () => {
    for (const dir of [`${require('node:os').homedir()}/.memda/data`, '/tmp/other', '/tmp/memda-dev-', '/tmp/memda-dev-4402/../x', '']) {
      assert.throws(() => assertDevTarget({ port: 4402, dataDir: dir }), /refusing/, dir);
    }
  });
  it('accepts a dev instance target', () => {
    assert.deepEqual(assertDevTarget({ port: '4402', dataDir: '/tmp/memda-dev-4402' }), { port: 4402, dataDir: '/tmp/memda-dev-4402' });
  });
  it('parseArgs defaults the data dir from the port and requires --port', () => {
    assert.equal(parseArgs(['--port', '4402']).dataDir, '/tmp/memda-dev-4402');
    assert.throws(() => parseArgs([]), /usage/);
    assert.throws(() => parseArgs(['--port', '4402', '--bogus']), /unknown argument/);
  });
});
