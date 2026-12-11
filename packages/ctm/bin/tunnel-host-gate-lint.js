#!/usr/bin/env node
'use strict';

// No Host-gated tunnel check, ever again.
//
// The same gate was written three times (the HTTP egress ledger, the WS egress ledger, and
// permessage-deflate admission) on the premise "a Dev Tunnel request carries the tunnel
// hostname in Host". Production delivers the OPPOSITE shape — a loopback socket with forwarded
// headers while Host is the on-box value — so all three gates never fired. Code review did not
// catch it; this lint makes a fourth impossible.
//
// Rule: outside the allowlisted classifier, any line that READS Host (`x.headers.host`,
// `headers?.host`, `headers['host']`, ...) within WINDOW lines of a managed-tunnel signal
// (`devtunnels`, `trycloudflare`, `isMicrosoftDevTunnelHost`, `isManagedHttpsTunnelHost`)
// is a failure.
//
// Masking (line-preserving, so reported line numbers are the file's own):
//   - comments are blanked outright (a comment is never a read);
//   - the location of every string literal is tracked, so a Host read written INSIDE a string
//     is not a read.
// String literals are deliberately NOT blanked for the tunnel signal itself: `host.endsWith(
// '.devtunnels.ms')` IS the gate's premise, and blanking it would blind this lint to the exact
// shape that shipped.
//
// CLI:  node bin/tunnel-host-gate-lint.js [--report]
//   clean: exit 0 + `tunnel-host-gate-lint: OK (<n> files)`
//   dirty: exit 1 + `file:line: <source line>` + the rule, per site.
//
// The ONE allowlist. The classifier (classifyTunnelRequest) is the only place allowed to look
// at Host for this question; if it moves files, this constant moves with it.
const ALLOWLIST = Object.freeze(['lib/transport-security.js']);

const fs = require('fs');
const path = require('path');

// Directory names never walked. Test trees are skipped too: this rule governs PRODUCTION gates,
// and a test may legitimately forge any Host it likes.
const SKIP_DIR_NAMES = Object.freeze(['node_modules', 'vendor', '.git']);
const SKIP_DIR_PREFIXES = Object.freeze(['tests']);
const WINDOW = 3;

// A Host READ. Covers `x.headers.host`, `x?.headers?.host`, `headers.host`, `headers['host']`.
const HOST_READ_RE = new RegExp([
  '(?:\\?\\.|\\.)\\s*headers\\s*(?:\\?\\.\\s*host\\b|\\.\\s*host\\b|\\[\\s*([\'"])host\\1\\s*\\])',
  '|(?<![\\w$.])headers\\s*(?:\\?\\.|\\.)\\s*host\\b',
  '|(?<![\\w$.])headers\\s*\\[\\s*([\'"])host\\2\\s*\\]',
].join(''));

// The managed-tunnel signals.
const TUNNEL_SIGNAL_RE = /devtunnels|trycloudflare|isMicrosoftDevTunnelHost|isManagedHttpsTunnelHost/i;

// Mask comments and record string-literal positions, one line at a time so a multi-MB file
// costs one line of allocation, not one character array per file. Returns
// { lines: [{ masked, isStr }] } where isStr[i] is true when masked[i] sits inside a string
// literal (quotes included). State (block comment / template literal) carries across lines.
function maskSource(text) {
  const source = String(text || '');
  const rawLines = source.split('\n');
  const lines = [];
  let mode = 'code';
  let quote = '';
  for (const raw of rawLines) {
    const masked = raw.split('');
    const isStr = new Array(raw.length).fill(false);
    let i = 0;
    while (i < raw.length) {
      if (mode === 'block') {
        if (raw[i] === '*' && raw[i + 1] === '/') {
          masked[i] = ' ';
          masked[i + 1] = ' ';
          i += 2;
          mode = 'code';
          continue;
        }
        masked[i] = ' ';
        i += 1;
        continue;
      }
      if (mode === 'string') {
        isStr[i] = true;
        if (raw[i] === '\\') {
          if (i + 1 < raw.length) isStr[i + 1] = true;
          i += 2;
          continue;
        }
        if (raw[i] === quote) {
          i += 1;
          mode = 'code';
          continue;
        }
        i += 1;
        continue;
      }
      const ch = raw[i];
      if (ch === '/' && raw[i + 1] === '/') {
        for (let rest = i; rest < raw.length; rest += 1) masked[rest] = ' ';
        break;
      }
      if (ch === '/' && raw[i + 1] === '*') {
        masked[i] = ' ';
        masked[i + 1] = ' ';
        i += 2;
        mode = 'block';
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        isStr[i] = true;
        quote = ch;
        mode = 'string';
        i += 1;
        continue;
      }
      i += 1;
    }
    lines.push({ masked: masked.join(''), isStr });
  }
  return { lines };
}

// Walk one source text. Returns [{ line, text, rule }] — empty when clean.
function lintSource(text) {
  const source = String(text || '');
  const rawLines = source.split('\n');
  const { lines } = maskSource(source);
  const hostRead = lines.map(({ masked, isStr }) => {
    let scan = masked;
    let offset = 0;
    let match = HOST_READ_RE.exec(scan);
    while (match) {
      if (!isStr[offset + match.index]) return true;
      offset += match.index + 1;
      scan = masked.slice(offset);
      match = HOST_READ_RE.exec(scan);
    }
    return false;
  });
  const signal = lines.map(({ masked }) => TUNNEL_SIGNAL_RE.test(masked));
  const findings = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!hostRead[index]) continue;
    const from = Math.max(0, index - WINDOW);
    const to = Math.min(lines.length - 1, index + WINDOW);
    let near = false;
    for (let other = from; other <= to; other += 1) {
      // Same-line counts: the shipped gate was `if (isMicrosoftDevTunnelHost(req.headers.host))`.
      if (signal[other]) {
        near = true;
        break;
      }
    }
    if (!near) continue;
    findings.push({
      line: index + 1,
      text: String(rawLines[index] || '').trim(),
      rule: `Host read within ${WINDOW} lines of a managed-tunnel signal`,
    });
  }
  return findings;
}

function isSkippedDir(name) {
  if (SKIP_DIR_NAMES.includes(name)) return true;
  return SKIP_DIR_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function walk(dir, files) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return files; // expected: unreadable directory — it declares nothing
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (isSkippedDir(entry.name)) continue;
      walk(full, files);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
    files.push(full);
  }
  return files;
}

// Lint a tree rooted at rootDir. Returns { scanned, findings, skipped } where `skipped` names
// the allowlisted files that were passed over (so a test can prove the allowlist is load-bearing).
function lintTree(rootDir) {
  const files = walk(rootDir, []).sort();
  const findings = [];
  const skipped = [];
  let scanned = 0;
  for (const file of files) {
    const relPath = path.relative(rootDir, file).split(path.sep).join('/');
    if (ALLOWLIST.includes(relPath)) {
      skipped.push(relPath);
      continue;
    }
    scanned += 1;
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue; // expected: unreadable file — it declares nothing
    }
    for (const finding of lintSource(text)) findings.push({ file: relPath, ...finding });
  }
  return { scanned, findings, skipped };
}

// CLI entry. `--report` prints sites without failing (for the census);
// `--root <dir>` points the walk at another tree, which is how the lint's own test drives the
// failing path against a fixture (no env var, so this stays a CLI seam only).
function main(argv = process.argv.slice(2)) {
  const rootArg = argv.indexOf('--root');
  const rootDir = rootArg !== -1 && argv[rootArg + 1]
    ? path.resolve(argv[rootArg + 1])
    : path.join(__dirname, '..');
  const { scanned, findings } = lintTree(rootDir);
  if (argv.includes('--report')) {
    for (const finding of findings) console.log(`${finding.file}:${finding.line}: ${finding.text}`);
    console.log(`tunnel-host-gate-lint: ${findings.length} site(s) in ${scanned} files`);
    return 0;
  }
  if (findings.length) {
    for (const finding of findings) {
      console.log(`${finding.file}:${finding.line}: ${finding.text}`);
      console.log(`  rule: ${finding.rule} — classify the request instead (classifyTunnelRequest, lib/transport-security.js)`);
    }
    console.log(`tunnel-host-gate-lint: ${findings.length} Host-gated tunnel check(s); D-12 forbids them`);
    return 1;
  }
  console.log(`tunnel-host-gate-lint: OK (${scanned} files)`);
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { ALLOWLIST, lintSource, lintTree, main };
