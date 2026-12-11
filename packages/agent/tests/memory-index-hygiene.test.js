'use strict';

/**
 * The MEMORY.md index-hygiene tool `packages/agent/bin/memory-index-hygiene.js`.
 *
 *   A fixture dir whose MEMORY.md is ~38,300 bytes / 243 lines with ≥40 entries dated within 7
 *          days placed AFTER the cut: `checkIndex` / `--check --json` exit 1 with `cutLine: 174` and
 *          every recent-after-cut entry listed.
 *   `--write` on that fixture: MEMORY.md ≤ 25,000 bytes and ≤ 200 lines; every recent entry is
 *          inside it; the line multiset of MEMORY.md ∪ MEMORY-ARCHIVE.md (minus the header and the
 *          pinned archive line) equals the original's; a second `--write` moves nothing.
 *   A topic whose body has `Update 12-03: x` newer than its description `11-29 plan`, with an
 *          index line lacking `12-03`, is in `staleIndexLines`; adding `12-03` clears it.
 *
 * Everything runs on synthetic fixtures under os.tmpdir(); NOTHING here reads the owner's live memory
 * directory. Temp dirs are removed in `after()`.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hygiene = require('../bin/memory-index-hygiene.js');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mih-'));
const NOW = '2026-12-04';

/** A line of EXACTLY `byteLen` bytes (utf8), starting with a valid entry and ending with `date`. */
function entryLine(n, byteLen, date) {
  const stem = `note-${String(n).padStart(3, '0')}`;
  const head = `- [${stem}](${stem}.md) — detail `;
  const tail = ` ${date}`;
  const pad = byteLen - Buffer.byteLength(head) - Buffer.byteLength(tail) - 1; // 1 = '\n'
  assert.ok(pad >= 0, `entry line ${byteLen} bytes is too small`);
  return head + 'x'.repeat(pad) + tail;
}

/** A non-entry line padded to exactly `byteLen` bytes (incl. `\n`). */
function padTo(text, byteLen) {
  return text + ' '.repeat(byteLen - 1 - Buffer.byteLength(text));
}

/**
 * The fixture: preamble (4 lines) + entries, 243 lines total, 38,282 bytes. Lines 1..173 are 144
 * bytes each (24,912 cumulative — under 25,000), line 174 pushes over, so `cutLine` is 174. The last
 * 40 entries (lines 204..243) carry dates 12-01..12-04, i.e. within 7 days of NOW and after the cut.
 */
function buildOversizedIndex() {
  const lines = [];
  lines.push(padTo('# Memory', 144));
  lines.push(padTo('', 144));
  lines.push(padTo('Long-term project notes.', 144));
  lines.push(padTo('Entries are newest first.', 144));
  while (lines.length < 173) lines.push(entryLine(lines.length + 1, 144, '10-15'));
  lines.push(entryLine(174, 191, '11-01')); // line 174 = the first line the loader drops
  let n = 174;
  while (lines.length < 243) {
    n += 1;
    const lineNo = lines.length + 1;
    const date = lineNo > 243 - 40 ? ['12-01', '12-02', '12-03', '12-04'][n % 4] : '10-20';
    lines.push(entryLine(n, 191, date));
  }
  return lines.join('\n') + '\n';
}

function writeDir(name, files) {
  const dir = path.join(TMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), content);
  return dir;
}

function captureIo() {
  let out = '';
  let err = '';
  return {
    io: { out: { write: (chunk) => { out += chunk; } }, err: { write: (chunk) => { err += chunk; } } },
    out: () => out,
    err: () => err,
  };
}

function multiset(list) {
  const map = new Map();
  for (const item of list) map.set(item, (map.get(item) || 0) + 1);
  return map;
}

after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe('a 38 KB / 243-line index', () => {
  let text;
  before(() => { text = buildOversizedIndex(); });

  it('checkIndex reports the cut line and every recent entry, then ok=false', () => {
    const result = hygiene.checkIndex({ indexText: text, topics: new Map(), now: NOW });
    assert.equal(result.bytes, 38282);
    assert.equal(result.lines, 243);
    assert.equal(result.cutLine, 174);
    assert.equal(result.over_read_limit, true);
    assert.equal(result.recentAfterCut.length, 40);
    assert.equal(result.staleIndexLines.length, 0);
    assert.equal(result.ok, false);
    for (const entry of result.recentAfterCut) {
      assert.ok(entry.line >= 174, `recent entry on line ${entry.line} must be at/after the cut`);
      assert.match(entry.text, /1[12]-\d\d/);
    }
    // line 174 is the first line the loader drops — it is NOT loaded, so an entry there is "after cut".
    assert.equal(result.recentAfterCut[0].line, 204);
  });

  it('--check --json exits 1 with the same shape', () => {
    const dir = writeDir('check', { 'MEMORY.md': text });
    const cap = captureIo();
    const code = hygiene.main(['--check', '--json', '--dir', dir], cap.io);
    assert.equal(code, 1);
    const parsed = JSON.parse(cap.out());
    assert.equal(parsed.cutLine, 174);
    assert.equal(parsed.recentAfterCut.length, 40);
  });

  it('--write keeps MEMORY.md under budget and preserves every line', () => {
    const dir = writeDir('write', { 'MEMORY.md': text });
    const cap = captureIo();
    assert.equal(hygiene.main(['--write', '--dir', dir], cap.io), 0);

    const memoryText = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');
    const archiveText = fs.readFileSync(path.join(dir, 'MEMORY-ARCHIVE.md'), 'utf8');
    assert.ok(Buffer.byteLength(memoryText, 'utf8') <= hygiene.READ_LIMIT_BYTES, 'MEMORY.md over 25 KB');
    assert.ok(memoryText.split('\n').length - 1 <= hygiene.READ_LIMIT_LINES, 'MEMORY.md over 200 lines');

    // Every entry dated within 7 days is inside the new MEMORY.md.
    const recent = hygiene.checkIndex({ indexText: text, topics: new Map(), now: NOW }).recentAfterCut;
    const memoryLines = memoryText.split('\n');
    for (const entry of recent) assert.ok(memoryLines.includes(entry.text), `missing recent entry: ${entry.line}`);

    // The line multiset of (MEMORY.md ∪ MEMORY-ARCHIVE.md) minus the header and the pinned archive line
    // equals the ORIGINAL MEMORY.md's entry lines.
    const originalEntries = multiset(text.split('\n').filter(hygiene.isEntryLine));
    const combined = memoryLines.concat(archiveText.split('\n')).filter(hygiene.isEntryLine);
    const pinAt = combined.indexOf(hygiene.ARCHIVE_PIN_LINE);
    assert.ok(pinAt >= 0, 'the combined lines must carry the pinned archive line');
    combined.splice(pinAt, 1);
    assert.deepEqual(multiset(combined), originalEntries);
    assert.ok(memoryText.includes(hygiene.ARCHIVE_PIN_LINE), 'MEMORY.md must gain the pinned archive line');
    assert.ok(archiveText.startsWith(hygiene.ARCHIVE_HEADER), 'archive must start with its one-line header');
  });

  it('--write twice moves nothing (byte-identical)', () => {
    const dir = writeDir('idem', { 'MEMORY.md': text });
    hygiene.main(['--write', '--dir', dir], captureIo().io);
    const firstMemory = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');
    const firstArchive = fs.readFileSync(path.join(dir, 'MEMORY-ARCHIVE.md'), 'utf8');
    hygiene.main(['--write', '--dir', dir], captureIo().io);
    assert.equal(fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8'), firstMemory);
    assert.equal(fs.readFileSync(path.join(dir, 'MEMORY-ARCHIVE.md'), 'utf8'), firstArchive);
  });
});

describe('stale index lines', () => {
  const topics = new Map([
    ['drifted', { description: '11-29 plan doc', body: 'Notes.\nUpdate 12-03: db.sqlite SHRINK DONE 9.0→2.0 GB\n' }],
  ]);

  it('an index line carrying none of the topic\'s newest dates is stale', () => {
    const lacking = hygiene.checkIndex({ indexText: '- [Drifted](drifted.md) — plan from 11-29\n', topics, now: NOW });
    assert.equal(lacking.staleIndexLines.length, 1);
    assert.equal(lacking.staleIndexLines[0].stem, 'drifted');
  });

  it('adding the newest date clears it', () => {
    const carrying = hygiene.checkIndex({ indexText: '- [Drifted](drifted.md) — plan from 11-29, update 12-03\n', topics, now: NOW });
    assert.equal(carrying.staleIndexLines.length, 0);
  });

  it('the leading `stem:` form is recognised too', () => {
    const leading = hygiene.checkIndex({ indexText: '- drifted: plan from 11-29\n', topics, now: NOW });
    assert.equal(leading.staleIndexLines.length, 1);
  });

  it('a topic whose newest line is not newer than the description is never stale', () => {
    const quiet = new Map([['quiet', { description: '12-05 latest', body: 'Update 12-03: older\n' }]]);
    const result = hygiene.checkIndex({ indexText: '- [Quiet](quiet.md) — nothing\n', topics: quiet, now: NOW });
    assert.equal(result.staleIndexLines.length, 0);
  });
});

describe('probes: shapes the acceptance text does not name', () => {
  it('probe: exactly 200 lines under 25 KB is ok with cutLine 201', () => {
    const lines = [];
    for (let i = 0; i < 200; i += 1) lines.push(`- [n${i}](n${i}.md) — ${'y'.repeat(50)} 10-01`);
    const result = hygiene.checkIndex({ indexText: `${lines.join('\n')}\n`, topics: new Map(), now: NOW });
    assert.equal(result.lines, 200);
    assert.ok(result.bytes < hygiene.READ_LIMIT_BYTES);
    assert.equal(result.cutLine, 201);
    assert.equal(result.over_read_limit, false);
    assert.equal(result.ok, true);
  });

  it('probe: multibyte UTF-8 near the 25 KB boundary counts BYTES, not characters', () => {
    const lines = ['# 中文记忆']; // 3-byte chars
    while (Buffer.byteLength(`${lines.join('\n')}\n`, 'utf8') <= 24000) lines.push(`- [m](m.md) — 中文内容 ${'z'.repeat(60)}`);
    const text = `${lines.join('\n')}\n`;
    const result = hygiene.checkIndex({ indexText: text, topics: new Map(), now: NOW });
    assert.equal(result.bytes, Buffer.byteLength(text, 'utf8'));
    assert.ok(result.bytes > 24000);
    // The reported cut must equal an independent byte walk of raw lines.
    const raw = text.match(/[^\n]*\n|[^\n]+/g);
    let cum = 0;
    let expected = 201;
    for (let i = 0; i < raw.length; i += 1) {
      cum += Buffer.byteLength(raw[i], 'utf8');
      if (cum > hygiene.READ_LIMIT_BYTES) { expected = Math.min(i + 1, 201); break; }
    }
    assert.equal(result.cutLine, expected);
  });

  it('probe: an existing MEMORY-ARCHIVE.md keeps its prior lines and their order', () => {
    const lines = [];
    for (let i = 0; i < 250; i += 1) lines.push(entryLine(i + 1, 150, '10-01'));
    const prior = '# Memory archive\n- [old](old.md) — an old line\n';
    const result = hygiene.rewriteIndex({ indexText: `${lines.join('\n')}\n`, archiveText: prior, now: NOW });
    assert.ok(result.archiveText.startsWith(prior), 'prior archive content is never rewritten or reordered');
    assert.ok(result.archived > 0);
    assert.ok(result.after_bytes <= hygiene.READ_LIMIT_BYTES);
  });

  it('probe: CRLF line endings are measured and preserved', () => {
    const lines = [];
    for (let i = 0; i < 250; i += 1) lines.push(`- [c${i}](c${i}.md) — ${'r'.repeat(140)} 10-01`);
    const text = `${lines.join('\r\n')}\r\n`;
    const check = hygiene.checkIndex({ indexText: text, topics: new Map(), now: NOW });
    assert.equal(check.lines, 250);
    const written = hygiene.rewriteIndex({ indexText: text, archiveText: null, now: NOW });
    assert.ok(written.memoryText.includes('\r\n'), 'CRLF must be preserved');
    const again = hygiene.rewriteIndex({ indexText: written.memoryText, archiveText: written.archiveText, now: NOW });
    assert.equal(again.memoryText, written.memoryText);
  });

  it('probe: pinned MEMORY- lines stay at the top in their original order', () => {
    const text = [
      '# Memory',
      '- [Index](MEMORY-INDEX.md) — the index of indexes',
      '- [Newer](newer.md) — 12-04',
      '- [Older](older.md) — 11-01',
      '',
    ].join('\n');
    const result = hygiene.rewriteIndex({ indexText: text, archiveText: null, now: NOW });
    const out = result.memoryText.split('\n');
    assert.equal(out[1], '- [Index](MEMORY-INDEX.md) — the index of indexes');
    assert.ok(result.memoryText.includes(hygiene.ARCHIVE_PIN_LINE));
    // dated entries are newest-first: newer before older
    assert.ok(out.indexOf('- [Newer](newer.md) — 12-04') < out.indexOf('- [Older](older.md) — 11-01'));
  });

  it('probe: usage errors exit 2', () => {
    const cap = captureIo();
    assert.equal(hygiene.main(['--check'], cap.io), 2); // no --dir
    assert.equal(hygiene.main(['--dir', TMP_ROOT], cap.io), 2); // no mode
    assert.equal(hygiene.main(['--write', '--dir', TMP_ROOT, '--now', 'nope'], cap.io), 2); // bad --now
    assert.equal(hygiene.main(['--check', '--dir', path.join(TMP_ROOT, 'does-not-exist')], cap.io), 2); // missing index
  });
});
