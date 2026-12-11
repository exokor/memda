'use strict';

// The ONE
// section-joiner the prompt builders share. Anthropic's prompt cache is a prefix cache, so the
// order sections are emitted in is load-bearing: the identical bytes must come first and the
// per-turn bytes last. Tiers, in the only order a prompt may present them:
//   'static' — identical for every launch of the role (rules, templates)
//   'task'   — identical for every turn of one worker/lane (scope, criteria, paths)
//   'turn'   — changes per round/generation (head, diff, findings, round numbers)
// No model id, vendor name or harness literal appears in this module: the layout is
// model-agnostic by construction and the test greps for one outside comments.
const TIERS = Object.freeze(['static', 'task', 'turn']);

const TIER_RANK = Object.freeze({ static: 0, task: 1, turn: 2 });

function _layoutError(code, message) {
  const error = new TypeError(message);
  error.code = code;
  return error;
}

/**
 * Join sections in tier order and refuse a tier going backwards.
 *
 * @param {Array<{tier:'static'|'task'|'turn', title?:string, text:string}>} sections
 * @returns {{text:string, tierOffsets:{static:number, task:number, turn:number}}}
 *   tierOffsets = byte offset (Buffer.byteLength of the text that precedes it) of the first
 *   section of each tier, or -1 when the tier has no section.
 * @throws {TypeError} code 'prompt_layout_order' when sections[i].tier ranks below
 *   sections[i-1].tier, 'prompt_layout_tier' for an unknown tier. Empty-text sections are
 *   skipped. A section with a title renders as `## ${title}\n${text}`; sections join with
 *   '\n\n'; a non-empty result ends with exactly one '\n'.
 */
function layered(sections) {
  if (!Array.isArray(sections)) throw new TypeError('sections must be an array');
  const parts = [];
  const tierOffsets = { static: -1, task: -1, turn: -1 };
  let bytes = 0;
  let lastRank = -1;
  for (const section of sections) {
    const tier = section ? section.tier : undefined;
    if (!Object.hasOwn(TIER_RANK, tier)) {
      throw _layoutError('prompt_layout_tier', `unknown prompt section tier: ${String(tier)}`);
    }
    const rank = TIER_RANK[tier];
    if (rank < lastRank) {
      throw _layoutError('prompt_layout_order', `prompt section tier "${tier}" follows a later tier`);
    }
    lastRank = rank;
    const text = section.text;
    if (text === undefined || text === null || text === '') continue; // empty-text sections are skipped
    const rendered = section.title ? `## ${section.title}\n${text}` : text;
    if (tierOffsets[tier] === -1) tierOffsets[tier] = bytes;
    parts.push(rendered);
    bytes += Buffer.byteLength(rendered, 'utf8') + 2; // + '\n\n' separator that follows this part
  }
  const text = parts.length ? `${parts.join('\n\n')}\n` : '';
  return { text, tierOffsets };
}

module.exports = { TIERS, layered };
