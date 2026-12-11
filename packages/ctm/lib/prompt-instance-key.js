'use strict';

// The identity primitive for a resume
// "prompt instance". This module mints, parses, and classifies prompt identity ONLY — it makes
// no phase-transition or effect decisions. It merely mints, parses and carries promptKey; the consumer decides.
//
// Why an instance key at all: the two fingerprints that reach prompt.fingerprint are each
// unusable as an identity on their own. The viewport SHA-256 changes on every repaint, and the
// option-set FNV is a GLOBAL CONSTANT per menu shape (the resume menu is always 'bddffe68' — the
// same value for every session and every occurrence, forever). Neither can answer "is this the
// prompt I already answered?", which is the question the deadlock turns on. Combining content
// with a per-attempt occurrence counter can.

const PROMPT_REASK_WINDOW_MS = 30_000;

/** Mint the identity for a prompt INSTANCE. The ONLY place a promptKey is created. */
function mintPromptKey({ generation, seq, contentFp }) {
  return `${generation}:${seq}:${contentFp}`;
}

/** Parse a key back into parts; null when malformed. contentFp may itself contain ':'. */
function parsePromptKey(key) {
  if (typeof key !== 'string' || !key) return null;
  const firstColon = key.indexOf(':');
  if (firstColon < 0) return null;
  const secondColon = key.indexOf(':', firstColon + 1);
  if (secondColon < 0) return null;

  const generationRaw = key.slice(0, firstColon);
  const seqRaw = key.slice(firstColon + 1, secondColon);
  const contentFp = key.slice(secondColon + 1);

  const generation = Number(generationRaw);
  const seq = Number(seqRaw);
  if (!Number.isInteger(generation) || !Number.isInteger(seq) || !contentFp) return null;

  return { generation, seq, contentFp };
}

/**
 * PURE. Is this detection a repaint of the current instance, or a new one?
 * Rules, in order:
 *   1. No currentPrompt -> 'new-instance'.
 *   2. contentFp differs from the current prompt's content fp -> 'new-instance'.
 *   3. Same fp AND sawNonWaitingFrame -> 'new-instance' (menu genuinely left and returned).
 *   4. Same fp AND msSinceLastRaise >= PROMPT_REASK_WINDOW_MS -> 'new-instance'.
 *   5. Otherwise -> 'repaint'.
 */
function classifyPromptOccurrence({ contentFp, currentPrompt, sawNonWaitingFrame, msSinceLastRaise }) {
  if (!currentPrompt) return 'new-instance';
  if (contentFp !== currentPrompt.fingerprint) return 'new-instance';
  if (sawNonWaitingFrame) return 'new-instance';
  if (Number(msSinceLastRaise) >= PROMPT_REASK_WINDOW_MS) return 'new-instance';
  return 'repaint';
}

module.exports = {
  mintPromptKey,
  parsePromptKey,
  classifyPromptOccurrence,
  PROMPT_REASK_WINDOW_MS,
};
