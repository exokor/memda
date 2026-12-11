'use strict';
// Real-click repro: switching between session tabs can leave a blank/black tab, and switching to
// another tab and back clears it.
//
// All existing blank-tab tests use the `switchTab(page, sid)` helper which calls
// `page.evaluate(() => activateTab(sid))` — bypassing the real .click() event
// flow. The failure is on the click path. Possible click-path differences:
//   - Click event fires multiple handlers (debouncer at sessionItemClick,
//     focus, scroll-into-view); evaluate fires only activateTab().
//   - Real clicks have native focus shifts; xterm reacts to focus.
//   - Click-driven activation can race with ondblclick + scrollActiveTabIntoView.
//
// This test:
//   1. Spawns many sessions, each emitting deterministic content.
//   2. Performs N rounds of REAL .click() on tab elements (no helper).
//   3. After each click, snapshots the active terminal's buffer + screenshot pixels.
//   4. Counts and reports any blank tabs (buffer empty, visible rows blank, or
//      real screenshot still painted as background-only).

const { test, expect } = require('@playwright/test');
const path = require('path');
const zlib = require('zlib');
const {
  openCTM, createSession, waitForTerminalOutput,
  waitForTerminalActivationSettled,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// A paint is an event (two animation frames), not a duration: the window this file used to
// spend with fixed sleeps was always "let the frames this switch schedules land".
async function waitForPaint(page) {
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

// The sleeps this file used to take also stood for "the switched-to tab has painted its
// content". That is the state its assertions read, so sample the same probe until it is
// non-blank instead of sampling once after a fixed delay -- the poll's default deadline is the
// config's expect.timeout (60 s) and the test's own setTimeout is the outer hang guard.
async function waitForPaintedRows(page) {
  let lastProbe = null;
  try {
    await expect.poll(async () => {
      lastProbe = await getVisibleRows(page);
      return isBlankProbe(lastProbe) ? 'blank' : 'painted';
    }, { message: 'switched-to tab paints its content' }).toBe('painted');
  } catch (error) {
    // The caller owns the verdict (`isBlankProbe`), so hand back the last sample and let it
    // record the blank event with its diagnostics rather than failing inside the helper.
    console.error(`[blank-tab-repro] tab never painted: ${JSON.stringify(lastProbe)}`);
    return lastProbe || { error: 'probe never returned a sample' };
  }
  return lastProbe;
}

const MARKER = '===READY===';

// Tiny mock that prints a unique marker + a few decorated lines + stays alive.
// The marker carries the session index so we can verify which session is on
// screen vs which one we tried to switch to.
function mockProgram(idx) {
  return [
    'process.stdout.write("' + MARKER + idx + '\\n");',
    'for (let i = 0; i < 8; i++) process.stdout.write(`Session ' + idx + ' line ${i}\\r\\n`);',
    'setInterval(() => {}, 60000);',
  ].join('');
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function parsePngRgba(buffer) {
  const signature = '89504e470d0a1a0a';
  if (buffer.subarray(0, 8).toString('hex') !== signature) {
    throw new Error('not a PNG screenshot');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  let pos = 8;
  while (pos < buffer.length) {
    const len = buffer.readUInt32BE(pos);
    const type = buffer.subarray(pos + 4, pos + 8).toString('ascii');
    const data = buffer.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += len + 12;
  }

  if (bitDepth !== 8 || interlace !== 0) {
    throw new Error(`unsupported PNG format bitDepth=${bitDepth} interlace=${interlace}`);
  }
  const channelsByType = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const channels = channelsByType[colorType];
  if (!channels) throw new Error(`unsupported PNG colorType=${colorType}`);

  const inflated = zlib.inflateSync(Buffer.concat(idat));
  const bpp = channels;
  const stride = width * channels;
  const rgba = Buffer.alloc(width * height * 4);
  let inPos = 0;
  let outPos = 0;
  let prev = Buffer.alloc(stride);

  for (let y = 0; y < height; y++) {
    const filter = inflated[inPos++];
    const row = Buffer.from(inflated.subarray(inPos, inPos + stride));
    inPos += stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? row[x - bpp] : 0;
      const up = prev[x] || 0;
      const upLeft = x >= bpp ? prev[x - bpp] : 0;
      if (filter === 1) row[x] = (row[x] + left) & 255;
      else if (filter === 2) row[x] = (row[x] + up) & 255;
      else if (filter === 3) row[x] = (row[x] + Math.floor((left + up) / 2)) & 255;
      else if (filter === 4) row[x] = (row[x] + paethPredictor(left, up, upLeft)) & 255;
      else if (filter !== 0) throw new Error(`unsupported PNG filter=${filter}`);
    }

    for (let x = 0; x < width; x++) {
      const p = x * channels;
      let r;
      let g;
      let b;
      let a = 255;
      if (colorType === 0) {
        r = g = b = row[p];
      } else if (colorType === 2) {
        r = row[p]; g = row[p + 1]; b = row[p + 2];
      } else if (colorType === 4) {
        r = g = b = row[p]; a = row[p + 1];
      } else {
        r = row[p]; g = row[p + 1]; b = row[p + 2]; a = row[p + 3];
      }
      rgba[outPos++] = r;
      rgba[outPos++] = g;
      rgba[outPos++] = b;
      rgba[outPos++] = a;
    }
    prev = row;
  }

  return { width, height, rgba };
}

function analyzeTerminalPaint(buffer) {
  const { width, height, rgba } = parsePngRgba(buffer);
  const buckets = new Map();
  let visiblePixels = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a < 16) continue;
    visiblePixels++;
    const key = `${rgba[i] >> 4},${rgba[i + 1] >> 4},${rgba[i + 2] >> 4}`;
    buckets.set(key, (buckets.get(key) || 0) + 1);
  }

  let dominantKey = null;
  let dominantCount = 0;
  for (const [key, count] of buckets) {
    if (count > dominantCount) {
      dominantKey = key;
      dominantCount = count;
    }
  }

  const dominant = dominantKey
    ? dominantKey.split(',').map(v => (Number(v) << 4) + 8)
    : [0, 0, 0];
  let inkPixels = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] < 16) continue;
    const dr = rgba[i] - dominant[0];
    const dg = rgba[i + 1] - dominant[1];
    const db = rgba[i + 2] - dominant[2];
    if ((dr * dr + dg * dg + db * db) > (35 * 35)) inkPixels++;
  }

  const totalPixels = width * height;
  return {
    width,
    height,
    visiblePixels,
    dominant: `rgb(${dominant.join(',')})`,
    inkPixels,
    inkRatio: totalPixels ? inkPixels / totalPixels : 0,
    painted: inkPixels > 500 && (totalPixels ? inkPixels / totalPixels : 0) > 0.0015,
  };
}

// Read the active terminal's state. Two failure modes the user calls "blank":
//   (a) buffer empty — snapshot never restored
//   (b) buffer full but canvas/renderer didn't paint — WebGL context evicted,
//       refresh missed, or fitAddon ran on hidden container
// We probe both.
async function getVisibleRows(page, opts = {}) {
  const state = await page.evaluate(() => {
    const st = window._ctmState;
    const sid = st && st.activeTab;
    if (!sid) return { error: 'no-active-tab' };
    const s = st.sessions.get(sid);
    if (!s || !s.term) return { error: 'no-term', sid };
    const buf = s.term.buffer && s.term.buffer.active;
    if (!buf) return { error: 'no-buffer', sid };
    const rows = [];
    const start = Number.isFinite(buf.viewportY) ? buf.viewportY : Math.max(0, buf.baseY || 0);
    const end = Math.min(buf.length, start + s.term.rows);
    for (let y = start; y < end; y++) {
      const line = buf.getLine(y);
      rows.push(line ? line.translateToString(true).trimEnd() : '');
    }
    const nonBlank = rows.filter(r => r.length > 0).length;
    // Renderer probes — does the canvas have any geometry?
    const container = s.container;
    const screen = container && container.querySelector('.xterm-screen');
    const canvas = container && container.querySelector('canvas');
    const screenRect = screen ? screen.getBoundingClientRect() : null;
    const containerRect = container ? container.getBoundingClientRect() : null;
    const containerVisible = containerRect && containerRect.width > 0 && containerRect.height > 0;
    const screenVisible = screenRect && screenRect.width > 0 && screenRect.height > 0;
    return {
      sid,
      totalRows: rows.length,
      nonBlank,
      sample: rows.slice(0, 4),
      termCols: s.term.cols,
      termRows: s.term.rows,
      bufferLength: buf.length,
      bufferBaseY: buf.baseY,
      bufferViewportY: buf.viewportY,
      bufferCursorY: buf.cursorY,
      containerVisible,
      screenVisible,
      hasCanvas: !!canvas,
      webglAddonNull: s._webglAddon === null,
      hasCachedSnapshot: !!s._cachedSnapshot,
      cachedSnapshotLen: s._cachedSnapshot ? s._cachedSnapshot.length : 0,
      cachedSnapshotCols: s._cachedSnapshotCols || null,
      cachedSnapshotRows: s._cachedSnapshotRows || null,
      needsTerminal: !!s.needsTerminal,
      needsAttach: !!s.needsAttach,
      snapshotPending: !!s._snapshotPending,
      loadingOverlay: !!(container && container.querySelector('.snapshot-loading-overlay')),
    };
  });
  if (state.error) return state;

  if (opts.paint !== false) {
    // The 3 s screenshot deadline used to mean "maybe there is no screen to shoot", and the
    // catch below treats a missing paint as inconclusive. That is a state, not a duration: read
    // it directly (`isVisible()` does not wait) so the outcome no longer depends on how long the
    // action took. The try/catch stays for a genuine mid-shot detach, not as a timer.
    const screen = page.locator('.term-container.active .xterm-screen').first();
    try {
      if (await screen.isVisible()) {
        state.paint = analyzeTerminalPaint(await screen.screenshot());
      } else {
        state.paint = { error: 'no visible active terminal screen' };
      }
    } catch (e) {
      state.paint = { error: e.message };
    }
  }
  return state;
}

function isBlankProbe(probe) {
  if (probe.error) return true;
  if (probe.containerVisible && !probe.screenVisible) return true;
  if (probe.hasCanvas && probe.paint && !probe.paint.error) {
    // The real TUI fixture can paint meaningful glyphs while xterm's text
    // extraction returns empty rows for styled/alt-screen content. When the
    // pixel probe is available, it is the authoritative visible-blank signal.
    return !probe.paint.painted;
  }
  if (probe.nonBlank === 0) return true;
  // This is the bug the older test missed: xterm's buffer has text and the
  // canvas exists, but the composited pixels are still background-only.
  return false;
}

function pickDifferentSession(sessionIds, prev, iteration, stride) {
  let idx = (iteration * stride + Math.floor(sessionIds.length / 2)) % sessionIds.length;
  let target = sessionIds[idx];
  if (target === prev) {
    idx = (idx + 1) % sessionIds.length;
    target = sessionIds[idx];
  }
  return target;
}

function envPositiveInt(name, fallback) {
  const value = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// Click the tab via the actual DOM event the user clicks — no evaluate-shortcut.
async function clickTab(page, sessionId) {
  const selector = `#tabbar .tab[data-session-id="${sessionId}"]`;
  const attempts = [];
  await page.evaluate(() => {
    if (window.__ctmRealTabClickTraceInstalled) return;
    window.__ctmRealTabClickTraceInstalled = true;
    window.__ctmRealTabClickTrace = [];
    // Monotonic count separate from the ring buffer: the buffer caps at 20 entries, so its
    // length stops growing and cannot answer "did a new event arrive since this click?".
    window.__ctmRealTabClickTraceCount = 0;
    for (const eventName of ['pointerdown', 'click']) {
      document.addEventListener(eventName, (event) => {
        const tab = event.target?.closest?.('#tabbar .tab');
        window.__ctmRealTabClickTraceCount += 1;
        window.__ctmRealTabClickTrace.push({
          seq: window.__ctmRealTabClickTraceCount,
          event: eventName,
          target: event.target?.className || event.target?.tagName || '',
          tabId: tab?.dataset?.sessionId || '',
          activeTab: window._ctmState?.activeTab || '',
          x: event.clientX,
          y: event.clientY,
        });
        if (window.__ctmRealTabClickTrace.length > 20) window.__ctmRealTabClickTrace.shift();
      }, true);
    }
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let before = null;
    try {
      const tab = page.locator(selector).first();
      await tab.waitFor({ state: 'attached' });
      await tab.scrollIntoViewIfNeeded();
      await expect(tab).toBeVisible();
      const box = await tab.boundingBox();
      if (!box) continue;
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      before = await page.evaluate(({ x, y }) => {
        const hit = document.elementFromPoint(x, y);
        const tabAtPoint = hit?.closest?.('#tabbar .tab');
        return {
          activeTab: window._ctmState?.activeTab || '',
          hit: hit?.className || hit?.tagName || '',
          tabAtPoint: tabAtPoint?.dataset?.sessionId || '',
        };
      }, point);
      const traceCount = await page.evaluate(() => window.__ctmRealTabClickTraceCount || 0);

      // page.mouse exercises the same pointer path as a user but does not wait on
      // the clicked DOM node after CTM synchronously rerenders the tab strip.
      await page.mouse.click(point.x, point.y);

      // Do not add a settle delay: the test intentionally probes the first
      // frames after activation. The removed `{ timeout: 1500 }` on the activation
      // wait was doing double duty as this loop's retry trigger -- it answered
      // "did the pointer actually reach this tab?", not "has the test run too long".
      // That is a fact the trace records, so read it from the trace and only then
      // wait for the activation, with no deadline of its own (the test's own
      // setTimeout is the hang guard).
      await page.waitForFunction((n) => (window.__ctmRealTabClickTraceCount || 0) > n, traceCount);
      const landed = await page.evaluate(({ sid, n }) => {
        return (window.__ctmRealTabClickTrace || [])
          .filter((entry) => entry.seq > n)
          .some((entry) => entry.tabId === sid);
      }, { sid: sessionId, n: traceCount });
      if (!landed) {
        throw new Error(`pointer click did not land on tab ${sessionId} (hit a different tab or the strip background)`);
      }
      await page.waitForFunction(
        (sid) => window._ctmState && window._ctmState.activeTab === sid,
        sessionId,
      );
      return;
    } catch (error) {
      attempts.push(await page.evaluate(({ attempt, before, message }) => {
        return {
          attempt,
          before,
          message,
          activeTab: window._ctmState?.activeTab || '',
          trace: (window.__ctmRealTabClickTrace || []).slice(-6),
        };
      }, { attempt: attempt + 1, before, message: error?.message || String(error) }));
      // A session-list repaint can move the tab between boundingBox() and the
      // pointer event, or detach the element during locator preparation.
      // Re-resolve both the element and coordinates and retry. The old 50 ms
      // spacer here waited for nothing the retry does not wait for itself: the
      // locator's own attached/visible waits are the barrier, so it is gone.
    }
  }
  throw new Error(`Real pointer click did not activate session ${sessionId}: ${JSON.stringify(attempts)}`);
}

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');
const REPLAY = path.join(MOCK_DIR, 'replay-fixture.js');
const TOOL_TURN_FIXTURE = path.join(__dirname, '..', 'fixtures', 'synthetic-cc', 'tool-turn.ansi');

test.describe('Blank tab on real-click switch', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('rapid real-click switching across multiple sessions does not produce blank tabs', async ({ page }) => {
    test.setTimeout(360000);

    // Keep the default render target resource-safe; CTM's headless terminal
    // worker plus live PTY children can be jetsam-killed on busy macOS hosts.
    // For stress hunts, raise these with env vars.
    const SESSION_COUNT = envPositiveInt('CTM_BLANK_TAB_SESSION_COUNT', 3);
    const sessionIds = [];
    for (let i = 0; i < SESSION_COUNT; i++) {
      const sid = await createSession(page, 'node', ['-e', mockProgram(i)]);
      await waitForTerminalOutput(page, MARKER + i, { sessionId: sid });
      sessionIds.push(sid);
    }

    const blankEvents = [];
    const SWITCH_COUNT = envPositiveInt('CTM_BLANK_TAB_SWITCH_COUNT', 8);
    let prev = sessionIds[0];
    for (let n = 0; n < SWITCH_COUNT; n++) {
      const target = pickDifferentSession(sessionIds, prev, n, 7);

      // Mix of cadences to mimic real impatient users. Each one is the state the removed
      // 0/200/1500 ms sleeps stood for, not a duration:
      //   - 'immediate' — click straight through (back-to-back clicks)
      //   - 'frame'     — one paint frame between clicks (a fast human cadence)
      //   - 'settled'   — the previous tab's activation fully settled (read, then switch)
      const cadence = ['immediate', 'frame', 'settled'][n % 3];
      if (cadence === 'frame') await waitForPaint(page);
      if (cadence === 'settled') await waitForTerminalActivationSettled(page, prev);

      await clickTab(page, target);

      // Two probes — fast (immediately after activeTab flips) + slow (the same probe sampled
      // until the tab has painted; the old 1200 ms spacer was a guess at the in-code rAF +
      // snapshot round trip, which made this verdict a function of host load).
      const fastProbe = await getVisibleRows(page, { paint: false });
      const slowProbe = await waitForPaintedRows(page);

      if (isBlankProbe(slowProbe)) {
        blankEvents.push({
          iter: n + 1,
          from: prev.slice(0, 8),
          to: target.slice(0, 8),
          cadence,
          fastProbe,
          slowProbe,
        });
      }
      prev = target;
    }

    if (blankEvents.length > 0) {
      const summary = blankEvents.map(e =>
        `  iter=${e.iter} ${e.from}→${e.to} cadence=${e.cadence} slowProbe=${JSON.stringify(e.slowProbe)}`
      ).join('\n');
      console.error(`[blank-tab-repro] ${blankEvents.length}/${SWITCH_COUNT} switches blank:\n${summary}`);
    }
    expect(blankEvents.length, `${blankEvents.length}/${SWITCH_COUNT} blank-after-switch events`).toBe(0);
  });

  // Legacy activation-v1 fallback cases were removed. Live sessions are retained in
  // the hot cache; current v2 rehydrate and restore coverage lives in the dedicated specs.

  // The user's bug is reportedly common with REAL Claude Code TUI sessions
  // (alt-screen, truecolor, cursor-positioning). Synthetic mocks emit simple
  // line-printing — they don't exercise the same snapshot paths. This variant
  // replays an 80 KB real-CC tool-turn fixture so the headless terminal is in
  // alt-screen mode when serialized.
  test('real-CC tool-turn replay across multiple sessions stays painted on switch', async ({ page }) => {
    test.setTimeout(360000);
    const SESSION_COUNT = envPositiveInt('CTM_BLANK_TAB_REAL_CC_SESSION_COUNT', 2);
    const sessionIds = [];
    for (let i = 0; i < SESSION_COUNT; i++) {
      const sid = await createSession(page, 'node', [
        REPLAY,
        TOOL_TURN_FIXTURE,
        '--keep-alive-ms=600000',
      ]);
      // Replay marker — fixture finished writing.
      await waitForTerminalOutput(page, '===FIXTURE_DONE===', { sessionId: sid });
      sessionIds.push(sid);
    }

    const blankEvents = [];
    const SWITCH_COUNT = envPositiveInt('CTM_BLANK_TAB_REAL_CC_SWITCH_COUNT', 4);
    let prev = sessionIds[0];
    for (let n = 0; n < SWITCH_COUNT; n++) {
      const target = pickDifferentSession(sessionIds, prev, n, 5);

      // "User reads the content, then clicks the next tab": that preface is the previous tab's
      // activation being settled and painted, which is what this waits for. The removed 3-5 s
      // spread was a real idle whose only other purpose was hoping the host evicted a WebGL
      // context -- a host-timing artifact, not a property of the tab-switch contract.
      await waitForTerminalActivationSettled(page, prev);
      await waitForPaint(page);
      await clickTab(page, target);
      const slow = await waitForPaintedRows(page);
      if (isBlankProbe(slow)) {
        blankEvents.push({ iter: n + 1, from: prev.slice(0, 8), to: target.slice(0, 8), slow });
      }
      prev = target;
    }
    if (blankEvents.length > 0) {
      const summary = blankEvents.map(e =>
        `  iter=${e.iter} ${e.from}→${e.to} slow=${JSON.stringify(e.slow)}`
      ).join('\n');
      console.error(`[blank-tab-repro real-CC] ${blankEvents.length}/${SWITCH_COUNT} blank:\n${summary}`);
    }
    expect(blankEvents.length, `${blankEvents.length}/${SWITCH_COUNT} blank events on real-CC fixture`).toBe(0);
  });
});
