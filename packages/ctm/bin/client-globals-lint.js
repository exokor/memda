#!/usr/bin/env node
'use strict';

// client-globals-lint.js — enforces the global-symbol contract for the incremental
// extraction of public/index.html's inline script into public/js/core/*.js modules.
//
// Each core module declares a header comment:
//   //@provides: fnA, fnB
//   //@needs: fnC, fnD
//
// index.html's inline <script> (the one WITHOUT a src attribute — currently
// the large legacy blob) is treated as the IMPLICIT provider of every global
// not otherwise declared by a core file's @provides. As core/*.js files are
// extracted, symbols move from "implicit" to "explicit" providers.
//
// Rules enforced:
//  1. duplicate @provides across core files -> fail
//  2. @needs with no provider anywhere (core @provides OR `function NAME(` in
//     the inline script) -> fail
//  3. a file's own @provides for NAME must be actually declared in that file
//     as `function NAME(`, `window.NAME =`, or top-level `const/let/var NAME`
//     -> fail otherwise ("false provide")
//  4. hoist-safety: if some OTHER core file @needs NAME, and NAME is defined
//     in index.html's inline script as `const NAME = (` / `let NAME = (`
//     (i.e. NOT `function NAME(`), that fails — const/let function
//     expressions are not hoisted, so a module loaded before the inline
//     script executes cannot safely call them at module-eval time.

const fs = require('node:fs');
const path = require('node:path');
const { readFrontendSource } = require('./frontend-source');

function readHeaderDirectives(source) {
  const needs = new Set();
  const provides = new Set();
  const directivePattern = /^\s*\/\/\s*@(needs|provides):\s*(.*)$/gm;
  let match;
  while ((match = directivePattern.exec(source))) {
    const [, kind, rawList] = match;
    const names = rawList.split(',').map(s => s.trim()).filter(Boolean);
    const target = kind === 'needs' ? needs : provides;
    for (const name of names) target.add(name);
  }
  return { needs: [...needs], provides: [...provides] };
}

function declaresTopLevel(source, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`\\bfunction\\s+${escaped}\\s*\\(`),
    new RegExp(`\\bwindow\\.${escaped}\\s*=`),
    new RegExp(`^\\s*(?:const|let|var)\\s+${escaped}\\b`, 'm'),
  ];
  return patterns.some(re => re.test(source));
}

function isFunctionDeclared(source, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\bfunction\\s+${escaped}\\s*\\(`).test(source);
}

function isConstOrLetFunctionExpression(source, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*(?:const|let)\\s+${escaped}\\s*=\\s*\\(`, 'm').test(source);
}

// Picks the inline <script> without a src attribute that has the most
// content — this is index.html's legacy app-logic blob, as opposed to tiny
// inline snippets (theme bootstraps, etc).
function extractMainInlineScript(html) {
  const scriptPattern = /<script(\s[^>]*)?>([\s\S]*?)<\/script>/g;
  let match;
  let best = '';
  while ((match = scriptPattern.exec(html))) {
    const attrs = match[1] || '';
    if (/\bsrc\s*=/.test(attrs)) continue;
    const body = match[2] || '';
    if (body.length > best.length) best = body;
  }
  return best;
}

function collectCoreFiles(projectRoot, coreDir) {
  const dir = path.resolve(projectRoot, coreDir);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.js'))
    .map(entry => path.join(dir, entry.name))
    .sort();
}

function lint({ projectRoot, configPath }) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const coreFiles = collectCoreFiles(projectRoot, config.coreDir);
  const indexHtmlPath = path.resolve(projectRoot, config.indexHtml);
  const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
  const inlineScript = extractMainInlineScript(indexHtml);

  const files = coreFiles.map(file => {
    // Read the LOGICAL source, not the raw bytes: a core file split in classic mode (e.g.
    // grant-card.js) is a 3-line `@split-classic-entry` descriptor whose @provides/@needs live on its
    // parts. readFrontendSource assembles those parts back; an ordinary file reads as its own text.
    const source = readFrontendSource(file);
    const { needs, provides } = readHeaderDirectives(source);
    return { file, relative: path.relative(projectRoot, file).replace(/\\/g, '/'), source, needs, provides };
  });

  const errors = [];

  // Rule 1: duplicate @provides across core files.
  const provideOwners = new Map(); // name -> [relative paths]
  for (const f of files) {
    for (const name of f.provides) {
      if (!provideOwners.has(name)) provideOwners.set(name, []);
      provideOwners.get(name).push(f.relative);
    }
  }
  for (const [name, owners] of provideOwners) {
    if (owners.length > 1) {
      errors.push(`duplicate @provides '${name}' declared in: ${owners.join(', ')}`);
    }
  }

  // Rule 3: a file's own @provides must be actually declared in that file.
  for (const f of files) {
    for (const name of f.provides) {
      if (!declaresTopLevel(f.source, name)) {
        errors.push(`${f.relative}: @provides '${name}' but does not declare 'function ${name}(', 'window.${name} =', or top-level const/let/var '${name}'`);
      }
    }
  }

  // Rule 2 + Rule 4: resolve each @needs against providers.
  for (const f of files) {
    for (const name of f.needs) {
      const coreProviders = (provideOwners.get(name) || []).filter(owner => owner !== f.relative);
      const providedByCore = coreProviders.length > 0;
      const providedByInlineFunction = isFunctionDeclared(inlineScript, name);
      const providedByInlineConstLet = isConstOrLetFunctionExpression(inlineScript, name);

      if (!providedByCore && !providedByInlineFunction && !providedByInlineConstLet) {
        errors.push(`${f.relative}: @needs '${name}' has no provider (no core @provides, and not declared as 'function ${name}(' in index.html's inline script)`);
        continue;
      }

      // Hoist-safety: only meaningful when the inline script is the source —
      // if a core file provides it, that file's own top-level declaration is
      // already order-independent at module scope for our purposes.
      if (!providedByCore && !providedByInlineFunction && providedByInlineConstLet) {
        errors.push(`${f.relative}: @needs '${name}' resolves to a const/let function expression in index.html ('const ${name} = (' / 'let ${name} = ('), not a hoisted 'function ${name}(' declaration — this is only safe to call at CALL TIME (after the inline script has executed), never at module-evaluation time`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    fileCount: files.length,
  };
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

if (require.main === module) {
  const projectRoot = process.cwd();
  const configPath = path.resolve(projectRoot, option(process.argv.slice(2), '--config') || 'lint/client-globals.config.json');
  const result = lint({ projectRoot, configPath });
  if (result.ok) {
    console.log(`client-globals lint passed (${result.fileCount} core file(s) checked)`);
  } else {
    console.error(`client-globals lint failed:\n${result.errors.map(e => `  - ${e}`).join('\n')}`);
    process.exitCode = 1;
  }
}

module.exports = {
  lint,
  readHeaderDirectives,
  declaresTopLevel,
  isFunctionDeclared,
  isConstOrLetFunctionExpression,
  extractMainInlineScript,
  collectCoreFiles,
};
