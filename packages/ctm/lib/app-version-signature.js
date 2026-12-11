'use strict';

// R4-5: shared stat/hash primitives for the app-version watch. Extracted verbatim from server.js
// so the read-pool worker op (`appVersionSignature`) and the main-thread fallback compute the
// exact same signature/hash values — the ~40 fs.statSync + (on change) readFileSync+SHA-256 of
// server.js/index.html/public assets used to run on the main loop every 15s, blocking on cold
// Dropbox pages.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseClassicEntry } = require('./classic-script-asset');

function statSignatureForFiles(root, files) {
  return files.map((rel) => {
    const full = path.join(root, rel);
    try {
      // ctm-disable ctm/no-main-sync ledger:MT-R4-APP-VERSION-SIGNATURE
      const stat = fs.statSync(full);
      return `${rel}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
    } catch {
      return `${rel}:missing`;
    }
  }).join('\n');
}

function hashFileContents(root, files) {
  const hash = crypto.createHash('sha256');
  const fileState = [];
  for (const rel of files) {
    const full = path.join(root, rel);
    try {
      // ctm-disable ctm/no-main-sync ledger:MT-R4-APP-VERSION-SIGNATURE
      const content = fs.readFileSync(full);
      const contentHash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
      const entry = `${rel}:${content.length}:${contentHash}`;
      fileState.push(entry);
      hash.update(rel);
      hash.update('\0');
      hash.update(content);
      hash.update('\0');
    } catch {
      const entry = `${rel}:missing`;
      fileState.push(entry);
      hash.update(entry);
      hash.update('\0');
    }
  }
  return {
    hash: hash.digest('hex').slice(0, 16),
    files: fileState,
  };
}

// One-call worker payload: stat signature over the union of watched files, plus the three
// per-group content hashes ONLY when the signature moved vs `prevStatSig` (hash work is the
// expensive part — skip it entirely on the common no-change tick).
function computeAppVersionSignature({ root, buildFiles = [], desktopFiles = [], mobileFiles = [], prevStatSig = '' } = {}) {
  const watched = [...new Set([...buildFiles, ...desktopFiles, ...mobileFiles])];
  const statSig = statSignatureForFiles(root, watched);
  if (prevStatSig && statSig === prevStatSig) return { statSig };
  return {
    statSig,
    hashes: {
      build: hashFileContents(root, buildFiles).hash,
      desktop: hashFileContents(root, desktopFiles).hash,
      mobile: hashFileContents(root, mobileFiles).hash,
    },
  };
}

// A4 file splits: an entry's code / CSS also lives in generated
// section and part files (js/dashboard/NN-*.js, js/memda-session/NN-part.js, css/app/part-N.css,
// server/**/*.js,...). Each entry names them on generated marker lines; the lists below follow those
// lines (transitively) so an edit to a section moves the stat signature and the build / desktop /
// mobile hashes exactly like an edit to the entry did before the split. Derived from the markers,
// never a hand list: a new split is covered by the next boot.
const A4_DEFINE_RE = /^srv\.\$define\('[A-Za-z0-9_./-]+', (?:require|srv\.\$section)\('([^']+)'\)\);$/;
const A4_MOVED_RE = /^(?:\/\/ @a4-moved [A-Za-z0-9_./-]+ -> (\S+)|\/\* @a4-moved [A-Za-z0-9_./-]+ -> (\S+) \*\/)$/;
const A4_PLAIN_END_RE = /require\('([^']+)'\); \/\/ @a4-plain-end$/;
const A4_STYLE_RE = /^<link rel="stylesheet" href="[^"]*"><!-- @a4-style (\S+) -->$/;

// Only an explicit generated entry header grants member comments meaning. A
// marker-looking line in authored JavaScript (including a template) is not a link.
function browserMemberRefs(rel, text) {
  const lines = text.split('\n');
  if (!/^\/\/ @split-browser-entry v2 (?:browser-identity|commonjs-loader)$/.test(lines[0])) return [];
  const family = `${path.posix.basename(rel, '.js')}/`;
  const refs = [];
  for (const line of lines.slice(1)) {
    if (line !== '' && !line.startsWith('//')) break;
    if (!line.startsWith('// @split-browser-member')) continue;
    const match = /^\/\/ @split-browser-member ((?:\.\/)?[A-Za-z0-9_./-]+\.js)$/.exec(line);
    const spec = match ? match[1].replace(/^\.\//, '') : '';
    if (!spec.startsWith(family) || spec.split('/').some(part => part === '..' || part === '.' || part === '')) {
      throw new Error(`browser member reference outside its entry family: ${rel}`);
    }
    refs.push(path.posix.join(path.posix.dirname(rel), spec));
  }
  return refs;
}

function sectionRefs(rel, text) {
  const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
  const classic = parseClassicEntry(bytes);
  if (classic) {
    if (classic.entry !== rel) {
      const error = new Error(`BC-PATH: classic descriptor does not own ${rel}`);
      error.code = 'BC-PATH';
      throw error;
    }
    return { refs: classic.members.map(member => member.file), classic: true };
  }
  text = bytes.toString('utf8');
  const refs = browserMemberRefs(rel, text);
  if (!text.includes('@a4-') && !text.includes('srv.$define(')) return { refs, classic: false };
  const dir = path.posix.dirname(rel);
  for (const line of text.split('\n')) {
    const m = A4_DEFINE_RE.exec(line) || A4_MOVED_RE.exec(line) || A4_PLAIN_END_RE.exec(line) || A4_STYLE_RE.exec(line);
    if (!m) continue;
    const spec = (m[1] || m[2]).split('?')[0];
    const file = /\.(?:js|css)$/.test(spec) ? spec : `${spec}.js`;
    refs.push(path.posix.normalize(path.posix.join(dir, file)));
  }
  return { refs, classic: false };
}

function readTextOrNull(root, rel) {
  try {
    // ctm-disable ctm/no-main-sync ledger:MT-R4-APP-VERSION-SIGNATURE
    return fs.readFileSync(path.join(root, rel), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null; // a missing entry hashes as `missing`
    throw error;
  }
}

// `files` (root-relative) + every A4 section/part file they reference, entry first, deduplicated.
// `readText(rel)` may serve texts from memory (the boot static snapshot); `undefined` = read the disk.
function expandSectionFiles(root, files, readText = () => undefined) {
  const out = [];
  const seen = new Set();
  const visit = (rel, inspectRefs = true) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    out.push(rel);
    if (!inspectRefs) return; // typed classic members are source payloads, never descriptors
    const served = readText(rel);
    const text = served === undefined ? readTextOrNull(root, rel) : served;
    if (typeof text === 'string' || Buffer.isBuffer(text)) {
      const { refs, classic } = sectionRefs(rel, text);
      for (const ref of refs) visit(ref, !classic);
    }
  };
  for (const rel of files) visit(rel);
  return out;
}

module.exports = {
  statSignatureForFiles,
  hashFileContents,
  computeAppVersionSignature,
  expandSectionFiles,
};
