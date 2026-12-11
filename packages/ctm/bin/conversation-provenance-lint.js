#!/usr/bin/env node
'use strict';

// conversation-provenance-lint.js — the ingest/render provenance tripwire.
//
// Nothing in ingest/render code is allowed to invent its own ad-hoc provenance
// detection once packages/shared/conversation-provenance.js exists as the single source
// of truth. This lint is the tripwire: it fails
// non-zero (ceiling 0, no baseline file) if any of the literal marker strings
// the classifier's ENVELOPES table matches on, or a direct call to the legacy
// `isProviderGeneratedUserContextText(` classifier, appears OUTSIDE the two
// exempt files (the classifier module itself, and the legacy classifier it
// currently coexists with).
//
// This is wired into lint/lint-chain.json at ceiling 0 after migrating the
// ingest/page/prompt-index call sites onto classifyUserProvenance. What remains
// exempt is listed (with a reason each) in EXEMPT_REL_PATHS below.
//
// A whole-file exemption is too coarse for a file that needs BOTH
// classifier-marker-free code and a few presentation spots that legitimately
// read the same marker text. FUNCTION_SCOPED_ALLOWANCES names, per file, the
// exact function bodies (brace-matched on masked source — see
// functionScopedLineRanges) where a marker hit is allowed; a hit anywhere
// else in that file still fails. Splitting a marker literal with a
// character class or string concatenation to dodge this scan instead of
// using a real allowance is lint evasion, not a fix.
//
// CLI: node bin/conversation-provenance-lint.js [--root <dir>] [--json]
//   --root   CTM project dir to scan (default: this script's own project dir).
//   --json   machine-readable {violations: [...]} on stdout instead of
//            `file:line: pattern` lines.

const fs = require('node:fs');
const path = require('node:path');
const { readLintSource, isLinkSectionFile } = require('../../../tools/lib/a4-virtual');
const { maskNonCode } = require('../../../tools/lib/lint-mask');

const PATTERNS = [
  'Another Claude session',
  '<task-notification',
  'Base directory for this skill',
  'local-command-',
  '<command-name',
  'This session is being continued',
  'isProviderGeneratedUserContextText(',
  // Claude Code's paste wrapper. The ONE strict recogniser is
  // public/js/pasted-content.js (exempt below); every other file must reach it
  // through the helper rather than matching the literal itself.
  '<pasted_content',
];

// Relative to the CTM project root, using forward slashes.
// `server/` and `public/m/` joined the scan set in a later server review:
// both held marker-string predicates the lint could not see.
const SCAN_DIRS = ['lib', 'workers', 'public/js', 'server', 'public/m'];
// db.js is scanned too: it owns the message FTS index, which used to re-derive
// "is this a prompt" from text (`_messageTextForFts`) entirely outside this
// lint's reach.
// api-prompts.js is NOT scanned: its prompt-pattern suggester's own
// NOISE_PATTERNS marker list is whole-file exempt below (it ranks reusable
// prompt templates mined from text — its input is a pattern string, not a
// store row, so there is no provenance to read; see EXEMPT_REL_PATHS). Adding
// it to SCAN_FILES only for the scan to immediately hit that whole-file
// exemption was a net no-op with a misleading "joined for the same reason"
// comment — removed rather than kept as dead
// weight.
const SCAN_FILES = ['server.js', 'db.js'];
// `../shared` relative to the CTM project root.
const SHARED_DIR_REL = '../shared';

// The classifier itself, plus the files whose marker strings belong to a
// DIFFERENT mechanism than "is this row a human prompt" (or to a lane a later
// step moves onto provenance). Each entry names why it is here; an entry with no
// reason is a bug.
const EXEMPT_REL_PATHS = new Set([
  '../shared/conversation-provenance.js', // the classifier — the markers live here
  'public/js/pasted-content.js',          // the single paste-wrapper recogniser
  'public/js/core/message-origin.js',     // browser mirror of the classifier's first four ENVELOPES rows, pinned to them by tests/message-origin.test.js; reads stored provenance first
  'lib/provider-user-context.js',         // legacy classifier; remaining caller is _cleanUserText
  'public/js/core/provider-user-context-patterns.js', // the ONE provider-context pattern list (moved out of lib/provider-user-context.js and the phone's copy)
  // Not prompt classification: these detect a COMPACTION BOUNDARY and an
  // INTERRUPTED restore respectively, both from the same provider markers.
  'lib/compact-stitch.js',
  'lib/restore-interruption-detector.js',
  // Not prompt classification: reads the CLI's `/model` confirmation as a
  // structural echo to rebuild a lead-model pin.
  'lib/launch-model-pin-backfill.js',
  // The live sidebar-summary lane (prompt previews, AI summaries). The live EMIT
  // path moved onto provenance; what
  // still reads markers here is _cleanUserText with its DB/history-summary inputs
  'lib/session-stream.js',
  // Title generation strips continuation boilerplate out of a first message —
  // it is cleaning text, not deciding whether a row is a prompt. (apiGenerateTitles
  // moved out of server.js into this module.)
  'lib/api/session-messages/parts/02-functions.js',
  // The Postgres shadow backend mirrors CTM's SQL, including the legacy
  // text predicates it is a parity twin of.
  '../shared/storage/pg-backend.js',
  // Named, test-pinned exemptions for the three files the scan
  // set just gained. NONE of these decides whether a stored row is a human
  // prompt -- that verdict is `provenance`, decided once at ingest:
  //   api-prompts.js       - the prompt-PATTERN suggester's noise filter. It
  //                          ranks reusable prompt templates mined from text;
  //                          its input is a pattern string, not a store row,
  //                          so there is no provenance to read.
  'api-prompts.js',
  //   server/boot.js       - cleanFirstMessage() strips resume/continuation
  //                          boilerplate out of a sidebar title. Cleaning text,
  //                          not classifying a row (same reason server.js is
  //                          exempt).
  'server/boot.js',
  //   public/m/app.js      - the mobile client's render-time drop-set, the twin
  //                          of public/js's; it moves onto provenance when the
  //                          desktop client's live tail does.
  'public/m/app.js',
]);

// A whole-FILE exemption is too coarse once a file needs
// BOTH classifier-marker-free code and a few PRESENTATION spots that
// legitimately read the same marker text (a context-card label parsed from
// an already-known provenance field, or the kind-less live-event fallback
// tier keeps). Each entry names, for one file, the exact function
// bodies where a marker hit is allowed; a hit anywhere else in that file (or
// in any other public/js file) still fails at ceiling 0. An entry with a
// pattern that no longer matches ANY function in the file is a lint bug —
// `run()` reports it as `unresolved-function-allowance` rather than
// silently granting no allowance (fail loud, not fail open).
const FUNCTION_SCOPED_ALLOWANCES = {
  // Display-only cleanup of already-admitted usage prompt labels. Full detail text
  // remains original/escaped; this function never classifies prompt provenance.
  'public/js/session-usage-view.js': [
    { name: 'previewLabel', startPattern: '\\bfunction\\s+previewLabel\\b' },
  ],
  'public/js/message-renderer.js': [
    { name: 'parseCommandInvocation', startPattern: 'MR\\.parseCommandInvocation\\s*=\\s*function' },
    { name: 'parseSkillBody', startPattern: 'MR\\.parseSkillBody\\s*=\\s*function' },
    { name: 'parseLocalCommand', startPattern: 'MR\\.parseLocalCommand\\s*=\\s*function' },
    { name: 'contextNoteLabel', startPattern: 'MR\\.contextNoteLabel\\s*=\\s*function' },
  ],
};

function matchingDelim(text, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === openChar) depth += 1;
    else if (text[i] === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Locates `<startPattern>(...) { ... }` on masked (comment/string/regex-safe)
// text and returns the [start,end) CHAR span of its `{...}` body. null when
// not found — never throws (callers report it, they don't silently allow).
function findFunctionSpan(masked, startPattern) {
  const match = new RegExp(startPattern, 'm').exec(masked);
  if (!match) return null;
  const parenIndex = masked.indexOf('(', match.index);
  if (parenIndex < 0) return null;
  const parenClose = matchingDelim(masked, parenIndex, '(', ')');
  if (parenClose < 0) return null;
  const braceOpen = masked.indexOf('{', parenClose);
  if (braceOpen < 0) return null;
  const braceClose = matchingDelim(masked, braceOpen, '{', '}');
  if (braceClose < 0) return null;
  return { start: braceOpen, end: braceClose + 1 };
}

function lineOfOffset(source, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

// Returns { ranges: [{name,startLine,endLine}], unresolved: [name] } for one
// file's allowance list, computed against its own source.
function functionScopedLineRanges(source, allowances) {
  const masked = maskNonCode(source);
  const ranges = [];
  const unresolved = [];
  for (const { name, startPattern } of allowances) {
    const span = findFunctionSpan(masked, startPattern);
    if (!span) { unresolved.push(name); continue; }
    ranges.push({
      name,
      startLine: lineOfOffset(source, span.start),
      endLine: lineOfOffset(source, span.end),
    });
  }
  return { ranges, unresolved };
}

function walkJsFiles(absDir, relPrefix) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return out; // directory absent — nothing to scan, not an error
  }
  for (const entry of entries) {
    const absChild = path.join(absDir, entry.name);
    const relChild = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      out.push(...walkJsFiles(absChild, relChild));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(relChild);
    }
  }
  return out;
}

// Returns the list of relative paths (using the SAME spelling EXEMPT_REL_PATHS
// uses) that this lint scans, given a CTM project root.
function scanTargets(root) {
  const targets = [];
  for (const relDir of SCAN_DIRS) {
    for (const rel of walkJsFiles(path.join(root, relDir), relDir)) targets.push(rel);
  }
  for (const rel of SCAN_FILES) {
    if (fs.existsSync(path.join(root, rel))) targets.push(rel);
  }
  const sharedAbs = path.join(root, SHARED_DIR_REL);
  for (const rel of walkJsFiles(sharedAbs, SHARED_DIR_REL)) targets.push(rel);
  return targets.filter(rel => !EXEMPT_REL_PATHS.has(rel) && !isLinkSectionFile(path.join(root, rel)));
}

function findPatternHits(source) {
  const hits = [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const pattern of PATTERNS) {
      if (line.includes(pattern)) hits.push({ line: i + 1, pattern });
    }
  }
  return hits;
}

// A hit is allowed when the file has a FUNCTION_SCOPED_ALLOWANCES entry and
// the hit's line falls inside one of that entry's resolved function ranges.
function isAllowedHit(hitLine, ranges) {
  return ranges.some(r => hitLine >= r.startLine && hitLine <= r.endLine);
}

// Browser-v2 members share their original lexical owner. Only a successful
// canonical reconstruction replaces physical scans; metadata never grants an
// allowance of its own. Keep this dependency lazy for ordinary/copied lints.
function browserRepositoryRoot(root) {
  let current = path.resolve(root);
  for (;;) {
    if (fs.existsSync(path.join(current, 'lint/split-manifests'))
      || fs.existsSync(path.join(current, '.git'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return path.dirname(path.resolve(root));
    current = parent;
  }
}

function browserPrograms(root, sources) {
  const repo = browserRepositoryRoot(root);
  const prefix = `${path.relative(repo, path.resolve(root)).split(path.sep).join('/')}/`;
  const directory = path.join(repo, 'lint/split-manifests');
  const records = [];
  const errors = [];
  if (fs.existsSync(directory)) {
    for (const name of fs.readdirSync(directory).filter(file => file.endsWith('.json')).sort()) {
      try {
        const file = path.join(directory, name);
        if (fs.lstatSync(file).isSymbolicLink()) throw new Error(`symlink manifest ${name}`);
        records.push(JSON.parse(fs.readFileSync(file, 'utf8')));
      } catch (error) {
        errors.push(`${name}: ${error.message}`);
      }
    }
  }
  const owners = new Set();
  for (const [rel, source] of sources) {
    if (/^\/\/ @split-browser-entry v2\b/.test(source)) owners.add(`${prefix}${rel}`);
  }
  for (const manifest of records) {
    if (manifest?.version === 2 && manifest.kind === 'browser-iife'
      && typeof manifest.entry === 'string' && manifest.entry.startsWith(prefix)) {
      owners.add(manifest.entry);
    }
  }
  const programs = [];
  const owned = new Set();
  const violations = [];
  for (const entry of owners) {
    const rel = entry.slice(prefix.length);
    try {
      if (errors.length) throw new Error(errors.join('; '));
      const matches = records.filter(manifest => manifest?.entry === entry && Array.isArray(manifest.files));
      if (matches.length !== 1) throw new Error(`missing or ambiguous manifest for ${entry}`);
      const manifest = matches[0];
      if (manifest.version !== 2 || manifest.kind !== 'browser-iife'
        || !Array.isArray(manifest.files) || !manifest.files.includes(entry)
        || !Array.isArray(manifest.functionOrigins) || !manifest.functionOrigins.length
        || manifest.logical?.version !== 1 || typeof manifest.logical.recordPath !== 'string') {
        throw new Error(`missing v2 logical/function provenance for ${entry}`);
      }
      const members = new Set();
      for (const file of manifest.files) {
        if (typeof file !== 'string' || !file.endsWith('.js') || file.includes('\\')
          || path.posix.isAbsolute(file) || path.posix.normalize(file) !== file
          || file.split('/').includes('..') || members.has(file)) {
          throw new Error(`invalid or duplicate member ${String(file)}`);
        }
        if (records.some(other => other !== manifest && Array.isArray(other?.files) && other.files.includes(file))) {
          throw new Error(`ambiguous member ownership ${file}`);
        }
        let current = repo;
        for (const segment of file.split('/')) {
          current = path.join(current, segment);
          if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`symlink member ${file}`);
        }
        if (!fs.statSync(current).isFile()) throw new Error(`missing regular member ${file}`);
        members.add(file);
      }
      const { planFor } = require('../../../tools/logical-source.js');
      const { readBrowserLogicalSource } = require('../../../tools/logical-browser-source.js');
      const source = readBrowserLogicalSource(entry, { root: repo, plan: planFor(entry, { root: repo }), manifest });
      programs.push({ rel, source, file: `<logical:${rel}>` });
      for (const file of members) owned.add(path.relative(root, path.join(repo, file)).split(path.sep).join('/'));
    } catch (error) {
      violations.push({ file: rel, line: 0, pattern: `browser-provenance: ${error.message}` });
    }
  }
  return { programs, owned, violations };
}

function run(root) {
  const sources = new Map();
  for (const rel of scanTargets(root)) {
    try {
      sources.set(rel, readLintSource(path.join(root, rel)));
    } catch {
      continue; // unreadable/gone between listing and read — not this lint's concern
    }
  }
  const browser = browserPrograms(root, sources);
  const violations = [...browser.violations];
  const programs = [...sources].filter(([rel]) => !browser.owned.has(rel))
    .map(([rel, source]) => ({ rel, source, file: rel })).concat(browser.programs);
  for (const { rel, source, file } of programs) {
    const allowances = FUNCTION_SCOPED_ALLOWANCES[rel];
    let ranges = [];
    if (allowances) {
      const resolved = functionScopedLineRanges(source, allowances);
      ranges = resolved.ranges;
      for (const name of resolved.unresolved) {
        violations.push({
          file, line: 0,
          pattern: `unresolved-function-allowance: ${name} (FUNCTION_SCOPED_ALLOWANCES names a function that no longer matches — fix the allowance or the rename)`,
        });
      }
    }
    for (const hit of findPatternHits(source)) {
      if (allowances && isAllowedHit(hit.line, ranges)) continue;
      violations.push({ file, line: hit.line, pattern: hit.pattern });
    }
  }
  return violations;
}

function formatViolation(v) {
  return `${v.file}:${v.line}: ${v.pattern}`;
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function main() {
  const args = process.argv.slice(2);
  const rootArg = option(args, '--root');
  const root = rootArg ? path.resolve(rootArg) : path.resolve(__dirname, '..');
  const asJson = args.includes('--json');

  const violations = run(root);

  if (asJson) {
    process.stdout.write(`${JSON.stringify({ violations }, null, 2)}\n`);
  } else if (violations.length === 0) {
    process.stdout.write('[conversation-provenance-lint] ok (0 violations)\n');
  } else {
    process.stderr.write(`[conversation-provenance-lint] FAILED — ${violations.length} violation(s):\n`);
    for (const v of violations) process.stderr.write(`  ${formatViolation(v)}\n`);
  }

  if (violations.length > 0) process.exitCode = 1;
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[conversation-provenance-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  PATTERNS, EXEMPT_REL_PATHS, FUNCTION_SCOPED_ALLOWANCES,
  run, scanTargets, findPatternHits, formatViolation,
  functionScopedLineRanges, isAllowedHit,
};
