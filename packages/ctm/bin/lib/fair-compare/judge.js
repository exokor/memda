'use strict';

// The blind JUDGE's two halves — the brief the reviewer
// is handed and the parser that validates what comes back. The brief names ONLY the arm-neutral task,
// one diff and one tree; it never mentions an arm, a model, another diff, a test result or an in-arm
// review. The parser is the single schema boundary: the judge's answer must end in one fenced json
// block that validates, or the step is recorded as `judge_report_invalid`.

const SEVERITIES = Object.freeze(['S1', 'S2', 'S3']);
const CLAIM_MAX = 500;
const FENCE_RE = /```[ \t]*([A-Za-z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/g;

function judgeReportInvalid(reason) {
  const error = new Error(`judge_report_invalid: ${reason}`);
  error.code = 'judge_report_invalid';
  return error;
}

/**
 * The reviewer brief. It tells the reviewer it is judging ONE proposed change, names the read-only
 * diff and tree, states the severity scale, and fixes the exact fenced json block to end with.
 *
 * Arm-neutral by construction: `diffPath`/`treePath` are the caller's names for the two artefacts, and
 * the brief text is the frozen arm-neutral task brief.
 */
function renderJudgeBrief({ brief, diffPath, treePath }) {
  const task = String(brief == null ? '' : brief).trim();
  return [
    '# Blind change review',
    '',
    'You are reviewing ONE proposed change for the task below. Judge the change in front of you and',
    'nothing else: you are not told who or what produced it, and that is deliberate.',
    '',
    'Read, read-only:',
    `- the unified diff at \`${diffPath}\``,
    `- a checkout of the resulting tree at \`${treePath}\``,
    '',
    'Do not modify anything. Do not look for any other candidate change. Reason about this diff and',
    'this tree only; do not treat the absence of a test run as evidence either way.',
    '',
    '## The task',
    '',
    task,
    '',
    '## What to report',
    '',
    'Report every defect you can defend as a defect of this change, using this severity scale:',
    '',
    '- **S1 — blocker:** wrong behaviour within the task\'s scope, a crash, or data loss.',
    '- **S2 — major:** a missing required case, a missing contract, or an unstated edge value.',
    '- **S3 — minor:** everything else worth noting.',
    '',
    'If you find no defect, report an empty list.',
    '',
    'End your answer with EXACTLY ONE fenced json block in this shape, and nothing after it:',
    '',
    '```json',
    '{"defects":[{"severity":"S1","file":"relative/path.js","line":123,"claim":"one or two sentences"}]}',
    '```',
    '',
    'Field rules:',
    '- `severity` is one of "S1", "S2", "S3".',
    '- `file` is a non-empty path relative to the tree root.',
    `- \`line\` is an integer line number (0 or greater), or null when the defect is not tied to one line.`,
    `- \`claim\` is a non-empty string of at most ${CLAIM_MAX} characters.`,
    '',
  ].join('\n');
}

/** Extract every fenced block whose info string is empty or `json`, in document order. */
function fencedJsonBlocks(text) {
  const blocks = [];
  const source = String(text == null ? '' : text);
  FENCE_RE.lastIndex = 0;
  let match;
  while ((match = FENCE_RE.exec(source)) !== null) {
    const lang = (match[1] || '').toLowerCase();
    if (lang === '' || lang === 'json') blocks.push(match[2]);
  }
  return blocks;
}

function validateDefect(defect, index) {
  if (typeof defect !== 'object' || defect === null || Array.isArray(defect)) {
    throw judgeReportInvalid(`defects[${index}] must be an object`);
  }
  if (!SEVERITIES.includes(defect.severity)) {
    throw judgeReportInvalid(`defects[${index}].severity must be one of ${SEVERITIES.join('/')} (got ${JSON.stringify(defect.severity)})`);
  }
  if (typeof defect.file !== 'string' || defect.file.length === 0) {
    throw judgeReportInvalid(`defects[${index}].file must be a non-empty string`);
  }
  const lineOk = defect.line === null || (Number.isInteger(defect.line) && defect.line >= 0);
  if (!lineOk) {
    throw judgeReportInvalid(`defects[${index}].line must be an integer >= 0 or null`);
  }
  if (typeof defect.claim !== 'string' || defect.claim.length === 0) {
    throw judgeReportInvalid(`defects[${index}].claim must be a non-empty string`);
  }
  if (defect.claim.length > CLAIM_MAX) {
    throw judgeReportInvalid(`defects[${index}].claim exceeds ${CLAIM_MAX} characters`);
  }
  return { severity: defect.severity, file: defect.file, line: defect.line, claim: defect.claim };
}

/**
 * `parseJudgeReport(text) -> {defects:[{severity, file, line, claim}]}`.
 *
 * Reads the LAST fenced json block and validates it (severity enum, non-empty file string, integer
 * line >= 0 or null, non-empty claim <= 500 chars). Any failure throws `judge_report_invalid`.
 */
function parseJudgeReport(text) {
  const blocks = fencedJsonBlocks(text);
  if (blocks.length === 0) throw judgeReportInvalid('no fenced json block found');

  let parsed;
  try {
    parsed = JSON.parse(blocks[blocks.length - 1]);
  } catch (error) {
    throw judgeReportInvalid(`last fenced block is not valid json: ${error.message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw judgeReportInvalid('report must be a json object');
  }
  if (!Array.isArray(parsed.defects)) {
    throw judgeReportInvalid('report.defects must be an array');
  }
  return { defects: parsed.defects.map(validateDefect) };
}

module.exports = {
  SEVERITIES,
  CLAIM_MAX,
  renderJudgeBrief,
  parseJudgeReport,
};
