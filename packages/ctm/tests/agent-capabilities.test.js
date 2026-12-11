'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  AGENT_CAPABILITIES,
  canResumeAgent,
  resumesWithoutTranscript,
  detectAgentType,
  getAgentCapabilities,
  getAgentSurfaceIds,
  getResumeSpec,
  normalizeAgentType,
} = require('../lib/agent-capabilities');
const { detectPresetId } = require('../lib/agent-presets');

const INDEX_HTML_PATH = path.join(__dirname, '..', 'public', 'index.html');

// Return the balanced { ... } block that starts at `openIndex` (its first char must be '{').
function braceBalanced(source, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex, i + 1);
    }
  }
  throw new Error('unbalanced braces in public/index.html');
}

// Read the one `const CLIENT_AGENT_CAPABILITIES = {...};` object literal out of the client
// boot snapshot as TEXT (public/ is a boot snapshot, not a module) and evaluate it -- it is a plain
// object literal, so vm.runInNewContext is enough (no provider functions to resolve).
function clientAgentCapabilities(source) {
  const marker = 'const CLIENT_AGENT_CAPABILITIES = ';
  const start = source.indexOf(marker);
  assert.ok(start >= 0, 'CLIENT_AGENT_CAPABILITIES literal not found in public/index.html');
  const literal = braceBalanced(source, source.indexOf('{', start));
  return vm.runInNewContext(`(${literal})`);
}

// Extract one top-level `function name(...) { ... }` body as source text by brace walking, so the
// The source assertion does not depend on the helper staying on a single line.
function functionSource(source, name) {
  const marker = `function ${name}(`;
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `${name} not found in public/index.html`);
  const body = braceBalanced(source, source.indexOf('{', start));
  return source.slice(start, source.indexOf('{', start) + body.length);
}

describe('agent capability contract', () => {
  it('detects supported agent CLIs from commands', () => {
    assert.equal(detectAgentType('claude --resume abc'), 'claude');
    assert.equal(detectAgentType('/usr/local/bin/codex resume abc'), 'codex');
    assert.equal(detectAgentType('gemini --session abc'), 'gemini');
    assert.equal(detectAgentType('opencode run .'), 'opencode');
    assert.equal(detectAgentType('node packages/agent/agent.js'), 'memda');
    assert.equal(detectAgentType('/Users/example-me/.local/bin/cursor-agent'), 'cursor');
    assert.equal(detectAgentType('bash'), null);
  });

  it('detects the DeepSeek Harness token, never the substring', () => {
    // A TOKEN match on `dsh` — not `cmd.includes('dsh')`, which would also fire on
    // /x/dshell, sshd and dsh-tools.
    assert.equal(detectAgentType('dsh --profile acp'), 'dsh');
    assert.equal(detectAgentType('/usr/local/bin/dsh'), 'dsh');
    assert.equal(detectAgentType('dsh'), 'dsh');
    // The command WORD decides, so the dsh check runs BEFORE the substring checks: a path that
    // merely contains another agent's name is still dsh...
    assert.equal(detectAgentType('/opt/claude-tools/dsh'), 'dsh');
    assert.equal(detectAgentType('/Users/example-me/.codex/bin/dsh --profile acp'), 'dsh');
    // ...while `dsh` as an ARGUMENT to another agent is not the command word.
    assert.equal(detectAgentType('claude -p dsh'), 'claude');
    assert.equal(detectAgentType('/x/dshell'), null);
    assert.equal(detectAgentType('sshd'), null);
    assert.equal(detectAgentType('dsh-tools'), null);
  });

  it('normalizes provider aliases used by DB rows and telemetry', () => {
    assert.equal(normalizeAgentType('claude-code'), 'claude');
    assert.equal(normalizeAgentType('gemini_cli'), 'gemini');
    assert.equal(normalizeAgentType('open-code'), 'opencode');
    assert.equal(normalizeAgentType('codex'), 'codex');
    assert.equal(normalizeAgentType('cursor-agent'), 'cursor');
    assert.equal(normalizeAgentType('cursor-cli'), 'cursor');
    assert.equal(normalizeAgentType('deepseek-harness'), 'dsh');
    // The `_`→`-` rewrite in normalizeAgentType covers the snake_case spelling.
    assert.equal(normalizeAgentType('deepseek_harness'), 'dsh');
    assert.equal(normalizeAgentType('dsh'), 'dsh');
  });

  it('separates transcript, terminal, and chat prompt-navigation capabilities', () => {
    assert.equal(getAgentCapabilities('claude').promptNavigation, 'transcript');
    assert.equal(getAgentCapabilities('codex').promptNavigation, 'transcript');
    assert.equal(getAgentCapabilities('opencode').promptNavigation, 'transcript');
    assert.equal(getAgentCapabilities('gemini').promptNavigation, 'terminal');
    assert.equal(getAgentCapabilities('memda').promptNavigation, 'chat');
  });

  it('declares the exact product surface matrix in Web, Conv, CLI order', () => {
    assert.deepEqual(getAgentSurfaceIds('memda'), ['web', 'conv']);
    for (const provider of ['claude', 'codex', 'opencode']) {
      assert.deepEqual(getAgentSurfaceIds(provider), ['cli', 'conv'], provider);
    }
    for (const provider of ['gemini', 'cursor', 'shell']) {
      assert.deepEqual(getAgentSurfaceIds(provider), ['cli'], provider);
    }
    // DeepSeek Harness is conv-ONLY — no CLI surface, so the client creates no xterm.
    assert.deepEqual(getAgentSurfaceIds('dsh'), ['conv']);
    assert.equal(getAgentCapabilities('dsh').surfaces.cli.available, false);
    assert.equal(getAgentCapabilities('dsh').surfaces.conv.available, true);

    assert.deepEqual(getAgentCapabilities('memda').surfaces, {
      web: { available: true, interactive: true, source: 'memda-native' },
      conv: { available: true, live: true, source: 'canonical-rows' },
      cli: { available: false, source: 'pty' },
    });
    assert.equal(getAgentCapabilities('claude').surfaces.web, undefined,
      'the CLI Web agent surface is retired -- only Memda has a web surface');
    assert.equal(getAgentCapabilities('claude').surfaces.conv.source, 'canonical-rows');
    assert.equal(getAgentCapabilities('claude').surfaces.cli.source, 'pty');
  });

  it('declares provider-honest interactive Agent Web controls', () => {
    for (const provider of ['claude', 'codex', 'opencode', 'dsh']) {
      const caps = getAgentCapabilities(provider);
      assert.equal(caps.steer, 'queue-interrupt', `${provider} uses PTY interrupt then send`);
      assert.equal(caps.rewind, false, `${provider} has no durable rewind endpoint`);
      assert.equal(caps.branch, false, `${provider} has no native branch endpoint`);
      assert.equal(caps.modelControl, false, `${provider} model is read-only in Agent Web`);
    }
    const memda = getAgentCapabilities('memda');
    assert.equal(memda.steer, true);
    assert.equal(memda.rewind, true);
    assert.equal(memda.branch, true);
    assert.equal(memda.modelControl, true);
  });

  it('treats OpenCode as a structured-transcript provider (conversation view + review)', () => {
    // OpenCode conversation logs are imported into canonical rows, so its
    // session header gets the Terminal/Conversation switch and review affordances
    // at parity with Claude/Codex.
    const oc = getAgentCapabilities('opencode');
    assert.equal(oc.structuredTranscript, true);
    assert.equal(oc.promptNavigation, 'transcript');
    assert.equal(oc.review, true);
  });

  it('builds resume specs only for resumable providers', () => {
    assert.equal(canResumeAgent('gemini'), true);
    assert.deepEqual(getResumeSpec('gemini', 'g-1'), { cmd: 'gemini', args: ['--session', 'g-1'] });
    assert.equal(canResumeAgent('memda'), false);
    assert.equal(getResumeSpec('memda', 'w-1'), null);
  });

  it('resumes OpenCode with a captured ses_ id, falls back to --continue otherwise', () => {
    assert.equal(canResumeAgent('opencode'), true);
    // OpenCode replays prior history on resume by default (we never pass
    // --no-replay). Target the precise session when the conversation importer
    // pinned its ses_… id into agent_sessions.
    assert.deepEqual(getResumeSpec('opencode', 'ses_abc'), { cmd: 'opencode', args: ['--session', 'ses_abc'] });
    // No real opencode id captured (e.g. the resolver handed back the CTM tab
    // UUID) → continue the last session in the cwd rather than starting fresh.
    assert.deepEqual(
      getResumeSpec('opencode', '5e55d1c0-5e55-49a8-8498-5fd500a89525'),
      { cmd: 'opencode', args: ['--continue'] }
    );
    // The capability itself continues the last session when invoked without an
    // id (used by the client-side resume affordance).
    assert.deepEqual(AGENT_CAPABILITIES.opencode.resumeSpec(''), { cmd: 'opencode', args: ['--continue'] });
  });

  it('flags providers that resume without a CTM JSONL transcript (gemini, opencode)', () => {
    // Restart-restore must NOT gate these on a transcript row — they resume from a provider-owned
    // session id and replay their own history. Claude/Codex still require a transcript (anti-stub).
    assert.equal(resumesWithoutTranscript('gemini'), true);
    assert.equal(resumesWithoutTranscript('opencode'), true);
    assert.equal(resumesWithoutTranscript('claude'), false);
    assert.equal(resumesWithoutTranscript('codex'), false);
    assert.equal(resumesWithoutTranscript('cursor'), false);
    assert.equal(resumesWithoutTranscript('shell'), false);
  });

  it('resumes Cursor with a captured id, falls back to the picker otherwise', () => {
    assert.equal(canResumeAgent('cursor'), true);
    // With a concrete id, target it directly.
    assert.deepEqual(getResumeSpec('cursor', 'c-1'), { cmd: 'cursor-agent', args: ['--resume', 'c-1'] });
    // Server restore path: no captured id → no spec, so unattended restart starts
    // fresh instead of prompting (Cursor chats are cloud-backed, not restorable
    // by id on restart).
    assert.equal(getResumeSpec('cursor', ''), null);
    // The capability itself falls back to Cursor's interactive picker when
    // invoked without an id (used by the client-side resume affordance).
    assert.deepEqual(AGENT_CAPABILITIES.cursor.resumeSpec(''), { cmd: 'cursor-agent', args: ['--resume'] });
  });

  it('registers DeepSeek Harness as a conv-only ACP agent', () => {
    const dsh = getAgentCapabilities('dsh');
    assert.equal(dsh.agentType, 'dsh');
    assert.equal(dsh.providerId, 'dsh');
    assert.equal(dsh.label, 'DeepSeek Harness');
    assert.equal(dsh.liveStatus, true);
    assert.equal(dsh.stateDetector, false);
    assert.equal(dsh.structuredTranscript, true);
    assert.equal(dsh.inputFidelity, 'acp');
    assert.equal(dsh.controlFidelity, 'acp');
    assert.equal(dsh.promptNavigation, 'transcript');
    assert.equal(dsh.review, false);
    // ACP input/control surface: send + interrupt, no client queue, no attachments; approvals are
    // native to the protocol; work phases only.
    assert.deepEqual(dsh.input, { send: true, queue: false, interrupt: true, attachments: false });
    assert.deepEqual(dsh.approvals, { authoritative: true, resolve: true });
    assert.deepEqual(dsh.work, { phase: true, tasks: false, subagents: false });
    assert.deepEqual(dsh.controls, { model: false, cwd: false, sandbox: false });
    // Resumable by the provider session id, but CTM has no transcript to restore from yet and the
    // spec is a stub — the id is registered only.
    assert.equal(canResumeAgent('dsh'), true);
    assert.equal(getResumeSpec('dsh', 'x'), null);
    assert.equal(resumesWithoutTranscript('dsh'), false);
    assert.equal(dsh.titleSpec, null);
    // dsh is not one of the hook presets — detectPresetId('dsh') stays null.
    assert.equal(detectPresetId('dsh'), null);
  });

  // `historyReader` declares which providers the continuous history reader can actually serve.
  it('declares historyReader on every provider, and only claude/codex have a reader source', () => {
    for (const [provider, caps] of Object.entries(AGENT_CAPABILITIES)) {
      assert.ok(['transcript', 'none'].includes(caps.historyReader),
        `${provider}.historyReader must be 'transcript' or 'none', got ${JSON.stringify(caps.historyReader)}`);
    }
    const readerProviders = Object.entries(AGENT_CAPABILITIES)
      .filter(([, caps]) => caps.historyReader === 'transcript')
      .map(([provider]) => provider)
      .sort();
    // Exactly the providers server.js's _transcriptHistoryProvider (:39540) can return -- claude
    // (JSONL window) and codex (rollout lanes). A reader lane added without flipping this field, or
    // a field flipped without the server lane, fails here.
    assert.deepEqual(readerProviders, ['claude', 'codex']);
  });

  // The client boot copy (public/index.html CLIENT_AGENT_CAPABILITIES) must agree with the
  // server table -- the client reads historyReader remotely (no server round-trip), so drift would
  // silently re-open the reader for a no-source provider on one side only.
  it('public/index.html CLIENT_AGENT_CAPABILITIES matches the server historyReader per provider', () => {
    const clientCaps = clientAgentCapabilities(fs.readFileSync(INDEX_HTML_PATH, 'utf8'));
    for (const [provider, serverCaps] of Object.entries(AGENT_CAPABILITIES)) {
      assert.ok(Object.prototype.hasOwnProperty.call(clientCaps, provider),
        `public/index.html CLIENT_AGENT_CAPABILITIES is missing server provider ${provider}`);
      assert.equal(clientCaps[provider].historyReader, serverCaps.historyReader,
        `${provider}: client historyReader must equal the server's`);
    }
    // Client-only keys (e.g. 'claude-desktop') still have to declare a valid value.
    for (const [provider, caps] of Object.entries(clientCaps)) {
      assert.ok(['transcript', 'none'].includes(caps.historyReader),
        `${provider}.historyReader must be 'transcript' or 'none' in public/index.html`);
    }
  });

  // The reader prefetch/enter helpers must refuse a session whose provider has
  // no reader source BEFORE they call into the seam -- otherwise every hover/app-view/reader-enter
  // tick issues a history request that always answers source-missing.
  it('_enterContinuousForSession and _prefetchContinuousForSession gate on HistoryAppSeam.historyReader', () => {
    const source = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
    for (const [name, call] of [['_enterContinuousForSession', '.enterContinuous('], ['_prefetchContinuousForSession', '.prefetchContinuousPage(']]) {
      const body = functionSource(source, name);
      const gate = body.indexOf('window.HistoryAppSeam.historyReader(');
      const seam = body.indexOf('window.HistoryAppSeam' + call);
      assert.ok(gate >= 0, `${name} must guard on window.HistoryAppSeam.historyReader(...)`);
      assert.ok(seam >= 0, `${name} must still reach window.HistoryAppSeam${call}...) for a reader-capable session`);
      assert.ok(gate < seam, `${name} must check historyReader before calling window.HistoryAppSeam${call}...)`);
    }
  });

  // The seam's historyReader reads the SAME client capability table the parity test above pins:
  // with index.html's _clientAgentCaps/_clientAgentTypeForSession globals present it answers from
  // CLIENT_AGENT_CAPABILITIES, so opencode (and every 'none' provider) gets no reader.
  it('HistoryAppSeam.historyReader answers from the client capability table', () => {
    const g = globalThis;
    const saved = { caps: g._clientAgentCaps, type: g._clientAgentTypeForSession };
    const table = { claude: { historyReader: 'transcript' }, codex: { historyReader: 'transcript' }, opencode: { historyReader: 'none' }, shell: { historyReader: 'none' } };
    g._clientAgentCaps = (t) => table[t] || table.shell;
    g._clientAgentTypeForSession = (s) => (s ? s.agentType : 'shell');
    try {
      const { historyReader } = require('../public/js/history-app-seam.js');
      assert.equal(typeof historyReader, 'function', 'history-app-seam exports historyReader');
      assert.equal(historyReader({ agentType: 'claude' }), true);
      assert.equal(historyReader({ agentType: 'codex' }), true);
      assert.equal(historyReader({ agentType: 'opencode' }), false);
      assert.equal(historyReader(undefined), false);
    } finally {
      g._clientAgentCaps = saved.caps;
      g._clientAgentTypeForSession = saved.type;
    }
  });
});
