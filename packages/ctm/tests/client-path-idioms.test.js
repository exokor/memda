'use strict';

// The browser client may not carry its own POSIX path rules.
//
// Under public/, a client file may not carry its own POSIX path rules. A split('/') on a URL or a
// git ref is not a path rule, so it is left alone and listed in the test's allow-list with its
// reason.
//
// So this is the ratchet: under public/ — except the one rules module, public/js/core/fs-path.js —
//   * no `/Users/` home-directory prefix (written either literally, `/Users/`, or escaped inside a
//     regex literal, `/\/Users\//`, which is how the client actually spelled it — the escaped form
//     is the same six characters to a human and to the engine, so the rule accepts both), and
//   * no `.split('/')`,
// unless the line is one of the allow-listed sites below, each of which is a URL, a git ref, a form
// placeholder, or the telemetry redactor that must NAME the prefix in order to strip it.
//
// Comments are masked first (tools/lib/lint-mask's stripComments, offsets and line numbers preserved), so
// prose that mentions either idiom is not a finding; the scan reads code only. Both rules then match
// the same physical line the census names.
//
// The allow-list is not a waiver file: an entry that stops matching is itself a failure, so a
// converted site cannot leave a stale reason behind, and a NEW site cannot hide behind an old one.
// `scanText` is exercised on injected samples in the last test, so the two rules are proved to fire
// at all (a scanner that matched nothing would pass every assertion above).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const { stripComments } = require('../../../tools/lib/lint-mask');

// Resolved from THIS file, never spelled: the tree moves (packages/ctm/ -> packages/ctm/)
// in the export, and tools/layout-literal-lint.js fails a test that names the layout.
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const RULES_MODULE = path.join(PUBLIC_DIR, 'js', 'core', 'fs-path.js');

const RULES = [
  // A POSIX home prefix baked into a regex or a string: the machine-specific half of the problem.
  // `\/Users/` (a regex literal's escaped separator before `Users`) and `/Users/` (a plain string)
  // are the same prefix; the client used both, so both are findings.
  { id: 'home-prefix', re: /\\?\/Users(?:\\?\/)/ },
  // Splitting a path on '/': a win32 path ('C:\Users\me\ws') does not split at all, so the call
  // silently returns one segment.
  { id: 'split-slash', re: /\.split\(\s*['"]\/['"]\s*\)/ },
];

// The reason shared by the eleven sites that sit inside a browser-classic v3 split part.
// Such a part is generated code: the cohort's
// manifest binds these member payload bytes and its plan binds the sha256 of the concatenated logical
// source, so ANY edit to a part forces a re-emit of plan+manifest. The pre-commit proof refuses
// that re-emit -- `split-file: BC-SOURCE: unbound original <entry>` -- because the tool re-derives the
// plan from the PARENT revision's bytes of the entry, which for classic v3 still holds the unsplit
// monolith only until the split commit lands (tools/split-file/classic-operations.js:58 familyOf;
// tools/check-isolated-commit.js:1020-1030). The tooling has no resumable path for classic v3: `apply`
// refuses an entry a manifest already owns, `plan` refuses a descriptor, `rebase` refuses with
// BC-REBASE (docs/contributing/split-files.md:49-59), and there is no classic recorder/ledger. With
// no resumable path for classic v3, no ordinary commit may touch these cohorts: any edit to a part
// would force the plan/manifest re-emit the pre-commit proof refuses.
const CLASSIC_PART_REASON = 'A browser-classic v3 split part: the cohort manifest binds these member bytes and the '
  + 'plan binds the logical source\'s sha256, so editing this line forces a plan/manifest re-emit that the '
  + 'pre-commit proof refuses (split-file: BC-SOURCE: unbound original <entry>). The conversion of this '
  + 'site is blocked on a repo-approved path for editing a classic cohort; it is carried as an open item in the '
  + 'report, not silently kept.';

// Every site the two rules still reach, with the reason it is not a filesystem path (or, for the
// redactor, is the one place the prefix must be named). `file` is relative to public/, `match` is a
// substring of the physical line, so a rewrite that changes the line's meaning fails here.
//
// `line` is optional and pins the finding's line number. It is used only where two physically
// distinct lines are textually identical but for their indentation -- then no `match` substring can
// name one without also naming the other, because a shorter indent is a substring of a longer one.
// The classic parts are frozen (they cannot be re-emitted), so their line numbers are stable.
const ALLOWED_SITES = [
  {
    file: 'index.html',
    rule: 'home-prefix',
    match: 'id="setup-tls-cert"',
    reason: 'A macOS example path in a Setup form placeholder (the Tailscale certificate the user is asked to paste). Documentation text, not a comparison or a shortening rule: no code reads it.',
  },
  {
    file: 'index.html',
    rule: 'home-prefix',
    match: 'id="setup-tls-key"',
    reason: 'The same form, the private-key half of the pair. Placeholder text only.',
  },
  {
    file: 'index.html',
    rule: 'split-slash',
    match: "String(pathname || '')",
    reason: 'A URL pathname: the value is a href (the scheme is already stripped by `new URL()` above it), and URL segments are "/"-separated on every platform by definition.',
  },
  {
    file: 'index.html',
    rule: 'split-slash',
    match: "const parts = full.split('/')",
    reason: 'A git branch name (`branchDisplayParts(full)`, after stripping `refs/heads/`): a ref is "/"-separated by definition, never by the machine\'s platform.',
  },
  {
    file: 'js/client-error-sink.js',
    rule: 'home-prefix',
    match: "'/Users/<user>'",
    reason: 'The telemetry redactor: this pattern is the one that REMOVES the home prefix from text before it is sent off-box. It has to name the prefix to strip it, and it runs on the reporter\'s own string, not on a path the client compares or displays. Its win32 twin, `C:\\Users\\<user>`, is on the next line and is not a POSIX prefix, so neither rule reaches it.',
  },
  {
    file: 'js/client-error-sink.js',
    rule: 'home-prefix',
    match: '\\/Users\\/<user>',
    reason: 'The same redactor\'s second pass (`normalizeMessage`), rewriting an already-redacted `~`-less path down to `<path>` for the telemetry message. The prefix appears here because the FIRST pass put it there.',
  },
  {
    file: 'js/core/owner-asks-outcome.js',
    rule: 'split-slash',
    match: 'raw.replace(/^[a-z][a-z0-9+.-]*:\\/\\//i',
    reason: 'A URL origin: `[0]` is the host of a scheme-stripped origin string, not a path segment.',
  },
  {
    file: 'js/document-review-links.js',
    rule: 'split-slash',
    match: 'ref.path',
    reason: 'A git ref\'s repo-relative path (`ref.path` from the review target): always "/"-separated, on either platform, and the file name is only used in the tooltip text.',
  },
  {
    file: 'js/review-tree.js',
    rule: 'split-slash',
    match: 'String(p).split',
    reason: 'A git diff path: `buildTree(paths)` receives repo-relative, "/"-separated paths from the diff payload, so the tree is identical on both flavors.',
  },
  {
    file: 'js/review-tree.js',
    rule: 'split-slash',
    match: "String(p || '').split",
    reason: 'The same git diff paths in `ancestorsOf`, for the default-expanded folder set.',
  },

  // --- browser-classic v3 split parts ---------------
  // Each of these is a real POSIX-path idiom in a generated part, listed here so the ratchet is
  // honest about what is left rather than quiet about it. See CLASSIC_PART_REASON.
  {
    file: 'js/app/approvals-ui/parts/01.js',
    rule: 'home-prefix',
    match: "const short = p.replace(/^\\/Users\\/[^/]+\\//, '~/');",
    reason: CLASSIC_PART_REASON + ' Site: the scope label\'s home shortening, `short`.',
  },
  {
    file: 'js/app/approvals-ui/parts/01.js',
    rule: 'split-slash',
    match: "customScope.innerHTML += `<option value=\"${escHtml(p)}\">${escHtml(p.split('/').pop())}</option>`;",
    reason: `${CLASSIC_PART_REASON} (site: a scope <option>'s base name, a filesystem path being split on '/'.)`,
  },
  {
    file: 'js/app/approvals-ui/parts/02.js',
    rule: 'split-slash',
    line: 52,
    match: '<span class="perm-scope-badge ${d.scope',
    reason: `${CLASSIC_PART_REASON} (site: the permission badge's project base name; line-pinned because the 12-space twin at line 99 is otherwise byte-identical.)`,
  },
  {
    file: 'js/app/approvals-ui/parts/02.js',
    rule: 'split-slash',
    line: 99,
    match: '<span class="perm-scope-badge ${d.scope',
    reason: `${CLASSIC_PART_REASON} (site: the same badge in the second branch; line-pinned -- an indentation-only difference is not expressible as a substring.)`,
  },
  {
    file: 'js/app/approvals-ui/parts/02.js',
    rule: 'split-slash',
    match: '${Array.from(allProjects).map(p => `<span class="perm-scope-badge project"',
    reason: CLASSIC_PART_REASON + ' Site: the all-projects badge list, `p.split(\'/\')` on a project path.',
  },
  {
    file: 'js/app/approvals-ui/parts/02.js',
    rule: 'split-slash',
    match: '? `<span class="perm-scope-badge project" title="${escHtml(r.project)}">${escHtml(r.project.split',
    reason: `${CLASSIC_PART_REASON} (site: a review row's project base name, a filesystem path split on '/'.)`,
  },
  {
    file: 'js/app/worktrees-panel/parts/01.js',
    rule: 'home-prefix',
    match: "var shortPath = function(p) { return String(p || '').replace(/^\\/Users\\/[^/]+/, '~'); };",
    reason: CLASSIC_PART_REASON + ' Site: `shortPath`, the worktree panel\'s home-shortening helper.',
  },
  {
    file: 'js/app/worktrees-panel/parts/01.js',
    rule: 'home-prefix',
    match: "return String(value || '').replace(/^\\/Users\\/[^/]+/, '~');",
    reason: `${CLASSIC_PART_REASON} (site: the second home-shortening call in the same part.)`,
  },
  {
    file: 'js/app/worktrees-panel/parts/02.js',
    rule: 'home-prefix',
    match: "pathEl.textContent = (wt.path || '').replace(/^\\/Users\\/[^/]+|^\\/home\\/[^/]+/, '~');",
    reason: `${CLASSIC_PART_REASON} (site: the worktree path cell's home shortening, which already knows a second POSIX prefix.)`,
  },
  {
    file: 'js/app/worktrees-panel/parts/02.js',
    rule: 'split-slash',
    match: "var name = wt.worktreeName || (wt.path || '').split('/').pop();",
    reason: `${CLASSIC_PART_REASON} (site: the worktree's display name from its path.)`,
  },
  {
    file: 'js/app/worktrees-panel/parts/02.js',
    rule: 'split-slash',
    match: "return wt.branch || wt.worktreeName || (wt.path || '').split('/').pop() || 'worktree';",
    reason: `${CLASSIC_PART_REASON} (site: the same display-name fallback in the label helper.)`,
  },
];

// A finding matches a site when the file, the rule and the line's text all agree; `line`, when the
// site names one, must agree too (two byte-identical lines are told apart by position, not text).
function siteMatches(site, rel, hit) {
  return site.file === rel && site.rule === hit.rule
    && (site.line === undefined || site.line === hit.line)
    && hit.text.includes(site.match);
}

function walk(dir, out, { keepRules = false } = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file, out, { keepRules });
    else if (/\.(?:js|html)$/.test(entry.name) && (keepRules || file !== RULES_MODULE)) out.push(file);
  }
  return out;
}

// [ { file, line, rule, text } ] for one source text. Comments masked, line numbers preserved.
function scanText(text) {
  const masked = stripComments(String(text)).split('\n');
  const raw = String(text).split('\n');
  const found = [];
  for (let i = 0; i < masked.length; i += 1) {
    for (const rule of RULES) {
      if (rule.re.test(masked[i])) found.push({ line: i + 1, rule: rule.id, text: raw[i] });
    }
  }
  return found;
}

function scanTree(dir) {
  const files = walk(dir, []);
  const findings = [];
  for (const file of files) {
    const rel = path.relative(dir, file).split(path.sep).join('/');
    for (const hit of scanText(fs.readFileSync(file, 'utf8'))) {
      const allowed = ALLOWED_SITES.filter((site) => siteMatches(site, rel, hit));
      findings.push({ ...hit, file: rel, allowed: allowed[0] || null });
    }
  }
  return { files, findings };
}

test('no file under public/ outside core/fs-path.js keeps its own path rules', () => {
  const { findings } = scanTree(PUBLIC_DIR);
  const unlisted = findings.filter((hit) => !hit.allowed);
  assert.deepEqual(unlisted.map((hit) => `${hit.file}:${hit.line} [${hit.rule}] ${hit.text.trim()}`), [],
    'use splitSegments/baseName/shortenHome from public/js/core/fs-path.js (or allow-list the line with a reason)');
});

test('every allow-listed site is still there, and is the only thing at that line', () => {
  const { findings } = scanTree(PUBLIC_DIR);
  const missing = [];
  for (const site of ALLOWED_SITES) {
    const hits = findings.filter((hit) => siteMatches(site, hit.file, hit));
    if (hits.length !== 1) missing.push(`${site.file} [${site.rule}] ${site.match}: ${hits.length} matching lines`);
  }
  assert.deepEqual(missing, [], 'a converted site must be removed from the allow-list (and vice versa)');
});

test('the scan covers the client, not a sample of it, and exempts exactly one file', () => {
  const { files } = scanTree(PUBLIC_DIR);
  const rel = files.map((file) => path.relative(PUBLIC_DIR, file).split(path.sep).join('/'));
  for (const name of ['index.html', 'm/index.html', 'prompts.html', 'js/reviews.js', 'js/memda-session.js', 'js/client-error-sink.js']) {
    assert.ok(rel.includes(name), `${name} must be in the scanning set`);
  }
  assert.ok(files.length > 100, `expected the whole client under public/, saw ${files.length} files`);
  assert.equal(rel.includes('js/core/fs-path.js'), false, 'the rules module is the one file that MAY carry them');
  // ...and the walk is what exempts it, not an empty tree: the same walk with the exemption lifted
  // adds exactly that file.
  const all = walk(PUBLIC_DIR, [], { keepRules: true });
  assert.equal(all.length, files.length + 1);
  assert.ok(all.includes(RULES_MODULE));
});

test('self-check: the two rules fire, and a clean line passes', () => {
  // The pre-fix idiom, verbatim: an escaped separator inside a regex literal.
  const escaped = scanText("const project = p.replace(/^\\/Users\\/[^/]+/, '~');\n");
  assert.deepEqual(escaped.map((hit) => [hit.rule, hit.line]), [['home-prefix', 1]]);

  // The plain form: the prefix inside a string.
  const plain = scanText("const project = '/Users/example-me/ws/app';\n");
  assert.deepEqual(plain.map((hit) => [hit.rule, hit.line]), [['home-prefix', 1]]);

  const split = scanText("  const parts = p.split('/').filter(Boolean);\n");
  assert.deepEqual(split.map((hit) => [hit.rule, hit.line]), [['split-slash', 1]]);

  const spaced = scanText("const seg = value.split( '/' );\n");
  assert.deepEqual(spaced.map((hit) => hit.rule), ['split-slash'], 'the rule tolerates spacing');

  // The Windows home form is not a POSIX prefix and is not what this ratchet is about.
  const winHome = scanText("const project = 'C:\\\\Users\\\\example-me\\\\ws';\n");
  assert.deepEqual(winHome, []);

  // The comment mask is what keeps a reason (like this file's own) out of the findings, and the
  // line number survives it.
  const commented = scanText("// a comment naming /Users/ and .split('/')\nconst safe = 1;\n");
  assert.deepEqual(commented, [], 'comments are not findings');

  const clean = scanText("const parts = globalThis.CtmFsPath?.splitSegments(p, flavor) ?? [];\n");
  assert.deepEqual(clean, []);

  // The masked text keeps its line count, or the reported line numbers would be meaningless.
  const two = "/* one */\nconst a = 1;\n";
  assert.equal(stripComments(two).split('\n').length, two.split('\n').length);
});
