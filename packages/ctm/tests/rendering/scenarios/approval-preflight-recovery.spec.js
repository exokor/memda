const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSession, installRenderIsolation, openCTM, waitForTerminalOutput } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test('never-sent unstable approval recovers with one write and a fresh immutable audit row', async ({ page }) => {
  test.setTimeout(90000);
  await openCTM(page);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-preflight-recovery-'));
  const runner = path.join(dir, 'codex');
  const stable = path.join(dir, 'stable');
  const start = path.join(dir, 'start');
  const inputs = path.join(dir, 'inputs');
  fs.writeFileSync(runner, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let tick = 0;
function draw() {
  if (!fs.existsSync(${JSON.stringify(start)})) return;
  tick += 1;
  const reason = fs.existsSync(${JSON.stringify(stable)}) ? 'inspect' : 'inspect ' + tick;
  process.stdout.write('\\x1b[?1049h\\x1b[2J\\x1b[HObservation ' + tick + '\\r\\nWould you like to run the following command?\\r\\nReason: ' + reason + '\\r\\n$ pwd\\r\\n\\x1b[36m›\\x1b[0m \\x1b[32m1. Yes, proceed (y)\\x1b[0m\\r\\n  2. No, and tell Codex what to do differently (esc)\\r\\nPress enter to confirm or esc to cancel\\r\\n');
}
process.stdout.write('PREFLIGHT_FIXTURE_READY\\r\\n');
const timer = setInterval(draw, 25);
process.stdin.on('data', data => { fs.appendFileSync(${JSON.stringify(inputs)}, data.toString('hex') + '\\n'); clearInterval(timer); process.stdout.write('\\x1b[2J\\x1b[HTask running\\r\\nesc to interrupt\\r\\n'); });
setTimeout(() => process.exit(0), 95000);
`, { mode: 0o755 });
  const sid = await createSession(page, runner, [], { readyText: 'PREFLIGHT_FIXTURE_READY', env: { HOME: dir, CODEX_HOME: path.join(dir, '.codex'), CTM_TEST_HERMETIC: '1' } });
  fs.writeFileSync(start, 'ready');
  const rows = status => page.evaluate(async ({ sid, status }) => (await (await fetch('/api/runtime/approvals?session_id=' + encodeURIComponent(sid) + '&status=' + status)).json()).approvals || [], { sid, status });
  // A wait deadline is a hang guard, not a verdict: every poll below runs on the
  // config's expect.timeout (playwright.config.js:28, 60000).
  await expect.poll(async () => (await rows('undelivered')).length).toBeGreaterThan(0);
  expect(fs.existsSync(inputs) ? fs.readFileSync(inputs, 'utf8') : '').toBe('');
  const old = (await rows('undelivered'))[0];
  expect(old.approval_id).toMatch(/^shadow:/);
  await expect(page.locator('.session-toolbar[data-session-id="' + sid + '"] .session-intervention-chip')).toContainText('no answer sent');
  fs.writeFileSync(stable, 'ready');
  await expect.poll(() => fs.existsSync(inputs) ? fs.readFileSync(inputs, 'utf8') : '').toBe('79\n');
  await expect.poll(async () => (await rows('approved')).length).toBe(1);
  const approved = (await rows('approved'))[0];
  expect(approved.approval_id).not.toBe(old.approval_id);
  const preserved = (await rows('undelivered')).find(row => row.approval_id === old.approval_id);
  expect(preserved.status).toBe('undelivered');
  expect(preserved.resolved_at_ms).toBe(old.resolved_at_ms);
});

test('a provider redraw without an approval clears the released warning without sending input', async ({ page }) => {
  test.setTimeout(90000);
  await openCTM(page);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-preflight-moved-on-'));
  const runner = path.join(dir, 'codex');
  const start = path.join(dir, 'start');
  const moved = path.join(dir, 'moved');
  const inputs = path.join(dir, 'inputs');
  fs.writeFileSync(runner, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let tick = 0;
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(start)})) return;
  if (fs.existsSync(${JSON.stringify(moved)})) {
    clearInterval(timer);
    process.stdout.write('\\x1b[2J\\x1b[HTask running\\r\\nesc to interrupt\\r\\n');
    return;
  }
  tick += 1;
  process.stdout.write('\\x1b[?1049h\\x1b[2J\\x1b[HObservation ' + tick + '\\r\\nWould you like to run the following command?\\r\\nReason: inspect ' + tick + '\\r\\n$ pwd\\r\\n\\x1b[36m›\\x1b[0m \\x1b[32m1. Yes, proceed (y)\\x1b[0m\\r\\n  2. No, and tell Codex what to do differently (esc)\\r\\nPress enter to confirm or esc to cancel\\r\\n');
}, 25);
process.stdout.write('PREFLIGHT_MOVED_ON_READY\\r\\n');
process.stdin.on('data', data => { fs.appendFileSync(${JSON.stringify(inputs)}, data.toString('hex') + '\\n'); });
setTimeout(() => process.exit(0), 95000);
`, { mode: 0o755 });

  const sid = await createSession(page, runner, [], {
    readyText: 'PREFLIGHT_MOVED_ON_READY',
    env: { HOME: dir, CODEX_HOME: path.join(dir, '.codex'), CTM_TEST_HERMETIC: '1' },
  });
  fs.writeFileSync(start, 'ready');
  const rows = status => page.evaluate(async ({ sid, status }) =>
    (await (await fetch('/api/runtime/approvals?session_id=' + encodeURIComponent(sid) + '&status=' + status)).json()).approvals || [],
  { sid, status });
  await expect.poll(async () => (await rows('undelivered')).length).toBeGreaterThan(0);
  const undelivered = (await rows('undelivered'))[0];
  const chip = page.locator('.session-toolbar[data-session-id="' + sid + '"] .session-intervention-chip');
  await expect(chip).toContainText('no answer sent');
  expect(fs.existsSync(inputs) ? fs.readFileSync(inputs, 'utf8') : '').toBe('');

  fs.writeFileSync(moved, 'ready');
  await waitForTerminalOutput(page, 'Task running', { sessionId: sid });
  // The `Task running` output above is the ordered barrier: it lands after the redraw that
  // clears the chip, so this count reads the same paint the sleep-free wait just ordered.
  await expect(chip).toHaveCount(0);
  expect(fs.existsSync(inputs) ? fs.readFileSync(inputs, 'utf8') : '').toBe('');
  const preserved = (await rows('undelivered')).find(row => row.approval_id === undelivered.approval_id);
  expect(preserved?.status).toBe('undelivered');
  expect(preserved?.resolved_at_ms).toBe(undelivered.resolved_at_ms);
});
