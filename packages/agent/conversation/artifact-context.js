'use strict';

const crypto = require('node:crypto');
const { estimateTokens } = require('../context/token-counter');
const { textOf } = require('./content-text');

function normalizeText(text) {
  return String(text || '').replace(/\r\n/g, '\n').trim();
}

function tokenize(text) {
  return normalizeText(text)
    .toLowerCase()
    .split(/[^a-z0-9_']+/)
    .filter(Boolean);
}

function tokenOverlapRatio(source, candidate) {
  const sourceTokens = new Set(tokenize(source));
  if (!sourceTokens.size) return 1;
  const candidateTokens = new Set(tokenize(candidate));
  let overlap = 0;
  for (const token of sourceTokens) if (candidateTokens.has(token)) overlap += 1;
  return overlap / sourceTokens.size;
}

function extractQuotedTerms(request) {
  const terms = [];
  const re = /["`]([^"`]{1,120})["`]/g;
  let match;
  while ((match = re.exec(String(request || '')))) {
    if (match[1]?.trim()) terms.push(match[1].trim());
  }
  return terms;
}

function looksLikeArtifactEditRequest(request) {
  const text = String(request || '').toLowerCase();
  const hasEditVerb = /\b(change|replace|swap|edit|revise|rewrite|tweak|polish|shorten|tighten|soften|make)\b/.test(text);
  const hasArtifactCue = /\b(word|phrase|sentence|line|paragraph|copy|draft|message|email|reply|note|subject line|text)\b/.test(text)
    || extractQuotedTerms(request).length > 0
    || wantsFullCopy(request);
  return hasEditVerb && hasArtifactCue
    && !/\b(start over|new draft|different draft|from scratch)\b/.test(text);
}

function wantsApprovalFinalize(request) {
  return /\b(lgtm|looks good|approved?|ship it|ready to send|finali[sz]e)\b/i.test(String(request || ''));
}

function wantsStyleAdjustment(request) {
  return /\b(warmer|friendlier|more formal|less formal|more concise|shorter|tighter|softer|polish|tone|professional)\b/i.test(String(request || ''));
}

function isCopyableArtifact(source, request = '') {
  const text = normalizeText(source);
  if (!text || estimateTokens(text) < 8) return false;
  const hasCodeBlock = /```[\s\S]+```/.test(text);
  const hasEmailShape = /^(?:hi|hello|dear)\b/im.test(text)
    && /(?:^|\n)\s*(?:best|thanks|regards|sincerely)[,!]?\s*(?:\n|$)/im.test(text);
  const paragraphs = text.split(/\n\s*\n/).filter(Boolean);
  const hasDraftShape = paragraphs.length >= 2 && text.length >= 160;
  const requestCue = /\b(draft|email|note|reply|message|copy|subject line|proposal|announcement)\b/i.test(String(request || ''));
  return hasCodeBlock || hasEmailShape || hasDraftShape || requestCue;
}

function wantsFullCopy(request) {
  return /\b(full|complete|entire|whole|copy[- ]?paste|copy and paste|paste-ready|ready to send)\b/i.test(String(request || ''));
}

function messageIdOf(message) {
  return message?.id || message?.uuid || message?.message_id || message?.messageId || '';
}

function inferArtifactFormat(source) {
  return /```|^#{1,6}\s/m.test(String(source || '')) ? 'markdown' : 'text';
}

function createArtifactRecord({ source, sourceMessageId = '', request = '', format } = {}) {
  const content = normalizeText(source);
  const id = String(sourceMessageId || '').trim()
    || crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
  return {
    artifactId: `artifact-${id}`,
    sourceMessageId: String(sourceMessageId || ''),
    content,
    format: format || inferArtifactFormat(content),
    lastPatchSummary: String(request || '').trim().slice(0, 500),
  };
}

function toStoredArtifactRecord(record = {}) {
  return {
    artifact_id: String(record.artifactId || ''),
    source_message_id: String(record.sourceMessageId || ''),
    content: String(record.content || ''),
    format: String(record.format || 'text'),
    last_patch_summary: String(record.lastPatchSummary || ''),
  };
}

function fromStoredArtifactRecord(record = null) {
  if (!record || typeof record !== 'object' || !record.content) return null;
  return {
    artifactId: String(record.artifact_id || record.artifactId || ''),
    sourceMessageId: String(record.source_message_id || record.sourceMessageId || ''),
    content: String(record.content || ''),
    format: String(record.format || 'text'),
    lastPatchSummary: String(record.last_patch_summary || record.lastPatchSummary || ''),
  };
}

function findLastAssistantArtifact(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!msg || msg.role !== 'assistant') continue;
    const text = normalizeText(textOf(msg.content));
    if (isCopyableArtifact(text)) return { source: text, sourceMessageId: messageIdOf(msg) };
  }
  return null;
}

function artifactMode(request) {
  if (wantsApprovalFinalize(request)) return 'approval_finalize';
  if (wantsFullCopy(request)) return 'full_copy';
  if (wantsStyleAdjustment(request)) return 'style_adjustment';
  if (looksLikeArtifactEditRequest(request)) return 'minor_edit';
  return null;
}

function buildArtifactContext({ messages, currentMessage, persistedArtifact = null } = {}) {
  const persisted = fromStoredArtifactRecord(persistedArtifact);
  const artifact = persisted
    ? { source: persisted.content, sourceMessageId: persisted.sourceMessageId }
    : findLastAssistantArtifact(messages);
  const request = String(currentMessage || '');
  const mode = artifactMode(request);
  if (!artifact || !mode) return null;
  return {
    mode,
    source: artifact.source,
    request,
    quotedTerms: extractQuotedTerms(request),
    ...createArtifactRecord({
      source: artifact.source,
      sourceMessageId: artifact.sourceMessageId,
      request,
    }),
  };
}

function buildArtifactInstruction(context) {
  if (!context) return '';
  const modeText = context.mode === 'approval_finalize'
    ? 'The user approved this artifact. Return one complete, final, copyable artifact with no alternatives or drafting commentary.'
    : context.mode === 'full_copy'
      ? 'Return the complete revised artifact, not a summary or excerpt.'
      : context.mode === 'style_adjustment'
        ? 'Preserve the artifact facts and structure while making only the requested tone or style adjustment.'
        : 'Preserve the original artifact structure and make only the requested scoped edit unless the user explicitly asks for a rewrite.';
  return [
    '## Artifact Edit Contract',
    modeText,
    'Do not replace the artifact with a fresh draft when the user asks for a small edit.',
    'Do not use ellipses or placeholders for omitted unchanged text when the user asks for the full copy.',
    '',
    'Source artifact to edit:',
    '```text',
    context.source,
    '```',
  ].join('\n');
}

function validateArtifactAnswer(answer, context) {
  if (!context) return { ok: true, violations: [] };
  const text = normalizeText(answer);
  const source = normalizeText(context.source);
  const violations = [];
  if (!text) violations.push({ code: 'empty', message: 'The artifact response is empty.' });
  if (/\[\s*(?:omitted|unchanged|same as above|rest)\s*[\]\.]/i.test(text) || /\.\.\.\s*(?:unchanged|rest|same)/i.test(text)) {
    violations.push({ code: 'placeholder_ellipsis', message: 'The answer uses an omission placeholder.' });
  }
  const overlap = tokenOverlapRatio(source, text);
  const lengthRatio = source.length ? text.length / source.length : 1;
  if (context.mode === 'full_copy' || context.mode === 'approval_finalize') {
    if (overlap < 0.55 || lengthRatio < 0.65) {
      violations.push({ code: 'not_full_copy', message: 'The answer does not preserve enough of the source artifact.' });
    }
  } else if (context.mode === 'style_adjustment') {
    if (overlap < 0.5 && source.length > 200) {
      violations.push({ code: 'rewrite_detected', message: 'The answer appears to replace the artifact instead of adjusting its style.' });
    }
  } else if (context.mode === 'minor_edit') {
    if (overlap < 0.35 && source.length > 200) {
      violations.push({ code: 'rewrite_detected', message: 'The answer appears to replace the artifact instead of editing it.' });
    }
  }
  if (context.quotedTerms?.length) {
    const requestedTerms = context.quotedTerms.filter((term) => !source.includes(term));
    if (requestedTerms.length && !requestedTerms.some((term) => text.includes(term))) {
      violations.push({ code: 'missing_requested_term', message: 'The answer omitted the quoted replacement term.' });
    }
  }
  return { ok: violations.length === 0, violations };
}

function buildArtifactRepairPrompt({ context, violations }) {
  const list = (violations || []).map((v) => `- ${v.code}: ${v.message}`).join('\n') || '- artifact_contract_failed';
  return [
    'Your previous response violated the artifact edit contract.',
    list,
    '',
    context.mode === 'full_copy' || context.mode === 'approval_finalize'
      ? 'Return the complete revised artifact now, with no omission markers or alternatives.'
      : context.mode === 'style_adjustment'
        ? 'Return the revised artifact now while preserving its facts and structure and changing only the requested style.'
        : 'Return the revised artifact now while preserving the original structure and making only the requested scoped edit.',
  ].join('\n');
}

module.exports = {
  buildArtifactContext,
  buildArtifactInstruction,
  validateArtifactAnswer,
  buildArtifactRepairPrompt,
  createArtifactRecord,
  toStoredArtifactRecord,
  fromStoredArtifactRecord,
  isCopyableArtifact,
  tokenOverlapRatio,
};
