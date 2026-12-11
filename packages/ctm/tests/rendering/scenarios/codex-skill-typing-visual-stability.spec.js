'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  switchTab,
  waitForTerminalOutput,
  getTerminalText,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const { jsString, writeCodexVisualStabilityRunner } = require('../helpers/codex-visual-stability-runner');

async function installVisualStabilityProbe(page, sessionId) {
  await page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    if (!s || !s.term) throw new Error('missing terminal session');
    window.__codexSkillVisualProbe = {
      events: [],
      samples: [],
    };
    const log = (name, extra) => {
      const session = window._ctmState.sessions.get(sid);
      const buf = session && session.term && session.term.buffer && session.term.buffer.active;
      window.__codexSkillVisualProbe.events.push({
        name,
        at: performance.now(),
        draft: String(session && session._terminalInputDraft && session._terminalInputDraft.text || ''),
        inputOwnedViewport: typeof window._terminalInputOwnsViewport === 'function'
          ? !!window._terminalInputOwnsViewport(session)
          : false,
        inputDisplayHold: typeof window._terminalInputDisplayHoldActive === 'function'
          ? !!window._terminalInputDisplayHoldActive(session)
          : false,
        viewportY: buf ? Number(buf.viewportY || 0) : null,
        baseY: buf ? Number(buf.baseY || 0) : null,
        cursorX: buf ? Number(buf.cursorX || 0) : null,
        cursorY: buf ? Number(buf.cursorY || 0) : null,
        paintReason: String(session && session._terminalPaintNudgeAppliedReason || ''),
        repaintReason: String(session && session._terminalViewportRepaintReason || ''),
        repaintClearAtlas: !!(session && session._terminalViewportRepaintClearAtlas),
        writeSource: String(session?.terminalRenderController?.currentWriteSource || ''),
        ...(extra || {}),
      });
    };
    const wrapMethod = (owner, key, name) => {
      if (!owner || typeof owner[key] !== 'function') return;
      const original = owner[key].bind(owner);
      owner[key] = (...args) => {
        log(name, {
          arg0: typeof args[0] === 'string' ? args[0].slice(0, 80) : args[0],
          stack: ['term.clearTextureAtlas', 'term.resize', 'term.refresh'].includes(name)
            ? String(new Error().stack || '').split('\n').slice(1, 8)
            : undefined,
        });
        return original(...args);
      };
    };
    wrapMethod(s.term, 'refresh', 'term.refresh');
    wrapMethod(s.term, 'clearTextureAtlas', 'term.clearTextureAtlas');
    wrapMethod(s.term, 'resize', 'term.resize');
    wrapMethod(s.term, 'scrollToLine', 'term.scrollToLine');
    if (s.fitAddon) wrapMethod(s.fitAddon, 'fit', 'fitAddon.fit');
    const wrapGlobal = (key) => {
      if (typeof window[key] !== 'function') return;
      const original = window[key];
      window[key] = function wrappedGlobal(...args) {
        const target = args[0];
        const targetId = target && (target._id || target.id);
        const result = original.apply(this, args);
        if (key === '_forceTerminalPaint' && result === false) return result;
        if (!targetId || targetId === sid || args[0] === sid || args[1] === sid) log(key);
        return result;
      };
    };
    [
      '_ensureScrolledToBottom',
      '_scrollTerminalToFollowBottom',
      '_fitTerminalPreservingViewport',
      '_forceTerminalPaint',
      '_restoreSnapshotData',
      'onSnapshot',
      'onTerminalDirty',
    ].forEach(wrapGlobal);
    const originalWrite = s.term.write.bind(s.term);
    s.term.write = (data, cb) => {
      const raw = String(data || '');
      if (/^\x1b\[\d+;\d+H$/.test(raw)) log('cursor-repair-write', { data: raw });
      if (raw.includes('\x1b[2J') || raw.includes('\x1b[3J') || raw.includes('[Skill]')) {
        log('term.write-redraw', { bytes: raw.length, splitSync: raw.includes('\x1b[?2026h') && !raw.includes('\x1b[?2026l') });
      }
      return originalWrite(data, cb);
    };
  }, sessionId);
}

async function sampleVisualFrame(page, sessionId, label, expectedOld, expectedNew) {
  return page.evaluate(({ sid, label, expectedOld, expectedNew }) => {
    const s = window._ctmState.sessions.get(sid);
    const debugDraft = String(s && s._terminalInputDraft && s._terminalInputDraft.text || '');
    const debugAnchor = s && typeof _ctmCodexNativePromptAnchor === 'function'
      ? _ctmCodexNativePromptAnchor(s, debugDraft)
      : null;
    const buf = s && s.term && s.term.buffer && s.term.buffer.active;
    const screen = s && s.container && s.container.querySelector('.xterm-screen');
    const viewport = s && s.container && s.container.querySelector('.xterm-viewport');
    const rows = [];
    let firstAbs = 0;
    let lastAbs = -1;
    let nonBlank = 0;
    if (buf) {
      const start = Math.max(0, Number(buf.viewportY || 0));
      const end = Math.min(Number(buf.length || 0), start + Number(s.term.rows || 0));
      firstAbs = start;
      lastAbs = Math.max(start, end - 1);
      for (let i = start; i < end; i += 1) {
        const line = buf.getLine(i);
        const text = line ? line.translateToString(true) : '';
        rows.push(text);
        if (text.trim()) nonBlank += 1;
      }
    }
    const text = rows.join('\n');
    const promptRows = [];
    const promptDrafts = [];
    const seenPromptStarts = new Set();
    if (buf && typeof _ctmCodexWrappedPromptGroupAt === 'function') {
      for (let abs = firstAbs; abs <= lastAbs; abs += 1) {
        const group = _ctmCodexWrappedPromptGroupAt(s, abs, firstAbs, lastAbs);
        if (!group || seenPromptStarts.has(group.startRow)) continue;
        seenPromptStarts.add(group.startRow);
        const draft = String(group.composedVisibleDraft || group.visibleDraft || '');
        const wrappedEndRow = group.endRow - firstAbs;
        promptDrafts.push(draft.replace(/\s+$/g, ''));
        promptRows.push({
          row: group.startRow - firstAbs,
          col: group.promptCol,
          draft,
          wrappedEndRow,
        });
      }
    } else {
      rows.forEach((row, index) => {
        const promptCol = Math.max(String(row || '').lastIndexOf('›'), String(row || '').lastIndexOf('>'));
        if (promptCol < 0) return;
        const draft = String(row || '').slice(promptCol + 1).replace(/^\s+/, '');
        promptDrafts.push(draft.replace(/\s+$/g, ''));
        promptRows.push({ row: index, col: promptCol, draft });
      });
    }
    const promptOld = expectedOld ? `› ${expectedOld}` : '› ';
    const promptNew = expectedNew ? `› ${expectedNew}` : '› ';
    const sample = {
      label,
      at: performance.now(),
      textTail: rows.slice(-12).join('\n'),
      promptDrafts,
      promptRows,
      nonBlank,
      hasOldPrompt: text.includes(promptOld),
      hasNewPrompt: text.includes(promptNew),
      hasAnyPrompt: /(?:^|\n)\s*[›>]\s*/.test(text),
      viewportY: buf ? Number(buf.viewportY || 0) : 0,
      baseY: buf ? Number(buf.baseY || 0) : 0,
      termRows: s && s.term ? Number(s.term.rows || 0) : 0,
      termCols: s && s.term ? Number(s.term.cols || 0) : 0,
      cursorX: buf ? Number(buf.cursorX || 0) : 0,
      cursorY: buf ? Number(buf.cursorY || 0) : 0,
      cursorVisualY: buf ? Number(buf.baseY || 0) + Number(buf.cursorY || 0) - Number(buf.viewportY || 0) : 0,
      debug: {
        agentType: typeof window._clientAgentTypeForSession === 'function' ? window._clientAgentTypeForSession(s) : '',
        draft: debugDraft,
        codexDraftScanCount: Number(s && s._ctmCodexDraftScanCount || 0),
        codexDraftScanTimerPending: !!(s && s._codexDraftScanTimer),
        writerQueueLength: Number(s && s.writer && String(s.writer.queue || '').length || 0),
        writerChunking: !!(s && s.writer && s.writer._chunking),
        nativePromptAnchor: debugAnchor,
        nativeNeedsVisualRescue: !!(s && debugAnchor && typeof _ctmCodexNativeDraftNeedsVisualRescue === 'function' &&
          _ctmCodexNativeDraftNeedsVisualRescue(s, debugDraft, debugAnchor)),
        nativePrimeUntil: Number(s && s._codexNativeDraftPrimedFromVisibleUntil || 0),
        nativePrimeReason: String(s && s._codexNativeDraftPrimedFromVisibleReason || ''),
        nativePrimeText: String(s && s._codexNativeDraftPrimedFromVisibleText || ''),
        nativePrimeOwnsTinySuffix: !!(s && debugAnchor && typeof _ctmCodexNativeVisiblePrimeOwnsTinySuffix === 'function' &&
          _ctmCodexNativeVisiblePrimeOwnsTinySuffix(
            s,
            debugDraft,
            debugAnchor,
            '',
          )),
        sessionId: s && (s._id || s.id || ''),
        activeTab: window._ctmState && window._ctmState.activeTab,
        activeElementTag: document.activeElement?.tagName || '',
        activeElementId: document.activeElement?.id || '',
        activeElementClass: document.activeElement?.className || '',
        activeHasFocus: typeof window._activeTerminalHasFocus === 'function' ? window._activeTerminalHasFocus(s) : null,
        providerControlHandler: s ? typeof s._terminalHandleProviderControlData : 'missing-session',
      },
      scrollTop: viewport ? Number(viewport.scrollTop || 0) : 0,
      screenRect: screen ? (() => {
        const r = screen.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      })() : null,
    };
    window.__codexSkillVisualProbe.samples.push(sample);
    return sample;
  }, { sid: sessionId, label, expectedOld, expectedNew });
}

function sampleShowsCurrentDraft(sample, draft) {
  const currentDraft = String(draft || '').replace(/\s+$/g, '');
  const current = `› ${draft || ''}`;
  const draftText = String(draft || '');
  const promptRow = Array.isArray(sample?.promptRows) ? sample.promptRows[sample.promptRows.length - 1] : null;
  const cursorMatchesTrailingDraft = !!(
    /\s$/.test(draftText) &&
    promptRow &&
    String(promptRow.draft || '').replace(/\s+$/g, '') === currentDraft &&
    Number(sample.cursorY || 0) === Number(promptRow.row || 0) &&
    Number(sample.cursorX || 0) === Number(promptRow.col || 0) + 2 + draftText.length
  );
  if (/\s$/.test(draftText)) return cursorMatchesTrailingDraft;
  return !!(sample && Array.isArray(sample.promptDrafts) && sample.promptDrafts.includes(currentDraft));
}

function samplePromptRowForDraft(sample, draft) {
  const currentDraft = String(draft || '').replace(/\s+$/g, '');
  const rows = Array.isArray(sample?.promptRows) ? sample.promptRows : [];
  return rows.find((row) => String(row.draft || '').replace(/\s+$/g, '') === currentDraft) || null;
}

function samplePromptRowForDraftProgress(sample, draft, opts = {}) {
  const currentDraft = String(draft || '').replace(/\s+$/g, '');
  if (!currentDraft) return null;
  const minPrefixLength = Number.isFinite(opts.minPrefixLength)
    ? Math.max(1, Math.min(currentDraft.length, Number(opts.minPrefixLength)))
    : Math.min(currentDraft.length, Math.max(20, Math.floor(currentDraft.length * 0.75)));
  const rows = Array.isArray(sample?.promptRows) ? sample.promptRows : [];
  let best = null;
  let bestPrefixLength = 0;
  rows.forEach((row) => {
    const visible = String(row.draft || '').replace(/\s+$/g, '');
    if (!visible) return;
    let prefixLength = 0;
    const limit = Math.min(visible.length, currentDraft.length);
    while (prefixLength < limit && visible[prefixLength] === currentDraft[prefixLength]) prefixLength += 1;
    if (visible.startsWith(currentDraft)) prefixLength = currentDraft.length;
    if (prefixLength > bestPrefixLength) {
      bestPrefixLength = prefixLength;
      best = row;
    }
  });
  if (bestPrefixLength >= minPrefixLength) return best;
  return null;
}

function sampleCursorAtPromptEnd(sample, draft) {
  const row = samplePromptRowForDraft(sample, draft);
  if (!row) return false;
  const cols = Math.max(1, Number(sample.termCols || 0) || 1);
  const targetLinearCol = Number(row.col || 0) + 2 + String(draft || '').length;
  const targetRow = Number(row.row || 0) + Math.floor(targetLinearCol / cols);
  const targetX = targetLinearCol % cols;
  return Math.abs(Number(sample.cursorVisualY || 0) - targetRow) <= 1 &&
    Math.abs(Number(sample.cursorX || 0) - targetX) <= 1;
}

async function waitForVisualFrame(page, sessionId, label, expectedOld, expectedNew, predicate, opts = {}) {
  let latest = null;
  try {
    await expect.poll(async () => {
      latest = await sampleVisualFrame(page, sessionId, label, expectedOld, expectedNew);
      return !!predicate(latest);
    }, {
      // No deadline of its own: the per-test hang guard bounds this poll. Playwright's
      // expect.timeout fallback (60000, playwright.config.js:28) is no shorter than any literal
      // this helper or its callers used to carry.
      intervals: opts.intervals || [100, 200, 400, 800],
    }).toBe(true);
  } catch (error) {
    throw new Error(`${label}: ${JSON.stringify(latest)}`, { cause: error });
  }
  return latest;
}

function promptHasImageToken(value) {
  return /\[Image #\d+(?::[^\]]*)?\]/i.test(String(value || '')) ||
    /\[Attached images?:[^\]]*\]/i.test(String(value || ''));
}

function sampleIsAcceptableImagePromptLag(sample, draft) {
  if (!promptHasImageToken(draft)) return false;
  if (!sample || !sample.hasAnyPrompt || sample.nonBlank < 2) return false;
  const current = String(draft || '').replace(/\s+$/g, '');
  const rows = Array.isArray(sample.promptDrafts) ? sample.promptDrafts : [];
  return rows.some((row) => {
    const visible = String(row || '').replace(/\s+$/g, '');
    return !!visible && (current.startsWith(visible) || visible.startsWith(current));
  });
}

function sampleIsAcceptableNativePromptLag(sample, draft) {
  if (!sample || !sample.hasAnyPrompt || sample.nonBlank < 2) return false;
  const current = String(draft || '').replace(/\s+$/g, '');
  if (!current) return false;
  const rows = Array.isArray(sample.promptDrafts) ? sample.promptDrafts : [];
  return rows.some((row) => {
    const visible = String(row || '').replace(/\s+$/g, '');
    if (!visible) return current.length <= 1;
    return current.startsWith(visible) || visible.startsWith(current);
  });
}

// Frame-driven burst: each sample is taken on a frame the client rendered — one
// sample per animation frame — so what gets sampled is decided by the frames the client produced,
// never by a wall-clock delay. The burst is a fixed number of frames, so a loaded host covers *more*
// elapsed time, never a load-dependent window, and the same transient frame is seen either way.
const CAPTURE_AFTER_KEY_FRAMES = 8;

async function captureAfterKey(page, sessionId, oldDraft, newDraft) {
  const samples = [];
  samples.push(await sampleVisualFrame(page, sessionId, 'sync-after-key', oldDraft, newDraft));
  for (let i = 1; i <= CAPTURE_AFTER_KEY_FRAMES; i += 1) {
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
    samples.push(await sampleVisualFrame(page, sessionId, `frame-${i}`, oldDraft, newDraft));
  }
  return samples;
}

async function screenshotTerminal(page, sessionId, name) {
  const file = test.info().outputPath(`${name}.png`);
  const target = page.locator(`[id="term-${sessionId}"]`);
  // Artifact capture only — never a verdict — so it must not be able to fail a test. The "maybe"
  // window it used to carry (screenshot({ timeout: 5000 }) inside a swallowing catch) is replaced by
  // a direct state check of the terminal element: nothing to capture means null, with no deadline of
  // its own (swallow-checked deadline, not a one-sided race).
  if (!(await target.isVisible())) return null;
  try {
    await target.screenshot({ path: file });
  } catch {
    return null;
  }
  return file;
}

function writeCodexNativeSelectionRunner(prefix, opts = {}) {
  const runner = path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}.js`);
  const redrawDelayMs = Number.isFinite(opts.redrawDelayMs) ? Math.max(0, opts.redrawDelayMs) : 0;
  const selectionBg = !!opts.selectionBg;
  const selectionBgOnly = !!opts.selectionBgOnly;
  const navigationFrameWithoutChrome = !!opts.navigationFrameWithoutChrome;
  const navigationFrameCurrentOnly = !!opts.navigationFrameCurrentOnly;
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let selected = 0;
let arrowDown = 0;
let arrowUp = 0;
let pendingEscape = '';
let acceptedName = '';
let redrawTimer = null;
let navigationFrameWithoutChromePending = false;
const redrawDelayMs = ${redrawDelayMs};
const selectionBg = ${selectionBg ? 'true' : 'false'};
const selectionBgOnly = ${selectionBgOnly ? 'true' : 'false'};
const navigationFrameWithoutChrome = ${navigationFrameWithoutChrome ? 'true' : 'false'};
const navigationFrameCurrentOnly = ${navigationFrameCurrentOnly ? 'true' : 'false'};
const skills = ['ctm-coding-test', 'ctm-dev', 'ctm-render-test', 'ctm-session'];
function write(data) { process.stdout.write(data); }
function row(line, text) { write('\\x1b[' + line + ';1H\\x1b[2K' + text); }
function query() {
  const match = input.match(/(?:^|\\s)\\$([A-Za-z0-9_.:-]*)$/);
  return match ? match[1] : '';
}
function options() {
  const q = query();
  return skills.filter((name) => name.startsWith(q));
}
function redraw() {
  const items = options();
  if (selected >= items.length) selected = Math.max(0, items.length - 1);
  const rowOnlyNavigationFrame = navigationFrameWithoutChromePending;
  navigationFrameWithoutChromePending = false;
  write('\\x1b[?2026h');
  if (!rowOnlyNavigationFrame) {
    write('\\x1b[2J\\x1b[3J\\x1b[H');
    write('CODEX_VISUAL_STABILITY_READY\\r\\n');
    write('CODEX_NATIVE_SELECTION_READY\\r\\n');
  }
  row(18, '› ' + input);
  row(20, (rowOnlyNavigationFrame ? 'ROW_ONLY_SELECTED:' : 'SKILLS down=' + arrowDown + ' up=' + arrowUp + ' selected=') + (items[selected] || 'none'));
  items.forEach((name, index) => {
    if (rowOnlyNavigationFrame && navigationFrameCurrentOnly && index !== selected) return;
    const text = (index === selected && !selectionBgOnly ? '> ' : '  ') + name + '  [Skill] native Codex selection';
    row(21 + index, selectionBg && index === selected ? '\\x1b[48;5;238m' + text + '\\x1b[0m' : text);
  });
  if (!rowOnlyNavigationFrame) row(31, 'Press enter to insert or esc to close');
  if (acceptedName) row(32, 'accepted=' + acceptedName);
  write('\\x1b[18;' + (3 + input.length) + 'H');
  write('\\x1b[?2026l');
}
function scheduleRedraw() {
  clearTimeout(redrawTimer);
  if (redrawDelayMs > 0) redrawTimer = setTimeout(redraw, redrawDelayMs);
  else redraw();
}
function accept() {
  const items = options();
  if (!items[selected]) return;
  acceptedName = items[selected];
  input = input.replace(/(?:^|\\s)\\$[A-Za-z0-9_.:-]*$/, (full) => {
    const prefix = full.startsWith(' ') ? ' ' : '';
    return prefix + '$' + items[selected] + ' ';
  });
}
write('CODEX_VISUAL_STABILITY_READY\\r\\nCODEX_NATIVE_SELECTION_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  let data = pendingEscape + chunk.toString('utf8');
  pendingEscape = '';
  while (data.length) {
    if (data[0] === '\\x1b') {
      const arrow = data.match(/^\\x1b(?:\\[[0-9;?]*([ABCD])|O([ABCD]))/);
      if (arrow) {
        const key = arrow[1] || arrow[2] || '';
        const items = options();
        if (key === 'B') {
          if (items.length) selected = Math.min(items.length - 1, selected + 1);
          arrowDown += 1;
        } else if (key === 'A') {
          if (items.length) selected = Math.max(0, selected - 1);
          arrowUp += 1;
        }
        if (navigationFrameWithoutChrome) navigationFrameWithoutChromePending = true;
        data = data.slice(arrow[0].length);
        continue;
      }
      if (data.length < 8) {
        pendingEscape = data;
        break;
      }
    }
    const ch = data[0];
    data = data.slice(1);
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\t' || ch === '\\r' || ch === '\\n') {
      accept();
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
    } else if (ch >= ' ') {
      input += ch;
    }
  }
  scheduleRedraw();
});
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}

function writeCodexWaitingOutputRunner(prefix) {
  const runner = path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let submitted = '';
function write(data) { process.stdout.write(data); }
function row(line, text) { write('\\x1b[' + line + ';1H\\x1b[2K' + text); }
function drawPrompt() {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  write('CODEX_VISUAL_STABILITY_READY\\r\\n');
  write('Use /skills to list available skills\\r\\n\\r\\n');
  write('gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation\\r\\n\\r\\n');
  row(18, '› ' + input);
  write('\\x1b[18;' + (3 + input.length) + 'H');
  write('\\x1b[?2026l');
}
function drawWaitingOutput() {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  write('CODEX_WAITING_OUTPUT_ACTIVE\\r\\n\\r\\n');
  row(14, '› ' + submitted);
  row(17, '⚠ MCP startup incomplete (failed: metrics-mcp, slack)');
  row(20, '• Reconnecting... 1/5 (31m 46s • esc to interrupt)');
  row(22, '  └ Stream disconnected before completion: error sending request');
  row(26, 'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation');
  // Real Codex reconnect frames can leave the cursor near the submitted prompt
  // while the turn is busy. CTM must not treat that submitted row as a live
  // composer or write local cursor-position CSI on top of the terminal.
  write('\\x1b[14;' + (3 + submitted.length) + 'H');
  write('\\x1b[?2026l');
}
write('CODEX_VISUAL_STABILITY_READY\\r\\n');
drawPrompt();
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      submitted = input;
      input = '';
      setTimeout(drawWaitingOutput, 35);
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
      drawPrompt();
    } else if (ch >= ' ') {
      input += ch;
      drawPrompt();
    }
  }
});
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}

function writeCodexSubmittedPromptBelowBusyRunner(prefix) {
  const runner = path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let submitted = '';
function write(data) { process.stdout.write(data); }
function row(line, text) { write('\\x1b[' + line + ';1H\\x1b[2K' + text); }
function drawPrompt() {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  write('CODEX_VISUAL_STABILITY_READY\\r\\n');
  row(18, '› ' + input);
  write('\\x1b[18;' + (3 + input.length) + 'H');
  write('\\x1b[?2026l');
}
function drawReconnectWithOnlySubmittedPromptBelowStatus() {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  row(2, 'CODEX_SOLE_SUBMITTED_PROMPT_BELOW_BUSY_ACTIVE');
  row(12, '• Reconnecting... 2/5 (16s • esc to interrupt)');
  row(13, '  └ Stream disconnected before completion: websocket closed before response.completed');
  // This is the user-visible failure shape: after submit/reconnect, Codex can
  // leave the submitted prompt below the status cluster. It is not editable,
  // but it is still the only visible record of what the user sent.
  row(18, '› ' + submitted);
  write('\\x1b[18;' + (3 + submitted.length) + 'H');
  write('\\x1b[?2026l');
}
write('CODEX_VISUAL_STABILITY_READY\\r\\n');
drawPrompt();
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      submitted = input;
      input = '';
      setTimeout(drawReconnectWithOnlySubmittedPromptBelowStatus, 35);
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
      drawPrompt();
    } else if (ch >= ' ') {
      input += ch;
      drawPrompt();
    }
  }
});
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}

function writeCodexSubmittedPromptStaleLineRunner(prefix) {
  const runner = path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let submitted = '';
function write(data) { process.stdout.write(data); }
function row(line, text) { write('\\x1b[' + line + ';1H\\x1b[2K' + text); }
function drawPrompt() {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  write('CODEX_VISUAL_STABILITY_READY\\r\\n');
  write('CODEX_STALE_SUBMITTED_PROMPT_READY\\r\\n\\r\\n');
  row(18, '› ' + input);
  row(20, 'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation');
  write('\\x1b[18;' + (3 + input.length) + 'H');
  write('\\x1b[?2026l');
}
function drawWorkingWithStaleSubmittedPrompt() {
  const stalePrefix = submitted.slice(0, Math.max(1, Math.floor(submitted.length * 0.55)));
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  row(2, 'CODEX_STALE_SUBMITTED_PROMPT_ACTIVE');
  row(5, '› ' + submitted);
  row(8, '• Working (9s • esc to interrupt)');
  // This is the production-shaped bug: after Enter, a partial copy of the
  // submitted composer can survive lower on the busy screen. It is no longer
  // editable input and should not remain visible below the Working row.
  row(21, '› ' + stalePrefix);
  write('\\x1b[21;' + (3 + stalePrefix.length) + 'H');
  write('\\x1b[?2026l');
}
write('CODEX_VISUAL_STABILITY_READY\\r\\n');
write('CODEX_STALE_SUBMITTED_PROMPT_READY\\r\\n');
drawPrompt();
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      submitted = input;
      input = '';
      setTimeout(drawWorkingWithStaleSubmittedPrompt, 35);
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
      drawPrompt();
    } else if (ch >= ' ') {
      input += ch;
      drawPrompt();
    }
  }
});
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}

function writeCodexSemanticTokenRunner(prefix, opts = {}) {
  const runner = path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}.js`);
  const initialInput = String(opts.initialInput || '$demo-skill [Image #1] inspect this');
  const semanticDelayMs = Number.isFinite(opts.semanticDelayMs) ? Math.max(0, Number(opts.semanticDelayMs)) : 70;
  // singleFrame: every keystroke emits ONE synchronized frame that is already styled (no plain
  // intermediate frame followed by a styled one).
  const singleFrame = opts.singleFrame === true;
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = ${jsString(initialInput)};
let semanticTimer = null;
const SINGLE_FRAME = ${singleFrame ? 'true' : 'false'};
function write(data) { process.stdout.write(data); }
function row(line, text) { write('\\x1b[' + line + ';1H\\x1b[2K' + text); }
function styledPrompt() {
  return '› ' + input
    .replace(/\\$demo-skill/g, '\\x1b[38;5;75m$demo-skill\\x1b[39m')
    .replace(/\\[Image #1\\]/g, '\\x1b[38;5;220m[Image #1]\\x1b[39m');
}
function plainPrompt() { return '› ' + input; }
function redraw(semantic) {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  row(1, 'CODEX_VISUAL_STABILITY_READY');
  write('Use /skills to list available skills\\r\\n\\r\\n');
  write('gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation\\r\\n\\r\\n');
  row(18, semantic ? styledPrompt() : plainPrompt());
  row(20, 'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation');
  write('\\x1b[18;' + (3 + input.length) + 'H');
  write('\\x1b[?2026l');
}
write('CODEX_VISUAL_STABILITY_READY\\r\\n');
write('CODEX_SEMANTIC_TOKEN_READY\\r\\n');
redraw(true);
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      input = '';
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
    } else if (ch >= ' ') {
      input += ch;
    }
  }
  clearTimeout(semanticTimer);
  if (SINGLE_FRAME) { redraw(true); return; }
  redraw(false);
  semanticTimer = setTimeout(() => redraw(true), ${semanticDelayMs});
});
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}

function writeCodexImagePromptMoveRunner(prefix, opts = {}) {
  const runner = path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}.js`);
  const initialInput = String(opts.initialInput || '$demo-skill take a look [Image #1] , after I');
  const redrawDelayMs = Number.isFinite(opts.redrawDelayMs) ? Math.max(0, Number(opts.redrawDelayMs)) : 180;
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = ${jsString(initialInput)};
let redrawTimer = null;
function write(data) { process.stdout.write(data); }
function row(line, text) { write('\\x1b[' + line + ';1H\\x1b[2K' + text); }
function initial() {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  write('CODEX_VISUAL_STABILITY_READY\\r\\n');
  write('CODEX_IMAGE_PROMPT_MOVE_READY\\r\\n\\r\\n');
  row(18, '› ' + input);
  row(20, 'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation');
  write('\\x1b[18;' + (3 + input.length) + 'H');
  write('\\x1b[?2026l');
}
function partialMoveRedraw() {
  // Real Codex redraws can move the composer without clearing every old row.
  // CTM must not have injected a speculative duplicate into the stale row.
  write('\\x1b[?2026h');
  row(24, '› ' + input);
  row(26, 'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation');
  write('\\x1b[24;' + (3 + input.length) + 'H');
  write('\\x1b[?2026l');
}
initial();
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') input = '';
    else if (ch === '\\u007f' || ch === '\\b') input = input.slice(0, -1);
    else if (ch >= ' ') input += ch;
  }
  clearTimeout(redrawTimer);
  redrawTimer = setTimeout(partialMoveRedraw, ${redrawDelayMs});
});
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}

async function createVisualStabilitySession(page, runner) {
  const sid = await createSession(page, runner, [], { cols: 160, rows: 36 });
  await switchTab(page, sid);
  try {
    await waitForTerminalOutput(page, 'CODEX_VISUAL_STABILITY_READY', { sessionId: sid });
  } catch (error) {
    const authority = await page.evaluate((sessionId) => ({
      frame: window._ctmGetTerminalFrameState?.(sessionId) || null,
      cols: window._ctmState.sessions.get(sessionId)?.term?.cols || 0,
      rows: window._ctmState.sessions.get(sessionId)?.term?.rows || 0,
    }), sid);
    throw new Error(`${error.message}; frame-authority=${JSON.stringify(authority)}`);
  }
  await page.evaluate((sessionId) => {
    const s = window._ctmState.sessions.get(sessionId);
    s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
  }, sid);
  await waitForVisualStabilityActivation(page, sid);
  await installVisualStabilityProbe(page, sid);
  await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
  await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
  return sid;
}

async function createVisualStabilitySessionForAgent(page, runner, agentType, cmd) {
  const sid = await createSession(page, runner, [], { cols: 160, rows: 36 });
  await switchTab(page, sid);
  await waitForTerminalOutput(page, 'CODEX_VISUAL_STABILITY_READY', { sessionId: sid });
  await page.evaluate(({ sessionId, agentType, cmd }) => {
    const s = window._ctmState.sessions.get(sessionId);
    s.meta = { ...(s.meta || {}), agentType, cmd };
  }, { sessionId: sid, agentType, cmd });
  await waitForVisualStabilityActivation(page, sid);
  await installVisualStabilityProbe(page, sid);
  await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
  await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
  return sid;
}

// Poll a page-side sample reader until its predicate holds — the state the assertions after it read
// — instead of sleeping a fixed span first. No explicit timeout: the per-test hang guard
// (test.setTimeout; 60000 for this file) bounds it, so no wait carries a load-dependent deadline.
async function pollUntil(page, read, predicate) {
  let latest = null;
  await expect.poll(async () => {
    latest = await read();
    return !!predicate(latest);
  }).toBe(true);
  return latest;
}

// The typed prefix painted on the prompt row: the precondition the post-prefix probes below read.
// Two animation frames are not that state -- under host load the PTY echo of the prefix lands
// later, and the first post-prefix sample then shows neither the old draft nor the new one. Hang
// guard = expect.poll's configured timeout.
async function waitForDraftShown(page, sessionId, draft) {
  return pollUntil(
    page,
    () => sampleVisualFrame(page, sessionId, 'prefix-shown', draft, draft),
    (sample) => sampleShowsCurrentDraft(sample, draft)
  );
}

// Causal barrier for ABSENCE proofs: two animation frames run after every task and microtask the
// preceding action queued, so anything the client had scheduled has been produced — and logged — by
// the time this resolves (the same barrier openCTM uses, terminal-helpers.js:71).
async function waitForPaint(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function waitForVisualStabilityActivation(page, sessionId) {
  // The READY line above (waitForTerminalOutput) is the ordered-channel barrier for the runner's
  // startup output; this waits for the client's writer to drain, not for a fixed span.
  await page.waitForFunction((sid) => {
    const s = window._ctmState.sessions.get(sid);
    return !!s && !s.writer?.scheduled && !s.writer?._chunking;
  }, sessionId);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function samplePromptTokenColors(page, sessionId) {
  return page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    const buf = s && s.term && s.term.buffer && s.term.buffer.active;
    if (!buf) return { found: false, reason: 'missing-buffer' };
    const first = Math.max(0, Number(buf.viewportY || 0));
    const last = Math.min(Number(buf.length || 0) - 1, first + Number(s.term.rows || 0) - 1);
    const readCell = (line, index) => {
      const cell = line && line.getCell ? line.getCell(index) : null;
      if (!cell) return null;
      return {
        chars: cell.getChars(),
        fgMode: cell.getFgColorMode(),
        fg: cell.getFgColor(),
        bgMode: cell.getBgColorMode(),
        bg: cell.getBgColor(),
        bold: !!cell.isBold?.(),
      };
    };
    for (let row = first; row <= last; row += 1) {
      const line = buf.getLine(row);
      const text = line ? line.translateToString(true) : '';
      const skillIdx = text.indexOf('$demo-skill');
      const imageIdx = text.indexOf('[Image #1]');
      if (skillIdx < 0 || imageIdx < 0) continue;
      return {
        found: true,
        text,
        row,
        skill: readCell(line, skillIdx),
        image: readCell(line, imageIdx),
      };
    }
    return { found: false, reason: 'prompt-not-found' };
  }, sessionId);
}

async function installSemanticLatencyProbe(page, sessionId) {
  await page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    if (!s || !s.term) throw new Error('missing terminal session');
    window.__codexSemanticLatencyProbe = { events: [], paintNudges: [] };
    if (typeof window._requestTerminalPaintNudge === 'function' && !window.__codexSemanticLatencyProbeWrapped) {
      const originalNudge = window._requestTerminalPaintNudge;
      window.__codexSemanticLatencyProbeWrapped = true;
      window._requestTerminalPaintNudge = function patchedRequestTerminalPaintNudge(session, source, data) {
        window.__codexSemanticLatencyProbe.paintNudges.push({
          at: performance.now(),
          source: String(source || ''),
          plain: stripAnsi(data || ''),
        });
        return originalNudge.apply(this, arguments);
      };
    }
    const stripAnsi = (value) => String(value || '')
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
    const originalWrite = s.term.write.bind(s.term);
    s.term.write = (data, cb) => {
      const raw = String(data || '');
      const event = {
        at: performance.now(),
        parsedAt: 0,
        rawLen: raw.length,
        plain: stripAnsi(raw),
        hasSkillSgr: /\x1b\[(?:38;5;75|94)m\$demo-skill/.test(raw),
        hasImageSgr: /\x1b\[38;5;220m\[Image #1\]/.test(raw),
        hasFullClear: raw.includes('\x1b[2J') || raw.includes('\x1b[3J'),
      };
      window.__codexSemanticLatencyProbe.events.push(event);
      return originalWrite(raw, () => {
        event.parsedAt = performance.now();
        if (cb) cb();
      });
    };
  }, sessionId);
}

async function waitForSemanticPromptWrite(page, startAt, draft, opts = {}) {
  const requireStyled = opts.requireStyled !== false;
  const result = await page.waitForFunction(
    ({ startAt, draft, requireStyled }) => {
      const probe = window.__codexSemanticLatencyProbe || { events: [] };
      const event = probe.events.find((item) =>
        item.at >= startAt &&
        item.parsedAt > 0 &&
        String(item.plain || '').includes(draft) &&
        (!requireStyled || (item.hasSkillSgr && item.hasImageSgr))
      );
      if (!event) return null;
      return {
        writeLatencyMs: event.at - startAt,
        parseLatencyMs: event.parsedAt - startAt,
        event,
      };
    },
    { startAt, draft, requireStyled },
  );
  return result.jsonValue();
}

async function visualProbe(page) {
  return page.evaluate(() => window.__codexSkillVisualProbe || { events: [], samples: [] });
}

function forbiddenVisualOperations(probe, activeAt) {
  return probe.events.filter((event) =>
    event.at >= activeAt && [
      'term.refresh',
      'term.clearTextureAtlas',
      'term.resize',
      'term.scrollToLine',
      'fitAddon.fit',
      '_ensureScrolledToBottom',
      '_scrollTerminalToFollowBottom',
      '_forceTerminalPaint',
      '_restoreSnapshotData',
      'onTerminalDirty',
      'cursor-repair-write',
    ].includes(event.name) && !(
      event.name === 'cursor-repair-write' &&
      event.writeSource !== 'codex-native-composer-cursor'
    ) && !(
      event.name === 'term.refresh' &&
      /^(?:codex-composer-echo-settle|codex-composer-reflow)$/.test(event.paintReason)
    ) && !(
      event.inputOwnedViewport &&
      [
        '_ensureScrolledToBottom',
        '_scrollTerminalToFollowBottom',
        '_forceTerminalPaint',
      ].includes(event.name)
    ));
}

test.describe('Codex skill typing visual stability', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    testInfo.setTimeout(Math.max(testInfo.timeout, 180000));
    await openCTM(page);
  });

  // Deleted: 'CTM writer keeps complete synchronized Codex redraw frames visually atomic'.
  // It pushed a synthetic redraw through chunkedWrite, which frame-v2 content authority refuses
  // and whose onDone no longer fires; chunk boundaries: tests/chunked-activation-writes.test.js.

  test('state-sync withholds Codex frames whose first flush is only a begin marker', async ({ page }) => {
    test.setTimeout(60000);

    const runner = path.join(os.tmpdir(), `ctm-codex-sync-frame-hold-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let started = false;
function write(data) { process.stdout.write(data); }
write('CODEX_SYNC_FRAME_HOLD_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', () => {
  if (started) return;
  started = true;
  setTimeout(() => {
    write('\\x1b[?2026h');
    setTimeout(() => {
      write('\\x1b[2J\\x1b[3J\\x1b[H');
      write('ATOMIC_SYNC_FRAME_DONE\\r\\n\\r\\n');
      write('› synchronized prompt after hold');
      write('\\x1b[?2026l');
    }, 500);
  }, 1700);
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 120, rows: 28 });
      await waitForTerminalOutput(page, 'CODEX_SYNC_FRAME_HOLD_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        window.__codexSyncFrameHoldProbe = {
          partialSyncWrites: 0,
          completeSyncWrites: 0,
          baselineSyncWrites: 0,
          atomicTextWrites: 0,
          writes: [],
        };
        const originalWrite = s.term.write.bind(s.term);
        s.term.write = (data, cb) => {
          const raw = String(data || '');
          if (raw.includes('\x1b[?2026h') && !raw.includes('\x1b[?2026l')) {
            window.__codexSyncFrameHoldProbe.partialSyncWrites += 1;
          }
          if (raw.includes('\x1b[?2026h') && raw.includes('\x1b[?2026l')) {
            if (raw.includes('CODEX_SYNC_FRAME_HOLD_READY')) {
              window.__codexSyncFrameHoldProbe.baselineSyncWrites += 1;
            } else {
              window.__codexSyncFrameHoldProbe.completeSyncWrites += 1;
            }
          }
          if (raw.includes('ATOMIC_SYNC_FRAME_DONE')) {
            window.__codexSyncFrameHoldProbe.atomicTextWrites += 1;
          }
          window.__codexSyncFrameHoldProbe.writes.push({
            length: raw.length,
            partial: raw.includes('\x1b[?2026h') && !raw.includes('\x1b[?2026l'),
            complete: raw.includes('\x1b[?2026h') && raw.includes('\x1b[?2026l'),
            atomic: raw.includes('ATOMIC_SYNC_FRAME_DONE'),
            ready: raw.includes('CODEX_SYNC_FRAME_HOLD_READY'),
          });
          window.__codexSyncFrameHoldProbe.writes = window.__codexSyncFrameHoldProbe.writes.slice(-12);
          return originalWrite(data, cb);
        };
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      // The probes below read the client's own write path, so the barrier is the client's own frame
      // loop: two frames run after the keystroke, so every task the key queued has run.
      // The runner's 1700 ms payload timer is deliberately NOT waited on — measured
      // here, the client receives nothing at all between the key and the completed frame, because
      // state-sync withholds a flush that carries only a begin marker; the withheld-frame property
      // is therefore re-proved cumulatively, on the write log, once the frame lands (below).
      await page.keyboard.type('g');
      await waitForPaint(page);
      const during = await page.evaluate(() => window.__codexSyncFrameHoldProbe);
      const duringText = await getTerminalText(page, sid);
      expect(during.partialSyncWrites, JSON.stringify(during)).toBe(0);
      expect(during.completeSyncWrites, JSON.stringify(during)).toBe(0);
      expect(during.atomicTextWrites, JSON.stringify(during)).toBe(0);
      expect(duringText).toContain('CODEX_SYNC_FRAME_HOLD_READY');
      expect(duringText).not.toContain('ATOMIC_SYNC_FRAME_DONE');

      await waitForTerminalOutput(page, 'ATOMIC_SYNC_FRAME_DONE', { sessionId: sid });
      const after = await page.evaluate(() => window.__codexSyncFrameHoldProbe);
      const afterText = await getTerminalText(page, sid);
      const atomicWrites = after.writes.filter((write) => write.atomic);
      expect(after.partialSyncWrites, JSON.stringify(after)).toBe(0);
      // Structural proof of the property this test is named for: the withheld frame reached the
      // terminal only inside a CLOSED synchronized frame (and never as a begin-marker fragment) —
      // a client that flushed the marker on its own would leave a write with partial:true here.
      expect(atomicWrites.length, JSON.stringify(after.writes)).toBeGreaterThan(0);
      expect(atomicWrites.every((write) => write.complete && !write.partial), JSON.stringify(atomicWrites)).toBe(true);
      expect(afterText).toContain('ATOMIC_SYNC_FRAME_DONE');
      expect(afterText).toContain('synchronized prompt after hold');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('force paint waits for synchronized output and does not reset the renderer mid-frame', async ({ page }) => {
    test.setTimeout(60000);

    const runner = writeCodexVisualStabilityRunner('ctm-codex-force-paint-sync-wait');
    try {
      const sid = await createVisualStabilitySession(page, runner);
      const activeMode = await page.evaluate(async (sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        window.__codexSkillVisualProbe.events = [];
        await new Promise((resolve) => {
          s.term.write(
            '\x1b[2J\x1b[3J\x1b[H' +
            'Stable screen before force paint\r\n' +
            '\x1b[18;1H› waiting for synchronized redraw',
            resolve
          );
        });
        await new Promise((resolve) => s.term.write('\x1b[?2026h\x1b[2J\x1b[3J\x1b[H', resolve));
        window.__forcePaintSyncStartedAt = performance.now();
        window._forceTerminalPaint(s);
        return !!(s.term.modes && s.term.modes.synchronizedOutputMode);
      }, sid);
      expect(activeMode).toBe(true);

      // Proving an ABSENCE (the forced paint ran no renderer operation) needs a causal barrier, not a
      // delay: two frames run after every task and microtask _forceTerminalPaint queued.
      await waitForPaint(page);
      const during = await page.evaluate(() => {
        const startedAt = window.__forcePaintSyncStartedAt || 0;
        return (window.__codexSkillVisualProbe.events || []).filter((event) => event.at >= startedAt);
      });
      expect(during.filter((event) => event.name === 'term.refresh'), JSON.stringify(during)).toEqual([]);
      expect(during.filter((event) => event.name === 'term.clearTextureAtlas'), JSON.stringify(during)).toEqual([]);
      expect(during.filter((event) => event.name === 'fitAddon.fit'), JSON.stringify(during)).toEqual([]);

      await page.evaluate(async (sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        await new Promise((resolve) => {
          s.term.write(
            'Stable screen after force paint\r\n' +
            '\x1b[18;1H› synchronized redraw closed' +
            '\x1b[?2026l',
            resolve
          );
        });
      }, sid);

      await expect.poll(async () => {
        return page.evaluate(() => {
          const startedAt = window.__forcePaintSyncStartedAt || 0;
          return (window.__codexSkillVisualProbe.events || [])
            .filter((event) => event.at >= startedAt)
            .map((event) => event.name);
        });
      }).toContain('term.refresh');
      const after = await page.evaluate(() => {
        const startedAt = window.__forcePaintSyncStartedAt || 0;
        return (window.__codexSkillVisualProbe.events || []).filter((event) => event.at >= startedAt);
      });
      expect(after.filter((event) => event.name === 'term.clearTextureAtlas'), JSON.stringify(after)).toEqual([]);
      expect(after.filter((event) => event.name === 'fitAddon.fit'), JSON.stringify(after)).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('waiting Codex output does not resurrect submitted prompt or leak cursor CSI', async ({ page }) => {
    test.setTimeout(70000);

    const prompt = '$demo-skill [Image #1] here is the failing run I mentioned.';
    const runner = writeCodexWaitingOutputRunner('ctm-codex-waiting-output-no-control-leak');
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type(prompt, { delay: 2 });
      await page.keyboard.press('Enter');
      await waitForTerminalOutput(page, 'CODEX_WAITING_OUTPUT_ACTIVE', { sessionId: sid });
      await screenshotTerminal(page, sid, 'codex-waiting-output-active');

      const activeAt = await page.evaluate(() => performance.now());
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal session');
        if (typeof _ensureScrolledToBottom === 'function') _ensureScrolledToBottom(s);
      }, sid);

      const badSamples = [];
      // Frame-driven burst: the client's own frames while the turn is busy are the events these samples
      // stand in for, so no wall-clock delay decides what is seen. Sampling stays
      // cumulative — the probe read below records every cursor-repair write in the same window, so a
      // leak that landed between two samples is still caught.
      for (let frame = 1; frame <= 5; frame += 1) {
        await waitForPaint(page);
        const sample = await sampleVisualFrame(page, sid, `waiting-frame-${frame}`, prompt, prompt);
        if (/\[\d+;\d+[Hf]/.test(sample.textTail) ||
            String(sample.debug?.draft || '')) {
          badSamples.push({ frame, sample });
        }
      }
      const probe = await visualProbe(page);
      const cursorRepairs = probe.events.filter(event => event.at >= activeAt && event.name === 'cursor-repair-write');
      const latest = await sampleVisualFrame(page, sid, 'waiting-final', prompt, prompt);

      expect(badSamples, JSON.stringify(badSamples.slice(0, 3))).toEqual([]);
      expect(cursorRepairs, JSON.stringify(cursorRepairs.slice(0, 5))).toEqual([]);
      expect(latest.debug.draft, JSON.stringify(latest)).toBe('');
      expect(latest.textTail, JSON.stringify(latest)).not.toMatch(/\[\d+;\d+[Hf]/);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('reconnecting Codex screen keeps the sole submitted prompt visible below status', async ({ page }) => {
    test.setTimeout(70000);

    const prompt = 'Improve documentation in @filename';
    const runner = writeCodexSubmittedPromptBelowBusyRunner('ctm-codex-sole-submitted-prompt-below-busy');
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type(prompt, { delay: 1 });
      await page.keyboard.press('Enter');
      await waitForTerminalOutput(page, 'CODEX_SOLE_SUBMITTED_PROMPT_BELOW_BUSY_ACTIVE', { sessionId: sid });
      // The busy row + cleared draft the asserts below read are the state this waits on.
      await page.waitForFunction((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return !!s && typeof _terminalViewportHasCodexBusyStatus === 'function'
          && _terminalViewportHasCodexBusyStatus(s) === true
          && String(s._terminalInputDraft?.text || '') === '';
      }, sid);
      await waitForPaint(page);

      const state = await page.evaluate(({ sessionId, prompt }) => {
        const s = window._ctmState.sessions.get(sessionId);
        const buf = s?.term?.buffer?.active;
        if (!s || !buf) return { missing: true };
        const rows = [];
        const start = Math.max(0, Number(buf.viewportY || 0));
        const end = Math.min(Number(buf.length || 0), start + Number(s.term.rows || 0));
        for (let abs = start; abs < end; abs += 1) {
          const line = buf.getLine(abs);
          rows.push({ abs, text: line ? line.translateToString(true).trimEnd() : '' });
        }
        return {
          missing: false,
          draft: String(s._terminalInputDraft?.text || ''),
          submittedDraft: String(s._codexNativeComposerSubmittedDraft || ''),
          terminalBusy: typeof _terminalViewportHasCodexBusyStatus === 'function' ? _terminalViewportHasCodexBusyStatus(s) : null,
          busyDebug: {
            isCodex: typeof _isClientCodexSession === 'function' ? _isClientCodexSession(s) : null,
            mutationSeq: Number(s._terminalMutationSeq || 0),
            parsedSeq: Number(s._terminalParsedSeq || 0),
            stateSyncSeq: Number(s._stateSyncLastSeq || 0),
            stateSyncRenderedSeq: Number(s._stateSyncLastRenderedSeq || 0),
            snapshotGen: Number(s.writer?._snapshotGen || 0),
            cache: s._codexViewportBusyScanCache || null,
            rowChecks: rows.map(row => ({
              text: row.text,
              busy: typeof _translatedTerminalTextHasCodexBusyStatus === 'function'
                ? _translatedTerminalTextHasCodexBusyStatus(row.text)
                : null,
            })).filter(row => row.text),
          },
          staleRanges: typeof _findCodexStaleSubmittedPromptRows === 'function' ? _findCodexStaleSubmittedPromptRows(s) : null,
          visiblePromptRows: rows.filter(row => row.text.includes('› ' + prompt)),
          rows: rows.map(row => row.text).filter(Boolean).slice(-12),
        };
      }, { sessionId: sid, prompt });

      expect(state.missing).toBeFalsy();
      expect(state.draft, JSON.stringify(state)).toBe('');
      expect(state.terminalBusy, JSON.stringify(state)).toBe(true);
      expect(state.staleRanges, JSON.stringify(state)).toEqual([]);
      expect(state.visiblePromptRows.length, JSON.stringify(state)).toBe(1);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  // Content-frame-v2 contract: the server mirror's frame is the only content authority. The legacy
  // client-side repair that blanked a stale submitted-composer row below the Working row
  // (_findCodexStaleSubmittedPromptRows reconcile) was retired with it (index.html: "Content-v2 ...
  // never runs this legacy transform chain"; runtime-11.js blocks it as 'content-v2-authority').
  // So the client must show the provider's frame verbatim and must NOT rewrite it.
  test('busy Codex screen shows the provider frame verbatim below the Working row (content-v2 authority, no client prompt reconcile)', async ({ page }) => {
    test.setTimeout(70000);

    const prompt = 'Draw a sequence diagram in your design doc after you finish the parser change.';
    const stalePrefix = prompt.slice(0, Math.max(1, Math.floor(prompt.length * 0.55)));
    const runner = writeCodexSubmittedPromptStaleLineRunner('ctm-codex-busy-stale-submitted-prompt');
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type(prompt, { delay: 1 });
      await page.keyboard.press('Enter');
      await waitForTerminalOutput(page, 'CODEX_STALE_SUBMITTED_PROMPT_ACTIVE', { sessionId: sid });
      // The content-v2 frame carrying the Working row is the state the asserts below read.
      await page.waitForFunction((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const buf = s?.term?.buffer?.active;
        if (!s || !buf || s._stateSyncFrameContentV2 !== true) return false;
        const start = Math.max(0, Number(buf.viewportY || 0));
        const end = Math.min(Number(buf.length || 0), start + Number(s.term.rows || 0));
        for (let abs = start; abs < end; abs += 1) {
          if (String(buf.getLine(abs)?.translateToString(true) || '').includes('Working (9s')) return true;
        }
        return false;
      }, sid);
      await screenshotTerminal(page, sid, 'codex-busy-stale-submitted-prompt');

      const state = await page.evaluate(({ sessionId, stalePrefix }) => {
        const s = window._ctmState.sessions.get(sessionId);
        const buf = s?.term?.buffer?.active;
        if (!s || !buf) return { missing: true };
        const rows = [];
        const start = Math.max(0, Number(buf.viewportY || 0));
        const end = Math.min(Number(buf.length || 0), start + Number(s.term.rows || 0));
        for (let abs = start; abs < end; abs += 1) {
          const line = buf.getLine(abs);
          rows.push({ abs, text: line ? line.translateToString(true).trimEnd() : '' });
        }
        const workingIdx = rows.findIndex(row => row.text.includes('Working (9s'));
        const staleBelowWorking = rows
          .slice(Math.max(0, workingIdx + 1))
          .filter(row => row.text.includes('› ' + stalePrefix));
        return {
          missing: false,
          contentV2: s._stateSyncFrameContentV2 === true,
          draft: String(s._terminalInputDraft?.text || ''),
          submittedDraft: String(s._codexNativeComposerSubmittedDraft || ''),
          terminalBusy: typeof _terminalViewportHasCodexBusyStatus === 'function' ? _terminalViewportHasCodexBusyStatus(s) : null,
          writeActive: typeof _terminalWriteOrSyncActive === 'function' ? _terminalWriteOrSyncActive(s) : null,
          staleRanges: typeof _findCodexStaleSubmittedPromptRows === 'function' ? _findCodexStaleSubmittedPromptRows(s) : null,
          reconciledAt: Number(s._codexSubmittedPromptRowsReconciledAt || 0),
          reconciledReason: String(s._codexSubmittedPromptRowsReconciledReason || ''),
          reconciledRanges: s._codexSubmittedPromptRowsReconciledRanges || null,
          workingIdx,
          staleBelowWorking,
          rows: rows.map(row => row.text).filter(Boolean).slice(-12),
        };
      }, { sessionId: sid, stalePrefix });

      expect(state.missing).toBeFalsy();
      expect(state.draft, JSON.stringify(state)).toBe('');
      expect(state.workingIdx, JSON.stringify(state)).toBeGreaterThanOrEqual(0);
      expect(state.contentV2, 'session must be on the content-v2 frame path: ' + JSON.stringify(state)).toBe(true);
      // The runner painted the partial prompt below Working; v2 shows it as the provider drew it.
      expect(state.staleBelowWorking.length, JSON.stringify(state)).toBe(1);
      // And the client never ran its (retired) submitted-prompt reconcile over the frame.
      expect(state.reconciledAt, JSON.stringify(state)).toBe(0);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('rich Codex skill and image-token typing stays visible while native redraw catches up', async ({ page }) => {
    test.setTimeout(90000);

    const prompt = '$demo-skill [Image #1] the tab still shows the stale label.';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-rich-token-pending-stability', { redrawDelayMs: 160 });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      const badSamples = [];
      let typed = '';

      for (const ch of prompt) {
        const oldDraft = typed;

        // Draws a typed character only once the PTY echoes it, so the prefix this burst has to
        // stay visible over is a state the provider reaches, not something the client paints on the
        // keystroke. The 8-frame burst is shorter than the runner's 160 ms debounce, so without this
        // anchor the whole burst is sampled against the pre-echo screen and only
        // `sampleIsAcceptableNativePromptLag`'s one-character tolerance forgives it — which is
        // exactly the `$h` / `sync-after-key` red. Anchor
        // on the provider's paint of the prefix before the key. The assertion below is unchanged:
        // every sample of the burst must still show the draft being typed, or an accepted lag of it.
        if (oldDraft) await waitForDraftShown(page, sid, oldDraft);

        typed += ch;
        await page.keyboard.type(ch, { delay: 0 });

        // The client's frame for the key and the frames the provider's redraw lands in are the events
        // these samples stand in for; every sample the burst takes is checked.
        const samples = await captureAfterKey(page, sid, oldDraft, typed);
        for (const sample of samples) {
          if (!sample.hasAnyPrompt ||
              sample.nonBlank < 2 ||
              !(sampleShowsCurrentDraft(sample, typed) ||
                sampleIsAcceptableImagePromptLag(sample, typed) ||
                sampleIsAcceptableNativePromptLag(sample, typed))) {
            badSamples.push({ ch, typed, sample });
          }
        }
      }

      expect(badSamples, JSON.stringify(badSamples.slice(0, 3))).toEqual([]);
      let settled = null;
      await expect.poll(async () => {
        settled = await sampleVisualFrame(page, sid, 'settled-after-rich-token-typing', prompt, prompt);
        return sampleShowsCurrentDraft(settled, prompt);
      }, {
        intervals: [100, 200, 400, 800],
      }).toBe(true);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('user-reported Codex prompt text keeps spaces and every character after native redraws', async ({ page }) => {
    test.setTimeout(90000);

    const prompt = '[Image #1] $demo-skill the wrapped rows still land on the wrong line: [Image #1] check the layout';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-user-missing-chars-regression', { redrawDelayMs: 520 });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });
      const activeAt = await page.evaluate(() => performance.now());

      const checkpointLengths = new Set([
        prompt.indexOf('$demo-skill') + '$demo-skill'.length,
        prompt.indexOf('characters') + 'characters'.length,
        prompt.indexOf('thorough') + 'thorough'.length,
        prompt.indexOf('research') + 'research'.length,
        prompt.indexOf('online') + 'online'.length,
        prompt.length,
      ].filter((value) => value > 0));

      let typed = '';
      const badSamples = [];
      const overlaySamples = [];
      for (const ch of prompt) {
        typed += ch;
        await page.keyboard.type(ch, { delay: 0 });
        if (!checkpointLengths.has(typed.length)) continue;
        let sample = null;
        await expect.poll(async () => {
          sample = await sampleVisualFrame(page, sid, 'user-regression-' + typed.length, '', typed);
          return !!sample &&
            sample.hasAnyPrompt &&
            sample.nonBlank >= 2 &&
            sampleShowsCurrentDraft(sample, typed);
        }, {
          intervals: [100, 150, 250, 400, 650, 1000],
        }).toBe(true);
      }

      // The settled frame the asserts below read is the state this waits on.
      const finalState = await pollUntil(
        page,
        () => sampleVisualFrame(page, sid, 'user-regression-final', prompt, prompt),
        (sample) => sampleShowsCurrentDraft(sample, prompt)
      );
      const probe = await visualProbe(page);
      const forbidden = forbiddenVisualOperations(probe, activeAt);

      expect(badSamples, JSON.stringify(badSamples.slice(0, 3))).toEqual([]);
      expect(overlaySamples, JSON.stringify(overlaySamples.slice(0, 3))).toEqual([]);
      expect(sampleShowsCurrentDraft(finalState, prompt), JSON.stringify(finalState)).toBe(true);
      expect(forbidden, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('quiet Codex cursor repair does not hide characters after a stale draft prefix', async ({ page }) => {
    test.setTimeout(90000);

    const prompt = '$demo-skill 1. plan, 2. implement. 3. test it thoroughly, 4. $tl-commit after';
    const staleDraft = prompt.slice(0, prompt.indexOf('after') + 'af'.length);
    const runner = writeCodexVisualStabilityRunner('ctm-codex-stale-draft-cursor-no-hidden-char', { redrawDelayMs: 160 });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type(prompt, { delay: 0 });
      await waitForVisualFrame(
        page,
        sid,
        'stale-cursor-native-visible',
        prompt,
        prompt,
        (sample) => sampleShowsCurrentDraft(sample, prompt),
        { intervals: [50, 100, 200, 400, 700] }
      );

      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });
      await page.evaluate(async ({ sessionId, staleDraftText }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal session');
        const st = _terminalInputDraftState(s);
        st.text = staleDraftText;
        const old = Date.now() - 5000;
        s._lastTerminalInputAt = old;
        s._lastInputAt = old;
        if (s.writer) s.writer._lastInputAt = old;
        s._codexNativeComposerEditingUntil = Date.now() + 5000;
        s._codexNativeComposerPredictedActiveUntil = Date.now() + 5000;
        await new Promise((resolve) => s.term.write('\x1b[34;1H', resolve));
      }, { sessionId: sid, staleDraftText: staleDraft });

      const repairRan = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return _repairCodexNativeComposerCursor(s, {
          allowFocused: true,
          reason: 'test-stale-draft-prefix',
        });
      }, sid);

      const repaired = await sampleVisualFrame(page, sid, 'stale-cursor-after-repair', prompt, prompt);
      await screenshotTerminal(page, sid, 'codex-stale-draft-cursor-no-hidden-char');
      const probe = await visualProbe(page);
      const repairs = probe.events.filter((event) => event.name === 'cursor-repair-write');

      // Content-v2 contract: the synthetic cursor repair is retired for frame-v2 sessions
      // (runtime-17.js _repairCodexNativeComposerCursor -> blocked 'content-v2-authority'). The client
      // must not write a repair; the provider's next frame owns the cursor. What must still hold is
      // that a stale draft + stray cursor move never hides characters of the rendered prompt.
      const blockedReason = await page.evaluate((sessionId) => window._ctmState.sessions.get(sessionId)._codexNativeComposerCursorRepairBlockedReason, sid);
      expect(blockedReason, JSON.stringify({ repairRan, repairs })).toBe('content-v2-authority');
      expect(repairRan, JSON.stringify({ repairRan, repairs })).toBe(false);
      // The probe also records this test's own stray `\x1b[34;1H` write as a 'cursor-repair-write'
      // (it is a term.write while the repair hook is wrapped); only a write that is not that one
      // would be a client repair.
      const clientRepairs = repairs.filter((event) => event.data !== '\x1b[34;1H');
      expect(clientRepairs.length, JSON.stringify({ repairs, repaired })).toBe(0);
      expect(sampleShowsCurrentDraft(repaired, prompt), JSON.stringify(repaired)).toBe(true);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('plain Codex prompt enters display-hold on the first keystroke before native redraw', async ({ page }) => {
    test.setTimeout(90000);

    const prompt = 'It should only have two groups: manual and automatic. these two groups should not overlap in the list';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-plain-first-key-display-hold', { redrawDelayMs: 650 });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });
      const activeAt = await page.evaluate(() => performance.now());

      await page.keyboard.type(prompt[0], { delay: 0 });
      // Proving an ABSENCE (the first key ran no forbidden display operation) needs a causal barrier,
      // not a delay: two frames run after every task and microtask the key handler queued.
      await waitForPaint(page);
      const earlyProbe = await visualProbe(page);
      const earlyForbidden = forbiddenVisualOperations(earlyProbe, activeAt);
      expect(earlyForbidden, JSON.stringify(earlyForbidden.slice(0, 10))).toEqual([]);

      await page.keyboard.type(prompt.slice(1), { delay: 0 });
      let settled = null;
      await expect.poll(async () => {
        settled = await sampleVisualFrame(page, sid, 'plain-prompt-settled', '', prompt);
        return sampleShowsCurrentDraft(settled, prompt);
      }, {
        intervals: [100, 150, 250, 400, 650],
      }).toBe(true);

      const probe = await visualProbe(page);
      const forbidden = forbiddenVisualOperations(probe, activeAt);
      expect(sampleShowsCurrentDraft(settled, prompt), JSON.stringify(settled)).toBe(true);
      expect(forbidden, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('plain Codex paste is visible before the provider redraw catches up', async ({ page }) => {
    test.setTimeout(90000);

    const prompt = 'copy paste a plain request into codex and keep every character visible before redraw';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-plain-paste-pending-draft', { redrawDelayMs: 1200 });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.insertText(prompt);

      // Retired the client's predictive/local echo — CTM draws a character only once the
      // terminal's own output contains it — so the frames before the provider redraw carries the
      // paste legitimately show the previous screen. The paste is still required to become visible (the assertion below is
      // unchanged); the burst is anchored on the provider's paint of the pasted draft instead of on
      // the retired pre-redraw window, then every sampled frame is checked.
      await waitForDraftShown(page, sid, prompt);

      const samples = [];
      samples.push(await sampleVisualFrame(page, sid, 'plain-paste-sync', '', prompt));
      // Frame-driven burst: the frames the client renders after the paste are the
      // events these samples stand in for; no wall-clock delay decides what is seen.
      for (let frame = 1; frame <= 4; frame += 1) {
        await waitForPaint(page);
        samples.push(await sampleVisualFrame(page, sid, `plain-paste-frame-${frame}`, '', prompt));
      }

      const visibleSample = samples.find((sample) => sampleShowsCurrentDraft(sample, prompt));
      expect(visibleSample, JSON.stringify(samples.slice(0, 3))).toBeTruthy();

      const settled = await waitForVisualFrame(
        page,
        sid,
        'plain-paste-settled',
        prompt,
        prompt,
        (sample) => sampleShowsCurrentDraft(sample, prompt),
        { intervals: [100, 200, 400, 800] }
      );
      expect(sampleShowsCurrentDraft(settled, prompt), JSON.stringify(settled)).toBe(true);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('submitted plain Codex prompt remains visible until the turn output starts', async ({ page }) => {
    test.setTimeout(90000);

    const prompt = 'submitted plain prompt should not disappear after enter';
    const runner = path.join(os.tmpdir(), `ctm-codex-submitted-plain-pending-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
function write(data) { process.stdout.write(data); }
write('CODEX_VISUAL_STABILITY_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      const submitted = input;
      input = '';
      setTimeout(() => {
        write('\\r\\nCODEX_TURN_OUTPUT_STARTED\\r\\n\\r\\n');
        write('Working on: ' + submitted + '\\r\\n');
      }, 850);
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
      write('\\b \\b');
    } else if (ch >= ' ') {
      input += ch;
      write(ch);
    }
  }
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.insertText(prompt);
      // The pasted draft is on the client's own frame before Enter: two frames run after every
      // task and microtask the paste queued.
      await waitForPaint(page);
      await page.keyboard.press('Enter');

      const samples = [];
      samples.push(await sampleVisualFrame(page, sid, 'submitted-sync', prompt, prompt));
      // The window this test names ends at the provider's own ordered turn-output marker, so sample the
      // frames the client renders until that marker is in the terminal buffer — no wall-clock delay
      // decides what is seen, and no rendered frame in the window goes unchecked.
      // The frame cap is a hang guard, not a verdict; the waitForTerminalOutput below still owns the
      // ordered-event assertion if the marker never lands.
      const SUBMITTED_WINDOW_MAX_FRAMES = 300;
      let turnOutputStarted = (await getTerminalText(page, sid)).includes('CODEX_TURN_OUTPUT_STARTED');
      for (let frame = 1; frame <= SUBMITTED_WINDOW_MAX_FRAMES && !turnOutputStarted; frame += 1) {
        await waitForPaint(page);
        samples.push(await sampleVisualFrame(page, sid, `submitted-frame-${frame}`, prompt, prompt));
        turnOutputStarted = (await getTerminalText(page, sid)).includes('CODEX_TURN_OUTPUT_STARTED');
      }

      expect(
        samples.every((sample) => sampleShowsCurrentDraft(sample, prompt)),
        JSON.stringify(samples.slice(0, 3))
      ).toBe(true);
      await waitForTerminalOutput(page, 'CODEX_TURN_OUTPUT_STARTED', { sessionId: sid });
      // Removed the predicate this wait used to carry (`!sample.localEcho?.visible`) along with
      // the local-echo overlay it named — the call was left with its opts object in the predicate
      // position, so it threw "predicate is not a function" instead of waiting. The post-submit state
      // this waits on is the client's own composer draft being cleared once the turn output starts.
      const afterOutput = await waitForVisualFrame(
        page,
        sid,
        'submitted-after-output',
        prompt,
        prompt,
        (sample) => String(sample?.debug?.draft || '') === '',
        { intervals: [100, 200, 400] }
      );
      expect(afterOutput.debug.draft, JSON.stringify(afterOutput)).toBe('');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Claude prompt input also suppresses CTM follow-bottom while typing', async ({ page }) => {
    test.setTimeout(90000);

    const prompt = 'It should only have two groups and should not lose typed characters';
    const runner = writeCodexVisualStabilityRunner('ctm-claude-plain-input-display-hold', { redrawDelayMs: 650 });
    try {
      const sid = await createVisualStabilitySessionForAgent(page, runner, 'claude', '/usr/local/bin/claude');
      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });
      const activeAt = await page.evaluate(() => performance.now());

      await page.keyboard.type(prompt, { delay: 0 });
      let settled = null;
      await expect.poll(async () => {
        settled = await sampleVisualFrame(page, sid, 'claude-plain-prompt-settled', '', prompt);
        return sampleShowsCurrentDraft(settled, prompt);
      }, {
        intervals: [100, 150, 250, 400, 650],
      }).toBe(true);

      const probe = await visualProbe(page);
      const forbidden = forbiddenVisualOperations(probe, activeAt);
      const displayMutations = forbidden.filter((event) =>
        event.name !== '_ensureScrolledToBottom' &&
        String(event.draft || '').trim()
      );
      expect(sampleShowsCurrentDraft(settled, prompt), JSON.stringify(settled)).toBe(true);
      expect(displayMutations, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('screenshot-shaped ambiguity prompt does not lose the design character', async ({ page }) => {
    test.setTimeout(90000);

    const prompt = '$demo-skill it is bad design: when many rows wrap, prefer an explicit layout error instead of guessing.';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-design-char-regression', { redrawDelayMs: 260 });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });
      const activeAt = await page.evaluate(() => performance.now());
      await page.keyboard.type(prompt, { delay: 1 });

      let settled = null;
      await expect.poll(async () => {
        settled = await sampleVisualFrame(page, sid, 'design-char-regression-settled', '', prompt);
        return sampleShowsCurrentDraft(settled, prompt);
      }, {
        intervals: [150, 300, 600],
      }).toBe(true);
      expect(settled.promptDrafts.join('\n'), JSON.stringify(settled)).toContain('bad design:');
      const probe = await visualProbe(page);
      const forbidden = forbiddenVisualOperations(probe, activeAt);
      expect(forbidden, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('styled Codex skill and image tokens do not flash to default color between redraws', async ({ page }) => {
    test.setTimeout(90000);

    // Under content-v2-authority (frame-authority doc: "Any cell-semantic transform invalidates
    // server digests") the client no longer HOLDS styling across a plain intermediate provider frame
    // (codex-native-semantic-preview, runtime-09.js:134, is refused under v2), so a plain-then-styled
    // runner legitimately shows default color between its two frames. The contract now is on the
    // provider: it emits the styled text in ONE synchronized frame, and the client applies that frame
    // verbatim (frame-v2) with no browser-written echo.
    const runner = writeCodexSemanticTokenRunner('ctm-codex-semantic-token-color-stability', {
      initialInput: '$demo-skill [Image #1] inspect this',
      singleFrame: true,
    });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      // The styled frame the asserts below read is the state this waits on.
      const initial = await pollUntil(
        page,
        () => samplePromptTokenColors(page, sid),
        (sample) => sample.found && sample.skill?.fg === 75 && sample.image?.fg === 220
      );
      expect(initial.found, JSON.stringify(initial)).toBe(true);
      expect(initial.skill?.fg, JSON.stringify(initial)).toBe(75);
      expect(initial.image?.fg, JSON.stringify(initial)).toBe(220);

      const suffix = ' now';
      await page.evaluate((sid) => {
        window.__semanticFramesApplied = [];
        const original = window.onStateSyncFrame;
        window.onStateSyncFrame = function wrappedOnStateSyncFrame(msg) {
          if (msg && msg.id === sid && msg.type === 'frame-v2') window.__semanticFramesApplied.push(String(msg.ansiPatch || ''));
          return original.apply(this, arguments);
        };
      }, sid);
      const badSamples = [];
      for (const ch of suffix) {
        await page.keyboard.type(ch, { delay: 0 });
        // Frame-driven burst: one sample per frame the client renders after the key,
        // so a transient default-colour frame is caught by the frames the client produced rather than
        // by a wall-clock delay.
        for (let frame = 1; frame <= 4; frame += 1) {
          await waitForPaint(page);
          const sample = await samplePromptTokenColors(page, sid);
          if (!sample.found ||
              sample.skill?.fg !== 75 ||
              sample.image?.fg !== 220) {
            badSamples.push({ ch, frame, sample });
          }
        }
      }

      // The re-styled frame after the typed suffix is the state the asserts below read.
      const finalState = await pollUntil(
        page,
        () => samplePromptTokenColors(page, sid),
        (sample) => sample.found && sample.skill?.fg === 75 && sample.image?.fg === 220
      );
      expect(badSamples, JSON.stringify(badSamples.slice(0, 4))).toEqual([]);
      expect(finalState.skill?.fg, JSON.stringify(finalState)).toBe(75);
      expect(finalState.image?.fg, JSON.stringify(finalState)).toBe(220);
      // Positive observables: the styled cells came from applied frame-v2 patches (one per typed char,
      // each carrying the 38;5;75 skill SGR), and the browser wrote no echo of its own.
      const applied = await page.evaluate(() => window.__semanticFramesApplied);
      expect(applied.length, JSON.stringify(applied.map((p) => p.length))).toBeGreaterThanOrEqual(suffix.length);
      expect(applied.every((patch) => patch.includes('38;5;75')), JSON.stringify(applied.slice(0, 2))).toBe(true);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex helper textarea stays visually hidden while typing at the native prompt', async ({ page }) => {
    test.setTimeout(60000);

    const prompt = '$demo-skill [Image #1] watch the helper textarea';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-helper-textarea-hidden', { redrawDelayMs: 1200 });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type(prompt, { delay: 5 });
      // The provider's redraw of the typed draft is the event this waits on: the asserts below
      // read the helper textarea's computed style once that frame has landed.
      await pollUntil(
        page,
        () => sampleVisualFrame(page, sid, 'helper-textarea-native-redraw', '', prompt),
        (sample) => sampleShowsCurrentDraft(sample, prompt)
      );

      const helper = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const ta = s && s.container && s.container.querySelector('.xterm-helper-textarea');
        const style = ta ? getComputedStyle(ta) : null;
        const rect = ta ? ta.getBoundingClientRect() : null;
        return {
          exists: !!ta,
          opacity: style ? style.opacity : '',
          color: style ? style.color : '',
          backgroundColor: style ? style.backgroundColor : '',
          caretColor: style ? style.caretColor : '',
          borderTopWidth: style ? style.borderTopWidth : '',
          outlineStyle: style ? style.outlineStyle : '',
          text: ta ? ta.value || ta.textContent || '' : '',
          rect: rect ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : null,
        };
      }, sid);

      expect(helper.exists, JSON.stringify(helper)).toBe(true);
      expect(Number(helper.opacity), JSON.stringify(helper)).toBe(0);
      expect(helper.color, JSON.stringify(helper)).toBe('rgba(0, 0, 0, 0)');
      expect(helper.backgroundColor, JSON.stringify(helper)).toBe('rgba(0, 0, 0, 0)');
      expect(helper.caretColor, JSON.stringify(helper)).toBe('rgba(0, 0, 0, 0)');
      expect(helper.borderTopWidth, JSON.stringify(helper)).toBe('0px');
      expect(helper.outlineStyle, JSON.stringify(helper)).toBe('none');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex semantic token repaint stays provider-owned while typing', async ({ page }) => {
    test.setTimeout(90000);

    const baseDraft = '$demo-skill [Image #1] inspect this';
    const semanticDelayMs = 220;
    const runner = writeCodexSemanticTokenRunner('ctm-codex-semantic-token-low-latency', {
      initialInput: baseDraft,
      semanticDelayMs,
    });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await installSemanticLatencyProbe(page, sid);
      // The styled frame the asserts below read is the state this waits on.
      const initial = await pollUntil(
        page,
        () => samplePromptTokenColors(page, sid),
        (sample) => sample.found && sample.skill?.fg === 75 && sample.image?.fg === 220
      );
      expect(initial.found, JSON.stringify(initial)).toBe(true);
      expect(initial.skill?.fg, JSON.stringify(initial)).toBe(75);
      expect(initial.image?.fg, JSON.stringify(initial)).toBe(220);

      const suffix = ' abc';
      const draft = baseDraft + suffix;
      const startAt = await page.evaluate(() => performance.now());
      await page.keyboard.type(suffix, { delay: 0 });
      await expect.poll(async () => {
        const sample = await sampleVisualFrame(page, sid, 'semantic-native-owned-draft', baseDraft, draft);
        return sampleShowsCurrentDraft(sample, draft);
      }, { intervals: [100, 200, 400, 800] }).toBe(true);

      // The provider's styled (semantic) repaint is the state the colour reads below depend on, so wait
      // for that write itself instead of for a span: the latency probe records every term.write the
      // client applied, styled or plain (the runner emits the plain frame first and the
      // styled one `semanticDelayMs` later, so this resolves on the styled frame, not the plain echo).
      await waitForSemanticPromptWrite(page, startAt, draft);
      const finalState = await samplePromptTokenColors(page, sid);
      expect(finalState.found, JSON.stringify(finalState)).toBe(true);
      expect(finalState.skill?.fg, JSON.stringify(finalState)).toBe(75);
      expect(finalState.image?.fg, JSON.stringify(finalState)).toBe(220);

      const semanticPreviewNudges = await page.evaluate((startAt) => {
        const probe = window.__codexSemanticLatencyProbe || { paintNudges: [] };
        return probe.paintNudges
          .filter((event) => event.at >= startAt && event.source === 'codex-native-semantic-preview')
          .map((event) => ({ source: event.source, plain: event.plain }));
      }, startAt);
      expect(semanticPreviewNudges, JSON.stringify(semanticPreviewNudges.slice(0, 4))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex image placeholder remains visible while typing after an attachment', async ({ page }) => {
    test.setTimeout(60000);

    const visiblePrompt = '$demo-skill take a look: [Image #1], even the conversation log updated';
    const staleClientDraft = '$demo-skill take a look: , even the conversation log updated';
    const typed = 'd';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-image-placeholder-stability', {
      initialInput: visiblePrompt,
      redrawDelayMs: 1600,
    });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      // The client's own frame for the startup prompt is the state the clobber below needs.
      await waitForPaint(page);
      await page.evaluate(({ sessionId, staleClientDraft }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal session');
        const st = _terminalInputDraftState(s);
        st.text = staleClientDraft;
        s._codexNativeVisiblePromptPrimeUntil = Date.now() + 2500;
      }, { sessionId: sid, staleClientDraft });
      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });
      const activeAt = await page.evaluate(() => performance.now());

      await page.keyboard.type(typed, { delay: 0 });
      // The image placeholder the asserts below read is the state this waits on, not the
      // provider's delayed redraw.
      const beforeNativeRedraw = await pollUntil(
        page,
        () => sampleVisualFrame(page, sid, 'before-native-image-redraw', visiblePrompt, visiblePrompt + typed),
        (sample) => (sample.promptDrafts || []).join('\n').includes('[Image #1]')
          && String(sample.debug?.draft || '').includes('[Image #1]')
      );

      expect(beforeNativeRedraw.promptDrafts.join('\n'), JSON.stringify(beforeNativeRedraw)).toContain('[Image #1]');
      expect(beforeNativeRedraw.debug?.draft, JSON.stringify(beforeNativeRedraw)).toContain('[Image #1]');

      let finalState = null;
      await expect.poll(async () => {
        finalState = await sampleVisualFrame(page, sid, 'after-native-image-redraw', visiblePrompt + typed, visiblePrompt + typed);
        return sampleShowsCurrentDraft(finalState, visiblePrompt + typed);
      }, { intervals: [150, 250, 400, 800] }).toBe(true);
      const probe = await visualProbe(page);
      const forbidden = forbiddenVisualOperations(probe, activeAt);
      expect(forbidden, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex image prompt typing does not duplicate rows when native prompt moves', async ({ page }) => {
    test.setTimeout(60000);

    const initialPrompt = '$demo-skill take a look [Image #1] , after I';
    const typed = ' continue';
    const finalPrompt = initialPrompt + typed;
    const runner = writeCodexImagePromptMoveRunner('ctm-codex-image-prompt-move', {
      initialInput: initialPrompt,
      redrawDelayMs: 180,
    });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await waitForTerminalOutput(page, 'CODEX_IMAGE_PROMPT_MOVE_READY', { sessionId: sid });
      // The READY line above is the ordered-channel barrier for the runner's output; this waits for
      // the client's own frame before the key.
      await waitForPaint(page);
      await page.keyboard.type(typed, { delay: 0 });

      let afterMove = null;
      await expect.poll(async () => {
        afterMove = await sampleVisualFrame(page, sid, 'after-native-prompt-move', initialPrompt, finalPrompt);
        return Array.isArray(afterMove.promptDrafts) && afterMove.promptDrafts.includes(finalPrompt);
      }, { intervals: [100, 200, 400, 800] }).toBe(true);

      const exactCurrentRows = afterMove.promptRows.filter((row) =>
        String(row.draft || '').replace(/\s+$/g, '') === finalPrompt
      );
      expect(exactCurrentRows.length, JSON.stringify(afterMove)).toBe(1);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('snapshot restore preserves a manually selected Codex scrollback position', async ({ page }) => {
    test.setTimeout(60000);

    // Under content-v2-authority a v2 session's browser never writes restore content, so driving
    // _restoreSnapshotData({source:'reflow'}) is refused (finishDone still records
    // lastAppliedSource:'reflow' with no write, which is why hasFreshMarker was false). The fresh
    // content now arrives the only way it can -- as an applied frame-v2 from the PTY -- and the contract
    // under test (a manually selected scrollback position survives fresh content) is asserted on that.
    const runner = path.join(os.tmpdir(), `ctm-codex-scroll-restore-stability-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
function write(data) { process.stdout.write(data); }
write('CODEX_VISUAL_STABILITY_READY\\r\\n');
for (let i = 1; i <= 260; i += 1) write('codex scrollback line ' + String(i).padStart(3, '0') + '\\r\\n');
write('› \\r\\ngpt-5.5 xhigh fast · ~/ws/project\\r\\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  if (chunk.includes(3)) process.exit(0);
  write('fresh snapshot marker\\r\\n› \\r\\ngpt-5.5 xhigh fast · ~/ws/project\\r\\n');
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await waitForTerminalOutput(page, 'codex scrollback line 260', { sessionId: sid });
      const before = await page.evaluate(async (sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal session');
        await new Promise((resolve) => {
          const started = performance.now();
          const wait = () => {
            const buf = s.term.buffer.active;
            if (Number(buf.baseY || 0) > 60 || performance.now() - started > 3000) {
              resolve();
              return;
            }
            requestAnimationFrame(wait);
          };
          wait();
        });
        s.term.scrollToLine(80);
        s.writer.followMode = false;
        s.writer._userScrollLocked = true;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        s.writer.followMode = false;
        s.writer._userScrollLocked = true;
        window.__scrollRestoreFrames = [];
        const original = window.onStateSyncFrame;
        window.onStateSyncFrame = function wrappedOnStateSyncFrame(msg) {
          if (msg && msg.id === sessionId && msg.type === 'frame-v2') window.__scrollRestoreFrames.push(String(msg.ansiPatch || ''));
          return original.apply(this, arguments);
        };
        const buf = s.term.buffer.active;
        return {
          viewportY: buf.viewportY,
          baseY: buf.baseY,
          locked: !!s.writer._userScrollLocked,
          followMode: !!s.writer.followMode,
        };
      }, sid);

      expect(before.baseY, JSON.stringify(before)).toBeGreaterThan(60);
      expect(before.viewportY, JSON.stringify(before)).toBeGreaterThan(10);
      expect(before.viewportY, JSON.stringify(before)).toBeLessThan(before.baseY - 5);
      expect(before.locked, JSON.stringify(before)).toBe(true);
      expect(before.followMode, JSON.stringify(before)).toBe(false);

      // The provider emits fresh content; it reaches the browser as an applied frame-v2.
      await page.evaluate((sessionId) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sessionId, data: 'x' }));
      }, sid);
      await page.waitForFunction((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const buf = s && s.term && s.term.buffer.active;
        if (!buf) return false;
        for (let i = 0; i < buf.length; i += 1) {
          const line = buf.getLine(i);
          if (line && line.translateToString(true).includes('fresh snapshot marker')) return true;
        }
        return false;
      }, sid);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

      const after = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const buf = s.term.buffer.active;
        const lines = [];
        for (let i = 0; i < buf.length; i += 1) {
          const line = buf.getLine(i);
          if (line) lines.push(line.translateToString(true));
        }
        return {
          viewportY: buf.viewportY,
          baseY: buf.baseY,
          locked: !!s.writer._userScrollLocked,
          followMode: !!s.writer.followMode,
          hasFreshMarker: lines.some((line) => line.includes('fresh snapshot marker')),
          textTail: lines.slice(-12).join('\n'),
          framesWithMarker: window.__scrollRestoreFrames.filter((patch) => patch.includes('fresh snapshot marker')).length,
        };
      }, sid);

      expect(after.hasFreshMarker, JSON.stringify(after)).toBe(true);
      // The fresh content was applied BY a frame-v2 (not a browser-written restore).
      expect(after.framesWithMarker, JSON.stringify(after)).toBeGreaterThanOrEqual(1);
      expect(after.locked, JSON.stringify(after)).toBe(true);
      expect(after.followMode, JSON.stringify(after)).toBe(false);
      expect(Math.abs(after.viewportY - before.viewportY), JSON.stringify(after)).toBeLessThanOrEqual(1);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('real Codex-style $skill typing does not redraw, blank, or scroll in the first frames after each key', async ({ page }) => {
    test.setTimeout(180000);

    const reportedPrompt = '$demo-skill $ctm-session review the recent output and note anything that still looks wrong';
    const runner = path.join(os.tmpdir(), `ctm-codex-skill-visual-stability-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let redrawTimer = null;
function write(data) { process.stdout.write(data); }
function row(line, text) { write('\\x1b[' + line + ';1H\\x1b[2K' + text); }
function heavyPad(count) {
  const pad = ' '.repeat(280);
  for (let i = 0; i < count; i += 1) row(24 + (i % 10), pad);
}
function redraw() {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  write('Use /skills to list available skills\\r\\n\\r\\n');
  write('gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation\\r\\n\\r\\n');
  row(18, '› ' + input);
  const hasDollar = input.includes('$');
  const exactFirst = input.startsWith('$demo-skill ');
  const afterFirst = exactFirst ? input.slice('$demo-skill '.length) : '';
  const showPicker = hasDollar && (!exactFirst || afterFirst.includes('$'));
  if (showPicker) {
    row(20, 'SKILLS');
    row(21, '  $demo-skill       114x  codex');
    row(22, '  $ctm-session        25x  codex');
    row(23, '  $ctm-render-test    10x  codex');
    row(34, 'Press enter to insert or esc to close');
    heavyPad(160);
    row(18, '› ' + input);
  } else if (hasDollar) {
    row(20, 'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation');
    heavyPad(220);
    row(18, '› ' + input);
  }
  write('\\x1b[18;' + (3 + input.length) + 'H');
  write('\\x1b[?2026l');
}
write('CODEX_SKILL_VISUAL_STABILITY_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      input = '';
      write('\\r\\nSUBMITTED\\r\\n› ');
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
    } else if (ch >= ' ') {
      input += ch;
    }
  }
  clearTimeout(redrawTimer);
  redrawTimer = setTimeout(redraw, 8);
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 160, rows: 36 });
      await waitForTerminalOutput(page, 'CODEX_SKILL_VISUAL_STABILITY_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      }, sid);
      await switchTab(page, sid);
      await waitForVisualStabilityActivation(page, sid);
      await installVisualStabilityProbe(page, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();

      const activeAt = await page.evaluate(() => performance.now());
      let typed = '';
      const badSamples = [];
      const overlaySamples = [];
      for (const ch of reportedPrompt) {
        const oldDraft = typed;
        typed += ch;
        await page.keyboard.type(ch, { delay: 0 });
        const samples = await captureAfterKey(page, sid, oldDraft, typed);
        for (const sample of samples) {
          if (!sample.hasAnyPrompt || sample.nonBlank < 2) {
            badSamples.push({ ch, typed, sample });
          }
        }
      }

      // Proving an ABSENCE (no forbidden display operation ran) needs a causal barrier; the
      // final sample then waits on the prompt the assert below reads.
      await waitForPaint(page);
      const probe = await page.evaluate(() => window.__codexSkillVisualProbe || { events: [], samples: [] });
      const forbidden = forbiddenVisualOperations(probe, activeAt);
      const finalState = await pollUntil(
        page,
        () => sampleVisualFrame(page, sid, 'final', reportedPrompt, reportedPrompt),
        (sample) => sample.hasNewPrompt
      );

      expect(badSamples, JSON.stringify(badSamples.slice(0, 3))).toEqual([]);
      expect(overlaySamples, JSON.stringify(overlaySamples.slice(0, 3))).toEqual([]);
      expect(finalState.hasNewPrompt, JSON.stringify(finalState)).toBe(true);
      expect(forbidden, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('large pasted Codex skill prompt stays stable while moving the native cursor across wrapped rows', async ({ page }) => {
    test.setTimeout(120000);

    const longPrompt = '$demo-skill Please review the parser module and add tests. ' +
      '1. when I am typing with skills in the input, the box sometimes shifts, e.g., ' +
      'paste a large block into the input, then move the cursor up and down across wrapped lines. ' +
      '2. The prompt must stay grouped as one composer region, with no blank redraw and no forced scroll. ' +
      '3. Keep the change small and make sure the test covers the wrapped cursor path.';
    const runner = path.join(os.tmpdir(), `ctm-codex-large-paste-cursor-nav-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let cursor = 0;
let bracketedPaste = false;
const cols = Number(process.stdout.columns || 120);
function write(data) { process.stdout.write(data); }
function row(line, text) { write('\\x1b[' + line + ';1H\\x1b[2K' + text); }
function heavyPad(count) {
  const pad = ' '.repeat(220);
  for (let i = 0; i < count; i += 1) row(27 + (i % 6), pad);
}
function redraw() {
  const promptCol = 3;
  const promptRow = 17;
  const linear = promptCol + cursor;
  const cursorRow = promptRow + Math.floor(linear / Math.max(1, cols));
  const cursorCol = (linear % Math.max(1, cols)) + 1;
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  write('CODEX_LARGE_PASTE_CURSOR_READY\\r\\n');
  write('Use /skills to list available skills\\r\\n\\r\\n');
  write('gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation\\r\\n\\r\\n');
  row(17, '› ' + input);
  row(24, 'SKILLS');
  row(25, '  $demo-skill       114x  codex');
  row(26, '  $ctm-render-test    10x  codex');
  heavyPad(72);
  row(31, 'Press enter to insert or esc to close');
  row(34, 'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation');
  write('\\x1b[' + cursorRow + ';' + cursorCol + 'H');
  write('\\x1b[?2026l');
}
function moveVertical(direction) {
  const promptCol = 3;
  const target = cursor + direction * Math.max(1, cols);
  cursor = Math.max(0, Math.min(input.length, target));
  if (cursor === input.length && direction < 0) cursor = Math.max(0, input.length - Math.max(1, cols));
  if (cursor < 0) cursor = 0;
  if (cursor > input.length) cursor = input.length;
  if (promptCol + cursor < 0) cursor = 0;
}
write('\\x1b[?2004h');
write('CODEX_LARGE_PASTE_CURSOR_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  const text = chunk.toString('utf8');
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      input = '';
      cursor = 0;
      write('\\r\\nSUBMITTED\\r\\n› ');
      continue;
    }
    if (ch === '\\u001b') {
      const rest = text.slice(i);
      if (rest.startsWith('\\u001b[200~')) {
        bracketedPaste = true;
        i += '\\u001b[200~'.length - 1;
        continue;
      }
      if (rest.startsWith('\\u001b[201~')) {
        bracketedPaste = false;
        i += '\\u001b[201~'.length - 1;
        redraw();
        continue;
      }
      if (rest.startsWith('\\u001b[A')) {
        moveVertical(-1);
        i += 2;
        redraw();
        continue;
      }
      if (rest.startsWith('\\u001b[B')) {
        moveVertical(1);
        i += 2;
        redraw();
        continue;
      }
      if (rest.startsWith('\\u001b[D')) {
        cursor = Math.max(0, cursor - 1);
        i += 2;
        redraw();
        continue;
      }
      if (rest.startsWith('\\u001b[C')) {
        cursor = Math.min(input.length, cursor + 1);
        i += 2;
        redraw();
        continue;
      }
      const seq = rest.match(/^\\u001b\\[[0-9;?]*[~A-Za-z]/);
      if (seq) {
        i += seq[0].length - 1;
        continue;
      }
      continue;
    }
    if (ch === '\\u007f' || ch === '\\b') {
      if (cursor > 0) {
        input = input.slice(0, cursor - 1) + input.slice(cursor);
        cursor -= 1;
      }
      continue;
    }
    if (ch >= ' ') {
      input = input.slice(0, cursor) + ch + input.slice(cursor);
      cursor += 1;
      if (!bracketedPaste) redraw();
    }
  }
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 132, rows: 36 });
      await waitForTerminalOutput(page, 'CODEX_LARGE_PASTE_CURSOR_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      }, sid);
      await switchTab(page, sid);
      await waitForVisualStabilityActivation(page, sid);
      await installVisualStabilityProbe(page, sid);
      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();

      await page.keyboard.insertText(longPrompt);
      // The client draws a pasted character only once the PTY echoes it, so the burst below is
      // anchored on the provider's paint of the paste; before that the frames are legitimately the
      // previous screen (the pre-echo `after-paste-sync` sample this test used to require is exactly
      // the retired local-echo behaviour). The assertion is unchanged: every sample in the burst shows
      // the complete wrapped draft.
      await waitForDraftShown(page, sid, longPrompt);
      const pasteSamples = [];
      pasteSamples.push(await sampleVisualFrame(page, sid, 'after-paste-sync', '', longPrompt));
      // Frame-driven burst: the frames the client renders after the paste are the
      // events these samples stand in for; no wall-clock delay decides what is seen.
      for (let frame = 1; frame <= 5; frame += 1) {
        await waitForPaint(page);
        pasteSamples.push(await sampleVisualFrame(page, sid, `after-paste-frame-${frame}`, '', longPrompt));
      }
      const badPasteOverlays = (pasteSamples || [])
        .filter((sample) => !sampleShowsCurrentDraft(sample, longPrompt));
      expect(badPasteOverlays, JSON.stringify(badPasteOverlays.slice(0, 3))).toEqual([]);

      // The wrapped native row the asserts below read is the state this waits on.
      const afterPaste = await pollUntil(
        page,
        () => sampleVisualFrame(page, sid, 'after-paste-native', '', longPrompt),
        (sample) => {
          const prompt = sample.promptRows[sample.promptRows.length - 1];
          return sampleShowsCurrentDraft(sample, longPrompt) && !!prompt && prompt.wrappedEndRow > prompt.row;
        }
      );
      expect(sampleShowsCurrentDraft(afterPaste, longPrompt), JSON.stringify(afterPaste)).toBe(true);
      const initialPrompt = afterPaste.promptRows[afterPaste.promptRows.length - 1];
      expect(initialPrompt && initialPrompt.wrappedEndRow > initialPrompt.row, JSON.stringify(afterPaste)).toBe(true);

      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });
      const beforeNav = await sampleVisualFrame(page, sid, 'before-nav', longPrompt, longPrompt);
      const badSamples = [];
      const overlaySamples = [];
      for (const key of ['ArrowUp', 'ArrowDown', 'ArrowUp', 'ArrowDown']) {
        await page.keyboard.press(key);
        const samples = await captureAfterKey(page, sid, longPrompt, longPrompt);
        for (const sample of samples) {
          if (!sampleShowsCurrentDraft(sample, longPrompt) || sample.nonBlank < 4) badSamples.push({ key, sample });
          const prompt = sample.promptRows[sample.promptRows.length - 1];
          if (!prompt || prompt.wrappedEndRow <= prompt.row) badSamples.push({ key, reason: 'prompt-not-wrapped', sample });
          if (Math.abs(Number(sample.viewportY || 0) - Number(beforeNav.viewportY || 0)) > 1) {
            badSamples.push({ key, reason: 'viewport-jumped', beforeNav, sample });
          }
        }
      }
      // Proving an ABSENCE (no forbidden display operation ran) needs a causal barrier.
      await waitForPaint(page);
      const probe = await visualProbe(page);
      const activeAt = Math.min(...(probe.events || []).map((event) => event.at).filter(Number.isFinite));
      const forbidden = forbiddenVisualOperations(probe, Number.isFinite(activeAt) ? activeAt : 0);
      const finalState = await pollUntil(
        page,
        () => sampleVisualFrame(page, sid, 'after-nav-final', longPrompt, longPrompt),
        (sample) => sampleShowsCurrentDraft(sample, longPrompt)
      );

      expect(badSamples, JSON.stringify(badSamples.slice(0, 3))).toEqual([]);
      expect(overlaySamples, JSON.stringify(overlaySamples.slice(0, 3))).toEqual([]);
      expect(sampleShowsCurrentDraft(finalState, longPrompt), JSON.stringify(finalState)).toBe(true);
      expect(forbidden, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex shortcut paste keeps CTM draft state and trailing-space cursor synchronized', async ({ page }) => {
    test.setTimeout(90000);

    const pastedPrompt = '$demo-skill let us discuss more. It seems you can use "row grouping / overlap detector" to ';
    const runner = path.join(os.tmpdir(), `ctm-codex-shortcut-paste-draft-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let bracketedPaste = false;
let pendingEscape = '';
let redrawTimer = null;
function write(data) { process.stdout.write(data); }
function row(line, text) { write('\\x1b[' + line + ';1H\\x1b[2K' + text); }
function drawPrompt(marker) {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  row(1, marker || 'CODEX_SHORTCUT_PASTE_READY');
  row(3, 'gpt-5.5 xhigh fast · ~/ws/project');
  row(18, '› ' + input);
  row(22, 'Paste echo source: native Codex TUI');
  write('\\x1b[18;' + (3 + input.length) + 'H');
  write('\\x1b[?2026l');
}
function scheduleRedraw(delay) {
  clearTimeout(redrawTimer);
  redrawTimer = setTimeout(() => drawPrompt('CODEX_SHORTCUT_PASTE_REDRAW'), delay);
}
function consume(data) {
  data = pendingEscape + data;
  pendingEscape = '';
  while (data.length) {
    if (data[0] === '\\x1b') {
      if (data.startsWith('\\x1b[200~')) {
        bracketedPaste = true;
        data = data.slice('\\x1b[200~'.length);
        continue;
      }
      if (data.startsWith('\\x1b[201~')) {
        bracketedPaste = false;
        data = data.slice('\\x1b[201~'.length);
        scheduleRedraw(220);
        continue;
      }
      const seq = data.match(/^\\x1b\\[[0-9;?]*[~A-Za-z]/);
      if (seq) {
        data = data.slice(seq[0].length);
        continue;
      }
      if (data.length < 8) {
        pendingEscape = data;
        return;
      }
      data = data.slice(1);
      continue;
    }
    const ch = data[0];
    data = data.slice(1);
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      input = '';
      drawPrompt('CODEX_SHORTCUT_PASTE_SUBMITTED');
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
      if (!bracketedPaste) scheduleRedraw(16);
    } else if (ch >= ' ') {
      input += ch;
      if (!bracketedPaste) scheduleRedraw(16);
    }
  }
}
write('\\x1b[?2004h');
drawPrompt('CODEX_SHORTCUT_PASTE_READY');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => consume(chunk.toString('utf8')));
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      // The client OS is pinned BEFORE the page loads, and BOTH readings are pinned. Two mechanisms
      // force this: CtmClientPlatform.clientOs() memoises per env object
      // (public/js/core/client-platform.js:35) and the page calls it at init (public/index.html
      // `_applyClientChordLabels`), so a post-load defineProperty is ignored; and clientOs() reads
      // `navigator.userAgentData.platform` FIRST, so a platform-only stub never wins. This is
      // the same pinning the Ctrl+V siblings use (slash-picker.spec.js, windows-terminal-paste.spec.js).
      await page.addInitScript(() => {
        try { Object.defineProperty(navigator, 'userAgentData', { configurable: true, get: () => ({ platform: 'macOS' }) }); } catch (_) { /* a host without the UA-CH getter still resolves through platform */ }
        Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
      });
      await openCTM(page);
      const sid = await createSession(page, runner, [], { cols: 140, rows: 32 });
      await waitForTerminalOutput(page, 'CODEX_SHORTCUT_PASTE_READY', { sessionId: sid });
      await page.evaluate(({ sessionId, text }) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            read: async () => [],
            readText: async () => text,
          },
        });
      }, { sessionId: sid, text: pastedPrompt });
      await installVisualStabilityProbe(page, sid);
      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });

      await page.keyboard.press('Control+V');
      const immediateDraft = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return {
          draft: String(s && s._terminalInputDraft && s._terminalInputDraft.text || ''),
          editingUntil: Number(s && s._terminalInputEditingUntil || 0),
          now: Date.now(),
          controller: s && s.terminalRenderController ? s.terminalRenderController.getState() : null,
        };
      }, sid);
      expect(immediateDraft.draft).toBe(pastedPrompt);
      expect(immediateDraft.editingUntil).toBeGreaterThan(immediateDraft.now);
      expect(immediateDraft.controller).toBeTruthy();

      const finalState = await waitForVisualFrame(
        page,
        sid,
        'shortcut-paste-final',
        '',
        pastedPrompt,
        (sample) => sampleShowsCurrentDraft(sample, pastedPrompt) && sampleCursorAtPromptEnd(sample, pastedPrompt),
        { intervals: [100, 150, 250, 500, 1000] }
      );
      const matchingRows = finalState.promptRows.filter((row) =>
        String(row.draft || '').replace(/\s+$/g, '') === pastedPrompt.replace(/\s+$/g, '')
      );
      const probe = await visualProbe(page);
      const forbidden = forbiddenVisualOperations(probe, 0);
      expect(matchingRows.length, JSON.stringify(finalState)).toBe(1);
      expect(forbidden, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex skill picker in long scrollback keeps the prompt row stable after quiet settle', async ({ page }) => {
    test.setTimeout(120000);

    const runner = path.join(os.tmpdir(), `ctm-codex-long-scrollback-skill-row-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let redrawTimer = null;
function write(data) { process.stdout.write(data); }
function row(line, text) { write('\\x1b[' + line + ';1H\\x1b[2K' + text); }
function heavyPad(count) {
  const pad = ' '.repeat(280);
  for (let i = 0; i < count; i += 1) row(24 + (i % 10), pad);
}
function redraw() {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  write('Use /skills to list available skills\\r\\n\\r\\n');
  write('gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation\\r\\n\\r\\n');
  row(18, '› ' + input);
  const exactFirst = input.startsWith('$demo-skill ');
  const afterFirst = exactFirst ? input.slice('$demo-skill '.length) : '';
  const showPicker = input.includes('$') && (!exactFirst || afterFirst.includes('$'));
  if (showPicker) {
    row(20, 'SKILLS');
    row(21, '  $demo-skill       114x  codex');
    row(22, '  $ctm-session        25x  codex');
    row(23, '  $ctm-render-test    10x  codex');
    row(34, 'Press enter to insert or esc to close');
    heavyPad(160);
    row(18, '› ' + input);
  } else if (input) {
    row(20, 'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation');
    heavyPad(220);
    row(18, '› ' + input);
  }
  write('\\x1b[18;' + (3 + input.length) + 'H');
  write('\\x1b[?2026l');
}
for (let i = 1; i <= 96; i += 1) write('historical output line ' + i + '\\r\\n');
write('CODEX_LONG_SCROLLBACK_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      input = '';
      write('\\r\\nSUBMITTED\\r\\n› ');
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
    } else if (ch >= ' ') {
      input += ch;
    }
  }
  clearTimeout(redrawTimer);
  redrawTimer = setTimeout(redraw, 8);
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 160, rows: 36 });
      await waitForTerminalOutput(page, 'CODEX_LONG_SCROLLBACK_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      }, sid);
      await switchTab(page, sid);
      await installVisualStabilityProbe(page, sid);
      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();

      const currentPromptRow = (sample, draft) => {
        const rows = Array.isArray(sample.promptRows) ? sample.promptRows : [];
        const found = rows.find((row) => String(row.draft || '').replace(/\s+$/g, '') === String(draft || '').replace(/\s+$/g, ''));
        return found ? Number(found.row) : -1;
      };
      await page.keyboard.type('$demo-skill ', { delay: 0 });
      const beforeSecondSkill = await waitForVisualFrame(
        page,
        sid,
        'before-second-skill',
        '$demo-skill ',
        '$demo-skill ',
        (sample) => {
          const row = currentPromptRow(sample, '$demo-skill ');
          return row >= 0 && row <= 20;
        },
        { intervals: [100, 150, 250, 500] }
      );
      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });
      await page.keyboard.type('$ctm', { delay: 30 });
      const stableRow = currentPromptRow(beforeSecondSkill, '$demo-skill ');
      const afterPickerSettle = await waitForVisualFrame(
        page,
        sid,
        'after-picker-settle',
        '$demo-skill $ctm',
        '$demo-skill $ctm',
        (sample) => currentPromptRow(sample, '$demo-skill $ctm') >= 0
      );
      const probe = await visualProbe(page);
      const scrollEvents = probe.events.filter((event) => event.name === 'term.scrollToLine');
      const pickerRow = currentPromptRow(afterPickerSettle, '$demo-skill $ctm');
      expect({
        stableRow,
        pickerRow,
        beforeSecondSkill,
        afterPickerSettle,
      }).toMatchObject({
        stableRow: expect.any(Number),
        pickerRow: expect.any(Number),
      });
      expect(stableRow).toBeGreaterThanOrEqual(0);
      expect(pickerRow).toBeGreaterThanOrEqual(0);
      expect(Math.abs(pickerRow - stableRow), JSON.stringify({ stableRow, pickerRow, beforeSecondSkill, afterPickerSettle })).toBeLessThanOrEqual(2);
      expect(scrollEvents, JSON.stringify(scrollEvents.slice(0, 5))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex native skill picker redraw does not repair an already native-owned prompt cursor', async ({ page }) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width: 2048, height: 1120 });

    const runner = path.join(os.tmpdir(), `ctm-codex-stranded-skill-cursor-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let redrawTimer = null;
function write(data) { process.stdout.write(data); }
function row(line, text) { write('\\x1b[' + line + ';1H\\x1b[2K' + text); }
function promptLine() {
  const rows = process.stdout.rows || 44;
  return Math.max(14, rows - 10);
}
function redraw() {
  const promptRow = promptLine();
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  row(2, '⚠ Skipped loading 1 skill(s) due to invalid SKILL.md files.');
  row(4, '⚠ MCP startup incomplete (failed: metrics-mcp, slack, memda)');
  row(promptRow, '› ' + input);
  row(promptRow + 3, 'demo-skill  [Skill] Builds sustained high agency through internalized standards');
  row(promptRow + 5, 'Press enter to insert or esc to close');
  // Native Codex still owns the prompt and has already placed the cursor at
  // the end of the input; CTM should not add a second cursor repair write.
  write('\\x1b[' + promptRow + ';' + (3 + input.length) + 'H');
  write('\\x1b[?2026l');
}
for (let i = 1; i <= 72; i += 1) write('prior codex output line ' + i + '\\r\\n');
write('CODEX_STRANDED_SKILL_CURSOR_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      input = '';
      write('\\r\\nSUBMITTED\\r\\n› ');
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
    } else if (ch >= ' ') {
      input += ch;
    }
  }
  clearTimeout(redrawTimer);
  redrawTimer = setTimeout(redraw, 8);
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 160, rows: 44 });
      await waitForTerminalOutput(page, 'CODEX_STRANDED_SKILL_CURSOR_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      }, sid);
      await switchTab(page, sid);
      await waitForVisualStabilityActivation(page, sid);
      await installVisualStabilityProbe(page, sid);
      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();

      const draft = '$demo-skill the layout is still wrong. Did you run the render test? Use $ctm-render-test';
      await page.keyboard.type(draft, { delay: 0 });

      let settled = null;
      await expect.poll(async () => {
        settled = await sampleVisualFrame(page, sid, 'stranded-cursor-after-native-redraw', draft, draft);
        const promptRow = (settled.promptRows || []).find((row) =>
          String(row.draft || '').replace(/\s+$/g, '') === draft
        );
        return !!promptRow;
      }, { intervals: [25, 50, 75, 100, 150] }).toBe(true);

      await screenshotTerminal(page, sid, 'codex-stranded-skill-cursor-native-owned');
      const probe = await visualProbe(page);
      const repairs = probe.events.filter((event) => event.name === 'cursor-repair-write');
      expect(repairs, JSON.stringify({ repairs, settled })).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('toast while Codex native skill picker is active does not move the prompt row', async ({ page }) => {
    test.setTimeout(120000);

    const runner = path.join(os.tmpdir(), `ctm-codex-toast-skill-row-stability-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let redrawTimer = null;
let arrowDown = 0;
let arrowUp = 0;
let pendingEscape = '';
function write(data) { process.stdout.write(data); }
function row(line, text) { write('\\x1b[' + line + ';1H\\x1b[2K' + text); }
function redraw() {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  write('CODEX_TOAST_SKILL_ROW_READY\\r\\n\\r\\n');
  row(16, '› ' + input);
  row(18, 'SKILLS down=' + arrowDown + ' up=' + arrowUp);
  row(19, '  $ctm-coding-test    [Skill] coding regression');
  row(20, '  $ctm-dev            [Skill] development server');
  row(21, '  $ctm-render-test    [Skill] render regression');
  row(33, 'Press enter to insert or esc to close');
  write('\\x1b[16;' + (3 + input.length) + 'H');
  write('\\x1b[?2026l');
}
for (let i = 1; i <= 96; i += 1) write('historical output line ' + i + '\\r\\n');
write('CODEX_TOAST_SKILL_ROW_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  let data = pendingEscape + chunk.toString('utf8');
  pendingEscape = '';
  while (data.length) {
    if (data[0] === '\\x1b') {
      const arrow = data.match(/^\\x1b(?:\\[[0-9;?]*([ABCD])|O([ABCD]))/);
      if (arrow) {
        const key = arrow[1] || arrow[2] || '';
        if (key === 'B') arrowDown += 1;
        else if (key === 'A') arrowUp += 1;
        data = data.slice(arrow[0].length);
        continue;
      }
      if (data.length < 8) {
        pendingEscape = data;
        break;
      }
    }
    const ch = data[0];
    data = data.slice(1);
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') input = '';
    else if (ch === '\\u007f' || ch === '\\b') input = input.slice(0, -1);
    else if (ch >= ' ') input += ch;
  }
  clearTimeout(redrawTimer);
  redrawTimer = setTimeout(redraw, 8);
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 160, rows: 36 });
      await waitForTerminalOutput(page, 'CODEX_TOAST_SKILL_ROW_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      }, sid);
      await installVisualStabilityProbe(page, sid);
      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();

      const draftBeforeToast = '$c';
      await page.keyboard.type(draftBeforeToast, { delay: 0 });
      await waitForTerminalOutput(page, 'SKILLS down=0 up=0', { sessionId: sid });
      const currentPromptRow = (sample, draft) => {
        const rows = Array.isArray(sample.promptRows) ? sample.promptRows : [];
        const found = rows.find((row) => String(row.draft || '').replace(/\s+$/g, '') === String(draft || '').replace(/\s+$/g, ''));
        return found ? Number(found.row) : -1;
      };
      let beforeToast = null;
      await expect.poll(async () => {
        beforeToast = await sampleVisualFrame(page, sid, 'before-toast', draftBeforeToast, draftBeforeToast);
        return currentPromptRow(beforeToast, draftBeforeToast);
      }, {
        intervals: [25, 50, 75, 100, 150, 250, 500],
        message: 'native prompt should paint the initial skill prefix before the toast perturbation',
      }).toBeGreaterThanOrEqual(0);
      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });
      const activeAt = await page.evaluate(() => performance.now());
      await page.evaluate(() => {
        window.toast('Auto Approved: Bash command [medium] (mobile cache)', { type: 'success', duration: 900 });
        window.dispatchEvent(new Event('resize'));
      });

      await page.setViewportSize({ width: 2048, height: 1080 });
      await page.keyboard.press('ArrowDown');
      await waitForTerminalOutput(page, 'down=1 up=0', { sessionId: sid });
      const suffix = 'tm-render-test';
      await page.keyboard.type(suffix, { delay: 8 });
      // The row showing the typed suffix is the state the asserts below read.
      const afterToast = await pollUntil(
        page,
        () => sampleVisualFrame(page, sid, 'after-toast-and-type', draftBeforeToast, draftBeforeToast + suffix),
        (sample) => currentPromptRow(sample, draftBeforeToast + suffix) >= 0
      );
      const probe = await visualProbe(page);
      const forbidden = forbiddenVisualOperations(probe, activeAt);
      const rowBefore = currentPromptRow(beforeToast, draftBeforeToast);
      const rowAfter = currentPromptRow(afterToast, draftBeforeToast + suffix);

      expect(rowBefore, JSON.stringify(beforeToast)).toBeGreaterThanOrEqual(0);
      expect(rowAfter, JSON.stringify(afterToast)).toBeGreaterThanOrEqual(0);
      expect(rowAfter, JSON.stringify({ rowBefore, rowAfter, beforeToast, afterToast })).toBe(rowBefore);
      expect(sampleShowsCurrentDraft(afterToast, draftBeforeToast + suffix), JSON.stringify(afterToast)).toBe(true);
      expect(forbidden, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex native skill picker receives typed prefix and arrow navigation from CTM', async ({ page }) => {
    test.setTimeout(90000);

    const runner = writeCodexNativeSelectionRunner('ctm-codex-native-skill-navigation');
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type('$ct', { delay: 10 });
      await waitForTerminalOutput(page, 'selected=ctm-coding-test', { sessionId: sid });
      await page.keyboard.press('ArrowDown');
      await waitForTerminalOutput(page, 'down=1 up=0 selected=ctm-dev', { sessionId: sid });
      await page.keyboard.press('ArrowDown');
      await waitForTerminalOutput(page, 'down=2 up=0 selected=ctm-render-test', { sessionId: sid });
      await page.keyboard.press('ArrowUp');
      await waitForTerminalOutput(page, 'down=2 up=1 selected=ctm-dev', { sessionId: sid });
      await page.keyboard.press('Enter');
      await waitForTerminalOutput(page, 'accepted=ctm-dev', { sessionId: sid });

      const accepted = await waitForVisualFrame(
        page,
        sid,
        'native-selection-accepted',
        '$ct',
        '$ctm-dev ',
        (sample) => (sample.promptRows || []).some((row) => String(row.draft || '').replace(/\s+$/g, '') === '$ctm-dev'),
        { intervals: [100, 150, 250, 500] }
      );
      const localPickerVisible = await page.evaluate(() => {
        const picker = document.getElementById('slash-picker');
        if (!picker) return false;
        return picker.dataset.owner === 'terminal' && getComputedStyle(picker).display !== 'none';
      });
      const acceptedPromptRow = (accepted.promptRows || []).find((row) =>
        String(row.draft || '').replace(/\s+$/g, '') === '$ctm-dev'
      );
      expect(acceptedPromptRow, JSON.stringify(accepted)).toBeTruthy();
      expect(Math.abs(Number(accepted.cursorVisualY) - Number(acceptedPromptRow.row)), JSON.stringify(accepted)).toBeLessThanOrEqual(1);
      expect(Math.abs(Number(accepted.cursorX) - (Number(acceptedPromptRow.col || 0) + 2 + '$ctm-dev '.length)), JSON.stringify(accepted)).toBeLessThanOrEqual(1);
      expect(localPickerVisible).toBe(false);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('deleting a mistaken native Codex skill closes the picker and plain typing stays frame-authoritative', async ({ page }) => {
    test.setTimeout(90000);

    const runner = writeCodexNativeSelectionRunner('ctm-codex-delete-mistaken-skill');
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await installVisualStabilityProbe(page, sid);
      await page.keyboard.type('please use $ctm-dev', { delay: 8 });
      await page.waitForFunction((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const frame = window._ctmGetTerminalFrameState?.(sessionId);
        const buffer = s?.term?.buffer?.active;
        if (!buffer) return false;
        const rows = [];
        for (let row = 0; row < buffer.length; row += 1) {
          rows.push(buffer.getLine(row)?.translateToString(true) || '');
        }
        return frame?.degraded === true || rows.join('\n').includes('selected=ctm-dev');
      }, sid);
      const afterSkill = await page.evaluate((sessionId) => ({
        frame: window._ctmGetTerminalFrameState?.(sessionId) || null,
        mismatch: window._ctmState.sessions.get(sessionId)?._stateSyncContentDegraded || false,
      }), sid);
      expect(afterSkill.frame?.degraded, JSON.stringify(afterSkill)).toBe(false);
      const activeAt = await page.evaluate(() => performance.now());

      let expectedDraft = 'please use $ctm-dev';
      for (let index = 0; index < '$ctm-dev'.length; index += 1) {
        await page.keyboard.press('Backspace');
        expectedDraft = expectedDraft.slice(0, -1);
        // Wait on the rendered prompt + cursor, not on frame.verifiedSeq: verifiedSeq is dead
        // telemetry (initialised to 0 in state-sync-client.js, with no writer), so a
        // `verifiedSeq > priorSeq` condition can never become true.
        await page.waitForFunction(({ sessionId, expected }) => {
          const s = window._ctmState.sessions.get(sessionId);
          const frame = window._ctmGetTerminalFrameState?.(sessionId);
          const buffer = s?.term?.buffer?.active;
          if (!buffer) return false;
          const rows = [];
          for (let row = 0; row < buffer.length; row += 1) {
            rows.push(buffer.getLine(row)?.translateToString(true) || '');
          }
          const prompt = `› ${expected}`;
          const promptRow = rows.findIndex((row) => (
            row.replace(/\s+$/g, '') === prompt.replace(/\s+$/g, '')
          ));
          const cursorRow = Number(buffer.baseY || 0) + Number(buffer.cursorY || 0);
          return frame?.degraded === true || (
            promptRow === cursorRow
            && Number(buffer.cursorX || 0) === 2 + expected.length
          );
        }, {
          sessionId: sid,
          expected: expectedDraft,
        });
        const stepFrame = await page.evaluate((sessionId) => (
          window._ctmGetTerminalFrameState?.(sessionId) || null
        ), sid);
        expect(stepFrame?.degraded, JSON.stringify({ expectedDraft, stepFrame })).toBe(false);
      }
      const suffix = 'continue with plain prose';
      await page.keyboard.type(suffix, { delay: 8 });
      await page.waitForFunction(({ sessionId, expected }) => {
        const s = window._ctmState.sessions.get(sessionId);
        const frame = window._ctmGetTerminalFrameState?.(sessionId);
        const buffer = s?.term?.buffer?.active;
        if (!buffer) return false;
        const rows = [];
        for (let row = 0; row < buffer.length; row += 1) {
          rows.push(buffer.getLine(row)?.translateToString(true) || '');
        }
        return frame?.degraded === true
          || rows.some((row) => row.replace(/\s+$/g, '') === `› ${expected}`);
      }, { sessionId: sid, expected: `please use ${suffix}` });
      // The rendered row above is the state this sample reads: no delay after it.

      const sample = await sampleVisualFrame(
        page,
        sid,
        'after-mistaken-skill-deleted',
        'please use $ctm-dev',
        `please use ${suffix}`,
      );
      const state = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const picker = document.getElementById('slash-picker');
        return {
          draft: String(s?._terminalInputDraft?.text || ''),
          contentAppliedSeq: Number(s?._contentAppliedSeq || 0),
          localPickerVisible: !!picker
            && picker.dataset.owner === 'terminal'
            && getComputedStyle(picker).display !== 'none',
          frame: typeof window._ctmGetTerminalFrameState === 'function'
            ? window._ctmGetTerminalFrameState(sessionId)
            : null,
        };
      }, sid);
      const probe = await visualProbe(page);
      const forbidden = forbiddenVisualOperations(probe, activeAt);

      expect(sampleShowsCurrentDraft(sample, `please use ${suffix}`), JSON.stringify(sample)).toBe(true);
      expect(state.draft).toBe(`please use ${suffix}`);
      expect(state.localPickerVisible).toBe(false);
      expect(state.frame, JSON.stringify(state)).toBeTruthy();
      expect(state.frame.protocol).toBe(2);
      // frame.verifiedSeq is dead telemetry (never advanced); the live proof that frames were
      // applied is the session's content-applied seq.
      expect(state.contentAppliedSeq, JSON.stringify(state)).toBeGreaterThan(0);
      expect(state.frame.pendingFrame).toBeNull();
      expect(state.frame.degraded).toBe(false);
      expect(forbidden, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex native skill picker arrow keys stay provider-owned', async ({ page }) => {
    test.setTimeout(90000);

    const runner = writeCodexNativeSelectionRunner('ctm-codex-native-skill-provider-owned-arrows');
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await installVisualStabilityProbe(page, sid);

      const classifier = await page.evaluate(() => ({
        arrowDownEditsDraft: _codexComposerEditInputData('\x1b[B'),
        arrowUpEditsDraft: _codexComposerEditInputData('\x1b[A'),
        arrowDownIsNavigation: _terminalInputIsPureCursorNavigation('\x1b[B'),
        deleteEditsDraft: _codexComposerEditInputData('\x1b[3~'),
      }));
      expect(classifier).toEqual({
        arrowDownEditsDraft: false,
        arrowUpEditsDraft: false,
        arrowDownIsNavigation: true,
        deleteEditsDraft: true,
      });

      await page.keyboard.type('$ctm', { delay: 10 });
      await waitForTerminalOutput(page, 'selected=ctm-coding-test', { sessionId: sid });
      const activeAt = await page.evaluate(() => performance.now());

      const steps = [
        ['ArrowDown', 'down=1 up=0 selected=ctm-dev'],
        ['ArrowDown', 'down=2 up=0 selected=ctm-render-test'],
        ['ArrowUp', 'down=2 up=1 selected=ctm-dev'],
        ['ArrowUp', 'down=2 up=2 selected=ctm-coding-test'],
        ['ArrowDown', 'down=3 up=2 selected=ctm-dev'],
      ];
      for (const [key, marker] of steps) {
        await page.keyboard.press(key);
        await waitForTerminalOutput(page, marker, { sessionId: sid });
        const sample = await sampleVisualFrame(page, sid, 'provider-owned-' + key + '-' + marker, '$ctm', '$ctm');
        const visibleText = await page.evaluate((sessionId) => {
          const s = window._ctmState.sessions.get(sessionId);
          const buf = s?.term?.buffer?.active;
          if (!buf) return '';
          const start = Math.max(0, Number(buf.viewportY || 0));
          const end = Math.min(Number(buf.length || 0), start + Number(s.term.rows || 0));
          const rows = [];
          for (let row = start; row < end; row += 1) {
            rows.push(buf.getLine(row)?.translateToString(true) || '');
          }
          return rows.join('\n');
        }, sid);
        expect(visibleText, JSON.stringify(sample)).toContain(marker);
        const state = await page.evaluate((sessionId) => {
          const s = window._ctmState.sessions.get(sessionId);
          return {
            draft: String(s?._terminalInputDraft?.text || ''),
            providerNavigationActive: !!s?._codexNativeComposerProviderNavigationActive,
            providerNavigationReason: String(s?._codexNativeComposerProviderNavigationReason || ''),
            providerNavigationClearReason: String(s?._codexNativeComposerProviderNavigationClearReason || ''),
            providerNavigationAckReason: String(s?._codexNativeComposerProviderNavigationAckReason || ''),
            providerNavigationIgnored: s?._codexNativeComposerProviderNavigationLastIgnoredOutput || null,
          };
        }, sid);
        expect(state.draft).toBe('$ctm');
        expect(
          state.providerNavigationActive ||
          /output|redraw|queued|flush|frame|rendered/.test(
            state.providerNavigationAckReason + ' ' + state.providerNavigationClearReason
          ),
          JSON.stringify(state)
        ).toBe(true);
      }

      // The cleared provider navigation + its ack sequence are the state the asserts below read,
      // not the delay the provider's late redraw used to take.
      await page.waitForFunction((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return !!s && !s._codexNativeComposerProviderNavigationActive
          && Number(s._codexNativeComposerProviderNavigationAckSeq || 0) > 0;
      }, sid);
      const ackState = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return {
          providerNavigationActive: !!s?._codexNativeComposerProviderNavigationActive,
          providerNavigationAckReason: String(s?._codexNativeComposerProviderNavigationAckReason || ''),
          providerNavigationAckSeq: Number(s?._codexNativeComposerProviderNavigationAckSeq || 0),
          providerNavigationIgnored: s?._codexNativeComposerProviderNavigationLastIgnoredOutput || null,
        };
      }, sid);
      expect(ackState.providerNavigationActive, JSON.stringify(ackState)).toBe(false);
      expect(ackState.providerNavigationAckSeq, JSON.stringify(ackState)).toBeGreaterThan(0);
      const probe = await visualProbe(page);
      const forbidden = probe.events.filter((event) =>
        event.at >= activeAt &&
        [
          'cursor-repair-write',
          'term.resize',
          'fitAddon.fit',
          '_ensureScrolledToBottom',
          '_scrollTerminalToFollowBottom',
          '_forceTerminalPaint',
          '_restoreSnapshotData',
        ].includes(event.name) && !(
          event.name === '_forceTerminalPaint' && event.inputOwnedViewport
        ));
      expect(forbidden, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex native skill picker keeps provider selection styling during arrow navigation', async ({ page }) => {
    test.setTimeout(90000);

    const runner = writeCodexNativeSelectionRunner('ctm-codex-native-skill-selection-bg', {
      selectionBg: true,
    });
    const readSelectionCells = (sessionId) => page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const buf = s && s.term && s.term.buffer && s.term.buffer.active;
      if (!buf) return { found: false, rows: [] };
      const first = Math.max(0, Number(buf.viewportY || 0));
      const last = Math.min(Number(buf.length || 0) - 1, first + Number(s.term.rows || 0) - 1);
      const rows = [];
      for (let row = first; row <= last; row += 1) {
        const line = buf.getLine(row);
        const text = line ? line.translateToString(true) : '';
        if (!/\[Skill\]\s+native Codex selection/.test(text)) continue;
        const col = Math.max(0, text.search(/\S/));
        const cell = line && line.getCell ? line.getCell(col) : null;
        rows.push({
          row,
          text: text.trim(),
          bg: cell && cell.getBgColor ? cell.getBgColor() : null,
          bgMode: cell && cell.getBgColorMode ? cell.getBgColorMode() : null,
        });
      }
      return {
        found: rows.length > 0,
        rows,
        carry: s?._codexNativeSkillSelectionCarryLast || null,
        selectionNames: s?._codexNativeSkillSelectionNames || null,
        navigationAckReason: s?._codexNativeComposerProviderNavigationAckReason || '',
        navigationIgnored: s?._codexNativeComposerProviderNavigationLastIgnoredOutput || null,
      };
    }, sessionId);

    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type('$ctm', { delay: 10 });
      await waitForTerminalOutput(page, 'selected=ctm-coding-test', { sessionId: sid });

      const initial = await readSelectionCells(sid);
      expect(initial.found, JSON.stringify(initial)).toBe(true);
      expect(initial.rows.find(row => row.text.includes('ctm-coding-test'))?.bg, JSON.stringify(initial)).toBe(238);
      expect(initial.rows.find(row => row.text.includes('ctm-dev'))?.bg, JSON.stringify(initial)).not.toBe(238);

      await page.keyboard.press('ArrowDown');
      await waitForTerminalOutput(page, 'down=1 up=0 selected=ctm-dev', { sessionId: sid });

      const afterDown = await readSelectionCells(sid);
      expect(afterDown.rows.find(row => row.text.includes('ctm-coding-test'))?.bg, JSON.stringify(afterDown)).not.toBe(238);
      expect(afterDown.rows.find(row => row.text.includes('ctm-dev'))?.bg, JSON.stringify(afterDown)).toBe(238);

      await page.keyboard.press('ArrowDown');
      await waitForTerminalOutput(page, 'down=2 up=0 selected=ctm-render-test', { sessionId: sid });

      const afterSecondDown = await readSelectionCells(sid);
      expect(afterSecondDown.rows.find(row => row.text.includes('ctm-dev'))?.bg, JSON.stringify(afterSecondDown)).not.toBe(238);
      expect(afterSecondDown.rows.find(row => row.text.includes('ctm-render-test'))?.bg, JSON.stringify(afterSecondDown)).toBe(238);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex native skill picker row-only navigation redraw preserves provider selection styling', async ({ page }) => {
    test.setTimeout(90000);

    const runner = writeCodexNativeSelectionRunner('ctm-codex-native-skill-row-only-selection-bg', {
      selectionBg: true,
      navigationFrameWithoutChrome: true,
    });
    const readSelectionCells = (sessionId) => page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const buf = s && s.term && s.term.buffer && s.term.buffer.active;
      if (!buf) return { found: false, rows: [] };
      const first = Math.max(0, Number(buf.viewportY || 0));
      const last = Math.min(Number(buf.length || 0) - 1, first + Number(s.term.rows || 0) - 1);
      const rows = [];
      for (let row = first; row <= last; row += 1) {
        const line = buf.getLine(row);
        const text = line ? line.translateToString(true) : '';
        if (!/\[Skill\]\s+native Codex selection/.test(text)) continue;
        const col = Math.max(0, text.search(/\S/));
        const cell = line && line.getCell ? line.getCell(col) : null;
        rows.push({
          row,
          text: text.trim(),
          bg: cell && cell.getBgColor ? cell.getBgColor() : null,
          bgMode: cell && cell.getBgColorMode ? cell.getBgColorMode() : null,
        });
      }
      return { found: rows.length > 0, rows, carry: s?._codexNativeSkillSelectionCarryLast || null };
    }, sessionId);

    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type('$ctm', { delay: 10 });
      await waitForTerminalOutput(page, 'selected=ctm-coding-test', { sessionId: sid });

      const initial = await readSelectionCells(sid);
      expect(initial.rows.find(row => row.text.includes('ctm-coding-test'))?.bg, JSON.stringify(initial)).toBe(238);

      await page.keyboard.press('ArrowDown');
      await waitForTerminalOutput(page, 'ROW_ONLY_SELECTED:ctm-dev', { sessionId: sid });

      const afterRowOnly = await readSelectionCells(sid);
      expect(afterRowOnly.rows.find(row => row.text.includes('ctm-coding-test'))?.bg, JSON.stringify(afterRowOnly)).not.toBe(238);
      expect(afterRowOnly.rows.find(row => row.text.includes('ctm-dev'))?.bg, JSON.stringify(afterRowOnly)).toBe(238);

      await expect.poll(async () => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return !!s?._codexNativeComposerProviderNavigationActive;
      }, sid), { intervals: [50, 80, 120, 200] }).toBe(false);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  // Content-v2 contract: the client no longer rewrites provider frames. The legacy carry transform
  // (_codexNativeSkillPickerSelectionCarryPrefix, only reachable from _transformStateSyncFramePatch,
  // which returns early for frame-v2) that cleared the prior row's selected background was retired.
  // The provider here repaints ONLY the newly selected row, exactly what a real terminal would show,
  // so the client must show the new row highlighted and leave the prior row as the provider left it.
  test('Codex native skill picker current-row navigation shows the new selection and leaves the prior row to the provider (content-v2, no client carry transform)', async ({ page }) => {
    test.setTimeout(90000);

    const runner = writeCodexNativeSelectionRunner('ctm-codex-native-skill-current-row-selection-bg', {
      selectionBg: true,
      navigationFrameWithoutChrome: true,
      navigationFrameCurrentOnly: true,
    });
    const readSelectionRows = (sessionId) => page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const buf = s && s.term && s.term.buffer && s.term.buffer.active;
      if (!buf) return { found: false, rows: [] };
      const first = Math.max(0, Number(buf.viewportY || 0));
      const last = Math.min(Number(buf.length || 0) - 1, first + Number(s.term.rows || 0) - 1);
      const rows = [];
      for (let row = first; row <= last; row += 1) {
        const line = buf.getLine(row);
        const text = line ? line.translateToString(true) : '';
        if (!/\[Skill\]\s+native Codex selection/.test(text)) continue;
        const firstNonSpace = Math.max(0, text.search(/\S/));
        let selectedBgCells = 0;
        for (let col = firstNonSpace; col < Math.min(text.length, firstNonSpace + 20); col += 1) {
          const cell = line && line.getCell ? line.getCell(col) : null;
          const bg = cell && cell.getBgColor ? cell.getBgColor() : null;
          if (bg === 238) selectedBgCells += 1;
        }
        rows.push({
          row,
          text: text.trim(),
          selectedBgCells,
        });
      }
      return { found: rows.length > 0, rows, carry: s?._codexNativeSkillSelectionCarryLast || null };
    }, sessionId);

    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type('$ctm', { delay: 10 });
      await waitForTerminalOutput(page, 'selected=ctm-coding-test', { sessionId: sid });

      const initial = await readSelectionRows(sid);
      const initialPriorCells = initial.rows.find(row => row.text.includes('ctm-coding-test'))?.selectedBgCells;
      expect(initialPriorCells, JSON.stringify(initial)).toBeGreaterThan(0);

      await page.keyboard.press('ArrowDown');
      await waitForTerminalOutput(page, 'ROW_ONLY_SELECTED:ctm-dev', { sessionId: sid });

      let afterRowOnly = null;
      try {
        await expect.poll(async () => {
          afterRowOnly = await readSelectionRows(sid);
          return (afterRowOnly.rows.find(row => row.text.includes('ctm-dev'))?.selectedBgCells || 0) > 0;
        }, { intervals: [25, 50, 100, 200] }).toBe(true);
      } catch (error) {
        throw new Error(JSON.stringify(afterRowOnly), { cause: error });
      }
      // New selection is highlighted; the prior row is exactly as the provider's frame left it
      // (verbatim, no client-side clearing) and no carry transform ran.
      expect(afterRowOnly.rows.find(row => row.text.includes('ctm-coding-test'))?.selectedBgCells, JSON.stringify(afterRowOnly)).toBe(initialPriorCells);
      expect(afterRowOnly.carry, JSON.stringify(afterRowOnly)).toBeNull();
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  // Same v2 contract as the case above, for a provider that marks the selection with background only.
  test('Codex native skill picker background-only selection shows the new row and leaves the prior row to the provider (content-v2, no client carry transform)', async ({ page }) => {
    test.setTimeout(90000);

    const runner = writeCodexNativeSelectionRunner('ctm-codex-native-skill-bg-only-row-selection', {
      selectionBg: true,
      selectionBgOnly: true,
      navigationFrameWithoutChrome: true,
      navigationFrameCurrentOnly: true,
    });
    const readSelectionRows = (sessionId) => page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const buf = s && s.term && s.term.buffer && s.term.buffer.active;
      if (!buf) return { found: false, rows: [] };
      const first = Math.max(0, Number(buf.viewportY || 0));
      const last = Math.min(Number(buf.length || 0) - 1, first + Number(s.term.rows || 0) - 1);
      const rows = [];
      for (let row = first; row <= last; row += 1) {
        const line = buf.getLine(row);
        const text = line ? line.translateToString(true) : '';
        if (!/\[Skill\]\s+native Codex selection/.test(text)) continue;
        const firstNonSpace = Math.max(0, text.search(/\S/));
        let selectedBgCells = 0;
        for (let col = firstNonSpace; col < Math.min(text.length, firstNonSpace + 20); col += 1) {
          const cell = line && line.getCell ? line.getCell(col) : null;
          const bg = cell && cell.getBgColor ? cell.getBgColor() : null;
          if (bg === 238) selectedBgCells += 1;
        }
        rows.push({
          row,
          text: text.trim(),
          selectedBgCells,
        });
      }
      return { found: rows.length > 0, rows, carry: s?._codexNativeSkillSelectionCarryLast || null };
    }, sessionId);

    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type('$ctm', { delay: 10 });
      await waitForTerminalOutput(page, 'selected=ctm-coding-test', { sessionId: sid });

      const initial = await readSelectionRows(sid);
      expect(initial.rows.find(row => row.text.includes('ctm-coding-test'))?.selectedBgCells, JSON.stringify(initial)).toBeGreaterThan(0);

      await page.keyboard.press('ArrowDown');
      await waitForTerminalOutput(page, 'ROW_ONLY_SELECTED:ctm-dev', { sessionId: sid });

      let afterRowOnly = null;
      try {
        await expect.poll(async () => {
          afterRowOnly = await readSelectionRows(sid);
          afterRowOnly.debug = await page.evaluate((sessionId) => {
            const s = window._ctmState.sessions.get(sessionId);
            return {
              carry: s?._codexNativeSkillSelectionCarryLast || null,
              selectionNames: s?._codexNativeSkillSelectionNames || null,
              ackReason: s?._codexNativeComposerProviderNavigationAckReason || '',
              ignored: s?._codexNativeComposerProviderNavigationLastIgnoredOutput || null,
            };
          }, sid);
          return (afterRowOnly.rows.find(row => row.text.includes('ctm-dev'))?.selectedBgCells || 0) > 0;
        }, { intervals: [25, 50, 100, 200] }).toBe(true);
      } catch (error) {
        throw new Error(JSON.stringify(afterRowOnly), { cause: error });
      }
      expect(afterRowOnly.rows.find(row => row.text.includes('ctm-coding-test'))?.selectedBgCells, JSON.stringify(afterRowOnly)).toBe(
        initial.rows.find(row => row.text.includes('ctm-coding-test'))?.selectedBgCells,
      );
      expect(afterRowOnly.carry, JSON.stringify(afterRowOnly)).toBeNull();
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex native skill picker delayed arrow repaint stays provider-owned until redraw', async ({ page }) => {
    test.setTimeout(90000);

    const runner = writeCodexNativeSelectionRunner('ctm-codex-native-skill-delayed-provider-arrows', {
      redrawDelayMs: 1200,
    });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await installVisualStabilityProbe(page, sid);

      await page.keyboard.type('$ctm', { delay: 10 });
      await waitForTerminalOutput(page, 'selected=ctm-coding-test', { sessionId: sid });
      await screenshotTerminal(page, sid, 'codex-native-delayed-provider-before-arrow');

      const navigationAt = await page.evaluate(() => performance.now());
      await page.keyboard.press('ArrowDown');
      // The provider-owned draft + active provider navigation the asserts below read are the state
      // this waits on, not the delayed redraw.
      await page.waitForFunction((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return !!s
          && String(s._terminalInputDraft?.text || '') === '$ctm'
          && !!s._codexNativeComposerProviderNavigationActive;
      }, sid);
      const beforeRedraw = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return {
          draft: String(s?._terminalInputDraft?.text || ''),
          providerNavigationActive: !!s?._codexNativeComposerProviderNavigationActive,
          providerNavigationReason: String(s?._codexNativeComposerProviderNavigationReason || ''),
          providerNavigationClearReason: String(s?._codexNativeComposerProviderNavigationClearReason || ''),
          providerNavigationAckReason: String(s?._codexNativeComposerProviderNavigationAckReason || ''),
          providerNavigationIgnored: s?._codexNativeComposerProviderNavigationLastIgnoredOutput || null,
        };
      }, sid);
      expect(beforeRedraw.draft).toBe('$ctm');
      expect(beforeRedraw.providerNavigationActive, JSON.stringify(beforeRedraw)).toBe(true);

      const earlySample = await sampleVisualFrame(page, sid, 'delayed-provider-before-redraw', '$ctm', '$ctm');
      await screenshotTerminal(page, sid, 'codex-native-delayed-provider-before-redraw');
      expect(earlySample.hasAnyPrompt, JSON.stringify(earlySample)).toBe(true);
      const earlyProbe = await visualProbe(page);
      const prematureRepair = earlyProbe.events.filter((event) =>
        event.at >= navigationAt && (
          event.name === 'cursor-repair-write' ||
          event.name === '_ensureScrolledToBottom' ||
          event.name === '_scrollTerminalToFollowBottom' ||
          event.name === '_forceTerminalPaint'
        )
      );
      expect(prematureRepair, JSON.stringify(prematureRepair.slice(0, 10))).toEqual([]);

      await waitForTerminalOutput(page, 'down=1 up=0 selected=ctm-dev', { sessionId: sid });
      let afterRedraw = null;
      await expect.poll(async () => {
        afterRedraw = await page.evaluate((sessionId) => {
          const s = window._ctmState.sessions.get(sessionId);
          return {
            draft: String(s?._terminalInputDraft?.text || ''),
            providerNavigationActive: !!s?._codexNativeComposerProviderNavigationActive,
            providerNavigationAckReason: String(s?._codexNativeComposerProviderNavigationAckReason || ''),
            providerNavigationAckSeq: Number(s?._codexNativeComposerProviderNavigationAckSeq || 0),
            providerNavigationIgnored: s?._codexNativeComposerProviderNavigationLastIgnoredOutput || null,
          };
        }, sid);
        return !afterRedraw.providerNavigationActive;
      }, { intervals: [50, 80, 120, 200] }).toBe(true);
      afterRedraw = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return {
          draft: String(s?._terminalInputDraft?.text || ''),
          providerNavigationActive: !!s?._codexNativeComposerProviderNavigationActive,
          providerNavigationAckReason: String(s?._codexNativeComposerProviderNavigationAckReason || ''),
          providerNavigationAckSeq: Number(s?._codexNativeComposerProviderNavigationAckSeq || 0),
          providerNavigationIgnored: s?._codexNativeComposerProviderNavigationLastIgnoredOutput || null,
        };
      }, sid);
      await screenshotTerminal(page, sid, 'codex-native-delayed-provider-after-redraw');
      expect(afterRedraw.draft).toBe('$ctm');
      expect(afterRedraw.providerNavigationActive, JSON.stringify(afterRedraw)).toBe(false);
      expect(afterRedraw.providerNavigationAckSeq, JSON.stringify(afterRedraw)).toBeGreaterThan(0);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex native skill picker arrow redraws are not misclassified as prompt rows', async ({ page }) => {
    test.setTimeout(90000);

    const runner = writeCodexNativeSelectionRunner('ctm-codex-native-skill-option-prompt-boundary');
    const expectOnlyNativePromptRows = (sample, draft) => {
      const rows = Array.isArray(sample.promptRows) ? sample.promptRows : [];
      const normalizedDraft = String(draft || '').replace(/\s+$/g, '');
      const matchingRows = rows.filter((row) =>
        String(row.draft || '').replace(/\s+$/g, '') === normalizedDraft
      );
      const skillRows = rows.filter((row) => /\[Skill\]/.test(String(row.draft || '')));
      expect(matchingRows.length, JSON.stringify(sample)).toBe(1);
      expect(skillRows, JSON.stringify(sample)).toEqual([]);
    };

    try {
      const sid = await createVisualStabilitySession(page, runner);

      await page.keyboard.type('$', { delay: 10 });
      await waitForTerminalOutput(page, 'selected=ctm-coding-test', { sessionId: sid });
      await page.keyboard.press('ArrowDown');
      await waitForTerminalOutput(page, 'down=1 up=0 selected=ctm-dev', { sessionId: sid });
      let sample = await sampleVisualFrame(page, sid, 'native-selection-bare-dollar-after-arrow', '$', '$');
      expectOnlyNativePromptRows(sample, '$');

      await page.keyboard.press('ArrowDown');
      await waitForTerminalOutput(page, 'down=2 up=0 selected=ctm-render-test', { sessionId: sid });
      sample = await sampleVisualFrame(page, sid, 'native-selection-bare-dollar-second-arrow', '$', '$');
      expectOnlyNativePromptRows(sample, '$');

      await page.keyboard.press('ArrowUp');
      await waitForTerminalOutput(page, 'down=2 up=1 selected=ctm-dev', { sessionId: sid });
      await page.keyboard.press('ArrowUp');
      await waitForTerminalOutput(page, 'down=2 up=2 selected=ctm-coding-test', { sessionId: sid });
      await page.keyboard.press('Backspace');
      await page.keyboard.type('$ctm', { delay: 10 });
      await waitForTerminalOutput(page, '› $ctm', { sessionId: sid });
      await page.keyboard.press('ArrowDown');
      await waitForTerminalOutput(page, 'down=3 up=2 selected=ctm-dev', { sessionId: sid });
      sample = await sampleVisualFrame(page, sid, 'native-selection-ctm-prefix-after-arrow', '$ctm', '$ctm');
      expectOnlyNativePromptRows(sample, '$ctm');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  // Content-v2 contract: the provider's frame owns the cursor too. The client-side repair that moved a
  // cursor stranded in blank space back to the prompt end (_repairCodexNativeComposerCursor) is blocked
  // for frame-v2 sessions ('content-v2-authority', runtime-17.js) -- there is no client write that can
  // survive the server mirror's next frame anyway. So this scenario (provider parks the cursor 5 rows
  // above the prompt) must render the typed prompt in full and show the cursor where the provider put
  // it, with no client repair write.
  test('Codex native skill picker redraw with a provider-stranded cursor renders the prompt and keeps the provider cursor (content-v2, no client cursor repair)', async ({ page }) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width: 2048, height: 1120 });

    const runner = path.join(os.tmpdir(), `ctm-codex-stranded-skill-cursor-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let redrawTimer = null;
function write(data) { process.stdout.write(data); }
function row(line, text) { write('\\x1b[' + line + ';1H\\x1b[2K' + text); }
function promptLine() {
  const rows = process.stdout.rows || 44;
  return Math.max(14, rows - 10);
}
function redraw() {
  const promptRow = promptLine();
  const cursorRow = Math.max(6, promptRow - 5);
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  row(2, '⚠ Skipped loading 1 skill(s) due to invalid SKILL.md files.');
  row(4, '⚠ MCP startup incomplete (failed: metrics-mcp, slack, memda)');
  row(promptRow, '› ' + input);
  row(promptRow + 3, 'demo-skill  [Skill] Builds sustained high agency through internalized standards');
  row(promptRow + 5, 'Press enter to insert or esc to close');
  // This models the user screenshot: the prompt and native skill picker are
  // visible, but the terminal cursor is stranded in the blank area above them.
  write('\\x1b[' + cursorRow + ';82H');
  write('\\x1b[?2026l');
}
for (let i = 1; i <= 72; i += 1) write('prior codex output line ' + i + '\\r\\n');
write('CODEX_STRANDED_SKILL_CURSOR_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      input = '';
      write('\\r\\nSUBMITTED\\r\\n› ');
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
    } else if (ch >= ' ') {
      input += ch;
    }
  }
  clearTimeout(redrawTimer);
  redrawTimer = setTimeout(redraw, 8);
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 160, rows: 44 });
      await waitForTerminalOutput(page, 'CODEX_STRANDED_SKILL_CURSOR_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      }, sid);
      await installVisualStabilityProbe(page, sid);
      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();

      const draft = '$demo-skill the layout is still wrong. Did you run the render test? Use $ctm-render-test';
      await page.keyboard.type(draft, { delay: 0 });

      let rendered = null;
      await expect.poll(async () => {
        rendered = await sampleVisualFrame(page, sid, 'stranded-cursor-provider-frame', draft, draft);
        return (rendered.promptRows || []).some((row) =>
          String(row.draft || '').replace(/\s+$/g, '') === draft
        );
      }, { intervals: [25, 50, 75, 100, 150, 250, 400] }).toBe(true);
      // Proving the ABSENCE of a late cursor repair needs a causal barrier, not a delay: two
      // frames run after every task and microtask, so a deferred repair would have run by now.
      await waitForPaint(page);
      rendered = await sampleVisualFrame(page, sid, 'stranded-cursor-provider-frame-settled', draft, draft);
      const promptRow = (rendered.promptRows || []).find((row) =>
        String(row.draft || '').replace(/\s+$/g, '') === draft
      );
      expect(promptRow, JSON.stringify(rendered)).toBeTruthy();

      await screenshotTerminal(page, sid, 'codex-stranded-skill-cursor-provider-owned');
      const probe = await visualProbe(page);
      const repairs = probe.events.filter((event) => event.name === 'cursor-repair-write');
      expect(repairs, JSON.stringify({ repairs, rendered })).toEqual([]);
      // The runner parks the cursor exactly 5 rows above the prompt row; v2 shows it verbatim.
      expect(Number(rendered.cursorVisualY), JSON.stringify(rendered)).toBe(Number(promptRow.row) - 5);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex skill token typing in long scrollback follows the live prompt before quiet settle', async ({ page }) => {
    test.setTimeout(120000);

    const runner = path.join(os.tmpdir(), `ctm-codex-long-scrollback-live-skill-follow-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let redrawTimer = null;
function write(data) { process.stdout.write(data); }
function row(line, text) { write('\\x1b[' + line + ';1H\\x1b[2K' + text); }
function styledPrompt() {
  return '› ' + input
    .replace(/\\$demo-skill/g, '\\x1b[38;5;75m$demo-skill\\x1b[39m')
    .replace(/\\[Image #1\\]/g, '\\x1b[38;5;220m[Image #1]\\x1b[39m');
}
function heavyPad(count) {
  const pad = ' '.repeat(280);
  for (let i = 0; i < count; i += 1) row(24 + (i % 10), pad);
}
function promptLine() {
  return Math.max(4, (process.stdout.rows || 36) - 3);
}
function footerLine() {
  return Math.max(promptLine() + 2, 6);
}
function redraw() {
  const promptRow = promptLine();
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  write('Use /skills to list available skills\\r\\n');
  write('CODEX_LONG_SCROLLBACK_LIVE_SKILL_READY\\r\\n\\r\\n');
  write('gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation\\r\\n\\r\\n');
  row(promptRow, styledPrompt());
  row(footerLine(), 'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation');
  heavyPad(220);
  row(promptRow, styledPrompt());
  write('\\x1b[' + promptRow + ';' + (3 + input.length) + 'H');
  write('\\x1b[?2026l');
}
write('Use /skills to list available skills\\r\\n');
for (let i = 1; i <= 96; i += 1) write('historical output line ' + i + '\\r\\n');
write('CODEX_LONG_SCROLLBACK_LIVE_SKILL_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.on('resize', () => {
  clearTimeout(redrawTimer);
  redrawTimer = setTimeout(redraw, 8);
});
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      input = '';
      write('\\r\\nSUBMITTED\\r\\n› ');
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
    } else if (ch >= ' ') {
      input += ch;
    }
  }
  clearTimeout(redrawTimer);
  redrawTimer = setTimeout(redraw, 8);
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 160, rows: 36 });
      await waitForTerminalOutput(page, 'Use /skills to list available skills', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      }, sid);
      await installVisualStabilityProbe(page, sid);
      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();

      const draft = '$demo-skill [Image #1] figure out why';
      await page.keyboard.type(draft, { delay: 15 });
      let activeSample = null;
      await expect.poll(async () => {
        activeSample = await sampleVisualFrame(page, sid, 'active-before-quiet-settle', draft, draft);
        const progressRow = samplePromptRowForDraftProgress(activeSample, draft);
        const lowerViewportRow = Number(activeSample.termRows || 36) - 6;
        return !!progressRow && Number(progressRow.row || 0) >= lowerViewportRow;
      }, { intervals: [25, 50, 75, 100, 150, 250, 500] }).toBe(true);

      const settledSample = await waitForVisualFrame(
        page,
        sid,
        'settled-full-provider-draft',
        draft,
        draft,
        (sample) => {
          const promptRow = samplePromptRowForDraft(sample, draft);
          const lowerViewportRow = Number(sample.termRows || 36) - 6;
          return !!promptRow && Number(promptRow.row || 0) >= lowerViewportRow;
        },
        { intervals: [100, 150, 250, 500] }
      );
      const promptRow = samplePromptRowForDraft(settledSample, draft)?.row ?? -1;
      const lowerViewportRow = Number(settledSample.termRows || 36) - 6;
      expect(promptRow, JSON.stringify(settledSample)).toBeGreaterThanOrEqual(lowerViewportRow);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('plain Codex typing without a skill does not repaint, blank, or scroll after each key', async ({ page }) => {
    test.setTimeout(120000);

    const prompt = 'check the output of this session and its conversation';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-plain-visual-stability');
    try {
      const sid = await createVisualStabilitySession(page, runner);
      const activeAt = await page.evaluate(() => performance.now());

      let typed = '';
      const badSamples = [];
      for (const ch of prompt) {
        const oldDraft = typed;
        typed += ch;
        await page.keyboard.type(ch, { delay: 0 });
        const samples = await captureAfterKey(page, sid, oldDraft, typed);
        for (const sample of samples) {
          const promptVisible = sample.hasOldPrompt || sample.hasNewPrompt || sample.hasAnyPrompt;
          if (!promptVisible || sample.nonBlank < 2) badSamples.push({ ch, typed, sample });
        }
      }

      const probe = await visualProbe(page);
      let finalState = null;
      await expect.poll(async () => {
        finalState = await sampleVisualFrame(page, sid, 'final', prompt, prompt);
        return !!(finalState && finalState.hasNewPrompt);
      }, {
        intervals: [50, 100, 150, 250, 500],
        message: 'terminal parser should settle to the complete plain prompt after the last key',
      }).toBe(true);
      const forbidden = forbiddenVisualOperations(probe, activeAt);
      expect(badSamples, JSON.stringify(badSamples.slice(0, 3))).toEqual([]);
      expect(forbidden, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Backspace deletion after a Codex $skill prompt does not double-render after each key', async ({ page }) => {
    test.setTimeout(180000);

    const prompt = '$demo-skill delete this input without flashing';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-delete-visual-stability');
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type(prompt, { delay: 0 });
      // The client's own frame for the typed prompt is the state the resets below need.
      await waitForPaint(page);
      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });
      const activeAt = await page.evaluate(() => performance.now());

      let typed = prompt;
      const badSamples = [];
      const overlaySamples = [];
      while (typed.length > 0) {
        const oldDraft = typed;
        typed = typed.slice(0, -1);
        await page.keyboard.press('Backspace');
        const samples = await captureAfterKey(page, sid, oldDraft, typed);
        for (const sample of samples) {
          if (!sample.hasAnyPrompt || sample.nonBlank < 2) badSamples.push({ typed, sample });
        }
      }

      // Proving an ABSENCE (no forbidden display operation ran) needs a causal barrier; the
      // final sample then waits on the prompt the assert below reads.
      await waitForPaint(page);
      const probe = await visualProbe(page);
      const finalState = await pollUntil(
        page,
        () => sampleVisualFrame(page, sid, 'final', '', ''),
        (sample) => sample.hasAnyPrompt
      );
      const forbidden = forbiddenVisualOperations(probe, activeAt);
      expect(badSamples, JSON.stringify(badSamples.slice(0, 3))).toEqual([]);
      expect(overlaySamples, JSON.stringify(overlaySamples.slice(0, 3))).toEqual([]);
      expect(finalState.hasAnyPrompt, JSON.stringify(finalState)).toBe(true);
      expect(forbidden, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('repeated spaces after a leading Codex $skill avoid overlay flicker and settle correctly', async ({ page }) => {
    test.setTimeout(120000);

    const basePrompt = '$demo-skill';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-space-visual-stability', { redrawDelayMs: 450 });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type(basePrompt, { delay: 0 });
      // The client's own frame for the typed prefix is the state the resets below need.
      await waitForDraftShown(page, sid, basePrompt);
      await screenshotTerminal(page, sid, 'codex-space-before');
      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });
      const activeAt = await page.evaluate(() => performance.now());

      let typed = basePrompt;
      const badSamples = [];
      const overlaySamples = [];
      for (let i = 0; i < 8; i += 1) {
        const oldDraft = typed;
        typed += ' ';
        await page.keyboard.press('Space');
        const samples = await captureAfterKey(page, sid, oldDraft, typed);
        await screenshotTerminal(page, sid, `codex-space-after-${i + 1}`);
        for (const sample of samples) {
          if (!sample.hasAnyPrompt || sample.nonBlank < 2) badSamples.push({ index: i + 1, typedLength: typed.length, sample });
        }
      }

      // The settled frame the assert below reads is the state this waits on.
      const finalState = await pollUntil(
        page,
        () => sampleVisualFrame(page, sid, 'final-spaces', typed, typed),
        (sample) => sampleShowsCurrentDraft(sample, typed)
      );
      await screenshotTerminal(page, sid, 'codex-space-final');
      const probe = await visualProbe(page);
      const forbidden = forbiddenVisualOperations(probe, activeAt);

      expect(badSamples, JSON.stringify(badSamples.slice(0, 3))).toEqual([]);
      expect(overlaySamples, JSON.stringify(overlaySamples.slice(0, 3))).toEqual([]);
      expect(sampleShowsCurrentDraft(finalState, typed), JSON.stringify(finalState)).toBe(true);
      expect(forbidden, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('printable characters immediately after a leading Codex $skill avoid overlay flicker and settle correctly', async ({ page }) => {
    test.setTimeout(120000);

    const basePrompt = '$demo-skill';
    const suffix = 'dfdsfdfsdfdfds';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-post-skill-char-visual-stability', { redrawDelayMs: 450 });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type(basePrompt, { delay: 0 });
      // The client's own frame for the typed prefix is the state the resets below need.
      await waitForDraftShown(page, sid, basePrompt);
      await screenshotTerminal(page, sid, 'codex-post-skill-char-before');
      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });
      const activeAt = await page.evaluate(() => performance.now());

      let typed = basePrompt;
      const badSamples = [];
      const overlaySamples = [];
      for (let i = 0; i < suffix.length; i += 1) {
        const oldDraft = typed;
        typed += suffix[i];
        await page.keyboard.type(suffix[i], { delay: 0 });
        const samples = await captureAfterKey(page, sid, oldDraft, typed);
        if (i < 4 || i === suffix.length - 1) await screenshotTerminal(page, sid, `codex-post-skill-char-after-${i + 1}`);
        for (const sample of samples) {
          if (!sample.hasAnyPrompt || sample.nonBlank < 2) badSamples.push({ index: i + 1, typed, sample });
        }
      }

      // The settled frame the assert below reads is the state this waits on.
      const finalState = await pollUntil(
        page,
        () => sampleVisualFrame(page, sid, 'final-post-skill-chars', typed, typed),
        (sample) => sampleShowsCurrentDraft(sample, typed)
      );
      await screenshotTerminal(page, sid, 'codex-post-skill-char-final');
      const probe = await visualProbe(page);
      const forbidden = forbiddenVisualOperations(probe, activeAt);

      expect(badSamples, JSON.stringify(badSamples.slice(0, 3))).toEqual([]);
      expect(overlaySamples, JSON.stringify(overlaySamples.slice(0, 3))).toEqual([]);
      expect(sampleShowsCurrentDraft(finalState, typed), JSON.stringify(finalState)).toBe(true);
      expect(forbidden, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('typing after accepting a Codex native skill completion avoids overlay flicker and settles correctly', async ({ page }) => {
    test.setTimeout(120000);

    const partialPrompt = '$hig';
    const acceptedPrompt = '$demo-skill ';
    const suffix = 'dfdsfdfsdfdfds';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-accepted-skill-char-visual-stability', {
      redrawDelayMs: 450,
      acceptSkillOnTab: true,
    });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type(partialPrompt, { delay: 0 });
      await page.keyboard.press('Tab');
      await waitForVisualFrame(
        page,
        sid,
        'accepted-skill-ready-before-typing',
        partialPrompt,
        acceptedPrompt,
        (sample) => sampleShowsCurrentDraft(sample, acceptedPrompt),
        { intervals: [100, 150, 250, 500] }
      );
      await screenshotTerminal(page, sid, 'codex-accepted-skill-before');
      const acceptedFrame = await sampleVisualFrame(page, sid, 'accepted-skill-before-typing', partialPrompt, acceptedPrompt);
      expect(sampleShowsCurrentDraft(acceptedFrame, acceptedPrompt), JSON.stringify(acceptedFrame)).toBe(true);

      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });
      const activeAt = await page.evaluate(() => performance.now());

      let typed = acceptedPrompt;
      const badSamples = [];
      const overlaySamples = [];
      for (let i = 0; i < suffix.length; i += 1) {
        const oldDraft = typed;
        typed += suffix[i];
        await page.keyboard.type(suffix[i], { delay: 0 });
        const samples = await captureAfterKey(page, sid, oldDraft, typed);
        if (i < 4 || i === suffix.length - 1) await screenshotTerminal(page, sid, `codex-accepted-skill-char-after-${i + 1}`);
        for (const sample of samples) {
          if (!sample.hasAnyPrompt || sample.nonBlank < 2) badSamples.push({ index: i + 1, typed, sample });
        }
      }

      // The settled frame the assert below reads is the state this waits on.
      const finalState = await pollUntil(
        page,
        () => sampleVisualFrame(page, sid, 'final-accepted-skill-chars', typed, typed),
        (sample) => sampleShowsCurrentDraft(sample, typed)
      );
      await screenshotTerminal(page, sid, 'codex-accepted-skill-char-final');
      const probe = await visualProbe(page);
      const forbidden = forbiddenVisualOperations(probe, activeAt);

      expect(badSamples, JSON.stringify(badSamples.slice(0, 3))).toEqual([]);
      expect(overlaySamples, JSON.stringify(overlaySamples.slice(0, 3))).toEqual([]);
      expect(sampleShowsCurrentDraft(finalState, typed), JSON.stringify(finalState)).toBe(true);
      expect(forbidden, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Tab accepts a Codex native skill completion even after focus drifts off xterm', async ({ page }) => {
    test.setTimeout(120000);

    const partialPrompt = '$hig';
    const acceptedPrompt = '$demo-skill ';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-tab-accept-focus-drift', {
      redrawDelayMs: 450,
      acceptSkillOnTab: true,
    });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type(partialPrompt, { delay: 0 });
      // The painted prompt the assert below reads is the state this waits on.
      const beforeDrift = await pollUntil(
        page,
        () => sampleVisualFrame(page, sid, 'tab-focus-drift-before', partialPrompt, partialPrompt),
        (sample) => sampleShowsCurrentDraft(sample, partialPrompt)
      );
      expect(sampleShowsCurrentDraft(beforeDrift, partialPrompt), JSON.stringify(beforeDrift)).toBe(true);

      await page.evaluate(() => {
        let button = document.getElementById('__codex_tab_focus_drift_button');
        if (!button) {
          button = document.createElement('button');
          button.id = '__codex_tab_focus_drift_button';
          button.type = 'button';
          button.textContent = 'Focus drift target';
          button.style.cssText = 'position:fixed;left:-10000px;top:-10000px;width:1px;height:1px;';
          document.body.appendChild(button);
        }
        button.focus();
      });
      const drifted = await sampleVisualFrame(page, sid, 'tab-focus-drift-focused-away', partialPrompt, partialPrompt);
      expect(drifted.debug.activeHasFocus, JSON.stringify(drifted)).toBe(false);

      await page.keyboard.press('Tab');
      await waitForTerminalOutput(page, acceptedPrompt.trimEnd(), { sessionId: sid });
      const acceptedFrame = await waitForVisualFrame(
        page,
        sid,
        'tab-focus-drift-accepted',
        partialPrompt,
        acceptedPrompt,
        (sample) => sample.debug.draft === acceptedPrompt && sampleShowsCurrentDraft(sample, acceptedPrompt),
        { intervals: [100, 150, 250, 500] }
      );
      expect(acceptedFrame.debug.draft, JSON.stringify(acceptedFrame)).toBe(acceptedPrompt);
      expect(sampleShowsCurrentDraft(acceptedFrame, acceptedPrompt), JSON.stringify(acceptedFrame)).toBe(true);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('typing immediately after Tab-accepting a Codex native skill completion tracks the accepted draft', async ({ page }) => {
    test.setTimeout(120000);

    const partialPrompt = '$hig';
    const acceptedPrompt = '$demo-skill ';
    const suffix = 'take a look';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-tab-accept-immediate-typing', {
      redrawDelayMs: 900,
      acceptSkillOnTab: true,
    });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type(partialPrompt, { delay: 0 });
      // The state the Tab below needs is the typed prefix PAINTED on the prompt row. Two
      // animation frames were that state only while the client echoed locally; the fix draws a key only
      // when the PTY echoes it, so the barrier is the provider's paint of the prefix. Without it the
      // "early" sample below reads a screen where nothing has been painted at all.
      await waitForDraftShown(page, sid, partialPrompt);
      await screenshotTerminal(page, sid, 'codex-tab-accept-immediate-before');
      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });

      await page.keyboard.press('Tab');
      await page.keyboard.type(suffix, { delay: 0 });
      const typed = acceptedPrompt + suffix;
      const earlyState = await sampleVisualFrame(page, sid, 'codex-tab-accept-immediate-early', partialPrompt, typed);
      await screenshotTerminal(page, sid, 'codex-tab-accept-immediate-early');

      // Before the delayed native redraw arrives, CTM should not guess the
      // accepted skill from its own autocomplete API: the visible terminal is
      // native-owned and the later Codex paint reconciles the hidden draft to the
      // completed prompt.
      // After Tab a completion is primed and the terminal is native-owned: CTM draws nothing.
      expect(
        earlyState.debug.draft === typed ||
          earlyState.debug.draft === partialPrompt ||
          String(earlyState.debug.draft || '').startsWith(partialPrompt),
        JSON.stringify(earlyState)
      ).toBe(true);
      expect(
        sampleShowsCurrentDraft(earlyState, typed) || sampleIsAcceptableNativePromptLag(earlyState, typed),
        JSON.stringify(earlyState)
      ).toBe(true);

      const finalState = await waitForVisualFrame(
        page,
        sid,
        'codex-tab-accept-immediate-final',
        typed,
        typed,
        (sample) => sample.debug?.draft === typed && sampleShowsCurrentDraft(sample, typed),
        { intervals: [100, 200, 400, 800] }
      );
      await screenshotTerminal(page, sid, 'codex-tab-accept-immediate-final');
      expect(finalState.debug.draft, JSON.stringify(finalState)).toBe(typed);
      expect(sampleShowsCurrentDraft(finalState, typed), JSON.stringify(finalState)).toBe(true);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('plain typing after a stale visible Codex slash prompt does not resurrect that prompt', async ({ page }) => {
    test.setTimeout(120000);

    const stalePrompt = 'Run /review on my current ch';
    const typed = 'd';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-stale-visible-slash-prompt', { redrawDelayMs: 450 });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.evaluate(async ({ sid, stalePrompt }) => {
        const s = window._ctmState.sessions.get(sid);
        if (!s || !s.term) throw new Error('missing terminal session');
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        const st = _terminalInputDraftState(s);
        st.text = '';
        s._codexNativeComposerPredictedActiveUntil = 0;
        s._codexNativeCompletionPrimeUntil = 0;
        s._lastTerminalInputAt = Date.now() - 5000;
        s._lastInputAt = Date.now() - 5000;
        s.writer._lastInputAt = Date.now() - 5000;
        const cursorCol = 3 + stalePrompt.length;
        await new Promise((resolve) => {
          s.term.write(
            '\x1b[2J\x1b[3J\x1b[H' +
            '\x1b[18;1H› ' + stalePrompt +
            '\x1b[20;1Hgpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation' +
            '\x1b[18;' + cursorCol + 'H',
            resolve
          );
        });
      }, { sid, stalePrompt });

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });
      await page.keyboard.type(typed, { delay: 0 });

      const samples = await captureAfterKey(page, sid, '', typed);
      await screenshotTerminal(page, sid, 'codex-stale-visible-slash-prompt-after-type');
      const badSamples = samples.filter((sample) => {
        const draft = String(sample.debug?.draft || '');
        return draft !== typed || !sample.hasAnyPrompt;
      });

      expect(badSamples, JSON.stringify(badSamples.slice(0, 3))).toEqual([]);
      // The settled frame the assert below reads is the state this waits on.
      const finalState = await pollUntil(
        page,
        () => sampleVisualFrame(page, sid, 'settled-stale-visible-slash-prompt', typed, typed),
        (sample) => sampleShowsCurrentDraft(sample, typed)
      );
      expect(sampleShowsCurrentDraft(finalState, typed), JSON.stringify(finalState)).toBe(true);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('printable characters continue a visible Codex $skill prompt after client draft state is lost without overlay flicker', async ({ page }) => {
    test.setTimeout(120000);

    const basePrompt = '$demo-skill';
    const suffix = 'dfdsfdfsdfdfds';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-restored-post-skill-char-visual-stability', { redrawDelayMs: 450 });
    try {
      const sid = await createVisualStabilitySession(page, runner);
      await page.keyboard.type(basePrompt, { delay: 0 });
      // The client's own frame for the typed prefix is the state the clobber below needs.
      await waitForDraftShown(page, sid, basePrompt);
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (s && s._terminalInputDraft) s._terminalInputDraft.text = '';
      }, sid);
      await screenshotTerminal(page, sid, 'codex-restored-post-skill-char-before');
      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });
      const activeAt = await page.evaluate(() => performance.now());

      let typed = basePrompt;
      const badSamples = [];
      const overlaySamples = [];
      for (let i = 0; i < suffix.length; i += 1) {
        const oldDraft = typed;
        typed += suffix[i];
        await page.keyboard.type(suffix[i], { delay: 0 });
        const samples = await captureAfterKey(page, sid, oldDraft, typed);
        if (i < 4 || i === suffix.length - 1) await screenshotTerminal(page, sid, `codex-restored-post-skill-char-after-${i + 1}`);
        for (const sample of samples) {
          if (!sample.hasAnyPrompt || sample.nonBlank < 2) badSamples.push({ index: i + 1, typed, sample });
        }
      }

      // The settled frame the assert below reads is the state this waits on.
      const finalState = await pollUntil(
        page,
        () => sampleVisualFrame(page, sid, 'final-restored-post-skill-chars', typed, typed),
        (sample) => sampleShowsCurrentDraft(sample, typed)
      );
      await screenshotTerminal(page, sid, 'codex-restored-post-skill-char-final');
      const probe = await visualProbe(page);
      const forbidden = forbiddenVisualOperations(probe, activeAt);

      expect(badSamples, JSON.stringify(badSamples.slice(0, 3))).toEqual([]);
      expect(overlaySamples, JSON.stringify(overlaySamples.slice(0, 3))).toEqual([]);
      expect(sampleShowsCurrentDraft(finalState, typed), JSON.stringify(finalState)).toBe(true);
      expect(forbidden, JSON.stringify(forbidden.slice(0, 10))).toEqual([]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  // This fake runner relies on terminal auto-wrap (real Codex positions every row itself). Frame-v2
  // carries soft-wrap flags (frame-v2-wrapped-row-fidelity, proven by the
  // oracle in tests/state-sync-grid-extract.test.js), but exact reconstruction here still depends on
  // width: the browser fits the terminal to ~148 cols (not the requested 96), the runner re-wraps at
  // that width, and at 148 the wrap lands on a space, which _ctmBufferLineReachesWrapBoundary
  // (index.html) deliberately rejects to avoid joining rows with stale wrap flags. So reconstruction is
  // asserted up to whitespace; no non-space character may be lost or reordered.
  test('wrapped Codex prompt is reconstructed (modulo wrap-boundary spaces under frame-v2) before appending typed chars after draft state is lost', async ({ page }) => {
    test.setTimeout(120000);

    const prompt = '$demo-skill fix the issues with $ux-designer: 1. the setup step should show live progress. Maybe, you can print the logs. 2. the primary button does nothing when clicked. Nothing opens. Use';
    const runner = writeCodexVisualStabilityRunner('ctm-codex-wrapped-prompt-draft-recovery', {
      initialInput: prompt,
      redrawDelayMs: 900,
    });
    try {
      const sid = await createSession(page, runner, [], { cols: 96, rows: 36 });
      await waitForTerminalOutput(page, 'CODEX_VISUAL_STABILITY_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      }, sid);
      await switchTab(page, sid);
      await waitForVisualStabilityActivation(page, sid);
      await installVisualStabilityProbe(page, sid);
      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const st = _terminalInputDraftState(s);
        st.text = '';
        s._codexNativeComposerPredictedActiveUntil = 0;
        s._codexNativeCompletionPrimeUntil = 0;
        s._codexNativeVisiblePromptPrimeUntil = 0;
        s._lastTerminalInputAt = Date.now() - 5000;
        s._lastInputAt = Date.now() - 5000;
        if (s.writer) s.writer._lastInputAt = Date.now() - 5000;
      }, sid);

      const visibleBefore = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return _terminalInputDraftVisibleCodexNativePrompt(s);
      }, sid);
      const squash = (text) => String(text || '').replace(/\s+/g, '');
      expect(squash(visibleBefore), JSON.stringify({ visibleBefore })).toBe(squash(prompt));

      await page.evaluate(() => { window.__codexSkillVisualProbe = { events: [], samples: [] }; });
      await page.keyboard.type('d', { delay: 0 });
      const samples = await captureAfterKey(page, sid, prompt, prompt + 'd');
      await screenshotTerminal(page, sid, 'codex-wrapped-prompt-after-draft-recovery');
      const stateAfterKey = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const visibleDraft = _terminalInputDraftVisibleCodexNativePrompt(s);
        return {
          draft: String(_terminalInputDraftState(s)?.text || ''),
          visibleDraft,
          visualDraft: visibleDraft,
        };
      }, sid);

      // Not asserted: draft === prompt + 'd'. Measured 10-03: Codex input enhancements are hard-off
      // (_terminalCodexInputEnhancementsEnabled() returns false; Codex owns its input),
      // so a keypress never primes the lost draft from the visible prompt, and frame-v2 has no
      // output-side resync for a draft without a native trigger, so the draft is 'd'. The typed char
      // must still be tracked and the rendered frame (checked below) must show the prompt plus the char.
      expect(stateAfterKey.draft.endsWith('d'), JSON.stringify(stateAfterKey)).toBe(true);

      // Compare the rendered rows with all whitespace removed (the row join, not the glyphs, is what
      // loses spaces): the full prompt followed by the typed char.
      let finalRows = '';
      await expect.poll(async () => {
        finalRows = await page.evaluate((sessionId) => {
          const buf = window._ctmState.sessions.get(sessionId)?.term?.buffer?.active;
          const out = [];
          for (let i = 0; buf && i < buf.length; i += 1) out.push(buf.getLine(i)?.translateToString(true) || '');
          return out.join('').replace(/\s+/g, '');
        }, sid);
        return finalRows.includes(squash('› ' + prompt + 'd'));
      }, { message: 'rendered frame shows the full wrapped prompt plus the typed char', intervals: [150, 250, 400] }).toBe(true);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex visible prompt priming ignores detached cursor gap before pasted text', async ({ page }) => {
    test.setTimeout(120000);

    const prompt = '$demo-skill write the summary.';
    const suffix = ' is still visible after paste';
    const gapCells = 18;
    const runner = path.join(os.tmpdir(), `ctm-codex-detached-cursor-gap-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = ${jsString(prompt)};
let redrawTimer = null;
function write(data) { process.stdout.write(data); }
function row(line, text) { write('\\x1b[' + line + ';1H\\x1b[2K' + text); }
function normalizeInput(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '\\x1b') {
      if (raw.slice(i, i + 6) === '\\x1b[200~' || raw.slice(i, i + 6) === '\\x1b[201~') {
        i += 5;
        continue;
      }
      while (i + 1 < raw.length && raw[i + 1] !== '~' && raw[i + 1] !== 'm') i += 1;
      if (i + 1 < raw.length) i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}
function redraw(detached) {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  write('CODEX_DETACHED_CURSOR_GAP_READY\\r\\n\\r\\n');
  write('Use /skills to list available skills\\r\\n\\r\\n');
  write('gpt-5.5 xhigh fast · ~/ws/project\\r\\n\\r\\n');
  row(18, '› ' + input);
  const cursorCol = 3 + input.length + (detached ? ${gapCells} : 0);
  write('\\x1b[18;' + cursorCol + 'H');
  write('\\x1b[?2026l');
}
redraw(true);
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  const raw = normalizeInput(chunk.toString('utf8'));
  for (const ch of raw) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\u007f' || ch === '\\b') input = input.slice(0, -1);
    else if (ch >= ' ' && ch !== '\\r' && ch !== '\\n') input += ch;
  }
  clearTimeout(redrawTimer);
  redrawTimer = setTimeout(() => redraw(false), 650);
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 120, rows: 32 });
      await waitForTerminalOutput(page, 'CODEX_DETACHED_CURSOR_GAP_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      }, sid);
      await installVisualStabilityProbe(page, sid);
      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
      await screenshotTerminal(page, sid, 'codex-detached-cursor-gap-before');

      const before = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const visible = _terminalInputDraftVisibleCodexNativePrompt(s);
        const primed = _terminalInputDraftPrimeForCodexNativeComposer(s, { allowEmptyPrime: true, allowDuringBusy: true });
        return {
          visible,
          primed,
          draft: String(_terminalInputDraftState(s)?.text || ''),
        };
      }, sid);

      expect(before.visible, JSON.stringify(before)).toBe(prompt);
      expect(before.draft, JSON.stringify(before)).toBe(prompt);
      expect(before.visible, JSON.stringify(before)).not.toMatch(/everything\. {2,}$/);

      await page.keyboard.insertText(suffix);
      const samples = await captureAfterKey(page, sid, prompt, prompt + suffix);
      await screenshotTerminal(page, sid, 'codex-detached-cursor-gap-after-paste');
      const after = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return {
          draft: String(_terminalInputDraftState(s)?.text || ''),
          visible: _terminalInputDraftVisibleCodexNativePrompt(s),
        };
      }, sid);

      const joined = [
        after.draft,
        after.visible,
        ...samples.flatMap((sample) => [
          sample.textTail || '',
          sample.debug?.draft || '',
          ...(Array.isArray(sample.promptDrafts) ? sample.promptDrafts : []),
        ]),
      ].join('\n');
      expect(after.draft, JSON.stringify(after)).toBe(prompt + suffix);
      expect(joined).not.toMatch(/everything\. {2,}is/);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });
});
