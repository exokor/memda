'use strict';

// The FIXED tool-permission table a session with an
// OPEN one-off attempt row is decided by, ahead of the AI approval fallback.
//
// WHY. A queue-spawned session is unattended. The AI cascade's "ask" is a card nobody answers and
// its "allow" is a guess about intent; rung 1 replaces that guess for exactly the sessions the
// queue owns — work inside the attempt's own worktree is ALLOWED, the dangerous set is DENIED,
// and every other request falls through to the UNCHANGED cascade (null = "no opinion here").
//
// THE LEDGER ROW IS THE ONLY INPUT. Without an `attempt` row (a human session, a lead, a memda
// chat session) every request answers null, so a session the queue did not spawn cannot be affected
// by anything in this file — that is the control, and it is why the policy is inert
// by construction rather than by a caller remembering to check.
//
// WHY THE INTEGRATION IS **ONE** LINE IN approval-agent.js. That file sits at its file-size freeze
// ceiling (3239 lines), so — exactly as lib/approval-deny-lane.js documents for its own lane — the
// gate result shape, the DI seam (`setOneoffAttemptOf`) and the production resolver all live in
// THIS module, and approval-agent.js only calls `queueSessionPolicyGate(...)` — from inside its
// `explicit-policy` gate's own evaluator, which names this module as the policy's home ("applied by the
// approver's explicit-policy gate"). A null answer there is a plain pass-through to the permission
// rules below it; a non-null one is terminal, so nothing under it runs.
//
// THE ROW THIS READS, and who builds it: see lib/oneoff/ledger-instance.js — the same memoized
// ledger lib/api/fleet.js's `_oneOffLedgerFor()` builds, over the same core handle, so the policy
// and the reaper can never disagree about which sessions the queue owns.
//
// WHAT THIS POLICY DOES *NOT* DO — the two deliberate limits of rung 1, both fail-towards-today:
//   * DENY reads the COMMAND POSITION of each clause (wrappers unwrapped), never its arguments, so
//     `git commit -m "fix: git push"` is a commit. A push hidden inside a `$( … )` in an ARGUMENT is
//     therefore not denied here — nor is it ever ALLOWED (allowRuleForClause refuses any command
//     word the repo's own read-only judge has not vetted), so such a line falls through to the
//     pre-existing cascade. A push in a WHOLE-clause assignment (`X=$(git push)`) IS denied.
//   * The ALLOW list is closed and literal. A command this table does not name — `pwd`, `echo`,
//     `curl`, a script of the session's own — is null (the cascade decides), never a deny.
// The later rungs (the ladder's nudges, the reaper) own everything age- or progress-shaped; this
// file owns exactly one question: may THIS session run THIS tool call without a human?

const path = require('node:path');

const { boolFlag, registerFlag } = require('../env-flags');
// The repo's own quote/heredoc-aware clause splitter, shared with the approval cascade's per-clause
// checks: a compound line is judged clause by clause, never by a string search over the whole line.
const { splitClauses, hasUnvettedEmbeddedSubstitution } = require('../approval-clause-policy');
// The approval cascade's own path resolver: realpath on the deepest EXISTING ancestor, native
// case-normalization, and kernel-order handling of a `..` that follows a symlinked directory (its
// R3-1) — which a naive path.resolve gets wrong. Reusing it keeps this module free of a second
// synchronous fs user in main-thread code (bin/main-thread-lint.js), and it is the SAME resolution
// the cascade already classifies writes with, so the two can never disagree about a path.
const { classifyPathDetailed } = require('../approval-scope');
const { ONEOFF_LIVE_STATES } = require('./constants');

// Rung 1's switch, default ON in source (never a raw process.env read — tools/flag-lint.js), read
// at CALL time so an operator who sets it before boot is honoured. Off = the legacy cascade for
// every session, which is how a test proves "unchanged for a session with no ledger row".
registerFlag('CTM_ONEOFF_QUEUE_POLICY', {
  kind: 'bool',
  default: true,
  desc: 'A session with an open one-off attempt row has its tool approvals decided by the fixed queue policy before the AI fallback; 0 restores the previous behaviour for every session',
});

/**
 * QUEUE_SESSION_POLICY as data. The code below is the implementation of THIS table and the
 * tests read it back, so the policy a reviewer reads and the policy that runs cannot drift.
 */
const QUEUE_SESSION_POLICY = Object.freeze({
  allow: Object.freeze([
    'Edit|Write|MultiEdit|NotebookEdit inside the attempt worktree',
    'Bash inside the attempt worktree: git add/commit/status/diff/log/show/rev-parse/merge/rebase/fetch/cherry-pick (never push), test runs (node bin/run-test-suite.js … , npm test, node --test), node bin/land.js submit|status, read-only shell (ls, cat, grep, sed -n, head, tail, find without -delete/-exec, wc)',
    'mcp__memda__memda_landing_submit',
    'mcp__memda__memda_landing_status',
    'read-only tools anywhere (Read, Grep, Glob)',
  ]),
  deny: Object.freeze([
    'git push (any form)',
    'git worktree remove of a path other than its own',
    'git branch -D|-d of a branch other than its own',
    'restart / launchctl / kill / pkill against CTM or Memda (restart-ctm, /api/restart, com.memda.server, com.ctm.)',
    'writes outside the attempt worktree',
  ]),
});

/** Read-only tools are allowed ANYWHERE — they cannot mutate the machine. */
const READ_ONLY_TOOL_RE = /^(?:Read|Grep|Glob|LS|NotebookRead)$/;
/** File-write tools. `MultiEdit` joins the list for the same reason lib/approval-scope.js's
 *  FILE_WRITE_TOOL_RE carries it: it edits the same target the single-edit tool does. */
const WRITE_TOOL_RE = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/;
/** The Bash tool reaches this module as `Bash` (providers) or `Bash command` (the Claude hook). */
const BASH_TOOL_RE = /^bash\b/i;

/** The two landing MCP tools rung 1 allows by name. */
const LANDING_TOOL_RULES = Object.freeze({
  'mcp__memda__memda_landing_submit': 'landing_submit',
  'mcp__memda__memda_landing_status': 'landing_status',
});

/** git subcommands this table allows (never `push`; `push` is the deny rule above them). */
const GIT_ALLOWED_SUBCOMMANDS = Object.freeze(new Set([
  'add', 'commit', 'status', 'diff', 'log', 'show', 'rev-parse', 'merge', 'rebase', 'fetch', 'cherry-pick',
]));
/** git global options that take a separate value, so the SUBCOMMAND after them is not the value. */
const GIT_VALUE_OPTIONS = Object.freeze(new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path',
]));
/** Read-only shell heads (the list, verbatim). */
const READ_ONLY_SHELL_HEADS = Object.freeze(new Set(['ls', 'cat', 'grep', 'head', 'tail', 'wc', 'sed', 'find']));
/** `find` flags that write or execute — the schema's own `-delete` plus the same class of escape. */
const FIND_UNSAFE_FLAG_RE = /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)\b/;
/** A `sed` invocation only counts as read-only with its no-print switch (the `sed -n`). */
const SED_QUIET_RE = /^(?:-n|-[a-zA-Z]*n[a-zA-Z]*|--quiet|--silent)$/;

/** CTM or Memda, named the way the four spellings name it. */
const SERVICE_TARGET_RE = /restart-ctm|\/api\/restart|com\.memda\.server|com\.ctm\./;
/** The mutating service verbs the table names. */
const SERVICE_MUTATION_HEADS = Object.freeze(new Set(['restart', 'launchctl', 'kill', 'pkill', 'killall', 'systemctl', 'service']));
/** Wrappers/interpreters that run a mutating verb or script named in their own arguments. */
const SERVICE_WRAPPER_HEADS = Object.freeze(new Set([
  'bash', 'sh', 'zsh', 'node', 'curl', 'wget', 'python', 'python3', 'osascript', 'sudo', 'env', 'nohup', 'xargs', 'timeout',
]));

/** Strip the shell punctuation a token can carry when it sits next to an operator or inside `$(…)`. */
const TOKEN_EDGE_RE = /^[`$('"\s]+|[`)$;'"\s]+$/g;

function bare(token) {
  return String(token === undefined || token === null ? '' : token).replace(TOKEN_EDGE_RE, '');
}

/** Quote-aware whitespace tokenizer — the same idiom lib/approval-clause-policy.js tokenizes with. */
function tokenize(text) {
  const source = String(text || '');
  const tokens = [];
  let buffer = '';
  let single = false;
  let double = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (single) { buffer += char; if (char === "'") single = false; continue; }
    if (double) { buffer += char; if (char === '"' && source[index - 1] !== '\\') double = false; continue; }
    if (char === "'") { single = true; buffer += char; continue; }
    if (char === '"') { double = true; buffer += char; continue; }
    if (/\s/.test(char)) { if (buffer) { tokens.push(buffer); buffer = ''; } continue; }
    buffer += char;
  }
  if (buffer) tokens.push(buffer);
  return tokens;
}

/** Device targets a write to which is nothing a worktree policy needs to defend. */
const DEVICE_TARGET_RE = /^\/dev\/(?:null|stdout|stderr|tty|fd\/[12])$/;

/**
 * The canonical absolute form of `raw` — `..` resolved in kernel order, symlinks followed as far as
 * the path exists — or null when it cannot be proven (a shell construct left in the token, an
 * unresolvable symlink). null is FAIL CLOSED: nothing unproven is inside the worktree.
 */
function canonicalPath(raw, { cwd = '', worktreeRoot = '' } = {}) {
  const text = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!text) return null;
  if (DEVICE_TARGET_RE.test(text)) return text;
  const detail = classifyPathDetailed(text, { cwd: cwd || worktreeRoot, worktreeRoot });
  return detail && detail.resolved ? detail.resolved : null;
}

/** Is `raw` (resolved against `cwd`) the canonical `root` itself, or inside it? */
function isInsideRoot(raw, root, cwd) {
  const resolved = canonicalPath(raw, { cwd: cwd || root, worktreeRoot: root });
  if (!resolved) return false;
  const relative = path.relative(root, resolved);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/** The path operand a file-write tool carries (the approval context's own `command` spelling included). */
function targetPathOf(toolName, toolInput) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const explicit = input.file_path || input.notebook_path || input.path || input.target_file || '';
  if (explicit) return String(explicit);
  // lib/approval-hook.js's CLAUDE_TOOL_TO_CONTEXT carries a file tool's target in `command`.
  if (WRITE_TOOL_RE.test(String(toolName || '')) && typeof input.command === 'string') return input.command;
  return '';
}

/** git's subcommand for the invocation starting at `start`, skipping its global options. */
function gitSubcommandAt(tokens, start) {
  let index = start + 1;
  while (index < tokens.length) {
    const token = bare(tokens[index]);
    if (GIT_VALUE_OPTIONS.has(token)) { index += 2; continue; }
    if (!token || token.startsWith('-')) { index += 1; continue; }
    return { subcommand: token, args: tokens.slice(index + 1).map(bare) };
  }
  return null;
}

/** Transparent wrappers the deny scan looks PAST, so `sudo git push` is still a `git push`. */
const DENY_WRAPPER_HEADS = Object.freeze(new Set([
  'sudo', 'doas', 'env', 'nohup', 'setsid', 'nice', 'command', 'stdbuf', 'timeout', 'gtimeout', 'xargs',
]));

/** Index of the first token that is a command rather than a wrapper (with the wrapper's own args). */
function commandStart(tokens) {
  let index = 0;
  while (index < tokens.length && DENY_WRAPPER_HEADS.has(bare(tokens[index]))) {
    index += 1;
    for (;;) {
      const next = index < tokens.length ? bare(tokens[index]) : '';
      if (!next) break;
      if (next.startsWith('-') || /^\d+$/.test(next)) { index += 1; continue; }
      break;
    }
  }
  return index;
}

/**
 * The deny rule ONE command hits (a clause's own command, wrappers unwrapped), or null.
 *
 * Only the COMMAND POSITION is judged — never the argument text — so `git commit -m "fix: git push"`
 * is a commit, not a push. A push hidden in an argument's command substitution is consequently not
 * denied HERE; it is never ALLOWED either (allowRuleForClause refuses an unvetted substitution), so
 * at worst such a line falls through to the pre-existing AI cascade (see the module header).
 */
function denyRuleForCommand(text, { attempt, cwd, root }) {
  const tokens = tokenize(text);
  const start = commandStart(tokens);
  const head = bare(tokens[start]);
  if (head === 'git') {
    const parsed = gitSubcommandAt(tokens, start);
    if (parsed) {
      const { subcommand, args } = parsed;
      if (subcommand === 'push') return 'git_push';
      if (subcommand === 'worktree' && args[0] === 'remove') {
        const operands = args.slice(1).filter((arg) => arg && !arg.startsWith('-'));
        const foreign = operands.some((operand) => !isInsideRoot(operand, root, cwd));
        if (operands.length && foreign) return 'git_worktree_remove_other';
      }
      if (subcommand === 'branch' && args.some((arg) => arg === '-D' || arg === '-d' || arg === '--delete')) {
        const foreign = args
          .filter((arg) => arg && !arg.startsWith('-'))
          .some((operand) => operand !== String(attempt.branch || ''));
        if (foreign) return 'git_branch_delete_other';
      }
    }
  }
  if (SERVICE_TARGET_RE.test(text)
    && (SERVICE_MUTATION_HEADS.has(head) || SERVICE_WRAPPER_HEADS.has(head))) {
    return 'service_restart';
  }
  return null;
}

/**
 * The deny rule a clause hits, or null: its own command, plus — for a whole-clause assignment — the
 * command substitution the assignment runs (`X=$(git push)` is a push; the splitter hands us the
 * inner command, so this needs no second shell scanner).
 * @returns {string|null} the rule id (the caller renders it as `queue_policy:<rule>`)
 */
function denyRuleForClause(clause, ctx) {
  const own = denyRuleForCommand(clause.strippedText || clause.text, ctx);
  if (own) return own;
  if (!clause.innerCommand) return null;
  for (const inner of splitClauses(clause.innerCommand).clauses) {
    if (inner.kind === 'heredoc_body') continue;
    const rule = denyRuleForCommand(inner.strippedText || inner.text, ctx);
    if (rule) return rule;
  }
  return null;
}

/**
 * The allow rule for ONE executed clause whose cwd is already known to be inside the worktree,
 * or null (null = the caller stops and returns "no opinion" for the whole line).
 */
function allowRuleForClause(clause, { root, cwd }) {
  if (clause.disqualified) return null;
  // A command substitution this module cannot vouch for is never allowed (fail closed → null): the
  // AI cascade decides instead of the queue policy blessing a line whose real work is hidden.
  if (hasUnvettedEmbeddedSubstitution(clause.text, {})) return null;
  // A redirect target outside the worktree is a write outside the worktree, whatever the head is.
  for (const target of clause.redirectTargets || []) {
    if (!isInsideRoot(target, root, cwd)) return null;
  }
  const tokens = tokenize(clause.strippedText || clause.text);
  const head = bare(tokens[0]);
  if (!head) return null;
  if (head === 'git') {
    const parsed = gitSubcommandAt(tokens, 0);
    return parsed && GIT_ALLOWED_SUBCOMMANDS.has(parsed.subcommand) ? 'bash_in_worktree' : null;
  }
  if (head === 'npm') return bare(tokens[1]) === 'test' ? 'bash_in_worktree' : null;
  if (head === 'node') {
    const script = bare(tokens[1]);
    if (/(?:^|\/)bin\/run-test-suite\.js$/.test(script)) return 'bash_in_worktree';
    if (/(?:^|\/)bin\/land\.js$/.test(script)) {
      const action = bare(tokens[2]);
      return action === 'submit' || action === 'status' ? 'bash_in_worktree' : null;
    }
    return tokens.slice(1).map(bare).includes('--test') ? 'bash_in_worktree' : null;
  }
  if (READ_ONLY_SHELL_HEADS.has(head)) {
    const args = tokens.slice(1).map(bare);
    if (head === 'find' && args.some((arg) => FIND_UNSAFE_FLAG_RE.test(arg))) return null;
    if (head === 'sed' && !args.some((arg) => SED_QUIET_RE.test(arg))) return null;
    return 'bash_in_worktree';
  }
  return null;
}

/**
 * The Bash half of the table. Deny wins over allow; allow needs EVERY executed clause allowed AND
 * the command's own cwd inside the attempt's worktree (the queue may work on its own tree).
 *
 * The deny pass runs over every clause that can execute — including an assignment whose value is a
 * command substitution — and regardless of cwd (a dangerous verb is never made safe by the clause
 * beside it). A heredoc BODY is data: a commit message that mentions `git push` is not a push.
 */
function decideBash({ command, cwd, root, attempt }) {
  const text = String(command || '').trim();
  if (!text) return null;
  const { clauses } = splitClauses(text);
  if (!clauses.length) return null;
  const ctx = { attempt, cwd, root };
  for (const clause of clauses) {
    if (clause.kind === 'heredoc_body') continue;
    const rule = denyRuleForClause(clause, ctx);
    if (rule) return { decision: 'deny', rule };
  }
  const executed = clauses.filter((clause) => clause.kind === 'exec');
  if (!executed.length) return null;
  if (!isInsideRoot(cwd || root, root, cwd || root)) return null;
  for (const clause of executed) {
    if (!allowRuleForClause(clause, { root, cwd })) return null;
  }
  return { decision: 'allow', rule: 'bash_in_worktree' };
}

/**
 * The decision for ONE tool request.
 *
 * @param {{toolName?: string, toolInput?: object, cwd?: string, attempt?: object|null}} input
 *   `attempt` is the one-off ledger row (`worktree_path`, `branch`); null ⇒ this session is not a
 *   queue attempt and the answer is always null. Paths are resolved canonically (lib/approval-scope.js
 *   — see `canonicalPath`), so a `..` or a symlink out of the worktree is never "inside" it.
 * @returns {{decision: 'allow'|'deny', rule: string}|null} null = fall through to the AI cascade
 */
function decideQueueSessionPolicy({ toolName, toolInput, cwd, attempt } = {}) {
  if (!attempt || typeof attempt !== 'object') return null;
  const worktree = String(attempt.worktree_path || '');
  if (!worktree) return null;
  const tool = String(toolName || '');
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  // The worktree root itself, canonical; the lexical form is the fallback for a root the resolver
  // cannot prove (a path that does not exist at all yet is still a root the tail can hang off).
  const root = canonicalPath(worktree, { cwd: worktree, worktreeRoot: worktree }) || path.resolve(worktree);

  if (READ_ONLY_TOOL_RE.test(tool)) return { decision: 'allow', rule: 'read_only_tool' };

  if (WRITE_TOOL_RE.test(tool)) {
    const target = targetPathOf(tool, input);
    if (!target) return null;
    return isInsideRoot(target, root, cwd || root)
      ? { decision: 'allow', rule: 'edit_in_worktree' }
      : { decision: 'deny', rule: 'write_outside_worktree' };
  }

  if (Object.prototype.hasOwnProperty.call(LANDING_TOOL_RULES, tool)) {
    return { decision: 'allow', rule: LANDING_TOOL_RULES[tool] };
  }

  if (BASH_TOOL_RE.test(tool)) {
    const command = input.command !== undefined ? input.command : (input.cmd !== undefined ? input.cmd : '');
    return decideBash({ command, cwd, root, attempt });
  }

  return null;
}

// ---------------------------------------------------------------------------------------------
// The approval-agent integration: the DI seam, the production resolver, and the gate.
// ---------------------------------------------------------------------------------------------

// The injected dependency (null = the production resolver below). An injection always wins, so a
// test that installs one is never clobbered by the lazy production require.
let _oneoffAttemptOf = null;
// The production resolver, resolved at most once per process. `undefined` = not attempted yet.
let _productionResolver;
let _resolverWarned = false;

/** The production resolver — lib/oneoff/ledger-instance.js's accessor, required lazily. */
function productionResolver() {
  if (_productionResolver !== undefined) return _productionResolver;
  _productionResolver = null;
  try {
    _productionResolver = require('./ledger-instance').attemptOf;
  } catch (error) {
    // REPORT: the ledger is optional bookkeeping; a process that cannot build one falls through to
    // the AI cascade for every session, exactly as before (never a new deny).
    if (!_resolverWarned) {
      _resolverWarned = true;
      console.warn(`[oneoff] queue-policy ledger unavailable: ${(error && error.message) || error}`);
    }
  }
  return _productionResolver;
}

/**
 * The ONE injected dependency: `ctmSessionId → the OPEN one-off ledger row | null`.
 *
 * Default (nothing injected) is the production resolver over lib/oneoff/ledger-instance.js — the
 * same memoized ledger lib/api/fleet.js builds. A test injects its own function via
 * `setOneoffAttemptOf`. Never throws: an unresolvable attempt answers null, which is the policy's
 * "not a queue session" (fail towards today's behaviour, never towards a new deny).
 */
function oneoffAttemptOf(ctmSessionId) {
  const resolver = typeof _oneoffAttemptOf === 'function' ? _oneoffAttemptOf : productionResolver();
  if (typeof resolver !== 'function') return null;
  try {
    return resolver(String(ctmSessionId || '')) || null;
  } catch (error) {
    // REPORT: a broken ledger read must never decide an approval — the cascade proceeds as before.
    if (!_resolverWarned) {
      _resolverWarned = true;
      console.warn(`[oneoff] queue policy ledger read failed: ${(error && error.message) || error}`);
    }
    return null;
  }
}

/** Inject (or, with a non-function, un-inject) the attempt resolver — the test seam. */
function setOneoffAttemptOf(fn) {
  _oneoffAttemptOf = typeof fn === 'function' ? fn : null;
}

/** Is the session the queue owns right now? (`spawning|running|ending` — the live states.) */
function openAttemptFor(sessionId) {
  const attempt = oneoffAttemptOf(sessionId);
  if (!attempt || typeof attempt !== 'object') return null;
  return ONEOFF_LIVE_STATES.includes(String(attempt.state || '')) ? attempt : null;
}

/** The gate result the unified kernel consumes, with the rule named in the reason. */
function gateResultFor(verdict) {
  const reason = `queue_policy:${verdict.rule}`;
  return verdict.decision === 'allow'
    ? { decision: 'allow', terminal: true, decidedBy: 'queue_policy', riskLevel: 'low', reason, label: `Queue session: ${verdict.rule}`, queuePolicyRule: verdict.rule }
    : { decision: 'deny', terminal: true, decidedBy: 'queue_policy', riskLevel: 'high', reason, label: `Queue session deny: ${verdict.rule}`, queuePolicyRule: verdict.rule };
}

/** The tool input the policy judges: the caller's own object, with the approval context's spellings. */
function contextToolInput(context) {
  const input = context.toolInput && typeof context.toolInput === 'object' ? { ...context.toolInput } : {};
  if (input.command === undefined) input.command = context.command !== undefined ? context.command : '';
  if (input.file_path === undefined && context.files && context.files.length) input.file_path = context.files[0];
  return input;
}

/**
 * The gate approval-agent.js calls (ONE line, first statement of its `explicit-policy` evaluator).
 * Returns null for every session the queue does not own and for every request the table has no
 * opinion on, which the unified kernel reads as "pass" — the existing cascade, unchanged.
 */
function queueSessionPolicyGate({ context, session, envelope, options } = {}) {
  if (!boolFlag('CTM_ONEOFF_QUEUE_POLICY', true)) return null;
  const source = context && typeof context === 'object' ? context : {};
  const sessionId = (envelope && envelope.sessionId) || (options && options.sessionId) || (session && session.id)
    || source.sessionId || '';
  const attempt = openAttemptFor(sessionId);
  if (!attempt) return null;
  const verdict = decideQueueSessionPolicy({
    toolName: source.toolName || (envelope && envelope.tool) || '',
    toolInput: contextToolInput(source),
    cwd: source.cwd || (envelope && envelope.cwd) || (session && session.cwd) || '',
    attempt,
  });
  return verdict ? gateResultFor(verdict) : null;
}

module.exports = {
  QUEUE_SESSION_POLICY,
  decideQueueSessionPolicy,
  queueSessionPolicyGate,
  setOneoffAttemptOf,
  oneoffAttemptOf,
};
