'use strict';

// Leaf module (follow-up 3): the ONE Codex rollout record → message classifier,
// moved verbatim out of lib/session-history.js.
//
// Why it is its own module: lib/memory-injection-turn-codex.js needs ONLY
// `codexMessageFromEntry` from session-history.js, but requiring session-history.js for it
// drags that whole file (and its own requires: lib/structured-capture.js,
// lib/session-title-signals.js, …) into the test-reach closure of every caller — the
// leaf cuts that edge at its source.
//
// It holds `codexMessageFromEntry` plus EXACTLY the private helpers it calls:
//   * CODEX_PROVIDER_CONTEXT_PATTERNS + classifyCodexUserText + cleanCodexUserText
//   * codexInputText + codexAssistantText
// Its only requires are shared leaves — the provenance classifier
// (packages/shared/conversation-provenance.js) and the bounded regex guards
// (lib/regex-scan-bound.js → lib/inline-row-bounds.js). It must never require
// lib/session-history.js, lib/session-title-signals.js, lib/structured-capture.js or any
// other heavy module (that would recreate the edge this module exists to cut).
//
// session-history.js requires this module and re-exports every symbol it moved
// (codexMessageFromEntry, classifyCodexUserText, cleanCodexUserText, codexInputText) under
// the same names, so its own callers are unchanged.

const { classifyUserProvenance, matchCtmDeliveryEnvelope, codexNoticeBody } = require('@memda/shared/conversation-provenance');
const { boundedGlobalReplace, boundedTest, boundedTrim } = require('./regex-scan-bound');

const CODEX_PROVIDER_CONTEXT_PATTERNS = [
  /^<environment_context>/i,
  /^<permissions instructions>/i,
  /^<collaboration_mode>/i,
  /^<skills_instructions>/i,
  /^<plugins_instructions>/i,
  /^<skill>\s*<name>/i,
  /^<memda-context>/i,
  /^<user_action>/i,
  /^<subagent_notification>/i,
  // The current harness injects "# AGENTS.md instructions\n\n<INSTRUCTIONS>...", dropping the
  // trailing "for <dir>" the old pattern required — so match the header without requiring "for".
  /^# AGENTS\.md instructions\b/i,
];

// P0 read-pool OOM fix: every regex op below is bounded — see lib/regex-scan-bound.js.
// These used to run unbounded over the FULL raw entry text; a single giant (280MB+)
// pasted/tool-output turn let ONE global replace/anchored test flatten+scan the whole
// string and blow the read-pool worker's heap cap (V8 must flatten a string before ANY
// RegExp op can run over it, regardless of pattern complexity). Every pattern here
// matches a provider-injected wrapper/marker that only ever appears near the START of
// the text, so a bounded scan is a no-op for every realistic message; on a giant one it
// safely falls through to "human_prompt" (shown as ordinary content), never the reverse.
function classifyCodexUserText(text) {
  // .trim() is ALSO a full-string scan that forces the same OOM-prone flatten as a
  // regex on a giant ConsString — bounded (boundedTrim) for the same reason as the
  // .test() calls below.
  const cleaned = boundedTrim(text);
  if (!cleaned) return 'empty';
  // Codex stores some model-input context as user-role response_items. That is
  // useful for resume replay, but it is not a prompt the human typed.
  if (CODEX_PROVIDER_CONTEXT_PATTERNS.some((pattern) => boundedTest(cleaned, pattern))) {
    return 'provider_context';
  }
  // Interrupted turns are lifecycle/control state. Codex may persist them as
  // user-role response_items so the model sees resume context; CTM must not
  // surface them as human prompts.
  if (boundedTest(cleaned, /^<turn_aborted>\s*[\s\S]*?<\/turn_aborted>\s*$/i)) {
    return 'provider_control';
  }
  return 'human_prompt';
}

function cleanCodexUserText(text) {
  let cleaned = boundedTrim(text);
  if (!cleaned) return '';
  if (classifyCodexUserText(cleaned) !== 'human_prompt') return '';

  // Image turns include a wrapper plus the typed prompt. Drop only the image
  // wrapper/placeholder so the prompt itself remains navigable.
  cleaned = boundedGlobalReplace(cleaned, /<image\b[\s\S]*?<\/image>\s*/gi, '');
  cleaned = boundedTrim(boundedGlobalReplace(cleaned, /\[input_image\]\s*/g, ''));

  return classifyCodexUserText(cleaned) === 'human_prompt' ? cleaned : '';
}

function codexInputText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && (block.type === 'input_text' || block.type === 'text') && block.text)
    .map((block) => block.text)
    .join('\n');
}

function codexAssistantText(content) {
  if (!Array.isArray(content)) return '';
  const outputText = content
    .filter((block) => block && block.type === 'output_text' && block.text)
    .map((block) => block.text)
    .join('\n')
    .trim();
  if (outputText) return outputText;
  // A Codex assistant message whose blocks are plain `text`/`input_text`
  // (observed on resumed threads) used to return '' here and vanish from the
  // transcript entirely. Falling back to any text block keeps the message.
  return content
    .filter((block) => block && (block.type === 'text' || block.type === 'input_text') && block.text)
    .map((block) => block.text)
    .join('\n')
    .trim();
}

function codexMessageFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;

  if (entry.type === 'event_msg' && entry.payload?.type === 'user_message') {
    // The TUI records CTM's own PTY-typed deliveries here too; those are peer rows (approver peer-provenance). A peer row that IS a whole Codex ctm_program fragment shows its notice body — the classifier's own unwrap (packages/shared/conversation-provenance.js#codexNoticeBody), never a second copy of the literals.
    const prov = matchCtmDeliveryEnvelope(boundedTrim(entry.payload.message)) ? 'peer' : 'human';
    const text = prov === 'peer' ? (codexNoticeBody(boundedTrim(entry.payload.message)) ?? boundedTrim(entry.payload.message)) : cleanCodexUserText(entry.payload.message);
    return text ? { role: 'user', text, provenance: prov, timestamp: entry.timestamp || '', metadata: { provenance: prov } } : null;
  }

  if (entry.type === 'response_item' && entry.payload?.type === 'message' && entry.payload.role === 'user') {
    // The model-facing copy: AGENTS.md, <environment_context>, <user_instructions>,
    // <turn_aborted> and the bare resume-id echo all persist here as role=user.
    const raw = boundedTrim(codexInputText(entry.payload.content));
    if (!raw) return null;
    const prov = classifyUserProvenance({ provider: 'openai', entry, text: raw });
    // A row the classifier types as non-human is KEPT (as a context note)
    // instead of being erased by cleanCodexUserText's denylist. Rows it types as
    // human still run that denylist, so the Codex synthetic/echo protection is
    // unchanged for everything that claims to be a prompt. A non-human row that IS a whole Codex ctm_program fragment (Codex's own envelope, not the message) shows its notice body through the classifier's own unwrap — packages/shared/conversation-provenance.js#codexNoticeBody — so the Conv pane's parser rows never draw the raw open marker; the human/owner branch is untouched.
    const text = prov.provenance === 'human' ? cleanCodexUserText(raw) : (codexNoticeBody(raw) ?? raw);
    if (!text) return null;
    return {
      role: 'user',
      text,
      provenance: prov.provenance,
      timestamp: entry.timestamp || '',
      metadata: { provenance: prov.provenance, provenanceReason: prov.reason, provenanceFrom: prov.from },
    };
  }

  if (entry.type === 'response_item' && entry.payload?.type === 'message' && entry.payload.role === 'assistant') {
    const text = codexAssistantText(entry.payload.content);
    return text ? { role: 'assistant', text, timestamp: entry.timestamp || '' } : null;
  }

  return null;
}

module.exports = {
  codexMessageFromEntry,
  classifyCodexUserText,
  cleanCodexUserText,
  codexInputText,
};
