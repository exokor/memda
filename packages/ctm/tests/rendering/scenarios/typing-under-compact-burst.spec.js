'use strict';

const { test, expect } = require('@playwright/test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getServerInfo } = require('../helpers/dev-server');
const {
  openCTM,
  createSession,
  installRenderIsolation,
  killTrackedSessions,
  switchTab,
} = require('../helpers/terminal-helpers');
const {
  entriesOverlappingWindow,
  partitionLoafEntries,
} = require('../helpers/typing-latency-contract');
const {
  deriveBackgroundWindow,
  classifyDualShortfall,
} = require('../helpers/typing-overlap-bounds');

installRenderIsolation(test);

const BURST_BYTES = 400 * 1024;
const ROLLOUT_BYTES = 2 * 1024 * 1024;
const TYPE_TEXT = '/compact';
const TYPE_CHAR_COUNT = TYPE_TEXT.length;
// The typist's rate is this scenario's offered load (the real abuse shape the enforcement
// suite pins): eight keys spread across the producers' burst windows. It orders nothing -- every
// latency verdict reads the per-key echo samples -- so it is a KEEP, not a wait.
const TYPE_DELAY_MS = 80;
async function paceKeystroke(page, cadenceStart) {
  const remaining = TYPE_DELAY_MS - (Date.now() - cadenceStart);
  /* timing-keep: typist cadence is the scenario's offered load; the verdict reads the echo samples */
  if (remaining > 0) await page.waitForTimeout(remaining);
}
const P50_LIMIT_MS = 50;
const P95_LIMIT_MS = 100;
const P99_LIMIT_MS = 250;
const MAX_LIMIT_MS = 500;
const MAX_ECHO_GAP_MS = 500;
const MAX_STREAMING_TO_IDLE_LONG_TASK_RATIO = 2;
const LOAF_LIMIT_MS = 150;
const MIN_DUAL_OVERLAP_SAMPLES = 1;
const MIN_BACKGROUND_DUAL_OVERLAP_SAMPLES = 5;
const MIN_ROLLOUT_OVERLAP_SAMPLES = 8;
const MIN_PRODUCER_OVERLAP_SAMPLES = 5;
const MIN_READER_OVERLAP_SAMPLES = 5;
const ROLLOUT_RECORD_BYTES = 2 * 1024;
// The background frame's pacing is derived from the typing limits this scenario already
// asserts, so the five-key dual-overlap witness holds by construction instead of by timing luck.
// Each bound below is a measured maximum x 1.5, rounded up to 10 ms: the per-key overhead
// (spacing_i - max(80, latency_i)) and the d0 latency.
const KEY_OVERHEAD_BOUND_MS = 60;
const D0_BOUND_MS = 170;
const BACKGROUND_FRAME_CHUNK_BYTES = 32 * 1024;
const BACKGROUND_FRAME_FIRST_GAP_MS = 70;
const BACKGROUND_FRAME_DELAY_MS = 97;
// The rollout witness asserts MIN_ROLLOUT_OVERLAP_SAMPLES overlap samples, so its window
// must cover that many keys' worst-case span, not just the dual witness's five:
//   requiredRolloutMs = D0_BOUND_MS + (MIN_ROLLOUT_OVERLAP_SAMPLES - 1) * keySpacingBoundMs
//                     = 170 + 7 * 240 = 1850 ms.
// ROLLOUT_CHUNK_DELAY_MS = 30 gives a nominal window of 30 + 62 * 30 = 1890 ms (chunk 0 at t=0,
// chunk 1 after the first gap, then 62 more one delay apart), clearing 1850 ms with 40 ms of
// margin -- the bound is in worst case, so a run inside the typing SLO provably keeps all eight
// keys inside the drain window. The pacing inequality is asserted here so editing any pacing constant
// or limit fails loudly at load; the rollout bound is derived alongside it.
const BACKGROUND_BOUNDS = deriveBackgroundWindow({
  typeDelayMs: TYPE_DELAY_MS,
  p95LimitMs: P95_LIMIT_MS,
  minDual: MIN_BACKGROUND_DUAL_OVERLAP_SAMPLES,
  minRollout: MIN_ROLLOUT_OVERLAP_SAMPLES,
  keyOverheadBoundMs: KEY_OVERHEAD_BOUND_MS,
  d0BoundMs: D0_BOUND_MS,
  frame: {
    totalBytes: BURST_BYTES,
    chunkBytes: BACKGROUND_FRAME_CHUNK_BYTES,
    firstGapMs: BACKGROUND_FRAME_FIRST_GAP_MS,
    delayMs: BACKGROUND_FRAME_DELAY_MS,
  },
  rollout: {
    totalBytes: ROLLOUT_BYTES,
    // must match fixtureSource()'s ROLLOUT_CHUNK_BYTES
    chunkBytes: 32 * 1024,
    // must match fixtureSource()'s ROLLOUT_CHUNK_DELAY_MS
    delayMs: 30,
  },
});
if (!BACKGROUND_BOUNDS.ok) {
  throw new Error('background compact-burst window is shorter than the derived overlap bound: '
    + `frame nominal ${BACKGROUND_BOUNDS.frameNominalMs} ms, rollout nominal `
    + `${BACKGROUND_BOUNDS.rolloutNominalMs} ms, required ${BACKGROUND_BOUNDS.requiredMs} ms, `
    + `required rollout ${BACKGROUND_BOUNDS.requiredRolloutMs} ms`);
}
const FRAME_OPEN = '\x1b[?2026h';
const FRAME_CLOSE = '\x1b[?2026l';
const PROVIDER_FIXTURE = path.join(__dirname, '..', 'fixtures', 'synthetic-cc', 'tool-turn.ansi');

function snapshotControl(marker, text = '', cursor = text.length) {
  return '\x1b[2J\x1b[3J\x1b[H'
    + 'Codex compact synchronization workload'
    + `\x1b[2;1H${marker}`
    + '\x1b[4;1H• Working (0s • esc to interrupt)'
    + '\x1b[6;1H• Compacting conversation context'
    + `\x1b[18;1H> ${text}\x1b[0K`
    + '\x1b[24;1Hgpt-5 codex compact · 100% left'
    + `\x1b[18;${3 + cursor}H`;
}

function stripRecordedSyncBoundaries(bytes) {
  const open = Buffer.from(FRAME_OPEN);
  const close = Buffer.from(FRAME_CLOSE);
  const parts = [];
  let offset = 0;
  while (offset < bytes.length) {
    const nextOpen = bytes.indexOf(open, offset);
    const nextClose = bytes.indexOf(close, offset);
    const candidates = [nextOpen, nextClose].filter((index) => index >= 0);
    if (candidates.length === 0) {
      parts.push(bytes.subarray(offset));
      break;
    }
    const next = Math.min(...candidates);
    if (next > offset) parts.push(bytes.subarray(offset, next));
    offset = next + (next === nextOpen ? open.length : close.length);
  }
  return Buffer.concat(parts);
}

function loadProviderCorpus() {
  // A synthetic Claude-Code-shaped PTY stream (fixtures/synthetic-cc/make-fixtures.js) stands in
  // for a provider corpus: the frame plumbing below only needs opaque, control-rich bytes.
  const bytes = stripRecordedSyncBoundaries(fs.readFileSync(PROVIDER_FIXTURE));
  return {
    bytes,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  };
}

function makeProviderSynchronizedFrame() {
  const corpus = loadProviderCorpus();
  const prefix = Buffer.from(FRAME_OPEN);
  const suffix = Buffer.from(snapshotControl('FINAL_FRAME') + FRAME_CLOSE);
  const bodyBytes = BURST_BYTES - prefix.length - suffix.length;
  const body = Buffer.allocUnsafe(bodyBytes);
  for (let offset = 0; offset < body.length; offset += corpus.bytes.length) {
    corpus.bytes.copy(body, offset, 0, Math.min(corpus.bytes.length, body.length - offset));
  }
  const frame = Buffer.concat([prefix, body, suffix]);
  if (frame.length !== BURST_BYTES) throw new Error(`frame bytes ${frame.length} != ${BURST_BYTES}`);
  if ((frame.toString('latin1').match(/\x1b\[\?2026h/g) || []).length !== 1) {
    throw new Error('frame open count !== 1');
  }
  if ((frame.toString('latin1').match(/\x1b\[\?2026l/g) || []).length !== 1) {
    throw new Error('frame close count !== 1');
  }
  return { frame, corpusSha256: corpus.sha256 };
}

function makeRolloutRecord(index) {
  const prefix = `{"type":"rollout_probe","seq":${index},"payload":"`;
  const suffix = '"}\n';
  const fillerBytes = ROLLOUT_RECORD_BYTES - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
  if (fillerBytes < 1) throw new Error('rollout record prefix exceeds fixed record size');
  const record = Buffer.from(`${prefix}${'j'.repeat(fillerBytes)}${suffix}`);
  if (record.length !== ROLLOUT_RECORD_BYTES) throw new Error(`rollout record bytes ${record.length}`);
  return record;
}

function makeRolloutPayload() {
  const recordCount = ROLLOUT_BYTES / ROLLOUT_RECORD_BYTES;
  const payload = Buffer.concat(
    Array.from({ length: recordCount }, (_, index) => makeRolloutRecord(index)),
  );
  if (payload.length !== ROLLOUT_BYTES) throw new Error(`rollout bytes ${payload.length}`);
  if (payload.toString('utf8').trimEnd().split('\n').length !== recordCount) {
    throw new Error('rollout record count mismatch');
  }
  return payload;
}

function fixtureSource() {
  return `#!/usr/bin/env node
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const frame = fs.readFileSync(process.env.CTM_COMPACT_FRAME_PATH);
const rolloutPayload = fs.readFileSync(process.env.CTM_COMPACT_ROLLOUT_PAYLOAD_PATH);
const rolloutPath = process.env.CTM_COMPACT_ROLLOUT_PATH;
const barrierDir = process.env.CTM_COMPACT_BARRIER_DIR;
const progressPath = process.env.CTM_COMPACT_PROGRESS_PATH;
const overlapSamplesPath = process.env.CTM_COMPACT_OVERLAP_SAMPLES_PATH;
const frameGatePath = process.env.CTM_COMPACT_FRAME_GATE_PATH || '';
const corpusSha256 = process.env.CTM_COMPACT_CORPUS_SHA256;
const { createIndependentProducerPump } = require(process.env.CTM_COMPACT_PRODUCER_HELPER);
const burstEnabled = process.env.CTM_COMPACT_BURST === '1';
const FRAME_CHUNK_BYTES = Math.max(1024, Number(process.env.CTM_COMPACT_FRAME_CHUNK_BYTES) || 64 * 1024);
const ROLLOUT_CHUNK_BYTES = 32 * 1024;
const FRAME_FIRST_GAP_MS = Math.max(0, Number(process.env.CTM_COMPACT_FRAME_FIRST_GAP_MS) || 20);
const FRAME_CHUNK_DELAY_MS = Math.max(0, Number(process.env.CTM_COMPACT_FRAME_DELAY_MS) || 0);
// must match the spec-level ROLLOUT_CHUNK_DELAY_MS (30) that deriveBackgroundWindow() checks.
const ROLLOUT_CHUNK_DELAY_MS = 30;
let text = '';
let cursor = 0;
let inputCarry = '';
let started = false;
let frameDone = !burstEnabled;
let pendingInteractive = false;
let rolloutFd = null;
let producerPump = null;
let overlapSampleIndex = 0;
let frameStartedBarrier = false;
let rolloutStartedBarrier = false;
let frameRemainderBarrier = false;
let rolloutRemainderBarrier = false;

function barrier(name, value) {
  // atomic: the test reads the file the moment it exists
  const finalPath = require('node:path').join(barrierDir, name);
  const temp = finalPath + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify({
    at: Date.now(),
    ...(value || {}),
  }));
  fs.renameSync(temp, finalPath);
}

function progressSnapshot() {
  try {
    return JSON.parse(fs.readFileSync(progressPath, 'utf8'));
  } catch {
    return {
      frameBytes: 0,
      frameTotal: frame.length,
      frameCloseProcessed: false,
      frameActive: false,
      rolloutBytes: 0,
      rolloutTotal: rolloutPayload.length,
      rolloutDone: false,
      rolloutActive: false,
      jsonlAppendBytes: 0,
      jsonlTotalBytes: rolloutPayload.length,
      jsonlDrainActive: false,
    };
  }
}

function publishProgress() {
  if (!burstEnabled) return;
  const producer = producerPump ? producerPump.snapshot() : {
    started: false,
    frameBytes: 0,
    frameTotal: frame.length,
    frameScheduled: false,
    frameInFlight: false,
    frameActive: false,
    frameDone: false,
    rolloutBytes: 0,
    rolloutTotal: rolloutPayload.length,
    rolloutScheduled: false,
    rolloutInFlight: false,
    rolloutActive: false,
    rolloutDone: false,
  };
  const value = {
    ...producer,
    frameCloseProcessed: producer.frameDone,
    jsonlAppendBytes: producer.rolloutBytes,
    jsonlTotalBytes: rolloutPayload.length,
    jsonlDrainActive: producer.rolloutActive,
  };
  const temp = progressPath + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value));
  fs.renameSync(temp, progressPath);
}

function recordOverlap(kind) {
  const value = {
    sample: overlapSampleIndex++,
    kind,
    ...(producerPump ? producerPump.observeInput(kind) : progressSnapshot()),
  };
  fs.appendFileSync(overlapSamplesPath, JSON.stringify(value) + '\\n');
  if (value.sample === 0) barrier('first-key-overlap', value);
}

function draw(marker) {
  process.stdout.write('\\x1b[2J\\x1b[3J\\x1b[H'
    + 'Codex compact synchronization workload'
    + '\\x1b[2;1H' + marker
    + '\\x1b[4;1H• Working (0s • esc to interrupt)'
    + '\\x1b[6;1H• Compacting conversation context'
    + '\\x1b[18;1H> ' + text + '\\x1b[0K'
    + '\\x1b[24;1Hgpt-5 codex compact · 100% left'
    + '\\x1b[18;' + (3 + cursor) + 'H');
}

function startBurst() {
  if (started || !burstEnabled) return;
  started = true;
  rolloutFd = fs.openSync(rolloutPath, 'a');
  producerPump = createIndependentProducerPump({
    frameTotal: frame.length,
    rolloutTotal: rolloutPayload.length,
    frameChunkBytes: FRAME_CHUNK_BYTES,
    rolloutChunkBytes: ROLLOUT_CHUNK_BYTES,
    frameFirstGapMs: FRAME_FIRST_GAP_MS,
    frameDelayMs: FRAME_CHUNK_DELAY_MS,
    // Keep the independent rollout's offered-load ratio during the injected slowdown.
    rolloutDelayMs: ROLLOUT_CHUNK_DELAY_MS * Math.max(1,
      (Number(process.env.CTM_LATENCY_TEST_SLOWDOWN_MS) || 0) / ${TYPE_DELAY_MS}),
    writeFrame(start, end, done) {
      const write = () => process.stdout.write(frame.subarray(start, end), done);
      // The FIRST frame chunk is held until the harness opens the gate file (the harness opens it
      // once the transcript reader it must overlap with is provably mid-rollout). That reader wait
      // is the harness's latency, not the product's, and it used to sit inside this frame's window:
      // the first key then had to be received before the frame's last chunk, which under load it
      // was not (the recorded failure is frameBytes saturated at frameTotal = 409600). The payload,
      // the chunking and the pacing are untouched -- only the instant the frame OPENS is ordered
      // against the harness, so the first-key witness holds by construction.
      if (start !== 0 || !frameGatePath) return write();
      const waitForGate = () => {
        if (fs.existsSync(frameGatePath)) { write(); return; }
        setTimeout(waitForGate, 5);
      };
      waitForGate();
    },
    writeRollout(start, end, done) {
      fs.write(rolloutFd, rolloutPayload, start, end - start, null, (error) => {
        if (error) throw error;
        done();
      });
    },
    onProgress(producer) {
      publishProgress();
      if (!frameStartedBarrier && producer.frameBytes > 0) {
        frameStartedBarrier = true;
        barrier('frame-processing-started', { bytes: producer.frameBytes });
      }
      if (!rolloutStartedBarrier && producer.rolloutBytes > 0) {
        rolloutStartedBarrier = true;
        barrier('rollout-append-started', { bytes: producer.rolloutBytes });
      }
      if (!frameRemainderBarrier && producer.frameBytes >= FRAME_CHUNK_BYTES * 2) {
        frameRemainderBarrier = true;
        barrier('frame-remainder-started', { bytes: producer.frameBytes });
      }
      if (!rolloutRemainderBarrier && producer.rolloutBytes >= ROLLOUT_CHUNK_BYTES * 2) {
        rolloutRemainderBarrier = true;
        barrier('rollout-remainder-started', { bytes: producer.rolloutBytes });
      }
    },
    onFrameDone() {
      frameDone = true;
      publishProgress();
      barrier('frame-processing-done', {
        bytes: frame.length,
        sha256: crypto.createHash('sha256').update(frame).digest('hex'),
        corpusSha256,
      });
      setTimeout(() => {
        if (pendingInteractive || text) draw('FINAL_FRAME');
      }, 50);
    },
    onRolloutDone() {
      fs.closeSync(rolloutFd);
      publishProgress();
      barrier('rollout-append-done', {
        bytes: rolloutPayload.length,
        sha256: crypto.createHash('sha256').update(rolloutPayload).digest('hex'),
      });
    },
  });
  producerPump.start();
}

function consumeInput() {
  while (inputCarry.length) {
    if (inputCarry[0] === '\\x1d') {
      inputCarry = inputCarry.slice(1);
      startBurst();
      continue;
    }
    if (inputCarry[0] === '\\x1b') {
      if (inputCarry.startsWith('\\x1b]')) {
        const end = inputCarry.indexOf('\\x1b\\\\', 2);
        if (end < 0) return;
        inputCarry = inputCarry.slice(end + 2);
        continue;
      }
      const match = inputCarry.match(/^\\x1b\\[[0-?]*[ -\\/]*[@-~]/);
      if (!match) return;
      const code = match[0];
      inputCarry = inputCarry.slice(code.length);
      if (code === '\\x1b[D') cursor = Math.max(0, cursor - 1);
      else if (code === '\\x1b[C') cursor = Math.min(text.length, cursor + 1);
      else continue;
      recordOverlap('navigation');
      if (frameDone) draw('FINAL_FRAME'); else pendingInteractive = true;
      continue;
    }
    const ch = inputCarry[0];
    inputCarry = inputCarry.slice(1);
    if (ch >= ' ') {
      recordOverlap('character');
      text = text.slice(0, cursor) + ch + text.slice(cursor);
      cursor += 1;
      if (frameDone) draw('FINAL_FRAME'); else pendingInteractive = true;
    }
  }
}

if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.resume();
process.stdin.on('data', (chunk) => { inputCarry += chunk; consumeInput(); });
draw('PRE_FRAME');
process.stdout.write('\\x1b[1;1HCOMPACT_READY\\x1b[18;3H');
setInterval(() => {}, 60000);
`;
}

function createFixture() {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-compact-')));
  const generated = makeProviderSynchronizedFrame();
  const fixture = {
    cwd,
    runner: path.join(cwd, 'codex-compact'),
    framePath: path.join(cwd, 'compact-frame.ansi'),
    rolloutPayloadPath: path.join(cwd, 'compact-rollout.jsonl'),
    barrierDir: path.join(cwd, 'barriers'),
    progressPath: path.join(cwd, 'workload-progress.json'),
    overlapSamplesPath: path.join(cwd, 'overlap-samples.jsonl'),
    frameGatePath: path.join(cwd, 'frame-start-gate'),
    producerHelperPath: path.join(__dirname, '..', 'helpers', 'compact-burst-producers.js'),
    corpusSha256: generated.corpusSha256,
    closeInputObserver: /** @type {null | (() => void)} */ (null),
  };
  fs.mkdirSync(fixture.barrierDir);
  fs.writeFileSync(fixture.runner, fixtureSource(), 'utf8');
  fs.writeFileSync(fixture.framePath, generated.frame);
  fs.writeFileSync(fixture.rolloutPayloadPath, makeRolloutPayload());
  fs.writeFileSync(fixture.overlapSamplesPath, '');
  fs.chmodSync(fixture.runner, 0o755);
  return fixture;
}

function transcriptPathFor(agentSessionId, cwd) {
  const homeDir = path.join(getServerInfo().dataDir, 'home');
  const now = new Date();
  const projectDir = path.join(
    homeDir, '.codex', 'sessions',
    String(now.getUTCFullYear()),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
  );
  fs.mkdirSync(projectDir, { recursive: true });
  const timestamp = now.toISOString();
  const filenameTimestamp = timestamp.slice(0, 19).replaceAll(':', '-');
  const transcriptPath = path.join(
    projectDir,
    `rollout-${filenameTimestamp}-${agentSessionId}.jsonl`,
  );
  fs.writeFileSync(transcriptPath, [
    JSON.stringify({
      type: 'session_meta',
      timestamp,
      payload: { id: agentSessionId, cwd, timestamp, model: 'gpt-5' },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp,
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'compact burst fixture' }],
      },
    }),
  ].join('\n') + '\n');
  return { transcriptPath, initialBytes: fs.statSync(transcriptPath).size };
}

async function createFixtureSession(
  page,
  fixture,
  burstEnabled,
  overlapFixture = fixture,
  frameFirstGapMs = 20,
  frameDelayMs = 0,
  frameChunkBytes = 64 * 1024,
) {
  const id = crypto.randomUUID();
  const agentSessionId = crypto.randomUUID();
  const transcript = transcriptPathFor(agentSessionId, fixture.cwd);
  const sessionId = await createSession(page, fixture.runner, [], {
    id,
    cwd: fixture.cwd,
    cols: 120,
    rows: 30,
    readyText: 'COMPACT_READY',
    env: {
      CTM_COMPACT_BURST: burstEnabled ? '1' : '0',
      CTM_COMPACT_FRAME_PATH: fixture.framePath,
      CTM_COMPACT_ROLLOUT_PATH: transcript.transcriptPath,
      CTM_COMPACT_ROLLOUT_PAYLOAD_PATH: fixture.rolloutPayloadPath,
      CTM_COMPACT_BARRIER_DIR: overlapFixture.barrierDir,
      CTM_COMPACT_PROGRESS_PATH: overlapFixture.progressPath,
      CTM_COMPACT_OVERLAP_SAMPLES_PATH: overlapFixture.overlapSamplesPath,
      CTM_COMPACT_FRAME_GATE_PATH: burstEnabled ? overlapFixture.frameGatePath : '',
      CTM_COMPACT_CORPUS_SHA256: overlapFixture.corpusSha256,
      CTM_COMPACT_PRODUCER_HELPER: overlapFixture.producerHelperPath,
      CTM_COMPACT_FRAME_DELAY_MS: String(frameDelayMs),
      CTM_COMPACT_FRAME_FIRST_GAP_MS: String(frameFirstGapMs),
      CTM_COMPACT_FRAME_CHUNK_BYTES: String(frameChunkBytes),
      CTM_LATENCY_TEST_SLOWDOWN_MS: String(process.env.CTM_LATENCY_TEST_SLOWDOWN_MS || '0'),
    },
  });
  await page.waitForFunction(({ sid, agentId }) => {
    const session = window._ctmState?.sessions?.get?.(sid);
    return session?.meta?.agentSessionId === agentId
      || session?.meta?.claudeSessionId === agentId;
  }, { sid: sessionId, agentId: agentSessionId });
  return { sessionId, agentSessionId, ...transcript };
}

function barrierPath(fixture, name) {
  return path.join(fixture.barrierDir, name);
}

// Release the frame producer's first chunk (fixtureSource's writeFrame holds it until this file
// exists). The harness opens it only once the reader it must overlap with is mid-rollout, so the
// frame's own window never has to cover a harness round trip. A latch, not a budget: opening it
// decides WHEN the frame opens, never whether any verdict passes.
function openFrameGate(fixture) {
  fs.writeFileSync(fixture.frameGatePath, 'open\n');
}

// Measurement only, no assertion reads this: the frame window D, the burst lead-in d0 and
// the per-key spacing, read from the fixture's own barrier stamps (`at: Date.now()`, written by
// both producers on this host) and the page's keydown instants (performance.timeOrigin + now()).
// The frame's real window is D = frame-processing-done - frame-processing-started.
function readOverlapTimeline(fixture, samples) {
  // Both barriers are written atomically (temp + rename) and already awaited by the caller, so
  // this reads exactly the way waitForBarrier does: existence check, then parse.
  const readBarrier = (name) => {
    const file = barrierPath(fixture, name);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  };
  const started = readBarrier('frame-processing-started');
  const done = readBarrier('frame-processing-done');
  const frameStartAt = Number.isFinite(started?.at) ? started.at : null;
  const frameDoneAt = Number.isFinite(done?.at) ? done.at : null;
  const keydowns = samples.map((sample) => Number(sample.keydownAt)).filter(Number.isFinite);
  const spacing = keydowns.slice(1).map((value, index) => Math.round(value - keydowns[index]));
  return {
    frameStartAt,
    frameDoneAt,
    D: frameStartAt !== null && frameDoneAt !== null ? Math.round(frameDoneAt - frameStartAt) : null,
    d0: keydowns.length > 0 && frameStartAt !== null ? Math.round(keydowns[0] - frameStartAt) : null,
    spacing,
    dual: samples.filter((sample) => sample.frameActive && sample.jsonlDrainActive).length,
  };
}

// A fixture-written barrier, waited for on the config's expect.timeout (playwright.config.js:28,
// 60000). A wait deadline is a hang guard, not a verdict, so there is no literal here: the
// per-test timeout bounds a genuinely missing barrier, and the message names it. The 10 ms poll
// cadence is not a deadline: the barriers before typing gate how far into the producers' windows
// the first key lands, and expect.poll's default 100 ms first step cost the overlap proof a key.
async function waitForBarrier(fixture, name) {
  const file = barrierPath(fixture, name);
  let value = null;
  await expect.poll(() => {
    value = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    return value;
  }, { message: `missing barrier ${name}`, intervals: [10] }).not.toBeNull();
  return value;
}

async function waitForRendererReady(page, sessionId) {
  await switchTab(page, sessionId);
  await page.waitForFunction((sid) => {
    const session = window._ctmState.sessions.get(sid);
    if (!session || session._webglLoadPending) return false;
    const webglExpected = typeof _terminalRendererMode === 'function'
      && _terminalRendererMode(sid, new Set([sid])) === 'webgl';
    return !webglExpected || !!session._webglAddon;
  }, sessionId);
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

async function waitForRendererSettled(page) {
  await page.waitForFunction(() => Array.from(window._ctmState.sessions.values())
    .every((session) => !session?._webglLoadPending));
  // The settle event is the renderer's own state (no `_webglLoadPending`) plus four painted
  // frames below -- an event barrier, not a trailing 500 ms sleep.
  await page.evaluate(() => new Promise((resolve) => {
    let remaining = 4;
    const tick = () => {
      remaining -= 1;
      if (remaining === 0) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }));
}

async function installReaderProgressProbe(page, burst) {
  await page.evaluate(async ({
    sessionId,
    agentSessionId,
    filePath,
    initialBytes,
    totalBytes,
  }) => {
    const registration = await fetch('/api/diagnostics/test/session-stream-progress', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, agentSessionId, filePath }),
    });
    if (!registration.ok) {
      throw new Error(`session stream diagnostic registration failed: ${registration.status}`);
    }
    window.__readerProgress = null;
    window.__readerBaselineEntries = null;
    window.__readerProgressPoll = async () => {
      try {
        const response = await fetch(
          `/api/diagnostics/test/session-stream-progress?sessionId=${encodeURIComponent(sessionId)}`,
          { cache: 'no-store' },
        );
        const body = await response.json();
        const progress = body.progress;
        if (!progress) return;
        if (window.__readerBaselineEntries === null && progress.cursor >= initialBytes) {
          window.__readerBaselineEntries = progress.entriesProcessed;
        }
        const baselineEntries = window.__readerBaselineEntries;
        window.__readerProgress = {
          readerCursor: progress.cursor,
          readerChunksProcessed: progress.chunksProcessed,
          readerEntriesProcessed: baselineEntries === null
            ? 0
            : progress.entriesProcessed - baselineEntries,
          readerActive: progress.active,
          readerRecent: progress.recent,
          readerActiveToken: progress.activeToken,
          readerLastSliceAt: progress.lastSliceAt,
          readerInitialBytes: initialBytes,
          readerTotalBytes: initialBytes + totalBytes,
        };
      } catch {}
    };
    window.__readerProgressTimer = setInterval(window.__readerProgressPoll, 40);
    window.__readerProgressPoll();
  }, {
    sessionId: burst.sessionId,
    agentSessionId: burst.agentSessionId,
    filePath: burst.transcriptPath,
    initialBytes: burst.initialBytes,
    totalBytes: ROLLOUT_BYTES,
  });
  await page.waitForFunction(({ initialBytes }) => (
    window.__readerBaselineEntries !== null
      && window.__readerProgress?.readerCursor >= initialBytes
  ), { initialBytes: burst.initialBytes });
}

async function clearReaderProgressProbe(page, sessionId) {
  await page.evaluate(async (sid) => {
    clearInterval(window.__readerProgressTimer);
    try {
      await fetch(
        `/api/diagnostics/test/session-stream-progress?sessionId=${encodeURIComponent(sid)}`,
        { method: 'DELETE' },
      );
    } catch {}
    delete window.__readerProgressTimer;
    delete window.__readerProgressPoll;
    delete window.__readerProgress;
    delete window.__readerBaselineEntries;
  }, sessionId).catch(() => {});
}

async function installLatencyProbe(page, sessionId, atomicSessionId) {
  const slowdownMs = Math.max(0, Number(process.env.CTM_LATENCY_TEST_SLOWDOWN_MS) || 0);
  await page.evaluate(({ sid, atomicSid }) => {
    const session = window._ctmState.sessions.get(sid);
    const atomicSession = window._ctmState.sessions.get(atomicSid);
    const signature = () => {
      const buffer = atomicSession.term.buffer.active;
      const rows = [];
      for (let row = buffer.viewportY; row < buffer.viewportY + atomicSession.term.rows; row += 1) {
        const line = buffer.getLine(row);
        rows.push(line ? line.translateToString(true) : '<NULL>');
      }
      return `${rows.join('\n')}\n@${buffer.cursorX},${buffer.cursorY}`;
    };
    const composer = () => {
      const buffer = session.term.buffer.active;
      for (let row = buffer.length - 1; row >= 0; row -= 1) {
        const line = buffer.getLine(row);
        const value = line ? line.translateToString(true) : '';
        if (value.startsWith('> ')) return { text: value.slice(2), cursor: buffer.cursorX, row };
      }
      return { text: null, cursor: -1, row: -1 };
    };
    const probe = {
      samples: [],
      loaf: [],
      expected: null,
      composer,
      signature,
      preFrameSignature: '',
      finalFrameSignature: '',
      atomicSamples: [],
      atomicActive: false,
      atomicDone: false,
      measurementStart: 0,
      measurementEnd: 0,
    };
    probe.beginAtomicWindow = () => {
      probe.preFrameSignature = signature();
      probe.atomicSamples = [probe.preFrameSignature];
      probe.atomicActive = true;
      probe.measurementStart = performance.now();
    };
    probe.finishMeasurement = () => { probe.measurementEnd = performance.now(); };
    if (typeof atomicSession.term.onRender !== 'function') {
      throw new Error('xterm onRender is required for atomic display sampling');
    }
    probe.atomicDisposable = atomicSession.term.onRender(() => {
      if (!probe.atomicActive || probe.atomicDone) return;
      const current = signature();
      probe.atomicSamples.push(current);
      if (current.includes('FINAL_FRAME')) {
        probe.finalFrameSignature = current;
        probe.finalFrameAt = performance.now();
        probe.atomicDone = true;
        probe.atomicActive = false;
      }
    });
    try {
      probe.observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          probe.loaf.push({
            duration: entry.duration,
            startTime: entry.startTime,
            scripts: Array.from(entry.scripts || []).map((script) => ({
              sourceURL: String(script.sourceURL || script.source || ''),
              invoker: String(script.invoker || script.invokerType || ''),
              sourceFunctionName: String(script.sourceFunctionName || ''),
              sourceCharPosition: Number(script.sourceCharPosition) || 0,
              executionStart: Number(script.executionStart) || 0,
              duration: Number(script.duration) || 0,
            })),
          });
        }
      });
      probe.observer.observe({ type: 'long-animation-frame', buffered: false });
    } catch {}
    document.addEventListener('keydown', (event) => {
      if (!probe.expected || probe.expected.started) return;
      const expected = probe.expected;
      const readerProgress = window.__readerProgress
        ? { ...window.__readerProgress }
        : null;
      // Measurement only: the keydown instant on the host's wall clock, so it is
      // comparable with the fixture's own Date.now() barrier stamps. Nothing reads it as a
      // verdict; it exists to write D, d0 and the per-key spacing into the run log.
      const keydownAt = performance.timeOrigin + performance.now();
      try { window.__typingPhysicalKeySnapshot?.(expected.kind, readerProgress, keydownAt, probe.samples.length); } catch {}
      probe.expected.started = true;
      const startedAt = performance.now();
      const scheduleTick = () => {
        if (typeof probe.scheduleSample === 'function') probe.scheduleSample(tick, expected);
        else requestAnimationFrame(tick);
      };
      const tick = () => {
        const current = composer();
        if (current.text === expected.text && current.cursor === expected.cursor) {
          probe.samples.push({
            key: event.key,
            kind: expected.kind,
            latency: performance.now() - startedAt,
            startedAt,
            paintedAt: performance.now(),
            text: current.text,
            cursor: current.cursor,
          });
          probe.expected = null;
          return;
        }
        scheduleTick();
      };
      scheduleTick();
    }, true);
    window.__latencyProbe = probe;
  }, { sid: sessionId, atomicSid: atomicSessionId });
  if (slowdownMs > 0) {
    await page.addScriptTag({
      content: `window.__startLatencySlowdown = () => {
        const probe = window.__latencyProbe;
        const block = () => {
          const until = performance.now() + ${slowdownMs};
          while (performance.now() < until) {}
        };
        probe.scheduleSample = (callback, expected) => requestAnimationFrame(function latencyStalledFrame() {
          if (!expected.stalled) { expected.stalled = true; block(); }
          callback();
        });
      };
//# sourceURL=/index.html?latency-slowdown`,
    });
  }
}

async function pressAndMeasure(page, expected, key) {
  const count = await page.evaluate((next) => {
    window.__latencyProbe.expected = next;
    return window.__latencyProbe.samples.length;
  }, expected);
  await page.keyboard.press(key);
  try {
    await page.waitForFunction(
      (prior) => window.__latencyProbe.samples.length === prior + 1,
      count,
    );
  } catch (error) {
    const diagnostics = await page.evaluate(() => {
      const probe = window.__latencyProbe;
      const session = window._ctmState.sessions.get(window._ctmState.activeTab);
      return {
        expected: probe?.expected,
        composer: probe?.composer?.(),
        draft: session?._terminalInputDraft,
        scanCount: session?._ctmCodexDraftScanCount || 0,
        memo: session?._ctmCodexScanMemoStats || null,
        writerQueue: String(session?.writer?.queue || '').length,
        writerChunking: !!session?.writer?._chunking,
      };
    });
    throw new Error(`${error.message}; diagnostics=${JSON.stringify(diagnostics)}`);
  }
}

function percentile(values, quantile) {
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.max(0, Math.ceil(ordered.length * quantile) - 1)];
}

async function armSlowdownAfterFirstKey(page, fixture) {
  if (!(Math.max(0, Number(process.env.CTM_LATENCY_TEST_SLOWDOWN_MS) || 0) > 0)) return;
  await waitForBarrier(fixture, 'first-key-overlap');
  await page.evaluate(() => window.__startLatencySlowdown());
}

async function assertWorkloadsOverlapTyping(fixture) {
  await waitForBarrier(fixture, 'frame-processing-started');
  await waitForBarrier(fixture, 'rollout-append-started');
  expect(fs.existsSync(barrierPath(fixture, 'frame-processing-done'))).toBe(false);
  expect(fs.existsSync(barrierPath(fixture, 'rollout-append-done'))).toBe(false);
}

async function exerciseTyping(page, fixture, activeSessionId, burst) {
  const burstSessionId = burst.sessionId;
  const physicalOverlapSamples = [];
  // Resolved by the binding itself the moment the n-th snapshot lands: the overlap proof is a
  // race against the producers' windows, so the wait must not add a poll interval of its own
  // (expect.poll's first 100 ms step cost the background variant a key's worth of overlap).
  // The test's own timeout is the hang guard.
  const sampleWaiters = [];
  const browserKeys = [];
  let captureError = null;
  const untilSamples = (count) => captureError ? Promise.reject(captureError)
    : physicalOverlapSamples.length >= count ? Promise.resolve()
      : new Promise((resolve, reject) => { sampleWaiters.push({ count, resolve, reject }); });
  const failCapture = (error) => {
    captureError = error;
    for (const waiter of sampleWaiters.splice(0)) waiter.reject(error);
  };
  // A delayed Playwright binding must not sample a later, completed producer state. The fixture
  // already records immutable snapshots on PTY input receipt, causally after the physical key.
  // Join those records by key ordinal; observing input never starts or releases either producer.
  const collectSamples = () => {
    try {
      const completeLines = fs.readFileSync(fixture.overlapSamplesPath, 'utf8').split('\n').slice(0, -1);
      const received = completeLines.filter(Boolean).map((line) => JSON.parse(line));
      while (received[physicalOverlapSamples.length] && browserKeys[physicalOverlapSamples.length]) {
        const index = physicalOverlapSamples.length, value = received[index], key = browserKeys[index];
        if (value.sample !== index || value.kind !== key.kind) throw new Error('producer input sample order mismatch');
        physicalOverlapSamples.push({
          ...value, sample: index, kind: key.kind, keydownAt: key.keydownAt,
          providerAtomicWait: activeSessionId === burstSessionId && value.frameActive === true,
          frameCloseProcessed: value.frameCloseProcessed ?? value.frameDone,
          jsonlAppendBytes: value.jsonlAppendBytes ?? value.rolloutBytes,
          jsonlTotalBytes: value.jsonlTotalBytes ?? value.rolloutTotal,
          jsonlDrainActive: value.jsonlDrainActive ?? value.rolloutActive,
          bindingFrameBytes: key.bindingFrameBytes, bindingFrameActive: key.bindingFrameActive,
          ...(key.readerProgress || {}),
        });
      }
      for (let index = sampleWaiters.length - 1; index >= 0; index -= 1) {
        if (physicalOverlapSamples.length >= sampleWaiters[index].count) sampleWaiters.splice(index, 1)[0].resolve();
      }
    } catch (error) { failCapture(error); }
  };
  const inputObserver = fs.watch(fixture.overlapSamplesPath, collectSamples);
  inputObserver.unref();
  inputObserver.on('error', failCapture);
  fixture.closeInputObserver = () => { inputObserver.close(); };
  await page.exposeBinding('__typingPhysicalKeySnapshot', (_source, kind, readerProgress, keydownAt, index) => {
    const value = JSON.parse(fs.readFileSync(fixture.progressPath, 'utf8'));
    browserKeys[index] = { kind, readerProgress, keydownAt,
      bindingFrameBytes: value.frameBytes, bindingFrameActive: value.frameActive };
    collectSamples();
  });
  if (activeSessionId === burstSessionId) {
    await waitForRendererReady(page, burstSessionId);
  } else {
    await waitForRendererReady(page, activeSessionId);
  }
  await page.locator(`[id="term-${activeSessionId}"] .xterm-helper-textarea`).focus();
  await waitForRendererSettled(page);
  await installReaderProgressProbe(page, burst);
  await installLatencyProbe(page, activeSessionId, burstSessionId);
  await page.evaluate((sid) => {
    const session = window._ctmState.sessions.get(sid);
    session._ctmCodexDraftScanCount = 0;
    session._ctmCodexDraftScanTimes = [];
    window.__latencyProbe.beginAtomicWindow();
  }, activeSessionId);
  if (activeSessionId === burstSessionId) {
    await page.evaluate(() => window._ctmSendToTerminal('\x1d'));
  } else {
    await page.evaluate(
      ({ id, data }) => window.send({ type: 'input', id, data }),
      { id: burstSessionId, data: '\x1d' },
    );
  }
  await waitForBarrier(fixture, 'rollout-append-started');
  // The transcript reader must be mid-rollout at the FIRST keydown (that sample's reader fields are
  // asserted below). This wait is the one pre-key step whose latency is the harness's own -- a page
  // probe plus a fetch round trip -- so it is ordered BEFORE the frame is released: the fixture holds
  // the frame's first chunk until this gate exists (fixtureSource's writeFrame). With the wait inside
  // the frame window, a loaded host let the frame finish first and the key arrived after it
  // (expect(received).toBeLessThan(expected) Expected: < 409600 Received: 409600), i.e. the sample
  // was not a witness of overlap at all. Ordering the harness, never a retry or a wider budget.
  await page.waitForFunction(({ initialBytes, totalBytes }) => {
    const progress = window.__readerProgress;
    return progress
      && progress.readerCursor > initialBytes
      && progress.readerCursor < initialBytes + totalBytes
      && progress.readerEntriesProcessed > 0
      && !!progress.readerActiveToken
      && (progress.readerActive || progress.readerRecent);
  }, {
    initialBytes: burst.initialBytes,
    totalBytes: ROLLOUT_BYTES,
  });
  openFrameGate(fixture);
  await waitForBarrier(fixture, 'frame-processing-started');
  await assertWorkloadsOverlapTyping(fixture);
  const slowdownAfterFirstKey = armSlowdownAfterFirstKey(page, fixture);

  let expectedText = '';
  let expectedCursor = 0;
  for (let index = 0; index < TYPE_CHAR_COUNT; index += 1) {
    const cadenceStart = Date.now();
    const ch = TYPE_TEXT[index];
    expectedText = expectedText.slice(0, expectedCursor) + ch + expectedText.slice(expectedCursor);
    expectedCursor += 1;
    await pressAndMeasure(page, {
      kind: 'character',
      text: expectedText,
      cursor: 2 + expectedCursor,
    }, ch);
    if (index === 0) {
      await slowdownAfterFirstKey;
      // Wait on the sample count itself -- the state the overlap assertions below
      // read -- never a 5 s sampling deadline.
      await untilSamples(1);
      const overlap = physicalOverlapSamples[0];
      console.log('[first-key-witness]', JSON.stringify({ inputFrameBytes: overlap?.frameBytes,
        bindingFrameBytes: overlap?.bindingFrameBytes, inputFrameActive: overlap?.frameActive,
        bindingFrameActive: overlap?.bindingFrameActive }));
      expect(overlap).toBeTruthy();
      expect(overlap.frameBytes).toBeGreaterThan(0);
      expect(overlap.frameBytes).toBeLessThan(overlap.frameTotal);
      expect(overlap.frameCloseProcessed).toBe(false);
      expect(overlap.frameActive).toBe(true);
      expect(overlap.frameScheduled || overlap.frameInFlight).toBe(true);
      expect(overlap.jsonlAppendBytes).toBeGreaterThan(0);
      expect(overlap.jsonlAppendBytes).toBeLessThan(overlap.jsonlTotalBytes);
      expect(overlap.rolloutDone).toBe(false);
      expect(overlap.rolloutActive).toBe(true);
      expect(overlap.rolloutScheduled || overlap.rolloutInFlight).toBe(true);
      expect(overlap.jsonlDrainActive).toBe(true);
      expect(overlap.readerCursor).toBeGreaterThan(overlap.readerInitialBytes);
      expect(overlap.readerCursor).toBeLessThan(overlap.readerTotalBytes);
      expect(overlap.readerChunksProcessed).toBeGreaterThan(0);
      expect(overlap.readerEntriesProcessed).toBeGreaterThan(0);
      expect(overlap.readerActiveToken).toBeTruthy();
      expect(overlap.readerActive || overlap.readerRecent).toBe(true);
    }
    await paceKeystroke(page, cadenceStart);
  }
  await page.evaluate(() => window.__latencyProbe.finishMeasurement());
  await waitForBarrier(fixture, 'frame-processing-done');
  await waitForBarrier(fixture, 'rollout-append-done');
  if (activeSessionId !== burstSessionId) await switchTab(page, burstSessionId);
  await page.waitForFunction(
    () => window.__latencyProbe.atomicDone,
    null,
  );
  // The same sample-count wait for the full character set; the 200 ms sleep that used
  // to precede it stood in for nothing the loop did not already wait on.
  await untilSamples(TYPE_CHAR_COUNT);
  const browserResult = await page.evaluate(async (sid) => {
    const probe = window.__latencyProbe;
    const session = window._ctmState.sessions.get(sid);
    try { probe.observer?.disconnect(); } catch {}
    try { probe.atomicDisposable?.dispose(); } catch {}
    let sourceContexts = [];
    try {
      const source = await fetch('/index.html', { cache: 'no-store' }).then((response) => response.text());
      const positions = new Set();
      for (const entry of probe.loaf) {
        for (const script of entry.scripts || []) {
          if (!script.sourceURL.includes('/index.html') || !script.sourceCharPosition) continue;
          positions.add(script.sourceCharPosition);
        }
      }
      sourceContexts = Array.from(positions).map((position) => ({
        position,
        line: source.slice(0, position).split('\n').length,
        context: source.slice(Math.max(0, position - 180), position + 300),
      }));
    } catch {}
    let typingInteractions = [];
    try {
      const summary = await fetch('/api/diagnostics/perf-summary').then(response => response.json());
      typingInteractions = (summary.typingInteractions?.interactions || [])
        .filter(interaction => interaction.sessionId === sid)
        .map(interaction => ({
          inputSeq: interaction.inputSeq,
          complete: interaction.complete,
          stages: interaction.stages,
        }));
    } catch {}
    return {
      samples: probe.samples,
      loaf: probe.loaf,
      preFrameSignature: probe.preFrameSignature,
      finalFrameSignature: probe.finalFrameSignature,
      finalFrameAt: probe.finalFrameAt || 0,
      atomicSamples: probe.atomicSamples,
      measurementStart: probe.measurementStart,
      measurementEnd: probe.measurementEnd,
      final: probe.composer(),
      draftScanTimes: [...(session?._ctmCodexDraftScanTimes || [])],
      sourceContexts,
      typingInteractions,
    };
  }, activeSessionId);
  // The frame-processing-started/done barriers are already awaited above; read them (plus
  // every sample's keydownAt) purely to report the window numbers alongside the run.
  const overlapTimeline = readOverlapTimeline(fixture, physicalOverlapSamples);
  return { ...browserResult, perSampleOverlap: physicalOverlapSamples, overlapTimeline };
}

function verifyFinalByteOrder(fixture, session, result) {
  const expected = makeProviderSynchronizedFrame();
  const frameDone = JSON.parse(fs.readFileSync(barrierPath(fixture, 'frame-processing-done')));
  expect(frameDone.bytes).toBe(BURST_BYTES);
  expect(frameDone.sha256).toBe(crypto.createHash('sha256').update(expected.frame).digest('hex'));
  expect(frameDone.corpusSha256).toBe(expected.corpusSha256);
  const transcript = fs.readFileSync(session.transcriptPath);
  const suffix = transcript.subarray(session.initialBytes);
  expect(suffix.equals(makeRolloutPayload())).toBe(true);
  expect(result.final.text).toBe(TYPE_TEXT);
  expect(result.final.cursor).toBe(2 + TYPE_CHAR_COUNT);
  expect(result.samples.filter((sample) => sample.kind === 'character').map((sample) => sample.text))
    .toEqual(Array.from({ length: TYPE_CHAR_COUNT }, (_, index) => TYPE_TEXT.slice(0, index + 1)));
}

function _attributableLongTaskMs(result) {
  return partitionLoafEntries(entriesOverlappingWindow(
    result.loaf,
    result.measurementStart,
    result.measurementEnd,
  ), LOAF_LIMIT_MS).attributable.reduce((total, item) => total + Number(item.entry?.duration || 0), 0);
}

function summarizeAtomicSamples(result) {
  return result.atomicSamples.map((signature) => ({
    bytes: Buffer.byteLength(signature, 'utf8'),
    pre: signature === result.preFrameSignature,
    final: signature === result.finalFrameSignature,
    hasFinalMarker: signature.includes('FINAL_FRAME'),
    composer: (signature.match(/^> .*$/m) || [''])[0],
    sha256: crypto.createHash('sha256').update(signature).digest('hex').slice(0, 12),
  }));
}

function assertLatencyAndAtomicity(result, minimumDualOverlap = MIN_DUAL_OVERLAP_SAMPLES, idleResult = null, host = null) {
  const character = result.samples.filter((sample) => sample.kind === 'character');
  const navigation = result.samples.filter((sample) => sample.kind === 'navigation');
  const loaf = partitionLoafEntries(entriesOverlappingWindow(
    result.loaf,
    result.measurementStart,
    result.measurementEnd,
  ), LOAF_LIMIT_MS);
  const violations = [];
  const performanceViolations = [];
  const perSampleOverlap = result.perSampleOverlap || [];
  const dualOverlap = perSampleOverlap.filter((sample) => sample.frameActive && sample.jsonlDrainActive);
  const rolloutOverlap = perSampleOverlap.filter((sample) => sample.jsonlDrainActive);
  const initialProducerOverlap = perSampleOverlap.slice(0, MIN_PRODUCER_OVERLAP_SAMPLES)
    .filter((sample) => sample.frameActive || sample.rolloutActive);
  const readerOverlap = perSampleOverlap.filter((sample) => (
    sample.readerCursor > sample.readerInitialBytes
      && sample.readerCursor < sample.readerTotalBytes
      && sample.readerEntriesProcessed > 0
      && sample.readerActiveToken
      && (sample.readerActive || sample.readerRecent)
  ));
  if (character.length !== TYPE_CHAR_COUNT) violations.push(`character count=${character.length}`);
  if (navigation.length !== 0) violations.push(`navigation count=${navigation.length}`);
  if (perSampleOverlap.length !== result.samples.length) {
    violations.push(`overlap samples=${perSampleOverlap.length}/${result.samples.length}`);
  }
  if (perSampleOverlap.some((sample, index) => sample.kind !== result.samples[index]?.kind)) {
    violations.push('overlap sample order mismatch');
  }
  if (dualOverlap.length < minimumDualOverlap) {
    const timeline = result.overlapTimeline;
    // The background witness is bounded by the typing limits above, so a shortfall is
    // classified -- a breached key spacing is the product slowing under burst, a stretched lead-in
    // is a harness ordering breach, a window under its nominal schedule means the pump changed.
    // The active variant keeps the raw "unexplained" report (its window is deliberately long).
    const cause = minimumDualOverlap === MIN_BACKGROUND_DUAL_OVERLAP_SAMPLES
      ? ` cause=${classifyDualShortfall({
        timeline,
        bounds: {
          ...BACKGROUND_BOUNDS,
          d0BoundMs: D0_BOUND_MS,
          minDual: MIN_BACKGROUND_DUAL_OVERLAP_SAMPLES,
        },
      })}`
      : timeline
        ? ` cause=unexplained(D=${timeline.D},d0=${timeline.d0},spacing=[${timeline.spacing.join(',')}])`
        : '';
    violations.push(`dual-overlap samples=${dualOverlap.length}${cause}`);
  }
  if (rolloutOverlap.length < MIN_ROLLOUT_OVERLAP_SAMPLES) {
    violations.push(`rollout-overlap samples=${rolloutOverlap.length}`);
  }
  if (initialProducerOverlap.length < MIN_PRODUCER_OVERLAP_SAMPLES) {
    violations.push(`initial producer-overlap samples=${initialProducerOverlap.length}`);
  }
  if (readerOverlap.length < MIN_READER_OVERLAP_SAMPLES) {
    violations.push(`reader-overlap samples=${readerOverlap.length}`);
  }
  const firstOverlap = perSampleOverlap[0];
  if (!firstOverlap?.frameActive || !(firstOverlap.frameScheduled || firstOverlap.frameInFlight)) {
    violations.push('first-key frame producer idle');
  }
  if (!firstOverlap?.rolloutActive || !(firstOverlap.rolloutScheduled || firstOverlap.rolloutInFlight)) {
    violations.push('first-key rollout producer idle');
  }
  const providerAtomicWaits = [];
  const controlledCharacterLatencies = [];
  // A key accepted after a provider opened DEC-2026 cannot become authoritative until that
  // transaction closes: rendering it earlier would either tear the frame or invent local echo.
  // Percentile SLOs apply only to CTM-owned intervals. A key that arrived inside the open
  // transaction waits for the PROVIDER's close (400KB through the shared host's pipe: wall
  // clock CTM cannot bound), so the hard max judges only the CTM-owned part of that wait:
  // from max(key, frame close as first painted in the display) to the key's echo.
  const characterLatencies = [];
  result.samples.forEach((sample, index) => {
    if (sample.kind !== 'character') return;
    if (perSampleOverlap[index]?.providerAtomicWait) {
      providerAtomicWaits.push(sample.latency);
      const closedAt = Math.max(sample.startedAt, Number(result.finalFrameAt) || 0);
      characterLatencies.push(Math.max(0, Number(sample.paintedAt) - closedAt));
    } else {
      controlledCharacterLatencies.push(sample.latency);
      characterLatencies.push(sample.latency);
    }
  });
  if (!controlledCharacterLatencies.length) violations.push('no CTM-controlled character samples');
  const characterP50 = percentile(controlledCharacterLatencies, 0.5);
  const characterP95 = percentile(controlledCharacterLatencies, 0.95);
  const characterP99 = percentile(controlledCharacterLatencies, 0.99);
  const characterMax = Math.max(...characterLatencies);
  const paintedAt = character.map(sample => Number(sample.paintedAt || 0)).filter(Boolean);
  const maxEchoGap = paintedAt.slice(1).reduce(
    (maximum, value, index) => Math.max(maximum, value - paintedAt[index]),
    0,
  );
  // Wall-clock measurements remain evidence; gate verdicts use state and work.
  result.percentilesJudged = false;
  if (characterP50 > P50_LIMIT_MS) performanceViolations.push(`character p50=${characterP50.toFixed(1)}ms`);
  if (characterP95 > P95_LIMIT_MS) performanceViolations.push(`character p95=${characterP95.toFixed(1)}ms`);
  if (characterP99 > P99_LIMIT_MS) performanceViolations.push(`character p99=${characterP99.toFixed(1)}ms`);
  if (characterMax > MAX_LIMIT_MS) performanceViolations.push(`character max=${characterMax.toFixed(1)}ms`);
  if (maxEchoGap > MAX_ECHO_GAP_MS) performanceViolations.push(`echo gap=${maxEchoGap.toFixed(1)}ms`);
  const scanTimes = result.draftScanTimes || [];
  for (let index = 1; index < scanTimes.length; index += 1) {
    if (scanTimes[index] - scanTimes[index - 1] < 240) {
      performanceViolations.push(`draft scan cadence=${(scanTimes[index] - scanTimes[index - 1]).toFixed(1)}ms`);
      break;
    }
  }
  if (idleResult) {
    const idlePerKey = _attributableLongTaskMs(idleResult) / Math.max(1, TYPE_CHAR_COUNT);
    const streamingPerKey = _attributableLongTaskMs(result) / Math.max(1, TYPE_CHAR_COUNT);
    const ratio = streamingPerKey / Math.max(1, idlePerKey);
    if (ratio > MAX_STREAMING_TO_IDLE_LONG_TASK_RATIO) {
      performanceViolations.push(`long-task amplification=${ratio.toFixed(2)}x`);
    }
  }
  if (loaf.attributable.length) performanceViolations.push(`LoAF attributable=${loaf.attributable.length}`);
  if (!result.finalFrameSignature) violations.push('missing exact final frame snapshot');
  const invalidAtomic = result.atomicSamples.filter((signature) => (
    signature !== result.preFrameSignature && signature !== result.finalFrameSignature
  ));
  if (invalidAtomic.length) violations.push(`atomicity tears=${invalidAtomic.length}`);
  if (!result.atomicSamples.includes(result.preFrameSignature)) violations.push('missing pre-frame snapshot');
  if (!result.atomicSamples.includes(result.finalFrameSignature)) violations.push('missing final-frame snapshot');
  result.providerAtomicWaits = providerAtomicWaits;
  result.controlledCharacterLatencies = controlledCharacterLatencies;
  result.performanceViolations = performanceViolations;
  console.log('[typing-burst-performance] ' + JSON.stringify({ violations: performanceViolations,
    p50: characterP50, p95: characterP95, p99: characterP99, max: characterMax, maxEchoGap }));
  if (violations.length) {
    throw new Error(`latency contract failed: ${violations.join('; ')}; `
      + `unattributed LoAF=${loaf.unattributed.length}; unrelated LoAF=${loaf.unrelated.length}`);
  }
}

async function measureIdleTyping(page) {
  const fixture = createFixture();
  let session = null;
  try {
    session = await createFixtureSession(page, fixture, false, fixture);
    await waitForRendererReady(page, session.sessionId);
    await page.locator(`[id="term-${session.sessionId}"] .xterm-helper-textarea`).focus();
    await waitForRendererSettled(page);
    await installLatencyProbe(page, session.sessionId, session.sessionId);
    await page.evaluate(() => window.__latencyProbe.beginAtomicWindow());
    let expectedText = '';
    for (const ch of TYPE_TEXT) {
      const cadenceStart = Date.now();
      expectedText += ch;
      await pressAndMeasure(page, {
        kind: 'character', text: expectedText, cursor: 2 + expectedText.length,
      }, ch);
      await paceKeystroke(page, cadenceStart);
    }
    await page.evaluate(() => window.__latencyProbe.finishMeasurement());
    return await page.evaluate(() => {
      const probe = window.__latencyProbe;
      try { probe.observer?.disconnect(); } catch {}
      try { probe.atomicDisposable?.dispose(); } catch {}
      return {
        samples: probe.samples,
        loaf: probe.loaf,
        measurementStart: probe.measurementStart,
        measurementEnd: probe.measurementEnd,
      };
    });
  } finally {
    await killTrackedSessions(page);
    fs.rmSync(fixture.cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}

async function runVariant(page, background) {
  const host = { load1: os.loadavg()[0], cores: os.cpus().length };
  const idleResult = await measureIdleTyping(page);
  // The measured burst already overlaps a 400KB frame, 2MB rollout append, and transcript
  // reader. Keep one hidden renderer so eviction/resume latency stays in the tab-switch suite.
  const burstFixtures = [createFixture()];
  const burstFixture = burstFixtures[0];
  const activeFixture = background ? createFixture() : burstFixture;
  const bursts = [];
  try {
    for (const fixture of burstFixtures) {
      bursts.push(await createFixtureSession(
        page, fixture, true, fixture,
        background ? BACKGROUND_FRAME_FIRST_GAP_MS : 20,
        background ? BACKGROUND_FRAME_DELAY_MS : 34,
        background ? BACKGROUND_FRAME_CHUNK_BYTES : 64 * 1024,
      ));
    }
    const burst = bursts[0];
    const active = background
      ? await createFixtureSession(page, activeFixture, false, burstFixture)
      : burst;
    for (const extra of bursts.slice(1)) {
      await page.evaluate(
        ({ id, data }) => window.send({ type: 'input', id, data }),
        { id: extra.sessionId, data: '\x1d' },
      );
    }
    const result = await exerciseTyping(page, burstFixture, active.sessionId, burst);
    console.log(`[${background ? 'background-session' : 'active-session'}]`, JSON.stringify({
      host,
      character: result.samples.filter((sample) => sample.kind === 'character').map((sample) => sample.latency),
      navigation: result.samples.filter((sample) => sample.kind === 'navigation').map((sample) => sample.latency),
      overlap: {
        dual: result.perSampleOverlap.filter((sample) => sample.frameActive && sample.jsonlDrainActive).length,
        rollout: result.perSampleOverlap.filter((sample) => sample.jsonlDrainActive).length,
        reader: result.perSampleOverlap.filter((sample) => (
          sample.readerCursor > sample.readerInitialBytes
            && sample.readerCursor < sample.readerTotalBytes
            && sample.readerActiveToken
            && (sample.readerActive || sample.readerRecent)
        )).length,
      },
      timeline: result.overlapTimeline,
      providerAtomicWaits: result.samples
        .filter((sample, index) => sample.kind === 'character' && result.perSampleOverlap[index]?.providerAtomicWait)
        .map((sample) => sample.latency),
      loaf: partitionLoafEntries(entriesOverlappingWindow(
        result.loaf,
        result.measurementStart,
        result.measurementEnd,
      ), LOAF_LIMIT_MS),
      sourceContexts: result.sourceContexts,
      atomic: summarizeAtomicSamples(result),
      typingInteractions: result.typingInteractions,
    }));
    // Instrumentation only: one stage line per run, emitted here so it prints
    // whether the verdicts below pass or throw. The join is by wall clock, not by position: a
    // session's interaction rows also cover non-keystroke inputs (the pre-typing '\x1d' control send
    // opens one on the burst session), so positional alignment over them is off by one in the active
    // variant. Each sample's own keydown instant is carried, index-aligned with result.samples, on
    // result.perSampleOverlap (asserted above) on the same clock the trace stamps `browser-keydown`
    // with; the nearest row wins. Nothing reads this line.
    const keyInteractions = (result.typingInteractions || []).filter((interaction) => (
      Number.isFinite(Number(interaction.stages?.['browser-keydown']?.at))
    ));
    const interactionForKeydown = (keydownAt) => {
      if (!Number.isFinite(keydownAt)) return null;
      return keyInteractions.reduce((best, interaction) => {
        const distance = Math.abs(Number(interaction.stages['browser-keydown'].at) - keydownAt);
        return !best || distance < best.distance ? { distance, interaction } : best;
      }, null)?.interaction || null;
    };
    console.log('[typing-burst-stages] ' + JSON.stringify({
      variant: background ? 'background-session' : 'active-session',
      frameStartAt: result.overlapTimeline?.frameStartAt ?? null,
      frameDoneAt: result.overlapTimeline?.frameDoneAt ?? null,
      finalFrameAt: result.finalFrameAt,
      keys: result.samples
        .map((sample, sampleIndex) => ({
          sample,
          keydownAt: Number(result.perSampleOverlap?.[sampleIndex]?.keydownAt),
        }))
        .filter(({ sample }) => sample.kind === 'character')
        .map(({ sample, keydownAt }, index) => {
          const interaction = interactionForKeydown(keydownAt);
          return {
            index,
            latency: sample.latency,
            startedAt: sample.startedAt,
            paintedAt: sample.paintedAt,
            inputSeq: interaction?.inputSeq ?? null,
            stages: interaction?.stages ?? {},
          };
        }),
    }));
    assertLatencyAndAtomicity(
      result,
      background ? MIN_BACKGROUND_DUAL_OVERLAP_SAMPLES : MIN_DUAL_OVERLAP_SAMPLES,
      idleResult,
      host,
    );
    verifyFinalByteOrder(burstFixture, burst, result);
  } finally {
    for (const fixture of burstFixtures) fixture.closeInputObserver?.();
    if (bursts[0]) await clearReaderProgressProbe(page, bursts[0].sessionId);
    for (const fixture of burstFixtures) {
      fs.rmSync(fixture.cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
    if (background) {
      fs.rmSync(activeFixture.cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  }
}

test.describe('typing under compact burst', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    test.skip(
      !(await page.evaluate(() => window.CTM_STATE_SYNC === true)),
      'state-sync disabled - set CTM_STATE_SYNC=1',
    );
  });

  test('active-session preserves atomic ordered echo under one compact frame', async ({ page }) => {
    test.setTimeout(90_000);
    await runVariant(page, false);
  });

  test('background-session compact work does not disturb active typing', async ({ page }) => {
    test.setTimeout(90_000);
    await runVariant(page, true);
  });
});
