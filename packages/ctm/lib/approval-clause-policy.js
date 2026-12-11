'use strict';

// Per-clause user-allow matching + a read-only command class, so a
// compound Bash command whose EVERY executing clause is either covered by an
// explicit user allow rule or is itself read-only (in-scope redirects) never
// reaches the goal-aligned LLM verifier. Pure — no DB/server/timers — so it's
// unit-testable in isolation and safe to require from approval-agent.js
// without a cycle.
//
// `splitClauses` also owns the heredoc-opaque clause splitter that used to
// live inline in approval-agent.js's `_splitShellClauses` (moved, not
// duplicated) plus a NEW heredoc state: text between a `<<DELIM` header and
// its closing delimiter line is never itself an `exec` clause (so a heredoc
// body can't smuggle a command past clause matching), but stays fully
// visible to the caller's whole-command high-risk scan / blocklist, which
// operate on the raw command string, not these clauses.

// The full scope registry lives in lib/approval-scope.js (protected
// paths, in-scope roots, symlink/tmpdir resolution). Importing it here is
// safe — approval-scope.js never requires this module back (it takes
// splitClauses via injection instead), so there is no cycle.
const { classifyPath: defaultClassifyPath, scopeOfClause } = require('./approval-scope');

// Frozen (documentation intent — callers must not mutate).
// `grep`/`egrep`/`fgrep`/`rg` and `uniq` moved OUT of this unconditional
// set — ripgrep's `--pre`/`--pre-glob` runs an external program per file, and
// `uniq`'s second positional is an OUTFILE. See their predicates below.
const READ_ONLY_HEADS = Object.freeze(new Set([
  'ls', 'cat', 'echo', 'printf', 'pwd', 'head', 'tail',
  'wc', 'which', 'type', 'diff', 'stat', 'du', 'df',
  'cut', 'tr', 'jq', 'column', 'basename', 'dirname', 'realpath',
  'readlink', 'env', 'printenv', 'lsof', 'ps', 'pgrep', 'whoami', 'id',
  'uname', 'uptime', 'true', 'false', 'test', '[', 'md5', 'shasum',
  'sha256sum', 'strings', 'nl', 'rev', 'tac', 'fold', 'paste', 'comm',
  'join', 'expand', 'seq', 'yes',
]));
// `date`, `hostname`, `file` and `base64` moved OUT of the
// unconditional set — each has an argument shape that mutates or reads an
// arbitrary path (`date -s`/`--set` sets the system clock, `hostname NAME`
// renames the host, `file -C`/`--compile` writes a magic cache file,
// `base64 -o`/`--output` (BSD/macOS) writes an arbitrary file) — see their
// predicates below.
// `find`, `awk` and `sort` are READ_ONLY only conditionally:
// `find -exec`/`-execdir`/`-ok`/`-okdir` run an arbitrary
// command per match and `-delete` mutates (approval-agent.js's own
// classifyFindExecPolicy heuristic reviews the nested command in that case
// — this class fails closed and defers to it); an awk PROGRAM can shell out
// via `system(`/pipe-to-shell or write via `getline`/redirects; `sort -o`/
// `--output` writes a file, bypassing the shell-level redirect scope check.
function isReadOnlyFind(text) {
  // `-fprint`/`-fprint0`/`-fprintf` write the match list/formatted
  // output to an arbitrary file (unchecked by the shell-redirect scope scan),
  // and `-fls` writes an `ls`-style listing the same way.
  return !/-(?:exec|execdir|ok|okdir|delete|fprint\w*|fls)\b/.test(text);
}
function isReadOnlySort(text) {
  return !/(^|\s)(-o|--output)(\s|=|$)/.test(text);
}
// `date -s`/`--set` sets the system clock; `hostname NAME`
// (any positional argument, flags alone are fine) renames the host;
// `file -C`/`--compile` writes a magic cache file; `base64 -o`/`--output`
// (BSD/macOS base64 supports an output-file flag) writes an arbitrary file.
// All four are quote-aware token checks — a substring match on `-s` etc.
// inside an unrelated token (e.g. a filename) must not false-positive.
function isReadOnlyDate(text) {
  const tokens = tokenizeRespectingQuotes(text);
  return !tokens.some((t) => t === '-s' || t === '--set' || /^--set=/.test(t));
}
function isReadOnlyHostname(text) {
  const tokens = tokenizeRespectingQuotes(text);
  const idx = tokens.findIndex((t) => basename(t) === 'hostname');
  const rest = idx === -1 ? tokens : tokens.slice(idx + 1);
  return !rest.some((t) => !t.startsWith('-'));
}
function isReadOnlyFile(text) {
  const tokens = tokenizeRespectingQuotes(text);
  return !tokens.some((t) => t === '-C' || t === '--compile');
}
function isReadOnlyBase64(text) {
  const tokens = tokenizeRespectingQuotes(text);
  return !tokens.some((t) => t === '-o' || /^--output(=.*)?$/.test(t));
}
// Quoted spans (content between a matching pair of `'…'` or `"…"`), used to
// scan an awk/sed PROGRAM argument for dangerous constructs without also
// flagging an outer shell-level redirect that's already checked separately.
// Falls back to the whole text when nothing is quoted (fail closed).
function extractQuotedSpans(text) {
  const s = String(text || '');
  const spans = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "'" || ch === '"') {
      const q = ch;
      let j = i + 1;
      while (j < s.length && s[j] !== q) j += 1;
      spans.push(s.slice(i + 1, j));
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return spans.length ? spans : [s];
}
// `system(`/`getline`/a bare `|` or `>` inside the awk program can shell out
// or write a file; an outer shell-level redirect on the awk command itself
// is not in a quoted span and so is not flagged here (it's checked via
// extractRedirectTargets/classifyPath instead).
function isReadOnlyAwk(text) {
  // `-f`/`--file` (and gawk's `-E`/`--exec`) load an external,
  // unvetted program file — `-e`/inline program text is fine.
  const tokens = tokenizeRespectingQuotes(text);
  if (tokens.some((t) => t === '-f' || /^--file(=.*)?$/.test(t) || t === '-E' || t === '--exec' || /^--exec=/.test(t))) return false;
  const scanText = extractQuotedSpans(text).join('\n');
  return !/\bsystem\s*\(|\bgetline\b|[|>]/.test(scanText);
}
// Ripgrep's `--pre`/`--pre-glob` runs an external program on every
// searched file — grep/egrep/fgrep have no such flag, but are checked the
// same way for symmetry/fail-closed simplicity.
function isReadOnlyGrep(text) {
  return !/(^|\s)--pre(?:-glob)?(?:=|\s|$)/.test(text);
}
// Uniq's SECOND positional argument is an output file (`uniq IN OUT`).
function isReadOnlyUniq(text) {
  const tokens = tokenizeRespectingQuotes(text);
  const idx = tokens.findIndex((t) => basename(t) === 'uniq');
  const rest = (idx === -1 ? tokens : tokens.slice(idx + 1)).filter((t) => !/^-/.test(t));
  return rest.length <= 1;
}

// Wrappers transparent for head/rule matching — the real exec is whatever
// token follows (plus its own leading flags).
const WRAPPER_RE = /^(env|time|nice|nohup|command|timeout|gtimeout|stdbuf)\b\s*/;

const basename = (t) => { const s = String(t || ''); const idx = s.lastIndexOf('/'); return idx >= 0 ? s.slice(idx + 1) : s; };

// Git read-verb detection, copied (not imported — would cycle with
// approval-agent.js) from its sibling devSafe rule (~:1698), extended with
// more read verbs. Matched against ORIGINAL-case text:
// git's `-C` vs `-c` collapse under toLowerCase(), and `-c alias.x='!cmd'`
// must not read as read-only.
const GIT_READONLY_RE = /\bgit\s+(?:(?:-C|--git-dir|--work-tree|--namespace)(?:=\S+|\s+\S+)\s+|(?:-p|-P|--paginate|--no-pager|--bare|--no-replace-objects|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--no-optional-locks|--no-advice)\s+)*(?:status|log|diff|branch|show|tag|remote|rev-parse|ls-files|stash\s+list|describe|blame)\b/;
// The verb regex alone isn't enough — `git log --output=FILE` (also
// diff/show/format-patch) writes a file instead of printing to stdout, and
// `-o`/`--output-directory` on `format-patch` do the same. `-c core.pager=`/
// `core.sshCommand=`/`core.editor=`/`alias.*=` and `--exec-path` are already
// refused by GIT_READONLY_RE's own verb match failing (they don't fit the
// allowed prefix-option grammar before the verb) — checked here too, fail
// closed, in case a future verb loosens that grammar.
function isReadOnlyGit(text) {
  if (!GIT_READONLY_RE.test(text)) return false;
  if (/--output(?:-directory)?(?:=|\s)/.test(text)) return false;
  if (/(^|\s)-o(?:\s|$)/.test(text) && /\bformat-patch\b/.test(text)) return false;
  if (/-c\s+(?:core\.(?:pager|sshCommand|editor)|alias\.\w+)=/.test(text)) return false;
  if (/--exec-path(?:=|\s|$)/.test(text)) return false;
  // `branch`/`tag` are read verbs only in their LISTING form — a mutating
  // flag (rename/delete/set-upstream) is not read-only.
  if (/\bbranch\b/.test(text) && /(^|\s)(-d|-D|-m|-M|--delete|--move|--set-upstream(?:-to)?)(\s|=|$)/.test(text)) return false;
  if (/\btag\b/.test(text) && /(^|\s)(-d|-D|--delete)(\s|$)/.test(text)) return false;
  // `git remote` is read-only only bare, or with `-v`/`show`/`get-url` —
  // any other subcommand (add/remove/set-url/rename/prune/update/…) mutates.
  if (/\bremote\b/.test(text)) {
    const tokens = tokenizeRespectingQuotes(text);
    const idx = tokens.findIndex((t) => t === 'remote');
    const rest = idx === -1 ? [] : tokens.slice(idx + 1).filter((t) => t !== '-v');
    if (rest.length && !['show', 'get-url'].includes(rest[0])) return false;
  }
  return true;
}

// Fails closed: an `e` command (executes a shell command) or `e` flag on
// `s///` (executes the pattern space as a shell command), or a `w`/`W`
// command/flag (writes a file), disqualify the script. Not a full sed-script
// parser — a false positive here just means an extra ask, never a false
// allow.
function hasSedExecuteOrWrite(scanText) {
  if (/(^|[;\n{}])\s*[0-9$]*\s*[wW]\s+\S/.test(scanText)) return true; // bare w/W FILE
  if (/(^|[;\n{}])\s*[0-9$]*\s*e(\s|$|;)/.test(scanText)) return true; // bare e command
  const sMatches = scanText.match(/s(.)(?:\\.|[^\\])*?\1(?:\\.|[^\\])*?\1[a-zA-Z0-9]*/g) || [];
  for (const m of sMatches) {
    const delim = m[1];
    const flags = m.slice(m.lastIndexOf(delim) + 1);
    if (/[ew]/.test(flags)) return true; // s///e or s///w flag
  }
  return false;
}
function isReadOnlySed(text) {
  if (/(^|\s)(-i|--in-place)(\S*)?(\s|$)/.test(text)) return false;
  const scanText = extractQuotedSpans(text).join('\n');
  return !hasSedExecuteOrWrite(scanText);
}

// `-readonly`/`mode=ro` only blocks writing THROUGH the db
// connection — sqlite3's own dot-commands (`.shell`, `.system`, `.output`,
// `.import`, …) run outside that gate. A dot-command can appear as its own
// shell argument (quoted or not) or as the leading word of a quoted
// SQL/command-line argument (`".output /etc/hosts"`) — scan every
// whitespace-separated word inside every shell-level token (quote-stripped)
// for a leading `.` and fail closed unless it's on the read-only allowlist.
const SQLITE_DOT_ALLOWLIST = new Set([
  '.mode', '.headers', '.header', '.timer', '.width', '.print', '.tables',
  '.schema', '.indexes', '.indices', '.nullvalue', '.separator', '.bail',
  '.changes', '.echo', '.eqp', '.explain', '.fullschema', '.show', '.stats',
  '.dump', '.databases', '.dbinfo', '.help', '.quit', '.exit',
]);
// These SQL functions write to the filesystem (or load arbitrary native
// code) regardless of `-readonly`/`mode=ro`, which only blocks writes made
// THROUGH the db connection itself. Case-insensitive, and matched against the
// raw text so a match INSIDE a quoted SQL argument is still caught.
const SQLITE_DANGEROUS_FN_RE = /\b(?:writefile|load_extension|edit|fts3_tokenizer)\s*\(/i;
function isReadOnlySqlite3(text) {
  const hasRoFlag = /(^|\s)-readonly(\s|$)/.test(text) || /file:[^\s]*[?&]mode=ro\b/.test(text);
  if (!hasRoFlag) return false;
  if (SQLITE_DANGEROUS_FN_RE.test(text)) return false;
  const shellTokens = tokenizeRespectingQuotes(text);
  for (const tok of shellTokens) {
    const inner = stripQuotes(tok);
    for (const word of inner.split(/\s+/).filter(Boolean)) {
      if (word.startsWith('.') && !SQLITE_DOT_ALLOWLIST.has(word.toLowerCase())) return false;
    }
  }
  return true;
}

// `python3 -m json.tool` prints to stdout with ZERO or ONE positional
// (infile) — a SECOND positional is an OUTFILE it writes to.
function isReadOnlyPython3JsonTool(text) {
  const m = String(text || '').trim().match(/^python3\s+-m\s+json\.tool\b(.*)$/s);
  if (!m) return false;
  const positionals = tokenizeRespectingQuotes(m[1]).filter((t) => !/^-/.test(t));
  return positionals.length <= 1;
}

function isReadOnlyXargs(text) {
  const m = text.match(/\bxargs\b(.*)$/s);
  if (!m) return false;
  const tokens = m[1].trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length && /^-/.test(tokens[i])) {
    // BSD `-J`/`-R`/`-S` and GNU `-a` also take a value — missing from
    // this list let their VALUE (a placeholder/replacement string) be
    // mistaken for the real head, hiding the actual command that follows.
    i += /^-(I|n|P|L|s|E|d|J|R|S|a)$/.test(tokens[i]) || /^--(replace|max-args|max-procs|max-lines|delimiter|eof|arg-file)$/.test(tokens[i]) ? 2 : 1;
  }
  if (!tokens[i]) return false;
  const head = basename(tokens[i]);
  // `env`/`nice`/`sh`/`bash` make the true target opaque (env can inject
  // arbitrary env vars ahead of any command; sh/bash run arbitrary scripts) —
  // never read-only, regardless of what (if anything) looks safe after them.
  if (/^(env|nice|sh|bash)$/.test(head)) return false;
  // The nested command is judged by the same predicates (`xargs grep --pre …` is not read-only).
  return isReadOnlyHead(head, { text: tokens.slice(i).join(' ') });
}

// Is `head` (or, for a substitution clause, its substitutionHead) read-only?
// `clause` supplies the full text for the conditional predicates (sed/git/
// sqlite3/python3/xargs) that need to look past the bare head.
function isReadOnlyHead(head, clause) {
  if (!head) return false;
  if (READ_ONLY_HEADS.has(head)) return true;
  const text = (clause && clause.text) || '';
  if (head === 'find') return isReadOnlyFind(text);
  if (head === 'awk') return isReadOnlyAwk(text);
  if (head === 'sort') return isReadOnlySort(text);
  if (head === 'sed') return isReadOnlySed(text);
  if (head === 'git') return isReadOnlyGit(text);
  if (head === 'sqlite3') return isReadOnlySqlite3(text);
  if (head === 'python3') return isReadOnlyPython3JsonTool(text);
  if (head === 'xargs') return isReadOnlyXargs(text);
  if (head === 'date') return isReadOnlyDate(text);
  if (head === 'hostname') return isReadOnlyHostname(text);
  if (head === 'file') return isReadOnlyFile(text);
  if (head === 'base64') return isReadOnlyBase64(text);
  if (head === 'grep' || head === 'egrep' || head === 'fgrep' || head === 'rg') return isReadOnlyGrep(text);
  if (head === 'uniq') return isReadOnlyUniq(text);
  return false;
}

// Strip ONE leading `NAME=value` assignment from `s` (quoted / `$( … )` /
// backtick values are matched with balanced delimiters). `consumedWhole`
// means the assignment was the ENTIRE remaining text — the classic
// `X=$(cmd …)` shape.
function stripOneAssignment(s) {
  const m = s.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
  if (!m) return { changed: false, rest: s };
  const name = m[1];
  let i = m[0].length;
  let value;
  if (s[i] === "'" || s[i] === '"') {
    const q = s[i]; let j = i + 1;
    while (j < s.length && s[j] !== q) j += 1;
    value = s.slice(i, Math.min(j + 1, s.length)); i = j + 1;
  } else if (s.slice(i, i + 2) === '$(') {
    let depth = 1; let j = i + 2;
    while (j < s.length && depth > 0) { if (s[j] === '(') depth += 1; else if (s[j] === ')') depth -= 1; j += 1; }
    value = s.slice(i, j); i = j;
  } else if (s[i] === '`') {
    let j = i + 1;
    while (j < s.length && s[j] !== '`') j += 1;
    value = s.slice(i, Math.min(j + 1, s.length)); i = j + 1;
  } else {
    let j = i;
    while (j < s.length && !/\s/.test(s[j])) j += 1;
    value = s.slice(i, j); i = j;
  }
  const after = s.slice(i);
  if (!after.trim()) return { changed: true, rest: '', consumedWhole: true, value, name };
  return { changed: true, rest: after.replace(/^\s+/, ''), consumedWhole: false, name };
}

// A clause is a pure `assign`-kind clause ONLY when EVERY
// whitespace-separated leading token is a `NAME=value` assignment and
// nothing executable follows (`A=1 B=2`). `X=1 rm -rf /` has a real
// executable tail (`rm -rf /`) after the assignment and must be classified
// `exec` (with `rm` as its head) — the pre-fix naive `/^\w+=/` regex matched
// on the FIRST token alone and silently dropped the rest of the clause,
// which is how a `NAME=value cmd` shape inside a `$(…)`/backtick
// substitution vanished undetected (`cat "$(X=1 rm -rf /)"`). A `X=$(cmd)`/
// `X=\`cmd\`` whole-clause assignment (the value itself is a substitution)
// is NOT a pure assign — its substitution must still be judged as `exec`
// (existing consumedWhole handling in computeHeadInfo).
function isPureAssignClause(text) {
  let s = String(text || '');
  for (;;) {
    // A trailing `# comment` after the last assignment carries no exec risk
    // — `T=/tmp/x # note\nls $T` is a real, pre-existing live shape
    // and must stay a pure
    // assign, not get promoted to 'exec' with a bogus `#`-headed clause.
    if (/^#/.test(s)) return true;
    const assign = stripOneAssignment(s);
    if (!assign.changed) return false;
    if (assign.consumedWhole) {
      const v = assign.value;
      return !(v.startsWith('$(') || v.startsWith('`'));
    }
    s = assign.rest;
  }
}

// Dangerous env-var names — a leading assignment of one of these
// on an exec clause disqualifies it from BOTH read-only and per-clause
// allow, regardless of how benign the clause's own head looks: they change
// how the head program itself resolves/behaves (dynamic-linker injection,
// PATH/IFS word-splitting hijack, a shell startup file, a git/python/perl/
// node/ruby interpreter hook), so `LD_PRELOAD=/tmp/evil.so ls` must not
// auto-run just because `ls` alone is read-only.
const DANGEROUS_ASSIGN_RE = /^(?:LD_\w*|DYLD_\w*|PATH|IFS|BASH_ENV|ENV|PROMPT_COMMAND|PS4|SHELLOPTS|GIT_\w*|PYTHONSTARTUP|PERL5OPT|NODE_OPTIONS|RUBYOPT)$/;

// { head, substitutionHead, innerCommand, strippedText } for one exec
// clause: strip a glued leading control keyword, then alternate stripping
// `NAME=value` assignments and env/time/nice/nohup/command/timeout/
// gtimeout/stdbuf wrappers (+ leading flags) until neither applies, then
// basename the first remaining token. `X=$(cmd …)`/`X=`cmd`` (the
// assignment consumes the WHOLE clause) instead yields substitutionHead =
// basename of the inner command's first token, head = ''.
function computeHeadInfo(text) {
  let s = stripLeadingControlKeyword(String(text || ''));
  let disqualified = false;
  for (;;) {
    const assign = stripOneAssignment(s);
    if (assign.consumedWhole) {
      const value = assign.value;
      if (value.startsWith('$(') || value.startsWith('`')) {
        const inner = (value.startsWith('$(') ? value.slice(2, -1) : value.slice(1, -1)).trim();
        const innerFirstTok = (inner.match(/^\S+/) || [''])[0];
        return { head: '', substitutionHead: basename(innerFirstTok), innerCommand: inner, strippedText: inner, disqualified };
      }
      return { head: '', substitutionHead: '', innerCommand: '', strippedText: '', disqualified };
    }
    if (assign.changed) {
      if (DANGEROUS_ASSIGN_RE.test(assign.name)) disqualified = true;
      s = assign.rest;
      continue;
    }
    const wm = s.match(WRAPPER_RE);
    if (wm) {
      const rest = s.slice(wm[0].length);
      // `env -S 'rm -rf x'` / `env --split-string=…` runs the
      // WHOLE quoted string as a word-split command — the naive one-flag
      // strip below can't see past the quoted argument to a real head, so
      // fail closed rather than resolve a bogus/partial head.
      if (/^env\b/.test(wm[0]) && /^(?:-S\b|--split-string\b)/.test(rest)) {
        return { head: '', substitutionHead: '', innerCommand: '', strippedText: '', disqualified: true };
      }
      s = rest;
      const flagMatch = s.match(/^(-\S*|\d+[A-Za-z]*)(\s+|$)/);
      if (flagMatch) s = s.slice(flagMatch[0].length);
      continue;
    }
    break;
  }
  const firstTok = (s.match(/^\S+/) || [''])[0];
  return { head: basename(firstTok), substitutionHead: '', innerCommand: '', strippedText: s, disqualified };
}

function stripQuotes(t) {
  if (t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"))) return t.slice(1, -1);
  return t;
}

// Quote-aware whitespace tokenizer: a `>`/`<` INSIDE a
// quoted string (e.g. an awk/sed program argument) is never treated as a
// redirect operator, and never fragments across a naive whitespace split
// into a bogus relative target that would falsely resolve in-scope.
function tokenizeRespectingQuotes(text) {
  const s = String(text || '');
  const tokens = [];
  let buf = '';
  let sq = false;
  let dq = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (sq) { buf += ch; if (ch === "'") sq = false; continue; }
    if (dq) { buf += ch; if (ch === '"' && s[i - 1] !== '\\') dq = false; continue; }
    if (ch === "'") { sq = true; buf += ch; continue; }
    if (ch === '"') { dq = true; buf += ch; continue; }
    if (/\s/.test(ch)) { if (buf) { tokens.push(buf); buf = ''; } continue; }
    buf += ch;
  }
  if (buf) tokens.push(buf);
  return tokens;
}

// Unquoted `>`, `>>`, `&>`, `>|`, `<` targets after quote-stripping. `2>&1`,
// `>&2`, /dev/null, /dev/stdout, /dev/stderr are excluded (never real files).
function extractRedirectTargets(text) {
  const tokens = tokenizeRespectingQuotes(text);
  const targets = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.startsWith('<<')) continue; // heredoc operator, not a redirect
    let m = tok.match(/^(\d*)(>>|>\||&>|>)(.*)$/);
    if (m) {
      const rest = m[3];
      if (rest) { if (!/^&\d+$/.test(rest)) targets.push(stripQuotes(rest)); }
      else if (tokens[i + 1]) targets.push(stripQuotes(tokens[i + 1]));
      continue;
    }
    m = tok.match(/^(<)(.*)$/);
    if (m) {
      const rest = m[2];
      if (rest) targets.push(stripQuotes(rest));
      else if (tokens[i + 1]) targets.push(stripQuotes(tokens[i + 1]));
    }
  }
  return targets.filter((t) => t && !/^\/dev\/(null|stdout|stderr)$/.test(t));
}

// Index of the `)` matching the `(` at `s[openIdx]`, respecting nested
// parens and quotes (so a paren inside a quoted string doesn't miscount).
// Returns -1 when unterminated.
function findMatchingParen(s, openIdx) {
  let depth = 1;
  let i = openIdx + 1;
  let sq = false;
  let dq = false;
  while (i < s.length && depth > 0) {
    const c = s[i];
    if (sq) { if (c === "'") sq = false; i += 1; continue; }
    if (dq) { if (c === '"' && s[i - 1] !== '\\') dq = false; i += 1; continue; }
    if (c === "'") { sq = true; i += 1; continue; }
    if (c === '"') { dq = true; i += 1; continue; }
    if (c === '(') { depth += 1; i += 1; continue; }
    if (c === ')') { depth -= 1; i += 1; continue; }
    i += 1;
  }
  return depth === 0 ? i - 1 : -1;
}

// A command substitution or backtick INSIDE an exec
// clause's arguments (not just a whole-clause `X=$(cmd)` assignment) is a
// real exec vector and must be judged too (`cat "$(rm -rf ~)"`). Single
// quotes suppress expansion; double quotes do NOT. `$((…))` arithmetic
// expansion is not a command and is skipped. `<(`/`>(` process substitution
// isn't judged (its content could be anything) — callers must treat its
// PRESENCE as fail-closed disqualifying on its own.
function findSubstitutions(text) {
  const s = String(text || '');
  const commands = [];
  let hasProcessSubstitution = false;
  let sq = false;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (sq) { if (ch === "'") sq = false; i += 1; continue; }
    if (ch === "'") { sq = true; i += 1; continue; }
    if ((ch === '<' || ch === '>') && next === '(') {
      hasProcessSubstitution = true;
      const close = findMatchingParen(s, i + 1);
      i = close === -1 ? s.length : close + 1;
      continue;
    }
    if (ch === '$' && next === '(') {
      if (s[i + 2] === '(') { // arithmetic expansion $(( … )) — not a command
        const close = findMatchingParen(s, i + 1);
        i = close === -1 ? s.length : close + 1;
        continue;
      }
      const close = findMatchingParen(s, i + 1);
      if (close === -1) { i += 2; continue; }
      const inner = s.slice(i + 2, close).trim();
      if (inner) {
        commands.push(inner);
        const nested = findSubstitutions(inner);
        commands.push(...nested.commands);
        if (nested.hasProcessSubstitution) hasProcessSubstitution = true;
      }
      i = close + 1;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < s.length && !(s[j] === '`' && s[j - 1] !== '\\')) j += 1;
      if (j >= s.length) { i += 1; continue; }
      const inner = s.slice(i + 1, j).trim();
      if (inner) {
        commands.push(inner);
        const nested = findSubstitutions(inner);
        commands.push(...nested.commands);
        if (nested.hasProcessSubstitution) hasProcessSubstitution = true;
      }
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return { commands, hasProcessSubstitution };
}

// Every exec clause embedded in `text`'s command-substitution/backtick
// arguments (recursively flattened by findSubstitutions), as full clause
// objects (head/substitutionHead/redirectTargets already computed) — the
// same shape splitClauses produces for a top-level clause, so callers can
// judge them identically.
function collectEmbeddedExecClauses(text) {
  const { commands, hasProcessSubstitution } = findSubstitutions(text);
  const clauses = [];
  for (const cmd of commands) {
    for (const c of splitClauses(cmd).clauses) {
      if (c.kind === 'exec') clauses.push(c);
    }
  }
  return { clauses, hasProcessSubstitution };
}

// Single implementation (approval-agent.js re-exports these; no local
// copies there any more) of the three clause-shape predicates the
// pre-existing heuristic already relied on. Control-flow keywords (`for f in …`,
// `do`, `done`, `then`, `fi`, `esac`, …) and no-op builtins (`:`/`true`/
// `false`, bare) execute nothing on their own and carry no risk; a keyword
// can be glued onto a real command by the splitter (`do sips …`) and must be
// stripped before the body command is classified.
function isControlFlowClause(clause) {
  const c = String(clause || '').trim();
  if (!c) return true;
  if (/^(?:do|done|then|else|fi|esac|in|;;|\{|\})$/.test(c)) return true;
  // `for VAR in LIST` / `case WORD in` — only when subst-free; a $(…)/`` is a
  // real exec vector and must stay classified.
  if (/^for\s+\w+\s+in\b/.test(c) && !/\$\(|`/.test(c)) return true;
  if (/^case\s+\S+\s+in\b/.test(c) && !/\$\(|`/.test(c)) return true;
  return false;
}

function isNoopBuiltinClause(clause) {
  return /^(?::|true|false)$/.test(String(clause || '').trim());
}

function stripLeadingControlKeyword(clause) {
  return String(clause || '').replace(/^\s*(?:do|then|else|elif|while|until|if)\s+/, '');
}

function classifyClauseKind(text) {
  if (isPureAssignClause(text)) return 'assign';
  if (isControlFlowClause(text)) return 'control';
  if (isNoopBuiltinClause(text)) return 'noop';
  return 'exec';
}

const HEREDOC_TAIL_RE = /<<-?\s*(['"]?)(\w+)\1\s*$/;

// Split a command into top-level clauses on && || ; | |& & and newlines,
// respecting quote/backtick/$( )/$(( )) nesting so an operator inside one
// does not split — and treating heredoc bodies as opaque: once a clause's
// tail matches `<<[-]?DELIM`, every line up to and including the first line
// whose trimmed text equals DELIM is a `heredoc_body` clause (one per line,
// never `exec`), recorded in `heredocs`. An unterminated heredoc consumes to
// end of input.
function splitClauses(command) {
  const s = String(command || '');
  const n = s.length;
  const rawClauses = [];
  const heredocs = [];
  let buf = '';
  let sq = false; let dq = false; let bt = false; let depth = 0; let i = 0;

  while (i < n) {
    const ch = s[i];
    const next = i + 1 < n ? s[i + 1] : '';
    if (sq) { buf += ch; if (ch === "'") sq = false; i += 1; continue; }
    if (dq) { buf += ch; if (ch === '"' && s[i - 1] !== '\\') dq = false; i += 1; continue; }
    if (bt) { buf += ch; if (ch === '`' && s[i - 1] !== '\\') bt = false; i += 1; continue; }
    if (ch === "'") { sq = true; buf += ch; i += 1; continue; }
    if (ch === '"') { dq = true; buf += ch; i += 1; continue; }
    if (ch === '`') { bt = true; buf += ch; i += 1; continue; }
    if (ch === '$' && next === '(') { depth += 1; buf += '$('; i += 2; continue; }
    if (ch === '(') { if (depth > 0) depth += 1; buf += ch; i += 1; continue; }
    if (ch === ')') { if (depth > 0) depth -= 1; buf += ch; i += 1; continue; }
    if (depth > 0) { buf += ch; i += 1; continue; }

    if (ch === '\n' || ch === ';') {
      if (ch === '\n') {
        const hd = buf.match(HEREDOC_TAIL_RE);
        if (hd) {
          const delimiter = hd[2];
          rawClauses.push(buf);
          buf = '';
          let j = i + 1;
          const bodyLines = [];
          for (;;) {
            if (j > n) break;
            let lineEnd = s.indexOf('\n', j);
            const atEnd = lineEnd === -1;
            if (atEnd) lineEnd = n;
            const line = s.slice(j, lineEnd);
            bodyLines.push(line);
            const isDelim = line.trim() === delimiter;
            j = lineEnd + 1;
            if (isDelim || atEnd) break;
          }
          heredocs.push({ delimiter, header: rawClauses[rawClauses.length - 1].trim(), bodyLines: bodyLines.slice() });
          for (const line of bodyLines) rawClauses.push({ heredocBody: true, text: line });
          i = j;
          continue;
        }
      }
      rawClauses.push(buf); buf = ''; i += 1; continue;
    }
    if (ch === '&' || ch === '|') {
      if (ch === '&' && (s[i - 1] === '>' || next === '>')) { buf += ch; i += 1; continue; }
      if (next === ch || (ch === '|' && next === '&')) i += 2; else i += 1;
      rawClauses.push(buf); buf = '';
      continue;
    }
    buf += ch; i += 1;
  }
  if (buf) rawClauses.push(buf);

  const clauses = [];
  for (const rc of rawClauses) {
    if (rc && typeof rc === 'object' && rc.heredocBody) {
      clauses.push({ text: rc.text, raw: rc.text, kind: 'heredoc_body', head: '', substitutionHead: '', redirectTargets: [] });
      continue;
    }
    const trimmed = String(rc).trim();
    if (!trimmed) continue;
    const kind = classifyClauseKind(trimmed);
    if (kind !== 'exec') {
      clauses.push({ text: trimmed, raw: trimmed, kind, head: '', substitutionHead: '', redirectTargets: [] });
      continue;
    }
    const headInfo = computeHeadInfo(trimmed);
    clauses.push({
      text: trimmed, raw: trimmed, kind: 'exec',
      head: headInfo.head, substitutionHead: headInfo.substitutionHead,
      innerCommand: headInfo.innerCommand || '',
      strippedText: headInfo.strippedText != null ? headInfo.strippedText : trimmed,
      redirectTargets: extractRedirectTargets(trimmed),
      disqualified: !!headInfo.disqualified,
    });
  }
  return { clauses, heredocs };
}

function judgeClauseReadOnly(c, classifyPath, ctx) {
  if (c.disqualified) return false;
  const head = c.head || c.substitutionHead;
  if (!head || !isReadOnlyHead(head, c)) return false;
  for (const target of c.redirectTargets) {
    // An `uncertain` target (win32 form we cannot canonicalise) is
    // never `in_scope`, so it can never be read-only.
    if (classifyPath(target, ctx) !== 'in_scope') return false;
  }
  return true;
}

// Every `exec` clause's head (or substitutionHead) must be read-only, none
// may have both empty, and every redirect target across every clause (AND
// every clause embedded in a command substitution/backtick anywhere in its
// arguments) must classify `in_scope`. A `<(`/`>(` process
// substitution anywhere disqualifies its owning clause outright. Zero exec
// clauses (only assignments/no-ops) is NOT read-only here —
// approval-agent.js already handles that as `skippedSafe`.
function isReadOnlyCommand(command, { classifyPath = defaultClassifyPath, cwd = '', dialect, platform } = {}) {
  const { clauses } = splitClauses(command);
  const execClauses = clauses.filter((c) => c.kind === 'exec');
  if (execClauses.length === 0) return { readOnly: false, offendingClause: null };
  const ctx = { cwd, dialect, platform };
  for (const c of execClauses) {
    if (!judgeClauseReadOnly(c, classifyPath, ctx)) return { readOnly: false, offendingClause: c.text };
    const embedded = collectEmbeddedExecClauses(c.text);
    if (embedded.hasProcessSubstitution) return { readOnly: false, offendingClause: c.text };
    for (const ec of embedded.clauses) {
      if (!judgeClauseReadOnly(ec, classifyPath, ctx)) return { readOnly: false, offendingClause: c.text };
    }
  }
  return { readOnly: true, offendingClause: null };
}

// Every `exec` clause (top-level, AND every clause embedded in a command
// substitution/backtick anywhere in its arguments) must either match
// an explicit user allow rule OR be a read-only command with in-scope
// redirects (a read-only clause needs no rule — controller ruling).
// A `<(`/`>(` process substitution anywhere is fail-closed
// unmatched. Deny wins regardless of clause order or another clause's
// out-of-scope redirect: pass 1 checks deny/ask across every unit
// BEFORE pass 2 checks allow/read-only/redirect-scope. Zero exec clauses,
// an out-of-scope redirect anywhere, or any clause that neither matches a
// rule nor is read-only all yield `null` (defer to the caller's other
// gates).
function matchPermissionPerClause(command, rules, options = {}) {
  const { matchPermission, sessionId, classifyPath = defaultClassifyPath, cwd = '', dialect, platform } = options;
  if (typeof matchPermission !== 'function') return null;
  // The scope context carries the dialect/platform so a win32
  // or PowerShell clause is judged by the same rules as the command gate.
  const scopeCtx = { cwd, dialect, platform };
  const { clauses } = splitClauses(command);
  const execClauses = clauses.filter((c) => c.kind === 'exec');
  if (execClauses.length === 0) return null;

  // A unit whose owning clause has a `<(`/`>(` process
  // substitution is recorded (`psFlagged`), NOT early-returned here — an
  // early `return null` during collection would lose a deny/ask found on a
  // LATER clause in pass 1 (a hidden process substitution must never rank
  // above the user's own deny rule). Pass 2 is where a psFlagged unit is
  // finally treated as unmatched.
  const units = [];
  for (const c of execClauses) {
    const embedded = collectEmbeddedExecClauses(c.text);
    units.push({ clause: c, psFlagged: embedded.hasProcessSubstitution });
    for (const ec of embedded.clauses) units.push({ clause: ec, psFlagged: false });
  }
  const matchStrOf = (c) => (c.substitutionHead ? c.innerCommand : c.strippedText);

  // Pass 1: deny (or, absent a deny, ask) anywhere wins immediately —
  // including on a psFlagged unit, so its OWN clause text can still match a
  // deny/ask rule even though it can never be allowed (pass 2).
  let askResult = null;
  for (const { clause: c } of units) {
    const result = matchPermission({ toolName: 'Bash command', command: matchStrOf(c), sessionId }, rules);
    if (result && result.action === 'deny') return { action: 'deny', rule: result.rule, clause: c.text };
    if (result && result.action === 'ask' && !askResult) askResult = { rule: result.rule, clause: c.text };
  }
  if (askResult) return { action: 'ask', rule: askResult.rule, clause: askResult.clause };

  // Pass 2: allow + redirect-scope + read-only fallback. A psFlagged unit
  // can never be allowed here — its process substitution was never vetted.
  // Neither can a `disqualified` unit (a dangerous leading
  // env-var assignment or an unvetted `env -S`/`--split-string` wrapper) —
  // even a user's own `Bash(ls:*)` allow rule must not cover
  // `LD_PRELOAD=/tmp/evil.so ls`, since matching is done against the
  // ALREADY-STRIPPED command text and would otherwise never see the prefix.
  const matchedRules = [];
  for (const { clause: c, psFlagged } of units) {
    if (psFlagged || c.disqualified) return null;
    for (const target of c.redirectTargets) {
      if (classifyPath(target, scopeCtx) !== 'in_scope') return null;
    }
    // Verb write targets (tee/cp/mv/sed -i/ln/install/truncate/touch/mkdir/chmod/rm)
    // are never redirects — scope-check them with the registry's own clause analysis.
    // An `uncertain` verb target is never rule-allowed either.
    const verbScope = scopeOfClause(c.strippedText != null ? c.strippedText : c.text, scopeCtx).worstWriteScope;
    if (verbScope === 'protected' || verbScope === 'out_of_scope' || verbScope === 'uncertain') return null;
    const result = matchPermission({ toolName: 'Bash command', command: matchStrOf(c), sessionId }, rules);
    if (result && result.action === 'allow') { matchedRules.push(result.rule); continue; }
    const head = c.head || c.substitutionHead;
    if (head && isReadOnlyHead(head, c)) continue; // read-only clause needs no rule
    return null; // unmatched and not read-only
  }

  if (matchedRules.length === 0) return null; // every unit was read-only; not a rule-based allow
  const rule = matchedRules.length > 1 ? `${matchedRules[0]} (+${matchedRules.length} clauses)` : matchedRules[0];
  return { action: 'allow', rule, clauses: matchedRules.length };
}

// A WHOLE-COMMAND prefix match (`Bash(cat:*)` against
// `cat "$(rm -rf ~)"`) is coarser than per-clause matching and never vets a
// command substitution hidden in the matched clause's own arguments. Callers
// that already trust a whole-command allow must re-check this before
// keeping that trust: true means some embedded/process substitution is
// neither read-only nor itself covered by an allow rule.
function hasUnvettedEmbeddedSubstitution(command, options = {}) {
  const { matchPermission, sessionId, classifyPath = defaultClassifyPath, cwd = '', dialect, platform, rules = [] } = options;
  const scopeCtx = { cwd, dialect, platform };
  const execClauses = splitClauses(command).clauses.filter((c) => c.kind === 'exec');
  for (const c of execClauses) {
    if (c.disqualified) return true;
    const embedded = collectEmbeddedExecClauses(c.text);
    if (embedded.hasProcessSubstitution) return true;
    for (const ec of embedded.clauses) {
      if (ec.disqualified) return true;
      if (judgeClauseReadOnly(ec, classifyPath, scopeCtx)) continue;
      if (typeof matchPermission === 'function') {
        const matchStr = ec.substitutionHead ? ec.innerCommand : ec.strippedText;
        const result = matchPermission({ toolName: 'Bash command', command: matchStr, sessionId }, rules);
        if (result && result.action === 'allow') continue;
      }
      return true;
    }
  }
  return false;
}

module.exports = {
  splitClauses,
  hasUnvettedEmbeddedSubstitution,
  READ_ONLY_HEADS,
  isReadOnlyCommand,
  matchPermissionPerClause,
  isReadOnlyHead,
  isControlFlowClause,
  isNoopBuiltinClause,
  stripLeadingControlKeyword,
};
