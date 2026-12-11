// @ts-check
'use strict';

// The pinned prompt header in a real browser. A fake alt-screen Claude agent
// (the REAL `claude`-named PATH binary the render harness publishes, same as unified-history-scroll.spec.js), a synthetic Claude
// transcript of 6 prompts each followed by a 60-line answer, and the continuous reader opened by a real wheel-up. The header is
// `.ctm-reader-prompt-header` (hidden attribute, spans `-glyph` / `-text`) inside the tab's container.
//
// The harness pieces (createAltScreenClaudeAgent, the transcript-fixture registration, waitForCompactBoundaryAnchor) are copied from
// unified-history-scroll.spec.js, trimmed to what this file uses: that spec exports nothing.

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { getServerInfo } = require('../helpers/dev-server');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
  wheel,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const ROWS = 24;
const TURNS = 6;
const ANSWER_LINES = 60;

/** The real fake agent (see unified-history-scroll.spec.js createAltScreenClaudeAgent for the long form of every step). */
async function createAltScreenAgent(page, agent) {
  const sid = await createSession(page, agent, [], {
    cols: 100, rows: ROWS,
    env: {
      CTM_FAKE_CLAUDE_ALT_TRANSCRIPT: '1',
      CTM_FAKE_CLAUDE_ALT_ROWS: String(ROWS),
      CTM_FAKE_CLAUDE_ALT_TOTAL: '300',
    },
  });
  await waitForTerminalOutput(page, 'LINE_0299', { sessionId: sid });
  const reclassify = () => page.evaluate(({ id, agentName }) => {
    const s = window._ctmState.sessions.get(id);
    s.meta = { ...(s.meta || {}), agentType: agentName, cmd: agentName };
    s.agentType = agentName; s.cmd = agentName;
  }, { id: sid, agentName: agent });
  await reclassify();
  await page.reload();
  await expect.poll(() => page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    const b = s?.term?.buffer?.active;
    return b && { type: b.type, baseY: b.baseY, mouse: s.term._core?.coreMouseService?.activeProtocol || 'NONE' };
  }, sid)).toMatchObject({ type: 'alternate', baseY: 0, mouse: 'NONE' });
  // The pane grid converges on its fit (claim -> PTY resize -> next frame) before anything reads a live screen.
  await expect.poll(() => page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    const fit = s && s.fitAddon && s.fitAddon.proposeDimensions();
    return !!(fit && s.term.rows === Math.floor(fit.rows) && s.term.cols === Math.floor(fit.cols) && !s._terminalGeometryClaimAwaitingV2);
  }, sid), { message: 'the pane grid never converged on its fit after the reload' }).toBe(true);
  await reclassify();
  return sid;
}

function insertTranscriptFile(sid, source, provider, offsetIsSize) {
  const stat = fs.statSync(source);
  const db = new Database(path.join(getServerInfo().dataDir, 'task-manager.db'), { fileMustExist: true });
  try {
    db.prepare(`INSERT INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, dev, ino, size, offset, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ok')`).run(source, sid, sid, provider, String(stat.dev), String(stat.ino), stat.size, offsetIsSize ? stat.size : 0);
  } finally {
    db.close();
  }
}

/** A Claude JSONL: TURNS prompts `Question n: header probe n`, each answered by ANSWER_LINES lines `Answer n line k`, then a compact
 * boundary and its summary record (the reader refuses to open without a compact-boundary anchor). */
function registerClaudeFixture(sid) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-rph-claude-'));
  const source = path.join(dir, `${sid}.jsonl`);
  const records = [];
  const stamp = (m, s) => `2026-01-01T00:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.000Z`;
  for (let n = 1; n <= TURNS; n += 1) {
    records.push({ type: 'user', sessionId: sid, timestamp: stamp(n, 0), message: { role: 'user', content: [{ type: 'text', text: `Question ${n}: header probe ${n}` }] } });
    const answer = Array.from({ length: ANSWER_LINES }, (_, k) => `Answer ${n} line ${k + 1}`).join('\n');
    records.push({ type: 'assistant', sessionId: sid, timestamp: stamp(n, 1), message: { role: 'assistant', content: [{ type: 'text', text: answer }] } });
  }
  records.push({ type: 'system', subtype: 'compact_boundary', sessionId: sid, timestamp: stamp(TURNS + 1, 0), compactMetadata: { trigger: 'auto', preTokens: 12345 } });
  records.push({ type: 'user', sessionId: sid, isCompactSummary: true, timestamp: stamp(TURNS + 1, 1), message: { role: 'user', content: [{ type: 'text', text: 'COMPACT_SUMMARY_TEXT' }] } });
  fs.writeFileSync(source, records.map((r) => JSON.stringify(r) + '\n').join(''));
  insertTranscriptFile(sid, source, 'claude', false);
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** A Codex rollout of 40 turns, each a user prompt `CODEX_PROMPT_nnnn ...` and a 30-line assistant answer. */
function registerCodexFixture(sid) {
  const source = path.join(getServerInfo().dataDir, `codex-rollout-${sid}.jsonl`);
  const ts = (i) => new Date(Date.UTC(2026, 8, 28, 0, 0, 0) + i * 1000).toISOString();
  const lines = [{ timestamp: ts(0), type: 'session_meta', payload: { id: sid, cwd: '/tmp' } }];
  for (let t = 0; t < 40; t += 1) {
    const n = String(t).padStart(4, '0');
    lines.push({ timestamp: ts(lines.length), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `CODEX_PROMPT_${n} header probe` }] } });
    const answer = Array.from({ length: 30 }, (_, k) => `CODEX_ANSWER_${n} line ${k + 1}`).join('\n');
    lines.push({ timestamp: ts(lines.length), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] } });
  }
  fs.writeFileSync(source, lines.map((r) => JSON.stringify(r) + '\n').join(''));
  insertTranscriptFile(sid, source, 'codex', true);
  return { cleanup: () => fs.rmSync(source, { force: true }) };
}

/** Polls the real v2 history-window route for the server-side compact-boundary anchor the reader's entry needs. */
async function waitForCompactBoundaryAnchor(page, sid) {
  await expect.poll(() => page.evaluate(async (id) => {
    const res = await fetch(`/api/session/${encodeURIComponent(id)}/history-window?version=2&direction=older&maxRows=1&cols=80`, { credentials: 'same-origin' });
    const body = await res.json().catch(() => null);
    return !!(body && body.ok === true && body.anchors && body.anchors.compactBoundary);
  }, sid), { message: 'compact-boundary anchor never indexed' }).toBe(true);
}

const readerOpen = (page, sid) => page.evaluate((id) => window.TerminalHistoryViewport?.isActive(id) === true, sid);

/** One real wheel-up over the live terminal opens the reader; waits until the newest transcript page is resident. */
async function openReaderByWheel(page, sid, px = 120) {
  await wheel(page, sid, -px);
  await expect.poll(() => readerOpen(page, sid)).toBe(true);
  await expect.poll(() => page.evaluate((id) => {
    const c = window.TerminalHistoryViewport.get(id);
    return !!(c && c._transcriptModel && c._transcriptModel.pages.has(0));
  }, sid), { message: 'the transcript segment never settled' }).toBe(true);
}

/** Every resident transcript row as { row (document row), text (ANSI stripped) }, read from the reader's own page model. */
const transcriptRows = (page, sid) => page.evaluate((id) => {
  const c = window.TerminalHistoryViewport.get(id);
  const m = c && c._transcriptModel;
  if (!m) return [];
  const Pages = window.HistoryTranscriptPages;
  const strip = (t) => String(t).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  const out = [];
  for (const [index, rows] of m.pages) {
    const range = Pages.rangeOfPage(m, index);
    if (!range) continue;
    rows.forEach((text, k) => out.push({ row: range.from + k, text: strip(text) }));
  }
  return out.sort((a, b) => a.row - b.row);
}, sid);

/** The document row whose text matches `re` (first match), polled until the page holding it is resident. */
async function findRow(page, sid, re) {
  let found = null;
  await expect.poll(async () => {
    const rows = await transcriptRows(page, sid);
    found = rows.find((r) => re.test(r.text)) || null;
    return found ? found.row : null;
  }, { message: `no resident transcript row matches ${re}` }).not.toBeNull();
  return /** @type {{row:number,text:string}} */ (found).row;
}

/** Scrolls the reader so document row `u` (0-based) is the first row UNDER the header: scrollTop = (u - 1) * rowHeight. */
// A user moves the reader this far only by dragging (a held pointer); a bare scrollTop write is a layout move the reader
// restores (reader layout moves). Hold, write, wait for the scroll event the write dispatches, release.
const placeFirstUnderHeader = (page, sid, u) => page.evaluate(async ({ id, row }) => {
  const c = window.TerminalHistoryViewport.get(id);
  const el = c.scrollEl;
  const target = Math.max(0, (row - 1) * c.rowHeight);
  el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  try {
    if (Math.abs((Number(el.scrollTop) || 0) - target) >= 1) {
      const scrolled = new Promise((resolve) => el.addEventListener('scroll', resolve, { once: true }));
      el.scrollTop = target;
      await scrolled;
    }
  } finally {
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  }
  return el.scrollTop;
}, { id: sid, row: u });

const scrollState = (page, sid) => page.evaluate((id) => {
  const c = window.TerminalHistoryViewport.get(id);
  return { scrollTop: c.scrollEl.scrollTop, rowHeight: c.rowHeight };
}, sid);

/** The header as the tab shows it: whether any `.ctm-reader-prompt-header` in the tab is visible, plus glyph and text. */
const headerState = (page, sid) => page.evaluate((id) => {
  const container = window._ctmState.sessions.get(id).container;
  const els = Array.from(container.querySelectorAll('.ctm-reader-prompt-header'));
  const shown = els.filter((el) => {
    if (el.hidden) return false;
    const st = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0;
  });
  const el = shown[0] || null;
  return {
    count: els.length,
    visible: shown.length,
    glyph: el ? (el.querySelector('.ctm-reader-prompt-header-glyph')?.textContent || '') : null,
    text: el ? (el.querySelector('.ctm-reader-prompt-header-text')?.textContent || '') : null,
  };
}, sid);

/** The text of document row `row`, from the resident transcript pages (null when not resident). */
async function rowText(page, sid, row) {
  const hit = (await transcriptRows(page, sid)).find((r) => r.row === row);
  return hit ? hit.text : null;
}

test.describe('reader-prompt-header: the pinned prompt header in the continuous reader', () => {
  // The app's own "Enable CTM live status" onboarding modal would cover the pane 10 s after session start; dismiss it server-side
  // exactly as unified-history-scroll.spec.js does.
  test.beforeEach(async ({ page }) => {
    const res = await page.request.post(`http://127.0.0.1:${getServerInfo().port}/api/otel/prompt-dismiss`, { data: { agents: ['claude-code', 'codex', 'gemini-cli', 'opencode', 'cursor'], dismissed: true } });
    expect(res.ok(), 'the live-status onboarding prompt is dismissed server-side').toBe(true);
  });

  /** Claude session + fixture + the reader opened by a real wheel-up. */
  async function openClaudeReader(page) {
    await openCTM(page);
    const sid = await createAltScreenAgent(page, 'claude');
    const fx = registerClaudeFixture(sid);
    await waitForCompactBoundaryAnchor(page, sid);
    await openReaderByWheel(page, sid);
    return { sid, fx };
  }

  test('a wheel-up opens the reader; with the top rows mid-answer 4 the header shows Question 4, never the latest prompt', async ({ page }) => {
    test.setTimeout(90_000);
    const { sid, fx } = await openClaudeReader(page);
    try {
      expect(await page.locator('.ctm-history-spacer').count(), 'the reader is mounted (history spacer present)').toBe(1);
      const mid = await findRow(page, sid, /Answer 4 line 30\b/);
      await placeFirstUnderHeader(page, sid, mid);
      await expect.poll(async () => (await headerState(page, sid)).visible, { message: 'the header never became visible' }).toBe(1);
      await expect.poll(async () => (await headerState(page, sid)).text).toContain('Question 4: header probe 4');
      const h = await headerState(page, sid);
      expect(h.text, 'never the latest prompt').not.toContain('Question 6');
      expect(h.glyph).toBe('❯');
      await expect(page.locator(`[id="term-${sid}"] .ctm-reader-prompt-header`)).toBeVisible();
    } finally {
      fx.cleanup();
    }
  });

  test('hidden while the prompt row is itself the first row under the header, visible one row further down', async ({ page }) => {
    test.setTimeout(90_000);
    const { sid, fx } = await openClaudeReader(page);
    try {
      const prompt = await findRow(page, sid, /^\s*❯\s*Question 4: header probe 4/);
      await placeFirstUnderHeader(page, sid, prompt);
      const at = await scrollState(page, sid);
      expect(Math.floor(at.scrollTop / at.rowHeight) + 1, 'the prompt row is the first row under the header').toBe(prompt);
      await expect.poll(async () => (await headerState(page, sid)).visible, { message: 'the header should be hidden when the prompt row is the first row' }).toBe(0);
      // One row further down: the prompt now sits under the header's own row and governs the next one.
      await placeFirstUnderHeader(page, sid, prompt + 1);
      await expect.poll(async () => (await headerState(page, sid)).visible, { message: 'the header never appeared one row further down' }).toBe(1);
      await expect.poll(async () => (await headerState(page, sid)).text).toContain('Question 4: header probe 4');
    } finally {
      fx.cleanup();
    }
  });

  test('a click lands the prompt row under the header, keeps focus in the reader, and PageUp still scrolls it', async ({ page }) => {
    test.setTimeout(90_000);
    const { sid, fx } = await openClaudeReader(page);
    try {
      const prompt = await findRow(page, sid, /^\s*❯\s*Question 4: header probe 4/);
      const mid = await findRow(page, sid, /Answer 4 line 30\b/);
      await placeFirstUnderHeader(page, sid, mid);
      await expect.poll(async () => (await headerState(page, sid)).text).toContain('Question 4: header probe 4');
      await page.locator('.ctm-history-spacer').focus();
      const focusInReader = () => page.evaluate((id) => {
        const a = document.activeElement;
        const scroller = window._ctmState.sessions.get(id).container.querySelector('.ctm-term-scroller');
        return !!(a && scroller && scroller.contains(a) && !a.closest('.ctm-reader-prompt-header'));
      }, sid);
      expect(await focusInReader(), 'precondition: focus is inside the reader').toBe(true);

      // The header takes no pointer events, so the user's gesture is a real mouse click at its centre (it lands on the reader under it).
      const hbox = await page.locator(`[id="term-${sid}"] .ctm-reader-prompt-header`).boundingBox();
      if (!hbox) throw new Error('the pinned prompt header has no box');
      await page.mouse.click(hbox.x + hbox.width / 2, hbox.y + hbox.height / 2);
      await expect.poll(async () => { const s = await scrollState(page, sid); return Math.floor(s.scrollTop / s.rowHeight) + 1; }, { message: 'the click never landed the prompt row first under the header' }).toBe(prompt);
      const landed = await scrollState(page, sid);
      expect(await rowText(page, sid, Math.floor(landed.scrollTop / landed.rowHeight) + 1)).toMatch(/^\s*❯\s*Question 4/);
      expect(await focusInReader(), 'focus is still inside the reader after the click, not on the header').toBe(true);

      await page.keyboard.press('PageUp');
      await expect.poll(async () => (await scrollState(page, sid)).scrollTop, { message: 'PageUp did not scroll the reader after the click' }).toBeLessThan(landed.scrollTop);
    } finally {
      fx.cleanup();
    }
  });

  test('leaving the reader leaves no visible header in the tab', async ({ page }) => {
    test.setTimeout(90_000);
    const { sid, fx } = await openClaudeReader(page);
    try {
      const mid = await findRow(page, sid, /Answer 4 line 30\b/);
      await placeFirstUnderHeader(page, sid, mid);
      await expect.poll(async () => (await headerState(page, sid)).visible, { message: 'precondition: the header is visible' }).toBe(1);
      await page.locator('.ctm-history-spacer').focus();
      await page.keyboard.press('End');
      await expect.poll(() => readerOpen(page, sid)).toBe(false);
      await expect.poll(async () => (await headerState(page, sid)).visible, { message: 'a header is still visible after the reader closed' }).toBe(0);
      await expect(page.locator(`[id="term-${sid}"] .ctm-reader-prompt-header:visible`)).toHaveCount(0);
    } finally {
      fx.cleanup();
    }
  });

  test('on a Codex session the header carries the Codex glyph', async ({ page }) => {
    test.setTimeout(120_000);
    await openCTM(page);
    const sid = await createAltScreenAgent(page, 'codex');
    const fx = registerCodexFixture(sid);
    try {
      await expect.poll(() => page.evaluate(async (id) => {
        const r = await fetch(`/api/session/${encodeURIComponent(id)}/history-window?version=2&direction=older&maxRows=500&maxBytes=262144&cols=100`, { credentials: 'same-origin' });
        const b = await r.json().catch(() => null);
        return !!(b && b.ok === true && b.rows && b.rows.length > 0);
      }, sid), { message: 'the Codex rollout is served by the history-window route' }).toBe(true);
      await openReaderByWheel(page, sid);
      const mid = await findRow(page, sid, /CODEX_ANSWER_00(?:3\d) line 15\b/);
      await placeFirstUnderHeader(page, sid, mid);
      await expect.poll(async () => (await headerState(page, sid)).visible, { message: 'the Codex header never became visible' }).toBe(1);
      const h = await headerState(page, sid);
      expect(h.glyph).toBe('›');
      expect(h.text).toMatch(/CODEX_PROMPT_\d{4}/);
    } finally {
      fx.cleanup();
    }
  });

  // Real xterm focus reports reach the reader gate as DATA, not keys
  // (the app (re)arms ?1004h and xterm answers at once; the live textarea gains, then loses, DOM focus). They are dropped
  // silently, exactly as the live path drops them -- no "Key not sent" toast, and the reader stays open.
  test('focus reports while the reader is open are dropped silently -- no "Key not sent" toast, the reader stays open', async ({ page }) => {
    const { sid, fx } = await openClaudeReader(page);
    try {
      await page.locator('.ctm-history-spacer').focus();
      const blocked = () => page.evaluate((id) => window.TerminalHistoryViewport.get(id).blockedKeystrokes, sid);
      const before = await blocked();
      // A toast is shown and then replaced/removed within its own animation, so record every toast as it is ADDED.
      await page.evaluate(() => {
        window.__keyToasts = [];
        new MutationObserver((records) => {
          for (const r of records) for (const n of r.addedNodes) {
            const msg = n.nodeType === 1 && (n.matches('.toast-msg') ? n : n.querySelector && n.querySelector('.toast-msg'));
            if (msg) window.__keyToasts.push(msg.textContent);
          }
        }).observe(document.body, { childList: true, subtree: true });
      });
      await page.evaluate((id) => new Promise((r) => window._ctmState.sessions.get(id).term.write('\x1b[?1004h', r)), sid);
      await page.evaluate((id) => window._ctmState.sessions.get(id).term.focus(), sid); // ESC[I
      await page.locator('.ctm-history-spacer').focus(); // ESC[O
      await expect.poll(blocked, { message: 'the three focus reports reached the reader gate' }).toBeGreaterThanOrEqual(before + 3);
      expect(await readerOpen(page, sid), 'focus reports never close the reader').toBe(true);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      expect(await page.evaluate(() => window.__keyToasts.filter((t) => t.includes('Key not sent'))), 'no "Key not sent" toast was ever shown').toEqual([]);
    } finally {
      fx.cleanup();
    }
  });

  // While the reader is open its own element owns the
  // keyboard. A focus request for the session (focusTerminalIfSafe, the one shared helper behind 29 callers) lands on the reader's element,
  // never on the live xterm textarea underneath -- otherwise the next PageUp closes the reader and types ESC[5~ into the agent.
  test('focusTerminalIfSafe while the reader is open keeps focus on the reader -- PageUp stays in the reader and never reaches the agent', async ({ page }) => {
    test.setTimeout(90_000);
    const { sid, fx } = await openClaudeReader(page);
    try {
      await page.locator('.ctm-history-spacer').focus();
      const before = await page.evaluate((id) => {
        const c = window.TerminalHistoryViewport.get(id);
        window.__keyData = [];
        window.__keySub = window._ctmState.sessions.get(id).term.onData((d) => window.__keyData.push(d));
        return { readerFocused: document.activeElement === c.el, open: window.TerminalHistoryViewport.isActive(id) };
      }, sid);
      expect(before.open, 'precondition: the reader is open').toBe(true);
      expect(before.readerFocused, 'precondition: the reader element holds focus').toBe(true);

      const claimed = await page.evaluate((id) => window.focusTerminalIfSafe(id), sid);
      expect(claimed, 'focusTerminalIfSafe reports the session got the keyboard').toBe(true);
      expect(await page.evaluate((id) => document.activeElement === window.TerminalHistoryViewport.get(id).el, sid),
        'focus stayed on the reader element, not the live xterm textarea under it').toBe(true);

      await page.keyboard.press('PageUp');
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      expect(await readerOpen(page, sid), 'PageUp never closed the reader').toBe(true);
      expect(await page.evaluate(() => window.__keyData), 'no keystroke reached the agent').toEqual([]);
    } finally {
      fx.cleanup();
    }
  });

  // Every focus
  // report the reader drops says WHERE it came from. `send` is a classic-script function (public/index.html:5494),
  // so wrapping `window.send` sees the real client-diag frames. The ?h CSI hook is one source (our handler runs before
  // xterm's built-in one and returns false, so the mode still applies); the document capture-phase focus/blur
  // listener is the other, which runs before xterm's own textarea listener.
  test('every dropped focus report carries its trigger, and the ?h hook still lets the mode apply', async ({ page }) => {
    test.setTimeout(90_000);
    const { sid, fx } = await openClaudeReader(page);
    try {
      await page.evaluate(() => {
        window.__dropTriggers = [];
        const original = window.send;
        window.send = function (msg) {
          if (msg && msg.event === 'device-reply-dropped' && msg.details) window.__dropTriggers.push(msg.details.trigger);
          return original.apply(this, arguments);
        };
      });

      // The app (re)arms ?1004h -- xterm reports the current focus state at once.
      await page.evaluate((id) => new Promise((r) => window._ctmState.sessions.get(id).term.write('\x1b[?1004h', r)), sid);
      // The live textarea gains, then loses, DOM focus.
      await page.evaluate((id) => window._ctmState.sessions.get(id).term.focus(), sid);
      await page.locator('.ctm-history-spacer').focus();
      // The ?h CSI hook again, this time combined: ?1004l then ?25;1004h.
      await page.evaluate((id) => new Promise((r) => window._ctmState.sessions.get(id).term.write('\x1b[?1004l\x1b[?25;1004h', r)), sid);

      await expect.poll(() => page.evaluate(() => window.__dropTriggers.length), { message: 'the four focus reports never reached the drop path' }).toBe(4);
      expect(await page.evaluate(() => window.__dropTriggers)).toEqual(['decset-1004', 'dom-focus', 'dom-blur', 'decset-1004']);
      // Fall-through proof: the DECSET really applied, so xterm is in focus-reporting mode.
      expect(await page.evaluate((id) => window._ctmState.sessions.get(id).term.modes.sendFocusMode, sid)).toBe(true);
    } finally {
      fx.cleanup();
    }
  });
});
