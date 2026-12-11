#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readDashboardClientSource } = require('./dashboard-client-source');

const root = path.join(__dirname, '..');
const ALLOWED_IN_FLOW = new Set([
  'session-toolbar',
  'xterm',
  'conv-view',
  'web-view',
]);

function cssBodiesForClass(source, className) {
  const escaped = className.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const selector = new RegExp(`(^|[^a-zA-Z0-9_-])\\.${escaped}(?![a-zA-Z0-9_-])`);
  const bodies = [];
  const rule = /([^{}]+)\{([^{}]*)\}/g;
  let match;
  while ((match = rule.exec(source))) {
    if (selector.test(match[1])) bodies.push(match[2]);
  }
  return bodies;
}

function styleSource(source) {
  const styles = [];
  const tag = /<style(?:\s[^>]*)?>([\s\S]*?)<\/style>/gi;
  let match;
  while ((match = tag.exec(source))) styles.push(match[1]);
  return styles.join('\n');
}

function mountedClasses(source) {
  const out = [];
  const mount = /s\.container\.(?:appendChild|prepend)\(([$\w]+)\)/g;
  let match;
  while ((match = mount.exec(source))) {
    const variable = match[1];
    const prefix = source.slice(0, match.index);
    const assign = new RegExp(`${variable.replace(/[$]/g, '\\$&')}\\.className\\s*=\\s*['\"]([^'\"]+)['\"]`, 'g');
    let assignment;
    let last = null;
    while ((assignment = assign.exec(prefix))) last = assignment;
    if (!last) continue;
    for (const className of last[1].split(/\s+/).filter(Boolean)) {
      out.push({ className, variable, offset: match.index });
    }
  }
  return out;
}

function analyze(source, extraCss = '') {
  const failures = [];
  const cssSource = styleSource(source) + '\n' + extraCss;
  if ((cssSource.match(/\.term-container\b/g) || []).length < 6) {
    failures.push('found fewer than 6 .term-container CSS anchors; container discovery is stale or the class was renamed');
  }
  const mounts = mountedClasses(source);
  if (mounts.length < 6) {
    failures.push(`found ${mounts.length} terminal-container mount classes; expected at least 6 so discovery cannot pass vacuously`);
  }
  for (const mount of mounts) {
    if (ALLOWED_IN_FLOW.has(mount.className)) continue;
    const bodies = cssBodiesForClass(cssSource, mount.className);
    if (!bodies.length) continue;
    const css = bodies.join('\n');
    const overlay = /position\s*:\s*(?:absolute|fixed)\b/.test(css);
    const fixedFlex = /flex\s*:\s*0\s+0\s+(?!0(?:px|rem|em|%|\b))/.test(css);
    const positiveMinHeight = /min-height\s*:\s*(?!0(?:px|rem|em|%|\b))\d/.test(css);
    if (!overlay && (fixedFlex || positiveMinHeight)) {
      failures.push(
        `.${mount.className} is mounted into .term-container with in-flow height; ` +
        'use the absolute overlay precedent documented by the compact banner in public/index.html'
      );
    }
  }
  return { failures, mounts };
}

if (require.main === module) {
  const source = readDashboardClientSource(root);
  // app.css holds the extracted <style> block; the
  // .term-container band CSS now lives there, not in an inline <style> tag.
  const appCssPath = path.join(root, 'public', 'css', 'app.css');
  const extraCss = fs.existsSync(appCssPath) ? fs.readFileSync(appCssPath, 'utf8') : '';
  const result = analyze(source, extraCss);
  if (result.failures.length) {
    console.error('[term-container-band-lint] failed');
    for (const failure of result.failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log(`[term-container-band-lint] ok (${result.mounts.length} derived mount classes)`);
}

module.exports = { analyze, mountedClasses };
