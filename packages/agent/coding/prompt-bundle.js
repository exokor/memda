'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  buildChildScopeSection,
  buildPromptEnvelope,
  buildReviewerEnvelope,
  createPromptSection,
  redactPromptContent,
  renderPromptEnvelope,
} = require('./prompt-runtime');

const PROMPT_DIR = path.join(__dirname, '..', 'prompts', 'coding');
const PROJECT_INSTRUCTION_BUDGET_BYTES = 32 * 1024;

function loadPromptText(name) {
  try {
    return fs.readFileSync(path.join(PROMPT_DIR, name), 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Provider/model families get a short adaptation block appended to the
 * stable prompt bundle (opencode ships per-model prompt variants for the
 * same reason: instruction-following failure modes differ per family).
 * Blocks live in prompts/coding/<family>.txt and stay short — calibration
 * heuristics, not rule lists.
 */
function providerPromptFamily({ provider = '', model = '' } = {}) {
  const hay = `${provider} ${model}`.toLowerCase();
  if (/deepseek/.test(hay)) return 'deepseek';
  if (/anthropic|claude/.test(hay)) return 'anthropic';
  if (/openai|gpt-|codex|\bo[134](-|$)/.test(hay)) return 'gpt';
  if (/google|gemini/.test(hay)) return 'gemini';
  if (/ollama|mlx|lmstudio|qwen|gemma|llama|mistral|phi-/.test(hay)) return 'local';
  return '';
}

function selectPromptFiles({ mode = 'build', provider = '', model = '' } = {}) {
  const files = ['base.txt'];
  if (mode === 'plan') files.push('plan.txt');
  const family = providerPromptFamily({ provider, model });
  if (family) files.push(`${family}.txt`);
  return files;
}

function buildPromptBundle({ body = '', mode = 'build', provider = '', model = '', extraInstructions = [], returnEnvelope = false } = {}) {
  const bundleText = selectPromptFiles({ mode, provider, model })
    .map(loadPromptText)
    .filter(Boolean)
    .join('\n\n');
  const extras = fitProjectInstructions(extraInstructions, PROJECT_INSTRUCTION_BUDGET_BYTES)
    .filter((item) => item?.content)
    .map((item, index) => createPromptSection({
      id: `instruction:${index + 1}`,
      source: item.path || 'extra-instructions',
      content: formatProjectInstruction(item, index),
      cacheable: true,
      redactionPolicy: 'secrets',
      metadata: {
        path: item.path || '',
        includedBytes: item.includedBytes,
        originalBytes: item.originalBytes,
        truncated: Boolean(item.truncated),
      },
    }));

  const envelope = buildPromptEnvelope({
    stablePolicy: bundleText,
    toolPolicy: body,
    sections: extras,
    metadata: { mode, provider, model },
  });

  return returnEnvelope ? envelope : renderPromptEnvelope(envelope);
}

function formatProjectInstruction(item, index) {
  if (item?.renderedContent) return item.renderedContent;
  return fitProjectInstructions([item], PROJECT_INSTRUCTION_BUDGET_BYTES)[0]?.renderedContent || '';
}

function fitProjectInstructions(instructions, budgetBytes = PROJECT_INSTRUCTION_BUDGET_BYTES) {
  const fitted = [];
  let remaining = Math.max(0, Math.floor(Number(budgetBytes) || 0));
  for (const input of instructions || []) {
    if (remaining <= 0) break;
    if (!input?.content) continue;
    const ordinal = fitted.length + 1;
    if (input.renderedContent) {
      // Already-fitted input (instruction-service hands its fitted frames back
      // through here). Budget it on what rendering transmits, like any other
      // frame; when it no longer fits the remaining cumulative budget, fall
      // through and re-fit it rather than dropping the instruction.
      const reused = measureTransmittedFrame(input.renderedContent, ordinal);
      if (reused.bytes <= remaining && reused.intact) {
        fitted.push({ ...input, includedBytes: reused.bytes });
        remaining -= reused.bytes;
        continue;
      }
    }
    const neutralized = neutralizeInstructionFrameContent(input.content, ordinal);
    const contentBytes = Buffer.byteLength(neutralized, 'utf8');
    // A re-fitted already-rendered input knows its own pre-truncation length:
    // report that rather than the length of content an earlier fit cropped.
    const declaredOriginalBytes = Math.floor(Number(input.originalContentBytes));
    const originalContentBytes = Number.isFinite(declaredOriginalBytes) && declaredOriginalBytes > contentBytes
      ? declaredOriginalBytes
      : contentBytes;
    const sourceTruncated = Boolean(input.sourceTruncated || input.truncated);
    const full = buildProjectInstructionFrame(input, ordinal, neutralized, {
      contentBytes,
      originalContentBytes,
      truncated: sourceTruncated,
    });
    const fullTransmitted = measureTransmittedFrame(full, ordinal);
    if (fullTransmitted.bytes <= remaining && fullTransmitted.intact) {
      fitted.push({
        ...input,
        content: neutralized,
        contentBytes,
        originalContentBytes,
        includedBytes: fullTransmitted.bytes,
        originalBytes: fullTransmitted.bytes,
        truncated: sourceTruncated,
        renderedContent: full,
      });
      remaining -= fullTransmitted.bytes;
      continue;
    }

    let low = 0;
    let high = Math.min(contentBytes, remaining);
    let best = null;
    while (low <= high) {
      const target = Math.floor((low + high) / 2);
      const content = truncateUtf8(neutralized, target);
      const candidateBytes = Buffer.byteLength(content, 'utf8');
      const renderedContent = buildProjectInstructionFrame(input, ordinal, content, {
        contentBytes: candidateBytes,
        originalContentBytes,
        truncated: true,
      });
      // The transmitted cost is not monotone in `target` — a cut inside a
      // redaction marker is re-expanded by the renderer — so this is a bounded
      // search for *a* fitting prefix, never a proof that it is the largest.
      // Correctness only needs the accepted candidate to fit, which is checked
      // on the measured bytes below.
      const measured = measureTransmittedFrame(renderedContent, ordinal);
      if (measured.bytes <= remaining && measured.intact) {
        best = { content, contentBytes: candidateBytes, renderedContent, emittedBytes: measured.bytes };
        low = target + 1;
      } else {
        high = target - 1;
      }
    }
    if (!best) break;
    fitted.push({
      ...input,
      content: best.content,
      contentBytes: best.contentBytes,
      originalContentBytes,
      includedBytes: best.emittedBytes,
      originalBytes: fullTransmitted.bytes,
      truncated: true,
      renderedContent: best.renderedContent,
    });
    remaining -= best.emittedBytes;
  }
  return fitted;
}

/**
 * What a project-instruction frame costs *in transmission*.
 *
 * `renderPromptEnvelope` re-applies each section's `redactionPolicy` on the way
 * out (prompt-runtime.js renders `redactPromptContent(section.content, policy)`
 * and section-creation here sets `redactionPolicy: 'secrets'`), so the bytes a
 * frame actually spends are those of `redactPromptContent(frame)`, not those of
 * the frame this module stored. That second pass is not a no-op on a truncated
 * frame:
 *
 *   - a cut inside a redaction marker leaves a fragment (`token=[REDAC`) that is
 *     not recognised as already redacted and is re-expanded (+4 bytes), and
 *   - a cut immediately after an assignment operator (`token=`) matches a value
 *     across the following newline and swallows the frame's own `--- END …`
 *     delimiter (secret-redaction.js's `\s*` crosses lines).
 *
 * Both are how a frame fitted to its pre-render byte count could be transmitted
 * over budget or lose its framing, so the budget is enforced on this text and a
 * candidate whose transmitted form has lost either delimiter is refused.
 */
function measureTransmittedFrame(frame, ordinal) {
  const transmitted = redactPromptContent(frame, 'secrets');
  return {
    bytes: Buffer.byteLength(transmitted, 'utf8'),
    intact: transmitted.startsWith(`--- BEGIN PROJECT INSTRUCTION ${ordinal} ---`)
      && transmitted.endsWith(`--- END PROJECT INSTRUCTION ${ordinal} ---`),
  };
}

function buildProjectInstructionFrame(item, ordinal, content, {
  contentBytes,
  originalContentBytes,
  truncated,
}) {
  return [
    `--- BEGIN PROJECT INSTRUCTION ${ordinal} ---`,
    `Path: ${redactPromptContent(JSON.stringify(String(item.path || 'inline')), 'secrets')}`,
    `Content bytes: ${String(contentBytes).padStart(10, '0')} of ${String(originalContentBytes).padStart(10, '0')}`,
    `Truncated: ${truncated ? 'yes' : 'no'}`,
    '',
    content,
    `--- END PROJECT INSTRUCTION ${ordinal} ---`,
  ].join('\n');
}

function neutralizeInstructionFrameContent(content, ordinal) {
  const exactDelimiter = /--- (BEGIN|END) PROJECT INSTRUCTION \d+ ---/g;
  const neutralized = String(content || '')
    .replace(exactDelimiter, (_match, boundary) => `--- ${boundary} PROJECT INSTRUCTION ${ordinal} [content marker] ---`)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, character => {
      return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
    });
  return redactPromptContent(neutralized, 'secrets');
}

function truncateUtf8(content, maxBytes) {
  const limit = Math.max(0, Math.floor(Number(maxBytes) || 0));
  const source = Buffer.from(String(content || ''), 'utf8');
  if (source.length <= limit) return source.toString('utf8');
  let end = limit;
  while (end > 0 && (source[end] & 0xc0) === 0x80) end -= 1;
  return source.subarray(0, Math.max(0, end)).toString('utf8');
}

module.exports = {
  PROMPT_DIR,
  loadPromptText,
  providerPromptFamily,
  selectPromptFiles,
  buildPromptBundle,
  fitProjectInstructions,
  buildChildScopeSection,
  buildPromptEnvelope,
  buildReviewerEnvelope,
  createPromptSection,
  redactPromptContent,
  renderPromptEnvelope,
};
