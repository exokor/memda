'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  applyPromptEnvelopePatch,
  buildRuntimePromptEnvelope,
  computeCacheBoundary,
  renderRuntimePromptEnvelope,
  validatePromptEnvelope,
} = require('../runtime/prompt-envelope');
const {
  buildPromptBundle,
  fitProjectInstructions,
  renderPromptEnvelope,
} = require('../coding/prompt-bundle');
const { buildAgentSystemPrompt } = require('../coding-prompts');

// The project-instruction budget is 32 KiB measured on what the renderer
// TRANSMITS. `renderPromptEnvelope` re-applies each section's `secrets`
// redaction to the frame the fit stored, and that second pass is not a no-op
// across a truncation boundary: a cut inside a redaction marker leaves a
// fragment (`token=[REDAC`) that gets re-expanded (+4 bytes), and a cut right
// after `token=` matches a value across the following newline and swallows the
// frame's own `--- END …` delimiter. These tests exercise the real
// buildPromptBundle/renderPromptEnvelope output rather than the pre-render
// byte count that missed both.
const INSTRUCTION_BUDGET_BYTES = 32 * 1024;
// Redacts to the 17-byte unit `token=[REDACTED]\n`.
const SECRET_UNIT = "token='hunter2'\n";

function instructionSections(envelope) {
  return envelope.sections.filter(section => section.id.startsWith('instruction:'));
}

// Exactly what `renderPromptEnvelope` puts on the wire for one section.
function transmitted(section) {
  return renderPromptEnvelope({ sections: [section] });
}

function assertIntactFrame(frame, ordinal, label) {
  assert.ok(frame.startsWith(`--- BEGIN PROJECT INSTRUCTION ${ordinal} ---`), `${label}: BEGIN delimiter survived`);
  assert.ok(frame.endsWith(`--- END PROJECT INSTRUCTION ${ordinal} ---`), `${label}: END delimiter survived`);
  assert.equal(
    (frame.match(/--- (?:BEGIN|END) PROJECT INSTRUCTION \d+ ---/g) || []).length,
    2,
    `${label}: exactly the harness pair is present`,
  );
  assert.match(frame, /\[REDACTED\]/, `${label}: the credential is redacted`);
  assert.doesNotMatch(frame, /hunter2/, `${label}: the original credential is never transmitted`);
  assert.doesNotMatch(frame, /\uFFFD/, `${label}: truncation stayed on a UTF-8 boundary`);
}

test('runtime prompt envelope exposes cache boundary between stable and dynamic sections', () => {
  const envelope = buildRuntimePromptEnvelope({
    stablePolicy: 'stable',
    toolPolicy: 'tools',
    providerContribution: 'provider',
    channelContext: 'from slack',
    runtimeOnlyContext: 'runtime',
    userTask: 'do work',
  });

  assert.equal(envelope.diagnostics.length, 0);
  assert.equal(envelope.cacheBoundary.stableSectionCount, 3);
  assert.deepEqual(envelope.cacheBoundary.dynamicSectionIds, [
    'channel-context',
    'runtime-only-context',
    'user-task',
  ]);
  assert.equal(computeCacheBoundary(envelope).stableSectionCount, 3);
});

test('runtime prompt envelope blocks patches to immutable stable policy', () => {
  const envelope = buildRuntimePromptEnvelope({
    stablePolicy: 'do not mutate',
    channelContext: 'old',
  });
  const patched = applyPromptEnvelopePatch(envelope, {
    sections: [
      { id: 'stable-policy', content: 'mutated' },
      { id: 'channel-context', content: 'new channel' },
    ],
  });

  assert.match(renderRuntimePromptEnvelope(patched), /do not mutate/);
  assert.doesNotMatch(renderRuntimePromptEnvelope(patched), /mutated/);
  assert.match(renderRuntimePromptEnvelope(patched), /new channel/);
  assert.ok(patched.diagnostics.some(item => item.code === 'immutable-section-patch-blocked'));
});

test('coding prompt path uses runtime prompt envelope metadata', () => {
  const envelope = buildAgentSystemPrompt({
    resolvedCwd: '/repo',
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    runtimeContext: {
      providerContribution: 'DeepSeek contribution',
      runtimeOnlyContext: 'terminal state',
    },
    returnEnvelope: true,
  });

  assert.equal(envelope.version, 1);
  assert.ok(envelope.cacheBoundary);
  assert.equal(validatePromptEnvelope(envelope).length, 0);
  assert.match(renderRuntimePromptEnvelope(envelope), /DeepSeek contribution/);
  assert.doesNotMatch(renderRuntimePromptEnvelope(envelope, { includeRuntimeOnly: false }), /terminal state/);
});

test('project instruction budget holds on transmitted bytes for every truncation residue of a redaction marker', () => {
  // A fit that budgets pre-render bytes cuts at `budget - frameOverhead(path)`,
  // so sweeping the path length over one 17-byte redaction unit reaches every
  // residue of a cut through `token=[REDACTED]` — including the mid-marker and
  // bare-`token=` cuts that re-expand, or eat, the frame's END delimiter at
  // render time. Whatever the fit now chooses, the transmitted frame must stay
  // inside the budget and keep both delimiters.
  for (let pathBytes = 0; pathBytes < 17; pathBytes += 1) {
    const path = `/repo/${'p'.repeat(pathBytes)}/AGENTS.md`;
    const label = `path+${pathBytes}B`;
    const envelope = buildPromptBundle({
      body: 'BODY',
      extraInstructions: [{ path, content: SECRET_UNIT.repeat(8_000) }],
      returnEnvelope: true,
    });
    const sections = instructionSections(envelope);

    assert.equal(sections.length, 1, `${label}: the truncated instruction is still delivered`);
    const frame = transmitted(sections[0]);
    const bytes = Buffer.byteLength(frame, 'utf8');
    assert.ok(bytes > 0, `${label}: the transmitted frame is non-empty`);
    assert.ok(bytes <= INSTRUCTION_BUDGET_BYTES, `${label}: transmitted ${bytes} B exceeds ${INSTRUCTION_BUDGET_BYTES} B`);
    // This repeated fixture should use most of the budget while respecting
    // the transmitted cost, rather than discarding the oversized instruction.
    assert.ok(bytes > INSTRUCTION_BUDGET_BYTES - 1024, `${label}: transmitted ${bytes} B failed to use the budget`);
    assert.equal(sections[0].metadata.includedBytes, bytes, `${label}: includedBytes is the transmitted cost`);
    assertIntactFrame(frame, 1, label);
  }
});

test('a cut that would swallow the frame END delimiter is refused before transmission', () => {
  // `token=` as the last bytes of the content: at render the assignment value
  // matches across the newline and rewrites `token=\n---` into
  // `token=[REDACTED]`, destroying the END delimiter. The fit must not accept
  // that frame.
  const content = `${SECRET_UNIT}${'a'.repeat(64)}\ntoken=`;
  const envelope = buildPromptBundle({
    body: 'BODY',
    extraInstructions: [{ path: '/repo/AGENTS.md', content }],
    returnEnvelope: true,
  });
  const sections = instructionSections(envelope);

  assert.equal(sections.length, 1);
  const frame = transmitted(sections[0]);
  assert.ok(Buffer.byteLength(frame, 'utf8') <= INSTRUCTION_BUDGET_BYTES);
  assert.equal(sections[0].metadata.includedBytes, Buffer.byteLength(frame, 'utf8'));
  assert.ok(sections[0].content.length > 0, 'the instruction body is not dropped to nothing');
  assertIntactFrame(frame, 1, 'bare-assignment tail');
});

test('an already-fitted frame cut inside a redaction marker cannot escape the transmitted budget', () => {
  // instruction-service hands its fitted frames back through the bundle fit.
  // This is a frame fitted to the pre-render byte count with its content cut
  // mid-marker — the reuse path must measure the transmitted form, and must
  // re-fit rather than transmit the stale frame.
  const frameHeader = [
    '--- BEGIN PROJECT INSTRUCTION 1 ---',
    'Path: "/repo/AGENTS.md"',
    'Content bytes: 0000000012 of 0000000012',
    'Truncated: yes',
    '',
  ].join('\n');
  const frameFooter = '--- END PROJECT INSTRUCTION 1 ---';
  const markerFragment = 'token=[REDAC';
  const fixedBytes = Buffer.byteLength(`${frameHeader}\n${markerFragment}\n${frameFooter}`, 'utf8');
  const stale = `${frameHeader}\n${'a'.repeat(INSTRUCTION_BUDGET_BYTES - fixedBytes)}${markerFragment}\n${frameFooter}`;
  assert.equal(Buffer.byteLength(stale, 'utf8'), INSTRUCTION_BUDGET_BYTES, 'the stale frame is exactly at the budget pre-render');

  const envelope = buildPromptBundle({
    body: 'BODY',
    extraInstructions: [{
      path: '/repo/AGENTS.md',
      content: SECRET_UNIT.repeat(500),
      renderedContent: stale,
      includedBytes: INSTRUCTION_BUDGET_BYTES,
    }],
    returnEnvelope: true,
  });
  const sections = instructionSections(envelope);

  assert.equal(sections.length, 1, 'the stale instruction is re-fitted, not dropped');
  const frame = transmitted(sections[0]);
  const bytes = Buffer.byteLength(frame, 'utf8');
  assert.ok(bytes <= INSTRUCTION_BUDGET_BYTES, `transmitted ${bytes} B exceeds ${INSTRUCTION_BUDGET_BYTES} B`);
  assert.equal(sections[0].metadata.includedBytes, bytes, 'includedBytes is the transmitted cost');
  assert.notEqual(sections[0].content, stale, 'the over-budget stored frame is not delivered verbatim');
  assertIntactFrame(frame, 1, 'stale mid-marker frame');
});

test('cumulative project instruction sections share one transmitted budget and keep their order', () => {
  const paths = ['/repo/AGENTS.md', '/repo/packages/AGENTS.md', '/repo/packages/api/AGENTS.md'];
  const instructions = paths.map((path, index) => ({
    path,
    content: `${SECRET_UNIT}${`line-${index}\n`.repeat(1_200)}`,
  }));
  const alreadyFitted = fitProjectInstructions(instructions, INSTRUCTION_BUDGET_BYTES);
  assert.equal(alreadyFitted.length, paths.length, 'all three instructions fit');

  const envelope = buildPromptBundle({ body: 'BODY', extraInstructions: alreadyFitted, returnEnvelope: true });
  const sections = instructionSections(envelope);
  const rendered = renderPromptEnvelope(envelope);

  assert.equal(sections.length, paths.length, 'no instruction is dropped');
  assert.deepEqual(sections.map(section => section.metadata.path), paths, 'instruction order is preserved');
  let total = 0;
  for (const [index, section] of sections.entries()) {
    const frame = transmitted(section);
    total += Buffer.byteLength(frame, 'utf8');
    assert.equal(section.metadata.includedBytes, Buffer.byteLength(frame, 'utf8'), `section ${index + 1}: includedBytes is the transmitted cost`);
    assertIntactFrame(frame, index + 1, `section ${index + 1}`);
    assert.match(rendered, new RegExp(`--- BEGIN PROJECT INSTRUCTION ${index + 1} ---`));
  }
  assert.ok(total <= INSTRUCTION_BUDGET_BYTES, `cumulative transmitted ${total} B exceeds ${INSTRUCTION_BUDGET_BYTES} B`);
});

test('an already-fitted instruction is re-fitted after an earlier section spends part of the shared budget', () => {
  const paths = ['/repo/AGENTS.md', '/repo/packages/AGENTS.md'];
  const first = fitProjectInstructions([{ path: paths[0], content: 'a'.repeat(18_000) }])[0];
  const second = fitProjectInstructions([{ path: paths[1], content: SECRET_UNIT.repeat(8_000) }])[0];
  const envelope = buildPromptBundle({ extraInstructions: [first, second], returnEnvelope: true });
  const sections = instructionSections(envelope);

  assert.equal(sections.length, 2, 'a fitting prefix of the second instruction is retained');
  assert.deepEqual(sections.map(section => section.metadata.path), paths);
  const frames = sections.map(transmitted);
  const bytes = frames.map(frame => Buffer.byteLength(frame, 'utf8'));
  assert.equal(bytes[0], first.includedBytes, 'the earlier instruction is preserved');
  assert.ok(bytes[1] > 0 && bytes[1] < second.includedBytes, 'the second instruction is re-fitted');
  assert.ok(bytes[0] + bytes[1] <= INSTRUCTION_BUDGET_BYTES);
  assert.deepEqual(sections.map(section => section.metadata.includedBytes), bytes);
  assertIntactFrame(frames[1], 2, 'cumulative re-fit');
});
