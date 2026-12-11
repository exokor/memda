'use strict';

const crypto = require('node:crypto');
const stripAnsi = require('strip-ansi');
const terminalChoice = require('./terminal-choice');
const {
  isCodexHookReview,
  isStaleCodexHookReview,
  codexHookReviewMenuText,
} = require('../workers/state-detectors/codex');
const { getStateDetector } = require('../workers/state-detectors');

const EVIDENCE_SAMPLE_CHARS = 1200;

function viewportFingerprint(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

// The hook-consent menu gets its
// own canonical title instead of the generic 'Choose how to continue'. The rows ABOVE the options
// are provider prose ("Hooks can run outside the sandbox after you trust them."), which must never
// become the product's card caption — and the generic title would hide that this is a CONSENT
// decision, not a navigation one.
const HOOK_REVIEW_TITLE = 'Codex hooks need review';

function promptTitle(text, reason, menu) {
  if (isCodexHookReview(text)) return HOOK_REVIEW_TITLE;
  const resolvedMenu = menu !== undefined ? menu : terminalChoice.extractTerminalChoice(text);
  if (resolvedMenu && terminalChoice.isResumeSummaryMenu(resolvedMenu)) return terminalChoice.RESUME_SUMMARY_TITLE;
  return reason === 'choice' ? 'Choose how to continue' : 'Input required';
}

function evidenceForViewport(text, detector) {
  const clean = stripAnsi(String(text || '')).trim();
  let hasRenderedFrameHint = false;
  try {
    hasRenderedFrameHint = typeof detector?.isRenderedFrameChunk === 'function'
      && detector.isRenderedFrameChunk(String(text || '')) === true;
  } catch {}
  return {
    fingerprint: viewportFingerprint(clean),
    sample: clean.slice(-EVIDENCE_SAMPLE_CHARS),
    hasRenderedFrameHint,
  };
}

function structuredPrompt(text, reason, evidence, waiting) {
  // A hook-consent prompt reads ITS OWN menu block (title row through footer row) instead
  // of the whole viewport. A completed CWD chooser — or any other menu — still on screen ABOVE the
  // live consent menu must never lend this prompt its options or its fingerprint: the CWD
  // fingerprint is exactly what the guarded CWD auto-answer chain keys on. Every other waiting
  // kind keeps the provider-agnostic whole-viewport scan.
  const hookMenuText = String(waiting?.kind || '') === 'hook-trust'
    ? codexHookReviewMenuText(text)
    : null;
  const menu = terminalChoice.extractTerminalChoice(hookMenuText || text);
  const canSelectStructurally = !!menu
    && Array.isArray(menu.options)
    && menu.options.length >= 2;
  return {
    kind: String(waiting?.kind || reason || 'input'),
    fingerprint: canSelectStructurally ? String(menu.fingerprint || evidence.fingerprint) : evidence.fingerprint,
    title: promptTitle(text, reason, menu),
    options: canSelectStructurally
      ? menu.options.map((option) => ({
        value: String(option.value || ''),
        label: String(option.label || ''),
        selected: option.selected === true,
      }))
      : [],
    canSelectStructurally,
    safeAutoAnswer: String(waiting?.safeAutoAnswer || '').slice(0, 64),
  };
}

function classifyResumeViewport({
  providerId,
  viewportText,
  detector,
  seedProvenance = 'unknown',
} = {}) {
  const text = String(viewportText || '');
  const activeDetector = detector || getStateDetector(providerId);
  const evidence = evidenceForViewport(text, activeDetector);
  let waiting = null;
  try {
    waiting = typeof activeDetector?.detectWaitingInput === 'function'
      ? activeDetector.detectWaitingInput(text)
      : null;
  } catch {}
  // Same guard as the ready-branch seed-only demotion below
  // Content CTM itself seeded into the
  // mirror must never be trusted to raise a real blocking prompt either. Without this, recomposed
  // history can present a menu the live agent never actually asked, latching AWAITING_USER on
  // nothing. Fall through so the frame gets classified on other (non-seed) evidence.
  // Provider-detector fallback: when the active provider has no detector (or its
  // detector missed) the menu widget itself is still structurally unambiguous — a
  // parsed choice with a selected option AND a confirm/cancel footer IS a live
  // blocking prompt regardless of provider. Gated the same as the branch above
  // (never trust seed-only content to raise a prompt the live agent never asked).
  // And, for CODEX ONLY: a STALE hook-consent menu (a complete menu whose screen has since been
  // replaced by a genuinely newer composer) must not be resurrected by that structural fallback. The
  // provider detector already refuses it (detectWaitingInput -> null) and detectTurnFinished already
  // calls the frame finished; without this the fallback would put an old consent menu back on screen
  // as a live card. Fenced to codex + a real newer composer: every other provider, and every other
  // menu, keeps its existing behavior.
  const staleCodexHookMenu = String(providerId || '').toLowerCase().startsWith('codex')
    && isStaleCodexHookReview(text);
  if ((!waiting || !waiting.reason) && seedProvenance !== 'seed-only' && !staleCodexHookMenu) {
    const menu = terminalChoice.extractTerminalChoice(text);
    if (menu && Array.isArray(menu.options) && menu.options.length >= 2
        && menu.options.some((o) => o.selected === true)
        && /\benter\b[^\n]*\besc\b/i.test(stripAnsi(text))) {
      waiting = { reason: 'choice' };
    }
  }
  if (waiting && waiting.reason && seedProvenance !== 'seed-only') {
    return {
      kind: 'waiting',
      reason: String(waiting.reason),
      prompt: structuredPrompt(text, waiting.reason, evidence, waiting),
      evidence,
    };
  }
  if (waiting && waiting.reason && seedProvenance === 'seed-only') {
    return {
      kind: 'unknown',
      reason: 'seed-only-prompt-candidate',
      prompt: null,
      candidate: {
        ...structuredPrompt(text, waiting.reason, evidence, waiting),
        authority: 'candidate_only',
      },
      evidence,
    };
  }

  let busy = false;
  try {
    busy = typeof activeDetector?.detectActivelyGenerating === 'function'
      && activeDetector.detectActivelyGenerating(text) === true;
  } catch {}
  if (busy) return { kind: 'busy', reason: 'actively-generating', prompt: null, evidence };

  let ready = false;
  const hasSemanticReadyDetector = typeof activeDetector?.detectReadyComposer === 'function';
  try {
    ready = hasSemanticReadyDetector
      && activeDetector.detectReadyComposer(text, { seedProvenance }) === true;
  } catch {}
  if (seedProvenance === 'seed-only') ready = false;
  if (ready) return { kind: 'ready', reason: 'composer', prompt: null, evidence };

  // Some providers only expose the established accepted-frame predicate. Preserve that behavior
  // behind the lifecycle adapter, but never let it outrank a provider that has a semantic composer
  // detector and deliberately rejected this viewport.
  if (seedProvenance !== 'seed-only' && !hasSemanticReadyDetector && evidence.hasRenderedFrameHint) {
    return { kind: 'ready', reason: 'rendered-frame-fallback', prompt: null, evidence };
  }

  return { kind: 'unknown', reason: 'unclassified', prompt: null, evidence };
}

module.exports = {
  classifyResumeViewport,
  promptTitle,
  viewportFingerprint,
  HOOK_REVIEW_TITLE,
};
