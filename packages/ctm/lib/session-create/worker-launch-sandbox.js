'use strict';

// The caller door: the one module a delegated
// worker's authority ceiling lives in. delegate-worker.js is at its 1500-line ceiling
// (lint/file-size.config.json maxNewFileLines), so the new nesting/cwd/launch-denial
// rules live here and are CALLED from there -- this module never requires
// delegate-worker.js back (no require cycle): checkCallerAuthority takes the parent
// resolver as an injected function instead.
//
//   an unresolved caller is REFUSED (supersedes this file's old fail-open
//         rule): checkCallerAuthority throws 403 caller_unresolved with reason
//         no_caller | unknown | lead_not_live | row_unreadable unless the caller
//         resolves to a LIVE lead CTM session. Every branch fails closed -- OWASP
//         "deny by default" and "fail securely, including when an exception occurs".
//   an authority check that cannot read its evidence DENIES: a thrown
//         getSession or getWorkerSession is reason row_unreadable, never "fail open
//         to the caller's own identity".
//   a resolved caller that is itself a worker can never create or resume a worker
//   every Claude worker argv carries --disallowedTools with WORKER_DENIED_TOOLS
//   every Codex worker argv carries --disable multi_agent --disable multi_agent_v2
//   every Claude worker argv carries exactly one --settings (so the CTM approval
//         hook, which resolveCreateLaunchParams only injects when --settings is absent,
//         never reaches a worker); the JSON carries cleanupPeriodDays exactly when the
//         worker's --setting-sources omit `user`
//   a worker's cwd scope derives from the lead's POSTURE: a sandboxed lead admits its writable
//         roots; an unconfined lead admits its repository's linked worktrees (never the
//         main checkout unless it stands there); compared on realpath'd path SEGMENTS and
//         git's own registration, never string prefixes
//   an unconfined lead's
//         worker cwd is admitted when it is inside a scope root OR is ANY repository's
//         registered linked worktree (resolveWorktreeRepoRoot ok && isPrimaryWorktree ===
//         false, strictRegistration). Only a `writable_roots` scope stays roots-only; a main
//         checkout, forged marker, symlink into a main checkout or plain dir stays refused.
//   a worker's sandbox is never looser than its lead's: a read-only lead
//         refuses the delegate (403 worker_exceeds_lead_sandbox); a workspace-write lead
//         confines its workers to the same sandbox; danger-full-access/none keep today's
//         argv. Unreadable posture evidence fails toward CONFINEMENT, never escape.
//   HOW the posture is read: from the resolved lead's own evidence (a Codex lead's
//         turn_context sandbox_policy; a Claude lead's CTM launch facts). A RESOLVED Codex
//         lead whose evidence cannot be read gets the confined unknown_default; an
//         unresolved caller never reaches the posture read at all (it is refused
//         first), so no fake posture is ever fabricated for one.
//
// A worker is a leaf by the delegate contract: it returns its result to its lead, it never
// delegates again. The door is closed on both sides: a caller that cannot be
// resolved to a live lead is refused outright (there is no allowed anonymous delegate to
// skip nesting, cwd or posture for), and every real lead's own MCP stdio injects a
// CTM_SESSION_ID that resolves 'live', so evading the checks needs explicit forgery while
// we still remove the tool paths for it anyway. The four HTTP routes that reach here
// also require the runtime bearer (lib/api/sessions.js), so a callerless curl is
// refused before this module is ever reached.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { boolFlag, strFlag } = require('../env-flags');
// the SAME data-dir resolver the rest of CTM uses (lib/data-dir.js), so a dev instance's
// scratch dir is never mistaken for the live one and a worker's deny rules name the live files.
const { getDataDir } = require('../data-dir');
const { userCommandInvocation } = require('@memda/shared/platform/shell.js');
const { PROC_ROOT } = require('@memda/shared/platform/procfs.js');
// Step 3: the launcher's write-bit test is the shared rule, never a bare mode hand-roll
// (the owner-write-safety test's sentinel). A user cannot chgrp a root-owned file, so the
// private-group allowance only applies when root set that group itself.
const { isWritableOnlyByOwner } = require('@memda/shared/owner-write-safety.js');
const { detectAgentType } = require('../agent-capabilities');
// Step 5: the probe's Claude
// binary is the one the workers launch (fs.realpath of discoverAgent('claude').path). The read is
// async from here; discoverAgent stays a plain resolver.
const { discoverAgent } = require('../agent-cli-cache');
const { nextStepFor } = require('../worker-failure-classify');
// The ext: lead id, its evidence
// verifier and its Claude posture. No cycle -- external-lead.js requires nothing back into here.
const { parseExternalLeadId, verifyExternalLeadEvidence, readExternalClaudePosture, defaultProc } = require('./external-lead');
const { resolveWorktreeRepoRoot } = require('../worktree-cwd');
// "is this lead a program
// and which repositories did its charter declare?". Pure + one SELECT; null for every
// non-program session, so this module's behaviour is unchanged outside a program.
const { programContextFor } = require('../program/membership');
// The capability probe runs OFF the server main loop, and every child launch here goes through the
// repo's ONE main-thread-safe launcher (lib/process-launch, the remedy main-thread-lint names).
// A direct main-thread process binding would be read as a raw fork site by bin/main-thread-lint.js
// and would need a ledger entry; the namespaced call below is deliberately not such a site.
const processLaunch = require('../process-launch');

// The fixed deny list. Claude Code's deny wins over allow, so this appears
// whatever allowedTools says -- even when allowedTools itself contains 'Agent'.
// memda_worker_wait joins the deny -- a worker cannot park as
// its own lead's waiter either; memda_worker_status stays allowed (read-only, no
// consumption).
const WORKER_DENIED_TOOLS = Object.freeze([
  'Agent', 'Task',
  'mcp__memda__memda_delegate_implementation', 'mcp__memda__memda_resume_worker',
  'mcp__memda__memda_worker_wait',
  // A worker reaches the
  // owner's Chrome through the ctm-chrome door ONLY. If the memda MCP server were ever mounted on a
  // worker, `hub_mcp_call` / `hub_mcp_list_tools` would be an UNPOLICED browser lane around the door
  // (they hit `hub_mcp_call {server:'chrome-devtools'}` directly), so both are denied outright —
  // deny wins over any allow-list, exactly like Agent/Task above.
  'mcp__memda__hub_mcp_call', 'mcp__memda__hub_mcp_list_tools',
]);

// The tools a review worker's
// permission rules ALWAYS refuse -- it owns no files and runs no commands, so its allow list is only
// Read/Grep/Glob plus its report path. A bare-name deny rule removes the tool from the model's
// context entirely (Claude Code CLI reference: "A bare tool name removes the matching tools from
// Claude's context"), so the reviewer is never OFFERED a tool it would be refused at call time.
// A review worker denied Bash only at call time still pays a refusal and a lead wake per attempt,
// so the deny is declared up front. Kept NEXT TO WORKER_DENIED_TOOLS so the role JSON and the argv
// share one source.
const REVIEW_ONLY_DENIED_TOOLS = Object.freeze(['Bash', 'Monitor', 'WebSearch', 'WebFetch', 'NotebookEdit']);

// The SAME deny list for a review worker that was
// GRANTED the read-only shell (resolveWorkerLaunchParams' opts.reviewShell.granted). Bash is
// the one difference -- its confinement is the sandbox block, not the deny list -- and the
// remaining tools stay denied, so this is derived from REVIEW_ONLY_DENIED_TOOLS rather than spelled
// again (one source). An ungranted review worker keeps today's list, Bash included.
const REVIEW_SHELL_DENIED_TOOLS = Object.freeze(REVIEW_ONLY_DENIED_TOOLS.filter((tool) => tool !== 'Bash'));

const NESTING_REFUSED_MESSAGE = 'A delegated worker cannot start or resume workers; return your result to your lead.';
const READ_ONLY_LEAD_MESSAGE = 'The lead session is read-only, so it cannot delegate work that writes.';
const CALLER_UNRESOLVED_MESSAGE = 'CTM cannot identify the lead session this request comes from, so it cannot attenuate authority from it.';

// Internal error carrier: the caller converts this to its own error type (DelegateError in
// delegate-worker.js / the blocked(code, message, extra) result in worker-continuation.js),
// so the message/code/status shape here is the contract, not the class.
function _authorityError(code, statusCode, message, extra) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  if (extra && typeof extra === 'object') Object.assign(error, extra);
  return error;
}

// Is workerCwd equal to, or a descendant of, leadCwd? Both are realpath'd first so a
// symlink inside the lead's tree that points outside it is refused (an attacker-chosen cwd
// must never silently become a writable root). Async realpath (fs.promises), never a Sync
// call: this runs on the primary event loop's delegate request path, and main-thread-lint
// correctly refuses new sync-api sites there. The containment test is on path SEGMENTS:
// `rel === '..'` refuses the parent itself, `rel.split(path.sep)[0] === '..'` refuses any
// sibling/ancestor -- and deliberately NOT a raw string-prefix test for '..', which would
// misjudge a directory literally named '..foo'. Never compare whole paths with a string
// prefix: a lead cwd '/r/wt/db' would then wrongly accept a worker cwd '/r/wt/db-evil'
// (CVE-2025-54794's exact prefix-matching bug). Returns false when either path cannot be
// realpath'd -- the caller treats "cannot prove containment" as a refusal with its own message.
async function cwdWithinLead(workerCwd, leadCwd) {
  const worker = String(workerCwd || '');
  const lead = String(leadCwd || '');
  if (!worker || !lead) return false;
  let realLead;
  let realWorker;
  try { realLead = await fs.promises.realpath(lead); } catch { return false; /* expected: an unresolvable path cannot prove containment */ }
  try { realWorker = await fs.promises.realpath(worker); } catch { return false; /* expected: same fail-closed rule for the worker side */ }
  const rel = path.relative(realLead, realWorker);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel.split(path.sep)[0] !== '..';
}

async function _realpathOrNull(p) {
  try { return await fs.promises.realpath(String(p)); } catch { return null; /* expected: an unresolvable root cannot admit anything */ }
}

// The repositories a PROGRAM lead's charter declares, as git common dirs. A
// program TL or EM may delegate into a registered worktree of any charter.repos[].root (its lane may
// live on another repository than the one it stands in), which is the one thing the plain per-repo
// scope cannot express. The reader is injected through the module's own deps so this stays testable
// with a fake (`deps.programContextFor`), and its default is lib/program/membership.js — which returns
// null for a non-program session and swallows every read error, so an ordinary lead's scope is
// untouched. `strictRegistration` + `isPrimaryWorktree === false` are the same registration bar the
// existing repository branch applies: only a worktree git itself registered, never the main checkout.
async function _programCommonDirs(parentSession, deps) {
  const id = parentSession && parentSession.id ? String(parentSession.id) : '';
  if (!id) return [];
  let context = null;
  const reader = deps && typeof deps.programContextFor === 'function' ? deps.programContextFor : programContextFor;
  try { context = reader(id, deps); } catch { return []; /* expected: an unreadable membership read adds no scope */ }
  const repos = context && Array.isArray(context.charterRepos) ? context.charterRepos : [];
  const dirs = [];
  for (const root of repos) {
    const R = await resolveWorktreeRepoRoot(String(root), { fresh: true, strictRegistration: true });
    if (R.ok && R.commonDir && !dirs.includes(R.commonDir)) dirs.push(R.commonDir);
  }
  return dirs;
}

// The scope a worker cwd is judged against, derived from the lead's posture.
// null = no known lead scope (empty or unresolvable lead cwd): no constraint, as before.
async function leadWorkerScope({ parentSession, leadPosture, deps } = {}) {
  const parentCwd = parentSession && typeof parentSession.cwd === 'string' ? parentSession.cwd : '';
  if (!parentCwd) return null;
  const realLead = await _realpathOrNull(parentCwd);
  if (!realLead) return null;
  const sandbox = leadPosture && typeof leadPosture === 'object' ? leadPosture.sandbox : null;
  if (sandbox === 'read-only' || sandbox === 'workspace-write') {
    const candidates = [leadPosture.cwd || parentCwd, ...(Array.isArray(leadPosture.writableRoots) ? leadPosture.writableRoots : [])];
    const roots = [];
    for (const candidate of candidates) {
      const real = await _realpathOrNull(candidate);
      if (real && !roots.includes(real)) roots.push(real);
    }
    // A sandboxed lead's scope stays its own writable roots: ("a worker's sandbox is never
    // looser than its lead's") outranks a charter declaration, so no program repo is added here.
    return { kind: 'writable_roots', roots, commonDir: null, programCommonDirs: [] };
  }
  const programCommonDirs = await _programCommonDirs(parentSession, deps);
  const L = await resolveWorktreeRepoRoot(parentCwd, { fresh: true, strictRegistration: true });
  if (L.ok) return { kind: 'repository', roots: [L.worktreeRoot], commonDir: L.commonDir, programCommonDirs };
  return { kind: 'lead_cwd', roots: [realLead], commonDir: null, programCommonDirs };
}

// True iff the worker cwd is admitted by the scope. Never throws; fails closed.
// An UNCONFINED lead (kind
// `repository` or `lead_cwd`, i.e. posture none/danger-full-access) admits its own roots OR any
// repository's REGISTERED linked worktree -- a worker is never looser than the unsandboxed lead
// that could write there itself. A `writable_roots` scope (sandboxed / unknown_default) stays
// roots-only. A main checkout (isPrimaryWorktree !== false), a forged marker, a symlink
// into a main checkout or a plain dir outside the roots stays refused. programCommonDirs
// no longer decides anything (the linked-worktree rule already covers every worktree a charter could
// declare); it survives only in the scope object and the refusal's lead_scope extra.
async function workerCwdInScope(workerCwd, scope) {
  try {
    if (!scope || !Array.isArray(scope.roots)) return false;
    for (const root of scope.roots) {
      if (await cwdWithinLead(workerCwd, root)) return true;
    }
    if (scope.kind === 'writable_roots') return false;
    const W = await resolveWorktreeRepoRoot(String(workerCwd || ''), { fresh: true, strictRegistration: true });
    return !!(W.ok && W.isPrimaryWorktree === false);
  } catch {
    return false; /* expected: any unreadable evidence refuses */
  }
}

function _scopeRefusalMessage(cwd, scope) {
  if (scope.kind === 'writable_roots') {
    return `worker cwd "${cwd}" is outside the lead's writable roots (${scope.roots.join(', ')}); a sandboxed lead can only delegate where it can write`;
  }
  // Kinds `repository` and `lead_cwd` share one sentence (delegate-cross-repo-worktree)
  // -- the admitted set is "its own tree or any repository's linked worktree", never a
  // main checkout. The program charter's repositories are no longer named: the rule subsumes them.
  return `worker cwd "${cwd}" is not inside the lead's tree ${scope.roots[0]} nor a linked git worktree; an unsandboxed lead may delegate into its own tree or any repository's linked worktree (never a main checkout) -- create one with git worktree add`;
}

// The ONE deny list for a profile. Every profile carries WORKER_DENIED_TOOLS; a review
// worker additionally carries REVIEW_ONLY_DENIED_TOOLS. An unknown or omitted profile gets the
// implementation list (the earlier shape), so an implementation and a legacy launch stay
// byte-identical to before this change.
// `reviewShell` is the review worker's shell GRANT
// (resolveWorkerLaunchParams' opts.reviewShell.granted). A granted reviewer keeps Bash -- its
// confinement is the settings block -- and only the ungranted list stays byte-identical to
// today. Absent/`false` is the earlier behaviour for every profile.
function workerDeniedTools(profile = 'implementation', { reviewShell = false } = {}) {
  if (profile !== 'review') return [...WORKER_DENIED_TOOLS];
  return reviewShell
    ? [...WORKER_DENIED_TOOLS, ...REVIEW_SHELL_DENIED_TOOLS]
    : [...WORKER_DENIED_TOOLS, ...REVIEW_ONLY_DENIED_TOOLS];
}

// The fixed Claude deny for the profile, appended to whatever else the launch resolved.
function workerDeniedToolsArgs(profile = 'implementation', options = {}) {
  return ['--disallowedTools', workerDeniedTools(profile, options).join(' ')];
}

// The fixed Codex deny. `-c mcp_servers={}` (the prompt diet) and `--disable apps`
// (the codex_apps connector diet) stay where resolveWorkerLaunchParams already puts them.
function codexWorkerDenyArgs() {
  return ['--disable', 'multi_agent', '--disable', 'multi_agent_v2'];
}

// The WORKER SECRET-READ GUARD.
//
// WHY. A delegated worker's Bash tool can run `cat ~/.memda/data/config.json` (or
// `~/.memda/config-cache.json`, or `<data dir>/.env`) and print the CTM `token` and the Memda
// `memdaToken` into its own transcript -- observed in the incident this guard answers. Nothing
// else in the profile stops it: a worker carries `--setting-sources project,local`, so the
// user-level CTM PreToolUse approval hook (which lives in `~/.claude/settings.json`) is never
// loaded, and resolveCreateLaunchParams only injects that hook when `--settings` is ABSENT, while
// every worker carries exactly one `--settings`. So the ONE place a worker-scoped refusal
// can live is that `--settings` JSON.
//
// WHAT. The settings JSON gains `permissions.deny` rules -- one `Read(...)` rule per literal form
// of each secret file (the exact path the Read tool passes), plus a `Bash(<cmd> <path>:*)` prefix
// rule for the common file-printing commands. They are MERGED with any caller
// `extraSettings.permissions.deny`, never overwritten, and apply to every Claude worker profile.
//
// WHAT IT DOES NOT CATCH (see the task report). Claude Code Bash rules match a command PREFIX, so
// a read whose clause does not literally begin with `<cmd> <path>` slips through. That includes
// `python -c "open(path).read()"` / `node -e "..."`, a shell variable or glob target
// (`cat $F`, `cat ~/.memda/data/config.json` via a `for` loop or a here-doc), an intermediate
// `sh -c 'cat ...'`, and a path a program resolves internally. The Read rules are exact; the Bash
// rules only close the plain `cmd <path>` shapes.
const WORKER_SECRET_READ_MESSAGE = "key names only: use jq 'keys' on the file from the lead session";

// The commands whose FIRST argument is the file being read, so a `Bash(<cmd> <path>:*)` prefix rule
// catches the plain read. Deliberately small -- a prefix rule can only ever match a command that
// STARTS with the rule text, so a longer list buys nothing for the shapes that already escape it.
const WORKER_SECRET_READ_COMMANDS = Object.freeze(['cat', 'head', 'sed', 'grep', 'jq', 'python']);

/**
 * The CTM/Memda secret files a delegated worker must never read or print, as absolute paths. Built
 * from the SAME resolver the rest of CTM uses (lib/data-dir.js#getDataDir, honouring
 * CTM_DATA_DIR/MEMDA_DATA_DIR) and os.homedir(); both are injectable so a test names synthetic
 * paths only.
 * @param {{dataDir?: string, homedir?: string}} [opts]
 * @returns {{dataDir: string, brandDir: string, homedir: string, files: string[]}}
 */
function workerSecretReadPaths(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const dataDir = path.resolve(String(o.dataDir || getDataDir()));
  const homedir = path.resolve(String(o.homedir || os.homedir()));
  return {
    dataDir,
    homedir,
    brandDir: path.join(homedir, '.memda'),
    files: [
      path.join(dataDir, 'config.json'),
      path.join(homedir, '.memda', 'config-cache.json'),
      path.join(dataDir, '.env'),
    ],
  };
}

/** Every literal a worker may spell for `abs`: the absolute path itself, its `~/` form and its
 *  `$HOME/` form. Only forms that denote the SAME file are returned (a path outside the home
 *  directory gets just its absolute form). The bare-relative form is deliberately NOT emitted: the
 *  worker's cwd is a repository worktree, so a relative `.memda/...` names the worktree, never the
 *  home secret, and refusing it would wrongly block a repo file (the brief keeps `packages/x/
 *  config.json` allowed). */
function _workerSecretReadForms(abs, homedir) {
  const forms = [abs];
  // `cwd-no-prefix-compare` (lint/source-pins.json) forbids the whole-path string-prefix test in
  // this file, so the home test is a plain slice comparison over the real separator, not a prefix.
  const homePrefix = `${homedir}${path.sep}`;
  if (abs.slice(0, homePrefix.length) === homePrefix) {
    const rel = abs.slice(homePrefix.length);
    forms.push(`~/${rel}`, `$HOME/${rel}`);
  }
  return forms;
}

/**
 * The Claude `permissions.deny` rules for the secret files: a `Read(...)` rule per literal form
 * (Claude's Read rules use `//abs/path` for an absolute path and `~/path` for the home directory)
 * and a `Bash(<cmd> <path>:*)` prefix rule per read command. Pure apart from the injected/default
 * dirs; de-duped and order-stable so the argv is deterministic.
 * @param {{dataDir?: string, homedir?: string}} [opts]
 * @returns {string[]}
 */
function workerSecretReadDenyRules(opts = {}) {
  const { homedir, files } = workerSecretReadPaths(opts);
  const rules = [];
  const seen = new Set();
  const add = (rule) => { if (!seen.has(rule)) { seen.add(rule); rules.push(rule); } };
  for (const abs of files) {
    for (const form of _workerSecretReadForms(abs, homedir)) {
      // Claude's Read spec: `//` + the path-without-its-leading-slash is the absolute form.
      add(`Read(${form[0] === '/' ? `/${form}` : form})`);
      for (const cmd of WORKER_SECRET_READ_COMMANDS) add(`Bash(${cmd} ${form}:*)`);
    }
  }
  return rules;
}

//
// Lead posture. A worker's sandbox is never looser than its lead's. The posture says whether
// the lead can write and whether it has network, and is read at worker-create/resume time.
//
//   read-only            the lead cannot write -> every worker is refused (403, callers here)
//   workspace-write/off  the worker gets the confined sandbox block (network off)
//   workspace-write/on   the same block, with the lead's allowed domains when known else []
//   danger-full-access   today's argv (no block, no extra args)
//   none                 a Claude lead CTM launched WITHOUT its own sandbox -> today's argv
//
// unknown_default posture belongs ONLY to a resolved Codex lead whose evidence
// cannot be read: it fails toward CONFINEMENT, never toward escape. An unresolved caller
// never gets here (it is refused first), so no posture -- real or fake -- is ever
// fabricated for one.

// The confined default: a lead CTM resolved as Codex whose turn context cannot be
// read still gets the network-off workspace-write sandbox rather than today's unconfined
// argv. Callers pass the resolved parent only; readLeadPosture(null) returns null, never
// this object. `reason` names WHY the evidence was unavailable --
// 'no_thread' (no resolver or no thread id), 'pool_failed' (the resolver threw),
// 'no_turn_context' (no turnContext returned), 'unknown_sandbox_type' (a turn context whose
// sandbox_policy is missing or of an unknown type) -- so the confinement is auditable from
// the stored posture (lead_posture of the status echo), not from a log line.
function _confinedPosture(cwd = null, reason = null) {
  return { source: 'unknown_default', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd, reason, writableRoots: [] };
}

// The Codex sandbox_policy types this module understands; anything else is treated as "no
// known posture" (confined), never a looser guess.
const CODEX_SANDBOX_TYPES = new Set(['read-only', 'workspace-write', 'danger-full-access']);

// Reads ONE lead's posture. `parent` is the resolved lead CTM session object (from
// deps.getSession, the same object checkCallerAuthority already resolved), `deps` the
// delegate module's injected deps. NO parent = NO posture (null) -- reachable now only via
// direct calls with no caller context; a caller an authority check refused as unresolved
// never reads a posture at all, fake or real. Codex leads go through
// deps.resolveAgentModelsOffThread (the read-pool worker -- codex-turn-context.js does
// sync fs and must never run on the main loop); Claude and every other agent read their
// launch facts directly.
async function readLeadPosture({ parent, deps } = {}) {
  if (!parent || typeof parent !== 'object') return null;
  const parentCwd = typeof parent.cwd === 'string' && parent.cwd ? parent.cwd : null;
  if (detectAgentType(parent.cmd) !== 'codex') {
    // A Claude (or other) lead: posture from its own launch. When CTM launched it with the
    // approval-hook sandbox (the hook enabled AND the flag on), it runs workspace-write with
    // the network off -- the same bar its workers must meet. Otherwise it has no CTM sandbox
    // of its own ('none'), so today's unconfined argv is already parity.
    const hooked = parent._approvalHookEnabled === true && boolFlag('CTM_APPROVAL_HOOK_SANDBOX', false);
    return { source: 'ctm_launch', sandbox: hooked ? 'workspace-write' : 'none', network: hooked ? 'off' : 'on', allowedDomains: null, cwd: parentCwd, writableRoots: [] };
  }
  const resolver = deps && typeof deps.resolveAgentModelsOffThread === 'function' ? deps.resolveAgentModelsOffThread : null;
  const threadId = parent._claudeSessionId || parent._providerResumeId || '';
  if (!resolver || !threadId) return _confinedPosture(parentCwd, 'no_thread');
  let turnContext = null;
  let poolFailed = false;
  try {
    const results = await resolver([{
      id: parent.id,
      agentType: 'codex',
      directory: parentCwd || '',
      knownSourceRevision: '',
      claudeJsonlPath: '',
      codexThreadId: threadId,
      wantTurnContext: true,
    }]);
    const first = Array.isArray(results) && results.length ? results[0] : null;
    turnContext = first && typeof first === 'object' && first.turnContext && typeof first.turnContext === 'object'
      ? first.turnContext
      : null;
  } catch {
    poolFailed = true; /* expected: a pool that is down/timeout leaves no known posture -- confined, never fail-open */
  }
  if (poolFailed) return _confinedPosture(parentCwd, 'pool_failed');
  if (!turnContext) return _confinedPosture(parentCwd, 'no_turn_context');
  const sandbox = turnContext && turnContext.sandbox && typeof turnContext.sandbox === 'object' ? turnContext.sandbox : null;
  if (!sandbox || typeof sandbox.type !== 'string' || !CODEX_SANDBOX_TYPES.has(sandbox.type)) {
    return _confinedPosture(parentCwd, 'unknown_sandbox_type');
  }
  const domains = Array.isArray(turnContext.allowedDomains)
    ? turnContext.allowedDomains.filter((d) => typeof d === 'string')
    : null;
  return {
    source: 'codex_turn_context',
    sandbox: sandbox.type,
    network: sandbox.networkAccess === true ? 'on' : 'off',
    allowedDomains: domains,
    cwd: typeof turnContext.cwd === 'string' && turnContext.cwd ? turnContext.cwd : parentCwd,
    writableRoots: Array.isArray(sandbox.writableRoots)
      ? sandbox.writableRoots.filter((r) => typeof r === 'string' && path.isAbsolute(r))
      : [],
  };
}

// A dsh worker is the ONE worker
// harness with no argv at all: it is an ACP child (lib/acp/dsh-session-runtime.js) driven over
// JSON-RPC, so neither Claude Code's `--settings` sandbox block nor Codex's `-c
// sandbox_workspace_write...` override can express its confinement. The child's own permission mode
// is the write rule that exists, so this is an EXPLICIT dsh branch rather than the claude-code
// fallthrough (which would silently hand dsh a Claude-only settings shape nothing consumes):
//   * a review worker is read-only (it owns no files and produces a report);
//   * every other profile is workspace-write, which is also the runtime's own default
//     (dsh-session-runtime.js DSH_PERMISSION_MODE) — stated here so the worker's rule is decided in
//     the same place a claude/codex worker's is.
// `cwd` is NOT re-derived: the caller (delegate-worker.js) already validated it inside the lead's
// scope (checkCallerAuthority + workerCwdInScope) before any launch spec exists.
function dshWorkerSandbox({ profile = 'implementation' } = {}) {
  return { permissionMode: profile === 'review' ? 'read-only' : 'workspace-write' };
}

// The launch-time half: the argv each posture maps to, per harness.
// `harness` is 'claude-code' or 'codex-cli'. No posture (null) is today's argv; an
// unresolved caller never reaches a launch (it is refused first). read-only throws --
// the callers refuse with 403 before they ever build argv; reaching this with a read-only
// posture is a caller bug, not a launch shape.
function workerSandboxArgs({ harness, leadPosture } = {}) {
  const posture = leadPosture && typeof leadPosture === 'object' ? leadPosture : null;
  if (!posture) return { claudeSettingsSandbox: null, codexArgs: [] };
  if (posture.sandbox === 'read-only') {
    throw new Error(`workerSandboxArgs: a read-only lead cannot launch workers (${READ_ONLY_LEAD_MESSAGE})`);
  }
  if (posture.sandbox !== 'workspace-write') return { claudeSettingsSandbox: null, codexArgs: [] };
  const allowedDomains = Array.isArray(posture.allowedDomains) ? posture.allowedDomains.filter((d) => typeof d === 'string') : [];
  if (harness === 'codex-cli') {
    // The Codex worker already runs `-s workspace-write`; the override only pins whether
    // that sandbox lets the network through, matching the lead.
    return {
      claudeSettingsSandbox: null,
      codexArgs: ['-c', `sandbox_workspace_write.network_access=${posture.network === 'on' ? 'true' : 'false'}`],
    };
  }
  return {
    // Claude Code's native sandbox settings shape. failIfUnavailable:true means a worker
    // never silently runs without its sandbox; allowUnsandboxedCommands:false keeps
    // the confinement even when a command would otherwise escape it. allowLocalBinding is
    // DELIBERATELY absent: on macOS it would open every localhost port, including primary
    // CTM itself.
    claudeSettingsSandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains },
    },
    codexArgs: [],
  };
}

// The ONE --settings every Claude worker carries, so resolveCreateLaunchParams's
// approval-hook injection (which only fires when --settings is absent) never reaches a
// worker. The JSON is `{}` plus `cleanupPeriodDays` exactly when transcript-retention's
// launchArgs would have added it today: a source set WITHOUT `user` (which cannot see the
// user's own cleanupPeriodDays) and a finite days > 0 -- a value of 0 is NOT written even
// though it can be a caller's "no explicit window" (Number(null) is 0): Claude's settings
// schema REJECTS it, and a rejected --settings document is discarded whole, sandbox block
// included, so a failIfUnavailable launch then refuses to start on a perfectly good host
// (a `{"cleanupPeriodDays":0,...}` document exits 1 with
// "cleanupPeriodDays: Number must be greater than or equal to 0"). This adds the `sandbox` key: when
// the lead posture resolved to a sandbox block (workerSandboxArgs above), it lands here,
// so the block is stringified ONCE with everything else. This adds `extraSettings`: the
// proven prompt-diet keys from lib/worker-context-policy.js (today `{}` -- no probe-proven
// skill-listing key existed; see that file's header) merge into this same object, still ONE
// `--settings` argv pair, never a second one.
function workerClaudeSettingsArgs({ settingSources, cleanupPeriodDays, sandbox, extraSettings } = {}) {
  const settings = {};
  const sources = Array.isArray(settingSources) ? settingSources : [];
  const days = Number(cleanupPeriodDays);
  if (!sources.includes('user') && Number.isFinite(days) && days > 0) {
    settings.cleanupPeriodDays = days;
  }
  if (sandbox && typeof sandbox === 'object') {
    settings.sandbox = sandbox;
  }
  if (extraSettings && typeof extraSettings === 'object' && !Array.isArray(extraSettings)) {
    Object.assign(settings, extraSettings);
  }
  // the worker secret-read guard: MERGE our deny rules into whatever the caller supplied (never
  // overwrite it), so a caller's own `permissions.deny` and any other permission keys survive.
  const existingPermissions = settings.permissions && typeof settings.permissions === 'object'
    && !Array.isArray(settings.permissions) ? settings.permissions : {};
  const existingDeny = Array.isArray(existingPermissions.deny) ? existingPermissions.deny : [];
  settings.permissions = { ...existingPermissions, deny: [...existingDeny, ...workerSecretReadDenyRules()] };
  return ['--settings', JSON.stringify(settings)];
}

// The create/resume-side authority check. Runs FIRST -- before brief
// rendering, route lookup, admission, proxy startup, token mint, brief write or any DB row --
// and throws for the caller to map to HTTP 403/400. Async (never a Sync fs call): both
// callers are async request handlers on the primary event loop, and main-thread-lint owns
// that gate.
//
//   deps                 the delegate module's injected deps (getSession/dbModule)
//   opts.parentAgentSessionId  the raw caller input (a CTM session id, a Codex thread id, '')
//   opts.cwd              the worker cwd to confine; omit for resume (the stored cwd
//                         is the worker's own already-launched scope, re-attenuating it
//                         would strand a worker whose worktree legitimately moved)
//   opts.checkCwd         true to check the cwd (create); false/undefined to skip it (resume)
//   helpers.resolveParent the existing resolveParentCtmSessionId(deps, parentInput), passed
//                         in to avoid a circular require on delegate-worker.js
//
// An unresolved caller is REFUSED -- 403 caller_unresolved with
// reason no_caller (empty/blank input id) | unknown (resolution returns no parent id) |
// lead_not_live (the resolved id -- 'owner' or 'live' -- is not in the live map, so its cwd
// and posture cannot be read) | row_unreadable (getSession or getWorkerSession threw).
// The 403 carries next_step (worker-failure-classify NEXT_STEPS). Then the unchanged order:
// worker_nesting_refused 403 -> worker_cwd_outside_lead 400 -> worker_exceeds_lead_sandbox
// 403. Only a LIVE lead passes, whatever the lookup path that named it; there is no
// allowed anonymous delegate.
//
// "Is a worker" = getSession(parentId) is a session with agentRole === 'worker' (lib/
// session-class.js isWorkerSession) OR getWorkerSession(parentId) returns a row -- the row
// survives after the live session is gone, so a hidden/retired worker cannot delegate
// through its own restart either.
function _callerUnresolved(reason, extra) {
  return _authorityError('caller_unresolved', 403, CALLER_UNRESOLVED_MESSAGE, {
    reason, next_step: nextStepFor({ code: 'caller_unresolved', klass: 'terminal' }), ...(extra || {}),
  });
}

async function checkCallerAuthority(deps, opts = {}, helpers = {}) {
  const resolveParent = typeof helpers.resolveParent === 'function'
    ? helpers.resolveParent
    : null;

  // Reason 1: an empty/blank caller id. There is no claim to resolve at all.
  // The Memda proxy marks a lead it could not identify as 'unidentified' -- the code/status stay
  // the unchanged caller_unresolved/403, only the reason names the cause the lead can act on.
  const parentInput = String(opts.parentAgentSessionId == null ? '' : opts.parentAgentSessionId).trim();
  if (!parentInput) {
    if (opts.externalLeadState === 'unidentified') throw _callerUnresolved('external_identity_missing');
    throw _callerUnresolved('no_caller');
  }

  // Reason 2: the id resolves to nothing. Without a resolver there is no resolution
  // either -- deny, never fall open. A resolver that throws while reading its
  // evidence (its own getSession/core-db pass) is an unreadable row, deny the same way.
  let resolved = { parent_ctm_session_id: '', parent_resolution: 'unresolved' };
  if (resolveParent) {
    try { resolved = resolveParent(deps, parentInput); }
    catch { throw _callerUnresolved('row_unreadable'); /* expected: an authority check that cannot read its evidence denies */ }
  }
  const parentId = resolved.parent_ctm_session_id;
  if (!parentId) throw _callerUnresolved('unknown');

  // A lead CTM did not start. Its identity is the ext: id; its evidence is the
  // caller_lead claim, verified here before any posture is read. Only a loopback caller is
  // accepted; the synthetic lead is never a worker (ancestry already covered), so the nesting
  // test is skipped for it.
  let parentSession = null;
  let leadPosture = null;
  let externalLead = null;
  const external = resolved.parent_resolution === 'external';
  if (external) {
    if (opts.remoteIsLoopback !== true) throw _callerUnresolved('external_not_local');
    const parsed = parseExternalLeadId(parentId);
    let lead = null;
    if (opts.requireEvidence) {
      const proc = opts.proc || (deps && deps.proc) || (helpers && helpers.proc) || defaultProc(deps);
      const verified = await verifyExternalLeadEvidence({ id: parentId, callerLead: opts.callerLead, proc });
      if (!verified.ok) {
        if (verified.code === 'worker_nesting_refused') throw _authorityError('worker_nesting_refused', 403, NESTING_REFUSED_MESSAGE);
        throw _callerUnresolved('external_evidence_unverified', { failed: verified.failed });
      }
      lead = verified.lead;
    }
    const harness = (lead && lead.harness) || (parsed && parsed.harness) || 'claude';
    const leadCwd = (lead && lead.cwd) || String(opts.cwd || '');
    parentSession = {
      id: parentId, cmd: harness, cwd: leadCwd, agentRole: 'lead',
      _providerResumeId: parsed ? parsed.providerId : '', _externalLead: true,
    };
    leadPosture = harness === 'codex'
      ? await readLeadPosture({ parent: parentSession, deps })
      : await readExternalClaudePosture({ cwd: leadCwd, argv: lead ? lead.argv : [] });
    if (lead) externalLead = { harness: lead.harness, pid: lead.pid, cwd: lead.cwd, verified_at: new Date().toISOString() };
  } else {
    // Reason 3: the resolved lead is not in the live map. An 'owner' resolution (a Codex
    // thread id whose owning CTM session is not live) is refused HERE, and so is a 'live' id
    // whose session row has gone -- in both cases the cwd and posture cannot be read (closes
    // the case). The resolution LABEL is not the gate -- a live owner is a valid caller, since
    // the bearer is one shared runtime token, so presenting an owner's thread id grants exactly
    // what presenting that owner's own CTM id already grants.
    try {
      parentSession = typeof deps.getSession === 'function' ? deps.getSession(parentId) : null;
    } catch {
      // An authority check that cannot read its evidence denies -- a thrown session
      // read is an unreadable row, never "fail open to the caller's own identity".
      throw _callerUnresolved('row_unreadable');
    }
    if (!parentSession) throw _callerUnresolved('lead_not_live');

    // The caller is a LIVE lead here. Refuse when it is itself a worker: a live
    // worker session, or a worker_sessions row that outlived it.
    const isWorkerRole = !!(parentSession && parentSession.agentRole === 'worker');
    let hasWorkerRow = false;
    try { hasWorkerRow = !!(deps.dbModule && typeof deps.dbModule.getWorkerSession === 'function' && deps.dbModule.getWorkerSession(parentId)); }
    catch { throw _callerUnresolved('row_unreadable'); /* expected: an unreadable row is an unreadable caller, deny */ }
    if (isWorkerRole || hasWorkerRow) {
      throw _authorityError('worker_nesting_refused', 403, NESTING_REFUSED_MESSAGE);
    }

    // Posture is read BEFORE the cwd test because the scope derives
    // from it. No scope (cwd-less or unresolvable lead cwd) = no constraint, as before.
    leadPosture = await readLeadPosture({ parent: parentSession, deps });
  }
  if (opts.checkCwd && opts.cwd) {
    const scope = await leadWorkerScope({ parentSession, leadPosture, deps });
    if (scope && !(await workerCwdInScope(opts.cwd, scope))) {
      throw _authorityError('worker_cwd_outside_lead', 400, _scopeRefusalMessage(opts.cwd, scope), {
        cwd: String(opts.cwd),
        lead_cwd: String(parentSession.cwd || ''),
        lead_scope: {
          kind: scope.kind, roots: scope.roots, common_dir: scope.commonDir,
          // Present on every scope ([] outside a program) so the shape never varies by caller.
          program_common_dirs: Array.isArray(scope.programCommonDirs) ? scope.programCommonDirs : [],
        },
      });
    }
  }

  // LAST, after nesting and cwd: refuse a read-only lead (posture read above). A Codex
  // lead whose evidence cannot be read still gets the confined unknown_default inside
  // readLeadPosture. The 403 carries lead_posture so the API body (DelegateError.extra
  // is spread into the response) can show WHY the delegate was refused.
  if (leadPosture && leadPosture.sandbox === 'read-only') {
    throw _authorityError('worker_exceeds_lead_sandbox', 403, READ_ONLY_LEAD_MESSAGE, { lead_posture: leadPosture });
  }

  // The authorised resolution label is carried through, not flattened to 'live' -- a
  // caller named by its Codex thread id records the owner CTM session it resolved to
  // ('owner'), which is what the worker row/launch record then shows. Only the resolvable
  // labels can reach here (an empty parent id was refused as 'unknown'), and a resolver
  // returning anything else is recorded as the authorised 'live' it now is.
  // 'external' is carried through too; `externalLead` rides only that path, so every other
  // result is byte-identical to today's.
  const parentResolution = resolved.parent_resolution === 'owner'
    ? 'owner'
    : (external ? 'external' : 'live');
  return {
    parent_ctm_session_id: parentId,
    parent_resolution: parentResolution,
    leadPosture,
    ...(externalLead ? { externalLead } : {}),
  };
}

// The review-shell capability probe. A review worker may run Bash
// ONLY inside Claude Code's native OS sandbox (bubblewrap + socat on Linux, sandbox-exec on macOS),
// so CTM decides reviewShell BEFORE it builds argv. When the capability is absent the review argv
// stays byte-identical to today's (a review worker NEVER gets an unsandboxed Bash). The result
// is cached per CTM process for REVIEW_SHELL_PROBE_TTL_MS; the probe is async only (fs.promises +
// the brokered launcher) so it never blocks the main loop.
const REVIEW_SHELL_PROBE_TTL_MS = 600000;
const REVIEW_SHELL_PROBE_TIMEOUT_MS = 5000;

// The host fix's one attachment point. The probe prefers this launcher when the host
// restriction is on and the launcher is present, root-owned, not group/other-writable and
// executable; otherwise it falls back to `which('bwrap')`.
const CLAUDE_SANDBOX_LAUNCHER_DEFAULT = '/usr/local/libexec/ctm-claude-sandbox/bin/bwrap';
// The Ubuntu 24.04 restriction sysctl. Its absence or `0` means the host does not restrict
// unprivileged user namespaces, so no host fix is needed (hostFix 'not_needed').
const APPARMOR_USERNS_SYSCTL_PATH = `${PROC_ROOT}/sys/kernel/apparmor_restrict_unprivileged_userns`;
// The pre-existing-bypass sysctl. Read HERE (never synchronously by the doctor) so the
// `claude_sandbox` row can report that `aa-exec` into permissive stock profiles stays open.
const APPARMOR_UNCONFINED_SYSCTL_PATH = `${PROC_ROOT}/sys/kernel/apparmor_restrict_unprivileged_unconfined`;
// The three profiles the owner-run host script installs. Exported so the script's sources, the
// doctor and the probe name them from one place.
const CLAUDE_SANDBOX_PROFILE_NAMES = Object.freeze([
  'ctm-claude-sandbox-launcher', 'ctm-claude-sandbox-bwrap', 'ctm-claude-sandbox-child',
]);

// The minimal bwrap invocation that proves a user namespace + a read-only root + no network
// actually work here: a non-zero exit is a userns/AppArmor denial, not "bwrap is missing".
const REVIEW_SHELL_BWRAP_ARGS = Object.freeze([
  '--ro-bind', '/', '/',
  '--dev', '/dev',
  '--proc', '/proc',
  '--unshare-net',
  '--die-with-parent',
  '--', 'true',
]);

// The OUTER argv mirrors Claude 2.1.332's own sandbox -- user + pid + net
// namespaces, all capabilities dropped -- and it runs Claude's REAL seccomp helper (the Claude
// binary with ARGV0=apply-seccomp) as the inner process. This is the chain a review worker's Bash
// will actually run under, so its verdict is the worker's verdict (the old bwrap-in-bwrap model was
// NOT Claude's chain and gave a false ok).
const REVIEW_SHELL_HELPER_BWRAP_ARGS = Object.freeze([
  '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--unshare-user',
  '--cap-drop', 'ALL', '--proc', '/proc', '--unshare-net', '--die-with-parent', '--',
]);

// Exit 0 ONLY when the helper ran AND a nested user namespace is refused
// (exit 3 means `unshare -U true` succeeded -- the helper's seccomp layer is open) AND the helper's
// second layer left user.max_user_namespaces at 0 (exit 4 means that write was refused, so only
// seccomp still blocks a nested namespace). Codes 3 and 4 are helper_userns_open, never ok.
const REVIEW_SHELL_HELPER_ASSERT =
  'unshare -U true 2>/dev/null && exit 3; [ "$(cat /proc/sys/user/max_user_namespaces)" = 0 ] || exit 4; exit 0';
// The helper runs the assert under the POSIX shell from the platform seam (packages/shared/platform/shell.js):
// the POSIX shell with -c and the assert. This chain is Linux-only.
const REVIEW_SHELL_HELPER_SH_ARGV = (() => {
  const inv = userCommandInvocation(REVIEW_SHELL_HELPER_ASSERT, { platform: 'linux' });
  return Object.freeze([inv.file, ...inv.args]);
})();

// Step 7: the EXACT owner command the doctor row shows when the probe failed because the
// host fix is missing. There is no sudo here -- the script calls sudo itself and `verify` refuses root.
const REVIEW_SHELL_FIXIT = 'bash tools/claude-sandbox-host.sh install && bash tools/claude-sandbox-host.sh verify';

// Cached REAL-dep result only, so a test that injects its own which/runProbe/platform/env never
// shares or poisons it. `{ key, value, expiresAt }` or null; the key is `${claude}:${mtimeMs}:${bwrapPath}`.
let _reviewShellProbeCache = null;

// Test seam (mirrors lib/process-launch.js's _setBrokerForTest): the deps the REAL-deps path uses,
// so the cache key can be exercised without spawning a real sandbox. Production never sets it.
let _reviewShellProbeRealDeps = null;

function _setReviewShellProbeRealDepsForTest(deps) {
  _reviewShellProbeRealDeps = deps || null;
}

// Test hook: clear the process cache (mirrors lib/process-launch.js's _setBrokerForTest).
function _resetReviewShellProbeCache() {
  _reviewShellProbeCache = null;
}

// The default `which`: walk PATH async and return the first executable match, else null.
async function _defaultWhich(bin) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, bin);
    try {
      await fs.promises.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* expected: this PATH entry holds no executable named `bin` -- keep scanning, never fatal */
    }
  }
  return null;
}

// The default `runProbe`: launch bwrap through the main-thread-safe launcher and resolve its exit
// code. A killed/timed-out probe has no numeric code, so it resolves `{ code: null }` -- the probe
// reads that as probe_timeout, never as a userns denial.
function _defaultRunProbe(cmd, args, opts = {}) {
  const requested = Number(opts && opts.timeoutMs);
  const timeoutMs = Number.isFinite(requested) && requested > 0 ? requested : 0;
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      processLaunch.execFile(cmd, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1 << 20 }, (error) => {
        if (!error) {
          done({ code: 0 });
          return;
        }
        done({ code: typeof error.code === 'number' ? error.code : null });
      });
    } catch {
      /* expected: a launcher that throws synchronously never starts the probe -- treated as no code */
      done({ code: null });
    }
  });
}

// The default readFile: an async read of a sysctl/proc path. An ENOENT (a host with no AppArmor
// userns restriction at all) is handled by the caller, which treats it as an absent sysctl.
async function _defaultReadFile(file) {
  return fs.promises.readFile(file, 'utf8');
}

// Read one sysctl/proc path and trim it; an unreadable path (ENOENT/ENOTDIR) reads as '' -- the
// caller turns '' into "the sysctl is absent", never a crash.
async function _readSysctlTrimmed(readFile, file) {
  try {
    const raw = await readFile(file);
    return String(raw == null ? '' : raw).trim();
  } catch {
    /* expected: an absent proc path (a non-AppArmor host) reads as unset */
    return '';
  }
}

// The launcher override, read through lib/env-flags.js for the real process env and
// directly from an injected fixture env (tests only) -- never a raw `process.env.CTM_*` read, so the
// flag-read lint stays clean (the same shape lib/background-llm.js uses for its DI flag reads).
function _launcherOverride(env) {
  if (env && env !== process.env) {
    const raw = env.CTM_CLAUDE_SANDBOX_LAUNCHER;
    return typeof raw === 'string' ? raw : '';
  }
  return strFlag('CTM_CLAUDE_SANDBOX_LAUNCHER', '');
}

// Step 3: is the launcher the host script installs usable? A regular file, owned by root, not
// group/other-writable, and executable. Any other shape means the host fix is missing or unsafe.
async function _launcherValid(stat, launcher) {
  try {
    const st = await stat(launcher);
    if (!st) return false;
    const isFile = typeof st.isFile === 'function' ? st.isFile() : st.isFile === true;
    if (!isFile) return false;
    if (Number(st.uid) !== 0) return false;
    if (!isWritableOnlyByOwner(st)) return false;
    if (!(Number(st.mode) & 0o111)) return false;
    return true;
  } catch {
    /* expected: an absent launcher is the missing host fix, not an error */
    return false;
  }
}

// Step 5: the Claude binary the worker will exec, realpath'd, or null when it cannot be
// resolved. `deps.claudeBinary` (explicit, and null means "missing") wins; otherwise the async
// discovery path -- realpath via fs.promises, never a Sync call, since this runs on the main loop.
async function _resolveClaudeBinary(deps) {
  if (Object.prototype.hasOwnProperty.call(deps, 'claudeBinary')) {
    return deps.claudeBinary ? String(deps.claudeBinary) : null;
  }
  const discover = typeof deps.discoverAgent === 'function' ? deps.discoverAgent : discoverAgent;
  let entry = null;
  try { entry = discover('claude'); } catch { return null; /* expected: an undiscoverable CLI is missing, never fatal */ }
  const claudePath = entry && typeof entry.path === 'string' ? entry.path : '';
  if (!claudePath) return null;
  try { return await fs.promises.realpath(claudePath); } catch { return null; /* expected: an unresolvable path has no helper -- treat as missing */ }
}

// The mtime the cache keys on; an unreadable stat is null (which still forms a stable key).
async function _claudeMtimeMs(stat, file) {
  try {
    const st = await stat(file);
    return st && Number.isFinite(st.mtimeMs) ? st.mtimeMs : null;
  } catch {
    /* expected: a stat that fails still yields a (null) key component, never a crash */
    return null;
  }
}

// Steps 1-3 and 5: everything the probe needs BEFORE it spawns anything -- the bwrap/socat
// lookups, the two sysctl reads, the launcher validity and the Claude binary -- plus the cache key
// `${claude}:${mtimeMs}:${bwrapPath}`. Spawn-free, so the real-deps wrapper can hash it first.
async function _linuxIdentity(deps) {
  const which = typeof deps.which === 'function' ? deps.which : _defaultWhich;
  const readFile = typeof deps.readFile === 'function' ? deps.readFile : _defaultReadFile;
  const stat = typeof deps.stat === 'function' ? deps.stat : fs.promises.stat;
  const [bwrap, socat] = await Promise.all([which('bwrap'), which('socat')]);
  if (!bwrap) return { failure: { available: false, reason: 'bwrap_missing' } };
  if (!socat) return { failure: { available: false, reason: 'socat_missing' } };
  const restricted = (await _readSysctlTrimmed(readFile, APPARMOR_USERNS_SYSCTL_PATH)) === '1';
  const unconfinedOpen = (await _readSysctlTrimmed(readFile, APPARMOR_UNCONFINED_SYSCTL_PATH)) === '0';
  const launcher = _launcherOverride(deps.env || process.env) || CLAUDE_SANDBOX_LAUNCHER_DEFAULT;
  const launcherOk = restricted && (await _launcherValid(stat, launcher));
  const bwrapPath = launcherOk ? launcher : bwrap;
  const hostFix = !restricted ? 'not_needed' : (launcherOk ? 'installed' : 'missing');
  const claude = await _resolveClaudeBinary(deps);
  const mtimeMs = claude ? await _claudeMtimeMs(stat, claude) : null;
  return {
    bwrapPath, hostFix, restricted, unconfinedOpen, claude,
    // `${claude}:${mtimeMs}:${bwrapPath}` -- replaced by a re-probe when any part moves. A
    // missing claude still yields a deterministic key (`null:...`) so the failure caches too.
    key: `${claude}:${mtimeMs}:${bwrapPath}`,
  };
}

// Run one probe step through the injected/default launcher. Returns `{ code }` on a completed run,
// or a sentinel (`{ timedOut: true }` / `{ spawnError: true }`) the step readers map to a reason.
async function _execProbeStep(runProbe, cmd, args) {
  let result = null;
  try {
    result = await runProbe(cmd, [...args], { timeoutMs: REVIEW_SHELL_PROBE_TIMEOUT_MS });
  } catch (error) {
    // HANDLE: a killed/timed-out probe could not run to completion; any other throw is a spawn failure.
    if (error && (error.timedOut === true || error.killed === true)) return { timedOut: true };
    return { spawnError: true };
  }
  if (result && result.timedOut === true) return { timedOut: true };
  // No numeric code (killed/signalled/timed out) is a timeout, not a denial.
  if (!result || result.code === null || result.code === undefined) return { timedOut: true };
  return { code: result.code };
}

// Step 4 (the old "step 1"): ONE bwrap with the resolved bwrapPath. A non-zero exit here
// denies the profiled binary itself, so step 2 is never reached.
async function _runStep1(runProbe, bwrapPath) {
  const step = await _execProbeStep(runProbe, bwrapPath, REVIEW_SHELL_BWRAP_ARGS);
  if (step.timedOut) return { available: false, reason: 'probe_timeout' };
  if (step.spawnError || step.code !== 0) return { available: false, reason: 'bwrap_userns_denied' };
  return null;
}

// Step 6 (the real helper chain): exit 0 -> ok; exit 3 or 4 -> helper_userns_open (the helper
// ran but left a way to a nested user namespace open); any other non-zero -> nested_userns_denied.
async function _runStep2(runProbe, bwrapPath, helperArgs) {
  const step = await _execProbeStep(runProbe, bwrapPath, helperArgs);
  if (step.timedOut) return { available: false, reason: 'probe_timeout' };
  if (step.spawnError) return { available: false, reason: 'nested_userns_denied' };
  if (step.code === 0) return null;
  if (step.code === 3 || step.code === 4) return { available: false, reason: 'helper_userns_open' };
  return { available: false, reason: 'nested_userns_denied' };
}

// The platform-specific probe, with every dependency injectable for the truth-table test.
// `identity` (optional) is a precomputed _linuxIdentity so the cache wrapper does not resolve twice.
async function _probeReviewShellCapability(deps, identity) {
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;
  if (env.CTM_REVIEW_WORKER_SHELL === '0') return { available: false, reason: 'flag_off' };
  if (platform === 'linux') {
    const ident = identity || await _linuxIdentity(deps);
    if (ident.failure) return ident.failure;
    const base = {
      bwrapPath: ident.bwrapPath, hostFix: ident.hostFix,
      restricted: ident.restricted, unconfinedOpen: ident.unconfinedOpen,
    };
    const runProbe = typeof deps.runProbe === 'function' ? deps.runProbe : _defaultRunProbe;
    // Step 1: ONE bwrap, run through bwrapPath (the launcher when the host fix is installed).
    const single = await _runStep1(runProbe, ident.bwrapPath);
    if (single) return { ...single, ...base };
    // Step 5: the Claude binary whose helper step 2 execs. Missing -> no shell, fail closed.
    if (!ident.claude) return { available: false, reason: 'claude_binary_missing', ...base };
    // Step 6: Claude's REAL helper chain. A non-zero exit is nested_userns_denied (3/4 -> open).
    const helperArgs = [
      ...REVIEW_SHELL_HELPER_BWRAP_ARGS, '/usr/bin/env', 'ARGV0=apply-seccomp', ident.claude,
      ...REVIEW_SHELL_HELPER_SH_ARGV,
    ];
    const helper = await _runStep2(runProbe, ident.bwrapPath, helperArgs);
    if (helper) {
      const failure = { ...helper, ...base };
      // Step 7: the fixit only when the failure is a missing host fix, never for another cause.
      if (failure.reason === 'nested_userns_denied' && ident.hostFix === 'missing') failure.fixit = REVIEW_SHELL_FIXIT;
      return failure;
    }
    return { available: true, reason: 'ok', ...base };
  }
  if (platform === 'darwin') {
    const access = typeof deps.access === 'function' ? deps.access : fs.promises.access;
    try {
      await access('/usr/bin/sandbox-exec', fs.constants.X_OK);
      return { available: true, reason: 'ok' };
    } catch {
      /* expected: sandbox-exec is absent or not executable on this host -- no macOS sandbox */
      return { available: false, reason: 'sandbox_exec_missing' };
    }
  }
  return { available: false, reason: 'unsupported_platform' };
}

/**
 * Does this machine give a review worker Claude Code's native OS sandbox?
 *
 * @param {{ platform?: NodeJS.Platform, which?: (bin:string)=>Promise<string|null>,
 *           runProbe?: (cmd:string, args:string[], opts:{timeoutMs:number})=>Promise<{code:number|null}>,
 *           access?: (p:string, mode:number)=>Promise<void>, env?: NodeJS.ProcessEnv,
 *           readFile?: (p:string)=>Promise<string>, stat?: (p:string)=>Promise<object>,
 *           claudeBinary?: string|null, discoverAgent?: (name:string)=>object }} [deps]
 * @returns {Promise<{ available: boolean, reason: 'ok'|'flag_off'|'unsupported_platform'
 *           |'bwrap_missing'|'socat_missing'|'bwrap_userns_denied'|'nested_userns_denied'
 *           |'helper_userns_open'|'claude_binary_missing'|'sandbox_exec_missing'|'probe_timeout',
 *           bwrapPath?: string, hostFix?: 'installed'|'missing'|'not_needed',
 *           restricted?: boolean, unconfinedOpen?: boolean, fixit?: string }>}
 *
 * Linux, in order: flag; which(bwrap)/which(socat); the restriction sysctl (absent/0 ->
 * restricted false); the launcher (present+root-owned+non-writable+executable -> bwrapPath=launcher,
 * hostFix 'installed', else bwrapPath=which('bwrap') with hostFix 'missing'/'not_needed'); step 1
 * (BWRAP_ARGS, run through bwrapPath) -> bwrap_userns_denied; the Claude binary (null ->
 * claude_binary_missing); step 2 (Claude's real helper chain) -> ok / helper_userns_open / nested_userns_denied;
 * the fixit only for nested_userns_denied with hostFix 'missing'.
 * darwin: X_OK on '/usr/bin/sandbox-exec'. Any other platform: unsupported_platform.
 * env.CTM_REVIEW_WORKER_SHELL === '0' -> flag_off (any other value counts as ON).
 * Cached per process for REVIEW_SHELL_PROBE_TTL_MS keyed `${claude}:${mtimeMs}:${bwrapPath}`;
 * injected deps bypass the cache.
 */
async function probeReviewShellCapability(deps) {
  if (deps !== undefined && deps !== null) return _probeReviewShellCapability(deps);
  const realDeps = _reviewShellProbeRealDeps || {};
  const platform = realDeps.platform || process.platform;
  // darwin's probe is spawn-free (one X_OK check) and non-linux is a constant: neither is cached.
  if (platform !== 'linux') return _probeReviewShellCapability(realDeps);
  const env = realDeps.env || process.env;
  // Step 1: the flag wins over every dependency check, so it is cached under its own key --
  // nothing else can change its verdict -- and the `claude_sandbox` row can report the disabled state.
  if (env.CTM_REVIEW_WORKER_SHELL === '0') {
    return _cachedProbe('flag_off', () => _probeReviewShellCapability(realDeps));
  }
  const identity = await _linuxIdentity(realDeps);
  // bwrap/socat missing: no identity to key on, and the which() lookups are cheap -- re-checked each call.
  if (identity.failure) return _probeReviewShellCapability(realDeps, identity);
  return _cachedProbe(identity.key, () => _probeReviewShellCapability(realDeps, identity));
}

// The one cache window (anti-goal "one probe per cache window"): a hit avoids the probe
// entirely; a miss stores the value keyed on the identity that produced it.
function _cachedProbe(key, compute) {
  const now = Date.now();
  if (_reviewShellProbeCache && _reviewShellProbeCache.key === key && _reviewShellProbeCache.expiresAt > now) {
    return _reviewShellProbeCache.value;
  }
  return Promise.resolve()
    .then(compute)
    .then((value) => {
      _reviewShellProbeCache = { key, value, expiresAt: Date.now() + REVIEW_SHELL_PROBE_TTL_MS };
      return value;
    });
}

/**
 * The LAST cached real-deps probe result, or null. NEVER spawns -- the `claude_sandbox`
 * doctor row reads this so building readiness never forks a sandbox or reads /proc synchronously.
 * An expired entry reads as null ("not probed yet"): a stale verdict must not drive the doctor.
 */
function peekReviewShellCapability() {
  const cached = _reviewShellProbeCache;
  if (!cached || cached.expiresAt <= Date.now()) return null;
  return cached.value;
}

/**
 * The EXACT settings.sandbox block a granted review worker runs under. There is no
 * allowLocalBinding and no excludedCommands; every write outside tmpRoot is denied, including cwd,
 * the git common dir and the reports dir.
 *
 * @param {{ cwd:string, gitCommonDir:string, reportsDir:string, tmpRoot:string }} paths absolute
 * @throws {TypeError} when any path is not a non-empty absolute string
 */
function reviewWorkerSandbox(options = {}) {
  const source = options && typeof options === 'object' ? options : {};
  const fields = { cwd: source.cwd, gitCommonDir: source.gitCommonDir, reportsDir: source.reportsDir, tmpRoot: source.tmpRoot };
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || value.length === 0 || !path.isAbsolute(value)) {
      throw new TypeError(`reviewWorkerSandbox: ${name} must be a non-empty absolute path`);
    }
  }
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    filesystem: { allowWrite: [fields.tmpRoot], denyWrite: [fields.cwd, fields.gitCommonDir, fields.reportsDir] },
    network: { allowedDomains: [] },
  };
}

module.exports = {
  WORKER_DENIED_TOOLS,
  REVIEW_ONLY_DENIED_TOOLS,
  REVIEW_SHELL_DENIED_TOOLS,
  NESTING_REFUSED_MESSAGE,
  READ_ONLY_LEAD_MESSAGE,
  CALLER_UNRESOLVED_MESSAGE,
  REVIEW_SHELL_PROBE_TTL_MS,
  REVIEW_SHELL_BWRAP_ARGS,
  REVIEW_SHELL_HELPER_BWRAP_ARGS,
  REVIEW_SHELL_HELPER_ASSERT,
  REVIEW_SHELL_FIXIT,
  CLAUDE_SANDBOX_LAUNCHER_DEFAULT,
  APPARMOR_USERNS_SYSCTL_PATH,
  APPARMOR_UNCONFINED_SYSCTL_PATH,
  CLAUDE_SANDBOX_PROFILE_NAMES,
  cwdWithinLead,
  leadWorkerScope,
  workerCwdInScope,
  workerDeniedTools,
  workerDeniedToolsArgs,
  codexWorkerDenyArgs,
  workerClaudeSettingsArgs,
  WORKER_SECRET_READ_MESSAGE,
  WORKER_SECRET_READ_COMMANDS,
  workerSecretReadPaths,
  workerSecretReadDenyRules,
  readLeadPosture,
  workerSandboxArgs,
  dshWorkerSandbox,
  checkCallerAuthority,
  probeReviewShellCapability,
  peekReviewShellCapability,
  reviewWorkerSandbox,
  _setReviewShellProbeRealDepsForTest,
  _resetReviewShellProbeCache,
};
