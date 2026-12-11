'use strict';

// approval-temp-root.js — the durable-command lane.
//
// The durable-command lane must never let Codex persist an allow rule whose
// proposed prefix touches a temp root — a rule scoped to /tmp/xyz123 is
// worthless the moment the process exits and that path is recycled, and a
// scratch-path allow rule accumulating in ~/.codex/rules/default.rules is
// exactly the kind of low-value, ever-growing grant this rule avoids.
//
// isTempRootPrefix(command) is pure and side-effect free: it never touches the
// filesystem beyond reading process.env.TMPDIR and os.tmpdir() (both in-memory
// reads, no I/O). It answers "does this command reference an absolute path
// under a temp root?" — true blocks the persist lane; false lets it proceed.

const os = require('os');

// Trailing/leading shell metacharacters that can glue onto a token when a
// command is split on whitespace alone (`cd /tmp/foo;`, `(/tmp/foo)`, `/tmp/a|`).
// Stripped only for the purpose of recognizing the path — never mutates the
// caller's command string. Applied AFTER quote-stripping, so content that was
// genuinely inside quotes is unaffected by this trim.
const _TRIM_RE = /^[(]+|[);&|]+$/g;

// Names $TMPDIR explicitly as a temp root. An UNEXPANDED literal
// `$TMPDIR` / `${TMPDIR}` token in the command TEXT (this module never
// spawns a shell, so it never sees the expanded value) is itself a
// temp-root reference — the command will resolve to some temp path at
// execution time regardless of what this process's own env.TMPDIR holds.
// Matches only when the variable name is NOT immediately followed by more
// identifier characters (so `$TMPDIRECTORY`/`$TMPDIR_OTHER` do not match).
const _LITERAL_TMPDIR_VAR_RE = /\$\{?TMPDIR\}?(?![A-Za-z0-9_])/;

function _rootsFor(env) {
  const roots = new Set(['/tmp', '/private/tmp', '/var/folders']);
  const tmpdir = env && typeof env.TMPDIR === 'string' ? env.TMPDIR.trim() : '';
  if (tmpdir) roots.add(tmpdir.replace(/\/+$/, '') || '/');
  let osTmp = '';
  try { osTmp = os.tmpdir(); } catch { osTmp = ''; }
  if (osTmp) roots.add(String(osTmp).replace(/\/+$/, '') || '/');
  return [...roots].filter(Boolean);
}

function _underRoot(path, root) {
  if (!root) return false;
  return path === root || path.startsWith(`${root}/`);
}

// Quote-aware whitespace tokenizer: a double- or single-quoted span (e.g.
// `"/tmp/my file"`, `'/tmp/my file'`) is kept as ONE token with its quotes
// stripped and its internal whitespace preserved — a naive `.split(/\s+/)`
// would fracture `rm -rf "/tmp/my file"` into `"/tmp/my` and `file"`,
// neither of which starts with `/`, silently defeating the temp-root check
// on any quoted path containing a space.
function _tokenize(text) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (current) { tokens.push(current); current = ''; }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function _isUnderAnyRoot(candidate, roots) {
  const path = candidate.replace(_TRIM_RE, '');
  if (!path.startsWith('/')) return false;
  return roots.some((root) => _underRoot(path, root));
}

// isTempRootPrefix(command, [env]) — true when the command TEXT references a
// temp root: an absolute-path token (quoted or not, anywhere in the command,
// including inside a `KEY=value` assignment's value or a `--flag=value`
// argument) that falls under a temp root, OR a literal unexpanded `$TMPDIR`/
// `${TMPDIR}` reference. `env` defaults to process.env and is only ever read
// for TMPDIR — never mutated, never required.
function isTempRootPrefix(command, env = process.env) {
  const text = String(command || '');
  if (!text.trim()) return false;
  if (_LITERAL_TMPDIR_VAR_RE.test(text)) return true;

  const roots = _rootsFor(env);
  const tokens = _tokenize(text);
  for (const token of tokens) {
    if (_isUnderAnyRoot(token, roots)) return true;
    // A `KEY=value` env-assignment token OR a `--flag=value` argument: the
    // value half is where the actual path lives (`TMPDIR=/tmp/x mytool`,
    // `--out=/tmp/x`) — scan it too, not just the raw token itself.
    const eq = token.indexOf('=');
    if (eq > 0 && _isUnderAnyRoot(token.slice(eq + 1), roots)) return true;
  }
  return false;
}

module.exports = { isTempRootPrefix };
