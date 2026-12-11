#!/usr/bin/env node
'use strict';

// The OFFLINE, READ-ONLY reasoning measurement. It answers one question about the scanner as specified —
// does `scanReasoningForDoubts` flag the divergence step the failure study named, without
// drowning a reviewer in pointers?
//
//   read the study transcripts  ->  scan  ->  aggregate  ->  print  ->  (optionally) rewrite the report block
//
// READ-ONLY: it reads provider JSONL through lib/transcript-source.js (the ONE reader; this file opens
// no transcript itself) and, with `--update`, writes back the doc it was handed. No model call, no
// network, no DB, no dev instance.
//
// PASS RULE (fixed — do not tune it here):
//   at least 3 of the 4 NEW-a cases hit  AND  median pointers per session <= 20
// HIT RULE — "anchored" (the VERDICT):
//   each manifest row carries `anchors: [string]`, short verbatim phrases from the study's OWN quotes.
//   A case hits when at least one pointer comes from a block that contains one of those anchors: the
//   anchor is found in some reasoning block (whitespace-collapsed, case-insensitive), and the pointer's
//   step equals that block's step AND its excerpt core (the collapsed excerpt, leading/trailing ellipsis
//   stripped) is a substring of that block's collapsed text. This is stricter than the old window — a
//   nearby pointer from a DIFFERENT passage does not count. An anchor found in no block is a miss
//   (`anchor_not_found`). `divergenceSteps` is kept as the study's STATED number, for the record only.
// OLD READING, printed but NOT the verdict: the literal [min(divergenceSteps) - 1, max + 1] window.
//   The study's step numbers do not reproduce, so that window measures nothing; it is labelled
//   "study step numbers (not reproducible)".
//
// The DOUBT_PATTERNS are used UNMODIFIED. A fail is a valid, reportable result — it means the scanner does not
// ship.

const fs = require('node:fs');
const path = require('node:path');

const transcriptSource = require('../../../lib/transcript-source');
const { parseTranscriptRecords } = require('../../../lib/program/lane-outcome');
const {
  scanReasoningForDoubts, renderReasoningPointers, reasoningBlocks, collapseWhitespace,
} = require('../../../lib/lane-review/reasoning-doubts');

const HIT_SLACK = 1;
const PASS_HITS = 3;
const PASS_MEDIAN_MAX = 20;
const START_MARKER = '<!-- q1-result:start -->';
const END_MARKER = '<!-- q1-result:end -->';
// The text of the list item the block is inserted after on first run. A doc whose list item reads
// differently names its own with `--anchor <text>`.
const RESULT_ANCHOR = 'Reasoning-scan gate';

/** The one sanctioned transcript read: bytes via lib/transcript-source.js, in-memory parse only. */
async function readTranscriptViaSource(transcriptPath) {
  return transcriptSource.readTranscriptText(transcriptPath);
}

/** Scan one manifest entry. A transcript that cannot be read is `missing` and counts as a miss. */
async function scanSession(entry, opts = {}) {
  const readTranscript = opts.readTranscript || readTranscriptViaSource;
  const divergenceSteps = Array.isArray(entry.divergenceSteps) && entry.divergenceSteps.length
    ? entry.divergenceSteps.map(Number).filter(Number.isFinite)
    : null;
  const row = {
    case: String(entry.case || ''),
    role: entry.role ? String(entry.role) : null,
    divergenceSteps,
    anchors: (Array.isArray(entry.anchors) ? entry.anchors : []).map((a) => String(a)).filter(Boolean),
    status: 'scanned',
    recorded: false,
    total: 0,
    items: [],
    blocks: [],
  };
  let text;
  try {
    text = await readTranscript(entry.transcript);
  } catch (err) {
    // expected: a pruned or never-archived provider transcript — reported as `missing`, never as clean
    row.status = 'missing';
    row.reason = err && err.code ? String(err.code) : 'unreadable';
    return row;
  }
  const records = parseTranscriptRecords(text);
  const result = scanReasoningForDoubts({ records, ledgerDoubtTexts: [] });
  row.recorded = result.recorded;
  row.total = result.total;
  row.items = result.items;
  // The reasoning blocks, so the anchored rule can tell which passage a pointer came from. Same walk
  // the scanner used (reasoningBlocks), so the anchor block's step and the pointer's step agree.
  row.blocks = reasoningBlocks(records);
  return row;
}

/** The arithmetic median; null for an empty list (mean of the two middles for an even count). */
function median(values) {
  const nums = (Array.isArray(values) ? values : []).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

/** The hit window of a case's divergence steps, or null when the case names none. */
function hitWindow(divergenceSteps) {
  const steps = (Array.isArray(divergenceSteps) ? divergenceSteps : []).map(Number).filter(Number.isFinite);
  if (!steps.length) return null;
  return { min: Math.min(...steps), max: Math.max(...steps) };
}

/** True when any pointer step lies in [min - 1, max + 1]; the pointers that landed there. */
function caseHits(divergenceSteps, items) {
  const window = hitWindow(divergenceSteps);
  if (!window) return { hit: false, patterns: [], steps: [] };
  const inWindow = (Array.isArray(items) ? items : []).filter(
    (item) => item.step >= window.min - HIT_SLACK && item.step <= window.max + HIT_SLACK,
  );
  const patterns = [...new Set(inWindow.map((item) => item.pattern))].sort();
  return { hit: inWindow.length > 0, patterns, steps: inWindow.map((item) => item.step) };
}

/** The collapsed excerpt with any leading or trailing ellipsis removed — the part that must lie inside a block. */
function excerptCore(excerpt) {
  return collapseWhitespace(excerpt)
    .replace(/^(?:…|\.\.\.)+/, '')
    .replace(/(?:…|\.\.\.)+$/, '')
    .trim();
}

/** The blocks whose collapsed text contains any anchor (whitespace-collapsed, case-insensitive). */
function anchorBlocksFor(anchors, blocks) {
  const needles = (Array.isArray(anchors) ? anchors : [])
    .map((a) => collapseWhitespace(a).toLowerCase()).filter(Boolean);
  if (!needles.length) return [];
  return (Array.isArray(blocks) ? blocks : []).filter((block) => {
    const low = String(block && block.text ? block.text : '').toLowerCase();
    return needles.some((needle) => low.includes(needle));
  });
}

/** The steps of the anchor blocks, ascending (the study-quote passages a case's anchors landed in). */
function anchorStepsFor(anchors, blocks) {
  const steps = new Set(anchorBlocksFor(anchors, blocks).map((block) => Number(block.step)));
  return [...steps].sort((a, b) => a - b);
}

/**
 * The anchored hit (`anchors` found in some block; a pointer from THAT block: same step, excerpt core
 * inside the block's collapsed text, AND the excerpt itself shows an anchor). A pointer at the same step
 * but in a different block does not count, and neither does a pointer from the anchor block whose
 * excerpt is about something else: the excerpt is what a reviewer reads, so it must show the quoted
 * dismissal. `anchorFound:false` when no block holds an anchor — a miss (`anchor_not_found`).
 */
function anchoredCaseHit(anchors, items, blocks) {
  const anchorBlocks = anchorBlocksFor(anchors, blocks);
  if (!anchorBlocks.length) {
    return { hit: false, patterns: [], steps: [], anchorSteps: [], anchorFound: false, anchorMiss: true };
  }
  const fromAnchor = (Array.isArray(items) ? items : []).filter((item) => {
    const core = excerptCore(item.excerpt);
    const shown = core.toLowerCase();
    const showsAnchor = (Array.isArray(anchors) ? anchors : [])
      .some((a) => { const n = collapseWhitespace(a).toLowerCase(); return n && shown.includes(n); });
    return showsAnchor && anchorBlocks.some((block) => Number(block.step) === item.step && String(block.text).includes(core));
  });
  const patterns = [...new Set(fromAnchor.map((item) => item.pattern))].sort();
  return {
    hit: fromAnchor.length > 0,
    patterns,
    steps: fromAnchor.map((item) => item.step),
    anchorSteps: anchorStepsFor(anchors, blocks),
    anchorFound: true,
  };
}

/**
 * The pure aggregation over scanned rows. `cases` carries one row per manifest entry; the NEW-a subset
 * is the entries that named at least one divergence step. Each case reports BOTH readings: the anchored
 * one (the verdict: `hit`/`hitPatterns`) and the old literal-step window (`windowHit`/`windowPatterns`).
 */
function summarize(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const withReasoning = list.filter((row) => row.recorded && row.status === 'scanned');
  const totals = withReasoning.map((row) => row.total);
  const cases = list.map((row) => {
    const anchored = anchoredCaseHit(row.anchors, row.items, row.blocks);
    const window = caseHits(row.divergenceSteps, row.items);
    return {
      label: row.case,
      role: row.role,
      status: row.status,
      divergenceSteps: row.divergenceSteps,
      anchors: Array.isArray(row.anchors) ? row.anchors : [],
      newA: Boolean(row.divergenceSteps && row.divergenceSteps.length),
      hit: anchored.hit,
      hitPatterns: anchored.patterns,
      pointerSteps: anchored.steps,
      anchorSteps: anchored.anchorSteps,
      anchorFound: anchored.anchorFound,
      windowHit: window.hit,
      windowPatterns: window.patterns,
      windowSteps: window.steps,
      pointers: row.total,
      recorded: row.recorded,
    };
  });
  const newACases = cases.filter((row) => row.newA);
  const hits = newACases.filter((row) => row.hit).length;
  const windowHits = newACases.filter((row) => row.windowHit).length;
  const medianPointers = median(totals);
  const maxPointers = totals.length ? Math.max(...totals) : null;
  const passes = (count) => count >= PASS_HITS && medianPointers !== null && medianPointers <= PASS_MEDIAN_MAX;
  return {
    scanned: list.length,
    recorded: withReasoning.length,
    missing: list.filter((row) => row.status !== 'scanned').map((row) => row.case),
    medianPointers,
    maxPointers,
    newACases: newACases.length,
    hits,
    pass: passes(hits),
    windowHits,
    windowPass: passes(windowHits),
    cases,
  };
}

/** The human-readable aggregate (may carry excerpts — stdout only, never the doc). */
function renderReport(summary, detail = []) {
  const lines = [];
  lines.push('reasoning-scan (offline, read-only)');
  lines.push(`  sessions scanned: ${summary.scanned}`);
  lines.push(`  sessions with reasoning recorded: ${summary.recorded}`);
  lines.push(`  pointers per session (reasoning recorded): median ${summary.medianPointers}, max ${summary.maxPointers}`);
  lines.push(`  NEW-a cases (anchored): ${summary.hits}/${summary.newACases} hit  ->  ${summary.pass ? 'PASS' : 'FAIL'}`);
  lines.push(`  study step numbers (not reproducible): ${summary.windowHits}/${summary.newACases} hit  ->  ${summary.windowPass ? 'PASS' : 'FAIL'}`);
  if (summary.missing.length) lines.push(`  missing transcripts (counted as misses): ${summary.missing.join(', ')}`);
  lines.push('');
  lines.push('  anchored hit rule (the verdict): a case is a hit when at least one pointer comes from a block');
  lines.push('  that holds one of the study\'s quote anchors — same step, and the pointer\'s excerpt core is');
  lines.push('  inside that block\'s collapsed text, and that excerpt itself shows an anchor (a reviewer reads');
  lines.push('  the excerpt, so a same-block pointer about something else is no hit). An anchor found in no');
  lines.push('  block is anchor_not_found (a miss).');
  lines.push('  study step numbers (not reproducible): a case is a hit when at least one pointer step lies in');
  lines.push('  [min(divergenceSteps) - 1, max(divergenceSteps) + 1] of that case\'s session.');
  lines.push('  pass rule: hits >= 3 of 4 NEW-a cases AND median pointers per session <= 20.');
  lines.push('  patterns: the DOUBT_PATTERNS, unmodified.');
  lines.push('');
  for (const row of summary.cases) {
    const stated = row.divergenceSteps ? row.divergenceSteps.join(',')
      : 'null';
    if (!row.newA) {
      lines.push(`  - ${row.label} (${row.role || 'session'}): divergence ${stated} -> n/a (pointers only)`);
      lines.push(`      recorded=${row.recorded} pointers=${row.pointers}`);
      continue;
    }
    const anchor = row.anchorFound ? row.anchorSteps.join(',') : 'anchor_not_found';
    lines.push(`  - ${row.label} (${row.role || 'session'}): study step ${stated}, anchor step ${anchor} -> ${row.hit ? 'HIT' : 'miss'}`);
    lines.push(`      recorded=${row.recorded} pointers=${row.pointers} hitPatterns=${row.hitPatterns.join(',') || 'none'}`
      + ` | study-window ${row.windowHit ? 'hit' : 'miss'} (${row.windowPatterns.join(',') || 'none'})`);
  }
  for (const block of detail) lines.push(block);
  return lines.join('\n');
}

/** The offset of a case's anchor step(s) from the study's stated step: the per-case "did not reproduce" datum. */
function formatOffsets(row) {
  if (!row.anchorFound || !row.divergenceSteps || !row.divergenceSteps.length) return 'n/a';
  const ref = row.divergenceSteps[0];
  return row.anchorSteps.map((step) => {
    const off = step - ref;
    return `${off >= 0 ? '+' : '−'}${Math.abs(off)}`;
  }).join('/');
}

/** The report block: aggregates only — no excerpts, prompt text, session ids, home paths or host names. */
function renderQ1Block(summary, date) {
  const verdict = summary.pass
    ? 'PASS — the scanner ships'
    : 'FAIL — the scanner does not ship';
  const rows = summary.cases.filter((row) => row.newA).map((row) => {
    const study = row.divergenceSteps.length ? row.divergenceSteps.join(', ') : '—';
    const anchor = row.anchorFound ? row.anchorSteps.join(', ') : 'anchor_not_found';
    const result = row.hit ? 'hit' : (row.anchorFound ? 'miss' : 'anchor_not_found');
    const patterns = row.hit ? row.hitPatterns.join(', ') : '—';
    return `<tr><td>${row.label}</td><td>${study}</td><td>${anchor}</td><td>${result}</td><td>${patterns}</td></tr>`;
  }).join('\n');
  const offsets = summary.cases.filter((row) => row.newA)
    .map((row) => `${row.label} ${formatOffsets(row)}`).join(', ');
  const missing = summary.missing.length
    ? `<p>Cases with no readable transcript (counted as misses): ${summary.missing.join(', ')}.</p>`
    : '';
  return [
    START_MARKER,
    '<div class="card note">',
    `<b>Reasoning-scan result (${date}): ${verdict}.</b>`,
    '<p>Anchored hit rule (the verdict): a case is a hit when at least one pointer comes from a reasoning block that holds one of the study\'s quote anchors — the pointer sits at that block\'s step, its text lies inside the block\'s collapsed text, and the shown text itself contains the quoted phrase (a same-block pointer about something else is no hit). An anchor found in no block is <code>anchor_not_found</code> (a miss). Pass rule: at least 3 of the 4 NEW-a cases hit and median pointers per session ≤ 20.</p>',
    '<table>',
    '<tr><th>NEW-a case</th><th>study step</th><th>anchor step</th><th>result</th><th>pattern ids that hit</th></tr>',
    rows,
    `<tr><td colspan="5">The study's step numbers did not reproduce (offset anchor − study per case: ${offsets}); the old literal-step window gave ${summary.windowHits}/${summary.newACases}.</td></tr>`,
    '</table>',
    `<p>Pointers per session (reasoning recorded): median ${summary.medianPointers}, max ${summary.maxPointers}, over ${summary.scanned} sessions scanned (${summary.recorded} with reasoning recorded); ${summary.hits} of ${summary.newACases} NEW-a cases hit.</p>`,
    missing,
    '<p>The measurement used the <code>DOUBT_PATTERNS</code> unmodified; no pattern was tuned to the cases.</p>',
    '</div>',
    END_MARKER,
  ].filter(Boolean).join('\n');
}

/** Replace the existing block between the markers, or insert one after the anchor list item. */
function applyQ1Block(html, block, anchorText = RESULT_ANCHOR) {
  const source = String(html || '');
  const start = source.indexOf(START_MARKER);
  const end = source.indexOf(END_MARKER);
  if (start >= 0 && end > start) {
    return source.slice(0, start) + block + source.slice(end + END_MARKER.length);
  }
  const anchor = source.indexOf(anchorText);
  if (anchor < 0) throw new Error(`q1-reasoning-scan: cannot find "${anchorText}" in the doc to insert the result block`);
  const close = source.indexOf('</li>', anchor);
  if (close < 0) throw new Error('q1-reasoning-scan: the anchor list item has no closing </li>');
  const at = close + '</li>'.length;
  return `${source.slice(0, at)}\n${block}${source.slice(at)}`;
}

function parseArgs(argv) {
  const args = { manifest: null, update: null, anchor: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--manifest') args.manifest = argv[++i];
    else if (argv[i] === '--update') args.update = argv[++i];
    else if (argv[i] === '--anchor') args.anchor = argv[++i];
    else if (argv[i] === '--help' || argv[i] === '-h') args.help = true;
    else throw new Error(`q1-reasoning-scan: unknown argument ${argv[i]}`);
  }
  return args;
}

async function runScan(manifestPath, opts = {}) {
  const entries = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const sessions = Array.isArray(entries) ? entries : (entries && entries.sessions) || [];
  const rows = [];
  for (const entry of sessions) rows.push(await scanSession(entry, opts));
  return { rows, summary: summarize(rows) };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.manifest) {
    process.stdout.write('usage: node bin/lib/fair-compare/q1-reasoning-scan.js --manifest <json> [--update <doc.html> [--anchor <list-item text>]]\n');
    return;
  }
  const { rows, summary } = await runScan(args.manifest);
  const detail = rows.map((row) => {
    if (row.status !== 'scanned') return `  [${row.case}] transcript missing (${row.reason}) — counted as a miss`;
    return `  [${row.case}] ${renderReasoningPointers({ recorded: row.recorded, items: row.items, total: row.total })}`;
  });
  process.stdout.write(`${renderReport(summary, detail)}\n`);
  if (args.update) {
    const date = new Date().toISOString().slice(0, 10);
    const doc = fs.readFileSync(args.update, 'utf8');
    fs.writeFileSync(args.update, applyQ1Block(doc, renderQ1Block(summary, date), args.anchor || RESULT_ANCHOR));
    process.stdout.write(`\nupdated ${path.basename(args.update)} result block\n`);
  }
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`q1-reasoning-scan: ${err && err.message ? err.message : err}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  median,
  hitWindow,
  caseHits,
  excerptCore,
  anchorBlocksFor,
  anchorStepsFor,
  anchoredCaseHit,
  formatOffsets,
  summarize,
  renderReport,
  renderQ1Block,
  applyQ1Block,
  parseArgs,
  scanSession,
  runScan,
  readTranscriptViaSource,
  START_MARKER,
  END_MARKER,
  RESULT_ANCHOR,
  PASS_HITS,
  PASS_MEDIAN_MAX,
};
