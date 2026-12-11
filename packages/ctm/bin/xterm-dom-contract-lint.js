#!/usr/bin/env node
'use strict';

// xterm-dom-contract-lint.js — enforces the xterm 6 DOM scroll contract: the
// retired `.xterm-viewport` overflow-scrolling div is no longer the scroll
// authority (that's `.xterm-scrollable-element` now, from VS Code's
// ScrollableElement).
// `.xterm-viewport` still exists in the DOM but never scrolls
// (scrollHeight === clientHeight, scrollTop stays 0), so any reference to it
// in our own code is dead weight or, worse, a silent no-op. The sole exception
// is the exact CSS-only presentation rule which paints a fractional terminal
// row remainder with the active terminal theme. This lint scans
// public/**/*.{js,html,css} (excluding vendor) for the literal string
// 'xterm-viewport' and fails every other occurrence so scrolling cannot come
// back by accident.

const fs = require('node:fs');
const path = require('node:path');

const TARGET_STRING = 'xterm-viewport';
const ALLOWED_PRESENTATION_RULE = '.term-container .xterm-viewport { background: var(--terminal-bg); }';
const SCAN_EXTENSIONS = new Set(['.js', '.html', '.css']);
const EXCLUDED_DIR_SEGMENTS = new Set(['vendor']);

function collectFiles(dir, files) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    if (EXCLUDED_DIR_SEGMENTS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, files);
    } else if (entry.isFile() && SCAN_EXTENSIONS.has(path.extname(entry.name))) {
      files.push(full);
    }
  }
  return files;
}

function lint({ projectRoot, publicDir }) {
  const scanRoot = path.resolve(projectRoot, publicDir || 'public');
  const files = collectFiles(scanRoot, []);
  const violations = [];

  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const lines = source.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const isAllowedPresentationRule = path.extname(file) === '.css'
        && lines[i].trim() === ALLOWED_PRESENTATION_RULE;
      if (lines[i].includes(TARGET_STRING) && !isAllowedPresentationRule) {
        violations.push({
          file: path.relative(projectRoot, file).replace(/\\/g, '/'),
          line: i + 1,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    fileCount: files.length,
  };
}

if (require.main === module) {
  const projectRoot = process.cwd();
  const result = lint({ projectRoot, publicDir: 'public' });
  if (result.ok) {
    console.log(`xterm-dom-contract lint passed (${result.fileCount} file(s) checked)`);
  } else {
    console.error('xterm-dom-contract lint failed:');
    for (const v of result.violations) {
      console.error(`  ${v.file}:${v.line}`);
    }
    process.exitCode = 1;
  }
}

module.exports = { lint, collectFiles };
