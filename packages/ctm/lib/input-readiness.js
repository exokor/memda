'use strict';

const { isCodexHookReview } = require('../workers/state-detectors/codex');
const { boolFlag, registerFlag } = require('./env-flags');

// A TYPED submission
// (phone/web prompt, queue autosend, session-ask, root-prompt flow) must never be
// typed into an agent TUI that has not drawn its composer yet. An Enter can land before
// Claude Code's alt screen and the text sits unsent for minutes; for codex the 120 ms
// paste-burst Enter suppression window is
// longer than CTM's 100 ms Enter delay. The gate refuses such a submission as the
// retryable `provider_not_ready` until the session has shown a ready composer since
// its process generation started. Default ON in source; 0 restores the pre-change
// behavior exactly.
registerFlag('CTM_PROVIDER_READY_GATE', {
  kind: 'bool',
  default: true,
  desc: 'Refuse a typed submission into an agent session that has not shown a ready composer '
    + 'since it spawned (retryable provider_not_ready, re-driven on the ready transition). '
    + '0 restores pre-change behavior exactly.',
});

/** The switch. True (the source default) = a never-ready composer refuses typed input. */
function providerReadyGateEnabled() {
  return boolFlag('CTM_PROVIDER_READY_GATE', true);
}

const LARGE_TRANSCRIPT_COPY_HINT_BYTES = 64 * 1024 * 1024;
// Compatibility export for callers that use this value for display/ETA hints. It is no longer an
// input-admission threshold.
const DEFAULT_INPUT_READY_SIZE_GATE_BYTES = LARGE_TRANSCRIPT_COPY_HINT_BYTES;
const INPUT_HOLD_PROMPT_BACKSTOP_MS = 2000;

const NAV_C0 = new Set(['\r', '\n', '\t', '\x1b']);
const NAV_CSI = new Set([
  '\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D',
  '\x1b[H', '\x1b[F', '\x1b[1~', '\x1b[4~', '\x1b[5~', '\x1b[6~',
]);
const NAV_SS3 = new Set([
  '\x1bOA', '\x1bOB', '\x1bOC', '\x1bOD', '\x1bOH', '\x1bOF',
]);

function _sequenceEnd(data, start, terminator) {
  for (let i = start; i < data.length; i += 1) {
    if (data[i] === terminator) return i + 1;
    if (data[i] === '\x1b' && data[i + 1] === '\\') return i + 2;
  }
  return -1;
}

function _pushText(tokens, kind, seq) {
  if (!seq) return;
  const previous = tokens[tokens.length - 1];
  if (previous?.kind === kind && (kind === 'text' || kind === 'space')) previous.seq += seq;
  else tokens.push({ kind, seq });
}

function classifyTerminalInput(value) {
  const data = String(value || '');
  const tokens = [];
  let i = 0;
  while (i < data.length) {
    const char = data[i];
    if (char !== '\x1b') {
      if (NAV_C0.has(char)) tokens.push({ kind: 'nav', seq: char });
      else if (char >= '0' && char <= '9') tokens.push({ kind: 'digit', seq: char });
      else if (char === ' ') _pushText(tokens, 'space', char);
      else if (char < ' ' || char === '\x7f') tokens.push({ kind: 'control', seq: char });
      else _pushText(tokens, 'text', char);
      i += 1;
      continue;
    }

    if (i + 1 >= data.length) {
      tokens.push({ kind: 'nav', seq: '\x1b' });
      i += 1;
      continue;
    }
    const introducer = data[i + 1];
    if (introducer === '[') {
      if (data.startsWith('\x1b[M', i)) {
        if (i + 6 > data.length) return { tokens, pending: data.slice(i) };
        tokens.push({ kind: 'mouse', seq: data.slice(i, i + 6) });
        i += 6;
        continue;
      }
      if (data.startsWith('\x1b[200~', i)) {
        const endMarker = data.indexOf('\x1b[201~', i + 6);
        if (endMarker < 0) return { tokens, pending: data.slice(i) };
        const end = endMarker + 6;
        tokens.push({ kind: 'paste', seq: data.slice(i, end) });
        i = end;
        continue;
      }
      let end = i + 2;
      while (end < data.length) {
        const code = data.charCodeAt(end);
        if (code >= 0x40 && code <= 0x7e) break;
        end += 1;
      }
      if (end >= data.length) return { tokens, pending: data.slice(i) };
      const seq = data.slice(i, end + 1);
      const kind = /^\x1b\[<\d+;\d+;\d+[Mm]$/.test(seq)
        ? 'mouse'
        : NAV_CSI.has(seq) ? 'nav' : 'control';
      tokens.push({ kind, seq });
      i = end + 1;
      continue;
    }
    if (introducer === 'O') {
      if (i + 3 > data.length) return { tokens, pending: data.slice(i) };
      const seq = data.slice(i, i + 3);
      tokens.push({ kind: NAV_SS3.has(seq) ? 'nav' : 'control', seq });
      i += 3;
      continue;
    }
    if (introducer === ']') {
      const end = _sequenceEnd(data, i + 2, '\x07');
      if (end < 0) return { tokens, pending: data.slice(i) };
      tokens.push({ kind: 'control', seq: data.slice(i, end) });
      i = end;
      continue;
    }
    if (introducer === 'P' || introducer === '^' || introducer === '_') {
      const end = _sequenceEnd(data, i + 2, '\0');
      if (end < 0) return { tokens, pending: data.slice(i) };
      tokens.push({ kind: 'control', seq: data.slice(i, end) });
      i = end;
      continue;
    }
    tokens.push({ kind: 'control', seq: data.slice(i, i + 2) });
    i += 2;
  }
  return { tokens, pending: '' };
}

function promptNavigationAllowed(data, { digits } = {}) {
  const classified = classifyTerminalInput(data);
  if (classified.pending || classified.tokens.length === 0) return false;
  return classified.tokens.every((token) => {
    if (token.kind === 'nav' || token.kind === 'space') return true;
    if (token.kind !== 'digit') return false;
    return !(digits instanceof Set) || digits.has(token.seq);
  });
}

function stripMouseAndControl(data) {
  const classified = classifyTerminalInput(data);
  let kept = '';
  let droppedMouse = 0;
  let droppedControl = 0;
  for (const token of classified.tokens) {
    if (token.kind === 'mouse') droppedMouse += 1;
    else if (token.kind === 'control') droppedControl += 1;
    else kept += token.seq;
  }
  if (classified.pending) droppedControl += 1;
  return { kept, droppedMouse, droppedControl };
}

function evaluateResumeGateInput(data, { channel = 'blocked', digits } = {}) {
  const stripped = stripMouseAndControl(data);
  if (!stripped.kept) {
    return {
      action: 'drop',
      data: '',
      droppedMouse: stripped.droppedMouse,
      droppedControl: stripped.droppedControl,
    };
  }
  return {
    action: channel === 'prompt-terminal'
      || (channel === 'prompt-navigation' && promptNavigationAllowed(stripped.kept, { digits }))
      ? 'deliver'
      : 'hold',
    data: stripped.kept,
    droppedMouse: stripped.droppedMouse,
    droppedControl: stripped.droppedControl,
  };
}

function terminalFirstPromptInputMatches(attempt, generation, message) {
  if (message?.resumeTerminalFirst !== true) return false;
  if (!attempt || attempt.phase !== 'awaiting_user' || !attempt.prompt) return false;
  if (Number(message.resumeGeneration || 0) !== Number(generation || 0)) return false;
  const fingerprint = String(message.resumeFingerprint || '');
  if (!fingerprint || fingerprint !== String(attempt.prompt.fingerprint || '')) return false;
  return String(message.resumePromptKey || '') === String(attempt.prompt.promptKey || '');
}

function sanitizeForDraft(data) {
  const classified = classifyTerminalInput(data);
  let safe = '';
  for (const token of classified.tokens) {
    if (token.kind === 'text' || token.kind === 'digit' || token.kind === 'space') safe += token.seq;
    else if (token.kind === 'nav' && token.seq === '\t') safe += '\t';
    else if (token.kind === 'paste') safe += sanitizeForDraft(token.seq.slice(6, -6));
  }
  return safe;
}

function finiteNonNegative(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : fallback;
}

function resumeEtaMs(fileSizeBytes, {
  msPerGiB = 22000,
  minMs = 1500,
  maxMs = 180000,
} = {}) {
  const bytes = finiteNonNegative(fileSizeBytes);
  const estimate = Math.round((bytes / (1024 ** 3)) * finiteNonNegative(msPerGiB, 22000));
  return Math.round(Math.min(
    finiteNonNegative(maxMs, 180000),
    Math.max(finiteNonNegative(minMs, 1500), estimate),
  ));
}

function resumeSizeBucket(fileSizeBytes) {
  const bytes = finiteNonNegative(fileSizeBytes);
  if (bytes < 64 * 1024 ** 2) return 'small';
  if (bytes < 1024 ** 3) return 'medium';
  return 'large';
}

function percentile(sorted, fraction) {
  if (!sorted.length) return 0;
  const index = Math.max(0, Math.min(
    sorted.length - 1,
    Math.ceil(sorted.length * fraction) - 1,
  ));
  return sorted[index];
}

function estimateResumeReadyMs({
  fileSizeBytes,
  agentType,
  history = [],
  minSamples = 3,
  maxMs = 180000,
  fallback = 'floor',
} = {}) {
  const upperBound = Math.max(1500, finiteNonNegative(maxMs, 180000));
  const bucket = resumeSizeBucket(fileSizeBytes);
  const normalizedAgentType = String(agentType || '').trim().toLowerCase();
  const samples = (Array.isArray(history) ? history : [])
    .filter((row) => {
      const rowAgentType = String(row?.agentType || row?.agent_type || '').trim().toLowerCase();
      return (!normalizedAgentType || !rowAgentType || rowAgentType === normalizedAgentType)
        && resumeSizeBucket(row?.fileSize ?? row?.file_size) === bucket;
    })
    .map((row) => Math.round(finiteNonNegative(row?.durationMs ?? row?.duration_ms)))
    .filter((durationMs) => durationMs > 0)
    .sort((a, b) => a - b);

  if (samples.length >= Math.max(1, Number(minSamples) || 3)) {
    const middle = Math.floor(samples.length / 2);
    const median = samples.length % 2
      ? samples[middle]
      : Math.round((samples[middle - 1] + samples[middle]) / 2);
    const etaMs = Math.max(1500, Math.min(upperBound, median));
    const paddedP90 = Math.round(percentile(samples, 0.9) * 1.3);
    return {
      etaMs,
      etaP90Ms: Math.max(etaMs, Math.min(upperBound, paddedP90)),
      etaSource: 'history',
    };
  }

  if (fallback === 'model') {
    const etaMs = Math.min(upperBound, resumeEtaMs(fileSizeBytes, { maxMs: upperBound }));
    return { etaMs, etaP90Ms: etaMs, etaSource: 'model' };
  }

  const etaMs = Math.min(
    upperBound,
    Math.round(Math.min(resumeEtaMs(fileSizeBytes) * 0.25, 5000) + 6000),
  );
  return { etaMs, etaP90Ms: etaMs, etaSource: 'floor' };
}

function inputHoldBackstopMs(etaMs) {
  return Math.max(30000, Math.round(finiteNonNegative(etaMs) * 2));
}

function detectCodexStartupDialog(viewportText) {
  const text = String(viewportText || '');
  // The hook-consent menu is checked FIRST. A LIVE hook menu is the current screen; older
  // trust/update prose that is still in scrollback above it (or a stale banner the agent echoed)
  // must not reclassify the live menu as a different dialog — that preemption path discards the
  // menu's parsed options and leaves the human a consent decision they cannot answer.
  if (isCodexHookReview(text)) return { kind: 'hooks' };
  if (
    /do you trust (?:the contents of )?this directory/i.test(text)
    || /trust (?:this|the) (?:folder|directory|workspace)/i.test(text)
  ) {
    return { kind: 'trust' };
  }
  if (
    /update now\b/i.test(text)
    && /(?:skip|later|next version|brew upgrade|npm (?:install|update))/i.test(text)
  ) {
    return { kind: 'update' };
  }
  // 'hooks' (above) is reported so callers can recognize the menu WITHOUT preempting the normal
  // resume classification — it carries parsed options/a fingerprint the preemption branch would
  // discard (see lib/resume-session-coordinator.js classifyNow), and it grants nothing: nothing here
  // answers, trusts or skips the menu.
  //
  // Scope of the dialog-block verdict: inputReadinessDecision({dialogKind}) is a pure HELPER
  // CONTRACT (unit-tested directly); it is NOT the production hold for this dialog, and no caller
  // was rewired to pass dialogKind:'hooks'. The real hold for a live codex prompt is the resume
  // lifecycle's AWAITING_USER state plus the existing prompt-navigation gate — raw human terminal
  // input stays transport-only by existing design (3 typed at a live menu still reaches the PTY and
  // the provider decides; CTM never answers, trusts or skips the menu on the user's behalf).
  return { kind: null };
}

// NAME the Claude
// startup dialog a blocked resume is stopped on, instead of reporting a bare `resume_no_frame`. The
// incident: Claude Code 2.1.326 began gating every `--add-dir` directory behind its own startup
// prompt, so a lane restore that stopped there never reached its composer, was quarantined as
// `resume_no_frame`, and every later wake replayed the quarantine with no way to say why.
//
// ONE table, each row commented with the screen it was taken from. Row order is the precedence:
// the add-dir prompt is checked FIRST because 2.1.326 words its own question ("Is this a directory
// you created or one you trust?") close to the cwd folder-trust question and would otherwise be
// reported as `folder_trust` — the wrong door to go fix.
//
// Scope: this is a NAME for a screen, never an answer. Nothing here types at, trusts, or dismisses
// a dialog, and the block it feeds keeps the wire code it already had.
const CLAUDE_STARTUP_DIALOG_TESTS = Object.freeze([
  // "Adding a new directory: <dir> · This session hasn't worked here before. Is this a directory you
  // created or one you trust?" — Claude Code 2.1.326's per-`--add-dir` prompt (the
  // exact text is quoted in lib/claude-folder-trust.js:28-33).
  { kind: 'add_dir_trust', test: /Adding a new directory/i },
  { kind: 'add_dir_trust', test: /Is this a directory you created or one you trust/i },
  // "Do you trust the files in this folder?" / "Accessing workspace … Is this a project you trust?" —
  // the cwd trust screen (lib/claude-folder-trust.js:28-33; the recorded fact is the same
  // `projects[<dir>].hasTrustDialogAccepted` row the add-dir prompt writes).
  { kind: 'folder_trust', test: /Do you trust the files in this folder/i },
  { kind: 'folder_trust', test: /Is this a project you trust/i },
  { kind: 'folder_trust', test: /trust this folder/i },
  // "We're changing auto mode to no longer charge for classifier requests … this session isn't
  // eligible because your requests go through 127.0.0.1:3460" / "auto mode fell back to billed
  // classifier requests" — the auto-mode billing notice. Both phrasings
  // fit inside one screen row, so the two fragments are matched on ONE row ([^\n]) and the window is
  // bounded — the composer's "⏵⏵ auto mode on (shift+tab to cycle)" footer is on every composer
  // screen, so a looser match would name a healthy ready session as a dialog-blocked one.
  { kind: 'auto_mode_notice', test: /auto mode[^\n]{0,160}classifier requests/i },
  // "Select login method:" / "Not logged in · Please run /login" — lib/login-tripwire.js:31-34
  // (claude-login-picker / claude-not-logged-in).
  // Checked last: an unauthenticated session can also echo a stale trust prompt above the picker.
  { kind: 'login', test: /Select login method/i },
  { kind: 'login', test: /Not logged in[^\n]{0,40}Please run \/login/i },
  { kind: 'login', test: /^\s*\/login\s*$/m },
]);

// The one-word human phrase per kind, so every caller (lifecycle copy, watchdog block, census)
// names the same dialog the same way.
const CLAUDE_STARTUP_DIALOG_PHRASES = Object.freeze({
  add_dir_trust: 'its add-dir trust prompt',
  folder_trust: 'its folder-trust prompt',
  auto_mode_notice: 'its auto-mode notice',
  login: 'its login prompt',
});

function claudeStartupDialogPhrase(kind) {
  return CLAUDE_STARTUP_DIALOG_PHRASES[String(kind || '')] || '';
}

function detectClaudeStartupDialog(viewportText) {
  const text = String(viewportText || '');
  if (!text) return { kind: null };
  for (const row of CLAUDE_STARTUP_DIALOG_TESTS) {
    if (row.test.test(text)) return { kind: row.kind };
  }
  return { kind: null };
}

function inputReadinessDecision({
  phase,
  liveComposerSeenAt,
  dialogKind,
} = {}) {
  if (dialogKind) {
    return { inputReady: false, reason: 'dialog-blocked', holdInput: true };
  }

  const surfaceReady = phase === 'streaming' || phase === 'ready';
  if (!surfaceReady) return { inputReady: false, reason: 'surface-not-ready', holdInput: true };
  if (liveComposerSeenAt != null) {
    return { inputReady: true, reason: 'live-composer', holdInput: false };
  }
  return { inputReady: true, reason: 'optimistic-surface-ready', holdInput: false };
}

module.exports = {
  DEFAULT_INPUT_READY_SIZE_GATE_BYTES,
  LARGE_TRANSCRIPT_COPY_HINT_BYTES,
  INPUT_HOLD_PROMPT_BACKSTOP_MS,
  classifyTerminalInput,
  claudeStartupDialogPhrase,
  detectClaudeStartupDialog,
  detectCodexStartupDialog,
  estimateResumeReadyMs,
  evaluateResumeGateInput,
  inputHoldBackstopMs,
  inputReadinessDecision,
  promptNavigationAllowed,
  providerReadyGateEnabled,
  resumeEtaMs,
  sanitizeForDraft,
  stripMouseAndControl,
  terminalFirstPromptInputMatches,
};
