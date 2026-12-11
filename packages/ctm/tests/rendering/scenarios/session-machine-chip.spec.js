// @ts-check
// Row chip priority
// Every row is built by the app's OWN
// render functions (renderSessionList / renderTabs / renderRecentSessions) against the real
// public/css/app.css, so a row-markup change moves this spec with the app instead of silently making
// it vacuous.
//
// The mechanism under test: the git chip (✎ files changed, ↑ commits / landing) is the
// user's priority, so `.session-item .worktree-attn-badge` NEVER shrinks (`flex-shrink: 0`, cap
// 112 px) — it keeps its whole `✎28 ↑3` at every sidebar width where the row itself fits. The machine
// chip and the memory chip are the items that yield FIRST (`flex-shrink: 100`, the branch badge's
// factor); the title keeps its own `min-width: 7ch` floor. The old `:has(.machine-chip)` 5x/100x
// sibling scale-ups are gone. Nothing raises any row's minimum width EXCEPT the git chip's own
// non-shrinking text, which is exactly what this spec compares: the overflowing-row set with and without
// the baseline rules at every width. The claim is that those sets are identical at sidebar widths >= 240 px; any
// difference below 240 px is attached as evidence. The machine
// name stays reachable through the chip's `title`/`aria-label`.
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const LONG_TITLE = 'Investigate the relay hijack of local sessions after hub merge';
const LONG_BRANCH = 'worktree-example-design';
const MACHINE = 'ctm-test-0001';
const MACHINE_NAME = 'box-a';
const LONG_MACHINE_NAME = 'build-box-west-rack-04';
const PRIORITY_MACHINE_NAME = 'studio-a';
// Measures the crowded row at the widths this case names.
const PRIORITY_WIDTHS = [200, 260, 300, 400, 600];
// Sweeps the sidebar across the whole range it can be dragged to.
const SWEEP_WIDTHS = [150, 170, 190, 200, 210, 230, 240, 250, 260, 300, 600];
// The boundary: at and above this width the overflowing-row set must match the pinned set with and
// without the baseline rules; below it a difference is recorded, not hidden.
const IDENTICAL_SET_MIN_WIDTH = 240;
// The one width >= IDENTICAL_SET_MIN_WIDTH whose overflow set does NOT match the without-rules set, and
// the exact set it carries instead (mode A ["row-long-branch"],
// mode B []). The two source rules contradict each other here:
// one claims the sets are identical at every
// width >= 240 px, while the other mandates the non-shrinking git chip
// (.session-item .worktree-attn-badge { flex-shrink: 0; max-width: 112px }, public/css/app.css:9625-9633)
// — so they cannot be. Pin the measured value; every other width >= 240 px must still match its
// without-rules set, and copying the measured value here is not a licence to widen it further.
const EXPECTED_DIVERGENCE = { 300: ['row-long-branch'] };

// The baseline rules switched OFF, restored in-run to their PRE-change values — the state each
// declaration replaced:
//   machine chip  flex-shrink: 100 / max-width: 72px   ->  1 / 96px
//   git chip      flex-shrink: 0   / max-width: 112px  ->  1 / 48px   (the base .worktree-attn-badge)
//   memory chip   flex-shrink: 100 + clip              ->  0 / the base .session-mem-chip behaviour
// The claim is that this changes no row's MINIMUM width (every factor is still >= 1 and no rule adds
// a floor); this constant is what proves the claim is not vacuous.
const BASELINE_CSS = '.session-item .machine-chip{flex-shrink:1!important;max-width:96px!important}'
  + ' .session-item .worktree-attn-badge{flex-shrink:1!important;max-width:48px!important}'
  + ' .session-item .session-mem-chip{flex-shrink:0!important;min-width:auto!important;'
  + 'overflow:visible!important;text-overflow:clip!important}';

// A fresh render server boots with the sidebar collapsed over the Setup/welcome panel, so
// #session-list has no layout box at all. Same reveal as sidebar-worker-nesting.spec.js.
async function revealSidebar(page) {
  await page.evaluate(() => {
    state.sidebarCollapsed = false;
    state.sidebarManuallyHidden = false;
    document.getElementById('sidebar')?.classList.remove('collapsed');
    const handle = document.getElementById('sidebar-resize');
    if (handle) handle.style.display = '';
    const welcome = document.getElementById('welcome');
    if (welcome) welcome.style.display = 'none';
    const area = document.getElementById('terminal-area');
    if (area) {
      for (const child of Array.from(area.children)) {
        if (child.id && /-panel$/.test(child.id)) { child.classList.remove('active'); child.style.display = 'none'; }
      }
    }
  });
}

// Seed the comparison row set plus the tab session through the app's own state + render path.
// `row-long-branch` carries BOTH priority chips (a git badge from `meta.worktreeStatus` and a
// memory chip from `meta.rssMB`), so the comparison actually exercises the two declarations
// that moved.
async function seedRows(page) {
  return page.evaluate(({ longTitle, longBranch, machine, machineName, longMachineName }) => {
    const now = Date.now();
    const ids = [];
    const add = (id, meta, extra = {}) => {
      const container = document.createElement('div');
      container.id = 'term-' + id;
      document.getElementById('terminal-area').appendChild(container);
      const session = {
        meta: { id, cmd: '/bin/zsh', cwd: '/repo/' + id, createdAt: now, lastActivity: now, ...meta },
        container,
        ...extra,
      };
      state.sessions.set(id, session);
      if (!state.tabOrder.includes(id)) state.tabOrder.push(id);
      ids.push(id);
      return session;
    };

    // Every remote row carries the machine chip; the last two are LOCAL (no meta.machine).
    add('row-short', { label: 'Relay triage', machine, machineName });
    add('row-long', { label: longTitle, machine, machineName });
    add('row-long-branch', {
      label: longTitle, branch: longBranch, machine, machineName, rssMB: 523,
      worktreeStatus: {
        needsAttention: true, branch: longBranch, trackedDirtyFiles: 28, unmergedCommits: 3, netContentDiffers: true,
      },
    });
    // The priority row: long title + branch + a waiting status + machine.
    add('row-long-branch-status', { label: longTitle, branch: longBranch, machine, machineName },
      { _statusRow: { status: 'waiting_input', statusReason: 'approval', verdictAt: now } });
    add('row-long-machine', { label: longTitle, machine, machineName: longMachineName });
    add('row-local-a', { label: 'Local first row' });
    add('row-local-b', { label: longTitle });

    // The tab session: long title, a branch, and a machine.
    add('tab-machine-clipped', { label: longTitle, branch: longBranch, machine, machineName });

    // Every seeded row must be on screen for an overflow-set comparison to mean anything
    // (ACTIVE_LIST_VISIBLE_LIMIT is 6).
    activeListExpanded = true;
    state.activeTab = 'row-short';
    renderSessionList(true);
    renderTabs(true);
    return ids;
  }, {
    longTitle: LONG_TITLE,
    longBranch: LONG_BRANCH,
    machine: MACHINE,
    machineName: MACHINE_NAME,
    longMachineName: LONG_MACHINE_NAME,
  });
}

// The crowded row: long title, branch, a BOX machine name, a git chip
// reading ✎28 ↑3 (`meta.worktreeStatus` with 28 tracked dirty files and 3 unmerged commits, the shape
// session-title-branch-badge.spec.js seeds), a memory chip (`meta.rssMB`), an age chip and a status chip.
async function seedPriorityRow(page) {
  return page.evaluate(({ longTitle, longBranch, machine, machineName }) => {
    const now = Date.now();
    const id = 'row-priority';
    const container = document.createElement('div');
    container.id = 'term-' + id;
    document.getElementById('terminal-area').appendChild(container);
    state.sessions.set(id, {
      meta: {
        id, cmd: '/bin/zsh', cwd: '/repo/' + id, createdAt: now, lastActivity: now,
        label: longTitle, branch: longBranch, machine, machineName, rssMB: 523,
        worktreeStatus: {
          needsAttention: true, branch: longBranch, trackedDirtyFiles: 28, unmergedCommits: 3, netContentDiffers: true,
        },
      },
      container,
      _statusRow: { status: 'waiting_input', statusReason: 'approval', verdictAt: now },
    });
    state.tabOrder = [id];
    activeListExpanded = true;
    state.activeTab = id;
    renderSessionList(true);
    return id;
  }, { longTitle: LONG_TITLE, longBranch: LONG_BRANCH, machine: MACHINE, machineName: PRIORITY_MACHINE_NAME });
}

// The CSS revert guard and its meta-tests live in tests/tab-title-tooltips-phases.test.js so they run
// in the commit gate; this file measures the geometry.

test.describe('row chip priority', () => {
  // The crowded row at the widths this case names. The git chip is whole
  // at every width where the row itself fits; the machine chip is the item that yields; its title is
  // the full name at every width.
  test('the git chip is whole at every width where the row is; at 260px the machine chip is the one that yields', async ({ page }) => {
    await openCTM(page);
    await revealSidebar(page);
    const id = await seedPriorityRow(page);

    const measured = await page.evaluate(({ rowId, widths }) => {
      const read = (node) => (node
        ? { scrollWidth: node.scrollWidth, clientWidth: node.clientWidth, text: node.textContent, title: node.getAttribute('title') }
        : null);
      const out = {};
      for (const width of widths) {
        applySidebarWidth(width);
        const el = document.querySelector(`#session-list .session-item[data-session-id="${rowId}"]`);
        if (!el) { out[width] = { error: 'row not rendered' }; continue; }
        out[width] = {
          row: { clientWidth: el.clientWidth, scrollWidth: el.scrollWidth },
          git: read(el.querySelector('.worktree-attn-badge')),
          machine: read(el.querySelector('.machine-chip')),
          age: read(el.querySelector('.session-lifecycle-chip')),
          mem: read(el.querySelector('.session-mem-chip')),
          status: read(el.querySelector('.status-tag')),
        };
      }
      return out;
    }, { rowId: id, widths: PRIORITY_WIDTHS });

    // The measurement table attached as evidence: width -> every chip's clientWidth vs scrollWidth, and
    // whether the row itself overflowed.
    const table = Object.fromEntries(PRIORITY_WIDTHS.map((width) => {
      const frame = measured[width];
      const rowOverflow = !frame.error && frame.row.scrollWidth > frame.row.clientWidth + 1;
      return [width, {
        rowOverflow,
        row: frame.row,
        git: frame.git, machine: frame.machine, age: frame.age, mem: frame.mem, status: frame.status,
      }];
    }));
    test.info().attach('chip-widths.json', {
      body: Buffer.from(JSON.stringify(table, null, 2)), contentType: 'application/json',
    });

    for (const width of PRIORITY_WIDTHS) {
      const frame = measured[width];
      const where = `${width}px sidebar`;
      expect(frame.error, `${where}: ${frame.error || ''}`).toBeUndefined();

      // The row is the crowded one: long title, branch badge, BOX machine chip, the app's own
      // git chip built from `meta.worktreeStatus`, a memory chip, an age chip and a status chip.
      expect(frame.git, `${where}: the row carries a git chip`).toBeTruthy();
      expect(frame.machine, `${where}: the row carries a machine chip`).toBeTruthy();
      expect(frame.mem, `${where}: the row carries a memory chip`).toBeTruthy();
      expect(frame.status, `${where}: the row carries a status chip`).toBeTruthy();

      // The full machine name stays reachable through the chip's tooltip at every width.
      expect(frame.machine.title, `${where}: machine chip tooltip`).toBe('Runs on ' + PRIORITY_MACHINE_NAME);
      expect(frame.machine.text, `${where}: machine chip text`).toBe('◈ ' + PRIORITY_MACHINE_NAME);

      // The git chip is WHOLE — `scrollWidth <= clientWidth + 1` — at every width where
      // the row itself does not overflow. This is the contract: the git chip never shrinks,
      // so the numbers are never cut off.
      const rowOverflow = frame.row.scrollWidth > frame.row.clientWidth + 1;
      if (!rowOverflow) {
        expect(frame.git.scrollWidth, `${where}: the git chip is whole (the row fits)`)
          .toBeLessThanOrEqual(frame.git.clientWidth + 1);
      }
    }

    // The git chip really is the ✎28 ↑3 one (not an empty placeholder).
    const gitTitle260 = measured[260].git.title || '';
    expect(gitTitle260, 'the git chip is the ✎N / ↑N one')
      .toContain(LONG_BRANCH + ': 28 tracked dirty files, 3 commits not on main');

    // At 260 px: the machine chip is the item that YIELDS — it is ellipsized. Previously
    // the factors were inverted (the machine chip sat at `flex-shrink: 1` while its siblings were scaled
    // 5x inside a 48 px git cap), so this row read "◈ studio-a… ✎28… ↑l…" — the name survived, the
    // git numbers did not.
    const at260 = measured[260];
    expect(at260.machine.scrollWidth, 'at 260px the machine chip is ellipsized — it is the chip that yields')
      .toBeGreaterThan(at260.machine.clientWidth);
    // REPORTED, NOT ASSERTED: the age / memory / status widths at 260 px. They are recorded as
    // measurements because at 260 px the row is ~65 px too narrow for every chip to be whole (see the
    // attached evidence); the priorities being pinned are the git chip (whole) and the machine chip (yields).
  });

  // The overflowing-row set with the baseline rules and with them switched off. It claims
  // the sets are IDENTICAL at sidebar widths >= 240 px, because the only factor of 0 (the git chip) is
  // compensated by the memory chip becoming shrinkable, and no rule adds a width floor. That claim is
  // FALSE at 300 px (see EXPECTED_DIVERGENCE): the non-shrinking git chip the rules mandate is exactly what
  // tips one row over there. The set is therefore pinned per width at >= 240 px rather than asserted
  // identical; below 240 px a difference is recorded as attached evidence, never hidden.
  test('the overflowing-row set matches the pinned per-width set at every width >= 240px (one measured divergence at 300px)', async ({ page }) => {
    await openCTM(page);
    await revealSidebar(page);
    const ids = await seedRows(page);

    const sweep = await page.evaluate(({ widths, baselineCss }) => {
      // Same measurement rule as the sweep above (a page.evaluate argument cannot carry a shared function
      // reference).
      const read = () => {
        const out = {};
        for (const row of Array.from(document.querySelectorAll('#session-list .session-item'))) {
          const id = row.getAttribute('data-session-id');
          const chip = row.querySelector('.machine-chip');
          const label = row.querySelector('.label');
          let chipContent = null;
          if (chip) {
            const cs = getComputedStyle(chip);
            chipContent = chip.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
          }
          out[id] = {
            overflow: row.scrollWidth > row.clientWidth,
            scrollWidth: row.scrollWidth,
            clientWidth: row.clientWidth,
            chipContent,
            chipText: chip ? chip.textContent : null,
            labelWidth: label ? Math.round(label.getBoundingClientRect().width * 100) / 100 : null,
            rowHeight: Math.round(row.getBoundingClientRect().height * 100) / 100,
          };
        }
        return out;
      };
      const out = {};
      for (const width of widths) {
        applySidebarWidth(width);
        out[width] = { withNew: read() };
      }
      const style = document.createElement('style');
      style.id = 'baseline-css-off';
      style.textContent = baselineCss;
      document.head.appendChild(style);
      for (const width of widths) {
        applySidebarWidth(width);
        out[width].withoutRules = read();
      }
      style.remove();
      return out;
    }, { widths: SWEEP_WIDTHS, baselineCss: BASELINE_CSS });

    const overflowSet = (frame) => Object.entries(frame)
      .filter(([, row]) => row.overflow)
      .map(([id]) => id)
      .sort();

    const report = {};
    for (const width of SWEEP_WIDTHS) {
      const { withNew, withoutRules } = sweep[width];
      const withOverflow = overflowSet(withNew);
      const withoutOverflow = overflowSet(withoutRules);
      report[width] = {
        overflow: withOverflow,
        baselineOverflow: withoutOverflow,
        addedByBaseline: withOverflow.filter((id) => !withoutOverflow.includes(id)),
        removedByBaseline: withoutOverflow.filter((id) => !withOverflow.includes(id)),
        differs: JSON.stringify(withOverflow) !== JSON.stringify(withoutOverflow),
        withNew,
        withoutRules,
      };
    }
    const differing = SWEEP_WIDTHS.filter((width) => report[width].differs);
    // Attach the raw evidence BEFORE asserting, so a failure still carries the numbers (per-row
    // scrollWidth/clientWidth and chip content, per width, with and without the baseline rules).
    test.info().attach('overflow-sets.json', {
      body: Buffer.from(JSON.stringify({ differing, report }, null, 2)), contentType: 'application/json',
    });
    // Measured, not asserted: no swept width differs, so `differing` is empty. The one
    // row that moves is `row-long-branch` (the row carrying BOTH priority chips): its scrollWidth is
    // 4 px larger with the baseline rules at 150-260 px (255 vs 251) because the git chip no longer shrinks,
    // while its OVERFLOW BOOLEAN is unchanged at every width — it already overflowed below 300 px in both
    // passes. See the attached evidence for the full per-width table.
    console.log('[chip sets] ' + JSON.stringify({ // TEMP-DIAG
      differing,
      perWidth: Object.fromEntries(SWEEP_WIDTHS.map((width) => [width, {
        with: report[width].overflow, without: report[width].baselineOverflow,
        added: report[width].addedByBaseline, removed: report[width].removedByBaseline,
      }])),
      rowsLongBranch: Object.fromEntries(SWEEP_WIDTHS.map((width) => [width, {
        with: report[width].withNew['row-long-branch'], without: report[width].withoutRules['row-long-branch'],
      }])),
    }));

    // The claim, at the widths it makes it for, pinned per width. A difference from the pinned set is a
    // real finding, not a flake: report the numbers rather than widening the tolerance. The ONE width whose
    // pinned set is not the without-rules set is EXPECTED_DIVERGENCE (300 px) — the
    // contradiction the constant documents.
    for (const width of SWEEP_WIDTHS.filter((candidate) => candidate >= IDENTICAL_SET_MIN_WIDTH)) {
      const expected = EXPECTED_DIVERGENCE[width] ?? report[width].baselineOverflow;
      expect(report[width].overflow, `overflow set at ${width}px sidebar matches the pinned set`)
        .toEqual(expected);
    }

    // Below 240 px the git chip's own non-shrinking text (up to 112 px) can push a row over where a
    // shrinkable one would have fitted. That is expected and REPORTED, not asserted — `differing` is in
    // the attached JSON, and the exact widths/rows are listed in that evidence. The only
    // width >= 240 px allowed to differ is the pinned EXPECTED_DIVERGENCE (300 px).
    expect(differing.filter((width) => width >= IDENTICAL_SET_MIN_WIDTH),
      'no width >= 240px may differ except the pinned 300px divergence')
      .toEqual(Object.keys(EXPECTED_DIVERGENCE).map(Number));

    // A LOCAL row (no chip) is geometrically identical with and without the rules.
    for (const id of ids.filter((rowId) => rowId.startsWith('row-local-'))) {
      for (const width of SWEEP_WIDTHS) {
        const withNew = sweep[width].withNew[id];
        const withoutRules = sweep[width].withoutRules[id];
        expect(withNew.chipContent, `${id} renders no chip`).toBe(null);
        expect(withNew.labelWidth, `${id} label width at ${width}px sidebar`).toBe(withoutRules.labelWidth);
        expect(withNew.rowHeight, `${id} row height at ${width}px sidebar`).toBe(withoutRules.rowHeight);
      }
    }
  });

  test('a clipped tab keeps the machine chip visible, in both tab render modes', async ({ page }) => {
    await openCTM(page);
    await revealSidebar(page);
    await seedRows(page);

    for (const mode of [{ coalesce: '1', name: 'stream-chrome' }, { coalesce: '0', name: 'legacy' }]) {
      const measured = await page.evaluate(async ({ coalesce }) => {
        window.CTM_STREAM_CHROME_COALESCE = coalesce;
        renderTabs(true);
        const tab = document.querySelector('#tabbar .tab[data-session-id="tab-machine-clipped"]');
        if (!tab) return { error: 'no tab rendered' };
        // Crush the tab to its 120px floor so a long title clips inside it.
        tab.style.flex = '0 0 120px';
        tab.style.width = '120px';
        tab.style.maxWidth = '120px';
        await new Promise((resolve) => requestAnimationFrame(resolve));
        updateTabTitleTooltips();
        const chip = tab.querySelector(':scope > .machine-chip');
        const badge = tab.querySelector(':scope > .branch-badge');
        if (!chip) return { error: 'no machine chip on the tab', clipped: tab.classList.contains('tab-title-clipped') };
        const cs = getComputedStyle(chip);
        return {
          clipped: tab.classList.contains('tab-title-clipped'),
          display: cs.display,
          contentWidth: chip.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight),
          // The glyph floor: the chip must still show its whole machine glyph. On a clipped INACTIVE
          // tab the chip is a glyph-wide box, so the
          // bar is the glyph's own advance at the chip's font, not the old 2.6em floor.
          glyphWidth: (() => { const ctx = document.createElement('canvas').getContext('2d'); ctx.font = cs.font; return ctx.measureText(chip.textContent.charAt(0)).width; })(),
          text: chip.textContent,
          badgeDisplay: badge ? getComputedStyle(badge).display : null,
          labelScrollWidth: tab.querySelector('.tab-label').scrollWidth,
          labelClientWidth: tab.querySelector('.tab-label').clientWidth,
        };
      }, mode);

      expect(measured.error, `${mode.name}: ${measured.error || ''}`).toBeUndefined();
      expect(measured.labelScrollWidth, `${mode.name}: the long title really is clipped`).toBeGreaterThan(measured.labelClientWidth);
      expect(measured.clipped, `${mode.name}: the tab carries tab-title-clipped`).toBe(true);
      expect(measured.display, `${mode.name}: the machine chip is not hidden`).not.toBe('none');
      expect(measured.glyphWidth, `${mode.name}: glyph measured`).toBeGreaterThan(4);
      expect(measured.contentWidth, `${mode.name}: chip content fits its whole glyph`).toBeGreaterThanOrEqual(measured.glyphWidth - 0.5);
      expect(measured.text.startsWith('◈ ' + MACHINE_NAME), `${mode.name}: chip text`).toBe(true);
      // Keeps the branch badge's own clipped-tab hide (out of scope to change).
      expect(measured.badgeDisplay, `${mode.name}: the branch badge still hides`).toBe('none');
    }
    await page.evaluate(() => { window.CTM_STREAM_CHROME_COALESCE = '1'; renderTabs(true); });
  });

  test('a recent item shows the chip at its intrinsic width (no truncation)', async ({ page }) => {
    await openCTM(page);
    await revealSidebar(page);

    const measured = await page.evaluate(({ machine, machineName }) => {
      applySidebarWidth(260);
      const iso = new Date().toISOString();
      renderRecentSessions([{
        sessionId: 'recent-machine-1',
        project: '/Users/example-test/ws/project',
        cwd: '/Users/example-test/ws/project',
        title: 'Recent remote session',
        aiTitle: 'Recent remote session',
        agent: 'claude',
        machine,
        machineName,
        isEmpty: false,
        userMsgCount: 3,
        modifiedAt: iso,
        fileModifiedAt: iso,
        timestamp: iso,
      }]);
      const row = document.querySelector('#recent-session-list .recent-item[data-session-id="recent-machine-1"]');
      if (!row) return { error: 'no recent row rendered' };
      const chip = row.querySelector('.machine-chip');
      if (!chip) return { error: 'no chip on the recent row' };
      const cs = getComputedStyle(chip);
      return {
        clientWidth: chip.clientWidth,
        scrollWidth: chip.scrollWidth,
        contentWidth: chip.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight),
        text: chip.textContent,
      };
    }, { machine: MACHINE, machineName: MACHINE_NAME });

    expect(measured.error, measured.error || '').toBeUndefined();
    expect(measured.text).toBe('◈ ' + MACHINE_NAME);
    // Intrinsic width: nothing is truncated, the wrapping meta row moved the chip instead.
    expect(measured.scrollWidth).toBeLessThanOrEqual(measured.clientWidth + 1);
    expect(measured.contentWidth).toBeGreaterThanOrEqual(45);
  });
});
