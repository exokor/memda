#!/usr/bin/env node
'use strict';

// Regenerates THIRD_PARTY_NOTICES.md at the repository root.
//
// The open-source export redistributes third-party code in two ways:
//   1. Vendored browser assets committed under packages/ctm/public/{js,css}/vendor/ and the
//      local patch artifacts under packages/ctm/vendor/ (see the provenance sidecars there).
//   2. Production npm dependencies, installed by `npm ci` from package-lock.json.
//
// This script derives both lists from what is on disk so the notices can never drift from the
// tree: the vendored section is keyed off the *.json provenance sidecars, the npm section off the
// non-dev lockfile entries, and every non-MIT license is embedded in full (deduplicated by text).
//
// Usage:
//   node tools/third-party-notices.js           # write THIRD_PARTY_NOTICES.md
//   node tools/third-party-notices.js --check    # exit 1 if the file is stale (for CI)
//
// Deterministic: output depends only on committed files and installed package metadata.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'THIRD_PARTY_NOTICES.md');
const CHECK = process.argv.includes('--check');

const JS_VENDOR = path.join(ROOT, 'packages', 'ctm', 'public', 'js', 'vendor');
const PATCH_VENDOR = path.join(ROOT, 'packages', 'ctm', 'vendor');

// Provenance sidecars whose file name does not carry the npm package name.
const VENDOR_NAME_FALLBACK = { 'xterm-6.0.0-ctm.json': 'xterm' };
// SPDX identifiers for the vendored components (sidecars record hashes, not licenses).
const VENDOR_LICENSE = {
  xterm: 'MIT',
  '@xterm/addon-fit': 'MIT',
  '@xterm/addon-search': 'MIT',
  '@xterm/addon-webgl': 'MIT',
  dompurify: 'Apache-2.0 OR MPL-2.0',
  '@highlightjs/cdn-assets': 'BSD-3-Clause',
  html2canvas: 'MIT',
  marked: 'MIT',
};

// Verbatim MIT license text for OpenClaw, whose scheduler and gateway boot code parts of
// Memda adapt (see the "Ported source attributions" section below).
const OPENCLAW_MIT_TEXT = `MIT License

Copyright (c) 2026 OpenClaw Foundation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function isMitLike(spdx) {
  return /^MIT/i.test(String(spdx || ''));
}

/** The LICENSE/COPYING file first in a directory, or null. */
function licenseFileIn(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const match = names.filter((n) => /^(LICEN[CS]E|COPYING)(\.|$)/i.test(n)).sort();
  return match.length ? path.join(dir, match[0]) : null;
}

/**
 * The license/copyright files that belong to one vendored component, absolute paths.
 * Prefers the sidecar's own `files` map; falls back to the `<name>-<version>.LICENSE*`
 * siblings (the phone-side DOMPurify sidecar is hash-only and has no `files` map).
 */
function sidecarLicenseFiles(sidecarName, sidecar) {
  const fromFiles = Object.keys(sidecar.files || {})
    .filter((target) => /LICEN[CS]E|COPYING/i.test(target))
    .map((target) => path.join(ROOT, target.startsWith('public/') ? path.join('packages', 'ctm', target) : target));
  const prefix = `${sidecarName.slice(0, -'.json'.length)}.`;
  const sibling = fs.readdirSync(JS_VENDOR)
    .filter((n) => n.startsWith(prefix) && /LICEN[CS]E|COPYING/i.test(n))
    .map((n) => path.join(JS_VENDOR, n));
  return [...new Set([...fromFiles, ...sibling])].sort();
}

/** Vendored browser assets, derived from the provenance sidecars in public/js/vendor. */
function vendoredAssets() {
  return fs.readdirSync(JS_VENDOR)
    .filter((n) => n.endsWith('.json'))
    .sort()
    .map((name) => {
      const sidecar = readJson(path.join(JS_VENDOR, name));
      const pkg = sidecar.package || VENDOR_NAME_FALLBACK[name];
      if (!pkg) throw new Error(`${name}: no "package" field and no name fallback`);
      if (!VENDOR_LICENSE[pkg]) throw new Error(`${name}: no SPDX license recorded for ${pkg}`);
      return {
        name: pkg,
        version: sidecar.version,
        license: VENDOR_LICENSE[pkg],
        source: sidecar.source || `https://www.npmjs.com/package/${pkg}/v/${sidecar.version}`,
        note: sidecar.note,
        licenseFiles: sidecarLicenseFiles(name, sidecar),
      };
    });
}

/** Production npm dependencies: every non-dev, non-workspace lockfile entry. */
function productionDeps() {
  const lock = readJson(path.join(ROOT, 'package-lock.json'));
  const deps = [];
  for (const [location, row] of Object.entries(lock.packages || {})) {
    if (location === '' || row.dev) continue;
    const rel = location.replace(/^.*node_modules\//, '');
    if (rel.startsWith('@memda/') || rel === 'create-memda') continue; // this repository's own workspaces
    deps.push({
      name: rel,
      version: row.version,
      license: row.license || 'UNKNOWN',
      location,
      resolved: row.resolved,
    });
  }
  deps.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  return deps;
}

/**
 * The license text for one installed dependency: the file a `SEE LICENSE IN <file>` pointer
 * names, else a LICENSE/COPYING file, else null (the tarball does not ship one).
 */
function depLicenseText(dep) {
  const dir = path.join(ROOT, dep.location);
  const pointer = /^SEE LICENSE IN (.+)$/i.exec(dep.license || '');
  // Only a LICENSE/COPYING file is embedded; a README pointer stays a pointer (its license is a
  // section inside prose, which is not the license text).
  if (pointer && /^(LICEN[CS]E|COPYING)/i.test(pointer[1])) {
    const file = path.join(dir, pointer[1]);
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trimEnd();
  }
  const file = licenseFileIn(dir);
  return file ? fs.readFileSync(file, 'utf8').trimEnd() : null;
}

/**
 * Unique, full license texts for the non-MIT production dependencies, deduplicated by text.
 * A dependency whose tarball ships no license file is grouped by its declared license id with a
 * registry pointer instead of a text block.
 */
function nonMitLicenseTexts(deps) {
  const byKey = new Map();
  for (const dep of deps) {
    if (isMitLike(dep.license)) continue;
    const text = depLicenseText(dep);
    const entry = text === null
      ? (byKey.get(`pointer:${dep.license}`) || { id: dep.license, text: null, packages: [] })
      : (byKey.get(sha256(text)) || { id: dep.license, text, packages: [] });
    entry.packages.push(`${dep.name}@${dep.version}`);
    byKey.set(text === null ? `pointer:${dep.license}` : sha256(text), entry);
  }
  return [...byKey.values()].sort((a, b) => a.packages[0].localeCompare(b.packages[0]));
}

function patchArtifacts() {
  const notice = path.join(PATCH_VENDOR, 'proxy-patches', 'NOTICE-memda.md');
  const tarballs = fs.readdirSync(path.dirname(notice)).filter((n) => n.endsWith('.tgz')).sort();
  return { notice: fs.readFileSync(notice, 'utf8').trimEnd(), tarballs };
}

function render() {
  const assets = vendoredAssets();
  const deps = productionDeps();
  const texts = nonMitLicenseTexts(deps);
  const patches = patchArtifacts();

  const out = [];
  out.push('<!-- Generated by tools/third-party-notices.js — do not edit by hand. -->');
  out.push('# Third-party notices');
  out.push('');
  out.push('CTM + Memda redistribute the third-party components listed here. The vendored');
  out.push('browser assets are committed into this repository; the npm dependencies are installed');
  out.push('by `npm ci` from `package-lock.json`. Non-MIT license texts are reproduced in full');
  out.push('below, deduplicated by text. Regenerate this file with');
  out.push('`node tools/third-party-notices.js`.');
  out.push('');
  out.push('## Vendored browser assets');
  out.push('');
  out.push('Committed under `packages/ctm/public/js/vendor/` and `packages/ctm/public/css/vendor/`.');
  out.push('Each asset is bound by a provenance sidecar that records the sha256 of every byte.');
  out.push('');
  out.push('| Component | Version | License | Source |');
  out.push('|---|---|---|---|');
  for (const a of assets) {
    out.push(`| ${a.name} | ${a.version} | ${a.license} | ${a.source} |`);
  }
  out.push('');
  for (const a of assets) {
    if (isMitLike(a.license) && a.license === 'MIT') continue; // full MIT text is in the file itself
    out.push(`### ${a.name} ${a.version} — ${a.license}`);
    out.push('');
    if (a.note) {
      out.push(a.note);
      out.push('');
    }
    for (const file of a.licenseFiles) {
      out.push(`License text: \`${path.relative(ROOT, file)}\``);
      out.push('');
      out.push('```');
      out.push(fs.readFileSync(file, 'utf8').trimEnd());
      out.push('```');
      out.push('');
    }
  }
  out.push('MIT-licensed vendored assets ship their own MIT license text beside them under');
  out.push('`packages/ctm/public/js/vendor/*.LICENSE`.');
  out.push('');
  out.push('## Vendored local patch artifacts');
  out.push('');
  out.push(`Under \`${path.relative(ROOT, path.dirname(path.join(PATCH_VENDOR, 'proxy-patches', 'x')))}/\`: ${patches.tarballs.map((t) => `\`${t}\``).join(', ')}.`);
  out.push('');
  out.push('```');
  out.push(patches.notice);
  out.push('```');
  out.push('');
  out.push('## Ported source attributions');
  out.push('');
  out.push('Parts of the Memda scheduler (failure alerts, missed-job catch-up, cron timer) and the');
  out.push('gateway boot check are adapted from OpenClaw (https://github.com/openclaw/openclaw),');
  out.push('MIT License, `Copyright (c) 2026 OpenClaw Foundation`. The full MIT licence text follows.');
  out.push('');
  out.push('```');
  out.push(OPENCLAW_MIT_TEXT);
  out.push('```');
  out.push('');
  out.push('## Production npm dependencies');
  out.push('');
  out.push(`Generated from \`package-lock.json\` (${deps.length} packages). Their LICENSE files ship in`);
  out.push('`node_modules/` after `npm ci`.');
  out.push('');
  out.push('| Package | Version | License |');
  out.push('|---|---|---|');
  for (const d of deps) out.push(`| ${d.name} | ${d.version} | ${d.license} |`);
  out.push('');
  out.push('## Non-MIT license texts');
  out.push('');
  out.push('Full text of every distinct non-MIT license among the production dependencies above.');
  out.push('Packages sharing a license text are listed together; a package whose license file is');
  out.push('absent from its tarball is noted with a pointer to the registry.');
  out.push('');
  for (const t of texts) {
    out.push(`### ${t.id}`);
    out.push('');
    out.push(`Applies to: ${t.packages.join(', ')}`);
    out.push('');
    if (t.text === null) {
      out.push('License text is not shipped in the package tarball; see the package on the npm registry.');
    } else {
      out.push('```');
      out.push(t.text);
      out.push('```');
    }
    out.push('');
  }
  return out.join('\n');
}

function main() {
  const content = render();
  const current = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : null;
  if (CHECK) {
    if (current === content) {
      console.log('[third-party-notices] up to date');
      return;
    }
    console.error('[third-party-notices] THIRD_PARTY_NOTICES.md is out of date; run node tools/third-party-notices.js');
    process.exitCode = 1;
    return;
  }
  if (current === content) {
    console.log('[third-party-notices] up to date');
    return;
  }
  fs.writeFileSync(OUT, content);
  console.log(`[third-party-notices] wrote THIRD_PARTY_NOTICES.md (${content.length} bytes)`);
}

if (require.main === module) main();
module.exports = { render, vendoredAssets, productionDeps };
