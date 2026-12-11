#!/usr/bin/env node
'use strict';

// Two AST checks over server.js/lib/, not
// grep, so renames/reformatting can't blind the gate the way a string search would:
//   (a) circular-metric — a probe-outcome field (probeResp/probeApplied/probeWinMs/...) whose
//       emission is gated on a ternary/if that itself reads the SAME evidence source
//       (_resumeEvidenceSource / _resumeLiveComposerSeenAt) the probe is supposed to establish.
//   (b) dead-field — an identifier of the form `_resumeX` that is READ inside one of the
//       telemetry surfaces (`_logResumeOutcome`'s `[resume]` line, `_resumeWireProgressFields`'s
//       wire projection) but has ZERO assignments anywhere in server.js or lib/**/*.js — i.e. a
//       field that looks like a diagnosis but nothing in the codebase ever writes it
//       (readyPath is the canonical example).
//
// bin/resume-dead-field-allowlist.json holds honest-default exceptions: a field kept for
// wire/log compatibility whose fallback value makes the absence of a writer OBVIOUS (e.g.
// readyPath=unset) is not the failure mode this lint exists to catch — a field that fell back to a
// REAL-LOOKING constant (readyPath=revive) is. Every allowlist entry needs a `reason`.

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const walk = require('acorn-walk');

const repoRoot = path.join(__dirname, '..');
const serverPath = path.join(repoRoot, 'server.js');
const allowlistPath = path.join(__dirname, 'resume-dead-field-allowlist.json');

function parse(source) {
  return acorn.parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'script',
    locations: true,
    allowHashBang: true,
  });
}

function namesIn(node) {
  const names = [];
  if (!node) return names;
  walk.full(node, (candidate) => {
    if (candidate.type === 'Identifier') names.push(candidate.name);
    if (candidate.type === 'Literal' && typeof candidate.value === 'string') {
      names.push(candidate.value);
    }
  });
  return names;
}

// --- (a) circular-metric check --------------------------------------------------------------
function findCircularViolations(ast) {
  const violations = [];
  function inspectConditional(node, branches) {
    const conditionNames = namesIn(node.test);
    const readsEvidenceSource = conditionNames.some(
      (name) => /_resumeEvidenceSource/.test(name) || /_resumeLiveComposerSeenAt/.test(name),
    );
    if (!readsEvidenceSource) return;
    const branchNames = branches.flatMap(namesIn);
    const gated = branchNames.filter((name) => /probe.*(?:Resp|Applied|Win)/i.test(name));
    if (!gated.length) return;
    violations.push({ line: node.loc.start.line, fields: [...new Set(gated)].sort() });
  }
  walk.simple(ast, {
    ConditionalExpression(node) { inspectConditional(node, [node.consequent, node.alternate]); },
    IfStatement(node) { inspectConditional(node, [node.consequent, node.alternate]); },
  });
  return violations;
}

// --- (b) dead-field check ---------------------------------------------------------------------
function listJsFilesRecursive(dir) {
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFilesRecursive(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function collectResumeAssignments(ast, into) {
  walk.full(ast, (node) => {
    let target = null;
    if (node.type === 'AssignmentExpression') target = node.left;
    else if (node.type === 'UpdateExpression') target = node.argument;
    if (!target) return;
    if (target.type === 'Identifier' && /^_resume/.test(target.name)) into.add(target.name);
    if (
      target.type === 'MemberExpression'
      && !target.computed
      && target.property?.type === 'Identifier'
      && /^_resume/.test(target.property.name)
    ) {
      into.add(target.property.name);
    }
  });
}

function collectResumeReads(fnNode, into) {
  walk.full(fnNode, (node) => {
    if (
      node.type === 'MemberExpression'
      && !node.computed
      && node.property?.type === 'Identifier'
      && /^_resume/.test(node.property.name)
    ) {
      into.push({ name: node.property.name, line: node.loc.start.line });
    }
  });
}

function findTelemetrySurfaceReads(ast) {
  const reads = [];
  walk.simple(ast, {
    FunctionDeclaration(node) {
      if (node.id && (node.id.name === '_logResumeOutcome' || node.id.name === '_resumeWireProgressFields')) {
        collectResumeReads(node, reads);
      }
    },
  });
  return reads;
}

function loadAllowlist() {
  try {
    const raw = JSON.parse(fs.readFileSync(allowlistPath, 'utf8'));
    const out = {};
    for (const [field, entry] of Object.entries(raw)) {
      if (!entry || !entry.reason) throw new Error(`allowlist entry for ${field} needs a "reason"`);
      out[field] = entry.reason;
    }
    return out;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

// (file-size cap): server.js may be a split entry loader. The scan parses the program it
// stands for -- every file the loader requires, each parsed on its own (the concatenation is not one
// program: each part re-declares `S`), exactly as the other CTM lints that read server.js by path do.
function serverAsts() {
  const { isSplitLoader, splitSourceFiles } = require('../lib/split-logical-source');
  const text = fs.readFileSync(serverPath, 'utf8');
  const files = isSplitLoader(text) ? splitSourceFiles(serverPath) : [serverPath];
  return files.map((file) => parse(fs.readFileSync(file, 'utf8')));
}

function findDeadFieldViolations() {
  const asts = serverAsts();

  const assigned = new Set();
  for (const serverAst of asts) collectResumeAssignments(serverAst, assigned);
  for (const libFile of listJsFilesRecursive(path.join(repoRoot, 'lib'))) {
    let source;
    try { source = fs.readFileSync(libFile, 'utf8'); } catch { continue; }
    let libAst;
    try { libAst = parse(source); } catch { continue; }
    collectResumeAssignments(libAst, assigned);
  }

  const reads = asts.flatMap((serverAst) => findTelemetrySurfaceReads(serverAst));
  const seen = new Map(); // field -> first line
  for (const read of reads) {
    if (!seen.has(read.name)) seen.set(read.name, read.line);
  }

  const allowlist = loadAllowlist();
  const all = [];
  const unallowed = [];
  for (const [field, line] of seen) {
    if (assigned.has(field)) continue;
    all.push({ field, line });
    if (!allowlist[field]) unallowed.push({ field, line });
  }
  return { all, unallowed, allowlist };
}

function run() {
  const circular = serverAsts().flatMap((ast) => findCircularViolations(ast));
  const dead = findDeadFieldViolations();
  return { circular, dead };
}

if (require.main === module) {
  const { circular, dead } = run();
  for (const violation of circular) {
    console.error(
      `[probe-metric-lint] server.js:${violation.line} probe outcome gated on evidence source: ${violation.fields.join(', ')}`,
    );
  }
  if (dead.all.length) {
    console.log(
      `[probe-metric-lint] dead-field scan: ${dead.all.length} field(s) read on a telemetry `
      + `surface with zero assignments repo-wide: ${dead.all.map((v) => `${v.field}(:${v.line})`).join(', ')}`,
    );
  }
  for (const violation of dead.unallowed) {
    console.error(
      `[probe-metric-lint] server.js:${violation.line} dead field emitted with no writer and no `
      + `allowlist justification: ${violation.field}`,
    );
  }
  if (circular.length || dead.unallowed.length) {
    process.exitCode = 1;
  } else {
    console.log('[probe-metric-lint] ok');
  }
}

module.exports = { run, findCircularViolations, findDeadFieldViolations, parse };
