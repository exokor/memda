#!/usr/bin/env node
'use strict';

// Generates tests/fixtures/codex-app-server-0.150.1/*.json from the READ-ONLY codex
// schema checkout at an upstream codex-rs checkout. Never hand-type the wire shapes — this script copies
// the verbatim TypeScript type-alias text out of the ts-rs-generated schema files and
// mechanically parses the union/object shape out of it, so `npm test` fails loudly
// (fixture drift) instead of silently trusting a stale hand-transcription if codex's
// wire contract ever changes.
//
// Usage: node bin/generate-codex-approval-fixtures.js [--codex-root <path>]
//   Rerun whenever the upstream codex-rs checkout is updated to a new release and the fixtures
//   need to track it; the fixture records the exact source commit it was generated
//   from, so `git diff` on the fixture directory shows the wire-shape delta.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DEFAULT_CODEX_ROOT = path.join(require('node:os').homedir(), 'projects', 'codex');
const SCHEMA_REL = 'codex-rs/app-server-protocol/schema/typescript';
const OUT_DIR = path.join(__dirname, '..', 'tests', 'fixtures', 'codex-app-server-0.150.1');

const TARGETS = [
  { file: 'ReviewDecision.ts', kind: 'union', typeName: 'ReviewDecision' },
  { file: 'v2/CommandExecutionApprovalDecision.ts', kind: 'union', typeName: 'CommandExecutionApprovalDecision' },
  { file: 'v2/FileChangeApprovalDecision.ts', kind: 'union', typeName: 'FileChangeApprovalDecision' },
  { file: 'v2/PermissionsRequestApprovalResponse.ts', kind: 'flatObject', typeName: 'PermissionsRequestApprovalResponse' },
];

// --- mechanical TS parsing (no hand-typed schema knowledge) ---------------------------

function splitTopLevelUnion(body) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    else if (ch === '|' && depth === 0) {
      parts.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(body.slice(start).trim());
  return parts.filter(Boolean);
}

function parseVariant(raw) {
  const literal = raw.match(/^"([a-zA-Z0-9_]+)"$/);
  if (literal) return { type: 'literal', value: literal[1] };
  const obj = raw.match(/^\{\s*"?([a-zA-Z0-9_]+)"?\s*:\s*\{([\s\S]*)\}\s*,?\s*\}$/);
  if (obj) {
    const key = obj[1];
    const fields = [];
    const fieldRe = /([a-zA-Z0-9_]+)\s*:/g;
    let m;
    while ((m = fieldRe.exec(obj[2]))) fields.push(m[1]);
    return { type: 'object', key, fields };
  }
  return { type: 'unknown', raw };
}

function extractTypeAliasBody(sourceText, typeName) {
  const re = new RegExp(`export type ${typeName} = ([\\s\\S]+?);\\s*(?:\\n|$)`);
  const m = sourceText.match(re);
  if (!m) throw new Error(`generate-codex-approval-fixtures: no \`export type ${typeName} = ...;\` found`);
  return m[1];
}

function parseUnion(sourceText, typeName) {
  const body = extractTypeAliasBody(sourceText, typeName);
  return splitTopLevelUnion(body).map(parseVariant);
}

// PermissionsRequestApprovalResponse.ts is a single flat object literal, not a union —
// its top-level fields aren't nested inside inline object literals (the referenced
// types are plain identifiers), so a depth-0 `field:`/`field?:` scan is sufficient.
function parseFlatObjectFields(sourceText, typeName) {
  const body = extractTypeAliasBody(sourceText, typeName);
  const fields = [];
  const fieldRe = /(\w+)(\?)?\s*:/g;
  let m;
  while ((m = fieldRe.exec(body))) fields.push({ name: m[1], optional: !!m[2] });
  return fields;
}

// --- generation -------------------------------------------------------------------

function gitSha(root) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
}

function main() {
  const argRoot = process.argv.includes('--codex-root')
    ? process.argv[process.argv.indexOf('--codex-root') + 1]
    : null;
  const codexRoot = path.resolve(argRoot || DEFAULT_CODEX_ROOT);
  if (!fs.existsSync(codexRoot)) {
    throw new Error(`generate-codex-approval-fixtures: codex root not found: ${codexRoot}`);
  }
  const sourceCommit = gitSha(codexRoot);
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const generatedAt = new Date().toISOString();
  const manifest = { sourceRepo: codexRoot, sourceCommit, generatedAt, generatorScript: 'bin/generate-codex-approval-fixtures.js', fixtures: [] };

  for (const target of TARGETS) {
    const sourceFile = path.join(SCHEMA_REL, target.file);
    const absSource = path.join(codexRoot, sourceFile);
    const sourceText = fs.readFileSync(absSource, 'utf8');
    const parsed = target.kind === 'union'
      ? { kind: 'union', variants: parseUnion(sourceText, target.typeName) }
      : { kind: 'flatObject', fields: parseFlatObjectFields(sourceText, target.typeName) };

    const fixture = {
      sourceRepo: codexRoot,
      sourceFile,
      sourceCommit,
      generatedAt,
      typeName: target.typeName,
      sourceText, // verbatim copy of the generated .ts file — never hand-typed
      parsed,
    };
    const outName = `${target.typeName}.json`;
    fs.writeFileSync(path.join(OUT_DIR, outName), `${JSON.stringify(fixture, null, 2)}\n`);
    manifest.fixtures.push({ typeName: target.typeName, file: outName, sourceFile });
    console.log(`wrote ${path.join('tests/fixtures/codex-app-server-0.150.1', outName)} (${target.typeName}, ${sourceFile}@${sourceCommit.slice(0, 12)})`);
  }

  fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`wrote ${path.join('tests/fixtures/codex-app-server-0.150.1', 'manifest.json')}`);
}

if (require.main === module) main();

module.exports = { splitTopLevelUnion, parseVariant, parseUnion, parseFlatObjectFields, extractTypeAliasBody };
