// @ts-check
// Multi-tab stress test — designed to surface rendering "misforms" under load.
//
// All mock sources are inline node one-liners with NO self-exit. The goal is to
// isolate rendering/session-state bugs from mock-program lifecycle effects
// (the shared helper mocks like tui-output.js auto-exit after 2 minutes).

const { test, expect } = require('@playwright/test');
const path = require('path');
const {
  openCTM, createSession, waitForTerminalOutput,
  switchTab, sendInput, getTerminalText, getTerminalDimensions,
  getCellAt, findRowWithText, checkBottomRowClipping,
  collectConsoleErrors, installRenderIsolation } = require('../helpers/terminal-helpers');

/**
 * @param {Array<{type:string,text:string}>} errors
 */
function realErrors(errors) {
  return errors.filter((/** @type {{type:string,text:string}} */ e) =>
    e.type === 'error' &&
    !e.text.includes('GL_') &&
    !e.text.includes('WebGL') &&
    !e.text.includes('SwiftShader') &&
    !e.text.includes('ANGLE') &&
    !e.text.includes('Failed to load resource') &&
    !e.text.includes('404') &&
    !e.text.includes('net::ERR_')
  );
}

// Inline programs with NO auto-exit (stay alive for test duration).

// Plain single-line output
const PLAIN_SRC = `process.stdout.write('===TAB_PLAIN===\\nhello world\\n'); setInterval(()=>{},3600000);`;

// TUI with box drawing and wide chars (mini version of tui-output.js)
const TUI_SRC = `
const ESC = '\\x1b[';
const BOX = { tl: '\\u256d', tr: '\\u256e', bl: '\\u2570', br: '\\u256f', h: '\\u2500', v: '\\u2502' };
const W = 80;
const inner = W - 2;
process.stdout.write('===TUI_START===\\n');
process.stdout.write(BOX.tl + BOX.h.repeat(inner) + BOX.tr + '\\n');
process.stdout.write(BOX.v + ' Tool: Read file: src/app.tsx' + ' '.repeat(inner - 29) + BOX.v + '\\n');
process.stdout.write(BOX.v + ' '.repeat(inner) + BOX.v + '\\n');
for (let i = 1; i <= 10; i++) {
  const line = '  ' + String(i).padStart(2) + ' | line content ' + i;
  process.stdout.write(BOX.v + line + ' '.repeat(inner - line.length) + BOX.v + '\\n');
}
process.stdout.write(BOX.bl + BOX.h.repeat(inner) + BOX.br + '\\n');
// Wide char alignment
process.stdout.write('ASCII:  |ABCDEFGH|\\n');
process.stdout.write('CJK:    |\\u4f60\\u597d\\u4e16\\u754c|\\n');
process.stdout.write('===TUI_DONE===\\n');
setInterval(()=>{}, 3600000);
`.trim();

// Grid: cursor addressing (sparse, position-sensitive)
const GRID_SRC = `
process.stdout.write('\\x1b[2J\\x1b[H');
process.stdout.write('===GRID_START===\\n');
for (let r = 3; r <= 8; r++) {
  for (let c = 1; c <= 40; c += 8) {
    process.stdout.write('\\x1b[' + r + ';' + c + 'H#');
  }
}
process.stdout.write('\\x1b[12;1H===GRID_DONE===\\n');
setInterval(()=>{}, 3600000);
`.trim();

// Counter: ongoing output every 500ms
const COUNTER_SRC = `
let n = 0;
process.stdout.write('===COUNTER_START===\\n');
setInterval(() => { n++; process.stdout.write('COUNT:' + n + '\\n'); }, 500);
`.trim();

// Burst: 800 quick lines then done, stays alive
const BURST_SRC = `
process.stdout.write('===BURST_START===\\n');
for (let i = 0; i < 800; i++) {
  process.stdout.write('LINE-' + String(i).padStart(4, '0') + ': ' + 'X'.repeat(80) + '\\n');
}
process.stdout.write('===BURST_DONE===\\n');
setInterval(()=>{}, 3600000);
`.trim();

// Color: 256-color chart inline
const COLOR_SRC = `
process.stdout.write('===COLOR_START===\\n');
for (let i = 16; i < 232; i++) {
  const fg = (i - 16) % 36 < 18 ? '37' : '30';
  process.stdout.write('\\x1b[48;5;' + i + 'm\\x1b[' + fg + 'm' + String(i).padStart(4) + '\\x1b[0m');
  if ((i - 15) % 12 === 0) process.stdout.write('\\n');
}
process.stdout.write('\\n===COLOR_DONE===\\n');
setInterval(()=>{}, 3600000);
`.trim();

// Interactive: echoes input
const ECHO_SRC = `
process.stdout.write('===ECHO_READY===\\necho> ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.resume();
let buf = '';
process.stdin.on('data', (ch) => {
  for (const c of ch) {
    if (c === '\\r' || c === '\\n') {
      process.stdout.write('\\r\\nOUTPUT: ' + buf + '\\r\\necho> ');
      buf = '';
    } else {
      process.stdout.write(c);
      buf += c;
    }
  }
});
`.trim();

// Idle: prints banner then waits forever
const IDLE_SRC = `process.stdout.write('===TAB_IDLE===\\nwaiting...\\n'); process.stdin.resume();`;

installRenderIsolation(test);

test.describe('Multi-tab stress', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('8 tabs + 3 switch cycles: content integrity per tab', async ({ page }) => {
    test.setTimeout(360000);

    const errors = collectConsoleErrors(page);
    /** @type {Array<{name:string, id:string, marker:string}>} */
    const tabs = [];

    const creates = [
      ['plain',   PLAIN_SRC,   '===TAB_PLAIN==='],
      ['tui',     TUI_SRC,     '===TUI_DONE==='],
      ['grid',    GRID_SRC,    '===GRID_DONE==='],
      ['counter', COUNTER_SRC, 'COUNT:'],
      ['burst',   BURST_SRC,   '===BURST_DONE==='],
      ['color',   COLOR_SRC,   '===COLOR_DONE==='],
      ['echo',    ECHO_SRC,    '===ECHO_READY==='],
      ['idle',    IDLE_SRC,    '===TAB_IDLE==='],
    ];
    for (const [name, src, marker] of creates) {
      const id = await createSession(page, 'node', ['-e', src]);
      await waitForTerminalOutput(page, marker, { sessionId: id });
      tabs.push({ name, id, marker });
    }
    console.log(`Created ${tabs.length} tabs: ${tabs.map(t => t.name).join(', ')}`);

    // --- Cycle 1: baseline validation ---
    console.log('--- Cycle 1: baseline validation ---');
    for (const t of tabs) {
      await switchTab(page, t.id);
      await waitForTerminalOutput(page, t.marker, { sessionId: t.id });
      const text = await getTerminalText(page, t.id);
      expect(text, `Tab ${t.name} missing marker ${t.marker}`).toContain(t.marker);
      const dims = await getTerminalDimensions(page, t.id);
      expect(dims.cols, `Tab ${t.name} cols`).toBeGreaterThan(0);
      const clip = await checkBottomRowClipping(page, t.id);
      expect(clip.overflow, `Tab ${t.name} clipping overflow`).toBeLessThanOrEqual(1);
    }

    // --- Cycle 2: rapid round-robin ---
    // switchTab already awaits this tab's own activation (activeTab + the reducer's settled state +
    // a paint frame), so the churn loop needs no per-switch settle sleep of its own: the
    // verdict is the per-tab audit below, which waits on the state it reads.
    console.log('--- Cycle 2: rapid round-robin ---');
    for (let cycle = 0; cycle < 3; cycle++) {
      for (const t of tabs) {
        await switchTab(page, t.id);
      }
    }

    // Validate every tab still has its marker after rapid cycling
    /** @type {Array<any>} */
    const postCycle = [];
    for (const t of tabs) {
      await switchTab(page, t.id);
      // Wait on the state the read below asserts (the tab's own marker is painted), not a fixed 800 ms.
      await waitForTerminalOutput(page, t.marker, { sessionId: t.id });
      const text = await getTerminalText(page, t.id);
      const dims = await getTerminalDimensions(page, t.id);
      const diag = await page.evaluate((sid) => {
        // @ts-ignore
        const state = window._ctmState;
        const s = state.sessions.get(sid);
        return {
          activeTab: state.activeTab,
          matches: state.activeTab === sid,
          sessionExists: !!s,
          termExists: !!(s && s.term),
          bufferLen: s && s.term ? s.term.buffer.active.length : null,
          containerExists: !!document.querySelector(`[id="term-${sid}"]`),
        };
      }, t.id);
      postCycle.push({ tab: t.name, hasMarker: text.includes(t.marker), textLen: text.length, dims, diag });
    }
    console.log('Post-cycle summary:');
    for (const r of postCycle) {
      console.log(`  ${r.tab.padEnd(8)} marker=${r.hasMarker ? 'Y' : 'N'} len=${String(r.textLen).padStart(5)} cols=${r.dims?.cols} buf=${r.diag.bufferLen} sess=${r.diag.sessionExists} cont=${r.diag.containerExists}`);
    }
    const missing = postCycle.filter(r => !r.hasMarker);
    if (missing.length > 0) {
      // Artifact capture only -- never a verdict. Guard on the state that decides it (a closed page
      // has nothing to capture) instead of a 5 s screenshot deadline inside a swallowing catch.
      if (!page.isClosed()) {
        try { await page.screenshot({ path: test.info().outputPath('post-cycle-misforms.png'), fullPage: true }); } catch {}
      }
    }
    expect(missing, `tabs with lost markers: ${missing.map(r => r.tab).join(',')}`).toHaveLength(0);

    // --- Cycle 3: commands while switching ---
    console.log('--- Cycle 3: commands + switching ---');
    await switchTab(page, tabs[6].id); // echo
    await sendInput(page, 'ping-from-test\n');
    // The echo program writes the line back; wait for that output (the state the assertion reads).
    await waitForTerminalOutput(page, 'ping-from-test', { sessionId: tabs[6].id });
    const echoText = await getTerminalText(page, tabs[6].id);
    expect(echoText, 'echo tab shows input').toMatch(/ping-from-test/);

    // Switch to TUI and validate box-drawing
    await switchTab(page, tabs[1].id); // tui
    // The TUI fixture already wrote its border; the switch has to restore/paint it back into the
    // buffer the cell reads below.
    await waitForTerminalOutput(page, '╭', { sessionId: tabs[1].id });
    const tuiTopRow = await findRowWithText(page, '╭');
    expect(tuiTopRow, 'TUI top border still present').toBeGreaterThan(-1);
    const topLeft = await getCellAt(page, tuiTopRow, 0, tabs[1].id);
    expect(topLeft?.char, 'TUI top-left is corner char').toBe('╭');

    // Validate right border at col 79
    const titleRow = await findRowWithText(page, 'Tool: Read file:');
    if (titleRow > 0) {
      const bodyRow = titleRow + 2;
      const left = await getCellAt(page, bodyRow, 0, tabs[1].id);
      const right = await getCellAt(page, bodyRow, 79, tabs[1].id);
      expect(left?.char, 'TUI left pipe').toBe('│');
      expect(right?.char, 'TUI right pipe').toBe('│');
    }

    // Counter should have continued progressing. The fixture ticks every 500 ms; wait for the ticks
    // the assertion below counts instead of holding the host still for 1.5 s.
    await switchTab(page, tabs[3].id);
    await expect.poll(async () => ((await getTerminalText(page, tabs[3].id)).match(/COUNT:(\d+)/g) || []).length,
      { message: 'the counter tab never accumulated more than 3 ticks' }).toBeGreaterThan(3);
    const counterText = await getTerminalText(page, tabs[3].id);
    const counts = (counterText.match(/COUNT:(\d+)/g) || []).map((/** @type {string} */ m) => parseInt(m.split(':')[1]));
    expect(counts.length, 'counter ticks').toBeGreaterThan(3);

    // Final clipping audit
    console.log('--- Final clipping audit ---');
    const clipReport = [];
    for (const t of tabs) {
      await switchTab(page, t.id);
      // The post-switch refit lands whenever the host lets it; poll for the contract (the grid
      // fits its pane: overflow <= 1 px) instead of sampling once after a fixed wall-clock wait.
      await expect.poll(async () => (await checkBottomRowClipping(page, t.id)).overflow, { message: `${t.name} overflow` }).toBeLessThanOrEqual(1);
      const clip = await checkBottomRowClipping(page, t.id);
      const dims = await getTerminalDimensions(page, t.id);
      clipReport.push({ tab: t.name, cols: dims.cols, rows: dims.rows, overflow: clip.overflow, isClipped: clip.isClipped });
    }
    console.log('Clipping audit:', JSON.stringify(clipReport, null, 2));
    for (const r of clipReport) expect(r.overflow, `${r.tab} overflow`).toBeLessThanOrEqual(1);

    const cols = clipReport.map(r => r.cols);
    const maxDrift = Math.max(...cols) - Math.min(...cols);
    expect(maxDrift, 'col drift across tabs').toBeLessThanOrEqual(2);

    // Artifact capture only -- never a verdict (same state guard as the misform shots above).
    if (!page.isClosed()) {
      try { await page.screenshot({ path: test.info().outputPath('multi-tab-stress-final.png'), fullPage: true }); } catch {}
    }

    const bad = realErrors(errors);
    if (bad.length > 0) console.log('Console errors:', JSON.stringify(bad.slice(0, 10), null, 2));
    expect(bad.length, 'no unexpected console errors').toBe(0);
  });

  test('8 tabs: box-drawing integrity survives 20 random switches', async ({ page }) => {
    test.setTimeout(300000);

    /** @type {Array<{name:string, id:string, kind:string}>} */
    const tabs = [];
    for (let i = 0; i < 4; i++) {
      const id = await createSession(page, 'node', ['-e', TUI_SRC]);
      await waitForTerminalOutput(page, '===TUI_DONE===', { sessionId: id });
      tabs.push({ name: `tui-${i}`, id, kind: 'tui' });
    }
    for (let i = 0; i < 4; i++) {
      const id = await createSession(page, 'node', ['-e',
        `process.stdout.write('===FILLER_${i}===\\n'); setInterval(()=>{},3600000);`]);
      await waitForTerminalOutput(page, `===FILLER_${i}===`, { sessionId: id });
      tabs.push({ name: `filler-${i}`, id, kind: 'filler' });
    }

    const rng = (() => { let s = 0xC0FFEE; return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x80000000; })();
    const sequence = [];
    for (let i = 0; i < 20; i++) sequence.push(tabs[Math.floor(rng() * tabs.length)]);
    console.log(`Switch sequence: ${sequence.map(t => t.name).join(' -> ')}`);

    // The churn loop's own verdict is the misform audit below; switchTab already awaits each switch's
    // activation, so no per-switch settle sleep is needed.
    for (const t of sequence) {
      await switchTab(page, t.id);
    }

    /** @type {Array<{tab:string, issue:string, row?:number}>} */
    const misforms = [];
    for (const t of tabs.filter(x => x.kind === 'tui')) {
      await switchTab(page, t.id);
      // Wait for the box border the audit below reads (the switch has to restore/paint it back).
      await waitForTerminalOutput(page, '╭', { sessionId: t.id });

      const topRow = await findRowWithText(page, '╭', t.id);
      if (topRow < 0) { misforms.push({ tab: t.name, issue: 'top border missing' }); continue; }
      const topLeft = await getCellAt(page, topRow, 0, t.id);
      if (topLeft?.char !== '╭') misforms.push({ tab: t.name, issue: `top-left char wrong: got "${topLeft?.char}"` });

      const titleRow = await findRowWithText(page, 'Tool: Read file:', t.id);
      if (titleRow > 0) {
        const bodyRow = titleRow + 2;
        const left = await getCellAt(page, bodyRow, 0, t.id);
        const right = await getCellAt(page, bodyRow, 79, t.id);
        if (left?.char !== '│') misforms.push({ tab: t.name, row: bodyRow, issue: `left pipe: "${left?.char}"` });
        if (right?.char !== '│') misforms.push({ tab: t.name, row: bodyRow, issue: `right pipe: "${right?.char}"` });
      }

      const clip = await checkBottomRowClipping(page, t.id);
      if (clip.isClipped) misforms.push({ tab: t.name, issue: `bottom clipped: overflow=${clip.overflow}px` });
    }

    if (misforms.length > 0) {
      console.log('MISFORMS:', JSON.stringify(misforms, null, 2));
      if (!page.isClosed()) {
        try { await page.screenshot({ path: test.info().outputPath('multi-tab-misforms.png'), fullPage: true }); } catch {}
      }
    }
    expect(misforms, 'no rendering misforms after random switching').toHaveLength(0);
  });
});
