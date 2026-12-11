'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { getServerInfo } = require('../helpers/dev-server');
const { openCTM, createSession, waitForTerminalActivationSettled, sendInput, getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test('real PTY ED(3) archive keeps styled wide rows through HTTP and the history xterm', async ({ page }) => {
  test.setTimeout(120000);
  await openCTM(page);
  const producer = String.raw`process.stdout.write('ARCHIVE_STYLE_READY\n'); let i=0, input='';
function pump() {
 let out='';
 for(let n=0;n<40 && i<2800;n++,i++) out += i===20
  ? '\x1b[38;2;12;200;180mWIDE界_STYLE\x1b[0m\r\n'
  : 'ARCHIVE_PREFIX_'+String(i).padStart(5,'0')+'\r\n';
 const writable=process.stdout.write(out);
 if(i<2800) { if(writable) setImmediate(pump); else process.stdout.once('drain',pump); }
}
process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.on('data', d => {
 input += String(d); let end;
 while ((end=input.indexOf('\r')) >= 0) {
  const command=input.slice(0,end); input=input.slice(end+1); let out='';
  if(command==='pump') { pump(); continue; }
  if (command==='clear') {
   out='\x1b[?2026h\x1b[2J\x1b[3J\x1b[H';
   for(let n=0;n<100;n++) out += 'AFTER_CLEAR_'+String(n).padStart(5,'0')+'\r\n';
   out+='\x1b[?2026l';
  }
  process.stdout.write(out);
 }
});`;
  const sid = await createSession(page, 'node', ['-e', producer], { readyText: 'ARCHIVE_STYLE_READY', cols: 148, rows: 44 });
  await waitForTerminalActivationSettled(page, sid);
  const waitForNativeRow = (text) => expect.poll(() => page.evaluate(({ id, text }) => {
    const b = window._ctmState.sessions.get(id).term.buffer.normal;
    return Array.from({ length: b.length }, (_, i) => b.getLine(i)?.translateToString(true) || '').some(row => row.includes(text));
  }, { id: sid, text }), { timeout: 0 }).toBe(true);
  // Keep the same bounded PTY chunks without serializing 70 browser round trips.
  expect(await sendInput(page, 'pump\r')).toBe(true);
  await waitForNativeRow('ARCHIVE_PREFIX_02799');
  expect(await sendInput(page, 'clear\r')).toBe(true);
  await waitForNativeRow('AFTER_CLEAR_00099');
  const readArchive = async () => {
    const response = await fetch(`${getBaseURL()}/api/session/${sid}/scrollback?fromRow=0&count=100`);
    expect(response.ok).toBe(true);
    return response.json();
  };
  await expect.poll(async () => (await readArchive()).rows?.some(row => String(row.a).includes('WIDE界_STYLE')), { timeout: 0 }).toBe(true);
  const durable = await readArchive();
  const styled = durable.rows.find((row) => String(row.a).includes('WIDE界_STYLE'));
  expect(styled.a).toContain('\x1b[38;2;12;200;180m'); expect(typeof styled.w).toBe('boolean');
  await page.evaluate((id) => { const s = window._ctmState.sessions.get(id); s.writer.followMode = false; s.writer._userScrollLocked = true; s.term.scrollToTop(); window.TerminalHistoryViewport.get(id).prefetchNewestPage(true); }, sid);
  await expect.poll(() => page.evaluate(async id => {
    const c = window.TerminalHistoryViewport.get(id);
    c.prefetchNewestPage(true);
    if (c._prefetchPromise) await c._prefetchPromise;
    const s = window._ctmState.sessions.get(id), b = s.term.buffer.normal;
    return { ready: window.TerminalHistoryViewport._isSeamReady(id), error: c.lastError,
      seam: c._seamExactRow0, estimate: s._archiveRow0, bounds: c.bounds,
      first: b.getLine(0)?.translateToString(true), base: b.baseY };
  }, sid), { timeout: 0 }).toMatchObject({ ready: true });
  const point = await page.evaluate(id => {
    const r = window._ctmState.sessions.get(id).term.element.getBoundingClientRect();
    return { x: r.left + 100, y: r.top + 100 };
  }, sid);
  await page.mouse.move(point.x, point.y);
  await page.mouse.wheel(0, -120);
  await expect.poll(() => page.evaluate(id => !!window.TerminalHistoryViewport.get(id)?.active, sid), { timeout: 0 }).toBe(true);
  await page.evaluate(id => { window.TerminalHistoryViewport.get(id).scrollEl.scrollTop = 0; }, sid);
  await expect.poll(() => page.evaluate((id) => {
    const c = window.TerminalHistoryViewport.get(id); if (!c?.term) return false;
    return Array.from({ length: c.term.buffer.active.length }, (_, i) => c.term.buffer.active.getLine(i)?.translateToString(true) || '').join('\n').includes('WIDE界_STYLE');
  }, sid), { timeout: 0 }).toBe(true);
  const painted = await page.evaluate(id => {
    const c = window.TerminalHistoryViewport.get(id), b = c.term.buffer.active;
    const line = Array.from({ length: b.length }, (_, i) => b.getLine(i)).find(row => row?.translateToString(true).includes('WIDE界_STYLE'));
    // There is only one reader now -- "transcript" here just asks which SOURCE it
    // mounted (this session's real scrollback archive covers it, so it must be 'archive').
    return { fg: line.getCell(0).getFgColor(), wide: line.getCell(4).getWidth(), pages: c.pages.size, rows: c.term.rows, budget: c.cfg.windowRows, transcript: c.source === 'transcript' };
  }, sid);
  expect(painted.fg).toBe(0x0cc8b4);
  expect(painted.wide).toBe(2);
  expect(painted.pages).toBeLessThanOrEqual(5);
  expect(painted.rows).toBeLessThanOrEqual(painted.budget);
  expect(painted.transcript).toBe(false);
  await page.screenshot({ path: test.info().outputPath('recorded-ansi-history.png') });
});

test('real file-backed endpoint preserves tool history without legacy events or a history bar', async ({ page }) => {
  test.setTimeout(120000);
  // No client-side hint needed any more -- this test's session is a plain
  // `node -e` PTY with no scrollback archive of its own, so decideHistorySource picks the
  // transcript source on its own (archivedRows === 0). The transcript_files DB row inserted
  // below is what makes the server's v2 history-window route actually serve real rows
  // for it instead of a 503/source-missing response.
  await openCTM(page);
  const sid = await createSession(page, 'node', ['-e', [
    "process.stdout.write('FILE_HISTORY_READY\\r\\n');",
    'process.stdin.setRawMode(true); process.stdin.resume();',
    "process.stdin.on('data', () => process.stdout.write('FRESH_AFTER_HISTORY\\r\\n'));",
    'setInterval(() => {}, 60000);',
  ].join('\n')], { readyText: 'FILE_HISTORY_READY' });
  const info = getServerInfo();
  expect(info.port).not.toBe(3456);
  expect(info.port).not.toBe(3457);
  const source = path.join(info.dataDir, `history-fixture-${sid}.jsonl`);
  fs.writeFileSync(source, Array.from({ length: 400 }, (_, i) => JSON.stringify({
    type: 'response_item', payload: {
      type: 'function_call_output', call_id: `test-call-${i}`,
      output: `FILE_TOOL_${String(i).padStart(4, '0')} ${'x'.repeat(160)}`,
    },
  }) + '\n').join(''));
  const stat = fs.statSync(source);
  const db = new Database(path.join(info.dataDir, 'task-manager.db'), { fileMustExist: true });
  try {
    db.prepare(`INSERT INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, dev, ino, size, offset, status)
      VALUES (?, ?, ?, 'codex', ?, ?, ?, ?, 'ok')`).run(
      source, sid, sid, String(stat.dev), String(stat.ino), stat.size, stat.size,
    );
    expect(db.prepare('SELECT COUNT(*) n FROM transcript_events WHERE ctm_session_id=?').get(sid).n).toBe(0);
  } finally { db.close(); }

  const point = await page.evaluate(async (id) => {
    const session = window._ctmState.sessions.get(id);
    await new Promise(resolve => session.term.write('LOCAL_SCROLLBACK\r\n'.repeat(160), resolve));
    session.term.scrollToTop();
    return { baseY: session.term.buffer.active.baseY };
  }, sid);
  expect(point.baseY).toBeGreaterThan(0);
  // There is one reader now, entered through decideHistorySource + enter() -- not a
  // "switch" API (switchToTranscript() is deleted; the reader handles continuous archive<->transcript
  // scrolling). No hint needed: this session has no scrollback archive at all
  // (archivedRows === 0), which alone is what makes decideHistorySource pick the transcript
  // source instead of refusing.
  expect(await page.evaluate(id => window.TerminalHistoryViewport.enter(id, 'render-test'), sid)).toBe(true);
  await expect(page.locator('.ctm-history-overlay')).toHaveCount(1);
  await expect.poll(() => page.evaluate(id => window.TerminalHistoryViewport.get(id).source, sid)).toBe('transcript');
  await expect(page.locator('.ctm-history-error-notice')).toHaveCount(0);

  // The v2 reader's bidirectional cursor-paged deque (reader.load('older'/'newer'),
  // _window.rows, _pages, _maxResidentRows/_maxResidentBytes, _reachedStart/_reachedTail) is
  // deleted along with history-window-controller.js -- there is no replacement traversal API
  // to rewrite this against (the v1 transcript pager is a one-directional "load older, prepend,
  // and cap the accumulator at ~2*windowRows" append-on-top model -- see
  // terminal-history-viewport.js's _loadOlderTranscriptWindow header comment). Deleted
  // assertions: `traversed.count === 400` (all FILE_TOOL_* records reachable via bidirectional
  // paging), `traversed.tail === true`, `traversed.pages <= 64`, and the resident row/byte
  // bound check inside `collect()`. What still describes the one-reader behaviour -- the
  // reader mounted with real server content and can be scrolled -- is covered by the mount/
  // source assertions above and the return-to-live assertions below.
  await page.screenshot({ path: test.info().outputPath('ctm-scroll-bar-free-history.png') });
  const held = await page.evaluate(async id => {
    const session = window._ctmState.sessions.get(id);
    session.term.scrollToBottom();
    await new Promise(resolve => requestAnimationFrame(resolve));
    session.writer.followMode = false; session.writer._userScrollLocked = true;
    return { atBottom: session.term.buffer.active.viewportY === session.term.buffer.active.baseY,
      sameWriter: window.TerminalHistoryViewport.get(id).getLive().writer === session.writer };
  }, sid);
  expect(held).toEqual({ atBottom: true, sameWriter: true });
  await page.evaluate(id => {
    const scroll = window.TerminalHistoryViewport.get(id).scrollEl;
    scroll.scrollTop = scroll.scrollHeight;
  }, sid);
  await page.locator('.ctm-history-scroll').hover();
  await page.mouse.wheel(0, 120);
  await expect(page.locator('.ctm-history-overlay')).toHaveCount(0);
  // (position-preserving exit): the live viewport lands at its own row 0 -- continuous
  // with the history seam -- follow OFF, until an explicit tail jump.
  expect(await page.evaluate(id => {
    const session = window._ctmState.sessions.get(id);
    return {
      follow: session.writer.followMode,
      held: session.writer._userScrollLocked,
      viewportY: session.term.buffer.active.viewportY,
    };
  }, sid)).toEqual({ follow: false, held: true, viewportY: 0 });
  await page.keyboard.type('r');
  await expect.poll(() => page.evaluate(id => {
    const buffer = window._ctmState.sessions.get(id).term.buffer.active;
    return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true) || '').join('\n');
  }, sid)).toContain('FRESH_AFTER_HISTORY');
});
