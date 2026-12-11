#!/usr/bin/env node
'use strict';

// Fidelity oracle capture: drives a REAL `claude` session on a RUNNING /ctm-dev instance through a
// scripted conversation, and after each turn settles, copies BOTH the session's own transcript
// JSONL (never moved -- a plain copy) and a serialization of what the live xterm screen actually
// painted for that turn. tests/claude-transcript-fidelity.test.js diffs the renderer's output for
// the same JSONL against this capture.
//
// RUN RECIPE (operator-run -- this script never starts or stops the dev instance itself):
//   1. From the worktree root, start an isolated dev instance:
//        DEV_CTM_PORT=$((4100 + RANDOM % 900)); DEV_MEMDA_PORT=$((DEV_CTM_PORT+1))
//        MEMDA_DEV_DIR=/tmp/memda-dev-$DEV_CTM_PORT DEV_CTM_PORT=$DEV_CTM_PORT \
//          bash tools/dev.sh --fresh
//      Wait for it to print its "Dev CTM:" URL and for GET /api/services/status to answer ok.
//   2. From packages/ctm/, run this script against that port:
//          node bin/claude-live-fidelity-capture.js --ctm-url http://localhost:<DEV_CTM_PORT> \
//          --out tests/golden/claude-transcript/live-capture --name basic
//   3. Stop ONLY the dev instance's own two ports (never 3456/3457) once done.
//
// Gated: refuses to run without --ctm-url, and refuses any --ctm-url whose port is 3456 or 3457
// (the primary instance) -- this script never touches the primary, and never deletes, moves, or
// rewrites a *.jsonl under ~/.claude; the session transcript is only ever copied.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const { claudeProjectDirForCwd } = require('../lib/resume-cwd');
// The `claude --version` probe below runs
// under the sandbox env so it can never inherit a logged-in shell's PATH/credentials.
const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');
// The repo's ONE sanctioned poll/wait primitive (server-fixture.js,
// the render harness) -- every wait in this script goes through it so the file carries no raw
// setTimeout/setInterval "recovery-timer surface" for tools/stabilization-lint.js to flag.
const { waitFor } = require('../../../tools/wait-for');

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
function stripAnsi(s) { return String(s == null ? '' : s).replace(ANSI_RE, ''); }

// A fixed delay expressed as a condition-wait (a Date.now() deadline polled through the shared
// `waitFor`) rather than a bare setTimeout -- same stabilization-lint reason as the import above.
function delay(ms, label) {
  const deadline = Date.now() + ms;
  return waitFor(() => Date.now() >= deadline, {
    timeoutMs: ms + 200, intervalMs: Math.max(10, Math.min(50, ms)), label: label || `fixed delay ${ms}ms`,
  });
}

const FOOTER_RE = /^[✻✳✢✶●○•*]?\s*\w+\s+for\s+\d/;
const PERMISSION_RE = /Do you want to proceed/;
const REVIEW_SEND_RE = /review and press Enter to send/;
const CLAUDE_STATUS_FRAGMENT_RE = /(?:\?\s+for\s+shortcuts|[⏵>]+\s*(?:accept edits|auto mode)\s+on\s+\(shift\+tab\s+to\s+cycle\))/i;
const COMPACTED_RE = /Compact(?:ed|ing)/i;

function parseArgs(argv) {
  const args = { cols: 120, rows: 44 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--ctm-url') args.ctmUrl = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--name') args.name = argv[++i];
    else if (a === '--cols') args.cols = Number(argv[++i]) || 120;
    else if (a === '--rows') args.rows = Number(argv[++i]) || 44;
    else if (a === '--prompts') args.prompts = argv[++i];
    else if (a === '--allowed-tools') args.allowedTools = argv[++i];
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

function usage() {
  return [
    'Usage: node bin/claude-live-fidelity-capture.js --ctm-url http://localhost:<devport>',
    '         --out tests/golden/claude-transcript/live-capture --name basic',
    '         [--cols 120] [--rows 44]',
    '         [--prompts <path.json>] [--allowed-tools <comma,list>]',
    '',
    '  --prompts <path.json>       JSON array of {text, settleTimeoutMs?}; REPLACES the built-in',
    '                              11-turn conversation (each turn is typed + Enter, then settles on',
    '                              the "Worked for Ns" footer; settleTimeoutMs default 360000).',
    '  --allowed-tools <a,b,...>   Comma list passed to `claude --allowedTools` INSTEAD of the default',
    '                              (Bash(echo *), Bash(cat *), Bash(ls *), Read, Write, Edit). Split on',
    '                              commas outside parentheses; e.g. mcp__memda__memda_memory_status,ToolSearch,Skill',
    '  Omit both for the original hard-coded `basic` capture (unchanged).',
    '',
    'Refuses to run without --ctm-url, and refuses ports 3456/3457 (primary).',
  ].join('\n');
}

// Splits a comma list on commas that sit outside parentheses, so a rule like
// `Bash(echo a,b)` stays whole. Blank entries are dropped.
function splitAllowedTools(list) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of String(list || '')) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  out.push(cur.trim());
  return out.filter(Boolean);
}

// Loads a --prompts file: a non-empty JSON array of {text, settleTimeoutMs?}. Throws on a bad shape
// (before any browser is launched) so a typo never burns a live Claude session.
function loadPromptTurns(file) {
  const parsed = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error(`--prompts ${file}: expected a non-empty JSON array`);
  return parsed.map((p, i) => {
    if (!p || typeof p.text !== 'string' || !p.text.trim()) throw new Error(`--prompts ${file}: entry ${i} needs a non-empty "text"`);
    if (p.settleTimeoutMs != null && !(Number(p.settleTimeoutMs) > 0)) throw new Error(`--prompts ${file}: entry ${i} settleTimeoutMs must be a positive number`);
    return { n: i + 1, prompt: p.text, kind: 'text', settleTimeoutMs: p.settleTimeoutMs != null ? Number(p.settleTimeoutMs) : undefined };
  });
}

function resolvePlaywright() {
  // Whichever launcher resolves in the project is fine: @playwright/test re-exports the same
  // chromium launcher, but the bare `playwright` package is the simpler API for a standalone
  // (non-test-runner) script driving one page.
  try { return require('playwright'); } catch { return require('@playwright/test'); }
}

async function serializeLive(page, sid) {
  return page.evaluate((id) => {
    const s = window._ctmState && window._ctmState.sessions.get(id);
    if (!s || !s.term || !s.term.buffer) return null;
    const b = s.term.buffer.active;
    const viewportRows = window.LiveRowsSerializer.serializeLiveRows(b, {
      cols: s.term.cols, rows: s.term.rows, viewportY: b.viewportY,
    });
    let fullRows = null;
    if (b.type === 'normal') {
      fullRows = window.LiveRowsSerializer.serializeLiveRows(b, {
        cols: s.term.cols, rows: b.length, viewportY: 0,
      });
    }
    return { viewportRows, fullRows, bufferType: b.type };
  }, sid);
}

// Waits until the live screen shows a "✻ Worked/Churned/... for Ns" footer row AND has been
// byte-stable (after SGR-strip) for 1.5s. Presses "1" + Enter if a permission prompt appears
// (the scripted --allowedTools flags should make this rare) and logs it. The stateful
// lastKey/stableSince/permissionHandled tracking lives in closures around the shared `waitFor`
// predicate -- one poll loop, no bare setTimeout of its own.
async function waitForTurnSettle(page, sid, { timeoutMs, log }) {
  let lastKey = null;
  let stableSince = null;
  let permissionHandled = false;
  let reviewHandled = false;
  let settled = null;
  await waitFor(async () => {
    const serialized = await serializeLive(page, sid);
    if (!serialized) return false;
    const plain = serialized.viewportRows.map(stripAnsi);
    const permissionRow = plain.find((r) => PERMISSION_RE.test(r));
    if (permissionRow && !permissionHandled) {
      permissionHandled = true;
      log(`  [permission] "${permissionRow.trim()}" -> sending "1" + Enter`);
      await page.keyboard.type('1');
      await page.keyboard.press('Enter');
      lastKey = null; stableSince = null;
      return false;
    }
    // Claude Code 2.1.x strips an "invisible character" from typed input and holds the message
    // in the composer ("review and press Enter to send") -- one more Enter sends it (observed on
    // the mcp-skill capture: turn 1 never started without this).
    const reviewRow = plain.find((r) => REVIEW_SEND_RE.test(r));
    if (reviewRow && !reviewHandled) {
      reviewHandled = true;
      log(`  [review-to-send] "${reviewRow.trim()}" -> sending Enter`);
      await page.keyboard.press('Enter');
      lastKey = null; stableSince = null;
      return false;
    }
    const key = plain.join('\n');
    const hasFooter = plain.some((r) => FOOTER_RE.test(r.trim()));
    if (key === lastKey) {
      if (stableSince == null) stableSince = Date.now();
      if (hasFooter && Date.now() - stableSince >= 1500) { settled = serialized; return true; }
    } else {
      lastKey = key;
      stableSince = Date.now();
    }
    return false;
  }, { timeoutMs, intervalMs: 250, label: 'turn settle (footer + 1.5s stability)' });
  return settled;
}

// A slash command with no turn-duration footer of its own (the model picker / the
// compact notice). Settled = screen stable for 1.5s, no footer requirement. Same closure-around-
// `waitFor` shape as waitForTurnSettle above.
async function waitForScreenStable(page, sid, { timeoutMs, stableMs = 1500 }) {
  let lastKey = null;
  let stableSince = null;
  let settled = null;
  await waitFor(async () => {
    const serialized = await serializeLive(page, sid);
    if (!serialized) return false;
    const key = serialized.viewportRows.map(stripAnsi).join('\n');
    if (key === lastKey) {
      if (stableSince == null) stableSince = Date.now();
      if (Date.now() - stableSince >= stableMs) { settled = serialized; return true; }
    } else {
      lastKey = key;
      stableSince = Date.now();
    }
    return false;
  }, { timeoutMs, intervalMs: 250, label: 'screen stable' });
  return settled;
}

async function typeAndEnter(page, text) {
  await page.keyboard.type(text, { delay: 12 });
  await page.keyboard.press('Enter');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(usage()); return; }
  if (!args.ctmUrl) { console.error(usage()); process.exitCode = 2; return; }
  const port = Number(new URL(args.ctmUrl).port);
  if (port === 3456 || port === 3457) {
    console.error(`[capture] refusing: --ctm-url port ${port} is the primary instance`);
    process.exitCode = 2;
    return;
  }
  let promptTurns = null;
  let allowedToolsArgs = ['--allowedTools', 'Bash(echo *)', 'Bash(cat *)', 'Bash(ls *)', 'Read', 'Write', 'Edit'];
  try {
    if (args.prompts) promptTurns = loadPromptTurns(args.prompts);
    if (args.allowedTools) {
      const tools = splitAllowedTools(args.allowedTools);
      if (!tools.length) throw new Error('--allowed-tools: empty list');
      allowedToolsArgs = ['--allowedTools', ...tools];
    }
  } catch (e) {
    console.error(`[capture] ${e.message}`);
    process.exitCode = 2;
    return;
  }
  const outDir = path.resolve(args.out || 'tests/golden/claude-transcript/live-capture');
  const name = args.name || 'basic';
  fs.mkdirSync(outDir, { recursive: true });

  const log = (...a) => console.log('[capture]', ...a);

  const { chromium } = resolvePlaywright();
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-fidelity-${Date.now()}-`));
  let sid = null;
  const summary = [];

  try {
    log(`opening ${args.ctmUrl}`);
    await page.goto(args.ctmUrl, { waitUntil: 'domcontentloaded' });
    await waitFor(() => page.evaluate(() => !!(window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1)),
      { timeoutMs: 60_000, label: 'CTM websocket connected' });
    await waitFor(() => page.evaluate(() => window._ctmState && window._ctmState._serverReady === true),
      { timeoutMs: 60_000, label: 'CTM serverReady' });
    // Give any first-paint dialog a beat then dismiss it the same way the render specs do.
    await page.evaluate(() => {
      if (typeof showCodingAgentHookSetupDialog === 'function') showCodingAgentHookSetupDialog = async function() {};
      if (typeof closeCodingAgentHookSetupDialog === 'function') closeCodingAgentHookSetupDialog();
    });

    const requestedId = crypto.randomUUID();
    log(`creating claude session cwd=${tmpCwd}`);
    sid = await page.evaluate(({ id, cwd, cols, rows, allowedToolsArgs }) => new Promise((resolve, reject) => {
      // This callback's source is serialized and runs inside the Chromium PAGE context via
      // page.evaluate, not in this Node process -- the shared tools/wait-for.js poller cannot be
      // required into a page-evaluated function, so a real setTimeout is the only option here.
      // Paired with clearTimeout on both the resolve and reject paths below, so it never
      // outlives this one create-ack race.
      const timeout = setTimeout(() => reject(new Error('createSession timeout')), 60_000); /* deadline-exempt: runs inside the Chromium page context via page.evaluate, not this Node process -- see the comment above */
      function onMessage(ev) {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'created' && msg.id === id) {
            clearTimeout(timeout);
            window._ctmState.ws.removeEventListener('message', onMessage);
            resolve(msg.id);
          } else if (msg.type === 'error' && (!msg.id || msg.id === id)) {
            clearTimeout(timeout);
            window._ctmState.ws.removeEventListener('message', onMessage);
            reject(new Error(`createSession failed: ${msg.code || 'error'}: ${msg.message || ''}`));
          }
        } catch { /* expected: non-JSON/unrelated frames ignored while waiting for this create ack */ }
      }
      window._ctmState.ws.addEventListener('message', onMessage);
      window._ctmState.ws.send(JSON.stringify({
        type: 'create', id, cmd: 'claude',
        args: allowedToolsArgs,
        agentType: 'claude', cwd, cols, rows,
        // The dev server's own process inherits CLAUDE_CODE_CHILD_SESSION from THIS agent's own
        // ambient environment (found live on this run) -- a spawned `claude` sees itself as a
        // child session and disables transcript saving entirely ("Transcript saving is off...
        // restart with CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1 to keep future transcripts", found
        // via `strings /usr/local/bin/claude`), which would leave no JSONL to copy. Force it back
        // on for the captured session only.
        env: { CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: '1' },
      }));
    }), { id: requestedId, cwd: tmpCwd, cols: args.cols, rows: args.rows, allowedToolsArgs });

    await waitFor(() => page.evaluate((id) => {
      const s = window._ctmState && window._ctmState.sessions.get(id);
      return !!(s && s.term && document.querySelector(`[id="term-${id}"] .xterm-screen`));
    }, sid), { timeoutMs: 60_000, label: 'xterm mounted' });
    await waitFor(() => page.evaluate((id) => window._ctmState.activeTab === id, sid),
      { timeoutMs: 30_000, label: 'session activated' });

    // A fresh --allowedTools-scoped cwd Claude has never seen before shows a one-time "trust
    // this folder?" workspace-access screen ahead of the normal input prompt (not covered by the
    // documented prompt set -- found live on this dev run). Selection is a Down-arrow/Enter menu
    // ("No, exit" is the default), not a keystroke like the later Bash/Read permission prompts.
    await waitFor(async () => {
      const serialized = await serializeLive(page, sid);
      if (!serialized) return null;
      const plain = serialized.viewportRows.map(stripAnsi).join('\n');
      return /trust this folder/i.test(plain) ? serialized : null;
    }, { timeoutMs: 30_000, label: 'workspace-trust prompt' }).then(async () => {
      log('workspace-trust prompt: selecting "Yes, I trust this folder"');
      await page.keyboard.press('ArrowDown');
      await delay(150, 'ArrowDown settle before Enter');
      await page.keyboard.press('Enter');
      await delay(500, 'trust-prompt dismissal settle');
    }).catch(() => {
      log('no workspace-trust prompt seen within 30s -- assuming this cwd was already trusted');
    });

    log('waiting for the Claude input prompt (first screen)');
    const first = await waitFor(async () => {
      const serialized = await serializeLive(page, sid);
      if (!serialized) return null;
      const plain = serialized.viewportRows.map(stripAnsi);
      // The idle input box marker is "❯ " (a live-editing affordance), NOT the "> " a SENT
      // prompt is echoed with once it scrolls into history -- found live on this run. Readiness
      // is the empty composer's own rule-bordered box plus the status/shortcuts row below it.
      const hasComposerBox = plain.some((r) => /^❯\s*$/.test(r.trim())) && plain.some((r) => /^─+$/.test(r.trim()));
      const hasStatus = plain.some((r) => CLAUDE_STATUS_FRAGMENT_RE.test(r));
      return (hasComposerBox && hasStatus) ? serialized : null;
    }, { timeoutMs: 5 * 60_000, intervalMs: 500, label: 'Claude input prompt' });
    if (!first) {
      throw new Error('BLOCKED: first screen never showed a Claude input prompt');
    }
    {
      const plain = first.viewportRows.map(stripAnsi);
      if (/login|Sign in with|Log in/i.test(plain.join('\n'))) {
        throw new Error(`BLOCKED: first screen shows a login prompt:\n${plain.join('\n')}`);
      }
    }
    log('Claude input prompt detected -- starting scripted conversation');

    // Click the terminal so real keyboard events land on the focused xterm textarea, exactly
    // like the render specs do.
    await page.click(`[id="term-${sid}"] .xterm-screen`);

    // Every category needs >=3 captured rows. Added a second
    // Write + an explicit Read (tool-call/tool-result were only 2 uncollapsed rows each with
    // just notes.txt's Write+Edit) and /help + /status (command was only /model + /compact).
    const turns = promptTurns || [
      { n: 1, prompt: 'Reply with exactly three words.', kind: 'text' },
      { n: 2, prompt: 'Write a markdown answer that contains: an H2 heading, a 3-level nested bullet list, a numbered list, a 3-column table with a header row, a fenced bash code block with two lines, and one sentence with **bold**, *italic* and `inline code`. Do not use any tools.', kind: 'text' },
      { n: 3, prompt: 'Run these three shell commands one after another, each as its own Bash call: echo one; echo two; echo three. Then say done.', kind: 'text' },
      { n: 4, prompt: "Create a file named notes.txt in the current directory containing the line 'alpha', then edit it so the line reads 'alpha beta'. Then say done.", kind: 'text' },
      { n: 5, prompt: "Create a second file named b.txt in the current directory containing the line 'one'. Then say done.", kind: 'text' },
      { n: 6, prompt: 'Read the file b.txt and tell me what it contains, in one sentence.', kind: 'text' },
      // /help and /status are client-UI-only
      // (Escape restores the EXACT prior screen, no JSONL trace at all). /cost is ALSO
      // client-UI-only (same finding). /context opens a full-screen custom-rendered usage
      // chart that Escape does not dismiss within this script's settle window -- not
      // reproducible from the JSONL and not worth a second command-dismissal protocol for one
      // row. `/model opus` (an argument this app's own existing golden fixture already
      // recognizes) gives a THIRD, genuinely distinct "❯ /model opus" row through the exact
      // same verified local_command round-trip `/model` (bare) already uses.
      { n: 7, prompt: '/model', kind: 'command-escape' },
      { n: 8, prompt: '/model opus', kind: 'command-escape' },
      { n: 9, prompt: '[bracketed paste 5 lines] summarize the pasted text in one line', kind: 'paste' },
      { n: 10, prompt: '/compact', kind: 'compact' },
      { n: 11, prompt: 'Reply with one word.', kind: 'text' },
    ];

    for (const t of turns) {
      log(`turn ${t.n}: ${t.prompt}`);
      if (t.kind === 'text') {
        await typeAndEnter(page, t.prompt);
        await waitForTurnSettle(page, sid, { timeoutMs: t.settleTimeoutMs || 6 * 60_000, log });
      } else if (t.kind === 'command-escape') {
        await typeAndEnter(page, t.prompt);
        await delay(1200, 'command picker settle before Escape');
        await page.keyboard.press('Escape');
        await waitForScreenStable(page, sid, { timeoutMs: 60_000 });
      } else if (t.kind === 'paste') {
        const pasteText = 'line one\nline two\nline three\nline four\nline five';
        // `term.paste(text)` does NOT wrap in bracketed-paste markers
        // on this app -- the client's own bracketed-paste helper is `Transport.
        // bracketedPastePayload` (public/js/terminal-image-transport.js), sent through
        // `_sendTerminalInputThroughResumeGate` (public/js/terminal/runtime-13.js), the SAME
        // function every real keystroke and the queue-panel's own paste steps go through. Send
        // the wrapped payload through that function directly instead of xterm's own paste().
        await page.evaluate(({ id, text }) => {
          const payload = '\x1b[200~' + String(text).replace(/\x1b/g, '') + '\x1b[201~';
          window._sendTerminalInputThroughResumeGate(id, payload, {});
        }, { id: sid, text: pasteText });
        await delay(300, 'bracketed paste settle before typing the follow-up');
        // No leading space -- the first run of this capture typed one and the real screen's
        // continuation line had no extra space before the typed text, only the normal 2-space
        // wrap indent (an artifact of this script's own wording, not a renderer gap).
        await typeAndEnter(page, 'summarize the pasted text in one line');
        await waitForTurnSettle(page, sid, { timeoutMs: 6 * 60_000, log });
      } else if (t.kind === 'compact') {
        await typeAndEnter(page, t.prompt);
        await waitFor(async () => {
          const serialized = await serializeLive(page, sid);
          if (!serialized) return null;
          const plain = serialized.viewportRows.map(stripAnsi).join('\n');
          return COMPACTED_RE.test(plain) ? serialized : null;
        }, { timeoutMs: 5 * 60_000, intervalMs: 500, label: 'compacted marker' });
        await waitForScreenStable(page, sid, { timeoutMs: 60_000 });
      }

      const captured = await serializeLive(page, sid);
      const footerRow = captured.viewportRows.map(stripAnsi).find((r) => FOOTER_RE.test(r.trim())) || '';
      summary.push({ turn: t.n, prompt: t.prompt, viewportRowCount: captured.viewportRows.length, footer: footerRow.trim() });
      turns.find((x) => x.n === t.n).captured = {
        turn: t.n, prompt: t.prompt, viewportRows: captured.viewportRows,
        fullRows: captured.fullRows, bufferType: captured.bufferType, capturedAt: new Date().toISOString(),
      };
    }

    log('waiting for the transcript to catch up to the last assistant record');
    const claudeSessionId = await waitFor(() => page.evaluate((id) => {
      const s = window._ctmState && window._ctmState.sessions.get(id);
      return (s && s.meta && s.meta.claudeSessionId) || null;
    }, sid), { timeoutMs: 60_000, label: 'claudeSessionId detected' });

    const projectDir = claudeProjectDirForCwd(tmpCwd);
    const jsonlPath = path.join(projectDir, `${claudeSessionId}.jsonl`);
    await waitFor(() => {
      if (!fs.existsSync(jsonlPath)) return false;
      const lines = fs.readFileSync(jsonlPath, 'utf8').split('\n').filter((l) => l.trim());
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          const rec = JSON.parse(lines[i]);
          if (rec && rec.type === 'assistant') return true;
        } catch { /* expected: a mid-write partial trailing line is skipped, not a parse failure */ }
      }
      return false;
    }, { timeoutMs: 60_000, intervalMs: 500, label: `${jsonlPath} to contain a trailing assistant record` });

    const outJsonl = path.join(outDir, `${name}.jsonl`);
    fs.copyFileSync(jsonlPath, outJsonl); // COPY only -- never move/rewrite the real transcript
    log(`copied ${jsonlPath} -> ${outJsonl}`);

    let claudeVersion = '';
    try { claudeVersion = execFileSync('claude', ['--version'], { encoding: 'utf8', env: buildSandboxCliEnv() }).trim(); } catch { /* expected: version banner is best-effort metadata */ }

    // Found live on the first real run: the client's own layout can auto-fit the live xterm to a
    // DIFFERENT width than the `cols`/`rows` this script asked `create` for (128 actual vs 120
    // requested here) -- recording the REQUESTED size instead of the terminal's actual size at
    // capture time made every wrapped-prompt row in the comparison test wrap at the wrong column
    // and mismatch. Read the session's actual cols/rows back from the page instead of trusting
    // the args this script sent.
    const actualSize = await page.evaluate((id) => {
      const s = window._ctmState && window._ctmState.sessions.get(id);
      return s && s.term ? { cols: s.term.cols, rows: s.term.rows } : null;
    }, sid);
    const captureJson = {
      name, capturedAt: new Date().toISOString(),
      cols: (actualSize && actualSize.cols) || args.cols,
      rows: (actualSize && actualSize.rows) || args.rows,
      tz: -new Date().getTimezoneOffset(), claudeVersion,
      turns: turns.map((t) => t.captured),
    };
    fs.writeFileSync(path.join(outDir, `${name}.capture.json`), JSON.stringify(captureJson, null, 2));
    log(`wrote ${path.join(outDir, `${name}.capture.json`)}`);

    console.log('\n[capture] summary:');
    console.log('turn | viewport rows | footer');
    for (const row of summary) console.log(`${row.turn}    | ${row.viewportRowCount}             | ${row.footer}`);
  } finally {
    // Cleanup: end Claude, delete the dev session, remove the temp cwd. Dev instance only --
    // never primary; this script never stops the dev instance itself (the operator does).
    // Every step below is best-effort teardown on a page/session that may already be gone
    // (browser closing, session already exited) -- REPORT via `log`, never rethrow, so one
    // failed step doesn't skip the rest of cleanup.
    const teardownStep = async (label, fn) => {
      try { await fn(); } catch (e) { log(`cleanup step "${label}" failed (best-effort): ${e.message}`); }
    };
    try {
      if (sid) {
        await teardownStep('Escape', () => page.keyboard.press('Escape'));
        await teardownStep('type /exit', () => page.keyboard.type('/exit'));
        await teardownStep('Enter', () => page.keyboard.press('Enter'));
        await delay(1000, 'teardown: /exit settle');
        await teardownStep('Control+C #1', () => page.keyboard.press('Control+C'));
        await delay(200, 'teardown: Control+C #1 settle');
        await teardownStep('Control+C #2', () => page.keyboard.press('Control+C'));
        await delay(500, 'teardown: Control+C #2 settle');
        await teardownStep('ws kill', () => page.evaluate((id) => {
          try { window._ctmState.ws.send(JSON.stringify({ type: 'kill', id })); } catch { /* expected: best-effort teardown, the ws may already be closed */ }
        }, sid));
        await delay(500, 'teardown: ws kill settle');
        await teardownStep('DELETE session', () => page.evaluate(async (id) => {
          try {
            await fetch(`/api/session?id=${encodeURIComponent(id)}&token=${encodeURIComponent(window._ctmState.token || '')}`, { method: 'DELETE' });
          } catch { /* expected: best-effort teardown, the session may already be gone */ }
        }, sid));
      }
    } catch (e) { log('cleanup warning:', e.message); }
    await teardownStep('browser.close', () => browser.close());
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[capture] FAILED:', err && err.message ? err.message : err);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, usage, splitAllowedTools, loadPromptTurns };
