'use strict';

/*
 * The lead-model-pin backfill design:
 * the restore-time backfill of a missing Claude lead-model pin from the transcript `/model` echo.
 *
 * The decoder vocabulary table — rows copied VERBATIM from real CLI echo output, both record
 *      shapes, ANSI and backticked variants.
 * The reverse reader against real temp files through the real lib/transcript-source.
 *      The ARCHIVED case is the same reader against the `<id>.jsonl.zst`
 *      sibling the archiver leaves beside an absent plain file: one real zstd frame, decoded and read
 *      through lib/transcript-source like any other archived transcript.
 * The meta-test: for 200 seeded random transcripts the reverse walk must agree with a
 *      trivially correct forward oracle (parse every line, keep the last match).
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const {
  backfillLeadModelPin, findLastClaudeModelEcho, claudeModelEchoName, mapClaudeModelEchoName,
  LEAD_MODEL_PIN_BACKFILL_EVENT, BACKFILL_SCAN_BUDGET_BYTES, BACKFILL_BLOCK_BYTES, BACKFILL_LINE_CAP_BYTES,
} = require('../lib/launch-model-pin-backfill');
// The durable half of the same feature — the real store on a real (temp, in-memory)
// handle, so the ensure-only v75 DDL, the upsert and the round-trip are pinned here too, not only
// by the tests above that drive `backfillLeadModelPin` with in-memory readScan/recordScan stubs.
const Database = require('better-sqlite3');
const { createSessionLeadModelStore } = require('../lib/storage/session-lead-model-store');

const SESSION_ID = 'sess-backfill-0001';
const ANSI_BOLD = '\x1b[1m';
const ANSI_BOLD_OFF = '\x1b[22m';
const ANSI_DIM = '\x1b[2m';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pin-backfill-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Shape 1: `type:'user'`, `message.content` STRING.
function userEcho(content, extra = {}) {
  return { type: 'user', message: { role: 'user', content }, sessionId: SESSION_ID, isSidechain: false,
    uuid: 'uuid-user', timestamp: '2026-10-17T00:00:00.000Z', ...extra };
}

// Shape 2: `type:'system'`, `subtype:'local_command'`, TOP-LEVEL `content` string.
function systemEcho(content, extra = {}) {
  return { type: 'system', subtype: 'local_command', content, sessionId: SESSION_ID, isSidechain: false,
    uuid: 'uuid-system', timestamp: '2026-10-17T00:00:00.000Z', commandRun: { command: 'model', args: '' }, ...extra };
}

function stdout(body) {
  return `<local-command-stdout>${body}</local-command-stdout>`;
}

// The real 2.1.302 second line: only the FIRST line is parsed.
const MANAGED_SETTINGS_SECOND_LINE = `\n${ANSI_DIM}     Managed settings pins ${ANSI_BOLD_OFF}\`Opus Plan\` (a managed policy)`;

function jsonl(records) {
  return records.map((record) => (typeof record === 'string' ? record : JSON.stringify(record))).join('\n') + '\n';
}

function writeTranscript(t, records, name = 'transcript.jsonl') {
  const file = path.join(tmpDir(t), name);
  fs.writeFileSync(file, jsonl(records));
  return file;
}

// A record that merely MENTIONS the echo bytes must never decode: this is the assistant
// turn / tool result that quotes a `/model` confirmation.
function quotingAssistantRecord(text) {
  return { type: 'assistant', sessionId: SESSION_ID, uuid: 'uuid-assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] } };
}

function quotingToolResultRecord(text) {
  return { type: 'user', sessionId: SESSION_ID, uuid: 'uuid-tool-result',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: text }] } };
}

// The forward reference scan compares against: trivially correct, one pass, keep the LAST match.
const LINE_CAP_BYTES = 1024 * 1024;
function forwardOracle(text, providerSessionId) {
  let last = null;
  for (const line of text.split('\n')) {
    if (!line.includes('<local-command-stdout>')) continue;
    if (Buffer.byteLength(line) > LINE_CAP_BYTES) continue;
    let record;
    try { record = JSON.parse(line); }
    catch { continue; }
    const display = claudeModelEchoName(record, providerSessionId);
    if (display) last = { record, display };
  }
  if (!last) return { outcome: 'no-echo' };
  const model = mapClaudeModelEchoName(last.display);
  if (!model) return { outcome: 'unmapped', display: last.display };
  return {
    outcome: 'found',
    model,
    display: last.display,
    evidenceId: typeof last.record.uuid === 'string' && last.record.uuid
      ? `transcript:${last.record.uuid}` : null,
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------------------------------------------------------
// The vocabulary table. Every row is a CLI echo phrasing, fed through BOTH record shapes.
// A CLI wording change fails a row here instead of silently pinning the wrong model.
// ------------------------------------------------------------------------------------------------
const ECHO_ROWS = [
  ['Set model to `Opus 5.5 (default)` and saved as your default for new sessions', 'default'],
  ['Set model to `Opus 5.5` and saved as your default for new sessions', 'opus'],
  [`Set model to ${ANSI_BOLD}Fable 5${ANSI_BOLD_OFF} and saved as your default for new sessions`, 'fable'],
  ['Set model to `Fable 5.1`', 'fable'],
  [`Set model to ${ANSI_BOLD}Opus 4.8 (1M context)${ANSI_BOLD_OFF} and saved as your default for new sessions`, 'opus[1m]'],
  ['Set model to Opus 4.8 (1M context) (default)', 'default'],
  [`Set model to ${ANSI_BOLD}opus (claude-opus-4-6)${ANSI_BOLD_OFF}`, 'opus'],
  ['Set model to opus[1m] (claude-opus-4-6[1m])', 'opus[1m]'],
  ['Set model to `Haiku 4.5`', 'haiku'],
  ['Kept model as `Opus in plan mode, else Sonnet`', 'opusplan'],
  ['Kept model as `Fable 5.1`', 'fable'],
  ['Set model to Sonnet 5.5 for this session only', 'sonnet'],
  // Counts this one too ("Opus 5 (1M context)", 36 times) — the `opus[1m]` bucket.
  ['Set model to `Opus 5 (1M context)`', 'opus[1m]'],
  ['Set model to `Opus 4.8`', 'opus'],
  // A wording the map does not know: the session made a choice, CTM just cannot name it as a pin.
  // The caller records `unmapped` rather than pretending no choice was made.
  ['Set model to deepseek-v4-flash', null],
];

test('every confirmation phrasing maps to the pin', () => {
  for (const [body, expected] of ECHO_ROWS) {
    for (const record of [userEcho(stdout(body)), systemEcho(stdout(body))]) {
      const label = `${record.type} ${JSON.stringify(body)}`;
      const display = claudeModelEchoName(record, SESSION_ID);
      if (expected === null) {
        assert.equal(display, body.replace(/^Set model to /, ''), `${label}: the display name is still read`);
      } else {
        assert.equal(typeof display, 'string', `${label}: the confirmation decodes`);
      }
      assert.equal(mapClaudeModelEchoName(display), expected, label);
    }
  }
});

test('the marker IS the shape — unwrapped, reworded or truncated content never decodes', () => {
  for (const [body] of ECHO_ROWS) {
    for (const record of [userEcho(body), systemEcho(body)]) {
      assert.equal(claudeModelEchoName(record, SESSION_ID), null,
        `${record.type} ${JSON.stringify(body)}: no <local-command-stdout> wrapper`);
    }
  }
  // ... and a record whose marker wraps something else is not a confirmation either.
  assert.equal(claudeModelEchoName(systemEcho(stdout('Set model to')), SESSION_ID), null);
  assert.equal(claudeModelEchoName(systemEcho(stdout('Set model to  ')), SESSION_ID), null);
  assert.equal(claudeModelEchoName(userEcho('Set model to `Opus 5.5`'), SESSION_ID), null);
  assert.equal(claudeModelEchoName(systemEcho('<local-command-stdout>'), SESSION_ID), null);
});

test('only the first line of a 2.1.302 confirmation is parsed', () => {
  const record = systemEcho(stdout('Set model to `Opus 5.5` and saved as your default for new sessions'
    + MANAGED_SETTINGS_SECOND_LINE));
  assert.equal(claudeModelEchoName(record, SESSION_ID), 'Opus 5.5');
  assert.equal(mapClaudeModelEchoName(claudeModelEchoName(record, SESSION_ID)), 'opus');
});

test('mapClaudeModelEchoName is total and never returns a spelling the CLI would refuse', () => {
  const { isValidOverrideModel } = require('../lib/launch-model-override');
  for (const value of [null, undefined, 42, {}, [], '', '   ', 'Opus', 'the model', 'Sonnet 5.5 (default)']) {
    const pin = mapClaudeModelEchoName(value);
    if (pin !== null) assert.equal(isValidOverrideModel(pin), true, `${String(value)} -> ${pin}`);
  }
  assert.equal(mapClaudeModelEchoName('Sonnet 5.5 (default)'), 'default');
  assert.equal(mapClaudeModelEchoName('opusplan'), 'opusplan');
  assert.equal(mapClaudeModelEchoName('OPUS'), 'opus', 'the alias compare is case-insensitive');
});

// ------------------------------------------------------------------------------------------------
// The SHAPE. A quoted echo, a sidechain record and another session's record never decode.
// ------------------------------------------------------------------------------------------------
test('only the two structural echo shapes decode, and only for this session', () => {
  const quoted = stdout('Set model to `Opus 5.5` and saved as your default for new sessions');
  // The shape that DOES decode, for contrast.
  assert.equal(mapClaudeModelEchoName(claudeModelEchoName(userEcho(quoted), SESSION_ID)), 'opus');
  assert.equal(mapClaudeModelEchoName(claudeModelEchoName(systemEcho(quoted), SESSION_ID)), 'opus');

  assert.equal(claudeModelEchoName(quotingAssistantRecord(quoted), SESSION_ID), null, 'an assistant turn that quotes the echo');
  assert.equal(claudeModelEchoName(quotingToolResultRecord(quoted), SESSION_ID), null, 'a tool result that quotes the echo');
  assert.equal(claudeModelEchoName(userEcho(quoted, { isSidechain: true }), SESSION_ID), null, 'a sidechain record');
  assert.equal(claudeModelEchoName(userEcho(quoted, { sidechain: true }), SESSION_ID), null, 'a legacy sidechain flag');
  assert.equal(claudeModelEchoName(userEcho(quoted, { agent_id: 'agent-1' }), SESSION_ID), null, 'a subagent record');
  assert.equal(claudeModelEchoName(userEcho(quoted, { parentSessionId: 'parent' }), SESSION_ID), null, 'a child record');
  assert.equal(claudeModelEchoName(userEcho(quoted, { sessionId: 'another-session' }), SESSION_ID), null, 'another session');
  assert.equal(claudeModelEchoName(userEcho(quoted, { sessionId: undefined, session_id: 'another-session' }), SESSION_ID), null, 'another session (snake_case)');
  assert.equal(claudeModelEchoName(systemEcho(quoted, { subtype: 'compact_boundary' }), SESSION_ID), null, 'a system record that is not local_command');
  assert.equal(claudeModelEchoName(systemEcho(quoted, { type: 'assistant' }), SESSION_ID), null, 'a system subtype on the wrong type');
  assert.equal(claudeModelEchoName(null, SESSION_ID), null);
  assert.equal(claudeModelEchoName('string', SESSION_ID), null);

  // A root record with NO sessionId is still this session's record (the claudeRootRecord rule).
  const anonymous = { type: 'system', subtype: 'local_command', content: quoted, isSidechain: false };
  assert.equal(mapClaudeModelEchoName(claudeModelEchoName(anonymous, SESSION_ID)), 'opus');

  // A `<local-command-stdout>` for a DIFFERENT command is not a model confirmation at all, so the
  // scan keeps walking past it (it is not an "unmapped latest echo").
  assert.equal(claudeModelEchoName(systemEcho(stdout('Config saved to ~/.claude/settings.json')), SESSION_ID), null);
  assert.equal(claudeModelEchoName(systemEcho(`Set this model as default`), SESSION_ID), null);
});

// ------------------------------------------------------------------------------------------------
// The reverse scan, against real files through the real transcript-source.
// ------------------------------------------------------------------------------------------------
test('the latest echo wins, whatever shape it has', async (t) => {
  const file = writeTranscript(t, [
    { type: 'assistant', message: { content: [{ type: 'text', text: 'before' }] }, sessionId: SESSION_ID },
    userEcho(stdout('Set model to `Fable 5.1`'), { uuid: 'uuid-fable' }),
    { type: 'assistant', message: { content: [{ type: 'text', text: 'between' }] }, sessionId: SESSION_ID },
    systemEcho(stdout('Set model to `Opus 5.5` and saved as your default for new sessions'), { uuid: 'uuid-opus' }),
    { type: 'assistant', message: { content: [{ type: 'text', text: 'after' }] }, sessionId: SESSION_ID },
  ]);
  const found = await findLastClaudeModelEcho({ transcriptPath: file, providerSessionId: SESSION_ID });
  assert.equal(found.outcome, 'found');
  assert.equal(found.model, 'opus', 'the LATEST echo decides');
  assert.equal(found.display, 'Opus 5.5');
  assert.equal(found.evidenceId, 'transcript:uuid-opus', 'the evidence names the record that decided');
  assert.equal(found.scannedBytes, fs.statSync(file).size);
});

test('an unmapped LATEST echo ends the scan — no older mapped echo is consulted', async (t) => {
  const file = writeTranscript(t, [
    userEcho(stdout('Set model to `Opus 5.5` and saved as your default for new sessions'), { uuid: 'uuid-old' }),
    systemEcho(stdout('Set model to deepseek-v4-flash'), { uuid: 'uuid-new' }),
  ]);
  const found = await findLastClaudeModelEcho({ transcriptPath: file, providerSessionId: SESSION_ID });
  assert.equal(found.outcome, 'unmapped');
  assert.equal(found.model, undefined);
  assert.equal(found.display, 'deepseek-v4-flash', 'the unmapped display name is what the diagnostic names');
});

test('an echo straddling a 256 KiB block boundary is found', async (t) => {
  const boundary = 256 * 1024;
  const record = systemEcho(stdout('Set model to `Opus 5.5` and saved as your default for new sessions'), { uuid: 'uuid-straddle' });
  const line = JSON.stringify(record);
  // Pad the filler so the echo record begins 40 bytes BEFORE the first block boundary: the reverse
  // walk reads block 0 first and must carry the record's leading fragment into block 1.
  const filler = `{"p":"${'p'.repeat(boundary - 40 - '{"p":""}'.length)}"}`;
  const echoStart = Buffer.byteLength(filler) + 1;
  assert.ok(echoStart < boundary && echoStart + Buffer.byteLength(line) > boundary,
    'the fixture really straddles the block boundary');
  const file = writeTranscript(t, [filler, line]);
  const found = await findLastClaudeModelEcho({ transcriptPath: file, providerSessionId: SESSION_ID });
  assert.equal(found.model, 'opus');
  assert.equal(found.evidenceId, 'transcript:uuid-straddle');
});

test('a line longer than 1 MiB is skipped unparsed, and the echo before it still decodes', async (t) => {
  const longLine = '{"type":"assistant","note":"' + 'y'.repeat(2 * 1024 * 1024) + '"}';
  const file = writeTranscript(t, [
    userEcho(stdout('Set model to `Fable 5.1`'), { uuid: 'uuid-before' }),
    longLine,
  ]);
  const found = await findLastClaudeModelEcho({ transcriptPath: file, providerSessionId: SESSION_ID });
  assert.equal(found.model, 'fable', 'the 2 MiB line did not stop the walk');

  // ... and a huge line that DOES contain the echo bytes is skipped rather than parsed.
  const longEcho = JSON.stringify(userEcho(stdout('Set model to `Opus 5.5`'), { uuid: 'uuid-long' }))
    + ' '.repeat(2 * 1024 * 1024);
  const file2 = writeTranscript(t, [
    systemEcho(stdout('Set model to `Haiku 4.5`'), { uuid: 'uuid-haiku' }),
    longEcho,
  ], 'long-echo.jsonl');
  const viaLong = await findLastClaudeModelEcho({ transcriptPath: file2, providerSessionId: SESSION_ID });
  assert.equal(viaLong.model, 'haiku', 'the over-cap line is skipped unparsed');
});

test('a VALID over-cap echo line is skipped at every length and every alignment', async (t) => {
  // The cap is what keeps the walk from parsing a multi-megabyte line, so the cap must hold for a
  // line that would otherwise decode perfectly — and it must not depend on where the 256 KiB block
  // boundaries fall. Each size is tried with two paddings of the line BEFORE it, which shifts the
  // over-cap line's start across the block boundaries.
  for (const overCapBytes of [1024 * 1024 + 1, 1.25 * 1024 * 1024, 2 * 1024 * 1024, 5 * 1024 * 1024]) {
    for (const shift of [0, 100 * 1024, 250 * 1024]) {
      const overCap = { ...userEcho(stdout('Set model to `Opus 5.5`'), { uuid: 'uuid-overcap' }),
        pad: 'w'.repeat(overCapBytes) };
      const overCapLine = JSON.stringify(overCap);
      assert.ok(Buffer.byteLength(overCapLine) > 1024 * 1024, 'the fixture line really exceeds the cap');
      const filler = { type: 'assistant', message: { content: [{ type: 'text', text: 'q'.repeat(shift) }] },
        sessionId: SESSION_ID };
      const file = writeTranscript(t, [
        systemEcho(stdout('Set model to `Fable 5.1`'), { uuid: 'uuid-under' }),
        filler,
        overCapLine,
      ], `overcap-${overCapBytes}-${shift}.jsonl`);
      const found = await findLastClaudeModelEcho({ transcriptPath: file, providerSessionId: SESSION_ID });
      assert.equal(found.outcome, 'found', `${overCapBytes}/${shift}`);
      assert.equal(found.model, 'fable', `${overCapBytes}/${shift}: the over-cap echo is skipped`);
      assert.equal(found.evidenceId, 'transcript:uuid-under', `${overCapBytes}/${shift}`);

      // ... and with nothing older to fall back to, the over-cap line alone is `no-echo`, not a pin.
      const alone = writeTranscript(t, [filler, overCapLine], `overcap-alone-${overCapBytes}-${shift}.jsonl`);
      assert.equal((await findLastClaudeModelEcho({ transcriptPath: alone, providerSessionId: SESSION_ID })).outcome,
        'no-echo', `${overCapBytes}/${shift}: alone`);
    }
  }
});

test('no echo → no-echo, an exhausted budget → budget, a missing file → ENOENT', async (t) => {
  // The exported defaults are the contract, and the budget is deliberately near a whole
  // file.
  assert.equal(BACKFILL_SCAN_BUDGET_BYTES, 256 * 1024 * 1024, 'the default scan budget is 256 MiB');
  assert.equal(BACKFILL_BLOCK_BYTES, 256 * 1024, 'the reverse walk reads 256 KiB blocks');
  assert.equal(BACKFILL_LINE_CAP_BYTES, 1024 * 1024, 'a line longer than 1 MiB is skipped unparsed');

  const empty = writeTranscript(t, [
    { type: 'assistant', message: { content: [{ type: 'text', text: 'no echo here' }] }, sessionId: SESSION_ID },
    quotingAssistantRecord(stdout('Set model to `Opus 5.5`')),
  ]);
  const emptyStat = fs.statSync(empty);
  assert.deepEqual(
    await findLastClaudeModelEcho({ transcriptPath: empty, providerSessionId: SESSION_ID }),
    // The result also carries the file identity and the LINE BOUNDARY a no-echo caller records.
    { outcome: 'no-echo', scannedBytes: emptyStat.size, sizeBytes: emptyStat.size,
      dev: emptyStat.dev, ino: emptyStat.ino, scannedToBytes: emptyStat.size },
  );

  const padded = writeTranscript(t, [
    systemEcho(stdout('Set model to `Fable 5.1`'), { uuid: 'uuid-deep' }),
    '{"pad":"' + 'z'.repeat(200 * 1024) + '"}',
  ], 'padded.jsonl');
  const budgeted = await findLastClaudeModelEcho({ transcriptPath: padded, providerSessionId: SESSION_ID, budgetBytes: 64 * 1024 });
  assert.equal(budgeted.outcome, 'budget', 'an echo beyond the budget is not found');
  assert.equal(budgeted.scannedBytes, 64 * 1024);
  assert.equal(budgeted.model, undefined, 'a budget outcome never names a pin');

  await assert.rejects(
    () => findLastClaudeModelEcho({ transcriptPath: path.join(tmpDir(t), 'nope.jsonl'), providerSessionId: SESSION_ID }),
    (error) => error.code === 'ENOENT',
  );
});

test('a record with no uuid falls back to its byte offset as the evidence id', async (t) => {
  const record = systemEcho(stdout('Set model to `Opus 5.5`'));
  delete record.uuid;
  const first = userEcho(stdout('Set model to `Haiku 4.5`'), { uuid: 'uuid-first' });
  const file = writeTranscript(t, [first, record]);
  const found = await findLastClaudeModelEcho({ transcriptPath: file, providerSessionId: SESSION_ID });
  assert.equal(found.model, 'opus');
  const expectedOffset = Buffer.byteLength(JSON.stringify(first) + '\n');
  assert.equal(found.evidenceId, `transcript:@${expectedOffset}`, 'the offset is the record line start');
  assert.equal(fs.readFileSync(file).subarray(expectedOffset, expectedOffset + 1).toString(), '{');
});

test('an aborted signal rejects before the first block', async (t) => {
  const file = writeTranscript(t, [systemEcho(stdout('Set model to `Opus 5.5`'))]);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => findLastClaudeModelEcho({ transcriptPath: file, providerSessionId: SESSION_ID, signal: controller.signal }),
    (error) => error.name === 'AbortError',
  );
});

// The ARCHIVED transcript. The plain file is gone and the archiver left
// only the `<id>.jsonl.zst` sibling, so the scan reads decoded frames through the real
// lib/transcript-source instead of a plain-file read — the state a cohort session is restored from.
test('the reverse reader finds the echo in an archived `.zst` sibling', async (t) => {
  // Never skip: a runtime without zstd must FAIL here, because the archived case is part of the
  // contract and would otherwise go unmeasured.
  assert.equal(typeof zlib.zstdCompressSync, 'function', 'the pinned Node must provide zlib.zstdCompressSync');

  const dir = tmpDir(t);
  const file = path.join(dir, `${SESSION_ID}.jsonl`);
  // Decoded frames are cached under `<CTM_DATA_DIR>/transcript-archive-cache`, and the backfill passes
  // no cacheDir, so this test owns the data dir for its duration and restores it whatever happens.
  const previousDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = path.join(dir, 'data');
  try {
    const filler = { type: 'assistant', message: { content: [{ type: 'text', text: 'f'.repeat(16 * 1024) }] },
      sessionId: SESSION_ID };
    const fillerLines = [];
    for (let index = 0; index < 40; index += 1) fillerLines.push(JSON.stringify(filler));
    const text = jsonl([
      // The SAME Opus confirmation the plain-file cases use — the echo shape is copied, not invented.
      systemEcho(stdout('Set model to `Opus 5.5` and saved as your default for new sessions'), { uuid: 'uuid-archived' }),
      ...fillerLines,
    ]);
    assert.ok(Buffer.byteLength(text) > 2 * BACKFILL_BLOCK_BYTES,
      `the echo sits more than two 256 KiB blocks from EOF (${Buffer.byteLength(text)} bytes)`);
    fs.writeFileSync(`${file}.zst`, zlib.zstdCompressSync(Buffer.from(text)));
    assert.equal(fs.existsSync(file), false, 'only the archive is on disk — there is no plain file');

    // The fixture really resolves as an archive through the real resolver.
    assert.equal((await require('../lib/transcript-source').resolveTranscriptSource(file, {})).state, 'archived');

    // The reverse walk decodes the frame and finds the latest (here: only) echo.
    const found = await findLastClaudeModelEcho({ transcriptPath: file, providerSessionId: SESSION_ID });
    assert.equal(found.outcome, 'found');
    assert.equal(found.model, 'opus');
    assert.equal(found.display, 'Opus 5.5');
    assert.equal(found.evidenceId, 'transcript:uuid-archived');
    assert.ok(found.scannedBytes > 2 * BACKFILL_BLOCK_BYTES,
      `the walk read ${found.scannedBytes} bytes past the first two blocks`);
  } finally {
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
  }
});

// ------------------------------------------------------------------------------------------------
// BackfillLeadModelPin's outcomes. Never throws, at most one diagnostic per run.
// ------------------------------------------------------------------------------------------------
function spySource(real, reads) {
  return {
    resolveTranscriptSource: (...args) => real.resolveTranscriptSource(...args),
    readTranscriptRange: (...args) => { reads.push(args[0]); return real.readTranscriptRange(...args); },
  };
}

test('an existing pin row is `exists` with no transcript read and no diagnostic', async (t) => {
  const file = writeTranscript(t, [systemEcho(stdout('Set model to `Fable 5.1`'))]);
  const reads = [];
  const writes = [];
  const diagnostics = [];
  const result = await backfillLeadModelPin({
    ctmSessionId: 's1', transcriptPath: file, providerSessionId: SESSION_ID,
    source: spySource(require('../lib/transcript-source'), reads),
    readPin: () => ({ model: 'opus', processGeneration: 4 }),
    insertPinIfAbsent: async (input) => { writes.push(input); return 1; },
    diagnostic: (...args) => diagnostics.push(args),
  });
  assert.deepEqual(result, { outcome: 'exists' });
  assert.deepEqual(reads, [], 'a pin row means the step does no I/O at all');
  assert.deepEqual(writes, []);
  assert.deepEqual(diagnostics, [], 'and records nothing');
});

test('no transcript path is `no-transcript` with exactly one diagnostic', async () => {
  const diagnostics = [];
  for (const transcriptPath of ['', undefined, null]) {
    diagnostics.length = 0;
    const result = await backfillLeadModelPin({
      ctmSessionId: 's1', transcriptPath, providerSessionId: SESSION_ID, readPin: () => null,
      insertPinIfAbsent: async () => 1, diagnostic: (event, details) => diagnostics.push([event, details]),
    });
    assert.deepEqual(result, { outcome: 'no-transcript' });
    assert.deepEqual(diagnostics, [[LEAD_MODEL_PIN_BACKFILL_EVENT, { outcome: 'no-transcript' }]]);
  }
});

test('a losing insert (a row already there) is `exists`, not a failure', async (t) => {
  const file = writeTranscript(t, [systemEcho(stdout('Set model to `Opus 5.5`'), { uuid: 'uuid-x' })]);
  const diagnostics = [];
  const writes = [];
  const result = await backfillLeadModelPin({
    ctmSessionId: 's1', transcriptPath: file, providerSessionId: SESSION_ID, readPin: () => null,
    insertPinIfAbsent: async (input) => { writes.push(input); return 0; },
    diagnostic: (event, details) => diagnostics.push([event, details]),
  });
  assert.deepEqual(result, { outcome: 'exists', model: 'opus' });
  assert.deepEqual(writes, [{ ctmSessionId: 's1', model: 'opus', evidenceId: 'transcript:uuid-x' }]);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0][0], LEAD_MODEL_PIN_BACKFILL_EVENT);
  assert.equal(diagnostics[0][1].outcome, 'exists');
});

test('a win inserts once and records `pinned` with the model and the evidence', async (t) => {
  const file = writeTranscript(t, [
    userEcho(stdout('Set model to `Opus 5.5 (default)` and saved as your default for new sessions'), { uuid: 'uuid-w' }),
  ]);
  const diagnostics = [];
  const writes = [];
  let row = null;
  const result = await backfillLeadModelPin({
    ctmSessionId: 's1', transcriptPath: file, providerSessionId: SESSION_ID,
    readPin: () => row,
    insertPinIfAbsent: async (input) => { writes.push(input); row = { model: input.model }; return 1; },
    diagnostic: (event, details) => diagnostics.push([event, details]),
  });
  assert.deepEqual(result, { outcome: 'pinned', model: 'default' });
  assert.deepEqual(writes, [{ ctmSessionId: 's1', model: 'default', evidenceId: 'transcript:uuid-w' }]);
  assert.deepEqual(diagnostics, [[LEAD_MODEL_PIN_BACKFILL_EVENT,
    { outcome: 'pinned', fromBytes: 0, model: 'default', display: 'Opus 5.5 (default)', at: '2026-10-17T00:00:00.000Z', scannedBytes: fs.statSync(file).size }]]);
});

test('every throw of a read or a write is an `error` outcome — never a throw', async (t) => {
  const file = writeTranscript(t, [systemEcho(stdout('Set model to `Opus 5.5`'))]);
  const cases = [
    ['readPin throws', { readPin: () => { throw new Error('pin store down'); } }],
    ['the transcript vanishes', { transcriptPath: path.join(tmpDir(t), 'gone.jsonl') }],
    ['the write is refused', { insertPinIfAbsent: async () => { throw new Error('db owner disabled'); } }],
  ];
  for (const [label, overrides] of cases) {
    const diagnostics = [];
    const result = await backfillLeadModelPin({
      ctmSessionId: 's1', transcriptPath: file, providerSessionId: SESSION_ID,
      readPin: () => null, insertPinIfAbsent: async () => 1,
      diagnostic: (event, details) => diagnostics.push([event, details]),
      ...overrides,
    });
    assert.deepEqual(result, { outcome: 'error' }, label);
    assert.equal(diagnostics.length, 1, `${label}: exactly one diagnostic`);
    assert.equal(diagnostics[0][0], LEAD_MODEL_PIN_BACKFILL_EVENT);
    assert.equal(diagnostics[0][1].outcome, 'error');
    assert.ok(String(diagnostics[0][1].message).length <= 200 && String(diagnostics[0][1].message).length > 0, label);
  }
});

test('an aborted launch records `error` and writes nothing', async (t) => {
  const file = writeTranscript(t, [systemEcho(stdout('Set model to `Opus 5.5`'))]);
  const controller = new AbortController();
  controller.abort();
  const writes = [];
  const diagnostics = [];
  const result = await backfillLeadModelPin({
    ctmSessionId: 's1', transcriptPath: file, providerSessionId: SESSION_ID, signal: controller.signal,
    readPin: () => null, insertPinIfAbsent: async (input) => { writes.push(input); return 1; },
    diagnostic: (event, details) => diagnostics.push([event, details]),
  });
  assert.equal(result.outcome, 'error');
  assert.deepEqual(writes, [], 'an abort never writes a pin');
  assert.equal(diagnostics[0][1].message, 'The operation was aborted');
});

test('no-echo / unmapped / budget pass through as outcomes with one diagnostic each', async (t) => {
  const dir = tmpDir(t);
  const cases = [
    ['no-echo', jsonl([{ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }] }, sessionId: SESSION_ID }]), {}],
    ['unmapped', jsonl([systemEcho(stdout('Set model to deepseek-v4-flash'))]), {}],
    ['budget', jsonl([systemEcho(stdout('Set model to `Fable 5.1`')), '{"pad":"' + 'z'.repeat(64 * 1024) + '"}']), { budgetBytes: 512 }],
  ];
  for (const [expected, contents, overrides] of cases) {
    const file = path.join(dir, `${expected}.jsonl`);
    fs.writeFileSync(file, contents);
    const diagnostics = [];
    const writes = [];
    const result = await backfillLeadModelPin({
      ctmSessionId: 's1', transcriptPath: file, providerSessionId: SESSION_ID,
      readPin: () => null, insertPinIfAbsent: async (input) => { writes.push(input); return 1; },
      diagnostic: (event, details) => diagnostics.push([event, details]),
      ...overrides,
    });
    assert.deepEqual(result, { outcome: expected });
    assert.deepEqual(writes, [], `${expected}: no pin is written`);
    assert.equal(diagnostics.length, 1, `${expected}: exactly one diagnostic`);
    assert.equal(diagnostics[0][1].outcome, expected);
  }
});

// ------------------------------------------------------------------------------------------------
// The reverse walk against a trivially correct forward oracle, 200 seeded transcripts.
// ------------------------------------------------------------------------------------------------
test('the reverse walk agrees with a forward oracle over 200 seeded transcripts', async (t) => {
  const dir = tmpDir(t);
  const phrases = [
    'Set model to `Opus 5.5 (default)` and saved as your default for new sessions',
    'Set model to `Opus 5.5` and saved as your default for new sessions',
    'Set model to `Fable 5.1`',
    'Set model to `Haiku 4.5`',
    'Kept model as `Opus in plan mode, else Sonnet`',
    `Set model to ${ANSI_BOLD}Opus 4.8 (1M context)${ANSI_BOLD_OFF} and saved as your default for new sessions`,
    'Set model to Sonnet 5.5 for this session only',
    'Set model to deepseek-v4-flash',
    'Set model to `Fable 5.1`\n' + MANAGED_SETTINGS_SECOND_LINE.slice(1),
  ];
  for (let seed = 0; seed < 200; seed += 1) {
    const random = mulberry32(seed * 2654435761);
    const records = [];
    const lineCount = 4 + Math.floor(random() * 40);
    for (let index = 0; index < lineCount; index += 1) {
      records.push({ type: 'assistant', message: { content: [{ type: 'text',
        text: 'f'.repeat(Math.floor(random() * 3000)) }] }, sessionId: SESSION_ID });
    }
    const echoCount = 1 + Math.floor(random() * 3);
    for (let index = 0; index < echoCount; index += 1) {
      const body = phrases[Math.floor(random() * phrases.length)];
      const at = Math.floor(random() * records.length);
      const record = random() < 0.5
        ? userEcho(stdout(body), { uuid: `uuid-${seed}-${index}` })
        : systemEcho(stdout(body), { uuid: `uuid-${seed}-${index}` });
      records[at] = record;
    }
    // Half the fixtures cross the 256 KiB block boundary, so the walk really has to carry a record
    // fragment from one block into the next.
    if (random() < 0.5) {
      const pad = Math.floor(200 * 1024 + random() * 400 * 1024);
      records.splice(Math.floor(random() * records.length), 0,
        `{"type":"assistant","note":"${'y'.repeat(pad)}"}`);
    }
    // ... and a quarter end with a VALID record longer than the 1 MiB line cap that DOES carry an
    // echo: both sides must skip it unparsed and fall back to the older echo.
    if (random() < 0.25) {
      records.push({ ...userEcho(stdout(phrases[Math.floor(random() * phrases.length)]), { uuid: `uuid-${seed}-overcap` }),
        pad: 'w'.repeat(Math.floor(1.2 * 1024 * 1024)) });
    }
    const text = records.map((record) => JSON.stringify(record)).join('\n') + '\n';
    const file = path.join(dir, `t10-${seed}.jsonl`);
    fs.writeFileSync(file, text);
    const expected = forwardOracle(text, SESSION_ID);
    const actual = await findLastClaudeModelEcho({ transcriptPath: file, providerSessionId: SESSION_ID,
      budgetBytes: Buffer.byteLength(text) });
    const label = `seed ${seed}`;
    assert.equal(actual.outcome, expected.outcome, label);
    if (expected.outcome === 'found') {
      assert.equal(actual.model, expected.model, label);
      assert.equal(actual.display, expected.display, label);
      if (expected.evidenceId) assert.equal(actual.evidenceId, expected.evidenceId, label);
    } else if (expected.outcome === 'unmapped') {
      assert.equal(actual.display, expected.display, label);
    }
    fs.rmSync(file, { force: true });
  }
});

// ------------------------------------------------------------------------------------------------
// The bounded scan and the resume-position record.
//
// The first is the complexity contract: the per-line marker search is bounded to the line, so a scan cost
// is O(bytes). The second records how far a no-echo scan reached, so the NEXT restore of the same file
// identity reads only the appended tail.
// ------------------------------------------------------------------------------------------------

const ECHO_OPEN_BYTES = Buffer.from('<local-command-stdout>');
const COMPLEXITY_TARGET_BYTES = 20 * 1024 * 1024;

// A synthetic ~20 MB no-echo transcript of many ~500-byte lines, built once in before() and removed
// in after.
let complexityDir = null;
let complexityFile = null;
before(() => {
  complexityDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pin-backfill-complexity-'));
  complexityFile = path.join(complexityDir, 'no-echo.jsonl');
  const line = Buffer.from(`${JSON.stringify({ type: 'assistant', sessionId: SESSION_ID, uuid: 'uuid-filler',
    message: { role: 'assistant', content: [{ type: 'text', text: 'z'.repeat(400) }] } })}\n`);
  assert.ok(line.length >= 400 && line.length <= 700, 'the fixture lines are ~500 bytes');
  const chunks = [];
  for (let written = 0; written < COMPLEXITY_TARGET_BYTES; written += line.length) chunks.push(line);
  fs.writeFileSync(complexityFile, Buffer.concat(chunks));
  assert.ok(fs.statSync(complexityFile).size >= COMPLEXITY_TARGET_BYTES, 'the fixture is ~20 MB');
});
after(() => {
  if (complexityDir) fs.rmSync(complexityDir, { recursive: true, force: true });
});

// The bounded per-line search. The pre-change code searched from `lineStart` to the END
// of the 256 KiB region for every line, so a no-match scan cost O(lines × bytes) — hundreds of times
// the cost of touching each byte once. That contract is a COUNT, not a duration: one native `indexOf`
// sweep per region hands ~size bytes to the matcher, while the per-line search hands it
// ~lines × region/2. The wall-time ratio this test used to assert cannot carry the contract on a
// shared host: the two sides do different work mixes (the scan also concats the carry, sweeps again
// for the newline and opens a handle), so uneven descheduling under load moved the ratio past 3× with
// no code change (flake ledger, hostLoad 20). The counted bytes below do not move with
// load: ~1.001× here on both an idle and a busy host, and 255× for the pre-change search.
async function countMarkerSearch(run) {
  const realIndexOf = Buffer.prototype.indexOf;
  let calls = 0;
  let bytes = 0;
  Buffer.prototype.indexOf = function countedIndexOf(searchValue, offset) {
    if (Buffer.isBuffer(searchValue) && searchValue.equals(ECHO_OPEN_BYTES)) {
      calls += 1;
      bytes += Math.max(0, this.length - (typeof offset === 'number' && offset > 0 ? offset : 0));
    }
    return realIndexOf.call(this, searchValue, offset);
  };
  try {
    const value = await run();
    return { calls, bytes, value };
  } finally {
    Buffer.prototype.indexOf = realIndexOf;
  }
}

test('a 20 MB no-echo scan searches under 3× the bytes of one Buffer#indexOf sweep', async (t) => {
  const bytes = fs.readFileSync(complexityFile);
  assert.equal(bytes.indexOf(ECHO_OPEN_BYTES), -1, 'the fixture really carries no echo');
  const size = fs.statSync(complexityFile).size;
  const source = require('../lib/transcript-source');
  // One read pass over the file's bytes + one indexOf per block: what "sweep the same bytes once"
  // costs when the bytes must come off the disk first.
  const sweepOnce = async () => {
    const start = process.hrtime.bigint();
    const reader = await source.openTranscriptReader(complexityFile);
    try {
      for (let position = size; position > 0;) {
        const blockStart = Math.max(0, position - BACKFILL_BLOCK_BYTES);
        (await reader.read(blockStart, position)).indexOf(ECHO_OPEN_BYTES);
        position = blockStart;
      }
    } finally {
      await reader.close();
    }
    return Number(process.hrtime.bigint() - start) / 1e6;
  };
  const bareSweepOnce = () => {
    const start = process.hrtime.bigint();
    bytes.indexOf(ECHO_OPEN_BYTES);
    return Number(process.hrtime.bigint() - start) / 1e6;
  };
  const scanOnce = async () => {
    const start = process.hrtime.bigint();
    const result = await findLastClaudeModelEcho({ transcriptPath: complexityFile, providerSessionId: SESSION_ID });
    return { ms: Number(process.hrtime.bigint() - start) / 1e6, result };
  };
  // Warm both paths (JIT + page cache) before the counted runs.
  const warm = await scanOnce();
  assert.equal(warm.result.outcome, 'no-echo');
  assert.equal(warm.result.scannedBytes, size);
  await sweepOnce();

  const scan = await countMarkerSearch(scanOnce);
  const sweep = await countMarkerSearch(sweepOnce);
  assert.equal(scan.value.result.outcome, 'no-echo');
  assert.equal(scan.value.result.scannedBytes, size);
  assert.equal(sweep.calls, Math.ceil(size / BACKFILL_BLOCK_BYTES), 'the reference sweeps each block once');
  assert.ok(scan.calls <= sweep.calls, `one native sweep per region, not one per line (${scan.calls} searches)`);
  assert.ok(scan.bytes < 3 * sweep.bytes,
    `the scan searched ${scan.bytes} bytes; one read + indexOf sweep over the same bytes searched ${sweep.bytes}`);

  // Printed, never asserted: the wall-time ratio is host-load dependent — it is why this test flaked.
  let bestBare = Infinity;
  for (let round = 0; round < 2; round += 1) bestBare = Math.min(bestBare, bareSweepOnce());
  t.diagnostic(`20 MB scan ${scan.value.ms.toFixed(1)} ms | same-read indexOf sweep ${sweep.value.toFixed(1)} ms `
    + `(${(scan.value.ms / sweep.value).toFixed(2)}×) | bare in-memory indexOf ${bestBare.toFixed(2)} ms `
    + `(${(scan.value.ms / bestBare).toFixed(1)}×, unreachable: reading the bytes is ${(sweep.value / bestBare).toFixed(1)}× a bare sweep)`);
});

// One scan of a plain file opens the transcript exactly once.
test('one scan of a plain file opens it exactly once', async (t) => {
  const file = writeTranscript(t, [
    { type: 'assistant', message: { content: [{ type: 'text', text: 'q'.repeat(300 * 1024) }] }, sessionId: SESSION_ID },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'tail' }] }, sessionId: SESSION_ID },
  ]);
  assert.ok(fs.statSync(file).size > BACKFILL_BLOCK_BYTES, 'the fixture spans more than one 256 KiB block');
  const real = require('../lib/transcript-source');
  let opens = 0;
  let perBlockReads = 0;
  const source = {
    resolveTranscriptSource: (...args) => real.resolveTranscriptSource(...args),
    readTranscriptRange: (...args) => { perBlockReads += 1; return real.readTranscriptRange(...args); },
    openTranscriptReader: async (...args) => { opens += 1; return real.openTranscriptReader(...args); },
  };
  const found = await findLastClaudeModelEcho({ transcriptPath: file, providerSessionId: SESSION_ID, source });
  assert.equal(found.outcome, 'no-echo');
  assert.equal(opens, 1, 'the walk opened the transcript once, not once per 256 KiB block');
  assert.equal(perBlockReads, 0, 'the injected reader was used instead of the per-block call');
});

// A recorded no-echo scan makes the next restore read only the appended tail.
test('a recorded no-echo scan reads nothing; an appended echo is found in the tail', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'grow.jsonl');
  fs.writeFileSync(file, jsonl([
    { type: 'assistant', message: { content: [{ type: 'text', text: 'a'.repeat(300 * 1024) }] }, sessionId: SESSION_ID },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'no echo here' }] }, sessionId: SESSION_ID },
  ]));
  const records = [];
  const base = {
    ctmSessionId: SESSION_ID, providerSessionId: SESSION_ID, readPin: () => null,
    insertPinIfAbsent: async () => 1, recordScan: async (input) => { records.push(input); },
  };

  // First restore: no record yet, so the whole file is scanned and the reached offset recorded.
  const firstDiagnostics = [];
  const first = await backfillLeadModelPin({ ...base, transcriptPath: file, readScan: () => null,
    diagnostic: (event, details) => firstDiagnostics.push(details) });
  const sizeAtFirst = fs.statSync(file).size;
  assert.deepEqual(first, { outcome: 'no-echo' });
  assert.equal(records.length, 1, 'a no-echo scan of a plain file records its offset');
  assert.equal(records[0].scannedToBytes, sizeAtFirst, 'the file ends in \\n, so its size is a line boundary');
  assert.equal(firstDiagnostics[0].fromBytes, 0);
  assert.equal(firstDiagnostics[0].scannedBytes, sizeAtFirst);

  // An unchanged file reads nothing at all.
  const secondDiagnostics = [];
  const second = await backfillLeadModelPin({ ...base, transcriptPath: file, readScan: () => records[0],
    diagnostic: (event, details) => secondDiagnostics.push(details) });
  assert.deepEqual(second, { outcome: 'no-echo' });
  assert.equal(secondDiagnostics[0].scannedBytes, 0, 'the unchanged file read zero bytes');
  assert.equal(secondDiagnostics[0].fromBytes, sizeAtFirst);
  assert.equal(records.length, 1, 'an unchanged file records nothing new');

  // Append one real `/model` echo — the tail scan finds it without rereading the head.
  const appended = `${JSON.stringify(systemEcho(stdout('Set model to \`Opus 5.5\`'), { uuid: 'uuid-tail' }))}\n`;
  fs.appendFileSync(file, appended);
  const writes = [];
  const thirdDiagnostics = [];
  const third = await backfillLeadModelPin({ ...base, transcriptPath: file, readScan: () => records[0],
    insertPinIfAbsent: async (input) => { writes.push(input); return 1; },
    diagnostic: (event, details) => thirdDiagnostics.push(details) });
  assert.deepEqual(third, { outcome: 'pinned', model: 'opus' });
  assert.deepEqual(writes, [{ ctmSessionId: SESSION_ID, model: 'opus', evidenceId: 'transcript:uuid-tail' }]);
  assert.equal(thirdDiagnostics[0].fromBytes, sizeAtFirst, 'the scan started at the recorded offset');
  assert.equal(thirdDiagnostics[0].scannedBytes, Buffer.byteLength(appended), 'only the appended tail was read');
});

// A replaced file or a shrunk file falls back to a full scan from EOF.
test('a different ino or a shrunk file ignores the record and rescans', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'identity.jsonl');
  fs.writeFileSync(file, jsonl([{ type: 'assistant', message: { content: [{ type: 'text', text: 'no echo' }] }, sessionId: SESSION_ID }]));
  const stat = fs.statSync(file);
  const cases = [
    ['a replaced file (different ino)', { scannedToBytes: 1, dev: stat.dev, ino: stat.ino + 424242 }],
    ['a shrunk file (offset past EOF)', { scannedToBytes: stat.size + 4096, dev: stat.dev, ino: stat.ino }],
  ];
  for (const [label, scan] of cases) {
    const diagnostics = [];
    const result = await backfillLeadModelPin({
      ctmSessionId: SESSION_ID, transcriptPath: file, providerSessionId: SESSION_ID, readPin: () => null,
      insertPinIfAbsent: async () => 1, readScan: () => scan, recordScan: async () => {},
      diagnostic: (event, details) => diagnostics.push(details),
    });
    assert.deepEqual(result, { outcome: 'no-echo' }, label);
    assert.equal(diagnostics[0].fromBytes, 0, `${label}: the record is ignored`);
    assert.equal(diagnostics[0].scannedBytes, stat.size, `${label}: the whole file is rescanned`);
  }
});

// The recorded offset is a LINE BOUNDARY, never a mid-line offset.
test('a file not ending in \\n records the offset after its last \\n', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'no-trailing-newline.jsonl');
  const head = `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'head' }] }, sessionId: SESSION_ID })}\n`;
  const partial = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] }, sessionId: SESSION_ID });
  fs.writeFileSync(file, head + partial); // NO trailing newline
  const records = [];
  const result = await backfillLeadModelPin({
    ctmSessionId: SESSION_ID, transcriptPath: file, providerSessionId: SESSION_ID, readPin: () => null,
    insertPinIfAbsent: async () => 1, readScan: () => null, recordScan: async (input) => { records.push(input); },
    diagnostic: () => {},
  });
  assert.deepEqual(result, { outcome: 'no-echo' });
  const stat = fs.statSync(file);
  assert.equal(records.length, 1);
  assert.equal(records[0].scannedToBytes, Buffer.byteLength(head), 'the boundary is the start of the partial final line');
  assert.notEqual(records[0].scannedToBytes, stat.size, 'the mid-line EOF is never recorded as a boundary');
  assert.equal(records[0].dev, stat.dev);
  assert.equal(records[0].ino, stat.ino);

  // ... and a file with no newline at all records nothing (offset 0 is not a boundary worth keeping).
  const none = path.join(dir, 'no-newline.jsonl');
  fs.writeFileSync(none, partial);
  const noneRecords = [];
  await backfillLeadModelPin({
    ctmSessionId: SESSION_ID, transcriptPath: none, providerSessionId: SESSION_ID, readPin: () => null,
    insertPinIfAbsent: async () => 1, readScan: () => null, recordScan: async (input) => { noneRecords.push(input); },
    diagnostic: () => {},
  });
  assert.deepEqual(noneRecords, [], 'a file with no newline records nothing');
});

// Only a no-echo scan of a known plain file records; pinned / unmapped / budget / error never do.
test('pinned, unmapped, budget and error record nothing', async (t) => {
  const dir = tmpDir(t);
  const cases = [
    ['pinned', jsonl([systemEcho(stdout('Set model to `Opus 5.5`'), { uuid: 'uuid-r5' })]), {}],
    ['unmapped', jsonl([systemEcho(stdout('Set model to deepseek-v4-flash'))]), {}],
    ['budget', jsonl([systemEcho(stdout('Set model to `Fable 5.1`')), '{"pad":"' + 'z'.repeat(64 * 1024) + '"}']), { budgetBytes: 512 }],
  ];
  for (const [outcome, contents, overrides] of cases) {
    const file = path.join(dir, `${outcome}.jsonl`);
    fs.writeFileSync(file, contents);
    const records = [];
    const result = await backfillLeadModelPin({
      ctmSessionId: SESSION_ID, transcriptPath: file, providerSessionId: SESSION_ID, readPin: () => null,
      insertPinIfAbsent: async () => 1, readScan: () => null, recordScan: async (input) => { records.push(input); },
      diagnostic: () => {}, ...overrides,
    });
    assert.equal(result.outcome, outcome);
    assert.deepEqual(records, [], `${outcome}: nothing is recorded`);
  }
  const records = [];
  const missing = path.join(dir, 'gone.jsonl');
  const result = await backfillLeadModelPin({
    ctmSessionId: SESSION_ID, transcriptPath: missing, providerSessionId: SESSION_ID, readPin: () => null,
    insertPinIfAbsent: async () => 1, readScan: () => null, recordScan: async (input) => { records.push(input); },
    diagnostic: () => {},
  });
  assert.equal(result.outcome, 'error');
  assert.deepEqual(records, [], 'error: nothing is recorded');
});

// A tail scan that DOES carry an echo returns it (the newest echo can only be in the tail),
// and a tail scan carrying none is still no-echo — the older region was already proven echo-free.
test('a tail-only scan is exact — the oldest region is never reread', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'tail.jsonl');
  const head = jsonl([
    systemEcho(stdout('Set model to `Fable 5.1`'), { uuid: 'uuid-older' }),
    { type: 'assistant', message: { content: [{ type: 'text', text: 'h'.repeat(300 * 1024) }] }, sessionId: SESSION_ID },
  ]);
  fs.writeFileSync(file, head);
  const fromBytes = fs.statSync(file).size;

  // With nothing appended, the tail is empty: no-echo, zero bytes, and the OLD (mapped) echo in the
  // head is deliberately not consulted.
  const empty = await findLastClaudeModelEcho({ transcriptPath: file, providerSessionId: SESSION_ID, fromBytes });
  assert.equal(empty.outcome, 'no-echo');
  assert.equal(empty.scannedBytes, 0);

  // Append an unmapped echo: the tail scan reaches it and answers `unmapped`.
  const unmapped = `${JSON.stringify(systemEcho(stdout('Set model to deepseek-v4-flash'), { uuid: 'uuid-tail-unmapped' }))}\n`;
  fs.appendFileSync(file, unmapped);
  const viaTail = await findLastClaudeModelEcho({ transcriptPath: file, providerSessionId: SESSION_ID, fromBytes });
  assert.equal(viaTail.outcome, 'unmapped');
  assert.equal(viaTail.display, 'deepseek-v4-flash');
  assert.equal(viaTail.scannedBytes, Buffer.byteLength(unmapped));

  // Append a mapped echo: the tail scan reaches IT (the newest one) and never reads the head.
  const mapped = `${JSON.stringify(userEcho(stdout('Set model to `Haiku 4.5`'), { uuid: 'uuid-tail-mapped' }))}\n`;
  fs.appendFileSync(file, mapped);
  const viaTail2 = await findLastClaudeModelEcho({ transcriptPath: file, providerSessionId: SESSION_ID, fromBytes });
  assert.equal(viaTail2.outcome, 'found');
  assert.equal(viaTail2.model, 'haiku');
  assert.equal(viaTail2.evidenceId, 'transcript:uuid-tail-mapped');
  assert.equal(viaTail2.scannedBytes, Buffer.byteLength(unmapped) + Buffer.byteLength(mapped));

  // The same file scanned from EOF (no record) still agrees — the head echo is never the winner.
  const whole = await findLastClaudeModelEcho({ transcriptPath: file, providerSessionId: SESSION_ID });
  assert.equal(whole.outcome, 'found');
  assert.equal(whole.evidenceId, 'transcript:uuid-tail-mapped');
});

// ------------------------------------------------------------------------------------------------
// The durable store half. The tests above drive `backfillLeadModelPin` with
// in-memory readScan/recordScan stubs; these two drive the REAL store against a real (temp,
// in-memory) handle, so the ensure-only v75 DDL, the upsert and the round-trip are pinned here.
// ------------------------------------------------------------------------------------------------

// Every handle this file opens is closed in the module-level after (never leak a handle).
const SCAN_DBS = [];
after(() => { for (const db of SCAN_DBS) db.close(); });

function scanDb() {
  const db = new Database(':memory:');
  SCAN_DBS.push(db);
  return db;
}

// The production probe's contract: a table name → boolean, exactly `writeLock._tableExists`.
function tableExistsOn(db) {
  return (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(String(name || ''));
}

test('the scan store round-trips, upserts in place, and reads null without a table', () => {
  const db = scanDb();
  const store = createSessionLeadModelStore({ getCoreDb: () => db, tableExists: tableExistsOn(db) });
  const id = 'scan-round-trip';

  assert.equal(store.getScan(id), null, 'a database that never recorded a scan has no table and reads null');
  assert.equal(store.getScan(''), null, 'a blank id short-circuits the read');

  assert.equal(store.recordScan({ ctmSessionId: id, scannedToBytes: 4096, dev: 7, ino: 11 }), 1, 'the first scan inserts one row');
  assert.deepEqual(store.getScan(id), { scannedToBytes: 4096, dev: 7, ino: 11 });

  // One row per session: a later scan OVERWRITES the offset and the identity it was measured against.
  assert.equal(store.recordScan({ ctmSessionId: id, scannedToBytes: 8192, dev: 7, ino: 12 }), 1, 'the upsert reports one changed row');
  assert.deepEqual(store.getScan(id), { scannedToBytes: 8192, dev: 7, ino: 12 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM lead_model_pin_scans').get().n, 1, 'the upsert never grows the table');

  // A caller bug (a non-integer offset or identity) writes nothing: the offset must stay trustworthy.
  const before = store.getScan(id);
  assert.equal(store.recordScan({ ctmSessionId: id, scannedToBytes: 1.5, dev: 7, ino: 12 }), 0);
  assert.equal(store.recordScan({ ctmSessionId: id, scannedToBytes: 8192, dev: 7 }), 0);
  assert.equal(store.recordScan({}), 0, 'no session id writes nothing');
  assert.deepEqual(store.getScan(id), before, 'a refused write leaves the row exactly as it was');

  // ... and with no table at all the read opens no handle and returns null — the get() contract.
  const missing = createSessionLeadModelStore({
    getCoreDb: () => { throw new Error('a read must never open the handle for a missing table'); },
    tableExists: () => false,
  });
  assert.equal(missing.getScan('any-session'), null, 'a missing table reads null without touching the handle');
});

test('through the real store, a second backfill of an unchanged transcript reads zero bytes', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'restore.jsonl');
  fs.writeFileSync(file, jsonl([
    { type: 'assistant', message: { content: [{ type: 'text', text: 'h'.repeat(300 * 1024) }] }, sessionId: SESSION_ID },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'no echo here' }] }, sessionId: SESSION_ID },
  ]));

  const db = scanDb();
  const store = createSessionLeadModelStore({ getCoreDb: () => db, tableExists: tableExistsOn(db) });
  const base = {
    ctmSessionId: SESSION_ID, transcriptPath: file, providerSessionId: SESSION_ID, readPin: () => null,
    insertPinIfAbsent: async () => 1,
    readScan: (sid) => store.getScan(sid),
    recordScan: (input) => store.recordScan(input),
  };

  // First restore: nothing recorded, so the whole file is scanned and the offset lands in the table.
  const firstDiagnostics = [];
  const first = await backfillLeadModelPin({ ...base, diagnostic: (event, details) => firstDiagnostics.push(details) });
  const stat = fs.statSync(file);
  const size = stat.size;
  assert.deepEqual(first, { outcome: 'no-echo' });
  assert.equal(firstDiagnostics[0].scannedBytes, size, 'the first restore reads the whole file');
  assert.deepEqual(store.getScan(SESSION_ID), { scannedToBytes: size, dev: stat.dev, ino: stat.ino },
    'the store holds the reached offset with the file identity it was measured against');

  // Second restore of the SAME unchanged file: the store's record makes it read nothing at all.
  const secondDiagnostics = [];
  const second = await backfillLeadModelPin({ ...base, diagnostic: (event, details) => secondDiagnostics.push(details) });
  assert.deepEqual(second, { outcome: 'no-echo' });
  assert.equal(secondDiagnostics[0].scannedBytes, 0, 'the second restore rereads nothing');
  assert.equal(secondDiagnostics[0].fromBytes, size, 'its scan started at the recorded offset');

  // A real echo appended to the tail is still found, without rereading the head.
  const appended = `${JSON.stringify(systemEcho(stdout('Set model to `Opus 5.5`'), { uuid: 'uuid-store-tail' }))}\n`;
  fs.appendFileSync(file, appended);
  const writes = [];
  const thirdDiagnostics = [];
  const third = await backfillLeadModelPin({ ...base, insertPinIfAbsent: async (input) => { writes.push(input); return 1; },
    diagnostic: (event, details) => thirdDiagnostics.push(details) });
  assert.deepEqual(third, { outcome: 'pinned', model: 'opus' });
  assert.deepEqual(writes, [{ ctmSessionId: SESSION_ID, model: 'opus', evidenceId: 'transcript:uuid-store-tail' }]);
  assert.equal(thirdDiagnostics[0].fromBytes, size, 'the tail scan started at the recorded offset');
  assert.equal(thirdDiagnostics[0].scannedBytes, Buffer.byteLength(appended), 'only the appended tail was read');
});
