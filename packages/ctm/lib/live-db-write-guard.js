'use strict';

// The LIVE-DB WRITE GUARD (defence in depth against deleted WAL/SHM sidecars).
//
// WHY. An agent session can run the `sqlite3` CLI READ-WRITE (no `?mode=ro`) against a live
// `core.db` / `task-manager.db` / `telemetry.db`. SQLite checkpoints and UNLINKS the `-wal`/`-shm`
// sidecars when the last read-write connection closes, so such a command can drop a running CTM's
// sidecars out from under it. A READ-ONLY connection cannot checkpoint or unlink a WAL, so a
// read-only reopen is always safe.
//
// WHAT THIS IS. One pure predicate, asked at BOTH approval seams — Claude's PreToolUse Bash path
// (lib/api/permissions.js) and the Codex approval proxy (lib/codex-approval-proxy-runtime.js), which
// reuse this one module rather than keeping a copy each: may THIS command open the LIVE CTM/Memda
// database read-write? It is deliberately NARROW — it denies only a `sqlite3` invocation (or a
// `node -e` / `python -c` one-liner that opens a SQLite database) whose resolved target is a `*.db` /
// `*.sqlite` file — or its `-wal`/`-shm` sidecar — UNDER a live data directory, and only when no
// read-only marker is present. Copies, scratch databases, `:memory:`, `/tmp` files and a dev
// instance's own data directory are all untouched.
//
// NARROW MEANS: when this reader cannot positively resolve a target as live, it ALLOWS. The guard
// makes NO filesystem call at all — it resolves every path lexically, never opening, reading,
// hashing or even statting a database file — so it can never itself drop a lock, and being free of
// blocking sync I/O it is safe on the server's main thread. It is pure (no process.env, no I/O), so
// it unit-tests directly.
//
// The read-only markers it accepts:
//   sqlite3   `-readonly` / `-ro`, or a `file:…?mode=ro` / `?immutable=1` URI target;
//   one-liners  `readonly: true` / `readOnly: true` (better-sqlite3), `mode=ro` (a python
//               `file:…?mode=ro` URI, `uri=True`), `immutable=1`.

const os = require('node:os');
const path = require('node:path');
const { shellTokens } = require('./command-targets');

// The flag is read in the WIRING (lib/api/permissions.js) through lib/env-flags.js's boolFlag,
// defaulting ON; this module stays pure. The name is exported so the wiring and its test name it
// once.
const FLAG_NAME = 'CTM_LIVE_DB_WRITE_GUARD';

const REASON = Object.freeze({ LIVE_DB_WRITE: 'live_db_write' });

// A target this guard owns: a SQLite database file, or one of its WAL/SHM sidecars.
const DB_FILE_RE = /\.(?:db|sqlite)(?:-wal|-shm)?$/i;
// A glob character in a shell word (`*.db`, `?.db`, `[a-z].db`).
const GLOB_CHAR_RE = /[*?[\]]/;
// A shell path that is not a literal on this machine (a variable or a command substitution).
const VARIABLE_RE = /[$`]/;

// sqlite3 CLI options that take a SEPARATE value argument, so the value is never mistaken for the
// database filename. (Every other sqlite3 option is a single self-contained token.)
const SQLITE_OPTION_WITH_VALUE = new Set(['-init', '-separator', '-nullvalue', '-newline', '-cmd']);
// sqlite3's read-only switches: either one makes the connection read-only (safe).
const SQLITE_READONLY_FLAGS = new Set(['-readonly', '-ro']);
// Shell keywords and arg-less wrappers after which a real command word can start (so `do sqlite3 …`
// and `sudo sqlite3 …` are seen). A wrapper that takes its OWN arguments (`sudo -u x`, `env FOO=bar`,
// `sh -c`) is a deliberate gap: this reader cannot settle those and ALLOWS (narrow — see the module
// note above).
const SHELL_PREFIX_KEYWORDS = new Set(['do', 'then', 'else', '{', '(', '!', 'time', 'sudo', 'doas', 'exec', 'nohup']);
// `node`/`nodejs` and `python`/`python3`/`python3.11` … as the command word.
const NODE_RE = /^(?:node|nodejs)$/;
const PYTHON_RE = /^python[0-9.]*$/;

/** A shell clause split on the unquoted separators `&&`, `||`, `;`, `|` and newline — quote-aware,
 *  so a `;` or `|` INSIDE a quoted `node -e` / `python -c` program never severs it. A single `&`
 *  (as in `2>&1`) is not a separator. */
function splitClauses(text) {
  const clauses = [];
  let cur = '';
  let quote = null;
  const value = String(text == null ? '' : text);
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === ';' || ch === '\n') { clauses.push(cur); cur = ''; continue; }
    if ((ch === '&' && value[i + 1] === '&') || (ch === '|' && value[i + 1] === '|')) {
      clauses.push(cur); cur = ''; i += 1; continue;
    }
    if (ch === '|') { clauses.push(cur); cur = ''; continue; }
    cur += ch;
  }
  clauses.push(cur);
  return clauses.filter((clause) => clause.trim());
}

/** `~`, `~/…`, `$HOME/…`, `${HOME}/…` → an absolute home-anchored path. Any other form is returned
 *  unchanged (the caller decides whether it is resolvable). */
function expandHome(token, homedir) {
  const t = String(token == null ? '' : token);
  if (t === '~') return homedir;
  if (t.startsWith('~/')) return path.join(homedir, t.slice(2));
  if (/^\$\{?HOME\}?(?:\/|$)/.test(t)) return t.replace(/^\$\{?HOME\}?/, homedir);
  return t;
}

/** Resolve one directory argument (`cd X`, `cd ~/x`, `cd $HOME/x`, `cd /abs`) against `base`, or
 *  null when it cannot be settled (a variable, a glob, a relative path with no base). */
function resolveDirArg(arg, base, homedir) {
  if (arg == null || arg === '') return null;
  const expanded = expandHome(String(arg), homedir);
  if (VARIABLE_RE.test(expanded) || GLOB_CHAR_RE.test(expanded)) return null;
  if (expanded.startsWith('/')) return path.resolve(expanded);
  if (!base) return null;
  return path.resolve(base, expanded);
}

/** The index of the command word `name` in `tokens`, allowing a leading shell keyword (`do sqlite3`)
 *  and a path-prefixed word (`/usr/bin/sqlite3`); -1 when this clause does not invoke it. */
function commandIndex(tokens, start, name) {
  const base = (t) => path.basename(String(t == null ? '' : t));
  if (base(tokens[start]) === name) return start;
  if (SHELL_PREFIX_KEYWORDS.has(tokens[start]) && base(tokens[start + 1]) === name) return start + 1;
  return -1;
}

/** The index of the first non-env-assignment token (`FOO=bar cmd`). */
function skipEnvPrefix(tokens) {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1;
  return i;
}

/** Normalize a path to an absolute one for comparison, purely lexically (`..` and `.` folded).
 *  NO filesystem call at all: this predicate runs on the server's main thread, so it must be free
 *  of blocking sync I/O, and it must never open — or even stat — a database file. A symlinked live
 *  dir therefore compares by its link path, which is the conservative direction here: a target that
 *  cannot be shown to be live is allowed. */
function canonical(p) {
  return path.resolve(String(p));
}

/** Every live data dir, canonicalized and deduped. */
function canonicalRoots(liveDataDirs, homedir) {
  const roots = [];
  for (const raw of Array.isArray(liveDataDirs) ? liveDataDirs : []) {
    if (!raw) continue;
    const resolved = resolveDirArg(String(raw), '', homedir);
    if (!resolved) continue;
    const real = canonical(resolved);
    if (!roots.includes(real)) roots.push(real);
  }
  return roots;
}

/** True when `target` is `dir` itself or strictly below it. */
function isUnder(target, dir) {
  const t = canonical(target);
  const d = canonical(dir);
  return t === d || t.startsWith(d.endsWith(path.sep) ? d : `${d}${path.sep}`);
}

function isUnderAny(target, roots) {
  return roots.some((root) => isUnder(target, root));
}

/** The `db` token as a path: strip a `file:` scheme and its `?query`; null for a pure memory/empty
 *  URI. Returns a plain string for a non-URI token, or `{ path, memory }` / `{ uriReadonly: true }`
 *  for a `file:` URI. */
function dbPathOf(raw, homedir) {
  const token = expandHome(String(raw), homedir);
  if (!token.startsWith('file:')) return token;
  const rest = token.slice('file:'.length);
  const query = rest.includes('?') ? rest.slice(rest.indexOf('?') + 1) : '';
  const withoutQuery = rest.includes('?') ? rest.slice(0, rest.indexOf('?')) : rest;
  if (/(?:^|[&;])m(?:ode)=ro(?:adonly)?(?:&|;|$)/i.test(`&${query}`) || /(?:^|[&;])immutable=1(?:&|;|$)/i.test(`&${query}`)) {
    return { uriReadonly: true };
  }
  return { path: withoutQuery, memory: withoutQuery === '' };
}

/** The positional arguments of a `sqlite3` invocation → `{ db, readonly }`. Flags are consumed; a
 *  flag that takes a value (`-init FILE`, `-separator SEP`) consumes the next token too. */
function parseSqliteArgs(args) {
  let readonly = false;
  let db = null;
  let flagsDone = false;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!flagsDone && tok === '--') { flagsDone = true; continue; }
    if (!flagsDone && tok.length > 1 && tok.startsWith('-') && tok !== '-') {
      if (SQLITE_READONLY_FLAGS.has(tok)) readonly = true;
      if (SQLITE_OPTION_WITH_VALUE.has(tok)) i += 1;
      continue;
    }
    if (db === null) db = tok;
    // further positionals are SQL text — ignored
  }
  return { db, readonly };
}

function denyVerdict(target) {
  const hint = `Reopen read-only: sqlite3 "file:${target}?mode=ro" ${path.basename(target)} `
    + `(or sqlite3 -readonly ${path.basename(target)})`;
  return {
    deny: true,
    reasonCode: REASON.LIVE_DB_WRITE,
    target,
    hint,
    reason: `Refusing a read-write connection to the live CTM/Memda database ${target}: SQLite `
      + 'checkpoints and unlinks the WAL/SHM sidecars when the last read-write connection closes. '
      + hint,
  };
}

/** A literal target under a live dir with a database name → the refusal; else null. */
function denyLiteral(token, dir, roots, homedir) {
  const expanded = expandHome(String(token), homedir);
  if (VARIABLE_RE.test(expanded)) return null;
  if (!DB_FILE_RE.test(path.basename(expanded))) return null;
  const resolved = expanded.startsWith('/') ? path.resolve(expanded) : (dir ? path.resolve(dir, expanded) : null);
  if (!resolved) return null;
  return isUnderAny(resolved, roots) ? denyVerdict(resolved) : null;
}

/** The db globs (`*.db`, `*.sqlite`, their `-wal`/`-shm`) appearing in the command, each with the
 *  directory it would expand in. Powers the loop case (`for d in *.db; do sqlite3 "$d" …`), where
 *  the sqlite3 target is a variable whose glob lies under the live dir. */
function collectDbGlobs(text, baseDir, homedir) {
  const globs = [];
  let dir = baseDir;
  for (const clause of splitClauses(text)) {
    const tokens = shellTokens(clause);
    const start = skipEnvPrefix(tokens);
    if (tokens[start] === 'cd') {
      const next = resolveDirArg(tokens[start + 1], dir, homedir);
      if (next) dir = next;
      continue;
    }
    for (const tok of tokens) {
      if (!GLOB_CHAR_RE.test(tok) || !DB_FILE_RE.test(path.basename(tok))) continue;
      const dirPart = path.dirname(tok);
      const globDir = dirPart === '.' ? dir : (dir ? path.resolve(dir, dirPart) : dirPart);
      globs.push({ raw: tok, dir: globDir });
    }
  }
  return globs;
}

/** Evaluate ONE `sqlite3` clause (args are the tokens after the command word). */
function evalSqliteClause(args, dir, roots, dbGlobs, homedir) {
  const parsed = parseSqliteArgs(args);
  const { readonly } = parsed;
  // Resolve `~` / `$HOME` FIRST, so a home-anchored live path is a literal by the time the
  // variable branch below runs (only a genuinely unresolvable shell variable reaches it).
  const db = parsed.db == null ? null : expandHome(parsed.db, homedir);
  if (db === null || readonly) return null; // no db argument, or an explicit read-only switch
  if (db === ':memory:' || db === '-') return null;
  if (db.startsWith('file:')) {
    const uri = dbPathOf(db, homedir);
    if (uri.uriReadonly) return null;
    if (uri.memory || uri.path === '' || uri.path === ':memory:') return null;
    return denyLiteral(uri.path, dir, roots, homedir);
  }
  if (VARIABLE_RE.test(db)) {
    // A shell variable target: deny only when the command globs live databases (the loop shape).
    const globHit = dbGlobs.find((g) => isUnderAny(g.dir, roots));
    return globHit ? denyVerdict(globHit.raw) : null;
  }
  if (GLOB_CHAR_RE.test(db)) {
    // A literal glob target: deny when its own directory lies under a live dir.
    if (!DB_FILE_RE.test(path.basename(db))) return null;
    const dirPart = path.dirname(db);
    const globDir = dirPart === '.' ? dir : (dir ? path.resolve(dir, dirPart) : dirPart);
    return globDir && isUnderAny(globDir, roots) ? denyVerdict(path.resolve(globDir, path.basename(db))) : null;
  }
  return denyLiteral(db, dir, roots, homedir);
}

/** The code argument of a `node -e` / `python -c` (also `--eval=CODE`). */
function extractEvalCode(args, flags) {
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (flags.includes(tok)) return args[i + 1] != null ? String(args[i + 1]) : null;
    for (const flag of flags) {
      if (tok.startsWith(`${flag}=`)) return tok.slice(flag.length + 1);
    }
  }
  return null;
}

/** Does this one-liner open a SQLite database? (better-sqlite3's `Database`/`DatabaseSync`, the
 *  `node:sqlite` module, or python's `sqlite3.connect`.) */
function opensSqliteDb(code) {
  return /better-sqlite3|node:sqlite|\bDatabase(?:Sync)?\s*\(|\.Database\s*\(|sqlite3\.connect\s*\(/.test(String(code));
}

/** A read-only marker in a one-liner: better-sqlite3's `readonly: true`, a `mode=ro` URI (python's
 *  `uri=True`), or `immutable=1`. */
function hasReadonlyMarker(code) {
  return /(?:readonly|readOnly)\s*:\s*true|mode\s*=\s*['"]?ro(?:adonly)?\b|immutable\s*=\s*1\b/i.test(String(code));
}

/** Every single/double-quoted string literal in a code snippet. */
function stringLiterals(code) {
  const out = [];
  const re = /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = re.exec(String(code))) !== null) out.push(m[1] != null ? m[1] : m[2]);
  return out;
}

/** A `node -e` / `python -c` clause, evaluated: deny when it opens a live db read-write. */
function evalOneLiner(tokens, start, dir, roots, homedir) {
  const base = path.basename(String(tokens[start] || ''));
  const isNode = NODE_RE.test(base);
  const isPython = PYTHON_RE.test(base);
  if (!isNode && !isPython) return null;
  const code = extractEvalCode(tokens.slice(start + 1), isNode ? ['-e', '--eval'] : ['-c']);
  if (!code || !opensSqliteDb(code) || hasReadonlyMarker(code)) return null;
  for (const lit of stringLiterals(code)) {
    const parsed = dbPathOf(lit, homedir);
    if (parsed.uriReadonly) return null; // a read-only URI anywhere in the code wins
    const inner = typeof parsed === 'string' ? parsed : parsed.path;
    if (!inner || inner === ':memory:') continue;
    const hit = denyLiteral(inner, dir, roots, homedir);
    if (hit) return hit;
  }
  return null;
}

/**
 * The verdict for one Bash command: `{deny: false}` when the guard is not this command's business,
 * or a refusal naming the live target.
 *
 * @param {object} input
 * @param {string} input.command   the Bash command text
 * @param {string} [input.cwd]     the directory the command runs in (the hook's cwd)
 * @param {string[]} [input.liveDataDirs]  the live CTM/Memda data directories
 * @param {string} [input.homedir] the home directory `~`/`$HOME` expand to (default `os.homedir()`)
 * @returns {{deny: false} | {deny: true, reason: string, hint: string, target: string, reasonCode: string}}
 */
function liveDbWriteVerdict({ command, cwd = '', liveDataDirs = [], homedir = os.homedir() } = {}) {
  const text = String(command == null ? '' : command);
  if (!text.trim()) return { deny: false };
  const roots = canonicalRoots(liveDataDirs, homedir);
  if (!roots.length) return { deny: false };
  const baseDir = String(cwd || '') ? path.resolve(String(cwd)) : '';
  const dbGlobs = collectDbGlobs(text, baseDir, homedir);
  let dir = baseDir;
  for (const clause of splitClauses(text)) {
    const tokens = shellTokens(clause);
    const start = skipEnvPrefix(tokens);
    if (tokens[start] === 'cd') {
      const next = resolveDirArg(tokens[start + 1], dir, homedir);
      if (next) dir = next;
      continue;
    }
    const sqliteIdx = commandIndex(tokens, start, 'sqlite3');
    if (sqliteIdx !== -1) {
      const hit = evalSqliteClause(tokens.slice(sqliteIdx + 1), dir, roots, dbGlobs, homedir);
      if (hit) return hit;
      continue;
    }
    const oneLiner = evalOneLiner(tokens, start, dir, roots, homedir);
    if (oneLiner) return oneLiner;
  }
  return { deny: false };
}

module.exports = {
  FLAG_NAME,
  REASON,
  liveDbWriteVerdict,
  // exported for the tests' own reuse (kept pure; no side effects)
  splitClauses,
  expandHome,
};
