'use strict';

const DEFAULT_REVIEW_TOOL_NAMES = Object.freeze([
  'read_file',
  'glob',
  'grep_files',
  'list_directory',
  'lsp_symbols',
  'lsp_definition',
  'lsp_references',
]);

function buildReviewThreadConfig({
  target = 'uncommitted',
  cwd = process.cwd(),
  reviewer = null,
  tools = DEFAULT_REVIEW_TOOL_NAMES,
} = {}) {
  return {
    target,
    cwd,
    reviewer,
    headless: true,
    mode: 'review',
    suppressAssistantStream: true,
    responseContract: 'review-findings-json',
    tools: [...tools],
    permissionPolicy: 'deny-writes',
  };
}

function parseReviewFindings(text = '') {
  const value = String(text || '').trim();
  const parsed = parseFirstJson(value);
  if (parsed) return normalizeReviewResult(parsed);
  if (!value) return { pass: true, severity: 'none', summary: '', findings: [], issues: [] };
  return {
    pass: true,
    severity: 'warning',
    summary: value.slice(0, 500),
    findings: [],
    issues: [],
    parseError: 'reviewer_returned_non_json',
  };
}

function normalizeReviewResult(value = {}) {
  if (Array.isArray(value)) value = { findings: value };
  const findings = Array.isArray(value.findings)
    ? value.findings
    : (Array.isArray(value.issues) ? value.issues.map((issue) => typeof issue === 'string' ? { body: issue } : issue) : []);
  const normalized = findings.map(normalizeFinding).filter((finding) => finding.title || finding.body);
  const blocker = normalized.some((finding) => ['P0', 'P1'].includes(finding.priority) && finding.confidence >= 0.6);
  const deduped = dedupeFindings(normalized);
  return {
    pass: value.pass === true || (!blocker && value.pass !== false),
    severity: blocker ? 'blocker' : (normalized.length ? 'warning' : 'none'),
    summary: String(value.summary || ''),
    findings: deduped,
    issues: deduped.map((finding) => finding.body || finding.title).filter(Boolean),
  };
}

function mergeReviewFindings(...results) {
  const findings = dedupeFindings(results.flatMap((result) => result?.findings || []).map(normalizeFinding));
  const blocker = findings.some((finding) => ['P0', 'P1'].includes(finding.priority) && finding.confidence >= 0.6);
  return {
    pass: !blocker,
    severity: blocker ? 'blocker' : (findings.length ? 'warning' : 'none'),
    findings,
    issues: findings.map((finding) => finding.body || finding.title).filter(Boolean),
  };
}

function normalizeFinding(finding = {}) {
  if (typeof finding === 'string') finding = { body: finding };
  const body = String(finding.body || finding.message || finding.summary || finding.issue || '').trim();
  const title = String(finding.title || body.split(/\r?\n/)[0] || '').trim().slice(0, 160);
  const rawPriority = String(finding.priority || finding.severity || finding.level || 'P2').toUpperCase();
  const priorityMap = { BLOCKER: 'P0', CRITICAL: 'P0', HIGH: 'P1', MEDIUM: 'P2', WARNING: 'P2', LOW: 'P3' };
  const priority = /^P[0-3]$/.test(rawPriority) ? rawPriority : (priorityMap[rawPriority] || 'P2');
  const rawConfidence = Number(finding.confidence ?? finding.confidence_score);
  const confidence = Number.isFinite(rawConfidence) ? Math.max(0, Math.min(1, rawConfidence)) : 0.5;
  return {
    title,
    body,
    priority,
    confidence,
    file: String(finding.file || finding.path || ''),
    line_range: normalizeLineRange(finding.line_range ?? finding.lineRange ?? finding.line),
  };
}

function normalizeLineRange(value) {
  if (value == null || value === '') return null;
  if (Number.isFinite(Number(value))) {
    const line = Math.max(1, Math.trunc(Number(value)));
    return { start: line, end: line };
  }
  if (Array.isArray(value)) value = { start: value[0], end: value[1] };
  if (typeof value === 'object') {
    const start = Math.max(1, Math.trunc(Number(value.start ?? value.from ?? value.line) || 1));
    const end = Math.max(start, Math.trunc(Number(value.end ?? value.to ?? start) || start));
    return { start, end };
  }
  const match = String(value).match(/(\d+)(?:\s*[-:]\s*(\d+))?/);
  if (!match) return null;
  const start = Math.max(1, Number(match[1]));
  return { start, end: Math.max(start, Number(match[2] || start)) };
}

function parseFirstJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : balancedJson(text);
  if (!candidate) return null;
  try {
    return JSON.parse(candidate);
  } catch {
    return null;
  }
}

function balancedJson(text) {
  const objectStart = text.indexOf('{');
  const arrayStart = text.indexOf('[');
  const start = objectStart < 0 ? arrayStart : (arrayStart < 0 ? objectStart : Math.min(objectStart, arrayStart));
  if (start < 0) return '';
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && quoted) { escaped = true; continue; }
    if (ch === '"') { quoted = !quoted; continue; }
    if (quoted) continue;
    if (ch === open) depth += 1;
    if (ch === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return '';
}

function dedupeFindings(findings = []) {
  const seen = new Set();
  const out = [];
  for (const finding of findings) {
    const range = finding.line_range ? `${finding.line_range.start}-${finding.line_range.end}` : '';
    const key = [finding.file || '', range, String(finding.title || ''), String(finding.body || '').slice(0, 120)].join('\0');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(finding);
  }
  return out;
}

module.exports = {
  DEFAULT_REVIEW_TOOL_NAMES,
  buildReviewThreadConfig,
  parseReviewFindings,
  normalizeReviewResult,
  mergeReviewFindings,
};
