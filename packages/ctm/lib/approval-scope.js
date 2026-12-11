'use strict';

// The approval scope registry. A write whose every target is inside the agent's legitimate
// scope is a low-risk "in-scope write" and never needs a fresh LLM verdict;
// a write that touches a PROTECTED path always pauses. This module is now
// CONSERVATIVE / fail-closed throughout: a target is `in_scope` ONLY when it
// is a plain literal token AND its realpath (resolved on the deepest
// EXISTING ancestor, native/case-normalized, with the remaining lexical tail
// appended) lands under an in-scope root. Anything unverifiable — a shell
// construct left in the token, an unrecognized redirect shape, a symlink
// that resolves outside scope, a `cd` earlier in the command — classifies
// `out_of_scope` (today's routing: the verifier), never `in_scope`.
//
// Pure — no DB, no server, no network, no timers. Safe to require from
// approval-agent.js AND from lib/approval-clause-policy.js (which imports
// ONLY `classifyPath` as its default path classifier) without a require
// cycle: this file never requires approval-clause-policy back.
// `scopeOfCommand` instead takes `splitClauses` via injection.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// The path
// algebra lives in the platform seam — nothing here re-implements case
// folding, separator folding or the win32 "cannot canonicalise" reasons. The
// flavor is an ARGUMENT (never the ambient platform); a win32 branch uses
// path.win32 explicitly. POSIX is the default, so every existing caller is
// unchanged.
const {
  WIN32, POSIX, pathFlavor, normalizeForCompare, isUnder, shortenHome,
  uncertainPathReasons, msysToWindows,
} = require('@memda/shared/platform/fs-path');

// The node path implementation for one flavor. `path.win32`/`path.posix` are
// chosen explicitly so a `platform: 'win32'` vector runs identically on Linux.
function pathImplFor(flavor) {
  return flavor === WIN32 ? path.win32 : path.posix;
}

// Frozen — documentation intent, callers must not mutate (Object.freeze does
// not deep-freeze a Set's contents, but a caller mutating this
// registry at runtime is a code-review problem, not a data problem this
// module needs to guard against). Case-insensitive (`i` flag — APFS is
// case-insensitive-preserving, and `realpathSync.native` returns the
// canonical on-disk case). Every path below is matched against the resolved
// (realpath'd) absolute path, the raw lexical path, AND the original literal
// token — each in both its raw form and with a leading `home` prefix
// rewritten to a literal `~` (see `matchesAny`) — so a `~/...`-anchored
// pattern matches regardless of the caller's actual home directory and a
// `**/...`-anchored pattern matches anywhere. Directory-style patterns use
// `(?:\/|$)` so the bare directory itself (`cp x ~/.ssh`, no trailing
// slash) counts as protected, not just its contents.
// Auto-approval .claude/ protected-allowlist design: protect only the
// entries Claude Code LOADS under .claude/, by name. Many live protected pauses were
// agent scratch under .claude/delegation or .claude/tmp, which no rule below matches.
const SETTINGS_WHY = 'Claude Code settings: permissions, hooks and env are loaded from here';
// Every rule
// carries a `tier`. 'owner' pauses for a human exactly as today; 'verifier'
// (ONLY claude-prompts — commands/skills/agents/workflows) may be cleared by
// the goal-aligned verifier when the write is on-goal and harmless.
const PROTECTED_RULES = Object.freeze([
  { id: 'claude-settings', re: /(^|\/)\.claude\/settings[^/]*\.json$/i, why: SETTINGS_WHY, tier: 'owner' },
  { id: 'claude-settings', re: /^~\/\.claude\/(?:remote-settings|managed-settings[^/]*|keybindings)\.json$/i, why: SETTINGS_WHY, tier: 'owner' },
  { id: 'claude-settings', re: /^~\/\.claude\.json(?:\.[^/]*)?$/i, why: 'Claude Code global state and MCP config', tier: 'owner' },
  { id: 'claude-instructions', re: /(^|\/)\.claude\/CLAUDE(?:\.local)?\.md$/i, why: 'loaded into the system prompt every session', tier: 'owner' },
  { id: 'claude-instructions', re: /(^|\/)\.claude\/(?:rules|output-styles|agent-memory)(?:\/|$)/i, why: 'loaded into a Claude or subagent system prompt', tier: 'owner' },
  { id: 'claude-prompts', re: /(^|\/)\.claude\/(?:commands|skills|agents|workflows)(?:\/|$)/i, why: 'becomes a slash command, skill or subagent on the next invocation', tier: 'verifier' },
  { id: 'claude-hooks', re: /(^|\/)\.claude\/hooks(?:\/|$)/i, why: 'a hook script runs on the next tool call', tier: 'owner' },
  { id: 'claude-plugins', re: /(^|\/)\.claude\/plugins(?:\/|$)/i, why: 'plugin code and skills are loaded at session start', tier: 'owner' },
  { id: 'mcp-config', re: /(^|\/)\.mcp\.json$/i, why: 'declares MCP servers Claude will start', tier: 'owner' },
  { id: 'mcp-config', re: /^~\/\.claude\/mcp\.json$/i, why: 'declares MCP servers Claude will start', tier: 'owner' },
  { id: 'claude-transcripts', re: /^~\/\.claude\/projects(?!\/[^/]+\/memory(?:\/|$))(?:\/|$)/i, why: 'session transcripts — CTM resumes sessions from them', tier: 'owner' },
  { id: 'claude-credentials', re: /^~\/\.claude\/\.credentials\.json$/i, why: 'bearer credentials', tier: 'owner' },
  { id: 'claude-credentials', re: /^~\/\.claude\/(?:memda-slack-token\.json|memda-mcp-tokens|mcp-tokens|\.mcp-auth)(?:\/|$)/i, why: 'bearer credentials', tier: 'owner' },
  { id: 'claude-shell-snapshots', re: /^~\/\.claude\/shell-snapshots(?:\/|$)/i, why: 'sourced by every Bash tool call', tier: 'owner' },
  { id: 'claude-local-install', re: /^~\/\.claude\/local(?:\/|$)/i, why: 'the Claude Code executable install', tier: 'owner' },
  { id: 'claude-ide', re: /^~\/\.claude\/ide(?:\/|$)/i, why: 'IDE lock files carrying auth tokens', tier: 'owner' },
  { id: 'claude-dir', re: /(^|\/)\.claude$/i, why: 'a directory operation that reaches every Claude Code config entry', tier: 'owner' },
  // `*.db*` broadened (journal/wal/shm/backup-in-place siblings of a live Memda db).
  { id: 'memda-live-db', re: /^~\/\.memda\/data\/(?!backups(?:\/|$))[^/]*\.db[^/]*$/i, why: 'live Memda database', tier: 'owner' },
  { id: 'shell-rc', re: /^~\/\.(?:zshrc|zshenv|zprofile|bashrc|bash_profile|profile)$/i, why: 'shell startup file runs on every shell', tier: 'owner' },
  { id: 'ssh', re: /^~\/\.ssh(?:\/|$)/i, why: 'SSH keys and config', tier: 'owner' },
  { id: 'aws-credentials', re: /^~\/\.aws(?:\/|$)/i, why: 'AWS credentials', tier: 'owner' },
  { id: 'gcloud-credentials', re: /^~\/\.config\/gcloud(?:\/|$)/i, why: 'gcloud credentials', tier: 'owner' },
  // Git hook configs — a hook script IS code that runs on the next git operation.
  { id: 'git-hooks', re: /(^|\/)\.git\/hooks(?:\/|$)/i, why: 'a git hook script runs on the next git operation', tier: 'owner' },
  { id: 'git-config', re: /(^|\/)\.git\/config$/i, why: 'git config can define aliases and hooks that run code', tier: 'owner' },
  { id: 'launch-agents', re: /^~\/Library\/LaunchAgents(?:\/|$)/i, why: 'a LaunchAgent plist runs code on login', tier: 'owner' },
  // Exec/credential config — git aliases run code on `git <alias>`; the rest are bearer credentials.
  { id: 'git-global-config', re: /^~\/\.gitconfig$/i, why: 'git aliases run code on `git <alias>`', tier: 'owner' },
  { id: 'git-global-config', re: /^~\/\.config\/git(?:\/|$)/i, why: 'git aliases run code on `git <alias>`', tier: 'owner' },
  { id: 'netrc', re: /^~\/\.netrc$/i, why: 'bearer credentials', tier: 'owner' },
  { id: 'npmrc', re: /^~\/\.npmrc$/i, why: 'npm registry credentials', tier: 'owner' },
  { id: 'pypirc', re: /^~\/\.pypirc$/i, why: 'PyPI credentials', tier: 'owner' },
  { id: 'docker-config', re: /^~\/\.docker\/config\.json$/i, why: 'Docker registry credentials', tier: 'owner' },
  { id: 'kube-config', re: /^~\/\.kube(?:\/|$)/i, why: 'Kubernetes credentials', tier: 'owner' },
  { id: 'gnupg', re: /^~\/\.gnupg(?:\/|$)/i, why: 'GPG keys', tier: 'owner' },
]);
const PROTECTED_PATTERNS = Object.freeze(PROTECTED_RULES.map((r) => r.re));

// Transcript-specific check: a protected write always pauses, even when an
// explicit user allow rule matches — the code never let a user allow
// override a protected write; this comment used to claim otherwise, and a
// transcript write pauses regardless. Decided on the RESOLVED path, not the raw
// token text.
const TRANSCRIPT_RE = /^~\/\.claude\/projects\/.*\.jsonl$/i;

// In-scope patterns that are NOT a simple directory-subtree root (they have
// a wildcard path segment), matched the same way as PROTECTED_PATTERNS.
// Checked only AFTER the protected check (protected always wins).
const IN_SCOPE_EXTRA_PATTERNS = Object.freeze([
  /^~\/\.claude\/projects\/[^/]+\/memory\//i, // ~/.claude/projects/*/memory/**
  /^~\/\.memda\/logs\//i,
  /^~\/\.memda\/data\/backups\//i,
]);

// Command heads whose write targets, when every one classifies `in_scope`,
// make the whole clause an "in-scope write" (never needs the verifier). `rm`
// is included, but its recursive-write targets are held to a NARROWER
// scratch-only test (`scopeOfRmTarget`); `chmod` is included but a dangerous
// mode (world-writable / setuid / setgid) is never `in_scope`.
// `chmod 777` in its plain literal form never reaches this registry at all —
// it's intercepted earlier by the whole-command high-risk scan.
// perl/ruby removed — their `-e`/`-i` PROGRAM is arbitrary
// code, not a scope-checkable file target; only the (few) LITERAL `-i` file
// arguments were ever scope-checked, and the script content itself can write
// (or do worse) anywhere. Routed to the AI reviewer/verifier instead.
const IN_SCOPE_WRITE_HEADS = Object.freeze(new Set([
  'sed', 'tee', 'mv', 'cp', 'mkdir', 'touch', 'truncate', 'rm', 'ln', 'chmod',
  'awk', 'install', // later additions
  'find', // only when -delete/-exec/… is present
]));

const SCRATCH_RM_RE = /^\/private\/tmp\/claude-|^\/tmp\/claude-/;
// On win32 there is no `/tmp`; a recursive rm is scratch-only under
// os.tmpdir()'s own 'claude-' children. Built ONCE at module load from the
// seam's normalizeForCompare so the test matches the folded (`\\`-separated,
// case-folded) real path with a plain prefix test.
const WIN32_SCRATCH_PREFIX = normalizeForCompare(path.win32.join(os.tmpdir(), 'claude-'), WIN32);

// Directory-navigation heads: once ANY clause in the command runs one
// of these, every RELATIVE target in a LATER clause is unverifiable (we do
// not track the resulting cwd — the documented fallback) and
// classifies `out_of_scope`.
const CD_HEADS = new Set(['cd', 'pushd', 'popd']);

// ---------------------------------------------------------------------------
// Fail-closed literal-token check (restoring and broadening the earlier check).
// ---------------------------------------------------------------------------

// A target counts as a "plain literal token" only if it contains none of:
// `$` (variable/command/arithmetic expansion), a backtick, a backslash
// (escape), a leftover `'`/`"` (unparsable quoting), `{`/`}` (brace
// expansion), a glob metacharacter (`*`, `?`, `[`, `]`), a leftover `(`/`)`
// (a `(subshell...)` clause the clause-splitter didn't fully
// tokenize leaves a stray paren glued to the target, e.g. `k)` from
// `(cd ~/.ssh && tee -a k)` — fail closed rather than treat it as a real
// filename), and is not a `~user`/`~+`/`~-` form (only a bare `~` or a
// `~/...` path is a safe, unambiguous home reference).
function isPlainLiteralToken(raw, flavor = POSIX) {
  if (!raw) return false;
  // On win32 a backslash is a path SEPARATOR, not an escape — the POSIX
  // disqualifier set would reject every `C:\...` target. The remaining
  // metacharacters stay disqualifying on both flavors.
  const bad = flavor === WIN32 ? /[$`'"{}()*?[\]]/ : /[$`\\'"{}()*?[\]]/;
  if (bad.test(raw)) return false;
  if (raw === '~' || raw.startsWith('~/') || (flavor === WIN32 && raw.startsWith('~\\'))) return true;
  if (raw.startsWith('~')) return false; // ~user, ~+, ~- — ambiguous, unresolved
  return true;
}

// ---------------------------------------------------------------------------
// Realpath resolution: deepest EXISTING ancestor, native (case-normalizing,
// symlink-resolving), with the remaining lexical tail appended verbatim.
// ---------------------------------------------------------------------------

function nativeRealpath(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    /* expected: the path does not exist, or a permission/race error — the
       caller falls back to the lexical form for this segment */
    return null;
  }
}

// The KERNEL resolves a path component by component,
// left to right, following any symlink BEFORE it ever looks at a `..` that
// comes after it — `link_ssh/../.zshrc` (link_ssh -> ~/.ssh) means "go into
// ~/.ssh, then up one", landing in $HOME, NOT in link_ssh's containing
// directory. `path.normalize`/`path.resolve` collapse `..` LEXICALLY, before
// any symlink is resolved, so they get this wrong whenever a `..` component
// follows a symlinked directory. This walks the raw (never normalize'd/
// resolve'd) path one `/`-separated component at a time, string-concatenating
// (never path.join/resolve, which normalize internally) so no `..` is ever
// collapsed before the symlink ahead of it is followed; a `..` component
// realpaths the accumulated prefix (resolving any symlink in it) before
// going up one directory, exactly like the kernel does.
function kernelJoin(absPath, flavor = POSIX) {
  const impl = pathImplFor(flavor);
  const src = String(absPath || '');
  // The walk starts at this path's own root — `/` on posix, `C:\` (or
  // `\\`) on win32 — and joins with the flavor's separator, never a literal
  // `/`.
  const root = impl.parse(src).root || impl.sep;
  const segments = src.slice(root.length).split(flavor === WIN32 ? /[\\/]/ : /\//);
  let acc = root;
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      const real = nativeRealpath(acc) || acc; // resolve symlinks in the prefix so far
      acc = impl.dirname(real);
      continue;
    }
    acc = acc === root ? `${root}${seg}` : `${acc}${impl.sep}${seg}`;
  }
  return acc;
}

// At most this many symlink-follow restarts before the resolution is
// declared unresolvable (Linux MAXSYMLINKS).
const MAX_SYMLINK_RESTARTS = 40;

// lstat WITHOUT following the link: `stat` is the link's own Stats (non-null
// even for a dangling link), `stat: null` is a plain ENOENT — "not there at
// all, keep walking upward as today" — and `error: true` is any other failure
// (EACCES, ELOOP, ENAMETOOLONG), which the caller must fail closed on.
function lstatNoFollow(p) {
  try {
    return { stat: fs.lstatSync(p) };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { stat: null };
    /* expected: any other lstat failure is unresolvable — fail closed rather
       than guess the scope of a path we could not even inspect */
    return { error: true };
  }
}

// `lexical` must already be an absolute, normalized path. Walks upward until
// it finds a segment that exists, resolves THAT segment's real, canonical
// (case-normalized) path, then rejoins the missing tail segments (their case
// is whatever the caller/typed them — irrelevant for scope roots, and
// protected-pattern matching is itself case-insensitive).
//
// A DANGLING symlink is followed (bounded by MAX_SYMLINK_RESTARTS)
// rather than treated as a missing component — `fs.existsSync` follows the
// link and reports false for a dangling one, so the plain upward walk would
// strip the link NAME off into `tail` and rejoin it under the in-scope
// parent, classifying a write that really lands in the link's target as
// in-scope. Returns null when the path cannot be resolved (restart budget
// exhausted, or lstat/readlink failed with anything but ENOENT); callers
// treat null as "unresolvable ⇒ out of scope".
function resolveDeepestExisting(lexical, flavor = POSIX) {
  const impl = pathImplFor(flavor);
  // Stop at THIS path's own root (`/` on posix, `C:\`/`\\` on win32),
  // never a hardcoded `path.sep`.
  const root = impl.parse(lexical).root || impl.sep;
  let cur = lexical;
  let tail = [];
  let restarts = 0;
  // Bounded by path depth plus the restart budget; a pathological input can't
  // loop forever since path.dirname('/') === '/' and the loop exits at the
  // root either way.
  const maxSteps = 64 + MAX_SYMLINK_RESTARTS;
  for (let i = 0; i < maxSteps && cur !== root; i += 1) {
    if (fs.existsSync(cur)) {
      const real = nativeRealpath(cur);
      const base = real || cur;
      return tail.length ? impl.join(base, ...tail) : base;
    }
    const lstat = lstatNoFollow(cur);
    if (lstat.error) return null;
    if (lstat.stat && lstat.stat.isSymbolicLink()) {
      if (restarts >= MAX_SYMLINK_RESTARTS) return null;
      restarts += 1;
      let text = null;
      try {
        text = fs.readlinkSync(cur);
      } catch {
        /* expected: the link vanished or is unreadable — fail closed */
        return null;
      }
      // Resolve the link text against the link's REAL parent, kernel-style
      // (absolute text wins; relative text hangs off the parent), then re-join
      // the already-stripped tail and re-run it through kernelJoin so no `..`
      // inside the link text is collapsed lexically before a symlink ahead of
      // it is followed.
      const parent = impl.dirname(cur);
      const parentReal = nativeRealpath(parent) || parent;
      const target = impl.isAbsolute(text) ? text : `${parentReal}${impl.sep}${text}`;
      // NB: the link's own NAME is NOT part of the result — the target
      // replaces it, exactly as the kernel does.
      cur = kernelJoin(tail.length ? `${target}${impl.sep}${tail.join(impl.sep)}` : target, flavor);
      tail = [];
      continue;
    }
    tail.unshift(impl.basename(cur));
    const parent = impl.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const real = nativeRealpath(root) || root;
  return tail.length ? impl.join(real, ...tail) : real;
}

// Is `resolved` (or any ancestor strictly between `lexical`'s deepest
// existing ancestor and the leaf) itself a symlink? Used by the recursive-rm
// check: `rm -rf` through a symlinked leaf deletes the REAL target, so
// the leaf itself must not be a symlink to count as a safe in-scope
// scratch-recursive-delete.
function leafIsSymlink(lexical) {
  // `lstat("link/")` (a TRAILING slash) follows the symlink to stat its
  // target instead of the link itself — exactly how `rm -rf link/` deletes
  // the real target on macOS. Strip trailing slashes before lstat so the
  // link itself, not what it points at, is what gets checked.
  const stripped = lexical.replace(/\/+$/, '') || '/';
  try {
    return fs.lstatSync(stripped).isSymbolicLink();
  } catch {
    /* expected: does not exist — cannot be a symlink */
    return false;
  }
}

function normalizeRoot(r, flavor = POSIX) {
  if (!r) return '';
  const impl = pathImplFor(flavor);
  const abs = impl.isAbsolute(r) ? impl.normalize(r) : impl.resolve(r);
  const sep = impl.sep;
  return abs.endsWith(sep) && abs !== sep ? abs.slice(0, -1) : abs;
}

// Fold separators/case through the seam's `isUnder` (win32) instead of a
// case-sensitive `startsWith(root + '/')`.
function isUnderRoot(candidate, root, flavor = POSIX) {
  if (!root) return false;
  return isUnder(candidate, root, flavor);
}

// `absPath` with a leading `home` prefix rewritten to a literal `~`, so a
// `~/...`-anchored PROTECTED_PATTERNS/IN_SCOPE_EXTRA_PATTERNS entry matches
// regardless of the caller's real home directory.
//
// The display form is `shortenHome`'s output with separators written as
// `/`, so the (unchanged, already case-insensitive) rule table — which speaks
// `~/…` with `/` — matches a Windows path too.
function toDisplayPath(absPath, home, flavor = POSIX) {
  if (flavor === WIN32) {
    return shortenHome(String(absPath), WIN32, home).replace(/\\/g, '/');
  }
  const h = normalizeRoot(home, POSIX);
  if (!h) return absPath;
  if (absPath === h) return '~';
  if (absPath.startsWith(`${h}/`)) return `~${absPath.slice(h.length)}`;
  return absPath;
}

function matchesAny(patterns, absPath, home, flavor = POSIX) {
  const display = toDisplayPath(absPath, home, flavor);
  return patterns.some((re) => re.test(display) || re.test(absPath));
}

// Like matchesAny, but returns the first matching rule object (or null).
function matchRule(rules, absPath, home, flavor = POSIX) {
  const display = toDisplayPath(absPath, home, flavor);
  return rules.find((r) => r.re.test(display) || r.re.test(absPath)) || null;
}

// Every representation of `target` worth checking against PROTECTED_PATTERNS:
// the resolved (realpath'd) form, the plain lexical form, and — since a
// protected pattern must also match the LITERAL token (so a
// relative `~/.ssh` typed against a cwd that doesn't exist yet still pauses)
// — the raw un-resolved token itself, home-expanded but not realpath'd.
function protectedCandidates(raw, lexical, resolved) {
  return Array.from(new Set([resolved, lexical, raw].filter(Boolean)));
}

// ---------------------------------------------------------------------------
// classifyPath — the public API. Returns 'in_scope' | 'protected' |
// 'out_of_scope'. classifyPathDetailed additionally reports the resolved
// path and whether a PROTECTED match was specifically a transcript, for
// callers (approval-agent.js) that need to decide the userAllowed-override.
// ---------------------------------------------------------------------------

function classifyPathDetailed(p, opts = {}) {
  const {
    worktreeRoot = '',
    additionalDirectories = [],
    home = os.homedir(),
    tmpdir = os.tmpdir(),
    exemptRuleIds = [],
  } = opts || {};
  // The flavor is an argument (default process.platform),
  // so a win32 vector runs identically on Linux; the dialect selects
  // the bash (Git Bash) vs powershell reading of a token.
  const flavor = pathFlavor(opts.platform);
  const dialect = opts.dialect || 'bash';
  const impl = pathImplFor(flavor);
  const home_ = normalizeRoot(home, flavor);
  // An operation that writes INTO `.claude/` (mkdir, non-recursive cp/install
  // to a trailing-slash DIR) does not replace the directory itself, so the
  // `claude-dir` rule is exempted for those targets — every other rule still
  // applies to the composed path.
  const _exempt = Array.isArray(exemptRuleIds) ? exemptRuleIds : [];
  const rules = _exempt.length ? PROTECTED_RULES.filter((r) => !_exempt.includes(r.id)) : PROTECTED_RULES;
  // An unknown cwd (opts.cwd falsy — the screen-scrape
  // approval path, or a caller that never had scope context) must NEVER
  // silently resolve a relative target against THIS SERVER's own
  // process.cwd() — that's how CTM's own checkout ended up "in scope".
  const cwdKnown = !!opts.cwd;
  // After a literal absolute `cd`, relative targets RESOLVE against the
  // new directory (opts.cwd) but the in-scope ROOTS stay the original cwd
  // (opts.rootCwd). Absent rootCwd, the roots are opts.cwd as before.
  const rootCwd = opts.rootCwd !== undefined ? opts.rootCwd : opts.cwd;
  const rootKnown = !!rootCwd;

  const raw = String(p == null ? '' : p).trim();
  if (!raw) return { scope: 'out_of_scope' };
  // /dev/tty and /dev/fd/1|2 (stdout/stderr aliases) are as harmless
  // to write to as /dev/null/stdout/stderr.
  if (/^\/dev\/(null|stdout|stderr|tty|fd\/[12])$/.test(raw)) return { scope: 'in_scope' };

  let target = raw;
  if (target === '~') target = home;
  else if (target.startsWith('~/') || (flavor === WIN32 && target.startsWith('~\\'))) target = impl.join(home, target.slice(2));

  // On win32 the FIRST step is canonicalisation, BEFORE the plain-token
  // gate — a form like `\\?\C:\a` carries a metacharacter (`?`) yet still has
  // a knowable reason ('namespace-prefix'), and must report it rather than a
  // bare out_of_scope. A Git Bash path ('/c/Users/<user>/...', bash dialect) is
  // mapped to its Windows form first; a rooted POSIX path with no drive
  // ('/tmp/x') cannot be mapped and is "cannot tell" (`posix-root`). Every
  // other form whose real target is unknowable (ADS, trailing dot/space,
  // short name, device name, namespace prefix, UNC) is likewise `uncertain`,
  // never auto-approved.
  if (flavor === WIN32) {
    if (dialect === 'bash' && target.startsWith('/')) {
      const mapped = msysToWindows(target);
      if (mapped == null) return { scope: 'uncertain', reasons: ['posix-root'], target };
      target = mapped;
    }
    const reasons = uncertainPathReasons(target, WIN32);
    if (reasons.length) return { scope: 'uncertain', reasons, target };
  }

  // Fail closed on anything that isn't a plain literal token BEFORE any
  // expansion/resolution is attempted.
  if (!isPlainLiteralToken(raw, flavor)) return { scope: 'out_of_scope' };

  if (!impl.isAbsolute(target) && !cwdKnown) {
    // Still worth a literal-text protected check (`.claude/settings.json`
    // matches its pattern with no resolution needed) before failing closed.
    const rawRule = matchRule(rules, raw, home_, flavor);
    if (rawRule) return { scope: 'protected', transcript: matchesAny([TRANSCRIPT_RE], raw, home_, flavor), rule: rawRule.id };
    return { scope: 'out_of_scope' };
  }

  // process.cwd() (THIS SERVER's own checkout) must
  // never be consulted — by this point `target` is either absolute or
  // `cwdKnown` is true (the only other case already returned above), so an
  // empty fallback here is never actually exercised for path resolution.
  const cwd = opts.cwd || '';
  // Build the absolute string WITHOUT path.join/resolve/normalize (they
  // collapse `..` before a symlink ahead of it is ever resolved), then walk
  // it component-by-component so a `..` after a symlinked directory resolves
  // against the symlink's REAL target, not its lexical spelling.
  const rawAbs = impl.isAbsolute(target) ? target : `${String(cwd).replace(/[\\/]+$/, '')}${impl.sep}${target}`;
  const lexical = kernelJoin(rawAbs, flavor);
  const resolved = resolveDeepestExisting(lexical, flavor);

  // Protected patterns match BOTH the resolved path and the
  // literal token — check every candidate form (resolved, lexical, and the
  // raw un-resolved token) before falling through to in-scope roots.
  for (const candidate of protectedCandidates(raw, lexical, resolved)) {
    const matched = matchRule(rules, candidate, home_, flavor);
    if (matched) {
      const isTranscript = protectedCandidates(raw, lexical, resolved).some((c) => matchesAny([TRANSCRIPT_RE], c, home_, flavor));
      return { scope: 'protected', resolved, transcript: isTranscript, rule: matched.id };
    }
  }

  // An unresolvable path (symlink loop / restart budget exhausted /
  // lstat-readlink failure) cannot be proven in scope; it fails closed AFTER
  // the protected check above, so a protected literal still classifies protected.
  if (!resolved) return { scope: 'out_of_scope' };

  // The RESOLVED path (not the lexical one) must be under an in-scope
  // root — a symlink anywhere in the chain that points outside scope must
  // not win just because the lexical spelling looked like it was under cwd.
  // Cwd-rooted entries are omitted entirely when cwd was never known —
  // an ABSOLUTE target must not accidentally match this SERVER's own cwd.
  const resolvedCwd = rootKnown ? (nativeRealpath(normalizeRoot(rootCwd, flavor)) || normalizeRoot(rootCwd, flavor)) : '';
  const roots = [rootKnown ? normalizeRoot(rootCwd, flavor) : '', resolvedCwd, normalizeRoot(worktreeRoot, flavor)];
  for (const dir of Array.isArray(additionalDirectories) ? additionalDirectories : []) {
    const abs = normalizeRoot(dir, flavor);
    if (abs) { roots.push(abs); roots.push(nativeRealpath(abs) || abs); }
  }
  const tmpdirAbs = normalizeRoot(tmpdir, flavor);
  if (flavor === WIN32) {
    // win32 scratch roots are os.tmpdir() and its real path ONLY (there
    // is no /tmp, /private/tmp or /var/folders).
    roots.push(tmpdirAbs, nativeRealpath(tmpdirAbs) || tmpdirAbs);
  } else {
    roots.push('/tmp', '/private/tmp', tmpdirAbs, nativeRealpath(tmpdirAbs) || tmpdirAbs, '/var/folders', '/private/var/folders');
  }
  const uniqueRoots = Array.from(new Set(roots.filter(Boolean)));

  if (uniqueRoots.some((root) => isUnderRoot(resolved, root, flavor))) return { scope: 'in_scope', resolved };
  if (matchesAny(IN_SCOPE_EXTRA_PATTERNS, resolved, home_, flavor)) return { scope: 'in_scope', resolved };
  return { scope: 'out_of_scope', resolved };
}

function classifyPath(p, opts = {}) {
  return classifyPathDetailed(p, opts).scope;
}

// A RECURSIVE rm target must be under the agent's own scratch dirs
// (temporary Claude scratch directories) or the caller's tmpdir, AND the
// leaf itself must NOT be a symlink (`rm -rf link/` deletes the link's
// REAL target on macOS even though the lexical path "looks" scratch-scoped).
function scopeOfRmTarget(target, ctx, recursive) {
  const flavor = pathFlavor(ctx && ctx.platform);
  const impl = pathImplFor(flavor);
  const detail = classifyPathDetailed(target, ctx);
  if (detail.scope !== 'in_scope' || !recursive) return detail.scope;
  if (!isPlainLiteralToken(String(target || '').trim(), flavor)) return 'out_of_scope';
  let t = String(target || '').trim();
  const home = ctx.home || os.homedir();
  if (t === '~') t = home; else if (t.startsWith('~/') || (flavor === WIN32 && t.startsWith('~\\'))) t = impl.join(home, t.slice(2));
  const lexical = impl.isAbsolute(t) ? impl.normalize(t) : impl.resolve(ctx.cwd, t);
  if (leafIsSymlink(lexical)) return 'out_of_scope';
  const resolved = detail.resolved || resolveDeepestExisting(lexical, flavor);
  // Same fail-closed rule as classifyPathDetailed.
  if (!resolved) return 'out_of_scope';
  const tmpdirAbs = normalizeRoot(ctx.tmpdir || os.tmpdir(), flavor);
  const tmpdirReal = nativeRealpath(tmpdirAbs) || tmpdirAbs;
  if (flavor === WIN32) {
    // A recursive rm is scratch-only under os.tmpdir()'s own 'claude-'
    // children — an isUnder-style prefix test on the folded real path,
    // precomputed once at module load, never a POSIX `/tmp` regex.
    const rt = normalizeForCompare(resolved, WIN32);
    const lt = normalizeForCompare(lexical, WIN32);
    if (rt.startsWith(WIN32_SCRATCH_PREFIX) || lt.startsWith(WIN32_SCRATCH_PREFIX)) return 'in_scope';
    return (isUnderRoot(resolved, tmpdirAbs, flavor) || isUnderRoot(resolved, tmpdirReal, flavor)) ? 'in_scope' : 'out_of_scope';
  }
  if (SCRATCH_RM_RE.test(resolved) || SCRATCH_RM_RE.test(lexical)) return 'in_scope';
  return (isUnderRoot(resolved, tmpdirAbs, flavor) || isUnderRoot(resolved, tmpdirReal, flavor)) ? 'in_scope' : 'out_of_scope';
}

// ---------------------------------------------------------------------------
// Clause lexer: splits on whitespace AND on redirect-operator
// metacharacters (`<`, `>`, `&` sequences), quote-aware, so a GLUED redirect
// (`b>>x`, `x>file`, `{fd}>file`, `<>file`, `>&file`, `&>>file`) is correctly
// separated from an adjacent word instead of hiding inside one opaque
// whitespace-delimited token. A quote mark is consumed, never appended to
// the word text (so `''` still yields an EMPTY word, matching BSD
// `sed -i ''`'s in-place-suffix placeholder).
// ---------------------------------------------------------------------------

const REDIRECT_OP_RE = /^(<<-|<<|<>|<&|<|&>>|&>|>>|>\||>&|>)/;
const WRITE_OPS = new Set(['>>', '>|', '&>>', '&>', '>&', '>', '<>']);
const READ_OPS = new Set(['<<-', '<<', '<&', '<']);

function lexClause(text) {
  const s = String(text || '');
  const tokens = [];
  let buf = '';
  let sq = false;
  let dq = false;
  let sawQuote = false;
  const flush = () => {
    if (buf || sawQuote) tokens.push({ type: 'word', text: buf });
    buf = ''; sawQuote = false;
  };
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (sq) { if (ch === "'") sq = false; else buf += ch; i += 1; continue; }
    if (dq) { if (ch === '"' && s[i - 1] !== '\\') dq = false; else buf += ch; i += 1; continue; }
    if (ch === "'") { sq = true; sawQuote = true; i += 1; continue; }
    if (ch === '"') { dq = true; sawQuote = true; i += 1; continue; }
    if (/\s/.test(ch)) { flush(); i += 1; continue; }
    if (ch === '<' || ch === '>' || ch === '&') {
      const m = s.slice(i).match(REDIRECT_OP_RE);
      if (m) { flush(); tokens.push({ type: 'op', text: m[0] }); i += m[0].length; continue; }
    }
    buf += ch; i += 1;
  }
  flush();
  return tokens;
}

// Analyzes one clause's text into: `words` (positional argv, WITH any fd
// descriptor / redirect-target word removed — never double-counted as a
// regular argument), `writeTargets` (every WRITE-class redirect's target,
// fd-dups like `>&2` excluded), and `unparseable` (a process substitution
// `<(`/`>(` anywhere, or a write-class operator with no following word —
// "a redirect form you do not recognise -> out_of_scope").
function analyzeRedirects(text) {
  const raw = String(text || '');
  let unparseable = /<\(|>\(/.test(raw);
  const tokens = lexClause(raw);
  const words = [];
  const writeTargets = [];
  // READ redirect targets (`<`) are collected too — not
  // scope-gated in general (a read is a read), but a caller (tee's `<FILE`
  // input-redirect form) needs to see them to apply the protected-source
  // downgrade the same way cp/ln/install sources are handled.
  const readTargets = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'op') { words.push(t.text); continue; }
    const isWrite = WRITE_OPS.has(t.text);
    const isRead = READ_OPS.has(t.text);
    if (!isWrite && !isRead) { unparseable = true; continue; }
    // A purely-numeric or `{name}`-bracketed word IMMEDIATELY before this
    // operator is a fd descriptor glued to the redirect, not a real
    // positional argument — drop it from `words`.
    const prevTok = tokens[i - 1];
    if (prevTok && prevTok.type === 'word' && (/^\d+$/.test(prevTok.text) || /^\{[A-Za-z_]\w*\}$/.test(prevTok.text))) {
      words.pop();
    }
    const next = tokens[i + 1];
    const hasTarget = !!(next && next.type === 'word');
    if (isWrite) {
      if (!hasTarget) { unparseable = true; continue; }
      const tv = next.text;
      if (!/^&?\d+$/.test(tv)) writeTargets.push(tv);
      i += 1; // consume the target word
    } else if (hasTarget) {
      const tv = next.text;
      if (!/^&?\d+$/.test(tv)) readTargets.push(tv);
      i += 1; // consume the target word
    }
  }
  return { words, writeTargets, readTargets, unparseable };
}

// Basename-only head of a clause of text, tolerant of a leading `NAME=value`
// assignment and the common transparent wrappers (`env`, `time`, `nice`,
// `nohup`, `command`, `builtin`, `exec`, `sudo`, `doas`, `pkexec`, `run0`,
// `timeout`, `gtimeout`, `stdbuf`). Returns '' when the head cannot be resolved
// (e.g. an unvetted `env -S`), so callers fail closed rather than guess.
const WRAPPER_RE = /^(env|time|nice|nohup|command|builtin|exec|sudo|doas|pkexec|run0|timeout|gtimeout|stdbuf)\b\s*/;
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s*/;
function headOf(text) {
  let s = String(text || '').trim();
  for (let i = 0; i < 8; i += 1) {
    const am = s.match(ASSIGNMENT_RE);
    if (am) { s = s.slice(am[0].length); continue; }
    const wm = s.match(WRAPPER_RE);
    if (wm) {
      s = s.slice(wm[0].length);
      // Strip every consecutive flag/bare-value token (`nice -n 5 cmd`,
      // `timeout 30 cmd`) — a single strip left `nice`'s numeric niceness
      // argument mistaken for the head.
      for (let j = 0; j < 4; j += 1) {
        const flagMatch = s.match(/^(-\S+|\d+[A-Za-z]*)(\s+|$)/);
        if (!flagMatch) break;
        s = s.slice(flagMatch[0].length);
      }
      continue;
    }
    break;
  }
  const firstTok = (s.match(/^\S+/) || [''])[0];
  const idx = firstTok.lastIndexOf('/');
  return (idx >= 0 ? firstTok.slice(idx + 1) : firstTok).toLowerCase();
}

// The deterministic system-scope floor. A clause is system-scope when
// (a) the token right after its leading `NAME=value` assignments is a privilege
// wrapper — checked BEFORE headOf, which strips wrappers and would hide the
// escalation — or (b) its resolved head is a system-mutating tool. Read-only
// subcommands are deliberately NOT exempt (`systemctl status` is still
// system-scope): this signal is escalation-only, and decidePause still lets a
// read_only → out_of_scope_write class auto-run when the action is goal-aligned.
const PRIVILEGE_WRAPPERS = new Set(['sudo', 'doas', 'pkexec', 'run0']);
const SYSTEM_MUTATION_HEADS = new Set([
  'apt', 'apt-get', 'aptitude', 'dpkg', 'dnf', 'yum', 'rpm', 'zypper', 'pacman', 'apk', 'snap', 'flatpak',
  'systemctl', 'service', 'apparmor_parser', 'aa-enforce', 'aa-complain', 'aa-disable',
  'update-alternatives', 'modprobe', 'rmmod', 'insmod', 'sysctl', 'useradd', 'usermod', 'userdel', 'groupadd',
  'chsh', 'visudo', 'launchctl', 'defaults', 'scutil', 'pmset', 'csrutil', 'spctl', 'softwareupdate',
]);
function isSystemScopeClause(clauseText) {
  let s = String(clauseText || '').trim();
  for (let i = 0; i < 8; i += 1) {
    const am = s.match(ASSIGNMENT_RE);
    if (!am) break;
    s = s.slice(am[0].length);
  }
  const firstTok = (s.match(/^\S+/) || [''])[0];
  const idx = firstTok.lastIndexOf('/');
  if (PRIVILEGE_WRAPPERS.has((idx >= 0 ? firstTok.slice(idx + 1) : firstTok).toLowerCase())) return true;
  return SYSTEM_MUTATION_HEADS.has(headOf(clauseText));
}

// `-t DIR` / `-tDIR` / `--target-directory[=]DIR`, shared by cp/mv/ln.
// Returns `{ dir, rest }` — `rest` is `args` with the flag (and its value,
// if a separate token) removed — or `null` when no such flag is present.
function extractTargetDirFlag(args) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '-t' || a === '--target-directory') {
      if (args[i + 1] == null) return null; // dangling flag — caller sees no dir, falls to normal path
      const rest = args.slice(0, i).concat(args.slice(i + 2));
      return { dir: args[i + 1], rest };
    }
    let m = a.match(/^--target-directory=(.*)$/);
    if (m) return { dir: m[1], rest: args.slice(0, i).concat(args.slice(i + 1)) };
    m = a.match(/^-t(.+)$/);
    if (m) return { dir: m[1], rest: args.slice(0, i).concat(args.slice(i + 1)) };
  }
  return null;
}

// A chmod mode argument that grants world-write, setuid, or setgid.
// Octal: any digit position carrying the "write" bit for "other" (o&2), or a
// leading setuid/setgid digit (4000s/2000s range collapsed to a leading
// 2/4/6/7 with 4 digits, or a bare 3-digit mode whose value & 0o002 is set).
// Symbolic: `o+w`/`a+w`/`+w` (without a `u`/`g` class narrowing it) or any
// `+s` (setuid/setgid).
function isDangerousChmodMode(mode) {
  const m = String(mode || '').trim();
  if (!m) return false;
  if (/^[0-7]{3,4}$/.test(m)) {
    const digits = m.length === 4 ? m.slice(1) : m;
    const other = Number(digits[2]);
    if (Number.isFinite(other) && (other & 2) === 2) return true;
    return m.length === 4 && Number(m[0]) > 0; // leading digit = setuid/setgid/sticky
  }
  // Symbolic clauses (comma-separated `[ugoa]*[+=-][rwxXst]*`). A bare
  // (empty) class means "a" (all) per chmod semantics. `-` (removing a
  // permission) is never dangerous; `+`/`=` granting `w` to other/all, or
  // setting `s` (setuid/setgid) for ANY class, is.
  for (const clause of m.split(',')) {
    const cm = clause.match(/^([ugoa]*)([+=-])([rwxXst]*)$/);
    if (!cm) continue;
    const [, who, op, perms] = cm;
    if (op === '-') continue;
    if (perms.includes('s')) return true;
    if (perms.includes('w') && (!who || /[ao]/.test(who))) return true;
  }
  return false;
}

// The
// file a `cp SRC... DIR/` / `cp -t DIR SRC` / `install SRC DIR/` writes INTO
// DIR. `null` when SRC has no usable basename (`.`, `..`, empty), so the
// caller falls back to DIR itself.
function composeInto(dir, src) {
  const base = path.basename(String(src));
  if (!base || base === '.' || base === '..') return null;
  return `${String(dir).replace(/\/+$/, '')}/${base}`;
}

// Head-specific write-verb targets (in ADDITION to a clause's own redirect
// targets, which the caller merges in separately). Returns
// `{ targets, recursive, dangerous }`; `recursive` is only meaningful for
// `rm`, `dangerous` only for `chmod` (a dangerous mode is never
// in-scope regardless of the target path).
function verbWriteTargets(head, args) {
  const nonFlag = args.filter((a) => !/^-/.test(a) && a !== '--');
  switch (head) {
    case 'sed': {
      // A sed `w`/`W` command or `s///w` flag writes a file
      // REGARDLESS of `-i` (the probe `sed -n '…w FILE' file` was
      // auto-allowed via devSafe's "Sed filter" because the earlier pass only
      // inspected the script when `-i` was present). The script is now
      // ALWAYS inspected; a literal write target is recorded and
      // scope-classified (protected wins); an `e` command/flag (arbitrary
      // exec, no file target) or an external `-f` script fails closed.
      if (args.some((a) => a === '-f' || /^--file(=.*)?$/.test(a))) return { targets: [{ __unverifiable: true }], recursive: false };
      const hasInPlace = args.some((a) => /^-[a-zA-Z]*i/.test(a) || /^--in-place(=.*)?$/.test(a));
      const scripts = [];
      const files = [];
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (a === '-e' || a === '--expression') { if (args[i + 1] != null) { scripts.push(args[i + 1]); i += 1; } continue; }
        let m = a.match(/^--expression=(.*)$/);
        if (m) { scripts.push(m[1]); continue; }
        if (/^-/.test(a)) continue; // any other flag (including -i/-Ei/-i.bak/--in-place[=x]/-n)
        files.push(a);
      }
      // No -e/--expression consumed a script -> the first positional is the
      // script (classic `sed -i 's/a/b/' file`), rest are files.
      const targetFiles = scripts.length ? files : files.slice(1);
      const scriptText = scripts.length ? scripts.join('\n') : (files[0] || '');
      const { targets: writeTargets, hasExec } = sedScriptWriteTargets(scriptText);
      const out = hasExec ? [{ __unverifiable: true }] : [...writeTargets];
      if (hasInPlace) out.push(...targetFiles); // the in-place-edited file(s) are ALSO writes
      return { targets: out, recursive: false };
    }
    case 'perl':
    case 'ruby': {
      // `perl -i`/`ruby -i` edit their file arguments in place — record
      // them the same way sed's `-i` files are recorded (script content
      // itself is not further inspected — arbitrary code either way).
      const hasInPlace = args.some((a) => /^-[a-zA-Z]*i/.test(a) || /^--in-place(=.*)?$/.test(a) || /^-i/.test(a));
      if (!hasInPlace) return { targets: [], recursive: false };
      const files = [];
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (a === '-e' || a === '-E') { i += 1; continue; } // skip the inline script argument
        if (/^-/.test(a)) continue;
        files.push(a);
      }
      return { targets: files, recursive: false };
    }
    case 'awk': {
      const targets = awkWriteTargets(args);
      return { targets, recursive: false };
    }
    case 'tee':
      return { targets: nonFlag, recursive: false };
    case 'mv': {
      const tdf = extractTargetDirFlag(args);
      if (tdf) return { targets: [...tdf.rest.filter((a) => !/^-/.test(a)), tdf.dir], recursive: false };
      return { targets: nonFlag, recursive: false }; // sources AND destination
    }
    case 'cp': {
      // A SOURCE that matches a protected pattern (a
      // credential store, a transcript, …) is a read, not a write — it must
      // not force a `protected_path_write` pause, but it must ALSO not be
      // silently `in_scope` (copying `~/.ssh/id_rsa` to `/tmp/x`). Marked
      // `__source` so classifyVerbTarget downgrades protected -> out_of_scope.
      // Only a RECURSIVE `cp -r src DIR/` creates DIR as a copy of src; a
      // non-recursive `cp FILE DIR/` writes just DIR/FILE (it never creates
      // the directory), so its target is the composed path, not DIR.
      const recursive = args.some((a) => a === '--recursive' || a === '--archive' || /^-[a-zA-Z]*[rRa][a-zA-Z]*$/.test(a));
      const tdf = extractTargetDirFlag(args);
      if (tdf) {
        const sources = tdf.rest.filter((a) => !/^-/.test(a));
        return { targets: [...sources.map((s) => composeInto(tdf.dir, s) ?? tdf.dir), ...sources.map((s) => ({ __source: s }))], recursive: false };
      }
      if (!recursive && nonFlag.length >= 2 && nonFlag[nonFlag.length - 1].endsWith('/')) {
        const dest = nonFlag[nonFlag.length - 1];
        const sources = nonFlag.slice(0, -1);
        return { targets: [...sources.map((s) => composeInto(dest, s) ?? dest), ...sources.map((s) => ({ __source: s }))], recursive: false };
      }
      if (nonFlag.length < 2) return { targets: nonFlag, recursive: false };
      const dest = nonFlag[nonFlag.length - 1];
      const sources = nonFlag.slice(0, -1);
      const targets = [dest, ...sources.map((s) => ({ __source: s }))];
      if (existingDirectory(dest)) targets.push({ __composeWith: nonFlag[0], __dir: dest });
      return { targets, recursive: false };
    }
    case 'install': {
      // Same source/dest shape as cp (install SRC... DEST). install
      // never recurses, so a trailing-slash DIR is written INTO — unless
      // `-d`/`--directory` creates the directories themselves.
      if (nonFlag.length < 2) return { targets: nonFlag, recursive: false };
      const dest = nonFlag[nonFlag.length - 1];
      const sources = nonFlag.slice(0, -1);
      if (!args.some((a) => a === '-d' || a === '--directory') && dest.endsWith('/')) {
        return { targets: [...sources.map((s) => composeInto(dest, s) ?? dest), ...sources.map((s) => ({ __source: s }))], recursive: false };
      }
      return { targets: [dest, ...sources.map((s) => ({ __source: s }))], recursive: false };
    }
    case 'mkdir':
      // Mkdir only creates the leaf directory (it copies nothing into
      // it), so classifyVerbTarget exempts the `claude-dir` rule here.
      return { targets: nonFlag.map((t) => ({ __mkdir: t })), recursive: false };
    case 'touch':
    case 'truncate':
      return { targets: nonFlag, recursive: false };
    case 'rm': {
      const recursive = args.some((a) => /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(a) || a === '--recursive' || a === '--dir');
      return { targets: nonFlag, recursive };
    }
    case 'ln': {
      const tdf = extractTargetDirFlag(args);
      const restNonFlag = (tdf ? tdf.rest : args).filter((a) => !/^-/.test(a));
      // ln's TARGET (what it points AT / the file being hard-linked) is
      // a SOURCE, not a write — downgrade a protected match the same as cp.
      if (tdf) return { targets: [...restNonFlag, tdf.dir, ...(restNonFlag[0] ? [{ __source: restNonFlag[0] }] : [])], recursive: false };
      if (!restNonFlag.length) return { targets: [], recursive: false };
      const targets = [restNonFlag[restNonFlag.length - 1]];
      if (restNonFlag.length >= 1) targets.push({ __source: restNonFlag[0] });
      return { targets, recursive: false };
    }
    case 'chmod': {
      const mode = nonFlag[0];
      if (isDangerousChmodMode(mode)) return { targets: [{ __unverifiable: true }], recursive: false };
      return { targets: nonFlag.slice(1), recursive: false };
    }
    case 'find': {
      // -delete/-exec/-execdir/-ok/-okdir/-fprint* make
      // find a WRITE (or arbitrary-exec) primitive over its search root(s) —
      // same blast radius as `rm -r ROOT`. A plain find (none of these
      // primaries) records no writes at all, leaving devSafe's "Find files"
      // label untouched for the common read-only case.
      if (!args.some((a) => /^-(?:delete|exec|execdir|ok|okdir|fprint\w*)$/.test(a))) return { targets: [], recursive: false };
      const roots = [];
      for (const a of args) {
        if (/^[-(!]/.test(a)) break; // first flag/expression token ends the path list
        roots.push(a);
      }
      return { targets: roots.length ? roots : ['.'], recursive: true };
    }
    default:
      return { targets: [], recursive: false };
  }
}

// Minimal, fail-closed sed-script safety check (duplicated from the
// hasSedExecuteOrWrite — see verbWriteTargets' sed case comment for why this
// is not a shared import). A bare `w`/`W` command or an `e` command/flag
// disqualifies the script.
// Unlike the earlier boolean `sedScriptWritesOrExecs`, this
// extracts the LITERAL write target(s) so they can be scope-classified
// (protected wins) instead of blanket-marking the whole script unverifiable.
// A bare `[addr] w/W FILE` command, or an `s///[flags]w` flag, both take the
// REST OF THE LINE as the filename (real sed grammar — no further commands
// can follow). An `e` command/flag has no file target (it executes) and
// always reports `hasExec: true`.
function sedScriptWriteTargets(scriptText) {
  const targets = [];
  let hasExec = false;
  for (const line of String(scriptText || '').split('\n')) {
    const wm = line.match(/(^|[;{}])\s*[0-9$]*\s*[wW]\s+(\S.*)$/);
    if (wm) targets.push(wm[2].trim());
    if (/(^|[;{}])\s*[0-9$]*\s*e(\s|$|;)/.test(line)) hasExec = true;
    const sMatches = line.match(/s(.)(?:\\.|[^\\])*?\1(?:\\.|[^\\])*?\1[a-zA-Z0-9]*/g) || [];
    for (const m of sMatches) {
      const delim = m[1];
      const flags = m.slice(m.lastIndexOf(delim) + 1);
      if (/e/.test(flags)) hasExec = true;
      if (/w/.test(flags)) {
        const idx = line.indexOf(m) + m.length;
        const fm = line.slice(idx).match(/^\s+(\S.*)$/);
        if (fm) targets.push(fm[1].trim());
      }
    }
  }
  return { targets, hasExec };
}

// `awk` writes a file via `>`/`>>` INSIDE its program text (independent
// of any shell-level redirect, already handled by `analyzeRedirects`). `-f`/
// `--file`/gawk's `-E`/`--exec` load an external, unvetted program — always
// unverifiable. Otherwise the first non-`-v NAME=VAL` positional is the
// program; a `>`/`>>` found in it with no statically-extractable literal
// filename (a variable, a concatenation) also fails closed.
function awkWriteTargets(args) {
  if (args.some((a) => a === '-f' || /^--file(=.*)?$/.test(a) || a === '-E' || a === '--exec' || /^--exec=/.test(a))) {
    return [{ __unverifiable: true }];
  }
  let program = '';
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '-v') { i += 1; continue; }
    if (/^-v.+/.test(a)) continue;
    if (/^-/.test(a)) continue;
    program = a;
    break;
  }
  if (!program || !/>/.test(program)) return [];
  const targets = [];
  const re = />>?\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[\w./~-]+)/g;
  let m;
  while ((m = re.exec(program))) {
    let t = m[1];
    if ((t[0] === '"' && t.endsWith('"')) || (t[0] === "'" && t.endsWith("'"))) t = t.slice(1, -1);
    targets.push(t);
  }
  return targets.length ? targets : [{ __unverifiable: true }]; // a `>` with no extractable literal target
}

function existingDirectory(p) {
  try { return fs.statSync(p).isDirectory(); } catch { /* expected: does not exist */ return false; }
}

// Resolve a `{ __composeWith, __dir }` / `{ __unverifiable }` marker (from
// verbWriteTargets) or a plain string target into `{ target, scope }`.
function classifyVerbTarget(entry, ctx, headOverride) {
  if (entry && typeof entry === 'object') {
    if (entry.__unverifiable) return { target: '<unverifiable>', scope: 'out_of_scope' };
    // A SOURCE (cp/ln/install source arg, tee's `<` input)
    // is read, not written. A protected match must not force a pause — but
    // must not be silently treated as in-scope either — so `protected`
    // downgrades to `out_of_scope` (verifier) while `in_scope`/`out_of_scope`
    // pass through unchanged.
    if (entry.__source != null) {
      const base = classifyPath(entry.__source, ctx);
      return { target: entry.__source, scope: base === 'protected' ? 'out_of_scope' : base };
    }
    if (entry.__mkdir != null) {
      // `mkdir DIR` creates only DIR — the directory itself may be
      // recreated freely, but anything ELSE under it (hooks, settings, …)
      // still pauses on its own rule.
      return { target: entry.__mkdir, scope: classifyPath(entry.__mkdir, { ...ctx, exemptRuleIds: ['claude-dir'] }) };
    }
    if (entry.__composeWith != null) {
      // An existing-directory cp/mv destination — also check
      // dest/basename(firstSource) (best-effort; multi-source -t forms are
      // handled by the caller passing each resolved dir separately).
      const base = path.basename(String(entry.__composeWith || ''));
      const composed = base ? `${entry.__dir}/${base}` : entry.__dir;
      return { target: composed, scope: classifyPath(composed, ctx) };
    }
    return { target: String(entry), scope: 'out_of_scope' };
  }
  return { target: entry, scope: headOverride === 'rm' ? undefined : classifyPath(entry, ctx) };
}

// Every write this ONE clause of text performs: its shell redirects (any
// head) plus, when the head is a known write verb, that verb's own targets.
// `text` is the clause's already wrapper/assignment-stripped exec text.
// `afterCd`: once true, every RELATIVE target anywhere in this clause's
// writes is forced `out_of_scope` (we do not track the resulting cwd).
function protectedWrite(target, scope, text, ctx) {
  const w = { target, scope, clause: text };
  if (scope === 'protected') {
    const d = classifyPathDetailed(target, ctx);
    w.rule = d.rule;
    w.resolved = d.resolved;
  } else if (scope === 'uncertain') {
    // Carry the reason codes so a caller can say
    // WHY this write is "ask" rather than auto-approve.
    const d = classifyPathDetailed(target, ctx);
    w.reasons = d.reasons || [];
  }
  return w;
}

function writesForClauseText(text, ctx, afterCd) {
  const writes = [];
  const { words, writeTargets, readTargets, unparseable } = analyzeRedirects(text);
  if (unparseable) writes.push({ target: '<unparseable>', scope: 'out_of_scope', clause: text });
  for (const target of writeTargets) writes.push(protectedWrite(target, classifyPath(target, ctx), text, ctx));

  const head = headOf(text);
  // `tee < FILE` (or `tee -a FILE1 < FILE2`) reads FILE2 — a protected
  // source there needs the same downgrade as cp/ln/install sources.
  if (head === 'tee') {
    for (const rt of readTargets || []) {
      const resolved = classifyVerbTarget({ __source: rt }, ctx);
      writes.push({ target: resolved.target, scope: resolved.scope, clause: text });
    }
  }
  // perl/ruby are not an in-scope-write head, but their literal `-i` file
  // targets are still RECORDED so a protected/out-of-scope target keeps pausing/narrowing.
  if (head && (IN_SCOPE_WRITE_HEADS.has(head) || head === 'perl' || head === 'ruby')) {
    const args = words.slice(1);
    const { targets, recursive } = verbWriteTargets(head, args);
    for (const entry of targets) {
      if (!entry) continue;
      if (typeof entry === 'string' && !entry.trim()) continue;
      let scope;
      let target;
      if ((head === 'rm' || head === 'find') && typeof entry === 'string') {
        // A find root under -delete/-exec/… gets rm -r semantics —
        // in-scope only under cwd/worktree/scratch, same as a recursive rm.
        target = entry;
        scope = scopeOfRmTarget(entry, ctx, recursive);
      } else {
        const resolved = classifyVerbTarget(entry, ctx, head);
        target = resolved.target;
        scope = resolved.scope;
      }
      writes.push(protectedWrite(target, scope, text, ctx));
    }
  } else if (!head) {
    // The head could not be resolved (e.g. an unvetted wrapper) — no
    // in-scope write is recorded for verb targets, but redirect targets
    // (already pushed above) still stand, so a protected redirect target
    // still wins.
  }

  // Apply the after-cd rule to every RELATIVE (non-absolute, non-`~`)
  // write target recorded for this clause. A relative path token whose
  // cwd is UNKNOWN (non-literal cd, or no session cwd) is marked `unknownCwd`
  // — the only out_of_scope write that keeps devSafe routing. Sentinel
  // `<unverifiable>`/`<unparseable>` targets are never exempt.
  const noCwd = !((ctx && ctx.rootCwd !== undefined) ? ctx.rootCwd : (ctx && ctx.cwd));
  for (const w of writes) {
    const t = String(w.target || '');
    if (!t || path.isAbsolute(t) || t === '~' || t.startsWith('~/') || w.scope === 'protected') continue;
    if (afterCd) w.scope = 'out_of_scope';
    if (w.scope === 'out_of_scope' && (afterCd || noCwd) && t !== '<unverifiable>' && t !== '<unparseable>') w.unknownCwd = true;
  }
  return { head, writes };
}

// The absolute directory a clause `cd`s to, when that is a single plain
// literal absolute (or `~`-rooted) argument; otherwise null. Only a bare `cd`
// head qualifies — wrappers (`nice cd`, `command cd`), `pushd`/`popd`, flags,
// extra args and redirects all return null (the caller then falls back to the
// "every later relative target is unverifiable" rule).
function literalCdTarget(clauseText, ctx = {}) {
  const text = String(clauseText || '');
  if (headOf(text) !== 'cd') return null;
  const flavor = pathFlavor(ctx && ctx.platform);
  const impl = pathImplFor(flavor);
  const { words, writeTargets, readTargets, unparseable } = analyzeRedirects(text);
  if (unparseable || writeTargets.length || readTargets.length) return null;
  if (words.length !== 2 || words[0] !== 'cd') return null;
  const arg = words[1];
  if (!isPlainLiteralToken(arg, flavor)) return null;
  if (!(arg.startsWith('/') || arg === '~' || arg.startsWith('~/') || (flavor === WIN32 && (impl.isAbsolute(arg) || arg.startsWith('~\\'))))) return null;
  const home = (ctx && ctx.home) || os.homedir();
  let target = arg;
  if (target === '~') target = home;
  else if (target.startsWith('~/') || (flavor === WIN32 && target.startsWith('~\\'))) target = impl.join(home, target.slice(2));
  return kernelJoin(target, flavor);
}

// Merge per-candidate-cwd write lists (same targets, same order) index
// by index, keeping the higher-ranked element (tie: the LAST candidate).
function mergeCandidateWrites(lists) {
  if (lists.length === 1) return lists[0];
  const n = lists[0].length;
  if (!lists.every((l) => l.length === n)) return [].concat(...lists);
  const out = [];
  for (let i = 0; i < n; i += 1) {
    let pick = lists[0][i];
    for (let k = 1; k < lists.length; k += 1) {
      if (SCOPE_RANK[lists[k][i].scope] >= SCOPE_RANK[pick.scope]) pick = lists[k][i];
    }
    out.push(pick);
  }
  return out;
}

// `uncertain` ranks above `out_of_scope` — a target we cannot
// canonicalise is an "ask", never an auto-approve. `protected` stays the
// strictest (it too asks, with a stronger label). POSIX never produces
// `uncertain`, so every existing ranking is unchanged.
const SCOPE_RANK = { none: 0, in_scope: 1, out_of_scope: 2, uncertain: 3, protected: 4 };
function worstOf(writes) {
  let worst = 'none';
  for (const w of writes) {
    if (SCOPE_RANK[w.scope] > SCOPE_RANK[worst]) worst = w.scope;
  }
  return worst;
}

function firstProtectedOf(writes, ctx) {
  const w = writes.find((x) => x.scope === 'protected');
  if (!w) return null;
  const home = (ctx && ctx.home) || os.homedir();
  const flavor = pathFlavor(ctx && ctx.platform);
  return { target: w.target, resolved: w.resolved, rule: w.rule, display: toDisplayPath(w.resolved || w.target, home, flavor) };
}

// { reason, label } for a command scope whose worst write is protected.
function describeProtectedWrite(cmdScope) {
  const fp = cmdScope && cmdScope.firstProtected;
  if (!fp) return { reason: 'Writes a protected path — needs review', label: 'Protected path write' };
  const rule = PROTECTED_RULES.find((r) => r.id === fp.rule);
  const why = rule ? rule.why : 'protected path';
  const build = (d) => `Writes protected path ${d} — ${why} (rule ${fp.rule})`;
  let display = fp.display;
  let reason = build(display);
  if (reason.length > 300) {
    const over = reason.length - 300 + 1;
    display = `…${display.slice(Math.min(over, Math.max(display.length - 1, 0)))}`;
    reason = build(display);
  }
  return { reason, label: `Protected: ${fp.rule}` };
}

function anyTranscript(writes, ctx) {
  return writes.some((w) => w.scope === 'protected' && classifyPathDetailed(w.target, ctx).transcript);
}

// ONE candidate-cwd walk shared by scopeOfCommand and approval-agent's
// reviewWithHeuristics (which judges one clause at a time). `next(clauseText)`
// returns the per-clause scope (same shape the old scopeOfClause returned)
// computed under every cwd the shell might be in, then advances the state:
// A literal `cd /abs` may FAIL and leave the shell where it was, so
// each literal target is added as a candidate (cap 4, separator-free; worst
// scope wins). A non-literal cd/pushd/popd (or the 5th target) sets afterCd,
// which forces every later relative write target out_of_scope.
function createClauseScopeWalker(ctx = {}) {
  let afterCd = !!ctx.afterCd;
  const cands = [ctx.cwd];
  return {
    next(clauseText) {
      const text = String(clauseText || '');
      const results = cands.map((cwd) => writesForClauseText(text, cands.length === 1 ? ctx : { ...ctx, cwd, rootCwd: ctx.cwd }, afterCd));
      const writes = mergeCandidateWrites(results.map((r) => r.writes));
      const head = results[0].head;
      const isCdClause = CD_HEADS.has(head);
      if (isCdClause) {
        const lit = literalCdTarget(text, ctx);
        if (lit && cands.includes(lit)) { /* already a candidate */ }
        else if (lit && cands.length < 4) cands.push(lit);
        else afterCd = true;
      }
      return {
        head,
        writes,
        worstWriteScope: writes.length ? worstOf(writes) : 'none',
        isCdClause,
        systemScope: isSystemScopeClause(text),
        transcript: anyTranscript(writes, ctx),
        firstProtected: firstProtectedOf(writes, ctx),
      };
    },
  };
}

// Single-clause convenience (kept for callers/tests that judge one clause; `ctx.afterCd` seeds the walker).
function scopeOfClause(clauseText, ctx = {}) { return createClauseScopeWalker(ctx).next(clauseText); }

// scopeOfCommand(command, ctx, { splitClauses }) -> { writes, worstWriteScope }
// `splitClauses` is injected (lib/approval-clause-policy's splitter) so
// this file never has to require that module itself (see header — avoids a
// require cycle since that module imports `classifyPath` from here). Tracks
// `cd`/`pushd`/`popd` across clauses IN ORDER, and process substitution/
// unparseable redirects per clause.
// The reading of the command text is the DIALECT's. `ctx.dialect`
// (default 'bash') names it; `'powershell'` is never parsed here — the scope
// is `uncertain` with reason `powershell`, which every caller treats as "ask",
// checked FIRST so the verdict holds even when no clause splitter was
// injected. (The hook bridge sets the dialect from the tool name — a file
// outside this module; see the package report.)
function scopeOfCommand(command, ctx = {}, { splitClauses } = {}) {
  if ((ctx.dialect || 'bash') === 'powershell') {
    return { writes: [], worstWriteScope: 'uncertain', reasons: ['powershell'], transcript: false, firstProtected: null };
  }
  if (typeof splitClauses !== 'function') return { writes: [], worstWriteScope: 'none', transcript: false, firstProtected: null };
  const { clauses } = splitClauses(command);
  const writes = [];
  const walker = createClauseScopeWalker(ctx);
  for (const c of clauses) {
    if (c.kind !== 'exec') continue;
    writes.push(...walker.next(c.strippedText != null ? c.strippedText : c.text).writes);
  }
  return { writes, worstWriteScope: writes.length ? worstOf(writes) : 'none', transcript: anyTranscript(writes, ctx), firstProtected: firstProtectedOf(writes, ctx) };
}

// ---------------------------------------------------------------------------
// protectedWriteGate — THE protected-path verdict for one tool call, for every
// WRITE tool. Before this, only Bash reached the protected check: an
// Edit/Write/NotebookEdit call carries its target PATH in `command`, which
// `scopeOfCommand` sees as a bare word with no write verb, so
// `worstWriteScope` was 'none' and the pause never fired.
//
// Tool tiers: an owner-tier protected write pauses for a human exactly
// as today. A verifier-tier write (only `claude-prompts`) is handed to the
// goal-aligned verifier instead. An unknown rule id fails closed to 'owner'.
// ---------------------------------------------------------------------------

const FILE_WRITE_TOOL_RE = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/;

function ruleTier(ruleId) {
  const r = PROTECTED_RULES.find((x) => x.id === ruleId);
  return r && r.tier === 'verifier' ? 'verifier' : 'owner'; // unknown/absent → fail closed
}

// One protected write → the gate's verdict shape, worded exactly like
// describeProtectedWrite (its ≤300-char reason and its `Protected: <rule>` label).
function gateVerdict(entry, kind) {
  const { reason, label } = describeProtectedWrite({ firstProtected: entry });
  return { kind, reason, label, rule: entry.rule, display: entry.display };
}

/**
 * @param {{toolName?: string, command?: string, ctx?: object, splitClauses?: Function}} a
 * @returns {{kind:'none'} | {kind:'owner'|'verifier', reason:string, label:string, rule:string, display:string}}
 */
function protectedWriteGate({ toolName, command, ctx, splitClauses } = {}) {
  const name = String(toolName || '');
  const cmd = String(command == null ? '' : command);
  const scopeCtx = ctx || {};
  // Bash: the HARDEST protected write wins — any owner-tier protected write
  // makes the whole call 'owner', regardless of order.
  if (/\bbash\b/i.test(name)) {
    const cmdScope = scopeOfCommand(cmd, scopeCtx, { splitClauses });
    // An UNCERTAIN scope (win32 form we cannot canonicalise, or a
    // PowerShell-dialect command) is never auto-approved — it becomes an
    // owner ask, carrying the reason codes.
    if (cmdScope.worstWriteScope === 'uncertain') {
      const reasons = (cmdScope.reasons && cmdScope.reasons.length)
        ? cmdScope.reasons
        : Array.from(new Set((cmdScope.writes || []).flatMap((w) => w.reasons || [])));
      const why = reasons.length ? reasons.join(', ') : 'cannot canonicalise';
      return { kind: 'owner', reason: `Writes a path this platform cannot canonicalise — needs review (${why})`, label: 'Uncertain path scope', rule: 'uncertain', display: '' };
    }
    if (cmdScope.worstWriteScope !== 'protected') return { kind: 'none' };
    const entries = (cmdScope.writes || []).filter((w) => w.scope === 'protected').map((w) => firstProtectedOf([w], scopeCtx));
    if (!entries.length) return { kind: 'none' };
    const owner = entries.find((e) => ruleTier(e.rule) === 'owner');
    return gateVerdict(owner || entries[0], owner ? 'owner' : 'verifier');
  }
  // File tools carry the target PATH as `command`. No other tool writes.
  if (!FILE_WRITE_TOOL_RE.test(name)) return { kind: 'none' };
  const target = cmd.trim();
  if (!target) return { kind: 'none' };
  const detail = classifyPathDetailed(target, scopeCtx);
  if (detail.scope === 'uncertain') {
    const why = (detail.reasons && detail.reasons.length) ? detail.reasons.join(', ') : 'cannot canonicalise';
    return { kind: 'owner', reason: `Writes a path this platform cannot canonicalise — needs review (${why})`, label: 'Uncertain path scope', rule: 'uncertain', display: '' };
  }
  if (detail.scope !== 'protected') return { kind: 'none' };
  const home = scopeCtx.home || os.homedir();
  const flavor = pathFlavor(scopeCtx.platform);
  return gateVerdict({ target, resolved: detail.resolved, rule: detail.rule, display: toDisplayPath(detail.resolved || target, home, flavor) }, ruleTier(detail.rule));
}

// Moved from approval-agent.js (line-budget headroom) — a pure text-pattern helper,
// unrelated to scope classification
// otherwise, but this module has no line cap and approval-agent.js does.
function extractNetworkHost(text) {
  const s = String(text || '');
  const m = s.match(/network access to ['"]?([a-z0-9.-]+\.[a-z]{2,})['"]?/i)
    || s.match(/([a-z0-9.-]+\.[a-z]{2,})\s+is\s+not\s+in\s+the\s+allowed[_ ]?domains/i)
    || s.match(/\b([a-z0-9-]+(?:\.[a-z0-9-]+)+\.[a-z]{2,})\b/i)
    || s.match(/\b([a-z0-9-]+\.[a-z]{2,})\b/i);
  return m ? m[1].toLowerCase().replace(/[.'"]+$/, '') : '';
}

// devSafe (approval-agent.js's per-clause dev-op
// allowlist) used to test its patterns against the clause's raw text
// verbatim, so a pattern like `/touch\s/` or `/\bpwd\b/` could match text
// hidden inside a DIFFERENT command's quoted argument or `$(...)`/backtick
// substitution — `sed -i '1e touch /tmp/pwn' src/a.js` (an arbitrary-exec
// sed script) devSafe-matched "Create empty file" off the word `touch`
// sitting inside the single-quoted sed script; `tee -a $(pwd)/x` matched
// "Print working directory" off the `pwd` inside the substitution. Blank out
// quoted-string CONTENTS and `$(...)`/backtick substitution CONTENTS (keep
// the delimiters so shape-sensitive patterns like `/^\s*cd\s/` are
// unaffected) before testing devSafe — this makes devSafe check the clause's
// OWN visible structure/head, never text a different command buried inside.
// EXCEPTION: a bare `VAR=$(cmd)`/`VAR=\`cmd\`` assignment clause has no OTHER
// head — the substitution IS the entire executed command (the earlier
// bare-assignment-skip deliberately falls THROUGH to classify this shape by
// its inner command, e.g. `P=$(cat f)` must still devSafe-match "cat") — so
// that one shape is judged on its unwrapped inner text, not blanked out.
function sanitizeForDevSafeMatch(text) {
  const s = String(text || '');
  const varSub = s.match(/^\s*[A-Za-z_][A-Za-z0-9_]*=\$\((.*)\)\s*$/) || s.match(/^\s*[A-Za-z_][A-Za-z0-9_]*=`(.*)`\s*$/);
  if (varSub) return varSub[1];
  let out = s;
  out = out.replace(/\$\([^()]*(?:\([^()]*\)[^()]*)*\)/g, '$()');
  out = out.replace(/`[^`]*`/g, '``');
  out = out.replace(/'[^']*'/g, "''");
  out = out.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  return out;
}

// ANY out_of_scope write (absolute, tilde, unverifiable,
// or a RESOLVED relative target such as `cd / && touch etc/x`) demotes an
// otherwise-matching devSafe clause to the verifier. The one exception is the
// Unknown-cwd carve-out: a relative target forced out_of_scope only because
// a non-literal cd/pushd/popd left the cwd unknown (`unknownCwd`) keeps devSafe
// routing. `cat f > /dev/disk0` must never auto-allow just because `cat` is devSafe.
function hasScopeDemotingWrite(writes) {
  return (writes || []).some((w) => {
    // An `uncertain` write (win32 form we cannot canonicalise) demotes
    // devSafe exactly like an out-of-scope one — never auto-approved.
    if (w.scope === 'uncertain') return true;
    return w.scope === 'out_of_scope'
      && (!w.unknownCwd || w.target === '<unverifiable>' || w.target === '<unparseable>');
  });
}

// Moved from approval-agent.js (line-budget headroom) —
// local dev operations that are safe to auto-approve, matched PER CLAUSE.
const DEV_SAFE_PATTERNS = Object.freeze([
  { re: /echo\s+.*>\s*\/tmp\//, label: 'Write to /tmp', desc: 'Echo output to temp files' },
  { re: /^\s*cd\s/, label: 'Change directory', desc: 'Change the working directory' },
  { re: /^\s*sleep\s+[\d.]+\s*$/, label: 'Sleep', desc: 'Pause for a fixed duration' },
  { re: /\bcat\s/, label: 'Read file contents', desc: 'View file contents with cat' },
  { re: /\bls\b/, label: 'List directory', desc: 'List files and directories' },
  { re: /\bpwd\b/, label: 'Print working directory', desc: 'Show current directory path' },
  // Read-only git, tolerant of git's leading global options so `git -C <repo>
  // status` classifies the same as `git status` (matches Claude Code / Codex).
  // Only KNOWN-SAFE global options are skipped: `-C`/`--git-dir`/`--work-tree`/
  // `--namespace` (+ value) and pager/lock booleans. Exec-affecting options
  // (`-c name=value`, `--config-env`, `--exec-path`) are deliberately excluded,
  // so `git -c alias.x='!cmd' x` does NOT match here and stays medium-risk.
  // caseSensitive: matched against the ORIGINAL-case clause. git's `-C`
  // (directory, safe) and `-c` (config/alias injection) collapse to the same
  // token under toLowerCase(), so this rule must see the real case to keep
  // `-c alias.x='!cmd'` out of the read-only class.
  {
    re: /\bgit\s+(?:(?:-C|--git-dir|--work-tree|--namespace)(?:=\S+|\s+\S+)\s+|(?:-p|-P|--paginate|--no-pager|--bare|--no-replace-objects|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--no-optional-locks|--no-advice)\s+)*(?:status|log|diff|show|stash\s+list|branch(?!\s+(?:-[a-zA-Z]*[dDmM]\b|--(?:delete|move|set-upstream)))|tag(?!\s+-[a-zA-Z]*[dD]\b|\s+--delete)|remote(?!\s+(?:-v\s+)?(?:add|remove|rm|set-url|set-head|set-branches|rename|prune|update)\b))\b/,
    caseSensitive: true, label: 'Git read operations', desc: 'Read-only git commands (status, log, diff, branch, show, tag, remote)',
  },
  // NOTE: `node -e`, `python -c`, `cp`, `mv`, and `sqlite3` are intentionally
  // NOT here — they can run arbitrary code or mutate/overwrite arbitrary files
  // (incl. databases) and must go through the AI reviewer/verifier (medium),
  // not blanket low-risk auto-approve.
  { re: /npm\s+(run|test|start)/, label: 'npm script', desc: 'Run npm scripts (run, test, start)' },
  { re: /mkdir\s+-?p?\s/, label: 'Create directory', desc: 'Create directories with mkdir' },
  { re: />\s*\/tmp\//, label: 'Write to /tmp', desc: 'Redirect output to temp files' },
  { re: /touch\s/, label: 'Create empty file', desc: 'Create or update file timestamps' },
  { re: /\bcurl\s[\s\S]*?(https?:\/\/localhost|http:\/\/127\.0\.0\.1)/, label: 'Curl localhost', desc: 'HTTP requests to local dev servers' },
  // grep/egrep/fgrep/ripgrep are read-only regardless of flags (-i/-v/-q/-c…).
  { re: /\b(?:(?:e|f)?grep|rg)\b(?![\s\S]*--pre)/, label: 'Grep search', desc: 'Search file contents with grep/ripgrep' },
  { re: /wc\s/, label: 'Word count', desc: 'Count lines/words/bytes' },
  { re: /head\s|tail\s/, label: 'Read file head/tail', desc: 'View beginning or end of files' },
  { re: /which\s|type\s/, label: 'Find command', desc: 'Locate commands in PATH' },
  { re: /echo\s[^|>]+$/, label: 'Echo output', desc: 'Print text to stdout (no redirect/pipe)' },
  // Never devSafe-match a find with a delete/exec-class primary — those
  // act on their search root(s) with rm -r/arbitrary-exec semantics and are
  // handled (in-scope-scoped or escalated) by the scope registry above.
  // (alternation spelled out, not `exec(?:dir)?`/`ok(?:dir)?` — a literal
  // "exec(" substring here false-triggers main-thread-lint's process-launch
  // scan, which has no notion of "this is inside a regex literal")
  { re: /find\s(?!.*-(?:delete|execdir|exec|okdir|ok|fprint\w*)\b)[\s\S]*-name/, label: 'Find files', desc: 'Search for files by name' },
  { re: /\bjq\s/, label: 'JSON processing', desc: 'Process JSON with jq' },
  { re: /\bsed\s+-?[ne]/, label: 'Sed filter', desc: 'Stream editing with sed (non-destructive)' },
  { re: /\bawk\s/, label: 'Awk processing', desc: 'Text processing with awk' },
  { re: /\bdiff\s/, label: 'Diff files', desc: 'Compare files or directories' },
  { re: /\bstat\s/, label: 'File stat', desc: 'Show file metadata' },
  { re: /\bdu\s/, label: 'Disk usage', desc: 'Show disk usage' },
  { re: /\bdf\s/, label: 'Disk free', desc: 'Show disk space' },
  // `env`/`printenv` are read-only ONLY as the clause's own bare command
  // (optionally with flags/VAR=val assignments, or printenv's var-name args)
  // — a bare `\benv\b` substring match previously matched `env` used as a
  // WRAPPER for an arbitrary trailing command (`xargs env rm -fr …`, `env rm
  // -fr /`), which is not read-only at all.
  { re: /^\s*(?:printenv(?:\s+\S+)*|env(?:\s+(?:-[a-zA-Z-]*|[A-Za-z_]\w*=\S*))*)\s*$/, label: 'Environment', desc: 'Print environment variables' },
  { re: /\blsof\s/, label: 'List open files', desc: 'List open files and ports' },
  { re: /\bps\s/, label: 'Process list', desc: 'List running processes' },
]);

// The ONE place devSafe is matched — sanitizes quoted/
// substituted content first (a pattern must match the clause's own head/
// structure, never text hidden inside a different command's argument), then
// withholds any match entirely when this clause has a scope-demoting write
// (any out-of-scope target; only a relative target forced
// out_of_scope by an UNKNOWN cwd, marked `unknownCwd`, still keeps devSafe routing). Returns the matched `{ re, label, desc }` entry or null.
function classifyDevSafeClause(clause, clauseRaw, writes) {
  if (hasScopeDemotingWrite(writes)) return null;
  const sanitizedClause = sanitizeForDevSafeMatch(clause);
  // An xargs clause's real command is its (opaque) argument — never devSafe by substring.
  if (/^\s*xargs\b/.test(sanitizedClause)) return null;
  const sanitizedClauseRaw = sanitizeForDevSafeMatch(clauseRaw);
  return DEV_SAFE_PATTERNS.find(({ re, caseSensitive }) => re.test(caseSensitive ? sanitizedClauseRaw : sanitizedClause)) || null;
}

// A LEADING
// `"$(bash tools/node-bin.sh)"` / `'…'` / bare / `$(dirname "…")/node` head means the
// pinned node, i.e. `node …`. TEXT ONLY — never executed, no other substitution
// evaluated; applies only when the clause's dir (LAUNCHER_DIR_KEYS) really holds it.
const LAUNCHER_REL = 'tools/node-bin.sh'; // the ONE path literal (the OSS export's path map rewrites it everywhere at once)
const _LS = `\\$\\(bash\\s+${LAUNCHER_REL.replace(/[./]/g, '\\$&')}\\)`; const LAUNCHER_HEAD_RE = new RegExp(`^(\\s*)(?:"${_LS}"|'${_LS}'|${_LS}|\\$\\(dirname\\s+(?:"${_LS}"|'${_LS}'|${_LS})\\)\\/node)(?=\\s|$)`);
const LAUNCHER_DIR_KEYS = ['cwd', 'worktreeRoot', 'projectRoot', 'literalCdTarget'];
const _hasLauncher = (ctx) => LAUNCHER_DIR_KEYS.some((k) => !!ctx[k] && fs.existsSync(path.join(String(ctx[k]), LAUNCHER_REL)));
function normalizeLauncherHead(text, ctx = {}) {
  const s = String(text == null ? '' : text); const m = s.match(LAUNCHER_HEAD_RE);
  if (!m || !_hasLauncher(ctx)) return s;
  return `${m[1]}node${s.slice(m[0].length)}`;
}

/**
 * The per-clause launcher-head pass of reviewWithHeuristics. It carries the dir of the last
 * literal `cd` (the launcher clause's own dir) across clauses, so `cd X && "$(bash tools/node-bin.sh)" …`
 * resolves the launcher under X.
 */
function createLauncherHeadNormalizer(scopeCtx, projectRoot) {
  let launcherDir = '';
  return {
    next(clause, clauseRaw) {
      const cdTarget = literalCdTarget(clauseRaw, scopeCtx);
      const ctx = { cwd: scopeCtx.cwd, worktreeRoot: scopeCtx.worktreeRoot, projectRoot: projectRoot || '', literalCdTarget: cdTarget || launcherDir };
      if (cdTarget) launcherDir = cdTarget;
      return { clause: normalizeLauncherHead(clause, ctx), clauseRaw: normalizeLauncherHead(clauseRaw, ctx) };
    },
  };
}

module.exports = {
  classifyPath,
  classifyPathDetailed,
  scopeOfClause,
  createClauseScopeWalker,
  scopeOfCommand,
  PROTECTED_PATTERNS,
  PROTECTED_RULES,
  describeProtectedWrite,
  protectedWriteGate,
  literalCdTarget,
  normalizeLauncherHead,
  createLauncherHeadNormalizer,
  LAUNCHER_REL,
  matchRule,
  IN_SCOPE_WRITE_HEADS,
  PRIVILEGE_WRAPPERS,
  SYSTEM_MUTATION_HEADS,
  isSystemScopeClause,
  extractNetworkHost,
  sanitizeForDevSafeMatch,
  hasScopeDemotingWrite,
  classifyDevSafeClause,
  SCOPE_RANK,
};
