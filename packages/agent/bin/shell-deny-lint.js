#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const DEFAULT_FILES = [
  path.join(root, 'tools', 'local-tools.js'),
  path.join(root, 'coding', 'permission-service.js'),
  path.join(root, 'tools', 'shell-analyzer.js'),
  path.join(root, 'tools', 'permission-rules.js'),
];

// Forbidden shapes:
// - the bare `!analysis.allowed` denial (pre-existing ceiling).
// - a bare `analysis.denied` throw/return with NO structured-denial handling in
//   between (the pre-WP-2 shape — see tests/shell-deny-lint.test.js).
//   A regression here means a destructive/floor shell command would throw a bare
//   Error instead of raising the MEMDA_SHELL_DESTRUCTIVE_ASK / MEMDA_SHELL_FORBIDDEN
//   structured envelope. The window is deliberately tight (0-1 intervening lines) so
//   this does NOT match the current post-WP-2 code, which always has several lines of
//   structured-denial handling (destructiveAskEnabled()/structuredForbidden/...)
//   between `analysis.denied` and any legacy bare fallback.
const forbidden = [
  /!analysis\.allowed[^\n]*throw new Error\(analysis\.reason\)/,
  /!analysis\.allowed[^\n]*return \{ ok: false, error: analysis\.reason \}/,
  /analysis\.denied\)\s*\{\n(?:[^\n]*\n){0,1}[^\n]*throw new Error\(analysis\.reason\)/,
  /analysis\.denied\)\s*\{\n(?:[^\n]*\n){0,1}[^\n]*return \{ ok: false, error: analysis\.reason \}/,
  /if \(analysis\.denied\) \{[^\n]*throw new Error\(analysis\.reason\)/,
  /if \(analysis\.denied\) throw new Error\(analysis\.reason\)/,
  /if \(analysis\.denied\) return \{ ok: false, error: analysis\.reason \}/,
];

function lintShellDenyFiles(files = DEFAULT_FILES) {
  const failures = [];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const pattern of forbidden) {
      if (pattern.test(source)) failures.push(`${path.relative(root, file)} matches ${pattern}`);
    }
    if (path.basename(file) === 'shell-analyzer.js') {
      const lines = source.split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        if (!/denied\s*(?:=|:)\s*true/.test(lines[index])) continue;
        const authorityWindow = lines.slice(Math.max(0, index - 2), index + 1).join('\n');
        if (!/verdict-authority:\s*(?:floor|legacy-flag-off)/.test(authorityWindow)) {
          failures.push(`${path.relative(root, file)}:${index + 1} violates verdict authority: denied=true lacks a floor/legacy annotation`);
        }
      }
      if (/function analyzePowerShellCommand\s*\(/.test(source)
          && !/verdict-authority:\s*deprecated-compat\s*\*\/\s*function analyzePowerShellCommand\s*\(/.test(source)) {
        failures.push(`${path.relative(root, file)} has an unmarked compatibility verdict implementation: analyzePowerShellCommand`);
      }
    }
    if (path.basename(file) === 'permission-rules.js'
        && /class PermissionManager\s*\{/.test(source)
        && !/verdict-authority:\s*deprecated-compat\s*\*\/\s*class PermissionManager\s*\{/.test(source)) {
      failures.push(`${path.relative(root, file)} has an unmarked compatibility verdict implementation: PermissionManager`);
    }
  }
  return failures;
}

if (require.main === module) {
  const failures = lintShellDenyFiles();
  if (failures.length) {
    console.error(`Bare shell-policy denial ceiling exceeded (${failures.length}):\n${failures.join('\n')}`);
    process.exit(1);
  }
  console.log('Bare shell-policy denial ceiling: 0');
}

module.exports = { lintShellDenyFiles, forbidden, DEFAULT_FILES };
