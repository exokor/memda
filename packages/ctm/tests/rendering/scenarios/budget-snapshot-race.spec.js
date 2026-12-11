// @ts-check
// Reproduces the budget-snapshot race from a captured state: cursor-addressed
// redraws straddling CTM's output-budget cooldown + snapshot + grace window.
//
// Two symptoms this test guards against:
//  (a) Whole-block duplication — pre-snapshot bytes pouring into the freshly-
//      reset client terminal after the authoritative snapshot replay, leaving
//      BASELINE/COOLDOWN/GRACE/FINAL visible at two row-groups ~scrollback apart.
//  (b) Silent drop of writes that arrive between "serialize request posted to
//      headless worker" and "snapshot delivered to clients" — the grace-phase
//      overwrite vanishes and the client is stuck on cooldown-era content.
//
// Current-fix contract: after the full mock timeline settles, the client buffer
// contains each marker exactly once, and the final row-5 content is the
// grace-phase write ('* FINAL'), not the cooldown-phase write ('* Imp').

'use strict';
const { test, expect } = require('@playwright/test');
const path = require('path');
const {
  openCTM, createSession, waitForTerminalOutput, getTerminalText, installRenderIsolation } = require('../helpers/terminal-helpers');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');

installRenderIsolation(test);

test.describe('Budget-snapshot race', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('snapshot + post-snapshot writes land without duplication or loss', async ({ page }) => {
    test.setTimeout(60000);

    const sid = await createSession(page, 'node', [
      path.join(MOCK_DIR, 'budget-snapshot-race.js'),
    ]);

    await waitForTerminalOutput(page, '=== RACE_DONE ===', { sessionId: sid });
    // Settle: wait for the post-snapshot flush + client RAF batcher to finish — the state the
    // counts below read — instead of sleeping 2.5 s. Both halves are production-visible:
    // the client writer has no scheduled/chunked/queued work left, and the last-written marker
    // has been parsed into the buffer. No deadline of its own; the per-test guard bounds it.
    await expect.poll(() => page.evaluate((id) => {
      const s = window._ctmState && window._ctmState.sessions.get(id);
      if (!s || !s.term) return false;
      const writerQuiet = !s.writer
        || (!s.writer.scheduled && !s.writer._chunking && String(s.writer.queue || '').length === 0);
      const buf = s.term.buffer.active;
      const lines = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line) lines.push(line.translateToString(true));
      }
      return writerQuiet && lines.join('\n').includes('=== RACE_DONE ===');
    }, sid)).toBe(true);

    const text = await getTerminalText(page, sid);
    const lines = text.split('\n').map((l) => l.trimEnd());

    const countMatches = (needle) =>
      lines.filter((l) => l.includes(needle)).length;

    // ── (a) No block-level duplication. Grace starts with \x1b[H\x1b[J which
    // wipes the screen before re-drawing, so the FINAL VIEWPORT state has:
    //   - BASELINE (grace re-paints it) — once
    //   - GRACE DONE (grace wrote it) — once
    //   - COOLDOWN DONE (wiped by grace's \x1b[J) — zero times
    //   - * FINAL (grace row 5) — once
    //   - * Imp fs.js (cooldown row 5, wiped by grace) — zero times
    // RACE_DONE is written LATER, past grace — always exactly once.
    //
    // Multiple matches of ANY marker imply block-level duplication: either
    // chunkedWrite-from-before-snapshot pouring its bytes into the freshly-
    // reset terminal, OR the post-snapshot buffer replaying already-in-snapshot
    // content.
    expect(countMatches('=== BASELINE ==='),
      'BASELINE appeared multiple times — block-level duplication').toBe(1);
    expect(countMatches('=== COOLDOWN DONE ==='),
      'COOLDOWN DONE survived — grace\'s \\x1b[J did not wipe it, or it was re-played after grace').toBe(0);
    expect(countMatches('=== GRACE DONE ==='),
      'GRACE DONE missing or duplicated').toBe(1);
    expect(countMatches('=== RACE_DONE ==='),
      'RACE_DONE missing or duplicated').toBe(1);

    // ── (b) Grace writes must reach the client. The final row-5 content is
    // the grace-phase '* FINAL', never the earlier cooldown-phase '* Imp'.
    expect(countMatches('* FINAL'),
      'Grace-phase write never reached the client — post-snapshot buffer was not flushed')
      .toBe(1);
    expect(countMatches('* Imp fs.js'),
      'Cooldown-phase write survived — grace redraw did not clear/overwrite it')
      .toBe(0);
    expect(countMatches('└ final'), 'grace row 6 missing').toBe(1);
    expect(countMatches('  final'), 'grace row 7 missing').toBeGreaterThanOrEqual(1);
  });
});
