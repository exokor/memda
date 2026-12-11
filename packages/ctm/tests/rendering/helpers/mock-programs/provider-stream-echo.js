#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const provider = process.argv[2] === 'claude' ? 'claude' : 'codex';
const fixtureArg = process.argv[3];
if (!fixtureArg) {
  process.stderr.write('usage: provider-stream-echo.js <codex|claude> <fixture>\n');
  process.exit(2);
}

const fixturePath = path.isAbsolute(fixtureArg)
  ? fixtureArg
  : path.join(__dirname, '..', '..', 'fixtures', fixtureArg);
function suppressTerminalQueries(bytes) {
  // Query replies share the PTY input channel with user keystrokes. They are
  // useful in protocol tests, but make this latency fixture ambiguous because
  // a reply split can consume the next printable user byte as its terminator.
  // Equal-width SGR replacements preserve every captured timing offset.
  return Buffer.from(bytes.toString('latin1')
    .replaceAll('\x1b[>7u', '\x1b[00m')
    .replaceAll('\x1b[?1004h', '\x1b[00000m')
    .replaceAll('\x1b[6n', '\x1b[0m')
    .replaceAll('\x1b[?u', '\x1b[0m')
    .replaceAll('\x1b[c', '\x1b[m'), 'latin1');
}

const corpus = suppressTerminalQueries(fs.readFileSync(fixturePath));
const frameCount = Math.max(1, Math.ceil(400_000 / Math.max(1, corpus.length)));
const timingPath = `${fixturePath}.timing.json`;
function chunkUntimedCapture(bytes) {
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 4096) {
    chunks.push({ bytes: bytes.subarray(offset, offset + 4096), delayMs: 16 });
  }
  return chunks;
}
const capturedChunks = fs.existsSync(timingPath)
  ? JSON.parse(fs.readFileSync(timingPath, 'utf8')).map((row) => ({
    bytes: corpus.subarray(Number(row.offset) || 0, (Number(row.offset) || 0) + (Number(row.length) || 0)),
    delayMs: Math.min(50, Math.max(1, Math.round((Number(row.delayMs) || 0) * 0.5))),
  })).filter((row) => row.bytes.length > 0)
  : chunkUntimedCapture(corpus);
let input = '';
let frame = 0;
let chunkIndex = 0;
let writing = false;
let inputDirty = false;
let started = false;
let readyTimer = null;
let synchronizedOutputOpen = false;
let syncScanTail = '';
let startControlBuffer = '';
let inputPauseUntil = 0;
let waitingForMeasureStart = false;
const START_TOKEN = 'CTM_START_7f9a';
const INPUT_CHECKPOINT_MS = 16;
const progressPath = String(process.env.CTM_PROVIDER_PROGRESS_PATH || '');

function publishProgress() {
  if (!progressPath) return;
  try {
    fs.writeFileSync(progressPath, JSON.stringify({
      synchronizedOutputOpen,
      frame,
      chunkIndex,
      at: Date.now(),
    }));
  } catch {}
}

try { process.stdin.setRawMode(true); } catch {}
process.stdin.resume();

function deterministicFooter(state) {
  return '\x1b[2J\x1b[H'
    + `${provider.toUpperCase()}_PROVIDER_STREAM\r\n`
    + `${state}\r\n\r\n`
    + `INPUT:${input}\x1b[0K`;
}

function noteSyncState(body) {
  const wasOpen = synchronizedOutputOpen;
  const current = Buffer.isBuffer(body) ? body.toString('latin1') : String(body || '');
  const text = syncScanTail + current;
  let cursor = 0;
  for (;;) {
    const openAt = text.indexOf('\x1b[?2026h', cursor);
    const closeAt = text.indexOf('\x1b[?2026l', cursor);
    if (openAt < 0 && closeAt < 0) break;
    if (openAt >= 0 && (closeAt < 0 || openAt < closeAt)) {
      synchronizedOutputOpen = true;
      cursor = openAt + 8;
    } else {
      synchronizedOutputOpen = false;
      cursor = closeAt + 8;
    }
  }
  syncScanTail = text.slice(-7);
  if (synchronizedOutputOpen !== wasOpen) publishProgress();
}

function writePayload(body, callback) {
  writing = true;
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body);
  noteSyncState(payload);
  process.stdout.write(payload, () => {
    writing = false;
    if (inputDirty && !synchronizedOutputOpen) {
      inputDirty = false;
      writeInputEcho(callback);
      return;
    }
    callback?.();
  });
}

function writeAtomic(body, callback) {
  writePayload(Buffer.concat([
    Buffer.from('\x1b[?2026h'),
    Buffer.isBuffer(body) ? body : Buffer.from(body),
    Buffer.from('\x1b[?2026l'),
  ]), callback);
}

function writeInputEcho(callback) {
  if (writing || synchronizedOutputOpen) { inputDirty = true; return; }
  writeAtomic(`\x1b[4;1HINPUT:${input}\x1b[0K`, callback);
}

function withNativeComposer(bytes) {
  if (!input) return bytes;
  const composer = `\x1b[4;1HINPUT:${input}\x1b[0K`;
  if (provider !== 'codex') return Buffer.concat([bytes, Buffer.from(composer)]);
  const close = '\x1b[?2026l';
  const text = bytes.toString('latin1');
  if (!text.includes(close)) return bytes;
  return Buffer.from(text.replaceAll(
    close,
    `${composer}${close}`,
  ), 'latin1');
}

function writeNextFrame() {
  if (writing) return;
  if (frame >= frameCount) {
    writeAtomic(deterministicFooter('STREAM_DONE'));
    return;
  }
  const row = capturedChunks[chunkIndex++];
  setTimeout(() => {
    const deliver = () => writePayload(withNativeComposer(row.bytes), () => {
      const advance = () => {
        if (chunkIndex < capturedChunks.length) {
          writeNextFrame();
          return;
        }
        chunkIndex = 0;
        frame += 1;
        if (frame === 1) {
          waitingForMeasureStart = true;
          writeAtomic(deterministicFooter(`MEASURE_READY:${frame}/${frameCount}`));
          return;
        }
        writeAtomic(deterministicFooter(`STREAMING:${frame}/${frameCount}`), () => {
          setTimeout(writeNextFrame, 25);
        });
      };
      if (input && !synchronizedOutputOpen) writeInputEcho(advance);
      else advance();
    });
    const pauseMs = Math.max(0, inputPauseUntil - Date.now());
    if (pauseMs > 0) setTimeout(deliver, pauseMs);
    else deliver();
  }, row.delayMs);
}

function beginStream() {
  if (writing) {
    setTimeout(beginStream, 1);
    return;
  }
  writeAtomic(deterministicFooter(`STREAMING:0/${frameCount}`), () => {
    setTimeout(writeNextFrame, 25);
  });
}

function acceptUserInput(raw) {
  inputPauseUntil = Date.now() + INPUT_CHECKPOINT_MS;
  for (const character of raw) {
    const byte = character.charCodeAt(0);
    if (byte === 0x7f || byte === 0x08) input = input.slice(0, -1);
    else if (byte >= 0x20 && byte <= 0x7e) input += String.fromCharCode(byte);
  }
}

process.stdin.on('data', (chunk) => {
  const raw = chunk.toString('latin1');
  if (!started) {
    // This unique harness control token is not provider input. Detect it before
    // protocol parsing so a preceding partial device reply cannot retain it in
    // carry and prevent the benchmark from starting.
    startControlBuffer = (startControlBuffer + raw.replace(/[^\x20-\x7e]/g, '')).slice(-64);
    if (startControlBuffer.includes(START_TOKEN)) {
      started = true;
      startControlBuffer = '';
      clearInterval(readyTimer);
      beginStream();
    }
    return;
  }
  if (waitingForMeasureStart) {
    waitingForMeasureStart = false;
    acceptUserInput(raw);
    writeAtomic(deterministicFooter(`STREAMING:${frame}/${frameCount}`), () => {
      setTimeout(writeNextFrame, 25);
    });
    return;
  }
  // Startup query/focus modes are neutralized in suppressTerminalQueries, so
  // post-start PTY input is exclusively the benchmark's printable key stream.
  acceptUserInput(raw);
  writeInputEcho();
});

publishProgress();
writeAtomic(deterministicFooter('STREAM_READY'));
readyTimer = setInterval(() => {
  if (!started && !writing) writeAtomic(deterministicFooter('STREAM_READY'));
}, 250);
setTimeout(() => process.exit(0), 150_000).unref();
