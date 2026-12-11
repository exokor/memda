#!/usr/bin/env node
'use strict';

// Real-provider acceptance for Agent Web plan-sequenced Send.
//
// This is intentionally opt-in: it launches authenticated Codex and Claude
// TUIs (against the REAL provider homes -- no credential is copied anywhere)
// and may start a billed provider turn. It stops as soon as the user turn is
// durable in the provider JSONL.
//
//   node tests/manual/agent-web-plan-real-cli.js
//   CTM_REAL_CLI_PROVIDERS=codex node tests/manual/agent-web-plan-real-cli.js

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pty = require('node-pty');
const { buildTerminalQueuePlan } = require('../../public/js/terminal-queue-plan');
// Both CLIs run under the shared
// sandbox env, claude only after a logged-in preflight, and every PTY carries the login tripwire.
const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');
const { attachToPty } = require('../../lib/login-tripwire');
const { assertClaudeAuthenticated } = require('../../lib/sandbox-cli-preflight');

const ROOT = path.resolve(__dirname, '../..');
const IMAGE_PATHS = String(process.env.CTM_REAL_CLI_IMAGES ||
  '/tmp/ctm-agent-web-view.png,/tmp/ctm-agent-web-view-commit.png')
  .split(',').map((value) => value.trim()).filter(Boolean);
const MARKERS = ['A6_LINE_ONE', 'A6_LINE_TWO', 'A6_LINE_THREE'];
const PROMPT = `${MARKERS[0]} [Image #1]\n${MARKERS[1]} [Image #2]\n${MARKERS[2]}`;
const PROVIDERS = String(process.env.CTM_REAL_CLI_PROVIDERS || 'codex,claude')
  .split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

// The trust dialog is judged on the plain text a terminal would show, so styling sequences
// interleaved into a menu row cannot split the phrase in half (same reason
// codex-paste-burst-control.js reads an xterm screen rather than raw PTY bytes).
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
function plainText(text) { return String(text).replace(ANSI_RE, ''); }

async function waitFor(check, timeoutMs, label) {
  const startedAt = Date.now();
  let lastError = null;
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms${lastError ? `: ${lastError.message}` : ''}`);
}

function listJsonl(root) {
  if (!fs.existsSync(root)) return [];
  const found = [];
  const pending = [root];
  while (pending.length) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(fullPath);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) found.push(fullPath);
    }
  }
  return found;
}

function jsonlRecords(root) {
  const records = [];
  for (const file of listJsonl(root)) {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try { records.push({ file, value: JSON.parse(line) }); } catch (_) {}
    }
  }
  return records;
}

function canonicalUserRecord(provider, value) {
  if (provider === 'codex') {
    return value?.type === 'event_msg' && value?.payload?.type === 'user_message';
  }
  return value?.type === 'user' && value?.message?.role === 'user';
}

function imageCount(provider, value) {
  if (provider === 'codex') {
    const payload = value.payload || {};
    return (Array.isArray(payload.images) ? payload.images.length : 0) +
      (Array.isArray(payload.local_images) ? payload.local_images.length : 0);
  }
  const content = Array.isArray(value?.message?.content) ? value.message.content : [];
  return content.filter((part) => part && (part.type === 'image' || part.type === 'input_image')).length;
}

function matchingTurns(provider, transcriptRoot) {
  return jsonlRecords(transcriptRoot).filter(({ value }) => {
    if (!canonicalUserRecord(provider, value)) return false;
    const serialized = JSON.stringify(value);
    return MARKERS.every((marker) => serialized.includes(marker));
  });
}

function providerSetup(provider) {
  if (provider === 'codex') {
    // No CODEX_HOME override and no config.toml: codex runs against the real ~/.codex (its
    // already-authenticated credential), so it prompts "trust the contents" for ROOT -- answered
    // once in the readiness wait below (exactly as codex-paste-burst-control.js does).
    return {
      command: process.env.CTM_REAL_CODEX_BIN || 'codex',
      args: ['--no-alt-screen', '-C', ROOT, '--sandbox', 'read-only', '--ask-for-approval', 'never'],
      env: buildSandboxCliEnv({ baseEnv: { ...process.env, TERM: 'xterm-256color' } }),
      transcriptRoot: path.join(os.homedir(), '.codex', 'sessions'),
      ready: (output) => output.includes('›'),
    };
  }
  if (provider === 'claude') {
    // No HOME override: claude uses the real ~/.claude, which the preflight in executeProvider
    // has already proven logged in (a missing credential is the correct, fail-closed outcome).
    // The pre-existing CLAUDE_CONFIG_DIR handling is kept -- it must not point the CLI at a
    // second config dir while the real $HOME is in use.
    const env = { ...process.env, TERM: 'xterm-256color' };
    delete env.CLAUDE_CONFIG_DIR;
    return {
      command: process.env.CTM_REAL_CLAUDE_BIN || 'claude',
      args: ['--safe-mode', '--permission-mode', 'dontAsk', '--tools', '', '--session-id', crypto.randomUUID()],
      env: buildSandboxCliEnv({ baseEnv: env }),
      transcriptRoot: path.join(os.homedir(), '.claude', 'projects'),
      ready: (output) => output.includes('❯'),
    };
  }
  throw new Error(`Unsupported real CLI provider: ${provider}`);
}

async function executeProvider(provider) {
  const setup = providerSetup(provider);
  let terminal = null;
  let output = '';
  let trustAnswered = false;
  let loginBlocked = null;
  let signalLoginBlocked = () => {};
  // Rejects as soon as the tripwire reports a login screen, so the readiness wait below fails
  // IMMEDIATELY instead of waiting out its 60 s ceiling (a tripped PTY is SIGKILLed, so the
  // composer can never become ready and a timeout would hide the cause).
  const loginBlockedSignal = new Promise((_, reject) => {
    signalLoginBlocked = (id) => reject(new Error(`LOGIN BLOCKED: ${id}`));
  });
  try {
    if (provider === 'claude') await assertClaudeAuthenticated({ env: setup.env, claudeBin: setup.command });
    terminal = pty.spawn(setup.command, setup.args, {
      name: 'xterm-256color', cols: 120, rows: 40, cwd: ROOT, env: setup.env,
    });
    attachToPty(terminal, { onTrip: (record) => { loginBlocked = record.id; signalLoginBlocked(record.id); } });
    terminal.onData((data) => { output = (output + data).slice(-200000); });
    await Promise.race([
      waitFor(() => {
        // The trust dialog (codex only, since there is no config.toml pinning ROOT as trusted):
        // answer it once with '\r' and re-judge readiness on the next pass.
        if (!trustAnswered && /trust the contents/i.test(plainText(output))) {
          trustAnswered = true;
          terminal.write('\r');
          return false;
        }
        return setup.ready(output);
      }, 60000, `${provider} composer readiness`),
      loginBlockedSignal,
    ]);
    if (loginBlocked) throw new Error(`LOGIN BLOCKED: ${loginBlocked}`);

    const plan = buildTerminalQueuePlan({
      text: PROMPT,
      images: IMAGE_PATHS.map((imagePath, index) => ({ label: `[Image #${index + 1}]`, path: imagePath })),
      includeEnter: true,
    });
    assert.equal(plan.substituted, true, `${provider}: both image labels must use path-paste planning`);
    assert.equal(plan.steps.at(-1)?.type, 'enter', `${provider}: the plan must end in Enter`);
    for (const step of plan.steps) {
      terminal.write(step.data);
      if (step.holdMs) await sleep(step.holdMs);
    }

    const turns = await waitFor(() => {
      const current = matchingTurns(provider, setup.transcriptRoot);
      return current.length ? current : null;
    }, 30000, `${provider} durable user turn`);
    assert.equal(turns.length, 1, `${provider}: multiline/image input must create exactly one provider user turn`);
    assert.equal(imageCount(provider, turns[0].value), 2, `${provider}: the user turn must contain two image attachments`);
    return { provider, file: turns[0].file, steps: plan.steps.map((step) => step.type), images: 2 };
  } catch (error) {
    error.message += `\n${provider} terminal tail:\n${output.slice(-8000)}`;
    throw error;
  } finally {
    if (terminal) {
      try { terminal.write('\u0003'); } catch (_) {}
      await sleep(150);
      try { terminal.kill(); } catch (_) {}
    }
  }
}

async function main() {
  assert.equal(IMAGE_PATHS.length, 2, 'CTM_REAL_CLI_IMAGES must name exactly two image paths');
  for (const imagePath of IMAGE_PATHS) assert.ok(fs.existsSync(imagePath), `Image fixture missing: ${imagePath}`);
  const results = [];
  for (const provider of PROVIDERS) results.push(await executeProvider(provider));
  console.log(JSON.stringify({ ok: true, promptLines: 3, results }));
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
