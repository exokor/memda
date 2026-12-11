#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(process.env.CTM_MAIN_THREAD_CONTRACT_ROOT || path.join(__dirname, '..'));
const LEDGER_PATH = path.join(ROOT, 'docs', 'main-thread-runtime-exemptions.json');
// These functions execute on the server event loop after readiness. Keep worker-owned provider
// history helpers out of this list: their synchronous implementation is permitted only in the
// worker that owns the call.
const HOT_ZONES = [
  {
    file: 'server.js',
    functions: [
      'handleCreatePrepared',
      'handleCreate',
      '_createDeferredRestoreSession',
      '_scheduleDeferredRestoreStart',
      '_maybeAutoStartDeferredRestore',
      '_startDeferredRestoreSession',
      '_activateDeferredSession',
      'handleInput',
      '_handleInputPrepared',
      '_sessionOwnerDecision',
      '_sessionOwnershipProjection',
      '_refreshSessionOwnershipProjection',
    ],
  },
];

// These helpers may synchronously inspect Codex provider state or recursively walk rollout
// roots. They may run in the read-pool worker, but never from an interactive server path.
const RECURSIVE_PROVIDER_HISTORY_CALLS = [
  'findCodexSessionFiles',
  'findCodexSessionFilesByFilename',
  'findCodexThreadFromRolloutsForSession',
  'findCodexThreadForSession',
  'findCodexThreadForCtmSession',
  'getCodexThreadResumeCwdInfo',
];

const CAPABILITIES = [
  {
    name: 'sync-filesystem',
    pattern: /\b(?:[A-Za-z_$][\w$]*\.)?(?:readFileSync|writeFileSync|appendFileSync|readdirSync|statSync|lstatSync|realpathSync|existsSync|accessSync|copyFileSync|mkdirSync|rmSync|unlinkSync|renameSync)\s*\(/g,
  },
  {
    name: 'sync-process',
    pattern: /\b(?:execSync|execFileSync|spawnSync)\s*\(/g,
  },
  {
    name: 'sync-sqlite',
    pattern: /\b(?:db|database|handle)\.(?:prepare|exec|transaction|get|all|run)\s*\(|\bdbModule\.(?:(?:get(?!DbPath\s*\()|find|list|read|query|resolve)[A-Z][A-Za-z0-9_]*|getRuntime[A-Za-z0-9_]*)\s*\(/g,
  },
  {
    name: 'heavy-import',
    preserveStrings: true,
    pattern: /\b(?:require|import)\s*\(\s*['"](?:better-sqlite3|\.\/+(?:jsonl-conversation-parser|cursor-conversation-store|transcript-store))['"]\s*\)/g,
  },
];

function maskCommentsAndStrings(source, preserveStrings = false) {
  const chars = source.split('');
  let state = 'code';
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === 'line') {
      if (ch === '\n') state = 'code'; else chars[i] = ' ';
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { chars[i] = ' '; chars[i + 1] = ' '; i += 1; state = 'code'; }
      else if (ch !== '\n') chars[i] = ' ';
      continue;
    }
    if (state !== 'code') {
      if (ch === '\n') { if (state !== 'template') state = 'code'; escaped = false; continue; }
      if (!preserveStrings) chars[i] = ' ';
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) state = 'code';
      continue;
    }
    if (ch === '/' && next === '/') { chars[i] = ' '; chars[i + 1] = ' '; i += 1; state = 'line'; }
    else if (ch === '/' && next === '*') { chars[i] = ' '; chars[i + 1] = ' '; i += 1; state = 'block'; }
    else if (ch === "'") { if (!preserveStrings) chars[i] = ' '; state = 'single'; }
    else if (ch === '"') { if (!preserveStrings) chars[i] = ' '; state = 'double'; }
    else if (ch === '`') { if (!preserveStrings) chars[i] = ' '; state = 'template'; }
  }
  return chars.join('');
}

function lineAt(source, offset) {
  return source.slice(0, offset).split('\n').length;
}

function functionRange(source, name) {
  const declaration = new RegExp(`\\b(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  if (!declaration) return null;
  const openParen = declaration.index + declaration[0].length - 1;
  let parameterDepth = 0;
  let closeParen = -1;
  for (let index = openParen; index < source.length; index += 1) {
    if (source[index] === '(') parameterDepth += 1;
    else if (source[index] === ')') {
      parameterDepth -= 1;
      if (parameterDepth === 0) { closeParen = index; break; }
    }
  }
  if (closeParen < 0) return null;
  const open = source.indexOf('{', closeParen + 1);
  if (open < 0) return null;
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return { start: declaration.index, end: index + 1 };
    }
  }
  return null;
}

function readLedger() {
  try {
    const parsed = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
    return Array.isArray(parsed.exemptions) ? parsed.exemptions : [];
  } catch (error) {
    return { error: `cannot read ${path.relative(ROOT, LEDGER_PATH)}: ${error.message}` };
  }
}

function validateLedger(entries) {
  const errors = [];
  if (entries.length) errors.push('runtime exemptions are prohibited; move the work off-thread instead');
  return errors;
}

function findingsForZone(file, functionName, source, maskedSource = maskCommentsAndStrings(source), importSource = maskCommentsAndStrings(source, true)) {
  const code = maskedSource;
  const range = functionRange(code, functionName);
  if (!range) return [];
  const body = code.slice(range.start, range.end);
  const importBody = importSource.slice(range.start, range.end);
  const results = [];
  for (const capability of CAPABILITIES) {
    capability.pattern.lastIndex = 0;
    let match;
    const candidate = capability.preserveStrings ? importBody : body;
    while ((match = capability.pattern.exec(candidate))) {
      results.push({
        file,
        function: functionName,
        capability: capability.name,
        token: match[0].replace(/\s+/g, ' ').trim(),
        line: lineAt(source, range.start + match.index),
      });
    }
  }
  for (const helperName of RECURSIVE_PROVIDER_HISTORY_CALLS) {
    const pattern = new RegExp(`\\b${helperName}\\s*\\(`, 'g');
    let match;
    while ((match = pattern.exec(body))) {
      results.push({
        file,
        function: functionName,
        capability: 'recursive-provider-history',
        token: `${helperName}(`,
        line: lineAt(source, range.start + match.index),
      });
    }
  }
  return results;
}

function scan() {
  const findings = [];
  const errors = [];
  for (const zone of HOT_ZONES) {
    const absolute = path.join(ROOT, zone.file);
    if (!fs.existsSync(absolute)) {
      errors.push(`missing required hot-zone source ${zone.file}`);
      continue;
    }
    const source = fs.readFileSync(absolute, 'utf8');
    const maskedSource = maskCommentsAndStrings(source);
    const importSource = maskCommentsAndStrings(source, true);
    for (const functionName of zone.functions) {
      if (!functionRange(maskedSource, functionName)) {
        errors.push(`${zone.file}: missing required hot-zone function ${functionName}`);
        continue;
      }
      findings.push(...findingsForZone(zone.file, functionName, source, maskedSource, importSource));
    }
  }
  return { findings, errors };
}

function main() {
  const ledger = readLedger();
  if (!Array.isArray(ledger)) {
    console.error(`[main-thread-contract] failed\n  - ${ledger.error}`);
    process.exitCode = 1;
    return;
  }
  const errors = validateLedger(ledger);
  const scanResult = scan();
  errors.push(...scanResult.errors);
  const { findings } = scanResult;
  if (errors.length || findings.length) {
    console.error('[main-thread-contract] failed');
    for (const error of errors) console.error(`  - ledger ${error}`);
    for (const finding of findings) {
      console.error(`  - ${finding.file}:${finding.line} ${finding.function} ${finding.capability} ${finding.token}`);
    }
    if (findings.length) console.error('  - Move the work to an owning worker or use an immutable snapshot; main-thread exemptions are prohibited.');
    process.exitCode = 1;
    return;
  }
  console.log(`[main-thread-contract] ok (${HOT_ZONES.length} hot-zone groups, zero runtime exemptions)`);
}

if (require.main === module) main();

module.exports = {
  CAPABILITIES,
  HOT_ZONES,
  RECURSIVE_PROVIDER_HISTORY_CALLS,
  findingsForZone,
  functionRange,
  maskCommentsAndStrings,
  scan,
  validateLedger,
};
