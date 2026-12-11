'use strict';

// (one owner for pane presentation): setPaneVisible(container, visible) is the ONLY
// code allowed to write .active / .warm-retained-hidden / inert / aria-hidden on a
// .term-container. This is a source scan, not a runtime test — it guards against a new
// site creeping back in and re-introducing the warm/cold desync (index.html ~17634-17931).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const INDEX_HTML_PATH = path.join(ROOT, 'public', 'index.html');
const JS_ROOT = path.join(ROOT, 'public', 'js');

// public/js/terminal-projection-candidate.js builds a *detached* candidate container
// (never a live .term-container) and marks it aria-hidden at construction time. It is
// the one deliberate exception the scan calls out by exact string.
const CANDIDATE_ALLOWLIST_FILE = path.join(JS_ROOT, 'terminal-projection-candidate.js');
const CANDIDATE_ALLOWLIST_LINE = "container.setAttribute?.('aria-hidden', 'true');";

function listJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'vendor') continue; // third-party, not ours to police
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function readSources() {
  const files = [{ path: INDEX_HTML_PATH, text: fs.readFileSync(INDEX_HTML_PATH, 'utf8') }];
  for (const file of listJsFiles(JS_ROOT)) {
    files.push({ path: file, text: fs.readFileSync(file, 'utf8') });
  }
  // The allowlist names authored programs. Validate the complete current classic
  // cohort before inspecting it once at that identity; unrelated physical files
  // remain in the scan, and no member may be hidden by an unproved claim.
  const members = new Set();
  const programs = new Map();
  const { ownerForEntry } = require('../../../tools/split-file/browser-consumer-roles');
  for (const { path: file, text } of files) {
    if (!text.startsWith('// @split-classic-entry')) continue;
    const owner = ownerForEntry(file, { projectRoot: ROOT, code: text });
    programs.set(file, owner.source);
    for (const member of owner.manifest.sourceMembers) {
      const absolute = path.resolve(owner.root, member);
      assert.equal(members.has(absolute), false, `duplicate classic member: ${member}`);
      members.add(absolute);
    }
  }
  return files.filter(row => !members.has(row.path))
    .map(row => programs.has(row.path) ? { ...row, text: programs.get(row.path) } : row);
}

// Balanced-brace extraction of a single top-level `function <name>(` declaration's body,
// so we can carve setPaneVisible's own definition out of the "no other site" scans below.
function functionSpan(source, name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) return null;
  const brace = source.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}' && --depth === 0) return { start, end: i + 1 };
  }
  throw new Error(`unterminated function ${name}`);
}

function withoutSpan(text, span) {
  if (!span) return text;
  return text.slice(0, span.start) + text.slice(span.end);
}

function countOccurrences(text, pattern) {
  const matches = text.match(pattern);
  return matches ? matches.length : 0;
}

test('setPaneVisible is declared exactly once', () => {
  const sources = readSources();
  let count = 0;
  for (const { text } of sources) {
    count += countOccurrences(text, /function\s+setPaneVisible\s*\(/g);
  }
  assert.equal(count, 1, 'setPaneVisible must be declared exactly once (public/index.html)');
});

test('no site other than setPaneVisible writes .inert, warm-retained-hidden, or a term-container aria-hidden attribute', () => {
  const sources = readSources();
  const offenders = [];

  for (const { path: filePath, text } of sources) {
    let scoped = text;
    if (filePath === INDEX_HTML_PATH) {
      const span = functionSpan(text, 'setPaneVisible');
      assert.ok(span, 'setPaneVisible must exist in public/index.html');
      scoped = withoutSpan(text, span);
    }

    const inertHits = countOccurrences(scoped, /\.inert\s*=(?!=)/g);
    if (inertHits > 0) offenders.push(`${filePath}: ${inertHits} site(s) writing .inert`);

    const warmRetainedHits = countOccurrences(scoped, /warm-retained-hidden/g);
    if (warmRetainedHits > 0) {
      offenders.push(`${filePath}: ${warmRetainedHits} site(s) referencing warm-retained-hidden`);
    }

    // Term-container aria-hidden sites use the shared `container` identifier (as the
    // adapter and the projection candidate both do); other DOM nodes (chips, icons,
    // spinners, overlays, ...) use their own names and are out of scope.
    let containerAriaHiddenHits = countOccurrences(
      scoped,
      /container\??\.setAttribute\(\s*['"]aria-hidden['"]/g,
    );
    if (filePath === CANDIDATE_ALLOWLIST_FILE) {
      assert.ok(scoped.includes(CANDIDATE_ALLOWLIST_LINE),
        'candidate allowlist string moved or changed — update the allowlist deliberately');
      const allowlistHits = countOccurrences(CANDIDATE_ALLOWLIST_LINE, /aria-hidden/g);
      containerAriaHiddenHits -= allowlistHits;
    }
    if (containerAriaHiddenHits > 0) {
      offenders.push(`${filePath}: ${containerAriaHiddenHits} unallowlisted term-container aria-hidden site(s)`);
    }
  }

  assert.deepEqual(offenders, [], offenders.join('\n'));
});

// The receiver-name allowlist (s.container/sReal.container/
// activeSessionContainer/sess.container) plus add|remove-only verbs missed real sites —
// index.html:11181 (createTerminal's fresh container), :24582
// (_ensureMemdaSessionClientShape toggling .active on a session container), and :24536
// (_clearStaleActiveSessionSurfaces removing .active without touching inert, breaking the
// active === !inert invariant). The scan below is receiver-name-agnostic: it matches
// `<anything>.classList.(add|remove|toggle)('active', ...)` on ANY receiver in
// index.html + public/js, then allowlists ONLY sites individually proven to be a
// non-session-surface DOM node (a button, tab, panel, banner, chip, ...) — never a
// `.term-container` or `.memda-session` element held in `state.sessions`. Each entry is
// keyed by (file, exact matched source substring) with a one-line reason; an entry that
// stops matching (because the surrounding code moved or changed) fails loudly instead of
// silently going stale, so the allowlist can never quietly widen.
const ACTIVE_CLASS_TOGGLE_RE = /[A-Za-z0-9_$?.]+\??\.classList\.(?:add|remove|toggle)\(\s*['"]active['"](?:\s*,[^)]*)?\)/g;

function relPath(root, filePath) {
  return path.relative(root, filePath).split(path.sep).join('/');
}

// { file: path relative to repo root (posix), match: exact substring the regex above
//   produces, reason: why this receiver can never be a session surface container }
const ACTIVE_CLASS_TOGGLE_ALLOWLIST = [
  { file: 'public/index.html', match: "overlay.classList.add('active')", reason: 'boot-error-overlay banner, not a session container' },
  { file: 'public/index.html', match: "btn.classList.toggle('active', active)", reason: 'theme-mode / resume-mode option buttons (occurs 2x, both option-picker buttons)' },
  { file: 'public/js/app/restart-banner.js', match: "el.classList.toggle('active', held ? true : (intent ? true : d.visible)", reason: 'restart-banner-consolidation + restart-no-interrupt (when-idle intent keeps it shown): renderRestartBanner() single-owner header banner, not a session container. The scanner captures up to the first closing paren' },
  { file: 'public/index.html', match: "container.classList.toggle('active', !!cover)", reason: '_applyConnectionCover: the reconnect-cover overlay element, not a term-container despite the param name' },
  { file: 'public/index.html', match: "overlay.classList.toggle('active', !hidden)", reason: 'reconnect status overlay; terminal blocked-device repair hides spinner' },
  { file: 'public/index.html', match: "tab.classList.toggle('active', tab.dataset.sessionId === id)", reason: '#tabbar .tab button, not the session .term-container it represents' },
  { file: 'public/index.html', match: "el.classList.toggle('active', el.dataset.sessionId === active)", reason: '#session-list sidebar row selection projection (_projectSessionListSelection, sidebar-selection-warm-switch), not the session .term-container' },
  { file: 'public/index.html', match: "mdlp.classList.remove('active')", reason: 'models-panel, a non-session special panel' },
  { file: 'public/index.html', match: "bkp.classList.remove('active')", reason: 'backups-panel, a non-session special panel' },
  { file: 'public/index.html', match: "wtp.classList.remove('active')", reason: 'worktrees-panel, a non-session special panel' },
  { file: 'public/index.html', match: "stp.classList.remove('active')", reason: 'setup-panel, a non-session special panel' },
  { file: 'public/index.html', match: "mp.classList.add('active')", reason: 'models-panel, a non-session special panel' },
  { file: 'public/index.html', match: "wtp.classList.add('active')", reason: 'worktrees-panel, a non-session special panel' },
  { file: 'public/index.html', match: "sp.classList.add('active')", reason: 'setup-panel, a non-session special panel' },
  { file: 'public/index.html', match: "mcp.classList.remove('active')", reason: 'machines-panel, the non-session special panel that replaced the Settings → Machines tab' },
  { file: 'public/index.html', match: "mcp.classList.add('active')", reason: 'machines-panel, the non-session special panel that replaced the Settings → Machines tab' },
  { file: 'public/index.html', match: "pill.classList.toggle('active', pill.dataset.nav === navId)", reason: 'sidebar nav pill' },
  { file: 'public/index.html', match: "el.classList.remove('active')", reason: 'special-panel elements from document.getElementById(id) (occurs 2x: rules/review/.../memda-panel and models/backups/worktrees/setup-panel loops)' },
  { file: 'public/js/root-private-state-runtime.js', match: "el.classList.remove('active')", reason: 'root private-state retirement clears the shared review-panel and truncate-confirm UI, neither of which is a session container' },
  { file: 'public/index.html', match: "attentionEl.classList.add('active')", reason: 'attention banner element' },
  { file: 'public/index.html', match: "attentionEl.classList.remove('active')", reason: 'attention banner element' },
  { file: 'public/index.html', match: "degradedEl.classList.add('active')", reason: 'degraded-server banner element (occurs 2x: serverDegraded and ftsLagAlert branches)' },
  { file: 'public/index.html', match: "degradedEl.classList.remove('active')", reason: 'degraded-server banner element' },
  { file: 'public/js/core/session-commands.js', match: "tab.classList.toggle('active', !!unit.active)", reason: '_patchStreamChromeTabVisual: a #tabbar .tab button, not the session container' },
  { file: 'public/index.html', match: "el.classList.toggle('active', el.dataset.path === filePath)", reason: 'rules sidebar file-list highlight' },
  { file: 'public/index.html', match: "notice.classList.add('active')", reason: "prefs-load-error banner (const notice = document.getElementById('prefs-load-error'))" },
  { file: 'public/index.html', match: "affordance?.classList.remove('active')", reason: 'prefs-load-error affordance element' },
  { file: 'public/index.html', match: "confirm.classList.add('active')", reason: 'truncate-conversation confirm banner' },
  { file: 'public/index.html', match: "trigger.classList.toggle('active', !!currentProjectFilter)", reason: 'project-filter trigger button' },
  { file: 'public/index.html', match: "?.classList.toggle('active', showEmptyOnly)", reason: "document.querySelector('#filter-bar .filter-chip...') chip" },
  { file: 'public/js/root-private-state-runtime.js', match: "?.classList.remove('active')", reason: "completeBootstrap hides the boot-error-overlay banner, not a session container" },
  { file: 'public/index.html', match: "active.classList.remove('active')", reason: 'search-result list highlight (variable literally named `active`; occurs 2x for the same statement seen from two match starts), not a session container' },
  { file: 'public/js/index/init-01.js', match: "btn.classList.toggle('active', btn.dataset.tool === tool)", reason: 'screenshot-annotation toolbar tool button' },
  { file: 'public/js/index/init-01.js', match: "editor.classList.remove('active')", reason: 'screenshot-annotation editor overlay' },
  { file: 'public/js/index/init-01.js', match: "editor.classList.add('active')", reason: 'screenshot-annotation editor overlay' },
  { file: 'public/js/memda-session.js', match: "btn.classList.toggle('active', open)", reason: 'a disclosure/expander button (occurs 2x)' },
  { file: 'public/js/feedback.js', match: "state.modal.classList.add('active')", reason: 'feedback modal, not a session container' },
  { file: 'public/js/feedback.js', match: "state.modal.classList.remove('active')", reason: 'feedback modal' },
  { file: 'public/js/feedback.js', match: "btn.classList.toggle('active', btn.dataset.type === (state.draft.type || 'bug')", reason: 'feedback-type picker button' },
  { file: 'public/js/prompts.js', match: "overlay.classList.add('active')", reason: 'prompt-editor image annotation overlay' },
  { file: 'public/js/prompts.js', match: "b.classList.toggle('active', b.dataset.tool === tool)", reason: 'annotation toolbar tool button' },
  { file: 'public/js/prompts.js', match: "btn.classList.toggle('active', peState.starredFilter)", reason: 'starred-filter button' },
  { file: 'public/js/prompts.js', match: "btn.classList.toggle('active', aiSearchMode)", reason: 'AI-search-mode toggle button' },
  { file: 'public/js/prompts.js', match: "richBtn.classList.toggle('active', !md)", reason: 'rich/markdown mode-picker button' },
  { file: 'public/js/prompts.js', match: "mdBtn.classList.toggle('active', md)", reason: 'rich/markdown mode-picker button' },
  { file: 'public/js/prompts.js', match: "b.classList.toggle('active', s === sub)", reason: 'edit/preview/split sub-tab button' },
  { file: 'public/js/prompts.js', match: "el.classList.toggle('active', i === _slashPickerIdx)", reason: 'slash-picker list item highlight' },
  { file: 'public/js/reviews.js', match: "button.classList.toggle('active', button.dataset.filter === projectChooserState.filter)", reason: 'project-filter chooser button' },
  // The code-review chat sidebar was deleted (`reviewchat.js` and its
  // `cr-chat-sidebar`/`rc-collapsed` toggle) — "Discuss in Memda chat" now opens
  // the Memda review thread, so this entry stopped matching and was removed.
  { file: 'public/js/review-comments-rail.js', match: "btn.classList.toggle('active', !collapsed)", reason: 'code-review comments-rail toggle button' },
  { file: 'public/js/stream-view.js', match: "btn.classList.toggle('active', active)", reason: 'stream-view mode button' },
  { file: 'public/js/setup.js', match: "t.classList.toggle('active', active)", reason: 'setup wizard tab button' },
  { file: 'public/js/memda/shell.js', match: "btn.classList.add('active')", reason: 'memda subnav button (the .active toggle moved out of memda.js showView into the shell that renders the subnav)' },
  { file: 'public/js/memda/shell.js', match: "btn.classList.remove('active')", reason: 'memda subnav button (the shell unmarks the previously active surface)' },
  { file: 'public/js/app/approvals-ui.js', match: 't.classList.toggle(\'active\', t.id === `ar-tab-${tab}`)', reason: 'approvals-review tab button' },
  { file: 'public/js/terminal/runtime-01.js', match: "btn.classList.toggle('active', active)", reason: 'resume-mode option button' },
  { file: 'public/js/terminal/runtime-09.js', match: "el.classList.toggle('active', i === _terminalSkillPickerIdx)", reason: 'slash-picker list item highlight' },
  // (docs/... mac-permission setup): setup-mac-permissions.js is the Setup → Permissions dialog's
  // own controller — its `.active` toggles land on the dialog's `.setup-tab` buttons and its own
  // permissions panel, never on a session `.term-container`, so setPaneVisible keeps its monopoly.
  { file: 'public/js/setup-mac-permissions.js', match: "t.classList.toggle('active', t.dataset.tab === target)", reason: 'Setup → Permissions dialog tab button (.setup-tab), not a session container' },
  { file: 'public/js/setup-mac-permissions.js', match: "panel.classList.add('active')", reason: 'Setup → Permissions dialog panel, a non-session special panel' },
];

test('no site other than setPaneVisible toggles .active on a session container', () => {
  const sources = readSources();
  const offenders = [];
  const allowlistRemaining = new Map(
    ACTIVE_CLASS_TOGGLE_ALLOWLIST.map((entry, index) => [index, 0]),
  );

  for (const { path: filePath, text } of sources) {
    let scoped = text;
    if (filePath === INDEX_HTML_PATH) {
      const span = functionSpan(text, 'setPaneVisible');
      scoped = withoutSpan(text, span);
    }
    const rel = relPath(ROOT, filePath);
    const applicableAllowlist = ACTIVE_CLASS_TOGGLE_ALLOWLIST
      .map((entry, index) => ({ ...entry, index }))
      .filter((entry) => entry.file === rel);

    const matches = scoped.match(ACTIVE_CLASS_TOGGLE_RE) || [];
    for (const matchText of matches) {
      const allowed = applicableAllowlist.find((entry) => entry.match === matchText);
      if (allowed) {
        allowlistRemaining.set(allowed.index, allowlistRemaining.get(allowed.index) + 1);
        continue;
      }
      offenders.push(`${rel}: unallowlisted ".active" toggle — ${matchText}`);
    }
  }

  // An allowlist entry that never matched means the code moved/changed underneath it —
  // fail loudly instead of letting the allowlist silently widen to cover nothing.
  for (const [index, count] of allowlistRemaining) {
    if (count === 0) {
      const entry = ACTIVE_CLASS_TOGGLE_ALLOWLIST[index];
      offenders.push(`stale allowlist entry never matched: ${entry.file} — ${entry.match}`);
    }
  }

  assert.deepEqual(offenders, [], offenders.join('\n'));
});

// A session .term-container
// must never carry an inline layout style. `.term-container` already gets
// `position: relative` from CSS and the hidden state is `.term-container.warm-retained-hidden
// { position: absolute; inset: 0; ... }`, but an inline style outranks BOTH class rules —
// so one redundant inline write (the old `s.container.style.position = 'relative';` in
// _ensureSearchBarForMode, index.html:30569) kept a hidden-but-warm container in
// #terminal-area's flex flow and halved every other session's pane (22 rows instead of 44).
// The patterns below require an explicit `<obj>.container.style` receiver, so the
// `container.style.cssText` / `container.style.display` writes on stream-view.js's local
// `.conversation-view` element are deliberately out of scope.
const INLINE_LAYOUT_STYLE_RE = /\b(?:s|surface|sess|session|state\.sessions\.get\([^)]*\))\??\.container\.style\.(?:position|display|inset|top|right|bottom|left|height|flex|cssText)\s*=/;
const INLINE_LAYOUT_SETPROPERTY_RE = /\b(?:s|surface|sess|session)\??\.container\.style\.setProperty\(\s*['"](?:position|display|inset|top|right|bottom|left|height|flex)['"]/;

test('no site writes an inline layout style on a session .term-container', () => {
  const sources = readSources();
  const hits = [];

  for (const { path: filePath, text } of sources) {
    const rel = relPath(ROOT, filePath);
    text.split('\n').forEach((line, index) => {
      if (INLINE_LAYOUT_STYLE_RE.test(line) || INLINE_LAYOUT_SETPROPERTY_RE.test(line)) {
        hits.push(`${rel}:${index + 1}`);
      }
    });
  }

  assert.deepEqual(hits, [], [
    'inline layout style written on a session .term-container:',
    ...hits.map((hit) => `  ${hit}`),
    'An inline style outranks the .term-container.warm-retained-hidden class rule (public/css/app.css),',
    "so an inline layout write keeps a hidden container in #terminal-area's flex flow and halves",
    "every other session's pane. Pane presentation has one owner (setPaneVisible); the container",
    'already gets position:relative from the .term-container rule.',
  ].join('\n'));
});
