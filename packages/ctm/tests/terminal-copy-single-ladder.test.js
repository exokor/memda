'use strict';

// The SOURCE BAN: no terminal copy path may write a raw
// `term.getSelection()` to the clipboard again.
//
// The defect this lock protects against: `public/index.html`'s `attachCustomKeyEventHandler`
// used to hand `term.getSelection()` straight to the clipboard writer on
// Cmd/Ctrl+C, Cmd/Ctrl+Shift+C and Windows Ctrl+Insert. Its `preventDefault()` stopped the browser
// `copy` event, so the clean-copy ladder never ran and the clipboard received xterm's raw
// hard-wrapped rows instead of one rejoined line.
//
// The fix routed every one of those sites through `terminalCopySelectionShortcut`. This test is the
// ratchet: it scans the SOURCE TEXT of `public/index.html` and every `public/js/**/*.js` for the
// two raw-write shapes and fails, naming file:line, if either reappears. Two sites are allowed:
//
//   (a) `public/js/terminal/clean-copy-wire.js` -- its pref-OFF branch must stay byte for
//       byte today's raw write, so the whole file is exempt;
//   (b) an `index.html` line that ALSO contains `terminalCopySelectionShortcut` -- the guarded
//       fallback arm `... ? terminalCopySelectionShortcut(...) : CtmClientPlatform.copyText(term
//       .getSelection())`, which only fires against an older page that predates the wire's exports.
//
// Nothing here boots a browser: the assertion is over the checked-in source bytes, which is exactly
// what "stale mode" means -- a reintroduced raw path goes red with no runtime needed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const CTM_ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(CTM_ROOT, 'public');
const INDEX_REL = 'index.html';
const WIRE_REL = path.join('js', 'terminal', 'clean-copy-wire.js');

// The two raw shapes. `\s*` between the call and its argument matches an
// optional-space form (`copyText( term.getSelection() )`) as well as the compact one.
const BANNED_PATTERNS = [
  { label: 'copyText(term.getSelection())', re: /copyText\(\s*term\.getSelection\(\)/ },
  { label: 'clipboard.writeText(term.getSelection())', re: /clipboard\.writeText\(\s*term\.getSelection\(\)/ },
];

// Every `*.js` under public/js, as POSIX-relative paths from `public/` (e.g. `js/terminal/x.js`).
function listPublicJs(dir = path.join(PUBLIC_DIR, 'js')) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listPublicJs(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(path.relative(PUBLIC_DIR, full).split(path.sep).join('/'));
  }
  return out;
}

// The public files this ban governs: index.html plus every public/js *.js, sorted for a stable report.
function governedFiles() {
  return [INDEX_REL, ...listPublicJs()].sort();
}

// True when a raw match on this line is allowed to remain. (a) the wire's own file; (b) an
// index.html guarded fallback arm, whose line also names the ladder entry point it prefers.
function isAllowedSite(relPath, line) {
  if (relPath === WIRE_REL) return true; // the OFF branch
  if (relPath === INDEX_REL && line.includes('terminalCopySelectionShortcut')) return true; // (b) guarded arm
  return false;
}

// Pure scanner: given `[{ relPath, text }]`, return `[{ relPath, line, label, text }]` for every
// banned match that is not an allowed site. Kept pure so a unit case can hand it a synthetic file.
function findRawWriteViolations(sources) {
  const violations = [];
  for (const { relPath, text } of sources) {
    const lines = String(text).split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const { label, re } of BANNED_PATTERNS) {
        if (!re.test(line)) continue;
        if (isAllowedSite(relPath, line)) continue;
        violations.push({ relPath, line: i + 1, label, text: line.trim() });
      }
    }
  }
  return violations;
}

function readSources(relPaths) {
  return relPaths.map((relPath) => ({ relPath, text: fs.readFileSync(path.join(PUBLIC_DIR, relPath), 'utf8') }));
}

test('no raw terminal clipboard write outside the wire and the guarded index.html arm', () => {
  const files = governedFiles();
  // Guard against a vacuous pass: the walk must reach both the index and the terminal wire.
  assert.ok(files.includes(INDEX_REL), 'scan must include public/index.html');
  assert.ok(files.includes(WIRE_REL.split(path.sep).join('/')), 'scan must include public/js/terminal/clean-copy-wire.js');
  assert.ok(files.length > 100, `scan must cover the whole public/js tree (found ${files.length} files)`);

  const violations = findRawWriteViolations(readSources(files));
  const report = violations
    .map((v) => `  ${path.posix.join('public', v.relPath)}:${v.line}  [${v.label}]  ${v.text}\n    route through terminalCopySelectionShortcut`)
    .join('\n');
  assert.equal(
    violations.length,
    0,
    `raw term.getSelection() clipboard write(s) found -- route through terminalCopySelectionShortcut:\n${report}`,
  );
});

// The scanner itself, so a broken regex or a dead exemption cannot pass this file vacuously.
test('the ban scanner flags a raw write and honours both exemptions', () => {
  const sources = [
    // A raw write in an ordinary file: a violation.
    { relPath: 'js/terminal/other.js', text: 'const s = term.getSelection();\nCtmClientPlatform.copyText(term.getSelection());' },
    // A raw write in the wire: exempt (a).
    { relPath: WIRE_REL.split(path.sep).join('/'), text: 'CtmClientPlatform.copyText(term.getSelection());' },
    // index.html: only the guarded arm is exempt (b) ...
    { relPath: INDEX_REL, text: "if (terminalCopySelectionShortcut) terminalCopySelectionShortcut(term, id); else CtmClientPlatform?.copyText(term.getSelection());" },
    // ... a bare raw write on the index is NOT.
    { relPath: INDEX_REL, text: 'globalThis.CtmClientPlatform?.copyText(term.getSelection());' },
  ];
  const violations = findRawWriteViolations(sources);
  assert.equal(violations.length, 2, `expected exactly 2 violations, got ${JSON.stringify(violations)}`);
  assert.deepEqual(
    violations.map((v) => `${v.relPath}:${v.line}`).sort(),
    ['index.html:1', 'js/terminal/other.js:2'],
  );
});
