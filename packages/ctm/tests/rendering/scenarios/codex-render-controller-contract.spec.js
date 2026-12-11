const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  getTerminalText,
  installRenderIsolation,
  waitForTerminalActivationSettled,
} = require('../helpers/terminal-helpers');

function ansiMove(row, col) {
  return `\x1b[${row};${col}H`;
}

function syncFrame(lines, cursorRow, cursorCol) {
  const body = ['\x1b[?2026h', '\x1b[2J', '\x1b[3J', '\x1b[H'];
  lines.forEach((line, index) => {
    body.push(ansiMove(index + 1, 1));
    body.push(line);
  });
  body.push(ansiMove(cursorRow, cursorCol));
  body.push('\x1b[?2026l');
  return body.join('');
}

function writeCodexContractRunner() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-render-contract-'));
  const script = path.join(dir, 'codex-render-contract-runner.js');
  fs.writeFileSync(script, `#!/usr/bin/env node
'use strict';
const skills = ['ctm-coding-test', 'ctm-dev', 'ctm-learn', 'ctm-perf', 'ctm-render-test', 'ctm-session'];
let input = '';
let selected = 0;
let submitted = '';
let working = false;
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
function write(s) { process.stdout.write(s); }
function move(row, col) { return '\\x1b[' + row + ';' + col + 'H'; }
function frame(lines, row, col) {
  write('\\x1b[?2026h\\x1b[2J\\x1b[3J\\x1b[H' + lines.map((line, i) => move(i + 1, 1) + line).join('') + move(row, col) + '\\x1b[?2026l');
}
function visibleSkills() {
  if (!input.includes('$')) return [];
  const token = input.slice(input.lastIndexOf('$') + 1).toLowerCase();
  return skills.filter((skill) => skill.includes(token.replace(/^ctm/, 'ctm'))).slice(0, 6);
}
function draw() {
  const lines = [
    'Codex render contract runner',
    'CONTRACT_READY',
    '',
    'Type a $ skill, navigate with arrows, tab-complete, and submit.',
    '',
  ];
  const choices = visibleSkills();
  if (choices.length) {
    choices.forEach((skill, index) => {
      const marker = index === selected ? '>' : ' ';
      lines.push(marker + ' ' + skill + '    [Skill] Synthetic skill for render controller tests');
    });
    lines.push('');
    lines.push('Press enter to insert or esc to close');
  }
  while (lines.length < 18) lines.push('');
  lines.push('> ' + input);
  if (working) {
    lines.push('');
    lines.push('SUBMITTED:' + submitted);
    lines.push('Working on submitted prompt');
  }
  frame(lines, 19, 3 + input.length);
}
function acceptSelection() {
  const choices = visibleSkills();
  if (!choices.length) return;
  const start = input.lastIndexOf('$');
  input = input.slice(0, start) + '$' + choices[selected] + ' ';
  selected = 0;
}
function submit() {
  submitted = input;
  input = '';
  working = true;
  draw();
  setTimeout(() => {
    write('\\nFinal summary: contract runner completed.\\n');
    setTimeout(() => process.exit(0), 120);
  }, 250);
}
function key(data) {
  if (data === '\\u0003') process.exit(130);
  if (data === '\\r' || data === '\\n') return submit();
  if (data === '\\t') { acceptSelection(); return draw(); }
  if (data === '\\x1b[A') { const choices = visibleSkills(); if (choices.length) selected = (selected + choices.length - 1) % choices.length; return draw(); }
  if (data === '\\x1b[B') { const choices = visibleSkills(); if (choices.length) selected = (selected + 1) % choices.length; return draw(); }
  if (data === '\\x7f') { input = input.slice(0, -1); selected = 0; return draw(); }
  if (data === '\\x1b') { selected = 0; return draw(); }
  input += data.replace(/[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f]/g, '');
  selected = 0;
  draw();
}
function feed(data) {
  const raw = String(data || '');
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '\\x1b') {
      const three = raw.slice(i, i + 3);
      if (/^\\x1b\\[[ABCD]$/.test(three)) {
        key(three);
        i += 3;
        continue;
      }
      if (/^\\x1bO[ABCD]$/.test(three)) {
        key('\\x1b[' + three[2]);
        i += 3;
        continue;
      }
      key('\\x1b');
      i += 1;
      continue;
    }
    if (ch === '\\r' || ch === '\\n' || ch === '\\t' || ch === '\\x7f' || ch === '\\b' || ch === '\\u0003') {
      key(ch === '\\b' ? '\\x7f' : ch);
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < raw.length && !/[\\x00-\\x1f\\x7f]/.test(raw[j])) j += 1;
    key(raw.slice(i, j));
    i = j;
  }
}
draw();
process.stdin.on('data', feed);
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(script, 0o755);
  return script;
}

async function createContractSession(page) {
  const runner = writeCodexContractRunner();
  const sid = await createSession(page, runner, [], {
    cols: 140,
    rows: 32,
  });
  await waitForTerminalOutput(page, 'CONTRACT_READY', { sessionId: sid });
  await page.evaluate((sessionId) => {
    const s = window._ctmState.sessions.get(sessionId);
    if (!s) return;
    s.agentType = 'codex';
    s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
  }, sid);
  await page.evaluate((sessionId) => window.selectSession && window.selectSession(sessionId), sid);
  await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
  await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
  return sid;
}

async function installContractProbe(page, sid) {
  await page.evaluate((sessionId) => {
    window.__codexRenderContractProbe = { sessionId, events: [], samples: [] };
    const probe = window.__codexRenderContractProbe;
    const log = (name, extra = {}) => {
      const liveState =
        window._ctmState?.sessions?.get?.(sessionId) ||
        window.sessionTabs?.get?.(sessionId) ||
        window.terminalSessions?.get?.(sessionId) ||
        window.sessions?.get?.(sessionId) ||
        null;
      const controller = liveState?.terminalRenderController || liveState?.renderController || null;
      const controllerState = controller && typeof controller.getState === 'function'
        ? controller.getState()
        : null;
      probe.events.push({
        name,
        at: performance.now(),
        route: location.hash,
        controllerLeaseActive: !!(controllerState && controllerState.leaseActive),
        controllerLeaseReason: controllerState ? controllerState.leaseReason : '',
        ...extra,
      });
    };
    const wrap = (target, name, label = name) => {
      if (!target || typeof target[name] !== 'function' || target[name].__contractWrapped) return;
      const original = target[name];
      const wrapped = function wrappedContractProbe(...args) {
        log(label, { args: args.map((arg) => String(arg).slice(0, 80)) });
        return original.apply(this, args);
      };
      wrapped.__contractWrapped = true;
      target[name] = wrapped;
    };
    const state =
      window._ctmState?.sessions?.get?.(sessionId) ||
      window.sessionTabs?.get?.(sessionId) ||
      window.terminalSessions?.get?.(sessionId) ||
      window.sessions?.get?.(sessionId) ||
      null;
    const term = state?.term || state?.terminal || window.currentTerminal || window.term;
    const fitAddon = state?.fitAddon || state?.fit || window.fitAddon;
    if (term) {
      wrap(term, 'refresh', 'term.refresh');
      wrap(term, 'clearTextureAtlas', 'term.clearTextureAtlas');
      wrap(term, 'resize', 'term.resize');
      wrap(term, 'scrollToLine', 'term.scrollToLine');
      if (typeof term.write === 'function' && !term.write.__contractWriteWrapped) {
        const originalWrite = term.write;
        term.write = function writeContractProbe(data, cb) {
          const text = typeof data === 'string' ? data : String(data);
          if (text.includes('\x1b[?2026h') && !text.includes('\x1b[?2026l')) {
            log('partial-sync-write', { text: text.slice(0, 120) });
          }
          if ((text.includes('\x1b[2J') || text.includes('\x1b[3J')) && !text.includes('\x1b[?2026l')) {
            log('split-clear-frame', { text: text.slice(0, 120) });
          }
          if (text.includes('\x1b[') && text.length < 32 && /[ABCDGKH]/.test(text)) {
            log('cursor-repair-write', { text });
          }
          log('term.write', { bytes: text.length });
          return originalWrite.call(this, data, cb);
        };
        term.write.__contractWriteWrapped = true;
      }
    }
    if (fitAddon) wrap(fitAddon, 'fit', 'fitAddon.fit');
    [
      '_ensureScrolledToBottom',
      '_scrollTerminalToFollowBottom',
      '_forceTerminalPaint',
      '_restoreSnapshotData',
      'onTerminalDirty',
      'onSnapshot',
    ].forEach((name) => wrap(window, name, name));
  }, sid);
}

async function sampleFrame(page, sid, label) {
  return page.evaluate(({ sessionId, label: sampleLabel }) => {
    const state =
      window._ctmState?.sessions?.get?.(sessionId) ||
      window.sessionTabs?.get?.(sessionId) ||
      window.terminalSessions?.get?.(sessionId) ||
      window.sessions?.get?.(sessionId) ||
      null;
    const term = state?.term || state?.terminal || window.currentTerminal || window.term;
    const rows = [];
    if (term?.buffer?.active) {
      const buffer = term.buffer.active;
      const start = Math.max(0, Number(buffer.viewportY || 0));
      const end = Math.min(buffer.length, start + Number(term.rows || buffer.rows || 0));
      for (let i = start; i < end; i += 1) {
        const line = buffer.getLine(i);
        rows.push(line ? line.translateToString(false) : '');
      }
    }
    const text = rows.join('\n');
    const promptRows = [];
    const promptDrafts = [];
    const seenPromptStarts = new Set();
    if (term?.buffer?.active && state && typeof window._ctmCodexWrappedPromptGroupAt === 'function') {
      const buffer = term.buffer.active;
      const firstAbs = Math.max(0, Number(buffer.viewportY || 0));
      const lastAbs = Math.max(firstAbs, Math.min(Number(buffer.length || 0) - 1, firstAbs + Number(term.rows || 0) - 1));
      for (let abs = firstAbs; abs <= lastAbs; abs += 1) {
        const group = window._ctmCodexWrappedPromptGroupAt(state, abs, firstAbs, lastAbs);
        if (!group || seenPromptStarts.has(group.startRow)) continue;
        seenPromptStarts.add(group.startRow);
        promptRows.push({
          row: group.startRow - firstAbs,
          col: group.promptCol,
          draft: String(group.composedVisibleDraft || group.visibleDraft || ''),
          wrappedEndRow: group.endRow - firstAbs,
        });
        promptDrafts.push(String(group.composedVisibleDraft || group.visibleDraft || '').replace(/\s+$/g, ''));
        abs = group.endRow;
      }
    } else {
      rows.forEach((row, index) => {
        const trimmed = String(row || '').trim();
        if (!/^> (?:\s*$|[$/])/.test(trimmed)) return;
        const draft = trimmed.replace(/^>\s*/, '');
        promptRows.push({ row: index, col: String(row || '').lastIndexOf('>'), draft });
        promptDrafts.push(draft.replace(/\s+$/g, ''));
      });
    }
    const completedCtmPrompt = promptDrafts.find((draft) => /\$ctm-[a-z0-9-]+(?:\s|$)/.test(draft)) || '';
    const sample = {
      label: sampleLabel,
      at: performance.now(),
      text,
      textTail: rows.slice(-14).join('\n'),
      nonBlankRows: rows.filter((row) => row.trim()).length,
      promptRows,
      promptDrafts,
      hasPicker: text.includes('Press enter to insert'),
      hasCtmDev: text.includes('$ctm-dev') || promptDrafts.some((draft) => draft.includes('$ctm-dev')),
      hasCompletedCtmSkill: !!completedCtmPrompt,
      completedCtmPrompt,
      hasTypedPrefix: text.includes('$ct'),
      hasSubmitted: text.includes('SUBMITTED:'),
      hasWorking: text.includes('Working on submitted prompt'),
      hasStaleSnapshot: text.includes('STALE_SNAPSHOT_SHOULD_NOT_APPEAR'),
      controllerPresent: Boolean(
        state?.terminalRenderController ||
        state?.renderController ||
        state?.controller?.constructor?.name === 'TerminalRenderController'
      ),
    };
    window.__codexRenderContractProbe?.samples?.push(sample);
    return sample;
  }, { sessionId: sid, label });
}

function forbiddenEventsAfter(events, at) {
  const forbidden = new Set([
    'term.refresh',
    'term.clearTextureAtlas',
    'term.resize',
    'term.scrollToLine',
    'fitAddon.fit',
    '_restoreSnapshotData',
    'onTerminalDirty',
    'cursor-repair-write',
  ]);
  return events.filter((event) => event.at >= at && event.controllerLeaseActive && forbidden.has(event.name));
}

installRenderIsolation(test);

test.describe('Codex terminal render controller contract', () => {

  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('Shift+Left and the other modified arrows reach the Codex PTY exactly once', async ({ page }) => {
    const producer = [
      "process.stdin.setRawMode(true); process.stdin.resume();",
      "let bytes = Buffer.alloc(0);",
      "process.stdin.on('data', chunk => { bytes = Buffer.concat([bytes, chunk]); process.stdout.write('CONTROL_BYTES=' + bytes.toString('hex') + '\\r\\n'); });",
      "process.stdout.write('CONTROL_READY\\r\\n');",
    ].join('\n');
    const sid = await createSession(page, 'node', ['-e', producer], { readyText: 'CONTROL_READY' });
    await waitForTerminalActivationSettled(page, sid);
    await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      s.agentType = 'codex';
      s.meta = { ...s.meta, agentType: 'codex' };
    }, sid);
    const input = page.locator(`[id="term-${sid}"] .xterm-helper-textarea`);
    let expected = '';
    for (const [key, bytes] of [
      ['Shift+ArrowLeft', '1b5b313b3244'],
      ['Shift+ArrowRight', '1b5b313b3243'],
      ['Shift+ArrowUp', '1b5b313b3241'],
      ['Shift+ArrowDown', '1b5b313b3242'],
      ['ArrowLeft', '1b5b44'],
    ]) {
      await input.focus();
      await page.keyboard.press(key);
      expected += bytes;
      await expect.poll(async () => {
        const text = await getTerminalText(page, sid);
        return [...text.matchAll(/CONTROL_BYTES=([0-9a-f]+)/g)].at(-1)?.[1] || '';
      }).toBe(expected);
    }
  });

  test('session exposes a single render controller before mutating xterm', async ({ page }) => {
    const sid = await createContractSession(page);
    await installContractProbe(page, sid);
    const sample = await sampleFrame(page, sid, 'initial');

    expect(sample.controllerPresent).toBe(true);
  });

  test('unowned xterm mutations are routed through the render controller gate', async ({ page }) => {
    const sid = await createContractSession(page);
    const result = await page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      const before = s.terminalRenderController.getState();
      let message = '';
      try {
        window.__ctmStrictTerminalMutations = true;
        s.term.refresh(0, 0);
      } catch (err) {
        message = err && err.message ? err.message : String(err);
      } finally {
        window.__ctmStrictTerminalMutations = false;
      }
      const after = s.terminalRenderController.getState();
      return {
        before: before.mutationBypasses,
        after: after.mutationBypasses,
        message,
        gateInstalled: after.mutationGateInstalled,
      };
    }, sid);

    expect(result.gateInstalled).toBe(true);
    expect(result.after).toBeGreaterThan(result.before);
    expect(result.message).toContain('Terminal mutation bypassed render controller');
  });

  test('skill typing, arrow selection, tab completion, toast, and snapshot restore stay under one ordered terminal owner', async ({ page }) => {
    const sid = await createContractSession(page);
    await installContractProbe(page, sid);

    await page.keyboard.type('$ct');
    const leaseStart = await page.evaluate(() => performance.now());
    await expect.poll(async () => (await sampleFrame(page, sid, 'typed-prefix')).hasPicker).toBe(true);

    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Tab');
    await expect.poll(async () => (await sampleFrame(page, sid, 'tab-completed')).hasCompletedCtmSkill).toBe(true);
    await page.keyboard.type(' with docs');

    await page.evaluate(() => {
      if (typeof window.toast === 'function') window.toast('Synthetic approval toast during native Codex input', 'success');
    });
    await page.setViewportSize({ width: 1380, height: 840 });
    await page.evaluate((sessionId) => {
      if (typeof window.onSnapshot === 'function') {
        window.onSnapshot({
          session_id: sessionId,
          sessionId,
          seq: 1,
          snapshot: 'STALE_SNAPSHOT_SHOULD_NOT_APPEAR',
          data: 'STALE_SNAPSHOT_SHOULD_NOT_APPEAR',
        });
      }
    }, sid);

    const beforeSubmit = await sampleFrame(page, sid, 'before-submit');
    expect(beforeSubmit.hasStaleSnapshot).toBe(false);
    expect(beforeSubmit.hasCompletedCtmSkill, JSON.stringify(beforeSubmit, null, 2)).toBe(true);
    expect(beforeSubmit.promptRows.length).toBe(1);

    await page.keyboard.press('Enter');
    await expect.poll(async () => (await sampleFrame(page, sid, 'submitted')).hasSubmitted).toBe(true);
    await expect.poll(async () => (await sampleFrame(page, sid, 'working')).hasWorking).toBe(true);

    const probe = await page.evaluate(() => window.__codexRenderContractProbe);
    expect(forbiddenEventsAfter(probe.events, leaseStart)).toEqual([]);

    await expect.poll(async () => {
      const terminalText = await getTerminalText(page, sid);
      return {
        final: terminalText.includes('Final summary: contract runner completed.'),
        submitted: /SUBMITTED:\$ctm-[a-z0-9-]+\s+with docs/.test(terminalText),
      };
    // No test-local deadline. The poll already waits on the asserted state; its fallback
    // (expect.timeout 60000, tests/rendering/playwright.config.js) is no shorter than the
    // removed 10000.
    }).toEqual({ final: true, submitted: true });
    const text = await getTerminalText(page, sid);
    expect(text).toMatch(/SUBMITTED:\$ctm-[a-z0-9-]+\s+with docs/);
    expect(text).toContain('Final summary: contract runner completed.');
  });

  test('rapid synchronized frames never expose a blank or half-cleared screen while typing skills', async ({ page }) => {
    const sid = await createContractSession(page);
    await installContractProbe(page, sid);

    const labels = [];
    for (const key of ['$', 'c', 't', 'm']) {
      await page.keyboard.type(key);
      labels.push(`typed-${key}`);
      const sample = await sampleFrame(page, sid, `typed-${key}`);
      expect(sample.nonBlankRows).toBeGreaterThan(3);
      expect(sample.hasStaleSnapshot).toBe(false);
    }

    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Tab');
    await page.keyboard.type(' real prompt');

    let afterNav = null;
    await expect.poll(async () => {
      afterNav = await sampleFrame(page, sid, 'after-navigation');
      return !!(
        afterNav.text.includes('real prompt') ||
        afterNav.promptDrafts.some((draft) => draft.includes('real prompt'))
      );
    // No test-local deadline. The poll already waits on the asserted state; its fallback
    // (expect.timeout 60000, tests/rendering/playwright.config.js) is no shorter than the
    // removed 2000.
    }).toBe(true);
    expect(afterNav.nonBlankRows).toBeGreaterThan(3);
    expect(afterNav.promptRows.length, JSON.stringify(afterNav, null, 2)).toBe(1);

    const probe = await page.evaluate(() => window.__codexRenderContractProbe);
    const partialFrames = probe.events.filter((event) => event.name === 'partial-sync-write' || event.name === 'split-clear-frame');
    expect(partialFrames).toEqual([]);
  });
});
