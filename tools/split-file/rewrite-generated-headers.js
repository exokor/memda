#!/usr/bin/env node
'use strict';

// Header migration. The split templates have changed their leading comment block over time: an early
// template cited a private doc as a repo PATH that the checkout does not carry, a later one cited internal
// section and decision numbers, and a few files were hand-edited to drop those. Every one of those
// spellings has the same number of header lines as today's template, line for line. This tool rewrites
// the leading comment block of every file the split wrote in full to the text the emitter writes TODAY.
//
// node tools/split-file/rewrite-generated-headers.js [--check] [--root DIR] [--manifests DIR]
//
// Scope: for every manifest under lint/split-manifests/, the files the split WROTE IN FULL -- the
// state/core file, and the entry loader (cjs and node-test-shared; browser-iife only in dual mode, where
// the entry is a Node loader). node-test fragments are slices of the entry's own bytes and carry no
// generated header, and an html-inline part's header is its provenance comment.
//
// The replacement text is the block the emitter writes TODAY: the template functions themselves
// (stateText/entryText/coreText/dualEntryText/htmlInlineHeaderLines) are called here. One header line
// is replaced by one header line, so no emitted statement moves. A current line is accepted as an older
// spelling of its template line only when:
//   * the template line carries the plan path (`// Plan:`, `regenerate with ... --plan`): never -- the
//     verifiers parse those lines, so they must already be exact;
//   * it is the citation line: any `// Design: ...` line, or the one hand-edited sentence that
//     replaced it;
//   * otherwise: the two lines are equal once label tokens (a short capital-letter id, a section sign) and
//     punctuation are removed, and a line naming the entry still names it verbatim.
// A file whose block does not reproduce that way is REPORTED, never patched by guesswork. A file whose
// first line declares it hand-written (`// Hand-written ...`) is the manifest's own hand-maintained
// member, not template output: it is reported as HAND-WRITTEN and left alone.
//
// --check writes nothing and exits 1, listing every generated file whose header is not current.

const fs = require('node:fs');
const path = require('node:path');
const { stateText, entryText } = require('./emit-cjs');
const { coreText, dualEntryText } = require('./emit-browser-iife');
const { htmlInlineHeaderLines } = require('./rewrite-ops');

const MANIFESTS_DIR = 'lint/split-manifests';
const DESIGN_PREFIX = '// Design: ';
// The one hand-edited spelling of the citation line that does not start with DESIGN_PREFIX.
const DESIGN_ALTERNATES = new Set(['// The split keeps this generated file under the file-size cap.']);
const HAND_WRITTEN_PREFIX = '// Hand-written ';
// entryText/dualEntryText read only the entry path and the move lists; the move lists are not part of
// the header, so the stub carries empty ones.
const STUB_REWRITES = { entryRequireDir: '.', directives: [], parts: [], inits: [] };

const PLAN_LINE = /^\/\/ Plan: (\S+)$/m;
const REGENERATE_LINE = /apply --plan (\S+)$/m;

function planPathOf(text) {
  const plan = PLAN_LINE.exec(text);
  if (plan) return plan[1];
  const regenerate = REGENERATE_LINE.exec(text);
  return regenerate ? regenerate[1] : null;
}

function optionValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

// The leading `//` lines of a template: the generated header block.
function leadingComments(text) {
  const lines = text.split('\n');
  let end = 0;
  while (end < lines.length && lines[end].startsWith('//')) end += 1;
  return lines.slice(0, end);
}

// Where the generated block starts in a file the split wrote: after a Node interpreter directive (byte
// zero) and the `// @test-inputs:` metadata lines emit-cjs copies above the loader.
function headerStart(lines) {
  let index = 0;
  if (lines.length && lines[0].startsWith('#!')) index = 1;
  while (index < lines.length && /^\/\/\s*@test-inputs:/.test(lines[index])) index += 1;
  return index;
}

// Label tokens (a short capital-letter id), section signs and all punctuation removed; what is left is the
// wording of the line.
function wordingOf(line) {
  return line
    .replace(/§[\w.]*/g, ' ')
    .replace(/\b[A-Z]{1,2}-\d+(?:\.\d+)*\b/g, ' ')
    .replace(/[^A-Za-z0-9]+/g, '')
    .toLowerCase();
}

function isDesignLine(line) {
  return (line.startsWith(DESIGN_PREFIX) && line.length > DESIGN_PREFIX.length) || DESIGN_ALTERNATES.has(line);
}

// Is `current` an accepted spelling of the template line `expected`? (See the header comment.)
function sameSlot(current, expected, { planPath, entry }) {
  if (current === expected) return true;
  if (planPath && expected.includes(planPath)) return false;
  if (expected.startsWith(DESIGN_PREFIX)) return isDesignLine(current);
  if (entry && expected.includes(entry) && !current.includes(`${entry} `) && !current.includes(`${entry}.`)) return false;
  return wordingOf(current) === wordingOf(expected);
}

// The files of ONE split the emitter writes in full. `template(planPath)` is the full text the emitter
// writes for that file; `whole` marks a file that IS the template's entire output (state/core), whose
// rewrite is proved against the whole text.
function generatedRows(manifest) {
  const kind = manifest.kind || 'cjs';
  const rows = [];
  const push = (relPath, template, whole = false) => {
    if (relPath && template) rows.push({ relPath, template, whole, entry: manifest.entry });
  };
  if (kind === 'node-test') return rows;
  if (kind === 'browser-classic' && manifest.version === 3) {
    return manifest.files.map(relPath => ({ relPath, classicV3: manifest }));
  }
  if (kind === 'browser-iife') {
    if (manifest.version === 2) {
      return [manifest.state, manifest.entry].map(relPath => ({ relPath, browserV2: manifest }));
    }
    const name = manifest.name || '<Name>';
    const dual = manifest.dualMode === true;
    push(manifest.state, (planPath) => coreText(name, planPath, dual ? 'globalThis' : 'window', dual), true);
    if (dual) {
      const plan = { entry: manifest.entry, layout: { state: manifest.state } };
      push(manifest.entry, (planPath) => dualEntryText(plan, STUB_REWRITES, planPath, name));
    }
    return rows;
  }
  if (kind === 'html-inline') {
    // The page itself is edited in place (its markup is not the entry's code) and only the emitted
    // fn/init files are written in full.
    for (const relPath of manifest.files || []) {
      if (relPath === manifest.entry) continue;
      push(relPath, (planPath) => `${htmlInlineHeaderLines(planPath).join('\n')}\n`);
    }
    return rows;
  }
  push(manifest.state, (planPath) => stateText(planPath), true);
  push(manifest.entry, (planPath) => entryText({ entry: manifest.entry }, STUB_REWRITES, planPath));
  return rows;
}

function checkSpecialRow(root, row, options) {
  if (row.classicV3) return require('./classic-metadata').checkClassicHeader(root, row, options.classicOwners);
  // V2 replaces the old header templates with canonical provenance framing and an explicit entry
  // descriptor. Validate those actual formats; never rewrite them as v1.
  try {
    const logical = require('../logical-source');
    const manifest = row.browserV2;
    logical.readLogicalSource(manifest.entry, { root });
    const plan = JSON.parse(fs.readFileSync(path.join(root, logical.planPathFor(manifest.entry)), 'utf8'));
    const expected = require('./browser-delivery').entryText(plan, manifest.browserFiles);
    if (fs.readFileSync(path.join(root, manifest.entry), 'utf8') !== expected) {
      return { relPath: row.relPath, verdict: 'FULL-TEXT-DIFF' };
    }
    return { relPath: row.relPath, verdict: 'OK' };
  } catch (error) {
    return { relPath: row.relPath, verdict: 'INVALID-V2', detail: error.message };
  }
}

function migrateRow(root, row, options = {}) {
  if (row.classicV3 || row.browserV2) return checkSpecialRow(root, row, options);
  const absolute = path.join(root, row.relPath);
  let text = null;
  try {
    text = fs.readFileSync(absolute, 'utf8');
  } catch (_missing) { /* expected: reported below; a manifest may outlive a file another lane moved */ }
  if (text === null) return { relPath: row.relPath, verdict: 'MISSING' };

  const lines = text.split('\n');
  let start = headerStart(lines);
  if ((lines[start] || '').startsWith(HAND_WRITTEN_PREFIX)) return { relPath: row.relPath, verdict: 'HAND-WRITTEN' };
  const planPath = planPathOf(text);
  if (!planPath) return { relPath: row.relPath, verdict: 'NO-HEADER' };
  const expected = leadingComments(row.template(planPath));
  const context = { planPath, entry: row.entry };
  // A hand-written note may sit between the metadata lines and the generated block; the block still
  // opens inside the file's leading comment run.
  for (let index = start; index < lines.length && lines[index].startsWith('//'); index += 1) {
    if (sameSlot(lines[index], expected[0], context)) { start = index; break; }
  }
  const current = lines.slice(start, start + expected.length);
  const mismatch = expected.findIndex((line, index) => current[index] === undefined || !sameSlot(current[index], line, context));
  if (mismatch >= 0) {
    // A block that does not even open like the template is not a generated header at all.
    const verdict = mismatch === 0 ? 'NO-HEADER' : 'UNRECOGNISED';
    return { relPath: row.relPath, verdict, index: start + mismatch, line: current[mismatch], expected: expected[mismatch] };
  }
  if (expected.every((line, index) => current[index] === line)) return { relPath: row.relPath, verdict: 'OK', index: start };
  const changed = expected.filter((line, index) => current[index] !== line).length;
  if (options.check) return { relPath: row.relPath, verdict: 'NEEDS-REWRITE', index: start, changed };

  lines.splice(start, expected.length, ...expected);
  const rewritten = lines.join('\n');
  // A state/core file is the template's ENTIRE output, so its proof is the whole text: the rewrite is
  // accepted only when the file now equals what the emitter writes for its own plan path.
  if (row.whole && rewritten !== row.template(planPath)) {
    return { relPath: row.relPath, verdict: 'FULL-TEXT-DIFF', index: start };
  }
  fs.writeFileSync(absolute, rewritten);
  return { relPath: row.relPath, verdict: 'REWRITTEN', index: start, changed };
}

function run(argv = [], options = {}) {
  const check = argv.includes('--check');
  const cwd = options.cwd || process.cwd();
  const root = path.resolve(cwd, optionValue(argv, '--root') || '.');
  const manifestsDir = path.resolve(root, optionValue(argv, '--manifests') || MANIFESTS_DIR);
  const manifestNames = fs.readdirSync(manifestsDir).filter((name) => name.endsWith('.json')).sort();

  const results = [];
  const seen = new Map();
  const classicOwners = new Map();
  for (const name of manifestNames) {
    const manifest = JSON.parse(fs.readFileSync(path.join(manifestsDir, name), 'utf8'));
    for (const row of generatedRows(manifest)) {
      if (seen.has(row.relPath)) {
        results.push({ relPath: row.relPath, verdict: 'DUPLICATE-MANIFEST', detail: seen.get(row.relPath) });
        continue;
      }
      seen.set(row.relPath, name);
      results.push(migrateRow(root, row, { check, classicOwners }));
    }
  }

  const accepted = new Set(['OK', 'REWRITTEN', 'HAND-WRITTEN']);
  const lines = results.map((result) => {
    const label = result.verdict === 'REWRITTEN' ? 'rewrite' : 'check';
    const detail = result.line !== undefined ? `\n    was: ${result.line}` : '';
    const expected = result.expected ? `\n    now: ${result.expected}` : '';
    const owner = result.detail ? `\n    already owned by: ${result.detail}` : '';
    return `${label}: ${result.relPath} ${result.verdict}${detail}${expected}${owner}`;
  });
  const failed = results.filter((result) => !accepted.has(result.verdict));
  const rewritten = results.filter((result) => result.verdict === 'REWRITTEN').length;
  const handWritten = results.filter((result) => result.verdict === 'HAND-WRITTEN').length;
  lines.push(`${check ? 'check' : 'rewrite'}: ${manifestNames.length} manifest(s), ${results.length} generated file(s), `
    + `${rewritten} rewritten, ${results.length - failed.length - rewritten - handWritten} already current, `
    + `${handWritten} hand-written, ${failed.length} problem(s)`);
  for (const line of lines) process.stdout.write(`${line}\n`);
  return { code: failed.length ? 1 : 0, lines, results, rewritten, failed };
}

if (require.main === module) {
  try {
    const result = run(process.argv.slice(2));
    process.exitCode = result.code;
  } catch (error) {
    process.stderr.write(`[split-file/rewrite-generated-headers] ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = {
  run,
  generatedRows,
  migrateRow,
  sameSlot,
  wordingOf,
  isDesignLine,
  headerStart,
  leadingComments,
  planPathOf,
  MANIFESTS_DIR,
};
