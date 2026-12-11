'use strict';

const path = require('node:path');

// The LEAD's own long commands and self-edits past a budget are DENIED, not
// advised. An autonomous lead never sees an `ask`, so an advisory notice is not a control
//
// This module is PURE — no I/O, no clock, no DB, no process state. It answers one question:
// given the tool the lead is about to run and what the tracker knows about THIS prompt,
// should the seam refuse it outright? Both seams (the Claude PreToolUse hook and the Codex
// approval bridge) call this one function so the rule cannot drift between them.
//
// Two rules, both with budgets, never a deny at zero:
//   1. lead_long_command   — a full suite / gate / census run belongs to a delegated worker.
//   2. lead_self_edit_budget — the 5th self-edit in a prompt with no delegation.

// Provenance: 1–4-edit lead turns cost far less per turn than 5+-edit turns.
// Four is where the cost curve breaks, and it is the fixed budget number.
const SELF_EDIT_BUDGET = 4;

// The tools that count as a "self-edit" for the budget. `MultiEdit` is included even
// though Claude Code has retired it in favour of parallel Edit calls — an older client
// that still emits it must not escape the budget.
const EDIT_TOOLS = Object.freeze(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// Paths a lead may keep editing past the budget: planning/doc/agent-scaffolding surfaces
// whose edits are the lead's own job (a brief, a planning note, a memory note, a worktree
// config). The match is
// against the file's REPO PATH — the path below the file's OWN worktree root, never a
// cwd-relative one — so a nested `docs/` folder (the denied planning docs) is exempt
// whatever the session's cwd is. `^\.claude\/` is anchored, so worktree CODE is no longer
// exempt for a root-cwd lead while a repo's own `.claude/` still is.
const EDIT_EXEMPT_REPO_RE = /(^|\/)(?:docs|\.briefs|memory)\/|^\.claude\/|\.md$/;

// The same question for a file OUTSIDE the repo (the observed outside-cwd `.md` denials: briefs
// in sibling worktrees, scratch commit messages, memory notes). An outside `.js`/`.sh` is still
// budgeted — the exemption is the file TYPE, not its location.
const EDIT_EXEMPT_OUTSIDE_RE = /\.(?:md|txt)$|(^|\/)memory\//;

// `…/.claude/worktrees/<name>/<repo path>` — the segment that separates a worktree's root from the
// path below it (what classifyEditPath calls the repo path).
const WORKTREE_SEGMENT_RE = /\/\.claude\/worktrees\/[^/]+\/(.+)$/;

// Kept as an alias: the earlier name, still exported for existing readers.
const EDIT_EXEMPT_RE = EDIT_EXEMPT_REPO_RE;

// The two fixed reasons. Their
// PREFIXES are frozen: bin/lead-work-census.js#DENY_TEXT_RES counts denials by matching them,
// so later changes append to these strings and never reword them.
const LONG_COMMAND_REASON = 'Delegate this: write a brief and call memda_delegate_implementation (worker_profile implementation runs the gate preflight; review for a census). Single-file tests stay allowed.';
const SELF_EDIT_REASON = 'Self-edit budget (4 per prompt without a delegation) reached: brief a worker for the rest.';

// The actionable half of a self-edit denial — the count, the file (repo path, or the basename
// for a file outside the repo: never an absolute or home path), and the exemption list in plain
// words. `shown` is only ever a repo path or a basename (see classifyEditPath).
function _selfEditReasonText(edits, shown) {
  return `${SELF_EDIT_REASON} This prompt has made ${edits} edits and no delegation; ${shown} is not a planning file `
    + '(exempt: any docs/, .briefs/ or memory/ folder, .claude/, *.md; outside the repo also *.txt). '
    + 'Retrying this edit is refused the same way.';
}

// The long-command denial names the matched rule, then the same retry sentence.
function _longCommandReasonText(rule) {
  return `${LONG_COMMAND_REASON} (rule: ${rule}) Retrying this command is refused the same way.`;
}

// The second denial for the same target in one prompt escalates (never a `continue:false` —
// the refusal text is the agent's only channel).
// A PROGRAM LANE never tells the owner to come to its own session — its
// refusal goes to its EM, so the suffix names the EM door instead. Every other lead keeps today's
// text. `isProgramLane` is threaded from decideLeadWork's input (its caller, same file); the callers
// of decideLeadWork pass it when they know the session is a lane.
function _repeatSuffix(repeat, isProgramLane) {
  if (repeat < 2) return '';
  if (isProgramLane) {
    return ` REPEATED: refusal #${repeat} for this target in this prompt. Stop retrying it — delegate it now, or report it to your EM: memda_program_report { question, default }.`;
  }
  return ` REPEATED: refusal #${repeat} for this target in this prompt. Stop retrying it — delegate it now, or end your turn and tell the owner what is blocked.`;
}

// The prior denial count for this target in the current prompt, from the tracker's snapshot. A
// missing/odd value reads as 0 (fail open: an unreadable count never escalates on its own).
function _priorDenies(deniesThisPrompt, denyKey) {
  if (!deniesThisPrompt || typeof deniesThisPrompt !== 'object') return 0;
  const prior = Number(deniesThisPrompt[denyKey]);
  return Number.isFinite(prior) && prior > 0 ? prior : 0;
}

// Tool names that carry a shell command. Deliberately a closed set: `Read`/`Grep`/`Glob`
// also arrive with a `command` string (the path/pattern), and a rule keyed on raw text
// would refuse a Read whose path merely contains `tools/test-gate.sh`.
const COMMAND_TOOLS = Object.freeze(['Bash', 'Bash command']);

// The long-command rules, in reporting order: the first match wins, so the
// recorded `rule` is stable when two rules could both name one clause. These are
// NAMES now — they are matched against each EXECUTED CLAUSE of the command (see
// executedClause/_matchLongCommandRule), never against the raw text, so a command that only
// MENTIONS a gate path (`cat tools/nightly-gate.sh`, `git log -- tools/test-gate.sh`) is not a
// gate run and is not denied. The array (same names, same order) is kept for readers.
const LONG_COMMAND_RES = Object.freeze([
  { name: 'test-gate' },
  { name: 'run-test-suite-tier' },
  { name: 'run-hermetic-tier' },
  { name: 'npm-test-bare' },
  { name: 'nightly-gate' },
  { name: 'census' },
]);

// The command KINDS that stay the lead's own: landing is a lead-owned action (`land submit`,
// `bin/land.js`) and `git` is the lead's bread and butter. These are clause-level
// facts, not an escape hatch for the whole string — `git fetch && npm test` no longer
// exempts the `npm test` clause. Kept for readers of the old names.
const COMMAND_EXEMPT_RES = Object.freeze([
  { name: 'land.js' },
  { name: 'land submit' },
  { name: 'git' },
  { name: 'single-file run-test-suite' },
  { name: 'single-file run-hermetic' },
]);

// Programs whose ARGUMENTS are data, not executed commands: a path inside one of these is a
// MENTION (`wc -l bin/lead-wait-census.js`, `grep -n 'tools/test-gate.sh' AGENTS.md`,
// `sed -n 1,40p bin/lead-scorecard.js`). `git` is here too — its subcommands (`log`, `diff`)
// habitually quote gate paths.
const MENTION_ONLY_PROGRAMS = new Set([
  'cat', 'wc', 'grep', 'rg', 'sed', 'awk', 'head', 'tail', 'less', 'more', 'ls', 'test',
  '[', 'git', 'echo', 'printf', 'stat', 'file', 'diff', 'find', 'jq',
]);

// A census script is a census run unless it writes its structured output to a file.
const CENSUS_JS_RE = /(^|\/)bin\/[a-z-]*census[a-z-]*\.js$/;

// The flags that turn a suite runner into a long command (a single-file run has none of them).
const TIER_FLAGS = Object.freeze(['--tier', '--changed', '--full']);

const SHELL_PROGRAMS = new Set(['bash', 'sh', 'zsh']);

// Transparent prefixes: `timeout 600 bash …`, `nohup …`, `env FOO=1 …`, `nice -n 5 …`.
const TRANSPARENT_PROGRAMS = new Set(['time', 'nohup', 'exec', 'command']);

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

// `timeout` options whose VALUE is the next token.
const TIMEOUT_VALUE_OPTIONS = new Set(['-k', '-s', '--kill-after', '--signal']);

// Drop heredoc BODIES (they are data, not commands) while keeping the command line itself:
// `git commit -F - <<'EOF'\nfix: npm test now passes\nEOF` normalises to `git commit -F -`.
// A `<<<` here-string is NOT a heredoc, and a heredoc WITHOUT a closing delimiter line is
// left exactly as written (truncating it would silently drop the rest of the command).
function _normalizeCommand(command) {
  let out = String(command || '').replace(/\r/g, '\n');
  for (let guard = 0; guard < 100; guard += 1) {
    const m = /(^|[^<])<<-?\s*['"]?(\w+)['"]?/.exec(out);
    if (!m) break;
    const markerAt = m.index + m[1].length;
    const delimiter = m[2];
    const lineEnd = out.indexOf('\n', markerAt);
    if (lineEnd === -1) break;
    const lines = out.slice(lineEnd + 1).split('\n');
    const bodyEnd = lines.findIndex(line => line.trim() === delimiter);
    if (bodyEnd === -1) break;
    out = `${out.slice(0, markerAt)}\n${lines.slice(bodyEnd + 1).join('\n')}`;
  }
  return out;
}

// Split a command into EXECUTED CLAUSES at depth 0 and outside quotes: `&&`, `||`, `;`, `|`,
// a lone `&`, and newlines. Quotes and `$( … )` keep their separators inside the clause
// (the quote characters are kept in the clause text for executedClause to strip).
function splitClauses(command) {
  const s = String(command == null ? '' : command);
  const clauses = [];
  let buf = '';
  let i = 0;
  let single = false;
  let double = false;
  let depth = 0;
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (single) {
      buf += ch;
      if (ch === "'") single = false;
      i += 1; continue;
    }
    if (double) {
      if (ch === '\\' && next !== undefined) { buf += ch + next; i += 2; continue; }
      buf += ch;
      if (ch === '"') double = false;
      i += 1; continue;
    }
    if (ch === '\\' && next !== undefined) { buf += ch + next; i += 2; continue; }
    if (ch === "'") { single = true; buf += ch; i += 1; continue; }
    if (ch === '"') { double = true; buf += ch; i += 1; continue; }
    if (depth > 0) {
      if (ch === '$' && next === '(') { depth += 1; buf += '$('; i += 2; continue; }
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      buf += ch; i += 1; continue;
    }
    if (ch === '$' && next === '(') { depth += 1; buf += '$('; i += 2; continue; }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      clauses.push(buf); buf = ''; i += 2; continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n') {
      clauses.push(buf); buf = ''; i += 1; continue;
    }
    buf += ch; i += 1;
  }
  clauses.push(buf);
  return clauses.map(c => c.trim()).filter(Boolean);
}

// Tokenize a clause, honouring single/double quotes (quote characters are stripped) and
// backslash escapes.
function _tokenize(clause) {
  const s = String(clause == null ? '' : clause);
  const tokens = [];
  let buf = '';
  let pending = false;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (pending) { tokens.push(buf); buf = ''; pending = false; }
      i += 1; continue;
    }
    pending = true;
    if (ch === '\\' && i + 1 < s.length) { buf += s[i + 1]; i += 2; continue; }
    if (ch === "'") {
      i += 1;
      while (i < s.length && s[i] !== "'") { buf += s[i]; i += 1; }
      i += 1; continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length) { buf += s[i + 1]; i += 2; continue; }
        buf += s[i]; i += 1;
      }
      i += 1; continue;
    }
    buf += ch; i += 1;
  }
  if (pending) tokens.push(buf);
  return tokens;
}

// Strip the transparent prefixes off a token list: env assignments, `time`/`nohup`/`exec`/
// `command`, `env [-x|NAME=v]…`, `nice [-n N]`, `timeout [opts] DURATION`, and the
// `node tools/bounded.js|tools/durable-job.js … --` deadline wrapper (which drops its own
// arguments through the `--`).
function _stripWrappers(tokens) {
  let i = 0;
  let guard = 0;
  while (i < tokens.length && guard < 64) {
    guard += 1;
    const token = tokens[i];
    if (!token) { i += 1; continue; }
    if (ENV_ASSIGN_RE.test(token)) { i += 1; continue; }
    if (TRANSPARENT_PROGRAMS.has(token)) { i += 1; continue; }
    if (token === 'env') {
      i += 1;
      while (i < tokens.length && (tokens[i].startsWith('-') || ENV_ASSIGN_RE.test(tokens[i]))) i += 1;
      continue;
    }
    if (token === 'nice') {
      i += 1;
      while (i < tokens.length && tokens[i].startsWith('-') && tokens[i] !== '--') {
        const isCount = tokens[i] === '-n';
        i += 1;
        if (isCount && i < tokens.length) i += 1;
      }
      continue;
    }
    if (token === 'timeout') {
      i += 1;
      while (i < tokens.length && tokens[i].startsWith('-') && tokens[i] !== '--') {
        const option = tokens[i];
        i += 1;
        // These take the NEXT token as their value (`-k 5 600`), so the duration is still
        // the token after them. The `--opt=value` spelling carries its own value.
        if (TIMEOUT_VALUE_OPTIONS.has(option)) i += 1;
      }
      if (i < tokens.length) i += 1; // the duration
      continue;
    }
    // Two plain regexes, not one alternation-group regex: the export tool's path-literal
    // rewriter proves a repo-root path by scanning an unbroken `/`-separated character run
    // (`bin/lib-path-literals.js`'s RUN_CHAR scan stops at a regex operator like `(`, `)`,
    // `|`). `/(^|\/)bin\/(?:bounded|durable-job)\.js$/` splits into disconnected pieces
    // (`bin/`, `bounded`, `durable-job`, `.js`) that never prove a two-segment path, so the
    // export leaves it unrewritten — the regex still says `bin/` after the export renames
    // the directory to `tools/`, and the wrapper is never stripped in the exported layout.
    if (token === 'node' && i + 1 < tokens.length
      && (/(^|\/)tools\/bounded\.js$/.test(tokens[i + 1]) || /(^|\/)tools\/durable-job\.js$/.test(tokens[i + 1]))) {
      const separator = tokens.indexOf('--', i + 2);
      if (separator === -1) break; // the wrapper itself is the command
      i = separator + 1;
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

// The executed command of one clause: `{ program, args, text }`, with the transparent
// prefixes removed. A clause that is just wrappers (`cd DIR`) yields its own program.
function executedClause(clause) {
  const rest = _stripWrappers(_tokenize(clause));
  const program = rest.length ? rest[0] : '';
  const args = rest.slice(1);
  return { program, args, text: `${program} ${args.join(' ')}` };
}

function _firstNonOptionIndex(args) {
  for (let i = 0; i < args.length; i += 1) {
    if (!args[i].startsWith('-')) return i;
  }
  return -1;
}

function _firstNonOption(args) {
  const at = _firstNonOptionIndex(args);
  return at === -1 ? '' : args[at];
}

function _endsWithPath(target, suffix) {
  if (!target) return false;
  return target === suffix || target.endsWith(`/${suffix}`);
}

// `bash -c '<script>'` / `sh -lc "<script>"` — returns the script string, or false when the
// clause is not a `-c` wrapper.
function _inlineScript(ex) {
  if (!SHELL_PROGRAMS.has(ex.program)) return false;
  for (let i = 0; i < ex.args.length; i += 1) {
    const arg = ex.args[i];
    if (arg === '--') return false;
    if (!arg.startsWith('-')) return false;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) return i + 1 < ex.args.length ? ex.args[i + 1] : '';
  }
  return false;
}

// `bash -n script` / `node --check script` parses the script, it does not run it. The flag
// must come BEFORE the script — `bash tools/test-gate.sh -n` RUNS the gate, passing `-n` to it.
function _isSyntaxCheck(ex) {
  const scriptAt = _firstNonOptionIndex(ex.args);
  if (scriptAt <= 0) return false;
  const flags = ex.args.slice(0, scriptAt);
  if (ex.program === 'node') return flags.some(flag => flag === '--check' || flag === '-c');
  if (SHELL_PROGRAMS.has(ex.program)) return flags.includes('-n');
  return false;
}

// A path in the arguments of these programs is a MENTION, never a run; `land`/`land.js` are
// the lead's own landing action.
function _isMentionOnly(ex) {
  if (MENTION_ONLY_PROGRAMS.has(ex.program)) return true;
  if (ex.program === 'land' || _endsWithPath(ex.program, 'land.js')) return true;
  return _endsWithPath(_firstNonOption(ex.args), 'land.js');
}

// A census run writes its structured output to a file with either `--json <file>` or
// `--json=<file>`; a bare `--json` with nothing after it does not count.
function _hasJsonFileArg(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json' && i + 1 < args.length) return true;
    if (arg.startsWith('--json=') && arg.length > '--json='.length) return true;
  }
  return false;
}

// The long-command rule an EXECUTED clause matches, or ''.
function _matchLongCommandRule(ex) {
  const { program, args } = ex;
  if (!program) return '';
  const target = SHELL_PROGRAMS.has(program) ? _firstNonOption(args) : program;
  if (_endsWithPath(target, 'tools/test-gate.sh')) return 'test-gate';
  const firstArg = _firstNonOption(args);
  if (program === 'node' && _endsWithPath(firstArg, 'run-test-suite.js')
    && args.some(arg => TIER_FLAGS.includes(arg))) return 'run-test-suite-tier';
  if (program === 'node' && _endsWithPath(firstArg, 'run-hermetic.js') && args.includes('--tier')) {
    return 'run-hermetic-tier';
  }
  if (program === 'npm' && (args[0] === 'test' || args[0] === 't')) return 'npm-test-bare';
  if (program === 'npm' && args[0] === 'run' && args[1] === 'test') return 'npm-test-bare';
  if (_endsWithPath(target, 'tools/nightly-gate.sh')) return 'nightly-gate';
  if (program === 'node' && CENSUS_JS_RE.test(firstArg) && !_hasJsonFileArg(args)) return 'census';
  return '';
}

// The fast loop the reason text keeps: a SINGLE-file suite run with no tier flag. Only
// the clause that IS that run is exempt — it never covers a neighbouring clause.
function _isExemptClause(ex) {
  if (ex.program !== 'node') return false;
  const firstArg = _firstNonOption(ex.args);
  if (!/(^|\/)run-(?:test-suite|hermetic)\.js$/.test(firstArg)) return false;
  if (ex.args.some(arg => TIER_FLAGS.includes(arg))) return false;
  return ex.args.some(arg => arg.endsWith('.test.js'));
}

// The inner text of every `$( … )` and backtick substitution in a clause. Command
// substitution is EXECUTED even inside double quotes and even when the outer program only
// reads text (`echo "$(npm test)"`), but never inside single quotes.
function _commandSubstitutions(clause) {
  const s = String(clause == null ? '' : clause);
  const found = [];
  let i = 0;
  let single = false;
  let double = false;
  while (i < s.length) {
    const ch = s[i];
    if (single) {
      if (ch === "'") single = false;
      i += 1; continue;
    }
    if (ch === '\\' && i + 1 < s.length) { i += 2; continue; }
    if (!double && ch === "'") { single = true; i += 1; continue; }
    if (ch === '"') { double = !double; i += 1; continue; }
    if (ch === '$' && s[i + 1] === '(') {
      let nesting = 1;
      let j = i + 2;
      let innerSingle = false;
      while (j < s.length && nesting > 0) {
        const cj = s[j];
        if (cj === '\\' && j + 1 < s.length) { j += 2; continue; }
        if (innerSingle) {
          if (cj === "'") innerSingle = false;
          j += 1; continue;
        }
        if (cj === "'") { innerSingle = true; j += 1; continue; }
        if (cj === '(') nesting += 1;
        else if (cj === ')') nesting -= 1;
        j += 1;
      }
      found.push(s.slice(i + 2, nesting === 0 ? j - 1 : s.length));
      i = j; continue;
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < s.length && s[j] !== '`') {
        if (s[j] === '\\' && j + 1 < s.length) { j += 2; continue; }
        j += 1;
      }
      found.push(s.slice(i + 1, Math.min(j, s.length)));
      i = j + 1; continue;
    }
    i += 1;
  }
  return found.filter(text => text.trim());
}

// Every clause of `command` that the shell would actually EXECUTE: shell `-c` strings and
// `$( … )` / backtick substitutions are unwrapped recursively (bounded).
function _executedClauses(command, depth = 0) {
  const out = [];
  for (const clause of splitClauses(command)) {
    const ex = executedClause(clause);
    if (ex.program) {
      const script = depth < 3 ? _inlineScript(ex) : false;
      if (script !== false) {
        out.push(..._executedClauses(script, depth + 1));
      } else if (!_isSyntaxCheck(ex) && !_isMentionOnly(ex)) {
        out.push(ex);
      }
    }
    // Substitutions run regardless of what the outer program does with their output.
    if (depth < 3) {
      for (const inner of _commandSubstitutions(clause)) {
        out.push(..._executedClauses(inner, depth + 1));
      }
    }
  }
  return out;
}

// The rule name for a command is the first EXECUTED, non-exempt clause that matches.
function _ruleNameForCommand(command) {
  if (!command) return '';
  for (const ex of _executedClauses(command)) {
    const rule = _matchLongCommandRule(ex);
    if (rule && !_isExemptClause(ex)) return rule;
  }
  return '';
}

// -----------------------------------------------------------------------------------------------
// The pattern-kill rule: role-free and absolute.
//
// Provenance: a worker on this host stopped OTHER sessions' work by selecting their processes by
// name —
//   ps -eo pid,args | grep -E "…" | grep -v grep | awk '{print $1}' | xargs kill
// — and SIGTERMed them. Every session here shares ONE pid space, so a kill whose pid list is chosen
// by NAME or PATTERN is never scoped to the caller's own work. The rule refuses those shapes
// outright, for every session: it is NOT part of the self-edit budget and never reads `sessionRole`, because a
// worker's pattern-kill is exactly as destructive as a lead's.
//
// The decision is made on this module's clause and substitution parse, never on the raw text alone,
// so a pattern-kill hidden inside `$( … )`, in backticks, in a shell `-c` script or in an
// `ssh host "<remote command>"` string is still seen (the same parse decideLeadWork already uses).
//
// ALLOWED (explicit pids only): `kill 1234`, `kill -9 1234 5678`, `kill "$PID"`, `kill ${PID}`,
// `kill "$(cat run/session.pid)"`, `kill -0 1234`, `kill -l`, `Stop-Process -Id 1234`,
// `taskkill /PID 1234`, and every read-only `ps`/`pgrep`/`ss`/`lsof`/`fuser` that kills nothing.
const PATTERN_KILL_REASON = 'Pattern-kill commands are refused: this host runs every session in one '
  + 'pid space, so a kill whose pid list is selected by name or pattern can SIGTERM another session\'s '
  + 'processes. Stop only your OWN work: kill an explicit numeric pid (`kill <pid>`), or use '
  + 'TaskStop <task-id>. Do not use pkill/killall, `ps | grep | xargs kill`, `kill $(pgrep …)`, '
  + '`fuser -k`, `Stop-Process -Name` or `taskkill /IM`.';

// A pid-list source that selects by NAME or PATTERN rather than naming explicit pids. Spelled as a
// regex (never as a quoted program name: lint/platform-seam.config.json pattern 9 counts those).
const PATTERN_PID_SOURCE_RE = /(?:^|[\\/])(?:ps|pgrep|pidof|lsof|ss|netstat|fuser|sockstat)(?:\.exe)?$/;

// Command words a shell runs THROUGH (`sudo pkill x`, `doas killall x`). _stripWrappers does not
// drop these, so this rule looks past them itself.
const KILL_WRAPPER_WORDS = new Set(['sudo', 'doas', 'env', 'nohup', 'setsid', 'command', 'exec', 'time', 'nice', 'ionice', 'stdbuf', 'busybox']);

// The pattern-kill program words, as one regex for the reason above.
const KILL_PROGRAM_RE = /^(?:pkill|killall)(?:\.exe)?$/;

// The Windows/PowerShell spellings of a NAME kill. `Stop-Process -Id <n>` and `taskkill /PID <n>`
// name explicit pids and never match.
const WIN_STOP_NAME_RE = /\bStop-Process\b[^\n]*?\s-Name\b/i;
const WIN_GET_PIPE_STOP_RE = /\bGet-Process\b[^\n]*\|\s*(?:[\w./\\-]*[\\/])?Stop-Process\b/i;
const WIN_TASKKILL_IM_RE = /\btaskkill(?:\.exe)?\b[^\n]*\s\/IM(?:\s|$)/i;

// An explicit pid: what the agent's OWN work is named by, never a name/pattern lookup. A decimal
// number, a NEGATIVE number (a process group, `kill -- -12345`), a job spec (`%1`, `%%`, `%-`), the
// last background pid (`$!`), or a shell variable (`$PID`, `${PID}` — quoted or not, since the
// tokenizer strips the quotes).
const EXPLICIT_PID_RE = /^(?:-?\d+|%[%+-]?[A-Za-z0-9_]*|-?\$\{?[A-Za-z_!$][A-Za-z0-9_]*\}?)$/;

// `ssh [-opts] host <remote command…>`: the options whose VALUE is the next token.
const SSH_VALUE_OPTIONS = new Set(['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w']);

// A token as its program word: the last `\`/`/`-separated segment (`/usr/bin/pkill` -> `pkill`).
function _programWord(token) {
  return String(token == null ? '' : token).split(/[\\/]/).pop();
}

// The command word of a token list: the first token that is not a wrapper word, an option, a bare
// number or a `NAME=value` assignment.
function _commandWordAfterWrappers(words) {
  for (const token of words) {
    if (!token) continue;
    if (ENV_ASSIGN_RE.test(token)) continue;
    if (token.startsWith('-')) continue;
    if (/^\d+$/.test(token)) continue;
    const word = _programWord(token);
    if (KILL_WRAPPER_WORDS.has(word)) continue;
    return word;
  }
  return '';
}

// The operand tokens of a pid-taking program: every token that is not an option, with the VALUE of
// the options that take one (`kill -s TERM 1234`, `xargs -n 1 kill`) skipped too. `--` is the
// operand separator, never an option: everything after it is an operand, which is what makes
// `kill -TERM -- -12345` (a process group) and `kill -- -$PGID` explicit rather than a pattern.
function _pidOperands(args) {
  const out = [];
  let skipValue = false;
  let afterSeparator = false;
  for (const arg of args) {
    if (skipValue) { skipValue = false; continue; }
    if (arg === '--') { afterSeparator = true; continue; }
    if (!afterSeparator && arg.startsWith('-')) {
      if (arg === '-s' || arg === '--signal' || arg === '-n') skipValue = true;
      continue;
    }
    out.push(arg);
  }
  return out;
}

// A `kill` whose pid list is COMPUTED by a substitution that selects by name/pattern, or that names
// no pid at all (`kill -9` with nothing to signal is never a legitimate explicit-pid stop).
function _killIsPatternFed(ex) {
  const subs = _commandSubstitutions(ex.text);
  if (subs.length) {
    for (const inner of subs) {
      for (const sub of _executedClauses(inner)) {
        if (PATTERN_PID_SOURCE_RE.test(_programWord(sub.program))) return true;
      }
    }
    return false; // a substitution that runs no selector (`$(cat run/session.pid)`) yields a pid
  }
  const operands = _pidOperands(ex.args);
  // `kill -l` / `kill -L` only LIST signals; every other bare `kill` names nothing to signal.
  if (!operands.length) return !ex.args.some(arg => /^-[A-Za-z]*[lLvV]$/.test(arg));
  return !operands.every(op => EXPLICIT_PID_RE.test(op));
}

// `… | xargs kill` / `xargs -r kill` / `xargs -I{} kill {}`: the argv xargs builds is whatever the
// left-hand side produced, and a name/pattern selector produces a name-derived pid list.
function _xargsLaunchesKill(args) {
  return _pidOperands(args).some(op => KILL_PROGRAM_RE.test(_programWord(op)) || _programWord(op) === 'kill');
}

// `fuser -k` (or `-K`) kills every process holding the named file or socket — the pattern form.
function _fuserKills(args) {
  return args.some(arg => /^--?[^-\s]*[kK]/.test(arg));
}

// ── pid lists DERIVED inside a shell loop ───────────────────────────────────────────────────────
// `pgrep -f x | while read p; do kill $p; done` and `for p in $(ps … | grep … | awk …); do kill $p; done`
// are the incident's shape written as a loop: the kill's operand is a VARIABLE whose value came from a
// name/pattern source, so the operand's spelling proves nothing. Judged on where the LIST came from.

// A name/pattern pid source reached as a command line of its own: `$(pgrep x)`, `ps aux | grep foo | awk …`.
function _textRunsPatternPidSource(text) {
  return _executedClauses(String(text == null ? '' : text))
    .some(ex => PATTERN_PID_SOURCE_RE.test(_programWord(ex.program)));
}

// The text with every single-quoted span removed: a loop inside single quotes is DATA the shell never
// runs (`awk '{print $2}'`, `echo 'for p in …; do kill $p; done'`), so the loop scan must not read it.
function _withoutSingleQuoted(text) {
  const s = String(text == null ? '' : text);
  let out = '';
  let i = 0;
  let single = false;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length) { if (!single) out += ch + s[i + 1]; i += 2; continue; }
    if (ch === "'") { single = !single; i += 1; continue; }
    if (!single) out += ch;
    i += 1;
  }
  return out;
}

// The extent of a loop whose `do` has just been consumed: its body up to the matching `done` (nested
// pairs are counted) and the text after that `done` — or null when the loop is not terminated.
function _loopExtentAfter(text) {
  const re = /\b(do|done)\b/g;
  let depth = 1;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[1] === 'do') depth += 1;
    else {
      depth -= 1;
      if (depth === 0) return { body: text.slice(0, m.index), after: text.slice(m.index + 4) };
    }
  }
  return null;
}

// A `<(...)` process substitution feeding a loop from AFTER its `done`:
// `while read p; do kill $p; done < <(pgrep x)`.
function _processSubstitutionFed(text) {
  const m = /<\(([\s\S]*?)\)/.exec(String(text == null ? '' : text));
  return Boolean(m) && _textRunsPatternPidSource(m[1]);
}

// The variable a loop head binds: `for p in …`, `while read [-r] p`, `until read p`.
function _loopVariable(head) {
  const forVar = /^\s*for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\b/.exec(head);
  if (forVar) return forVar[1];
  const readVar = /\bread\b(?:\s+-[A-Za-z]+)*\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(head);
  return readVar ? readVar[1] : '';
}

// Whether a loop body stops the loop's own variable: `do kill $p`, `do kill -9 "$p"`,
// `do kill -- -$p` (the group of that pid), `do echo $p | xargs kill`.
function _bodyKillsLoopVariable(body, name) {
  if (!name) return false;
  const refs = new Set([`$${name}`, `\${${name}}`, `-$${name}`, `-\${${name}}`]);
  const text = String(body == null ? '' : body).replace(/^\s*do\b/, '');
  for (const ex of _executedClauses(text)) {
    const word = _commandWordAfterWrappers([ex.program, ...ex.args]);
    if (word === 'kill' && ex.args.some(arg => refs.has(arg))) return true;
    if (word === 'xargs' && _xargsLaunchesKill(ex.args)) return true;
  }
  return false;
}

// Whether the loop at `at` is FED by a name/pattern source: a `for` whose word list computes one, a
// `while`/`until` whose reader side is one in the pipe directly above it, or a `<(...)` substitution
// hung off the loop's `done`. A `;`-separated neighbour and a plain redirection are not feeders, so
// `while read p; do kill $p; done < .briefs/x/pids.txt` stays allowed.
function _loopIsFedByPatternSource(text, at, kind, head, after) {
  if (kind === 'for') {
    const words = /^\s*for\s+[A-Za-z_][A-Za-z0-9_]*\s+in\b([\s\S]*)$/.exec(head);
    return Boolean(words) && _textRunsPatternPidSource(words[1]);
  }
  const before = text.slice(0, at);
  const sep = Math.max(before.lastIndexOf('|'), before.lastIndexOf(';'), before.lastIndexOf('\n'));
  // A pipe directly above the loop whose reader side selects by name/pattern.
  if (sep !== -1 && before[sep] === '|' && before[sep - 1] !== '|' && _textRunsPatternPidSource(before.slice(0, sep))) return true;
  return _processSubstitutionFed(after);
}

// The keyword scan of one shell program text (no shell clause structure): `while`/`until`/`for` loops
// whose head is fed by a name/pattern source and whose body stops the loop's variable.
function _textHasPatternFedKillLoop(text) {
  const re = /\b(while|until|for)\b/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const rest = text.slice(m.index);
    const headEnd = rest.search(/[;\n]|\bdo\b/);
    if (headEnd === -1) continue;
    const head = rest.slice(0, headEnd);
    const doAt = rest.search(/\bdo\b/);
    if (doAt === -1) continue;
    const extent = _loopExtentAfter(rest.slice(doAt + 2));
    if (!extent) continue;
    if (!_loopIsFedByPatternSource(text, m.index, m[1], head, extent.after)) continue;
    if (_bodyKillsLoopVariable(extent.body, _loopVariable(head))) return true;
  }
  return false;
}

// Whether any `while`/`until`/`for` loop in `text` derives its pid list from a name/pattern source and
// stops that loop's variable. Single-quoted spans are dropped for the text scan — that text is data —
// but a `bash -c '<script>'` script is READ, because the shell runs it: the clause tokenizer hands the
// script over whole, so a loop hidden there is scanned on its own.
function _loopOverPatternPids(text, depth = 0) {
  if (_textHasPatternFedKillLoop(_withoutSingleQuoted(text))) return true;
  if (depth >= 3) return false;
  for (const clause of splitClauses(text)) {
    const ex = executedClause(clause);
    const script = ex.program ? _inlineScript(ex) : false;
    if (typeof script === 'string' && script && _loopOverPatternPids(script, depth + 1)) return true;
  }
  return false;
}

// The remote command of an `ssh` clause: the tokens after the host operand, re-joined.
function _sshRemoteCommand(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) i += SSH_VALUE_OPTIONS.has(args[i]) ? 2 : 1;
  return args.slice(i + 1).join(' ');
}

// One executed clause that launches a pattern-kill.
function _clauseLaunchesPatternKill(ex, depth) {
  const words = [ex.program, ...ex.args];
  const head = _programWord(words[0]);
  // `sudo -u bob pkill x` hides the program behind the wrapper's own flags: for a wrapper head, any
  // later token naming a pattern-kill program is enough.
  if (KILL_WRAPPER_WORDS.has(head) && words.slice(1).some(t => KILL_PROGRAM_RE.test(_programWord(t)))) return true;
  if (WIN_STOP_NAME_RE.test(ex.text) || WIN_TASKKILL_IM_RE.test(ex.text)) return true;
  const word = _commandWordAfterWrappers(words);
  if (KILL_PROGRAM_RE.test(word)) return true;
  if (word === 'kill') return _killIsPatternFed(ex);
  if (word === 'xargs') return _xargsLaunchesKill(ex.args);
  if (word === 'fuser') return _fuserKills(ex.args);
  if (word === 'ssh') return depth < 3 && _patternKillAt(_sshRemoteCommand(ex.args), depth + 1);
  return false;
}

// Whether a command string launches a pattern-kill anywhere the shell would execute it.
function _patternKillAt(command, depth) {
  const text = _normalizeCommand(command);
  if (!text) return false;
  // splitClauses drops the `|`, and the Get-Process pipe IS the whole pattern: match it on the text.
  if (WIN_GET_PIPE_STOP_RE.test(text)) return true;
  // A pid list DERIVED inside a loop (`… | while read p; do kill $p; done`, `for p in $(pgrep x); …`):
  // the operand is a variable, so the rule reads where the LIST came from. A loop quoted as data is
  // not run, a loop inside a `-c` script is — `_loopOverPatternPids` draws that line.
  if (_loopOverPatternPids(text)) return true;
  for (const ex of _executedClauses(text)) {
    if (_clauseLaunchesPatternKill(ex, depth)) return true;
  }
  return false;
}

/**
 * The pattern-kill rule: `null` to allow, else the deny reason. Pure and total.
 *
 * Role-free by design (see the provenance note above): it is consulted for every session, not only
 * for a lead, so it takes the raw PreToolUse hook alongside the other two bridge-side refusals.
 *
 * @param {{hook_event_name?: string, tool_name?: string, tool_input?: {command?: string}}} hook
 * @returns {string|null}
 */
function patternKillDenial(hook) {
  if (!hook || typeof hook !== 'object' || Array.isArray(hook)) return null;
  if (hook.hook_event_name !== 'PreToolUse') return null;
  if (!COMMAND_TOOLS.includes(String(hook.tool_name || ''))) return null;
  const input = hook.tool_input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const command = typeof input.command === 'string' ? input.command : '';
  if (!command) return null;
  return _patternKillAt(command, 0) ? PATTERN_KILL_REASON : null;
}

// Repo-relative path of `filePath` against `cwd`. An absolute path OUTSIDE cwd yields a
// `../…` (or absolute) result, which isExemptPath then refuses — the budget exempts globs under
// the repo, not a `*.md` that happens to sit outside it.
function relativePath(filePath, cwd) {
  const p = String(filePath || '');
  if (!p) return '';
  // Already repo-relative (Claude's Edit/Write tool_input often is): use it as-is. Only an
  // absolute path needs resolving against cwd.
  if (!path.isAbsolute(p)) return p;
  const c = String(cwd || '');
  if (!c) return p;
  try { return path.relative(c, p); } catch { return p; }
}

function isExemptPath(filePath, cwd) {
  return classifyEditPath(filePath, cwd).exempt;
}

// The forward-slash spelling of a path (the reasons and deny keys are one vocabulary on every box).
function _forwardSlashes(value) {
  return String(value == null ? '' : value).split(path.sep).join('/');
}

// The cwd-relative path of `abs` when it is INSIDE `cwdAbs`, else '' (nothing to relativise to).
function _insideCwd(abs, cwdAbs) {
  if (!abs || !cwdAbs) return '';
  const rel = path.relative(cwdAbs, abs);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return '';
  return _forwardSlashes(rel);
}

/**
 * Classify an edited path by the file's OWN worktree rather than by where
 * the session's cwd happens to be.
 *   1. the segment `/.claude/worktrees/<name>/` — the repo path is what lies below it;
 *   2. otherwise a path inside `cwd` — the repo path is its cwd-relative path;
 *   3. otherwise the file is OUTSIDE the repo: `shown` is the basename only, never an absolute
 *      path, and the outside exemption list applies.
 * Pure string maths on `path.*` — no fs, no git, no clock.
 *
 * @param {string} filePath  the edited path, absolute or cwd-relative
 * @param {string} [cwd]     the session's cwd
 * @returns {{ location: 'repo'|'outside'|'', repoPath: string, shown: string, exempt: boolean }}
 */
function classifyEditPath(filePath, cwd) {
  const raw = String(filePath || '');
  if (!raw) return { location: '', repoPath: '', shown: '', exempt: false };
  const cwdAbs = String(cwd || '');
  const absolute = path.isAbsolute(raw);
  const abs = absolute ? path.normalize(raw) : (cwdAbs ? path.resolve(cwdAbs, raw) : '');
  const worktree = WORKTREE_SEGMENT_RE.exec(abs);
  // A relative path with no cwd to resolve against is read as repo-relative, exactly as
  // `relativePath` reads it (the tool_input of an Edit is often already repo-relative).
  const repoPath = worktree ? _forwardSlashes(worktree[1])
    : (abs ? _insideCwd(abs, cwdAbs) : _forwardSlashes(raw));
  if (repoPath) {
    return { location: 'repo', repoPath, shown: repoPath, exempt: EDIT_EXEMPT_REPO_RE.test(repoPath) };
  }
  const shown = abs ? path.basename(abs) : _forwardSlashes(raw);
  return { location: 'outside', repoPath: '', shown, exempt: EDIT_EXEMPT_OUTSIDE_RE.test(abs || raw) };
}

/**
 * The budget decision. Pure and total: always returns `{ deny: boolean }`, and on a deny
 * carries `{ reasonCode, rule, reason }`.
 *
 * @param {object} input
 * @param {string} input.toolName        provider tool name ('Bash', 'Edit', 'Bash command', …)
 * @param {string} [input.command]       shell command (command tools only)
 * @param {string} [input.filePath]      edited path (edit tools only)
 * @param {string} [input.cwd]           the session's cwd (for the repo-relative exemption)
 * @param {string} [input.sessionRole]   'lead' | 'worker' | 'unknown'
 * @param {number} [input.editsThisPrompt]
 * @param {boolean} [input.promptHasDelegation]
 * @param {object} [input.deniesThisPrompt]  prior denials this prompt, keyed by `denyKey`
 * @param {boolean} [input.isProgramLane]    true when the session is a program lane: the
 *   refusal suffix then routes to the EM (`memda_program_report`) instead of telling the owner
 *
 * On a deny the result also carries the escalation facts:
 * @returns {{ deny: boolean, reasonCode?: string, rule?: string, reason?: string, denyKey?: string, repeat?: number }}
 */
function decideLeadWork(input = {}) {
  const {
    toolName, command, filePath, cwd,
    sessionRole, editsThisPrompt, promptHasDelegation, deniesThisPrompt, isProgramLane,
  } = input;

  // Workers are never denied by this rule: the lead's budget exists
  // because a lead has a delegate to hand to; a worker IS the delegate. Anything we cannot
  // positively identify as a lead ('unknown') also passes — fail open, never gate blind.
  if (sessionRole !== 'lead') return { deny: false };

  const tool = String(toolName || '');

  if (COMMAND_TOOLS.includes(tool)) {
    const cmd = _normalizeCommand(command);
    if (!cmd) return { deny: false };
    // The rule and its exemptions are both decided per EXECUTED CLAUSE inside
    // _ruleNameForCommand — a mention of a gate path is not a gate run, and an exempt
    // clause does not exempt its neighbours.
    const rule = _ruleNameForCommand(cmd);
    if (!rule) return { deny: false };
    const denyKey = `long_command:${rule}`;
    const repeat = _priorDenies(deniesThisPrompt, denyKey) + 1;
    return {
      deny: true,
      reasonCode: 'lead_long_command',
      rule,
      denyKey,
      repeat,
      reason: `${_longCommandReasonText(rule)}${_repeatSuffix(repeat, isProgramLane)}`,
    };
  }

  if (EDIT_TOOLS.includes(tool)) {
    const edits = Number(editsThisPrompt) || 0;
    if (edits < SELF_EDIT_BUDGET) return { deny: false };
    if (promptHasDelegation) return { deny: false };
    // The exemption is decided on the file's own worktree, so the reason and the deny key can
    // both name the target without ever spelling an absolute path.
    const target = classifyEditPath(filePath, cwd);
    if (target.exempt) return { deny: false };
    const denyKey = target.location === 'outside'
      ? `self_edit_budget:outside:${target.shown}`
      : `self_edit_budget:${target.repoPath}`;
    const repeat = _priorDenies(deniesThisPrompt, denyKey) + 1;
    return {
      deny: true,
      reasonCode: 'lead_self_edit_budget',
      rule: 'self_edit_budget',
      denyKey,
      repeat,
      reason: `${_selfEditReasonText(edits, target.shown)}${_repeatSuffix(repeat, isProgramLane)}`,
    };
  }

  return { deny: false };
}

module.exports = {
  SELF_EDIT_BUDGET,
  EDIT_TOOLS,
  EDIT_EXEMPT_RE,
  EDIT_EXEMPT_REPO_RE,
  EDIT_EXEMPT_OUTSIDE_RE,
  LONG_COMMAND_RES,
  COMMAND_EXEMPT_RES,
  COMMAND_TOOLS,
  LONG_COMMAND_REASON,
  SELF_EDIT_REASON,
  relativePath,
  isExemptPath,
  classifyEditPath,
  splitClauses,
  executedClause,
  decideLeadWork,
  PATTERN_KILL_REASON,
  patternKillDenial,
};
