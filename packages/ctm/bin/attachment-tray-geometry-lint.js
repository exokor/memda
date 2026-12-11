#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readDashboardClientSource } = require('./dashboard-client-source');

const DEFAULT_ROOT = path.join(__dirname, '..');

function styleSource(source) {
  const lower = source.toLowerCase();
  const styles = [];
  let cursor = 0;
  while (cursor < source.length) {
    const open = lower.indexOf('<style', cursor);
    if (open < 0) break;
    const contentStart = source.indexOf('>', open + 6);
    if (contentStart < 0) break;
    const close = lower.indexOf('</style', contentStart + 1);
    if (close < 0) break;
    styles.push(source.slice(contentStart + 1, close));
    const closeEnd = source.indexOf('>', close + 7);
    cursor = closeEnd < 0 ? source.length : closeEnd + 1;
  }
  return styles.join('\n');
}

function directCssRules(source, selector, extraCss = '') {
  const rules = [];
  // extraCss is raw CSS (e.g. public/css/app.css) that is NOT wrapped in a
  // <style> tag — styleSource() only extracts inline <style> bodies, so a
  // standalone CSS file must be appended after that extraction, not fed
  // through it.
  const css = styleSource(source) + '\n' + extraCss;
  const stack = [];
  let segmentStart = 0;
  for (let index = 0; index < css.length; index += 1) {
    if (css[index] === '{') {
      stack.push({ selector: css.slice(segmentStart, index).trim(), bodyStart: index + 1 });
      segmentStart = index + 1;
    } else if (css[index] === '}') {
      const block = stack.pop();
      if (block?.selector === selector) rules.push(css.slice(block.bodyStart, index));
      segmentStart = index + 1;
    }
  }
  return rules;
}

function staticDivTree(source) {
  const root = { id: '', classNames: [], children: [], parent: null };
  const stack = [root];
  const lower = source.toLowerCase();
  let cursor = 0;
  while (cursor < source.length) {
    const open = source.indexOf('<', cursor);
    if (open < 0) break;
    if (source.startsWith('<!--', open)) {
      const close = source.indexOf('-->', open + 4);
      cursor = close < 0 ? source.length : close + 3;
      continue;
    }
    const close = source.indexOf('>', open + 1);
    if (close < 0) break;
    const tag = source.slice(open, close + 1);
    const lowerTag = lower.slice(open, close + 1);
    const raw = /^<(script|style)\b/.exec(lowerTag)?.[1];
    if (raw) {
      const rawClose = lower.indexOf(`</${raw}`, close + 1);
      if (rawClose < 0) break;
      const rawCloseEnd = source.indexOf('>', rawClose + raw.length + 2);
      cursor = rawCloseEnd < 0 ? source.length : rawCloseEnd + 1;
      continue;
    }
    cursor = close + 1;
    if (/^<\/div\b/i.test(tag)) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    if (!/^<div\b/i.test(tag)) continue;
    const id = /\bid\s*=\s*(["'])(.*?)\1/i.exec(tag)?.[2] || '';
    const className = /\bclass\s*=\s*(["'])(.*?)\1/i.exec(tag)?.[2] || '';
    const node = {
      id,
      classNames: className.split(/\s+/).filter(Boolean),
      children: [],
      parent: stack[stack.length - 1],
    };
    node.parent.children.push(node);
    stack.push(node);
  }
  return root;
}

function findById(root, id, found = []) {
  if (root.id === id) found.push(root);
  for (const child of root.children) findById(child, id, found);
  return found;
}

function functionBody(source, name) {
  const anchor = `function ${name}(`;
  const start = source.indexOf(anchor);
  if (start < 0) return '';
  const open = source.indexOf('{', start + anchor.length);
  if (open < 0) return '';
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    if (char === '}' && --depth === 0) return source.slice(open + 1, index);
  }
  return '';
}

function runtimeTrayStyleWrites(source) {
  const aliases = new Set();
  const aliasPattern = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*document\.(?:getElementById\(\s*['"]session-attachment-tray['"]\s*\)|querySelector\(\s*['"]#session-attachment-tray['"]\s*\))/g;
  let match;
  while ((match = aliasPattern.exec(source))) aliases.add(match[1]);
  const failures = [];
  for (const alias of aliases) {
    const escaped = alias.replace(/[$]/g, '\\$&');
    const direct = new RegExp(`\\b${escaped}\\.style\\.(?:height|display|flexBasis)\\s*=`);
    const property = new RegExp(`\\b${escaped}\\.style\\.setProperty\\(\\s*['"](?:height|display|flex-basis)['"]`);
    if (direct.test(source) || property.test(source)) failures.push(alias);
  }
  return failures;
}

function analyze(input) {
  const html = String(input?.html || '');
  const clientSource = String(input?.clientSource || html);
  // Moved index.html's <style> block to public/css/app.css; CSS-only
  // checks (direct rule lookup, custom-property presence) must also see that
  // file's content, while HTML-structure checks stay scoped to `html` alone.
  const css = String(input?.css || '');
  const cssSource = html + '\n' + css; // used only for the plain-text --var regex below
  const classifier = String(input?.classifier || '');
  const failures = [];
  const fail = (code, detail) => failures.push(`${code}: ${detail}`);

  if (!html) fail('TRAY-0', 'public/index.html is empty or unreadable');
  if ((html.match(/terminal-attachment-strip/g) || []).length) {
    fail('TRAY-1', 'legacy terminal-attachment-strip must have zero occurrences');
  }

  const tree = staticDivTree(html);
  const trays = findById(tree, 'session-attachment-tray');
  const areas = findById(tree, 'terminal-area');
  if (trays.length !== 1 || areas.length !== 1) {
    fail('TRAY-2', `expected one static tray and one terminal-area; found ${trays.length}/${areas.length}`);
  } else {
    const tray = trays[0];
    const area = areas[0];
    const siblings = tray.parent?.children || [];
    const trayIndex = siblings.indexOf(tray);
    if (tray.parent !== area.parent || siblings[trayIndex - 1] !== area) {
      fail('TRAY-2', 'static tray must be the immediate sibling after terminal-area');
    }
    if (findById(tray, 'tray-provider-slot').length !== 1 || findById(tray, 'tray-chip-region').length !== 1) {
      fail('TRAY-2', 'static tray must contain provider and chip slots');
    }
    for (let ancestor = tray.parent; ancestor; ancestor = ancestor.parent) {
      if (ancestor.classNames.includes('term-container')) {
        fail('TRAY-2', 'tray must not be nested inside a terminal container');
        break;
      }
    }
  }

  const trayRules = directCssRules(html, '#session-attachment-tray', css);
  if (trayRules.length !== 1) {
    fail('TRAY-3', `expected one direct tray CSS rule; found ${trayRules.length}`);
  } else {
    const css = trayRules[0];
    if (!/\bflex\s*:\s*0\s+0\s+auto\b/.test(css)) fail('TRAY-3', 'tray flex basis must be constant');
    if (!/\bheight\s*:\s*var\(\s*--session-tray-height\s*,\s*26px\s*\)/.test(css)) {
      fail('TRAY-3', 'tray height must use var(--session-tray-height, 26px)');
    }
    if (!/\boverflow\s*:\s*hidden\b/.test(css)) fail('TRAY-3', 'tray overflow must be hidden');
    if (/\b(?:min-height|max-height|display)\s*:/.test(css) && /\bdisplay\s*:\s*none\b/.test(css)) {
      fail('TRAY-3', 'tray CSS must never conditionally hide the band');
    }
  }
  if (!/--session-tray-height\s*:\s*26px\s*;/.test(cssSource)) fail('TRAY-3', '26px tray variable is missing');

  const writes = runtimeTrayStyleWrites(clientSource);
  if (writes.length) fail('TRAY-4', `runtime tray geometry writes found through: ${writes.join(', ')}`);

  for (const name of ['_terminalInputSubmitsComposer', '_terminalInputEndsDraft']) {
    const body = functionBody(clientSource, name);
    if (!body) fail('TRAY-5', `${name} anchor is missing`);
    else if (!/TerminalPasteClassify\.containsSubmitNewline\s*\(/.test(body)) {
      fail('TRAY-5', `${name} must delegate newline truth to TerminalPasteClassify`);
    }
  }
  if (!/BRACKETED_PASTE_RE\s*=\s*\/\\x1b\\\[200~/.test(classifier)) {
    fail('TRAY-6', 'classifier bracketed-paste opening marker is missing');
  }
  if (!/\\x1b\\\[201~\|\$/.test(classifier)) {
    fail('TRAY-6', 'classifier must consume a closing marker or an unterminated paste to EOF');
  }
  if ((clientSource.match(/provider_token_absent/g) || []).length) {
    fail('TRAY-7', 'provider_token_absent must have zero occurrences');
  }

  return { failures, trayCount: trays.length, areaCount: areas.length };
}

function readOrEmpty(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

if (require.main === module) {
  const rootFlag = process.argv.indexOf('--root');
  const root = rootFlag >= 0 && process.argv[rootFlag + 1]
    ? path.resolve(process.argv[rootFlag + 1])
    : DEFAULT_ROOT;
  const result = analyze({
    html: readOrEmpty(path.join(root, 'public', 'index.html')),
    clientSource: readDashboardClientSource(root),
    css: readOrEmpty(path.join(root, 'public', 'css', 'app.css')),
    classifier: readOrEmpty(path.join(root, 'public', 'js', 'terminal-paste-classify.js')),
  });
  if (result.failures.length) {
    console.error('[attachment-tray-geometry-lint] failed');
    for (const failure of result.failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log('[attachment-tray-geometry-lint] ok');
}

module.exports = { analyze, staticDivTree, runtimeTrayStyleWrites };
