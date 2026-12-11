'use strict';
// The ADMISSION-RULE REGISTRY, and the self-repair bypass that makes a rule never judge its own repair.
//
// A rule must never judge the change that replaces it. `revert_pending`'s own fix — which touches only
// `lib/landing/revert-pending-admission.js` — must not be held by that rule. The chained one-liner
// that used to live in `merge-first.js` —
//
//   refuseRevertPending({ …, members: refuseUnvalidated({ … members }) })
//
// — ran every rule unconditionally, so the OLD rule judged the change that replaces it.
//
// THE RULE. Every admission rule is registered here with the `modules` it OWNS. If the member's own diff
// (`git diff --name-only <merge-base(target, tip)> <tip>`) touches one of a rule's modules, that rule
// does not refuse the member: it is withheld from the rule's `screen`, an admission row
// `status:'bypassed_self_repair'` is recorded, and one progress line says so. Every OTHER rule still
// runs. Only the diff matters — a `changedPaths` that cannot be read (a git error, an empty base) is a
// NON-ANSWER and bypasses nothing; the rule runs exactly as it did before.
//
// `modules` are REPO-RELATIVE SUFFIXES, so a changed path `p` matches module `m` when `p === m` or
// `p.endsWith('/' + m)`. The repo root may be the MONOREPO (`packages/ctm/lib...`) or an
// EXPORTED repo (`lib/...`), and both spellings match the same rule.
//
// THE SCREEN CHAIN these rules RE-IMPRESENT: the release fence runs
// BEFORE anything is built and before the one CAS that moves the target — UNCONDITIONALLY (a refused
// member is held alone, the rest of the draw is untouched). The REVERT-PENDING rule runs on the
// members the fence KEPT, and it holds a later
// submission of an auto-reverted branch the same way, before anything is built. The two screens are now
// REGISTERED here rather than chained in `merge-first.js`, which is at its 1500-line cap and calls
// `screenAdmission` from ONE line.
//
// `screenAdmission` is the whole of the registry's runtime. It is pure apart from the injected `gitRun`
// (default `./git#runGitRaw`) and the writers `recordAdmission` / `rule.screen` reach: no queue state of
// its own, no clock. A rule that THROWS judges nothing — its members are kept and one progress line says
// why (REPORT disposition, exactly as the individual screens treat an unmeasurable member).

const { runGitRaw } = require('./git');
// The suspended-rule check. The edge is ONE-WAY — `rule-breakers.js` never requires this module
// (it carries the rule's `modules` on the breaker entry instead), so the registry pin lives here and the
// graph stays acyclic (`lint/dependency-rules.json`, `cycleScope: ["lib/**", …]`).
const { isRuleSuspended: realIsRuleSuspended } = require('./rule-breakers');

// The registry, in today's order (the fence first, the revert-pending rule on the members it kept).
// `safety` is declared for the breaker: a safety rule is never suspended; `modules` is the
// self-repair bypass's own predicate. Both are pinned by the registry test.
const RULES = Object.freeze([
  Object.freeze({
    reason: 'quarantine_release_unvalidated',
    safety: true,
    modules: Object.freeze(['lib/landing/quarantine-release-admission.js']),
    screen: (args) => require('./quarantine-release-admission').refuseUnvalidated(args),
  }),
  Object.freeze({
    reason: 'revert_pending',
    safety: false,
    modules: Object.freeze(['lib/landing/revert-pending-admission.js']),
    screen: (args) => require('./revert-pending-admission').refuseRevertPending(args),
  }),
]);

// The RULES entry that judges hold reason `reason`, or null. The reasons are the typed hold reasons the
// two screens write (`queue-holds.js#HOLD_REASON_QUARANTINE_RELEASE` / `HOLD_REASON_REVERT_PENDING`);
// every other hold reason (`conflict`, `gate_failed`, `known_red`, `repo_not_trusted`) is not an
// admission rule at all and is safety by definition.
function ruleFor(reason) {
  for (const rule of RULES) if (rule.reason === reason) return rule;
  return null;
}

// Does changed path `p` name module `m`? A SUFFIX match, so the monorepo's `packages/ctm/lib/…`
// and an exported repo's `lib/…` both select the same module. `false` for anything that is not a string
// (a diff line is never null, but a stub caller may pass one).
function matchesModule(p, m) {
  return typeof p === 'string' && typeof m === 'string' && (p === m || p.endsWith(`/${m}`));
}

/**
 * The member's own changed paths: `git merge-base <target> <tip>` then `git diff --name-only <base> <tip>`.
 *
 * @returns {string[]|null} the paths, or `null` for a NON-ANSWER — a git error, a non-zero exit, or an
 *          empty base. `null` means "no bypass": a diff that cannot be read never withholds a member
 *          from a rule. Never throws (the git runner may throw on a spawn failure).
 */
function changedPaths(cwd, target, tip, gitRun = runGitRaw) {
  if (!cwd || !target || !tip || typeof gitRun !== 'function') return null;
  try {
    const baseRes = gitRun(cwd, ['merge-base', target, tip]);
    if (!baseRes || baseRes.status !== 0) return null;
    const base = String(baseRes.stdout || '').trim();
    if (!base) return null;
    const diffRes = gitRun(cwd, ['diff', '--name-only', base, tip]);
    if (!diffRes || diffRes.status !== 0) return null;
    return String(diffRes.stdout || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  } catch (error) {
    /* REPORT: a git failure is a non-answer — no bypass, the rule still runs */
    void error;
    return null;
  }
}

// The subset of `paths` a rule owns. `null` (a non-answer) is not a subset — it is "do not bypass".
function ownedPaths(paths, rule) {
  if (!Array.isArray(paths)) return null;
  return paths.filter((p) => rule.modules.some((m) => matchesModule(p, m)));
}

// Re-join the members a rule's `screen` kept with the ones its self-repair bypass withheld, in the
// caller's ORIGINAL order. Membership is by identity first, then by id — a stub screen is free to return
// fresh objects, and the caller still gets its own members back in the order it handed them over.
function rejoin(original, screened, bypassed) {
  const keptSet = new Set(screened);
  const bypSet = new Set(bypassed);
  const keptIds = new Set(
    screened
      .map((m) => (m && m.id !== undefined && m.id !== null ? String(m.id) : null))
      .filter((id) => id !== null),
  );
  const out = [];
  for (const member of original) {
    if (bypSet.has(member) || keptSet.has(member)) {
      out.push(member);
      continue;
    }
    const id = member && member.id !== undefined && member.id !== null ? String(member.id) : null;
    if (id !== null && keptIds.has(id)) out.push(member);
  }
  return out;
}

/**
 * Run the registry over a merge-first DRAW: every rule in order, over the members the previous rule kept.
 *
 * Per rule:
 *   (a) SUSPENDED — when `isRuleSuspended(root, rule.reason)` answers `{ suspended: true, id }`, the rule
 *       is not run: every member is kept and gets an admission row `status:'suspended'`,
 *       `facts:{ breakerId: id }`. One progress line. Default: the real breaker read
 *       (`rule-breakers.js#isRuleSuspended`); a `safety:true` rule is NEVER suspended, whatever the file
 *       says. A caller may inject its own `isRuleSuspended` (a test).
 *   (b) BYPASS  — members whose own diff touches `rule.modules` are withheld from `rule.screen` and get
 *       an admission row `status:'bypassed_self_repair'`, `reason: rule.reason`, `facts:{ paths }`.
 *       One progress line.
 *   (c) SCREEN  — the rest go through `rule.screen({ ctx, deps, workdir, config, members })`.
 *   (d) RE-JOIN — kept + bypassed, in the caller's original order.
 *
 * A rule whose `screen` throws keeps its members (one progress line); the chain never throws.
 * `changedPaths` is computed ONCE per member and reused by every later rule.
 *
 * @returns {object[]} the members still admissible (caller's order).
 */
function screenAdmission({ ctx, deps, workdir, config, members = [], gitRun = runGitRaw, isRuleSuspended = null } = {}) {
  const progress = deps && typeof deps.progress === 'function' ? deps.progress : () => {};
  const root = ctx && ctx.root;
  const target = (config && config.target) || 'main';
  // Default to the REAL breaker read (`rule-breakers.js`); a caller may inject its own (a test).
  // No breaker file on disk answers `{suspended:false}`, so an existing call site is unaffected.
  const suspendCheck = typeof isRuleSuspended === 'function' ? isRuleSuspended : realIsRuleSuspended;
  // member -> string[]|null, computed lazily and reused across rules (one `changedPaths` per member).
  const pathCache = new Map();

  const pathsOf = (member) => {
    const key = member && member.id !== undefined && member.id !== null ? `id:${member.id}` : member;
    if (!pathCache.has(key)) pathCache.set(key, changedPaths(workdir, target, member && member.tip, gitRun));
    return pathCache.get(key);
  };

  let kept = Array.isArray(members) ? members.slice() : [];

  for (const rule of RULES) {
    // (a) a suspended rule fails open: nothing is screened, every member is kept, one row per member.
    let suspension = null;
    try {
      suspension = suspendCheck(root, rule.reason);
    } catch (error) {
      /* REPORT: a breaker read that throws has not suspended anything — the rule runs as today */
      progress(`admission rule ${rule.reason}: suspension check failed (${(error && error.message) || error}) — rule runs`);
      suspension = null;
    }
    // DEFENCE IN DEPTH: a SAFETY rule is never treated as suspended, even if the file says its
    // breaker is open (a safety rule failing open re-runs work nothing has proven safe).
    if (rule.safety === true) suspension = null;
    if (suspension && suspension.suspended) {
      const breakerId = suspension.id === undefined ? null : suspension.id;
      for (const member of kept) {
        require('./admission-facts').recordAdmission(root, member, {
          status: 'suspended',
          reason: rule.reason,
          facts: { breakerId },
        });
      }
      progress(`admission rule ${rule.reason}: SUSPENDED by breaker ${breakerId === null ? '(unknown)' : breakerId} — ${kept.length} member(s) kept without screening`);
      continue;
    }

    // (b) the self-repair split: members whose own diff touches this rule's modules never reach its screen.
    const bypassed = [];
    const rest = [];
    for (const member of kept) {
      const matched = ownedPaths(pathsOf(member), rule);
      if (matched && matched.length) {
        require('./admission-facts').recordAdmission(root, member, {
          status: 'bypassed_self_repair',
          reason: rule.reason,
          facts: { paths: matched },
        });
        bypassed.push(member);
      } else {
        rest.push(member);
      }
    }
    if (bypassed.length) {
      progress(`admission rule ${rule.reason}: BYPASSED for self-repair — ${bypassed.length} member(s) touch ${rule.modules.join(', ')}; kept without screening`);
    }

    // (c) the rest go through the rule; a rule that throws judges nothing, so its members are kept.
    let screened;
    try {
      screened = rule.screen({ ctx, deps, workdir, config, members: rest });
    } catch (error) {
      /* REPORT: a rule that throws is a non-answer — its members are kept, never dropped */
      progress(`admission rule ${rule.reason}: screen threw (${(error && error.message) || error}) — ${rest.length} member(s) kept`);
      screened = rest;
    }
    if (!Array.isArray(screened)) {
      progress(`admission rule ${rule.reason}: screen returned a non-list — ${rest.length} member(s) kept`);
      screened = rest;
    }

    // (d) kept + bypassed, in the caller's original order.
    kept = rejoin(kept, screened, bypassed);
  }

  return kept;
}

module.exports = { RULES, screenAdmission, ruleFor, changedPaths };
