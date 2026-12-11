'use strict';
const S = require('../state');
const pmkFixture = require('../parts/01-mk-fixture');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');



// A tampered signature, a cross-scope (other lead) cursor, and a wrong secret are all
// cursor_expired, never a silent re-read from byte 0.
test('tampered, cross-lead, and wrong-secret cursors are refused as cursor_expired', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-cursor-');
  const transcriptPath = path.join(dir, 'agent-cursor.jsonl');
  pmkFixture.writeJsonl(transcriptPath, Array.from({ length: 150 }, (_, i) => ({ type: 'user', message: { role: 'user', content: `c-${i}` }, uuid: `u${i}` })));
  const target = pmkFixture.claudeTarget({ id: 'agent-cursor', transcriptPath });
  const secret = pmkFixture.pageSecret('k1');
  const first = await readNativeSubagentReviewPage(target, { cursor: '', cursorSecret: secret });
  assert.equal(typeof first.nextCursor, 'string');

  // Tamper: flip one character of the signed token.
  const tampered = first.nextCursor.slice(0, -1) + (first.nextCursor.endsWith('A') ? 'B' : 'A');
  await assert.rejects(readNativeSubagentReviewPage(target, { cursor: tampered, cursorSecret: secret }),
    (err) => { pmkFixture.assertTypedError(err, ['cursor_expired']); return true; });

  // Cross-lead: the same token presented for a different lead scope.
  await assert.rejects(readNativeSubagentReviewPage({ ...target, leadId: 'lead-2' }, { cursor: first.nextCursor, cursorSecret: secret }),
    (err) => { pmkFixture.assertTypedError(err, ['cursor_expired']); return true; });

  // Wrong secret: a valid-looking token under a different HMAC key.
  await assert.rejects(readNativeSubagentReviewPage(target, { cursor: first.nextCursor, cursorSecret: pmkFixture.pageSecret('WRONG') }),
    (err) => { pmkFixture.assertTypedError(err, ['cursor_expired']); return true; });

  // Control: the untouched cursor still reads its own next page.
  const second = await readNativeSubagentReviewPage(target, { cursor: first.nextCursor, cursorSecret: secret });
  assert.equal(second.state, 'ready');
});

// An append that preserves identity keeps the cursor valid; an equal-size rewrite with a new
// mtime, and a truncation, both expire it. A fresh (cursor-less) read sees the new EOF.
test('append keeps identity, same-size rewrite and truncation expire, refresh sees new EOF', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-mutate-');
  const transcriptPath = path.join(dir, 'agent-mutate.jsonl');
  const base = Array.from({ length: 150 }, (_, i) => ({ type: 'user', message: { role: 'user', content: `m-${i}` }, uuid: `u${i}` }));
  pmkFixture.writeJsonl(transcriptPath, base);
  const target = pmkFixture.claudeTarget({ id: 'agent-mutate', transcriptPath });
  const secret = pmkFixture.pageSecret('s1');
  const first = await readNativeSubagentReviewPage(target, { cursor: '', cursorSecret: secret });
  assert.equal(typeof first.nextCursor, 'string');

  // Append: same identity, pinned-EOF edge bytes unchanged -> the cursor is still accepted.
  fs.appendFileSync(transcriptPath, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'APPENDED-RECORD' }, uuid: 'u-app' })}\n`);
  const appended = await readNativeSubagentReviewPage(target, { cursor: first.nextCursor, cursorSecret: secret });
  assert.equal(appended.state, 'ready', 'an append preserves the snapshot identity');
  const refreshed = await readNativeSubagentReviewPage(target, { cursor: '', cursorSecret: secret });
  assert.ok(refreshed.range.snapshotBytes >= appended.range.endByte, 'a cursor-less read sees the new EOF');

  // Same-size rewrite with a changed mtime: the descriptor identity no longer matches.
  const bytes = fs.readFileSync(transcriptPath);
  const rewritten = Buffer.from(bytes);
  rewritten[0] = rewritten[0] === 0x7b ? 0x7c : 0x7b; // flip the leading '{'
  fs.writeFileSync(transcriptPath, rewritten);
  fs.utimesSync(transcriptPath, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  await assert.rejects(readNativeSubagentReviewPage(target, { cursor: first.nextCursor, cursorSecret: secret }),
    (err) => { pmkFixture.assertTypedError(err, ['cursor_expired']); return true; });

  // Same-size replacement by rename: a different inode lands on the same logical path, so a
  // descriptor-only fence (which still sees the old inode) would wrongly accept it.
  const replacedPath = path.join(dir, 'agent-replace.jsonl');
  pmkFixture.writeJsonl(replacedPath, base);
  const rTarget = pmkFixture.claudeTarget({ id: 'agent-replace', transcriptPath: replacedPath });
  const rFirst = await readNativeSubagentReviewPage(rTarget, { cursor: '', cursorSecret: secret });
  const original = fs.readFileSync(replacedPath);
  const tmpPath = path.join(dir, 'agent-replace.tmp');
  const swapped = Buffer.from(original);
  swapped[0] = swapped[0] === 0x7b ? 0x7c : 0x7b; // same length, different leading byte
  fs.writeFileSync(tmpPath, swapped);
  assert.equal(fs.statSync(tmpPath).size, original.length, 'the replacement is the SAME size');
  fs.renameSync(tmpPath, replacedPath);
  await assert.rejects(readNativeSubagentReviewPage(rTarget, { cursor: rFirst.nextCursor, cursorSecret: secret }),
    (err) => { pmkFixture.assertTypedError(err, ['cursor_expired']); return true; });

  // Truncation: the snapshot bytes no longer exist.
  const truncatedPath = path.join(dir, 'agent-trunc.jsonl');
  pmkFixture.writeJsonl(truncatedPath, base);
  const tTarget = pmkFixture.claudeTarget({ id: 'agent-trunc', transcriptPath: truncatedPath });
  const tFirst = await readNativeSubagentReviewPage(tTarget, { cursor: '', cursorSecret: secret });
  fs.writeFileSync(truncatedPath, '');
  await assert.rejects(readNativeSubagentReviewPage(tTarget, { cursor: tFirst.nextCursor, cursorSecret: secret }),
    (err) => { pmkFixture.assertTypedError(err, ['cursor_expired']); return true; });
});

// The reader honours the injected fileOps seam — a bounded per-call read, a close in
// finally, and cooperative cancellation before the next read.
test('injected fileOps sees bounded reads, a close, and cancellation-before-read', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-ops-');
  const transcriptPath = path.join(dir, 'agent-ops.jsonl');
  pmkFixture.writeJsonl(transcriptPath, Array.from({ length: 120 }, (_, i) => ({ type: 'user', message: { role: 'user', content: `ops-${i}` }, uuid: `u${i}` })));

  const fileOps = pmkFixture.instrumentFileOps(S.transcriptSource.fileOps);
  const page = await readNativeSubagentReviewPage(pmkFixture.claudeTarget({ id: 'agent-ops', transcriptPath }),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('o1'), fileOps: fileOps.ops });
  assert.equal(page.state, 'ready');
  assert.equal(fileOps.calls.open >= 1, true, 'the source is opened through the seam');
  assert.equal(fileOps.calls.read >= 1, true, 'the source is read through the seam');
  assert.ok(fileOps.calls.maxRead <= 128 * 1024 + 1024, `each read is bounded (max ${fileOps.calls.maxRead} bytes)`);
  // The per-page contract is the SUM of requested bytes, not merely the largest single read.
  assert.ok(fileOps.calls.bytes <= 128 * 1024 + 1024, `one page requests at most 128 KiB + fence in total (asked ${fileOps.calls.bytes})`);
  assert.equal(fileOps.calls.close, fileOps.calls.open, 'every opened descriptor is closed exactly once');

  // Cancellation: shouldCancel returns true, so no read happens at all.
  const cancelOps = pmkFixture.instrumentFileOps(S.transcriptSource.fileOps);
  let cancelChecks = 0;
  await assert.rejects(
    readNativeSubagentReviewPage(pmkFixture.claudeTarget({ id: 'agent-ops', transcriptPath }),
      { cursor: '', cursorSecret: pmkFixture.pageSecret('o2'), fileOps: cancelOps.ops, shouldCancel: () => { cancelChecks += 1; return true; } }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.equal(typeof err.code, 'string');
      assert.equal(String(err.message).includes('/Users/'), false, 'no path in the cancellation error');
      return true;
    },
  );
  assert.ok(cancelChecks >= 1, 'shouldCancel is consulted');
  assert.equal(cancelOps.calls.read, 0, 'cancellation never issues a read');
});

// A FAILING descriptor close must not mask the read result. The real fd is closed first (so the
// handle is genuinely released), then the injected closeSync throws; the page is still returned and a
// FIXED, path-free warning is emitted (no error text, no file path).
test('a throwing closeSync still returns the page and warns without a path', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-close-');
  const transcriptPath = path.join(dir, 'agent-close.jsonl');
  pmkFixture.writeJsonl(transcriptPath, [{ type: 'user', message: { role: 'user', content: 'CLOSE-OK' }, uuid: 'u1' }]);

  const real = S.transcriptSource.fileOps;
  const ops = {
    openSync: (p) => real.openSync(p),
    fstatSync: (fd) => real.fstatSync(fd),
    readSync: (fd, b, o, l, pos) => real.readSync(fd, b, o, l, pos),
    // Close for real, THEN throw — the handle is released, but the close reports failure.
    closeSync: (fd) => { real.closeSync(fd); throw Object.assign(new Error(`close failed for ${transcriptPath}`), { code: 'EIO' }); },
  };

  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  let page;
  try {
    page = await readNativeSubagentReviewPage(pmkFixture.claudeTarget({ id: 'agent-close', transcriptPath }),
      { cursor: '', cursorSecret: pmkFixture.pageSecret('close'), fileOps: ops });
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(page.state, 'ready', 'the page is returned despite the close failure');
  assert.ok(JSON.stringify(page).includes('CLOSE-OK'), 'the read result is preserved');
  assert.ok(warnings.length >= 1, 'a warning was emitted');
  for (const w of warnings) {
    assert.equal(w.includes(transcriptPath), false, 'the warning carries no file path');
    assert.equal(w.includes('Error'), false, 'the warning carries no error text');
    assert.equal(w.includes('/'), false, 'the warning carries no path separator');
  }
});

// Input validation: malformed / over-long target fields are refused BEFORE any I/O, and no source
// path is ever accepted from a client.
test('over-long and key/provider-mismatched targets are refused before any open', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-valid-');
  const transcriptPath = path.join(dir, 'agent-valid.jsonl');
  pmkFixture.writeJsonl(transcriptPath, [{ type: 'user', message: { role: 'user', content: 'hi' }, uuid: 'u1' }]);
  const fileOps = pmkFixture.instrumentFileOps(S.transcriptSource.fileOps);

  const longId = pmkFixture.claudeTarget({ id: 'a'.repeat(300), transcriptPath });
  await assert.rejects(readNativeSubagentReviewPage(longId, { cursor: '', cursorSecret: pmkFixture.pageSecret('v1'), fileOps: fileOps.ops }),
    (err) => { pmkFixture.assertTypedError(err, ['review_unavailable', 'child_not_found', 'cursor_expired']); return true; });

  const mismatchKey = pmkFixture.claudeTarget({ transcriptPath });
  const badKey = { ...mismatchKey, key: 'claude:some-other-id' };
  await assert.rejects(readNativeSubagentReviewPage(badKey, { cursor: '', cursorSecret: pmkFixture.pageSecret('v2'), fileOps: fileOps.ops }),
    (err) => { pmkFixture.assertTypedError(err, ['child_not_found', 'review_unavailable']); return true; });

  const badProviderItem = pmkFixture.claudeTarget({ transcriptPath });
  const crossProvider = { ...badProviderItem, item: { ...badProviderItem.item, provider: 'codex' } };
  await assert.rejects(readNativeSubagentReviewPage(crossProvider, { cursor: '', cursorSecret: pmkFixture.pageSecret('v3'), fileOps: fileOps.ops }),
    (err) => { pmkFixture.assertTypedError(err, ['child_not_found', 'review_unavailable']); return true; });

  assert.equal(fileOps.calls.open, 0, 'a malformed target never opens a source');
  assert.equal(fileOps.calls.read, 0, 'a malformed target never reads bytes');
});

// 150 SEPARATE records (each user+assistant) — every message is retained across pages and every
// non-terminal page advances the cursor, so the record-boundary pagination path is covered directly.
test('150 separate records are all retained across pages, ids unique', async () => {
  const dir = pmkFixture.mkFixture('np-sep-');
  const transcriptPath = path.join(dir, 'agent-sep.jsonl');
  const total = 150;
  const lines = [];
  for (let i = 0; i < total; i += 1) {
    lines.push({ type: 'user', message: { role: 'user', content: `q-${i}` }, uuid: `u${i}` });
    lines.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `a-${i}` }] }, uuid: `a${i}` });
  }
  fs.writeFileSync(transcriptPath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  const { pages, text } = await pmkFixture.readAllPages(pmkFixture.claudeTarget({ id: 'agent-sep', transcriptPath }), { cursor: '', cursorSecret: pmkFixture.pageSecret('sep') });
  const ids = new Set();
  for (const page of pages) for (const message of page.messages || []) ids.add(message.id);
  assert.ok(ids.size >= total, `all ${total} records are retained (got ${ids.size})`);
  assert.equal(text.includes('q-0'), true);
  assert.equal(text.includes(`a-${total - 1}`), true, 'the last assistant answer is present');
});

// An EXPLICIT opts.subagentInfo is the caller's provenance assertion — a synthetic
// outside/subagents filename must still be labelled, and the `agent-*.meta.json` sidecar must NOT be
// read (the meta file contains a marker that must never surface).
test('explicit subagentInfo labels provenance without reading the meta sidecar', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-prov-');
  const subDir = path.join(dir, 'outside', 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const transcriptPath = path.join(subDir, 'agent-synth.jsonl');
  pmkFixture.writeJsonl(transcriptPath, [
    { type: 'user', message: { role: 'user', content: 'subagent prompt' }, uuid: 'u1' },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'subagent answer' }] }, uuid: 'a1' },
  ]);
  // A sidecar that WOULD be read if the reader trusted the path: its marker must not appear.
  pmkFixture.writeMeta(path.join(subDir, 'agent-synth.meta.json'), { agentType: 'SIDECAR-AGENT-TYPE', description: 'SIDECAR-DESC', toolUseId: 'SIDECAR-TOOL' });

  const page = await readNativeSubagentReviewPage(pmkFixture.claudeTarget({ id: 'agent-synth', transcriptPath }),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('prov') });
  assert.equal(page.state, 'ready');
  const wire = JSON.stringify(page);
  assert.ok(wire.includes('subagent prompt'), 'the subagent prompt is parsed');
  assert.equal(wire.includes('SIDECAR-DESC'), false, 'the meta sidecar was never read');
  assert.equal(wire.includes('SIDECAR-AGENT-TYPE'), false, 'no sidecar agentType leaked');
  const labelled = page.messages.some((m) => m.metadata && m.metadata.sourceKind === 'subagent');
  assert.equal(labelled, true, 'rows are labelled sourceKind=subagent from the explicit info, not the path');
});

// A pinned EOF that ends mid-codepoint publishes NOTHING for the tail and reports partialTail —
// never a replacement character, never a raw/hex echo of the incomplete bytes.
test('an incomplete UTF-8 suffix at the pinned EOF is reported as partialTail', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-hex-');
  const transcriptPath = path.join(dir, 'agent-hex.jsonl');
  const good = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'ok-record' }, uuid: 'u1' })}\n`;
  // A complete record, then a 2-byte prefix of a 3-byte codepoint (an unterminated partial line).
  fs.writeFileSync(transcriptPath, Buffer.concat([Buffer.from(good, 'utf8'), Buffer.from([0xe6, 0xbc])]));
  const page = await readNativeSubagentReviewPage(pmkFixture.claudeTarget({ id: 'agent-hex', transcriptPath }),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('hex') });
  assert.equal(page.state, 'ready');
  const wire = JSON.stringify(page);
  assert.equal(wire.includes('\uFFFD'), false, 'never a replacement character');
  assert.equal(wire.includes('e6bc'), false, 'the incomplete bytes are not echoed as hex either');
  assert.deepEqual(page.messages.map((m) => m.text), ['ok-record'], 'only the complete record is published');
  assert.equal(page.coverage.partialTail, true, 'the snapshot ends mid-record');
  assert.equal(page.coverage.skippedRecords, 0, 'an unsealed tail is not a skipped record');
  assert.equal(page.coverage.malformedRecords, 0, 'an unsealed tail is not a malformed record');
  assert.equal(page.nextCursor, null);
});

// A record full of control characters, quotes and backslashes is escaped on the wire — the page
// stays valid JSON and the decoded text round-trips.
test('control characters and quotes are escaped on the wire', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-esc-');
  const transcriptPath = path.join(dir, 'agent-esc.jsonl');
  const nasty = `ctrl:\u0000\u0007\u001b quote:" backslash:\\ tab:\t newline-in-text`;
  pmkFixture.writeJsonl(transcriptPath, [{ type: 'user', message: { role: 'user', content: nasty }, uuid: 'u1' }]);
  const page = await readNativeSubagentReviewPage(pmkFixture.claudeTarget({ id: 'agent-esc', transcriptPath }),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('esc') });
  const wire = JSON.stringify(page);
  const round = JSON.parse(wire);
  assert.equal(round.messages[0].text, nasty, 'the text round-trips through JSON escaping');
  assert.ok(wire.includes('\\u0000'), 'the NUL is escaped, not emitted raw');
});

// The source is replaced by a same-size temp-write+rename DURING an injected read; the reader
// must detect it (the logical path no longer matches) rather than trust the held descriptor.
test('a replacement during the read is refused as cursor_expired', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-swap-');
  const transcriptPath = path.join(dir, 'agent-swap.jsonl');
  const lines = Array.from({ length: 150 }, (_, i) => ({ type: 'user', message: { role: 'user', content: `s-${i}` }, uuid: `u${i}` }));
  fs.writeFileSync(transcriptPath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  const secret = pmkFixture.pageSecret('swap');
  const t = pmkFixture.claudeTarget({ id: 'agent-swap', transcriptPath });
  const first = await readNativeSubagentReviewPage(t, { cursor: '', cursorSecret: secret });

  // On the FIRST read of the second page, swap the file for a different inode of the same size.
  const original = fs.readFileSync(transcriptPath);
  let swapped = false;
  const fileOps = pmkFixture.instrumentFileOps(S.transcriptSource.fileOps, {
    onRead: () => {
      if (swapped) return;
      swapped = true;
      const tmp = path.join(dir, 'agent-swap.tmp');
      const bytes = Buffer.from(original);
      bytes[0] = bytes[0] === 0x7b ? 0x7c : 0x7b;
      fs.writeFileSync(tmp, bytes);
      fs.renameSync(tmp, transcriptPath);
    },
  });
  await assert.rejects(
    readNativeSubagentReviewPage(t, { cursor: first.nextCursor, cursorSecret: secret, fileOps: fileOps.ops }),
    (err) => { pmkFixture.assertTypedError(err, ['cursor_expired']); return true; },
  );
});

// --- Boundary regressions for the reader ---------------------------------------------------------

// (1) RAW-ESCAPE SATURATION: a >=2 MiB line of real NUL/control bytes (NOT a JSON-encoded string) is
//     fatally non-JSON. Because it is larger than a body window it is consumed in SKIP MODE, so it is
//     never decoded, never published, and counted exactly ONCE — on the page whose byte range contains
//     its terminating newline. Every page stays under the wire cap and the following distinct records
//     are parsed normally.
test('a >=2 MiB non-JSON control-byte line is skipped under the cap and counted once', async () => {
  const dir = pmkFixture.mkFixture('np-rawsat-');
  const transcriptPath = path.join(dir, 'agent-rawsat.jsonl');
  // Real control bytes: NUL, BEL, ESC, quote and backslash — the worst case for JSON escaping.
  const unit = Buffer.from([0x00, 0x07, 0x1b, 0x22, 0x5c, 0x41]);
  const rawLine = Buffer.alloc(2 * 1024 * 1024);
  for (let i = 0; i < rawLine.length; i += 1) rawLine[i] = unit[i % unit.length];
  const nl = String.fromCharCode(10);
  const following = [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'AFTER-RAW-1' }, uuid: 'u1' }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'AFTER-RAW-2' }] }, uuid: 'a1' }),
  ].join(nl);
  fs.writeFileSync(transcriptPath, Buffer.concat([rawLine, Buffer.from(nl + following + nl, 'utf8')]));

  const fileOps = pmkFixture.instrumentFileOps(S.transcriptSource.fileOps);
  const pages = [];
  let cursor = '';
  for (let guard = 0; guard < 400; guard += 1) {
    // eslint-disable-next-line no-await-in-loop
    const page = await pmkFixture.loadPageModule().readNativeSubagentReviewPage(pmkFixture.claudeTarget({ id: 'agent-rawsat', transcriptPath }),
      { cursor, cursorSecret: pmkFixture.pageSecret('rawsat'), fileOps: fileOps.ops });
    pages.push(page);
    const wireBytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
    assert.ok(wireBytes <= 768 * 1024, `every page is under 768 KiB (page ${pages.length} saw ${wireBytes})`);
    if (page.nextCursor === null || page.nextCursor === undefined) break;
    assert.notEqual(page.nextCursor, cursor, 'cursor advances');
    cursor = page.nextCursor;
  }
  // The line's bytes are consumed by BYTE PROGRESS alone — no page publishes a byte of them, and
  // the whole 2 MiB line is counted as exactly ONE skipped record.
  const wire = JSON.stringify(pages);
  assert.equal(wire.includes('\\u0000'), false, 'no control byte of the skipped line is JSON-escaped onto the wire');
  assert.equal(wire.includes('"kind":"raw"'), false, 'no raw row is published');
  assert.deepEqual(pmkFixture.coverageTotals(pages), { skippedRecords: 1, malformedRecords: 0 },
    'the 2 MiB non-JSON line is one counted skip (it was never decoded, so it is not malformed)');
  assert.equal(pages[pages.length - 1].coverage.atSnapshotEnd, true, 'the walk reached the snapshot end');
  assert.ok(wire.includes('AFTER-RAW-1') && wire.includes('AFTER-RAW-2'), 'the following distinct records are parsed normally');
});

// (2) A pinned EOF that cuts a codepoint publishes the earlier complete record only: the unsealed tail
//     is NOT echoed (neither as text nor as hex) and reports partialTail.
test('a pinned-EOF partial record is never published and reports partialTail', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-prefix-');
  const transcriptPath = path.join(dir, 'agent-prefix.jsonl');
  // A complete record, then a partial line: valid UTF-8 text followed by 2 bytes of a 3-byte codepoint.
  fs.writeFileSync(transcriptPath, Buffer.concat([
    Buffer.from(`${JSON.stringify({ type: 'user', message: { role: 'user', content: 'PREFIX-OK' }, uuid: 'u1' })}\n`, 'utf8'),
    Buffer.from('partial-line-', 'utf8'),
    Buffer.from([0xe6, 0xbc]),
  ]));
  const page = await readNativeSubagentReviewPage(pmkFixture.claudeTarget({ id: 'agent-prefix', transcriptPath }),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('prefix') });
  const wire = JSON.stringify(page);
  assert.equal(wire.includes('\uFFFD'), false, 'no replacement character');
  assert.ok(wire.includes('PREFIX-OK'), 'the earlier complete record is intact');
  assert.equal(wire.includes('partial-line-'), false, 'the unsealed tail is never published');
  assert.equal(wire.includes('hexTail'), false, 'no hexTail field on the wire');
  assert.equal(wire.includes('e6bc'), false, 'the incomplete bytes are not echoed as hex');
  assert.deepEqual(page.messages.map((m) => m.text), ['PREFIX-OK'], 'only the complete record is published');
  assert.equal(page.coverage.partialTail, true, 'the snapshot ends mid-record');
});

// (3) A whole-buffer partial codepoint in normal mode must not become a replacement character.
test('a window made entirely of a partial codepoint never yields a replacement character', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-partial-');
  const transcriptPath = path.join(dir, 'agent-partial.jsonl');
  // A long valid run then an unterminated 4-byte codepoint with no newline at EOF.
  fs.writeFileSync(transcriptPath, Buffer.concat([
    Buffer.from('A'.repeat(500), 'utf8'),
    Buffer.from([0xf0, 0x9f]),
  ]));
  const page = await readNativeSubagentReviewPage(pmkFixture.claudeTarget({ id: 'agent-partial', transcriptPath }),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('partial') });
  assert.equal(JSON.stringify(page).includes('\uFFFD'), false, 'never a replacement character');
  assert.deepEqual(page.messages, [], 'nothing is published for an unsealed snapshot');
  assert.equal(page.coverage.partialTail, true, 'the whole snapshot is one unsealed record');
  assert.equal(page.coverage.skippedRecords, 0);
});

// (4) A record whose metadata the sanitizer would cut holds ORIGINAL content, so it is SKIPPED and
//     counted: the view publishes no silently-stripped row and no byte-level echo of the original.
test('an over-long metadata field is skipped and counted, never silently cut or republished', async () => {
  const dir = pmkFixture.mkFixture('np-lossy-');
  const transcriptPath = path.join(dir, 'agent-lossy.jsonl');
  const longQuery = 'q'.repeat(20000); // beyond the 8192 scalar cap
  pmkFixture.writeJsonl(transcriptPath, [
    { type: 'user', message: { role: 'user', content: 'plain' }, uuid: 'u1' },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'WebSearch', input: { query: longQuery } }] }, uuid: 'a1' },
  ]);
  const { pages, text } = await pmkFixture.readPagesExpectingNoRaw(pmkFixture.claudeTarget({ id: 'agent-lossy', transcriptPath }),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('lossy') });
  assert.deepEqual(pmkFixture.coverageTotals(pages), { skippedRecords: 1, malformedRecords: 0 },
    'the lossy-metadata record is one counted skip');
  assert.equal(text.includes('qqqq'), false, 'the original query bytes are not republished');
  assert.ok(text.includes('plain'), 'the neighbouring conversation row is still published');
  const lastPage = pages[pages.length - 1];
  assert.equal(lastPage.range.endByte, lastPage.range.snapshotBytes, 'the walk still advanced over every byte');
});

// (5) Cancellation is honoured BEFORE each record parse: the guard is armed only AFTER the body read
//     (via the injected fileOps), so what is proven is parse-time checking, not the pre-read guard.
test('shouldCancel is consulted before each record parse, armed only after the body read', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-cancel-');
  const transcriptPath = path.join(dir, 'agent-cancel.jsonl');
  pmkFixture.writeJsonl(transcriptPath, Array.from({ length: 40 }, (_, i) => ({ type: 'user', message: { role: 'user', content: `k-${i}` }, uuid: `u${i}` })));
  let armed = false;
  let parseGuards = 0;
  // Arm the cancel flag only once the body read has happened (onRead fires during that read).
  const fileOps = pmkFixture.instrumentFileOps(S.transcriptSource.fileOps, { onRead: () => { armed = true; } });
  await assert.rejects(
    readNativeSubagentReviewPage(pmkFixture.claudeTarget({ id: 'agent-cancel', transcriptPath }), {
      cursor: '', cursorSecret: pmkFixture.pageSecret('cancel'), fileOps: fileOps.ops,
      shouldCancel: () => { if (armed) parseGuards += 1; return armed; },
    }),
    (err) => { pmkFixture.assertTypedError(err, ['review_unavailable']); return true; },
  );
  assert.ok(parseGuards >= 1, 'the guard is consulted at/after the first parse once the read happened');
});

// (6) Item-cap boundary: 99 normal records + a final valid-prefix + 2 bad EOF bytes. The 99 complete
//     records fill the page without spilling, and the unsealed tail is neither published nor counted as
//     a record (no byte of it may reach the wire).
test('99 records fit the item cap and the unsealed tail is not published', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-cap-');
  const transcriptPath = path.join(dir, 'agent-cap.jsonl');
  const records = [];
  for (let i = 0; i < 99; i += 1) {
    records.push(`${JSON.stringify({ type: 'user', message: { role: 'user', content: `r-${i}` }, uuid: `u${i}` })}\n`);
  }
  // Final line: valid text prefix, then 2 bytes of an unterminated 3-byte codepoint, NO trailing newline.
  fs.writeFileSync(transcriptPath, Buffer.concat([
    Buffer.from(records.join(''), 'utf8'),
    Buffer.from('TAILPREFIX', 'utf8'),
    Buffer.from([0xe6, 0xbc]),
  ]));

  const { pages } = await pmkFixture.readPagesExpectingNoRaw(pmkFixture.claudeTarget({ id: 'agent-cap', transcriptPath }),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('cap') }, { maxPages: 50 });
  assert.equal(pages.length, 1, '99 records and an unsealed tail fit in exactly one page');
  assert.equal(pages[0].messages.length, 99, 'every complete record is published');
  assert.ok(pages[0].messages.every((m) => m.metadata.kind === undefined || m.metadata.kind !== 'raw'));
  assert.equal(pages[0].coverage.partialTail, true, 'the snapshot ends mid-line');
  assert.equal(pages[0].coverage.skippedRecords, 0, 'an unsealed tail is not a counted record');
  assert.equal(JSON.stringify(pages).includes('TAILPREFIX'), false, 'no byte of the unsealed tail is published');
  assert.equal(JSON.stringify(pages).includes('e6bc'), false, 'not even a hex echo of the bad bytes');
  assert.equal(pages[0].range.endByte, pages[0].range.snapshotBytes, 'the page covers the whole snapshot');
});

// (7) A read-pool cancellation/expiry callback must surface as its own FIXED, path-free typed code.
test('a read-pool cancellation code is preserved with a fixed path-free message', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-pool-');
  const transcriptPath = path.join(dir, 'agent-pool.jsonl');
  pmkFixture.writeJsonl(transcriptPath, [{ type: 'user', message: { role: 'user', content: 'x' }, uuid: 'u1' }]);
  const original = '/private/provider/rollout-secret.jsonl';
  const throwingOps = {
    openSync: (p) => S.transcriptSource.fileOps.openSync(p),
    fstatSync: (fd) => S.transcriptSource.fileOps.fstatSync(fd),
    readSync: () => { throw Object.assign(new Error(`cancelled: ${original}`), { code: 'CTM_READ_POOL_REQUEST_CANCELLED' }); },
    closeSync: (fd) => S.transcriptSource.fileOps.closeSync(fd),
  };
  await assert.rejects(
    readNativeSubagentReviewPage(pmkFixture.claudeTarget({ id: 'agent-pool', transcriptPath }),
      { cursor: '', cursorSecret: pmkFixture.pageSecret('pool'), fileOps: throwingOps }),
    (err) => {
      assert.equal(err.code, 'CTM_READ_POOL_REQUEST_CANCELLED', 'the read-pool code is preserved');
      assert.equal(String(err.message).includes(original), false, 'the original provider text is not echoed');
      assert.equal(String(err.message).includes('/'), false, 'no path in the fixed message');
      return true;
    },
  );
});

test('measured transfer fitting preserves each emission and signs the first omitted row', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-transfer-fit-');
  const transcriptPath = path.join(dir, 'agent-transfer-fit.jsonl');
  const rows = Array.from({ length: 12 }, (_, index) => ({
    type: 'thinking', thinking: `fit-row-${String(index).padStart(2, '0')}`,
  }));
  pmkFixture.writeJsonl(transcriptPath, [{
    type: 'assistant', message: { role: 'assistant', content: rows }, uuid: 'a-transfer-fit',
  }]);
  const measured = [];
  const options = {
    cursor: '',
    cursorSecret: pmkFixture.pageSecret('transfer-fit'),
    maxOutputBytes: 400,
    measureOutputBytes(page) {
      const bytes = page.messages.length * 100 + (page.nextCursor ? 100 : 0);
      measured.push({ count: page.messages.length, hasCursor: Boolean(page.nextCursor), bytes });
      return bytes;
    },
  };
  const target = pmkFixture.claudeTarget({ id: 'agent-transfer-fit', transcriptPath });
  const pages = [];
  let cursor = '';
  for (let guard = 0; guard < 10; guard += 1) {
    // eslint-disable-next-line no-await-in-loop
    const page = await readNativeSubagentReviewPage(target, { ...options, cursor });
    pages.push(page);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }

  const messages = pages.flatMap((page) => page.messages);
  assert.ok(pages.length > 1, 'the injected transfer ceiling forces cursor continuation');
  assert.equal(messages.length, rows.length);
  assert.equal(new Set(messages.map((message) => message.id)).size, rows.length, 'no emission is repeated');
  assert.deepEqual(pages[0].messages.map((message) => message.text), rows.slice(0, 3).map((row) => `[Reasoning]\n${row.thinking}`),
    'the signed cursor follows the final included emission');
  assert.deepEqual(messages.map((message) => message.text), rows.map((row) => `[Reasoning]\n${row.thinking}`),
    'every emission is returned in original order');
  assert.ok(measured.some((entry) => entry.count === 3 && entry.hasCursor && entry.bytes === 400),
    'the fitting decision measured three included rows together with their signed next cursor');
});

test('invalid measured transfer sizes fail with a typed refusal', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-transfer-invalid-');
  const transcriptPath = path.join(dir, 'agent-transfer-invalid.jsonl');
  pmkFixture.writeJsonl(transcriptPath, [{ type: 'user', message: { role: 'user', content: 'bounded row' }, uuid: 'u-transfer-invalid' }]);
  await assert.rejects(
    readNativeSubagentReviewPage(pmkFixture.claudeTarget({ id: 'agent-transfer-invalid', transcriptPath }), {
      cursor: '', cursorSecret: pmkFixture.pageSecret('transfer-invalid'),
      measureOutputBytes: () => -1,
    }),
    (err) => { pmkFixture.assertTypedError(err, ['review_unavailable']); return true; },
  );
  await assert.rejects(
    readNativeSubagentReviewPage(pmkFixture.claudeTarget({ id: 'agent-transfer-invalid', transcriptPath }), {
      cursor: '', cursorSecret: pmkFixture.pageSecret('transfer-limit-invalid'),
      maxOutputBytes: pmkFixture.loadPageModule().MAX_WIRE_BYTES + 1,
      measureOutputBytes: () => 0,
    }),
    (err) => { pmkFixture.assertTypedError(err, ['review_unavailable']); return true; },
  );
});

// (8) BODY_READ_CAP boundary: the body window ends 2 bytes into a 3-byte codepoint. The reader must
//     page across it with NO empty item, unique IDs and contiguous ranges; the boundary-straddling line
//     is consumed in skip mode and counted exactly once.
test('the body window may end mid-codepoint without losing or duplicating bytes', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-boundary-');
  const transcriptPath = path.join(dir, 'agent-boundary.jsonl');
  // Three complete records whose total byte length is exactly BODY_READ_CAP - 2, so the window ends
  // 2 bytes into the next 3-byte codepoint ('漢' = E6 BC A2).
  const cap = 128 * 1024;
  const recFor = (i, pad) => `${JSON.stringify({ type: 'user', message: { role: 'user', content: `${'p'.repeat(pad)}REC-${i}` }, uuid: `u${i}` })}\n`;
  const r0 = recFor(0, 100);
  const r1 = recFor(1, 100);
  const r2 = recFor(2, 100);
  const used = Buffer.byteLength(r0 + r1 + r2, 'utf8');
  const pad = cap - 2 - used;
  assert.ok(pad > 0, 'fixture has room to reach exactly cap-2');
  const share = Math.floor(pad / 3);
  const records = [recFor(0, 100 + share), recFor(1, 100 + share), recFor(2, 100 + pad - 2 * share)];
  for (const record of records) assert.ok(Buffer.byteLength(record, 'utf8') < cap / 2,
    'each prior record stays small so it does not enter the oversized raw path');
  const prior = records.join('');
  assert.equal(Buffer.byteLength(prior, 'utf8'), cap - 2, 'three complete records total exactly BODY_READ_CAP - 2 bytes');
  const semantic = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'AFTER-BOUNDARY' }, uuid: 'u-after' })}\n`;
  fs.writeFileSync(transcriptPath, Buffer.concat([Buffer.from(prior, 'utf8'), Buffer.from('漢\n', 'utf8'), Buffer.from(semantic, 'utf8')]));

  const { pages, text } = await pmkFixture.readPagesExpectingNoRaw(pmkFixture.claudeTarget({ id: 'agent-boundary', transcriptPath }),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('boundary') }, { maxPages: 50 });
  for (const page of pages) for (const m of page.messages || []) assert.equal(typeof m.id, 'string');
  const ids = pages.flatMap((p) => (p.messages || []).map((m) => m.id));
  assert.equal(new Set(ids).size, ids.length, 'message ids are unique across pages');
  // BYTE PROGRESS: each page begins exactly where the previous one ended — no byte skipped, none read twice.
  for (let i = 1; i < pages.length; i += 1) {
    assert.equal(pages[i].range.startByte, pages[i - 1].range.endByte, 'page ranges are contiguous');
  }
  assert.equal(pages[0].messages.length, 3, 'the three complete prior records are published');
  assert.equal(JSON.stringify(pages).includes('\uFFFD'), false, 'no replacement character at the boundary');

  // The line that straddled the window boundary (a bare '漢\n') is never published, and it is counted
  // exactly once — on the page whose byte range contains its terminating newline.
  assert.equal(JSON.stringify(pages).includes('漢'), false, 'the boundary-straddling line is not published');
  assert.deepEqual(pmkFixture.coverageTotals(pages), { skippedRecords: 1, malformedRecords: 0 });
  assert.ok(text.includes('AFTER-BOUNDARY'), 'the following semantic record is parsed');
});

// (9) a newline-less EOF record is NOT sealed for semantic display. Valid assistant JSON without
//     its terminating newline publishes NOTHING (no semantic row, and no raw/partial echo either) and
//     reports partialTail; after appending the newline, a cursor-less Refresh parses it normally.
test('a newline-less valid record is unsealed until its newline is appended', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-nolf-');
  const transcriptPath = path.join(dir, 'agent-nolf.jsonl');
  const record = JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text: 'PARTIAL-ASSISTANT-MARKER' }] },
    uuid: 'a-partial',
  });
  fs.writeFileSync(transcriptPath, Buffer.from(record, 'utf8')); // NO trailing newline
  const target = pmkFixture.claudeTarget({ id: 'agent-nolf', transcriptPath });

  const first = await readNativeSubagentReviewPage(target, { cursor: '', cursorSecret: pmkFixture.pageSecret('nolf') });
  assert.equal(first.state, 'ready');
  assert.deepEqual(first.messages, [], 'no row at all before the newline — not even a raw/partial one');
  assert.equal(JSON.stringify(first).includes('PARTIAL-ASSISTANT-MARKER'), false,
    'the unsealed bytes are never published, in any form');
  assert.equal(first.coverage.partialTail, true, 'the snapshot ends mid-line');
  assert.equal(first.coverage.skippedRecords, 0, 'an unsealed tail is not a counted record');
  assert.equal(first.coverage.malformedRecords, 0, 'an unsealed tail is not malformed');
  assert.equal(first.nextCursor, null, 'there is nothing left to page');

  // Append the newline, then Refresh (no cursor): the record now parses semantically.
  fs.appendFileSync(transcriptPath, '\n');
  const refreshed = await readNativeSubagentReviewPage(target, { cursor: '', cursorSecret: pmkFixture.pageSecret('nolf') });
  const assistant = refreshed.messages.find((m) => m.role === 'assistant' && String(m.text).includes('PARTIAL-ASSISTANT-MARKER'));
  assert.ok(assistant, 'after the newline the record is a semantic assistant row');
  assert.equal(refreshed.coverage.partialTail, false, 'the snapshot is sealed now');
});

// (10) A short (untruncated) tool result carrying a structuredPatch holds ORIGINAL content the sanitizer
//      would cut, so the record is SKIPPED AND COUNTED: the view publishes no byte-level audit of it,
//      and it never silently publishes a stripped-down tool row either.
test('a tool-result record with original-content metadata is skipped and counted', async () => {
  const dir = pmkFixture.mkFixture('np-patch-');
  const transcriptPath = path.join(dir, 'agent-patch.jsonl');
  // A minimal structuredPatch with a distinctive hunk line. The parser derives a capped text from it,
  // but the original hunk is content the reader refuses to silently drop.
  const hunkLine = '+ORIGINAL-HUNK-MARKER-42';
  const record = {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
    },
    toolUseResult: {
      stdout: 'ok',
      structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [' ctx', hunkLine] }],
    },
    uuid: 'r1',
  };
  pmkFixture.writeJsonl(transcriptPath, [record]);
  const { pages } = await pmkFixture.readPagesExpectingNoRaw(pmkFixture.claudeTarget({ id: 'agent-patch', transcriptPath }),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('patch') });
  assert.equal(JSON.stringify(pages).includes('ORIGINAL-HUNK-MARKER-42'), false, 'the original hunk is not republished');
  assert.deepEqual(pmkFixture.coverageTotals(pages), { skippedRecords: 1, malformedRecords: 0 },
    'the unrecoverable record is one counted skip, not a silent cut');
  assert.equal(pages[pages.length - 1].range.endByte, pages[pages.length - 1].range.snapshotBytes,
    'the walk still advanced over every byte');
});

test('a Codex worker is served from its own codex_exec rollout, with tool rows, paging to the snapshot end', async () => {
  const dir = pmkFixture.mkFixture('nw-codex-');
  const transcriptPath = path.join(dir, 'rollout-w-codex.jsonl');
  pmkFixture.writeJsonl(transcriptPath, pmkFixture.codexExecRolloutLines({ id: 'w-codex', padPairs: 120 }));
  const db = pmkFixture.makeWorkerDb();
  pmkFixture.insertWorkerRow(db, 'w-codex', 'codex', 'exited');
  pmkFixture.insertAgentRow(db, { agent_session_id: 'w-codex-thread', ctm_session_id: 'w-codex', provider: 'codex', jsonl_path: transcriptPath });

  const target = pmkFixture.workerTargetFor(db, 'w-codex');
  assert.ok(target, 'the resolver proves this worker from worker_sessions + one agent_sessions row');
  assert.equal(target.mode, 'worker', 'the reader selects the worker ownership check by mode');
  assert.equal(target.key, 'codex:w-codex', 'the key is derived server-side from the provider + worker id');
  assert.equal(target.leadId, 'w-codex');
  assert.equal(target.providerRoot, 'w-codex', 'a worker is its own provider root');
  assert.equal(target.item.id, 'w-codex');
  assert.equal(target.item.provider, 'codex');
  assert.equal(target.item.status, 'exited');
  assert.equal(target.transcriptPath, transcriptPath);

  // The file's own session_meta says originator 'codex_exec', which the auto-detect path does
  // NOT recognise — the explicit provider is the whole reason this read works.
  const { _parseJsonlIntoMessages } = require('../../../lib/jsonl-conversation-parser');
  const auto = [];
  _parseJsonlIntoMessages(fs.readFileSync(transcriptPath, 'utf8'), auto, { sourceFile: transcriptPath, subagentInfo: null });
  assert.equal(auto.length, 0, 'auto-detect (codex-tui only) yields no messages for a codex_exec rollout');

  const { pages, lastPage } = await pmkFixture.readAllPages(target, { cursor: '', cursorSecret: pmkFixture.pageSecret('w1'), db });
  assert.ok(pages.length >= 2, `a 120-pair rollout spans several pages (got ${pages.length})`);
  assert.equal(pages[0].state, 'ready');
  assert.equal(pages[0].child.key, 'codex:w-codex');
  assert.equal(pages[0].child.id, 'w-codex');
  assert.equal(pages[0].child.provider, 'codex');
  const kinds = pmkFixture.metadataKinds(pages);
  assert.ok(kinds.has('tool_call'), `tool_call rows reached the wire (kinds: ${[...kinds].join(',')})`);
  assert.ok(kinds.has('tool_result'), 'tool_result rows reached the wire');
  assert.equal(lastPage.nextCursor, null, 'the last page terminates');
  assert.equal(lastPage.coverage.atSnapshotEnd, true, 'paging reaches coverage.atSnapshotEnd === true');
  const wire = JSON.stringify(pages);
  assert.ok(wire.includes('CODEX-WORKER-ANSWER'), 'the worker answer text is present');
  assert.ok(wire.includes('CODEX-TOOL-RESULT'), 'the worker tool result text is present');
  assert.equal(wire.includes(transcriptPath), false, 'no private source path reaches the wire');
  for (const page of pages) {
    assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= 768 * 1024, 'every page stays inside the 768 KiB envelope');
  }
});

test('a Claude worker is served the same way from its own jsonl, with tool rows', async () => {
  const dir = pmkFixture.mkFixture('nw-claude-');
  const transcriptPath = path.join(dir, 'w-claude.jsonl');
  pmkFixture.writeJsonl(transcriptPath, pmkFixture.claudeWorkerLines({ padRows: 120 }));
  const db = pmkFixture.makeWorkerDb();
  pmkFixture.insertWorkerRow(db, 'w-claude', 'claude', 'exited');
  pmkFixture.insertAgentRow(db, { agent_session_id: 'w-claude-thread', ctm_session_id: 'w-claude', provider: 'claude', jsonl_path: transcriptPath });

  const target = pmkFixture.workerTargetFor(db, 'w-claude');
  assert.ok(target, 'a claude worker resolves');
  assert.equal(target.key, 'claude:w-claude');
  assert.equal(target.provider, 'claude');

  const { pages, lastPage } = await pmkFixture.readAllPages(target, { cursor: '', cursorSecret: pmkFixture.pageSecret('w2'), db });
  assert.ok(pages.length >= 2, `a padded claude worker transcript spans several pages (got ${pages.length})`);
  assert.equal(pages[0].child.key, 'claude:w-claude');
  const kinds = pmkFixture.metadataKinds(pages);
  assert.ok(kinds.has('tool_call'), `tool_call rows reached the wire (kinds: ${[...kinds].join(',')})`);
  assert.ok(kinds.has('tool_result'), 'tool_result rows reached the wire');
  assert.equal(lastPage.coverage.atSnapshotEnd, true);
  const wire = JSON.stringify(pages);
  assert.ok(wire.includes('CLAUDE-WORKER-ANSWER'), 'the worker answer text is present');
  assert.ok(wire.includes('CLAUDE-TOOL-RESULT'), 'the worker tool result text is present');
  assert.equal(wire.includes(transcriptPath), false, 'no private source path reaches the wire');
});

test('unknown, zero-row, two-row, provider-mismatch and repointed workers are all child_not_found', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('nw-refuse-');
  const transcriptPath = path.join(dir, 'rollout-refuse.jsonl');
  pmkFixture.writeJsonl(transcriptPath, pmkFixture.codexExecRolloutLines({ id: 'w-refuse' }));
  const fileOps = pmkFixture.instrumentFileOps(S.transcriptSource.fileOps);

  // Unknown worker id: nothing to resolve.
  const empty = pmkFixture.makeWorkerDb();
  assert.equal(pmkFixture.workerTargetFor(empty, 'w-unknown'), null, 'an id with no worker_sessions row never resolves');

  // A worker with ZERO matching agent_sessions rows.
  const zero = pmkFixture.makeWorkerDb();
  pmkFixture.insertWorkerRow(zero, 'w-zero', 'codex', 'exited');
  assert.equal(pmkFixture.workerTargetFor(zero, 'w-zero'), null, 'a worker with no transcript row never resolves');

  // TWO real rows: ambiguous, so it must never resolve.
  const two = pmkFixture.makeWorkerDb();
  pmkFixture.insertWorkerRow(two, 'w-two', 'codex', 'exited');
  pmkFixture.insertAgentRow(two, { agent_session_id: 't1', ctm_session_id: 'w-two', provider: 'codex', jsonl_path: transcriptPath });
  pmkFixture.insertAgentRow(two, { agent_session_id: 't2', ctm_session_id: 'w-two', provider: 'codex', jsonl_path: transcriptPath });
  assert.equal(pmkFixture.workerTargetFor(two, 'w-two'), null, 'two provider transcript rows never resolve');
  await assert.rejects(
    readNativeSubagentReviewPage({
      mode: 'worker', leadId: 'w-two', providerRoot: 'w-two', key: 'codex:w-two', provider: 'codex',
      item: { id: 'w-two', provider: 'codex' }, transcriptPath,
    }, { cursor: '', cursorSecret: pmkFixture.pageSecret('r1'), db: two, fileOps: fileOps.ops }),
    (err) => { pmkFixture.assertTypedError(err, ['child_not_found']); return true; },
  );

  // Provider mismatch: worker_sessions says claude, the target claims codex.
  const mismatch = pmkFixture.makeWorkerDb();
  pmkFixture.insertWorkerRow(mismatch, 'w-mismatch', 'claude', 'exited');
  pmkFixture.insertAgentRow(mismatch, { agent_session_id: 't3', ctm_session_id: 'w-mismatch', provider: 'claude', jsonl_path: transcriptPath });
  await assert.rejects(
    readNativeSubagentReviewPage({
      mode: 'worker', leadId: 'w-mismatch', providerRoot: 'w-mismatch', key: 'codex:w-mismatch', provider: 'codex',
      item: { id: 'w-mismatch', provider: 'codex' }, transcriptPath,
    }, { cursor: '', cursorSecret: pmkFixture.pageSecret('r2'), db: mismatch, fileOps: fileOps.ops }),
    (err) => { pmkFixture.assertTypedError(err, ['child_not_found']); return true; },
  );
  assert.equal(pmkFixture.workerTargetFor(mismatch, 'w-mismatch').provider, 'claude', 'the resolver reads the provider from worker_sessions');

  // jsonl_path changed BETWEEN resolution and read: the resolved path is no longer the row's.
  const moved = pmkFixture.makeWorkerDb();
  pmkFixture.insertWorkerRow(moved, 'w-moved', 'codex', 'exited');
  pmkFixture.insertAgentRow(moved, { agent_session_id: 't4', ctm_session_id: 'w-moved', provider: 'codex', jsonl_path: transcriptPath });
  const movedTarget = pmkFixture.workerTargetFor(moved, 'w-moved');
  moved.prepare('UPDATE agent_sessions SET jsonl_path = ? WHERE agent_session_id = ?').run(path.join(dir, 'elsewhere.jsonl'), 't4');
  await assert.rejects(
    readNativeSubagentReviewPage(movedTarget, { cursor: '', cursorSecret: pmkFixture.pageSecret('r3'), db: moved, fileOps: fileOps.ops }),
    (err) => { pmkFixture.assertTypedError(err, ['child_not_found']); return true; },
  );

  // A native target may not smuggle itself in: providerRoot !== leadId is refused structurally.
  await assert.rejects(
    readNativeSubagentReviewPage({
      mode: 'worker', leadId: 'w-moved', providerRoot: 'someone-else', key: 'codex:w-moved', provider: 'codex',
      item: { id: 'w-moved', provider: 'codex' }, transcriptPath,
    }, { cursor: '', cursorSecret: pmkFixture.pageSecret('r4'), db: moved, fileOps: fileOps.ops }),
    (err) => { pmkFixture.assertTypedError(err, ['child_not_found']); return true; },
  );

  assert.equal(fileOps.calls.open, 0, 'no source is ever opened for a refused worker ownership proof');
  assert.equal(fileOps.calls.read, 0, 'no bytes are read for a refused worker ownership proof');
});

test('the placeholder-plus-real-row shape resolves to exactly one row and is served', async () => {
  const dir = pmkFixture.mkFixture('nw-placeholder-');
  const transcriptPath = path.join(dir, 'rollout-placeholder.jsonl');
  pmkFixture.writeJsonl(transcriptPath, pmkFixture.codexExecRolloutLines({ id: 'w-placeholder' }));
  const db = pmkFixture.makeWorkerDb();
  pmkFixture.insertWorkerRow(db, 'w-placeholder', 'codex', 'exited');
  // The measured 5-worker shape: an EMPTY placeholder row (agent_session_id === the ctm id, no
  // provider, no path) beside the real provider thread.
  pmkFixture.insertAgentRow(db, { agent_session_id: 'w-placeholder', ctm_session_id: 'w-placeholder', provider: '', jsonl_path: '' });
  pmkFixture.insertAgentRow(db, { agent_session_id: 'w-placeholder-thread', ctm_session_id: 'w-placeholder', provider: 'codex', jsonl_path: transcriptPath });

  const target = pmkFixture.workerTargetFor(db, 'w-placeholder');
  assert.ok(target, 'the placeholder row is filtered out, leaving exactly one real transcript row');
  assert.equal(target.transcriptPath, transcriptPath);
  const { pages, lastPage } = await pmkFixture.readAllPages(target, { cursor: '', cursorSecret: pmkFixture.pageSecret('w3'), db });
  assert.equal(pages[0].state, 'ready');
  assert.ok(JSON.stringify(pages).includes('CODEX-WORKER-ANSWER'), 'the real thread was served');
  assert.equal(lastPage.coverage.atSnapshotEnd, true);
});

test('a missing transcript file is source_missing, never a crash or an empty page', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('nw-missing-');
  const db = pmkFixture.makeWorkerDb();
  pmkFixture.insertWorkerRow(db, 'w-gone', 'codex', 'exited');
  pmkFixture.insertAgentRow(db, {
    agent_session_id: 'w-gone-thread', ctm_session_id: 'w-gone', provider: 'codex',
    jsonl_path: path.join(dir, 'never-written.jsonl'),
  });
  const target = pmkFixture.workerTargetFor(db, 'w-gone');
  assert.ok(target, 'the row still resolves while the file exists as a path');
  const page = await readNativeSubagentReviewPage(target, { cursor: '', cursorSecret: pmkFixture.pageSecret('w4'), db });
  assert.equal(page.state, 'source_missing', 'the route maps source_missing to 503 review_unavailable');
  assert.deepEqual(page.messages, []);
  assert.equal(JSON.stringify(page).includes('never-written.jsonl'), false, 'the missing path is not echoed');
});

test('a worker target without a database handle is review_unavailable, before any open', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('nw-nodb-');
  const transcriptPath = path.join(dir, 'rollout-nodb.jsonl');
  pmkFixture.writeJsonl(transcriptPath, pmkFixture.codexExecRolloutLines({ id: 'w-nodb' }));
  const fileOps = pmkFixture.instrumentFileOps(S.transcriptSource.fileOps);
  await assert.rejects(
    readNativeSubagentReviewPage({
      mode: 'worker', leadId: 'w-nodb', providerRoot: 'w-nodb', key: 'codex:w-nodb', provider: 'codex',
      item: { id: 'w-nodb', provider: 'codex' }, transcriptPath,
    }, { cursor: '', cursorSecret: pmkFixture.pageSecret('w5'), fileOps: fileOps.ops }),
    (err) => { pmkFixture.assertTypedError(err, ['review_unavailable']); return true; },
  );
  assert.equal(fileOps.calls.open, 0, 'ownership is proven before any source open');
});

test('meta: a cursor minted for a native child is refused on a worker target (cursor_expired)', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('nw-forged-');
  const nativePath = path.join(dir, 'agent-native.jsonl');
  pmkFixture.writeJsonl(nativePath, pmkFixture.claudeWorkerLines({ padRows: 120 }));
  const workerPath = path.join(dir, 'rollout-forged.jsonl');
  pmkFixture.writeJsonl(workerPath, pmkFixture.codexExecRolloutLines({ id: 'w-forged', padPairs: 120 }));
  const db = pmkFixture.makeWorkerDb();
  pmkFixture.insertWorkerRow(db, 'w-forged', 'codex', 'exited');
  pmkFixture.insertAgentRow(db, { agent_session_id: 'w-forged-thread', ctm_session_id: 'w-forged', provider: 'codex', jsonl_path: workerPath });

  const secret = pmkFixture.pageSecret('forged');
  // A REAL cursor, minted on a native (claude) child with the SAME secret — the strongest forge.
  const nativeFirst = await readNativeSubagentReviewPage(
    pmkFixture.claudeTarget({ id: 'agent-native', transcriptPath: nativePath }),
    { cursor: '', cursorSecret: secret },
  );
  assert.equal(typeof nativeFirst.nextCursor, 'string', 'the native child issued a real cursor');

  // Replay it on the worker target: the payload binds lead/root/key/provider/path, so it cannot match.
  await assert.rejects(
    readNativeSubagentReviewPage(pmkFixture.workerTargetFor(db, 'w-forged'), { cursor: nativeFirst.nextCursor, cursorSecret: secret, db }),
    (err) => { pmkFixture.assertTypedError(err, ['cursor_expired']); return true; },
  );
  // The worker's own cursor still works, so the refusal is the binding and not a broken route.
  const workerFirst = await readNativeSubagentReviewPage(pmkFixture.workerTargetFor(db, 'w-forged'), { cursor: '', cursorSecret: secret, db });
  assert.equal(typeof workerFirst.nextCursor, 'string');
  const workerSecond = await readNativeSubagentReviewPage(pmkFixture.workerTargetFor(db, 'w-forged'), { cursor: workerFirst.nextCursor, cursorSecret: secret, db });
  assert.equal(workerSecond.state, 'ready');
});
// ---------------------------------------------------------------------------------------------
// The per-item auto-clear rule replaces the whole-list 4 h cutoff. A finished non-failed native item
// leaves its lead's list `afterMs` (default 1 h) after it ENDED; a failed item never ages out; the
// manual clear still drops everything at/before clearedAtMs; and an item the reader has open is
// held past its expiry. These are pure read-model cases: an injected clock, no sleeps.

// One Claude fixture root (`<root>/S.jsonl` + `<root>/S/subagents/*.jsonl|.meta.json`), so a test
// can control an item's status (meta/terminal/open tool_use) and its end time (jsonl mtime).
function buildClaudeFixture(items) {
  const root = pmkFixture.mkFixture('subagent-');
  const subagentsDir = path.join(root, 'S', 'subagents');
  fs.mkdirSync(subagentsDir, { recursive: true });
  const transcriptPath = path.join(root, 'S.jsonl');
  fs.writeFileSync(transcriptPath, '');
  for (const item of items) {
    pmkFixture.makeClaudeItemPair(subagentsDir, `agent-${item.id}`, item.meta || { agentType: 'general-purpose' },
      [pmkFixture.assistantLine('claude-sonnet-4')], item.mtimeMs);
  }
  return { transcriptPath, subagentsDir };
}

test('a failed item is still listed at end+24 h; a done item of the same age has auto-cleared', async () => {
  const end = Date.parse('2026-11-01T00:00:00.000Z');
  const now = end + 24 * S.HOUR_MS;
  const { transcriptPath } = buildClaudeFixture([
    { id: 'done', mtimeMs: end },
    { id: 'boom', mtimeMs: end },
  ]);
  const lifecycle = S.createClaudeLifecycle({ bootAtMs: now });
  S.onClaudeTaskNotification(lifecycle, { id: 'boom', status: 'failed', atMs: end });
  const list = await S.buildNativeSubagentList(
    { provider: 'claude', transcriptPath, leadRunning: false, clearedAtMs: 0, lifecycle },
    { db: null, nowMs: now, afterMs: S.HOUR_MS, declared: null },
  );
  const ids = list.items.map((item) => item.id);
  assert.ok(ids.includes('boom'), 'a failed item stays listed a full day after it ended');
  assert.equal(ids.includes('done'), false, 'a done item a full day past its end has auto-cleared');
  assert.equal(list.nextExpiryMs, null, 'no ended non-failed item remains inside its window');
});

test('nextExpiryMs is the earliest ended-non-failed expiry; a failed item never arms one', async () => {
  const end = Date.parse('2026-11-01T00:00:00.000Z');
  const now = end + 30 * 60 * 1000;
  const { transcriptPath } = buildClaudeFixture([
    { id: 'a', mtimeMs: end - 10 * 60 * 1000, meta: { agentType: 'general-purpose', finished: true } },
    { id: 'b', mtimeMs: end, meta: { agentType: 'general-purpose', finished: true } },
    { id: 'boom', mtimeMs: end - 20 * 60 * 1000 },
  ]);
  const lifecycle = S.createClaudeLifecycle({ bootAtMs: now });
  S.onClaudeTaskNotification(lifecycle, { id: 'boom', status: 'failed', atMs: end - 20 * 60 * 1000 });
  const list = await S.buildNativeSubagentList(
    { provider: 'claude', transcriptPath, clearedAtMs: 0, lifecycle },
    { db: null, nowMs: now, afterMs: S.HOUR_MS },
  );
  assert.deepEqual(list.items.map((item) => item.id).sort(), ['a', 'b', 'boom'], 'all three are listed');
  // The failed item ended earliest, so its inclusion would give end+40 min; the answer is a's end+50 min.
  assert.equal(list.nextExpiryMs, end - 10 * 60 * 1000 + S.HOUR_MS, 'the failed item is excluded from the deadline');
});

test('the manual clear drops done and failed items at/before clearedAtMs; a running item survives', async () => {
  const end = Date.parse('2026-11-01T00:00:00.000Z');
  const { transcriptPath } = buildClaudeFixture([
    { id: 'done', mtimeMs: end, meta: { agentType: 'general-purpose', finished: true } },
    { id: 'boom', mtimeMs: end },
    // RUNNING now comes from recent activity, not from the deleted open-tool_use branch -- the
    // item's jsonl mtime equals `now`, so it is `running` and no cutoff may hide it.
    { id: 'run', mtimeMs: end, meta: { agentType: 'general-purpose' } },
  ]);
  const bootAtMs = end + S.HOUR_MS;
  const mkLifecycle = () => {
    const lifecycle = S.createClaudeLifecycle({ bootAtMs });
    S.onClaudeTaskNotification(lifecycle, { id: 'boom', status: 'failed', atMs: end });
    return lifecycle;
  };
  // One ms before the clear mark: the done item is still inside its expiry window.
  const before = await S.buildNativeSubagentList(
    { provider: 'claude', transcriptPath, clearedAtMs: end - 1, lifecycle: mkLifecycle() },
    { db: null, nowMs: end, afterMs: S.HOUR_MS },
  );
  assert.ok(before.items.map((item) => item.id).includes('done'), 'a done item before the clear mark is still listed');
  // At the clear mark: the done and failed items the owner cleared are gone; the running one is not.
  const after = await S.buildNativeSubagentList(
    { provider: 'claude', transcriptPath, clearedAtMs: end, lifecycle: mkLifecycle() },
    { db: null, nowMs: end, afterMs: S.HOUR_MS },
  );
  const ids = after.items.map((item) => item.id);
  assert.equal(ids.includes('done'), false, 'a done item the owner cleared is gone');
  assert.equal(ids.includes('boom'), false, 'a failed item the owner cleared is gone');
  assert.ok(ids.includes('run'), 'a running item is never auto-cleared, cleared mark or not');
});

test('a done item the reader holds stays listed past its window; unheld it is dropped', async () => {
  const end = Date.parse('2026-11-01T00:00:00.000Z');
  const now = end + 2 * S.HOUR_MS;
  const { transcriptPath } = buildClaudeFixture([{ id: 'done', mtimeMs: end, meta: { agentType: 'general-purpose', finished: true } }]);
  const lead = {
    provider: 'claude', transcriptPath, leadId: 'L', clearedAtMs: 0,
    lifecycle: S.createClaudeLifecycle({ bootAtMs: now }),
  };
  const dropped = await S.buildNativeSubagentList(lead, { db: null, nowMs: now, afterMs: S.HOUR_MS });
  assert.deepEqual(dropped.items, [], 'past its window an unheld done item has auto-cleared');
  assert.equal(dropped.nextExpiryMs, null, 'nothing time-limited is left to arm');

  const held = await S.buildNativeSubagentList(lead, {
    db: null, nowMs: now, afterMs: S.HOUR_MS,
    reviewingKeys: new Set(['native:L:claude:done']),
  });
  assert.deepEqual(held.items.map((item) => item.id), ['done'], 'the open reader holds the item past its expiry');
  assert.equal(held.nextExpiryMs, null, 'a reader-held item arms no new expiry timer');
});
