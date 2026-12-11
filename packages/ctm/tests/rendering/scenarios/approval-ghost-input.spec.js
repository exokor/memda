'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createSession,
  installRenderIsolation,
  openCTM,
  makeCodexTmpDir,
  switchTab,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

function approvalPromptProgram({ clearBeforeApproval, resultFile }) {
  const resultPathLiteral = JSON.stringify(resultFile);
  const lines = [
    "const fs = require('fs');",
    `const resultFile = ${resultPathLiteral};`,
    "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
    'process.stdin.resume();',
    "function w(s) { process.stdout.write(s); }",
    "w('\\x1b[2J\\x1b[H');",
    "w('Would you like to run the following command?\\r\\n\\r\\n');",
    "w('Reason: Inspect local development state.\\r\\n\\r\\n');",
    "w('  $ ls /tmp\\r\\n\\r\\n');",
    "w('\\x1b[36m>\\x1b[0m \\x1b[32m1. Yes, proceed (y)\\x1b[0m\\r\\n');",
    "w('  2. No, and tell Codex what to do differently (esc)\\r\\n\\r\\n');",
    "w('Press enter to confirm or esc to cancel\\r\\n');",
    "process.stdin.on('data', (d) => {",
    "  const hex = Buffer.from(d).toString('hex');",
    "  fs.writeFileSync(resultFile, 'GOT_INPUT:' + hex);",
    "  w('\\r\\nGOT_INPUT:' + hex + '\\r\\n');",
    "  setTimeout(() => {",
    "    w('\\r\\nAFTER_APPROVAL_TRANSITION\\r\\n');",
    `    process.exit(${clearBeforeApproval ? 3 : 0});`,
    '  }, 650);',
    '});',
  ];

  if (clearBeforeApproval) {
    lines.push("setTimeout(() => { w('\\x1b[2J\\x1b[H> '); }, 70);");
    lines.push("setTimeout(() => { fs.writeFileSync(resultFile, 'NO_GHOST_INPUT'); w('\\r\\nNO_GHOST_INPUT\\r\\n'); process.exit(0); }, 1600);");
  } else {
    lines.push("setTimeout(() => { fs.writeFileSync(resultFile, 'TIMEOUT_NO_APPROVAL'); w('\\r\\nTIMEOUT_NO_APPROVAL\\r\\n'); process.exit(2); }, 8000);");
  }

  return lines.join('\n');
}

function claudeApprovalRequiresEnterProgram(resultFile) {
  const resultPathLiteral = JSON.stringify(resultFile);
  return [
    "const fs = require('fs');",
    `const resultFile = ${resultPathLiteral};`,
    "let selected = '';",
    'process.stdin.resume();',
    "function w(s) { process.stdout.write(s); }",
    "w('\\x1b[2J\\x1b[H');",
    "w('\\x1b[1m⏺ Read\\x1b[0m\\r\\n');",
    "w('  /tmp/safe.txt\\r\\n\\r\\n');",
    "w('Do you want to proceed?\\r\\n\\r\\n');",
    "w('\\x1b[36m❯ 1. Yes\\x1b[0m\\r\\n');",
    "w('  2. No\\r\\n');",
    "w('\\x1b[2mEsc to cancel\\x1b[0m\\r\\n');",
    "process.stdin.on('data', (d) => {",
    "  const hex = Buffer.from(d).toString('hex');",
    "  const raw = d.toString('utf8');",
    "  const match = raw.match(/[12]/);",
    "  if (match) { selected = match[0]; w('\\r\\nSELECTED:' + selected + '\\r\\n'); }",
    "  if ((d.includes(13) || d.includes(10)) && selected) {",
    "    fs.writeFileSync(resultFile, 'APPROVED:' + selected);",
    "    w('\\r\\n===CLAUDE_APPROVED===' + selected + '\\r\\n');",
    "    setTimeout(() => process.exit(0), 100);",
    "  } else if (!match) {",
    "    fs.writeFileSync(resultFile, 'UNEXPECTED:' + hex);",
    "    w('\\r\\n===CLAUDE_UNEXPECTED===' + hex + '\\r\\n');",
    "  }",
    '});',
    "setTimeout(() => { fs.writeFileSync(resultFile, 'TIMEOUT_NO_APPROVAL'); process.exit(2); }, 8000);",
  ].join('\n');
}

function claudeProjectScopedApprovalProgram(resultFile) {
  const resultPathLiteral = JSON.stringify(resultFile);
  return [
    "const fs = require('fs');",
    `const resultFile = ${resultPathLiteral};`,
    "let selected = '';",
    "let committed = false;",
    "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
    "process.stdin.resume();",
    "function w(s) { process.stdout.write(s); }",
    "function sticky(label) {",
    "  w('\\x1b[2K✻ Thinking through approval transition... (' + label + ' · ↓ 1.4k tokens · almost done thinking)\\r\\n');",
    "  w('    ✔ \\x1b[2m\\x1b[9mDetect permission prompt\\x1b[0m\\r\\n');",
    "  w('    ■ Confirm durable project-scoped approval\\r\\n');",
    "  w('    □ Render final session summary\\r\\n');",
    "}",
    "w('\\x1b[?2026h\\x1b[2J\\x1b[H');",
    "w('\\x1b[1m⏺ Bash command\\x1b[0m\\r\\n');",
    "w('  cat packages/ctm/server.js\\r\\n\\r\\n');",
    "w('Do you want to proceed?\\r\\n');",
    "w('  1. Yes\\r\\n');",
    "w('\\x1b[36m❯\\x1b[0m \\x1b[32m2. Yes, allow reading from packages/ctm/ from this project\\x1b[0m\\r\\n');",
    "w('  3. No\\r\\n\\r\\n');",
    "w('\\x1b[2mEsc to cancel · Tab to amend · ctrl+e to explain\\x1b[0m\\r\\n');",
    "w('\\x1b[?2026l');",
    "process.stdin.on('data', (d) => {",
    "  const raw = d.toString('utf8');",
    "  const match = raw.match(/[12]/);",
    "  if (match) selected = match[0];",
    "  if ((d.includes(13) || d.includes(10)) && selected && !committed) {",
    "    committed = true;",
    "    fs.writeFileSync(resultFile, 'APPROVED_OPTION:' + selected);",
    "    w('\\x1b[?2026h\\x1b[9A\\x1b[J');",
    "    sticky('frame 1');",
    "    setTimeout(() => {",
    "      w('\\x1b[3A\\x1b[J');",
    "      sticky('frame 2');",
    "    }, 120);",
    "    setTimeout(() => {",
    "      w('\\x1b[3A\\x1b[J');",
    "      w('\\x1b[32m✔\\x1b[0m Tool approved once\\r\\n');",
    "      w('===CLAUDE_ONCE_APPROVAL_DONE===\\r\\n');",
    "      w('\\x1b[?2026l');",
    "      setTimeout(() => process.exit(0), 100);",
    "    }, 420);",
    "  }",
    "});",
    "setTimeout(() => { if (!committed) { fs.writeFileSync(resultFile, 'TIMEOUT_NO_APPROVAL'); process.exit(2); } }, 8000);",
  ].join('\n');
}

function claudeAllowAccessApprovalProgram(resultFile) {
  const resultPathLiteral = JSON.stringify(resultFile);
  return [
    "const fs = require('fs');",
    `const resultFile = ${resultPathLiteral};`,
    "let selected = '';",
    "let committed = false;",
    "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
    "process.stdin.resume();",
    "function w(s) { process.stdout.write(s); }",
    "w('\\x1b[?2026h\\x1b[2J\\x1b[H');",
    "w('\\x1b[1mBash command\\x1b[0m\\r\\n');",
    "w(\"jq -r '.[2].text' /Users/example/.claude/projects/example/tool-results/context.txt > /tmp/cp.json\\r\\n\");",
    "w(\"jq -r 'keys' /tmp/cp.json\\r\\n\");",
    "w(\"jq -r '.sessions | length' /tmp/cp.json\\r\\n\");",
    "w('Examine context pack JSON\\r\\n\\r\\n');",
    "w('Do you want to proceed?\\r\\n\\r\\n');",
    "w('\\x1b[36m❯\\x1b[0m \\x1b[32m1. Yes\\x1b[0m\\r\\n');",
    "w('  2. Yes, and allow access to tmp/ and similar commands\\r\\n');",
    "w('  3. No\\r\\n\\r\\n');",
    "w('\\x1b[2mEsc to cancel · Tab to amend\\x1b[0m\\r\\n\\r\\n');",
    "w('✶ Zigzagging... (52s · ↓ 1.9k tokens · thought for 4s)\\r\\n');",
    "w('  ⎿  Tip: Use /btw to ask a quick side question without interrupting Claude\\r\\n');",
    "w('\\x1b[?2026l');",
    "process.stdin.on('data', (d) => {",
    "  const raw = d.toString('utf8');",
    "  const match = raw.match(/[12]/);",
    "  if (match) selected = match[0];",
    "  if ((d.includes(13) || d.includes(10)) && selected && !committed) {",
    "    committed = true;",
    "    fs.writeFileSync(resultFile, 'APPROVED_OPTION:' + selected);",
    "    w('\\x1b[2J\\x1b[H');",
    "    w('===CLAUDE_ALLOW_ACCESS_APPROVAL_DONE===' + selected + '\\r\\n');",
    "    setTimeout(() => process.exit(0), 100);",
    "  }",
    "});",
    "setTimeout(() => { if (!committed) { fs.writeFileSync(resultFile, 'TIMEOUT_NO_APPROVAL'); process.exit(2); } }, 8000);",
  ].join('\n');
}

function codexApprovalQuietRedrawProgram(resultFile) {
  const resultPathLiteral = JSON.stringify(resultFile);
  return [
    "const fs = require('fs');",
    `const resultFile = ${resultPathLiteral};`,
    "let committed = false;",
    "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
    "process.stdin.resume();",
    "function w(s) { process.stdout.write(s); }",
    "function renderPrompt() {",
    "  w('\\x1b[?2026h\\x1b[2J\\x1b[H');",
    "  w('\\x1b[48;5;22m\\x1b[37m 10 - old highlighted diff line\\x1b[0m\\r\\n');",
    "  w('\\x1b[48;5;28m\\x1b[37m 10 + new highlighted diff line\\x1b[0m\\r\\n\\r\\n');",
    "  w('Would you like to run the following command?\\r\\n\\r\\n');",
    "  w('Reason: Inspect local development state.\\r\\n\\r\\n');",
    "  w('  $ ls /tmp\\r\\n\\r\\n');",
    "  w('\\x1b[36m>\\x1b[0m \\x1b[32m1. Yes, proceed (y)\\x1b[0m\\r\\n');",
    "  w('  2. Yes, and don\\'t ask again for these files (a)\\r\\n');",
    "  w('  3. No, and tell Codex what to do differently (esc)\\r\\n\\r\\n');",
    "  w('Press enter to confirm or esc to cancel\\r\\n');",
    "  w('\\x1b[?2026l');",
    "}",
    "renderPrompt();",
    "process.stdin.on('data', (d) => {",
    "  const raw = d.toString('utf8');",
    "  if (!/[ay]/i.test(raw) || committed) return;",
    "  committed = true;",
    "  fs.writeFileSync(resultFile, 'APPROVED:' + raw.replace(/\\r|\\n/g, ''));",
    "  setTimeout(() => {",
    "    w('\\x1b[?2026h\\x1b[2J\\x1b[H\\x1b[0m');",
    "    w('AUTO_APPROVAL_CLEAN_FRAME\\r\\n');",
    "    w('FINAL_DEFAULT_ATTRS\\r\\n');",
    "    w('\\x1b[?2026l');",
    "  }, 30);",
    "});",
    "setTimeout(() => { if (!committed) { fs.writeFileSync(resultFile, 'TIMEOUT_NO_APPROVAL'); process.exit(2); } }, 8000);",
  ].join('\n');
}

function writeCodexMockRunner(source) {
  // Place under a claude-free base so `detectAgentType` resolves to "codex"
  // rather than misclassifying as "claude" (sandbox os.tmpdir() is /tmp/claude-501).
  const dir = makeCodexTmpDir('approval-mock');
  const runner = path.join(dir, `ctm-codex-approval-mock-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.js`);
  fs.writeFileSync(runner, `#!/usr/bin/env node\n'use strict';\n${source}\n`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}

function writeClaudeMockRunner(source) {
  const runner = path.join(os.tmpdir(), `ctm-claude-approval-mock-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.js`);
  fs.writeFileSync(runner, `#!/usr/bin/env node\n'use strict';\n${source}\n`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}

// The mock providers publish their verdict through this file, so polling it IS waiting on the state
// every assertion after it reads. No private deadline and no sleep: `expect.poll` is bounded by the
// config's own expect timeout (tests/rendering/playwright.config.js:34, the per-test guard), and a
// loaded host only makes the poll take longer, never changes the verdict. Returns the matching text.
async function waitForFileText(file, predicate) {
  let text = '<missing>';
  await expect.poll(() => {
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch { /* expected: the provider has not written its verdict file yet */ }
    return predicate(text);
  }, { message: `waiting for ${file} to satisfy its predicate` }).toBe(true);
  return text;
}

async function installApprovalProbe(page) {
  await page.evaluate(() => {
    window.__approvalEvents = [];
    window.__approvalWireEvents = [];
    window._ctmState.ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg && msg.type === 'approval-decision') {
          window.__approvalEvents.push(msg);
        }
        if (msg && ['snapshot', 'frame', 'exit'].includes(msg.type)) {
          const payload = String(msg.data || msg.ansiPatch || '');
          window.__approvalWireEvents.push({
            type: msg.type,
            id: msg.id || msg.sessionId || '',
            restoreSource: msg.restoreSource || '',
            bytes: payload.length,
            hasProjectApprovalDone: payload.includes('===CLAUDE_ONCE_APPROVAL_DONE==='),
            hasAllowAccessApprovalDone: payload.includes('===CLAUDE_ALLOW_ACCESS_APPROVAL_DONE===1'),
            hasExitBanner: payload.includes('[Process exited with code '),
            exitBannerIncluded: !!msg.exitBannerIncluded,
            at: Date.now(),
          });
          if (window.__approvalWireEvents.length > 100) window.__approvalWireEvents.shift();
        }
      } catch {
        // Ignore non-JSON websocket frames.
      }
    });
  });
}

async function selectTerminalView(page, sessionId) {
  const terminalTab = page.locator(`#session-view-tab-terminal-${sessionId}`);
  await terminalTab.click();
  await expect(terminalTab).toHaveAttribute('aria-selected', 'true');
}

test.describe('approval ghost input prevention', () => {
  test('does not type an approval shortcut after a low-byte prompt clear', async ({ page }) => {
    test.setTimeout(45_000);

    await openCTM(page);
    await installApprovalProbe(page);

    const resultFile = path.join(os.tmpdir(), `ctm-codex-approval-result-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
    const runner = writeCodexMockRunner(approvalPromptProgram({ clearBeforeApproval: true, resultFile }));

    try {
      const sessionId = await createSession(page, runner, []);

      const result = await waitForFileText(resultFile, text => text === 'NO_GHOST_INPUT' || text.startsWith('GOT_INPUT:'));
      expect(result).toBe('NO_GHOST_INPUT');

      const events = await page.evaluate((sid) => (window.__approvalEvents || []).filter((evt) => evt.sessionId === sid), sessionId);
      expect(events.every((evt) => evt.decision !== 'approved')).toBe(true);
    } finally {
      fs.rmSync(runner, { force: true });
      fs.rmSync(resultFile, { force: true });
    }
  });

  test('still auto-approves a live safe Codex prompt', async ({ page }) => {
    test.setTimeout(45_000);

    await openCTM(page);

    const resultFile = path.join(os.tmpdir(), `ctm-codex-approval-result-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
    const runner = writeCodexMockRunner(approvalPromptProgram({ clearBeforeApproval: false, resultFile }));

    try {
      await createSession(page, runner, []);

      const result = await waitForFileText(resultFile, text => text === 'GOT_INPUT:79' || text === 'TIMEOUT_NO_APPROVAL');
      expect(result).toBe('GOT_INPUT:79');
    } finally {
      fs.rmSync(runner, { force: true });
      fs.rmSync(resultFile, { force: true });
    }
  });

  test('auto-approves a Claude Code prompt that commits only after Enter', async ({ page }) => {
    test.setTimeout(45_000);

    await openCTM(page);
    await installApprovalProbe(page);

    const resultFile = path.join(os.tmpdir(), `ctm-claude-approval-result-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
    const runner = writeClaudeMockRunner(claudeApprovalRequiresEnterProgram(resultFile));

    try {
      const sessionId = await createSession(page, runner, []);

      const result = await waitForFileText(resultFile, text => text.startsWith('APPROVED:') || text === 'TIMEOUT_NO_APPROVAL');
      expect(result, `expected Claude approval to be submitted, got ${result}`).toBe('APPROVED:1');

      // This short-lived provider proves byte delivery through its result file. The
      // websocket approved event is emitted only after a separately verified transition.
    } finally {
      fs.rmSync(runner, { force: true });
      fs.rmSync(resultFile, { force: true });
    }
  });

  test('auto-approves Claude Code once when a project-scoped option is also offered', async ({ page }) => {
    test.setTimeout(45_000);

    await openCTM(page);
    await installApprovalProbe(page);

    const resultFile = path.join(os.tmpdir(), `ctm-claude-project-approval-result-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
    const runner = writeClaudeMockRunner(claudeProjectScopedApprovalProgram(resultFile));

    try {
      const sessionId = await createSession(page, runner, []);
      const result = await waitForFileText(resultFile, text => text.startsWith('APPROVED_OPTION:') || text === 'TIMEOUT_NO_APPROVAL');
      expect(result).toBe('APPROVED_OPTION:1');
      await selectTerminalView(page, sessionId);

      const { waitForTerminalOutput, getTerminalText } = require('../helpers/terminal-helpers');
      try {
        await waitForTerminalOutput(page, '===CLAUDE_ONCE_APPROVAL_DONE===', { sessionId });
      } catch (error) {
        const wire = await page.evaluate((sid) => (window.__approvalWireEvents || []).filter((evt) => evt.id === sid), sessionId);
        error.message += `\napproval wire events: ${JSON.stringify(wire)}`;
        throw error;
      }
      const text = await getTerminalText(page, sessionId);
      expect(text).toContain('Tool approved once');
      expect(text).toContain('===CLAUDE_ONCE_APPROVAL_DONE===');
      expect(text).not.toContain('Do you want to proceed?');
      expect(text).not.toContain('Yes, allow reading from');
      expect(text).not.toContain(String.fromCharCode(0x1b));

      // This short-lived provider proves byte delivery through its result file. The
      // websocket approved event is emitted only after a separately verified transition.
    } finally {
      fs.rmSync(runner, { force: true });
      fs.rmSync(resultFile, { force: true });
    }
  });

  test('auto-approves Claude Code once when an allow-access option is also offered', async ({ page }) => {
    test.setTimeout(45_000);

    await openCTM(page);
    await installApprovalProbe(page);

    const resultFile = path.join(os.tmpdir(), `ctm-claude-access-approval-result-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
    const runner = writeClaudeMockRunner(claudeAllowAccessApprovalProgram(resultFile));

    try {
      const sessionId = await createSession(page, runner, []);
      const result = await waitForFileText(resultFile, text => text.startsWith('APPROVED_OPTION:') || text === 'TIMEOUT_NO_APPROVAL');
      expect(result).toBe('APPROVED_OPTION:1');
      await selectTerminalView(page, sessionId);

      const { waitForTerminalOutput, getTerminalText } = require('../helpers/terminal-helpers');
      try {
        await waitForTerminalOutput(page, '===CLAUDE_ALLOW_ACCESS_APPROVAL_DONE===1', { sessionId });
      } catch (error) {
        const wire = await page.evaluate((sid) => (window.__approvalWireEvents || []).filter((evt) => evt.id === sid), sessionId);
        error.message += `\napproval wire events: ${JSON.stringify(wire)}`;
        throw error;
      }
      const text = await getTerminalText(page, sessionId);
      expect(text).toContain('===CLAUDE_ALLOW_ACCESS_APPROVAL_DONE===1');
      expect(text).not.toContain('Do you want to proceed?');
      expect(text).not.toContain('allow access to tmp/');

      // This short-lived provider proves byte delivery through its result file. The
      // websocket approved event is emitted only after a separately verified transition.
    } finally {
      fs.rmSync(runner, { force: true });
      fs.rmSync(resultFile, { force: true });
    }
  });

  test('repairs a Codex approval redraw even when no later output arrives', async ({ page }) => {
    test.setTimeout(60_000);

    await openCTM(page);
    await installApprovalProbe(page);

    const resultFile = path.join(os.tmpdir(), `ctm-codex-quiet-approval-result-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
    const runner = writeCodexMockRunner(codexApprovalQuietRedrawProgram(resultFile));

    try {
      const sessionId = await createSession(page, runner, []);
      const result = await waitForFileText(resultFile, text => text.startsWith('APPROVED:') || text === 'TIMEOUT_NO_APPROVAL');
      expect(result).toMatch(/^APPROVED:[ay]$/);
      await selectTerminalView(page, sessionId);

      const { waitForTerminalOutput, getTerminalText } = require('../helpers/terminal-helpers');
      await waitForTerminalOutput(page, 'FINAL_DEFAULT_ATTRS', { sessionId });

      const text = await getTerminalText(page, sessionId);
      expect(text).toContain('AUTO_APPROVAL_CLEAN_FRAME');
      expect(text).toContain('FINAL_DEFAULT_ATTRS');
      expect(text).not.toContain("don't ask again for these files");
      expect(text).not.toContain('Press enter to confirm');

      const finalLineAttrs = await page.evaluate((sid) => {
        const s = window._ctmState.sessions.get(sid);
        const buf = s && s.term && s.term.buffer && s.term.buffer.active;
        if (!buf) return null;
        for (let row = 0; row < buf.length; row++) {
          const line = buf.getLine(row);
          if (!line) continue;
          const text = line.translateToString(true);
          const col = text.indexOf('FINAL_DEFAULT_ATTRS');
          if (col < 0) continue;
          const attrs = [];
          for (let x = col; x < col + 'FINAL_DEFAULT_ATTRS'.length; x++) {
            const cell = line.getCell(x);
            if (cell) attrs.push({
              bgMode: cell.getBgColorMode(),
              bg: cell.getBgColor(),
              fgMode: cell.getFgColorMode(),
              fg: cell.getFgColor(),
            });
          }
          return attrs;
        }
        return null;
      }, sessionId);

      expect(finalLineAttrs).toBeTruthy();
      expect(finalLineAttrs.every(cell => cell.bgMode === 0 && cell.bg === -1)).toBe(true);

      // This short-lived provider proves byte delivery through its result file. The
      // websocket approved event is emitted only after a separately verified transition.
    } finally {
      fs.rmSync(runner, { force: true });
      fs.rmSync(resultFile, { force: true });
    }
  });
});
