'use strict';

// Generic, conservative extraction of TARGET PATHS from a shell command for one
// verb — powers path-aware "except" entries on Permission Manager deny rules
// ("deny rm everywhere, except when every target is under /tmp"). Works for any
// path-taking verb (rm, mv, cp, mkdir, touch, chmod, chown, dd, …) via small
// per-verb argument models below.
//
// This deliberately mirrors the hardening a former built-in blocklist rm
// matcher used (since removed from workers/approval-blocklist.js — that
// module is now 100% user-authored, no built-in rm target scoring remains):
// clause split on shell separators, env-assignment prefix skip, $()/backtick
// payload extraction, quoted-payload scanning, ~/$HOME expansion, // collapse,
// dot-segment refusal. The duplication here is intentional — path-aware deny
// rule "except" clauses are a Permission Manager feature independent of the
// blocklist.
//
// Everything FAILS CLOSED: a target we cannot resolve to an absolute path
// (relative, $VAR, backtick, redirect, dot-segment) never satisfies a path
// exception, so the deny rule stands and the command escalates to a human.

const os = require('os');

// Per-verb argument models — how to tell path TARGETS from non-path args.
//   skipLeadingArgs: N — skip the first N non-flag args (chmod's mode, chown's
//     owner). The remaining non-flag args are targets.
//   keyValueTargets: [keys] — targets come ONLY from key=value args (dd of=…);
//     other args (if=, count=, bs=) are not targets.
// Default model (any verb not listed): every non-flag arg is a target.
const VERB_ARG_MODELS = {
  chmod: { skipLeadingArgs: 1 },
  chown: { skipLeadingArgs: 1 },
  chgrp: { skipLeadingArgs: 1 },
  dd: { keyValueTargets: ['of'] },
};

// Pull command-substitution payloads out of a command: `$(…)` and backtick
// bodies become standalone scripts to scan, and are REMOVED from the main text
// so a substitution can't sever a verb from its real targets ("rm $(true) /etc").
// Quoted-string CONTENTS are appended as payloads too, so `bash -c "rm /etc/x"`
// is seen — a quoted span that doesn't invoke the verb contributes nothing.
function splitSubstitutionPayloads(cmd) {
  const payloads = [];
  const mainText = String(cmd || '')
    .replace(/\$\(([^)]*)\)/g, (_m, inner) => { payloads.push(inner); return ' '; })
    .replace(/`([^`]*)`/g, (_m, inner) => { payloads.push(inner); return ' '; });
  for (const m of mainText.matchAll(/"([^"]*)"|'([^']*)'/g)) {
    payloads.push(m[1] != null ? m[1] : m[2]);
  }
  return { mainText, payloads };
}

// Quote-aware tokenizer: groups "double-" and 'single-quoted' spans into one
// token (quotes stripped), so `rm "/tmp/build dir"` yields ONE target. An
// unterminated quote swallows the rest of the clause into the current token.
function _shellTokens(clause) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (const ch of String(clause || '')) {
    if (quote) {
      if (ch === quote) quote = null; else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) { if (cur) { tokens.push(cur); cur = ''; } continue; }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

// Extract the clauses of `text` that invoke `verbWords` (e.g. ['rm'] or
// ['git','clean'] — multi-word rule prefixes match in order), returning
// { targets: [raw tokens], recursive } per clause. Splits on shell separators,
// skips env-assignment prefixes, consumes flags (`--` ends them).
function extractVerbClauses(text, verbWords) {
  const words = Array.isArray(verbWords) ? verbWords.filter(Boolean) : [];
  const clauses = [];
  if (!words.length) return clauses;
  for (const clause of String(text || '').split(/&&|\|\||;|\||\n/)) {
    const tokens = _shellTokens(clause);
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1; // env prefix
    let invoked = true;
    for (let w = 0; w < words.length; w++) {
      if (tokens[i + w] !== words[w]) { invoked = false; break; }
    }
    if (!invoked) continue;
    i += words.length;
    const model = VERB_ARG_MODELS[words[0]] || {};
    let skip = model.skipLeadingArgs || 0;
    const targets = [];
    let recursive = false;
    let flagsDone = false;
    for (const tok of tokens.slice(i)) {
      if (!flagsDone && tok === '--') { flagsDone = true; continue; }
      if (!flagsDone && tok.startsWith('-') && tok.length > 1) {
        if (/^-[a-zA-Z]*[rR]/.test(tok) || tok === '--recursive') recursive = true;
        continue;
      }
      if (model.keyValueTargets) {
        const kv = tok.match(/^([A-Za-z_]+)=(.*)$/);
        if (kv && model.keyValueTargets.includes(kv[1])) targets.push(kv[2]);
        continue;
      }
      if (skip > 0) { skip -= 1; continue; }
      targets.push(tok);
    }
    clauses.push({ targets, recursive });
  }
  return clauses;
}

// Normalize one target token to an absolute path, or declare it unresolvable.
// Returns { abs: '/x/y' } | { unresolvable: true, why }.
function normalizeTargetPath(token, opts = {}) {
  const homedir = opts.homedir || os.homedir();
  let t = String(token || '').replace(/^['"]|['"]$/g, '');
  if (!t) return { unresolvable: true, why: 'empty' };
  t = t.replace(/^\$\{?HOME\}?(?=\/|$)/, '~');
  if (/[`$]/.test(t)) return { unresolvable: true, why: 'substitution' };
  if (t === '~') t = homedir;
  else if (t.startsWith('~/')) t = homedir + t.slice(1);
  t = t.replace(/\/{2,}/g, '/');
  while (t.length > 1 && t.endsWith('/')) t = t.slice(0, -1);
  if (!t.startsWith('/')) return { unresolvable: true, why: 'relative' };
  // A `.`/`..` segment can resolve ANYWHERE (/tmp/.. is /) — refuse to reason.
  if (/\/\.\.?(\/|$)/.test(t)) return { unresolvable: true, why: 'dot-segment' };
  return { abs: t };
}

// THE decision function for a path exception: true ⇔ the command invokes `verb`
// at least once (main text or substitution/quoted payloads) AND every invoking
// clause has ≥1 target AND every target normalizes to an absolute path strictly
// BELOW `root`. `root` itself is not "under" root — deleting the directory
// itself is a categorically bigger action (and the blocklist escalates
// top-level dirs regardless).
function allTargetsUnder(command, verb, root, opts = {}) {
  const verbWords = String(verb || '').trim().split(/\s+/).filter(Boolean);
  if (!verbWords.length) return false;
  const rootNorm = normalizeTargetPath(String(root || '').replace(/\/\*{1,2}$/, ''), opts);
  if (!rootNorm.abs) return false;
  const { mainText, payloads } = splitSubstitutionPayloads(command);
  let verbSeen = false;
  for (const piece of [mainText, ...payloads]) {
    for (const clause of extractVerbClauses(piece, verbWords)) {
      verbSeen = true;
      if (!clause.targets.length) return false; // can't see what it operates on
      for (const target of clause.targets) {
        const n = normalizeTargetPath(target, opts);
        if (!n.abs || !n.abs.startsWith(rootNorm.abs + '/')) return false;
      }
    }
  }
  return verbSeen;
}

module.exports = {
  extractVerbClauses,
  splitSubstitutionPayloads,
  normalizeTargetPath,
  allTargetsUnder,
  VERB_ARG_MODELS,
  // lib/claude-bash-edit-diff.js's
  // git-step test splits clauses and tokenizes them the same way this file does, so it reuses the
  // one tokenizer instead of growing a second one.
  shellTokens: _shellTokens,
};
