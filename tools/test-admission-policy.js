'use strict';

// Pure, deterministic admission policy.  Filesystem locking and physical slot
// ownership live in test-slot-broker; this module deliberately has no I/O.
const BYPASS_MULTIPLIER = 2;
// A tenant with <= this many files remaining in its
// registered plan (HostSlotBroker.registerTenantPlan) precedes every other
// tenant, after the protected-head bypass guard and before dominant share --
// a named constant, never a flag.
const SMALL_TENANT_MAX_REMAINING = 32;

function dominantShare(request, allocation, limits) {
  return Math.max(
    (allocation.cpuSlots || 0) / limits.cpuSlots,
    (allocation.memoryBytes || 0) / limits.memoryBytes,
  );
}

function tenantHeads(requests, stale = () => false, eligible = () => true) {
  const heads = new Map();
  // A row whose owner is not attempting (see the broker's ATTEMPT_FRESH_MS)
  // keeps its ticket and bypass count but is never a head: nobody else can
  // claim on its behalf, so letting it lead would park every other tenant.
  // A token-blocked row likewise keeps its place but cannot hide later ready
  // work from the SAME tenant while another process holds that token.
  for (const request of requests.filter((item) => item.state === 'REQUESTED' && !stale(item) && eligible(item))) {
    const prior = heads.get(request.tenantId);
    if (!prior || request.ticket < prior.ticket) heads.set(request.tenantId, request);
  }
  return [...heads.values()];
}

// 0 for a small tenant (a registered plan with <= threshold files
// remaining), 1 otherwise -- including an unregistered/finished tenant
// (item.remaining is not a finite number), which stays in the default class.
// A background request is ALWAYS the default
// class -- it never takes small-tenant precedence, whatever its tenant's
// remaining count is, so it can never precede a foreground request on size.
function sizeClass(item, threshold = SMALL_TENANT_MAX_REMAINING) {
  if (item.background === true) return 1;
  return Number.isFinite(item.remaining) && item.remaining <= threshold ? 0 : 1;
}

// Is this row LANDING work? `role` is stamped on the row by the broker from its
// registered context (tools/test-broker-context.js#landingRoleOf). A row written before this field
// existed -- or by a session/nightly context -- carries no role and is an ordinary tenant, so the
// older selection order is exactly what such rows still get.
function isLanding(item) {
  return item.role !== null && item.role !== undefined;
}

// The ONE read of the broker-priority switch, here in the policy module both the pure
// policy and the broker (tools/test-slot-broker/init/02.js) already require. Default ON in SOURCE:
// only the literal string '0' turns the verifier-priority rule (a waiting verifier outranks every other row) and
// the idle-gating exemption for a verifier row off, restoring the previous order exactly. Never set
// from a plist or a .env -- it is read from the process environment at each call, so a test (or an
// operator) can flip it without a restart of anything but the process that reads it.
function brokerPriorityEnabled(env = process.env) {
  return !env || env.LAND_BROKER_PRIORITY !== '0';
}

// The INTERACTIVE RESERVE. A row with no landing role and not
// background is "interactive" -- an ordinary session pre-commit gate or the nightly. R slots of the
// port-less cpu ceiling C are kept for such rows, so a commit gate's first slot is admitted while a
// verifier or landing row waits (see selectRequest's admitByRole exemption). Default ON in SOURCE,
// like brokerPriorityEnabled/admissionLintFirstEnabled below: unset (or '') means max(2, floor(C/5)),
// an integer overrides it, and the literal string '0' disables. Read from the process environment at
// each call, so a test or an operator can flip it without a restart. Never set from a plist or .env.
function interactiveReserveSlots(cpuCeiling, env = process.env) {
  const raw = env && env.CTM_TEST_INTERACTIVE_RESERVE;
  if (raw === '0') return 0;
  const n = raw === undefined || raw === '' ? Math.max(2, Math.floor(cpuCeiling / 5)) : Number(raw);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, Math.max(0, cpuCeiling - 1)) : Math.max(2, Math.floor(cpuCeiling / 5));
}

// "interactive" = no landing role and not background. A queue row carries `role` (an
// explicit null for a session) and `background: true` only for a background/nightly tenant, so this
// reads the row exactly as the broker writes it (init/02.js#_claimDir).
function isInteractive(item) {
  return !item.role && item.background !== true;
}

// The admission lint of a merge-first train ALWAYS gets a slot. A lint's
// 'admission-lint' row waited behind a protected verifier/landing row and its 120 s admission clock
// expired, so the lint never ran while the verifier's full gate runs 20-60 min. Default ON in SOURCE,
// like brokerPriorityEnabled above: only the literal string '0' turns it off, restoring the verifier
// priority exactly (a waiting verifier outranks every non-verifier row, admission-lint included). Read from the process
// environment at each call, so a test (or an operator) can flip it without a restart.
function admissionLintFirstEnabled(env = process.env) {
  return !env || env.LAND_ADMISSION_LINT_FIRST !== '0';
}

// The LOCAL-ADMISSION switch for the progress wait. A requester whose own
// FAMILY already holds a granted lease -- or an INTERACTIVE requester deferred to an
// interactive reserve row while the reserve is armed -- is waiting behind its own run's
// PROGRESSING work, not host contention: that poll restarts the 120 s admission clock exactly like a
// same-tenant cap refusal, and is bounded only by the wait's own hard ceiling
// (tools/test-slot-broker/parts/03-progress-wait.js). Default ON in SOURCE, like brokerPriorityEnabled
// above: only the literal string '0' turns it off, restoring today's behaviour exactly (every such
// wait consumes the admission budget). Read from the process environment at each call, so a test or an
// operator can flip it without a restart. Never set from a plist or .env.
function growthWaitLocalEnabled(env = process.env) {
  return !env || env.CTM_TEST_GROWTH_WAIT_LOCAL !== '0';
}

// The ONE order both the policy's landing pool and its session pool use -- small
// work first, then the unchanged zero-allocation, dominant-share, last-service, ticket order.
function byServiceOrder(allocations, limits) {
  return (a, b) => {
    const bySize = sizeClass(a) - sizeClass(b);
    if (bySize) return bySize;
    const aa = allocations[a.tenantId] || {};
    const bb = allocations[b.tenantId] || {};
    const aZero = !(aa.cpuSlots || aa.memoryBytes);
    const bZero = !(bb.cpuSlots || bb.memoryBytes);
    if (aZero !== bZero) return aZero ? -1 : 1;
    const byShare = dominantShare(a, aa, limits) - dominantShare(b, bb, limits);
    if (byShare) return byShare;
    const byService = (aa.lastServiceTicket || 0) - (bb.lastServiceTicket || 0);
    if (byService) return byService;
    return a.ticket - b.ticket;
  };
}

function selectRequest({ requests, allocations, limits, fits, eligible = fits, stale, priority = brokerPriorityEnabled(), reserveState }) {
  // A background request (a warm run) is eligible only when NO
  // foreground request is waiting. "Waiting" is the broker's own liveness rule,
  // reached here through the injected `stale` predicate (see tenantHeads): a
  // stale foreground row -- its owner is not attempting -- does not block
  // background work, so an abandoned gate row cannot park the warm run.
  const isStale = stale || (() => false);
  const foregroundWaiting = requests.some((item) => item.background !== true && item.state === 'REQUESTED' && !isStale(item));
  // A LANDING row that is waiting holds the head of the line. While one does, no
  // non-landing row is admitted even if it would fit: freed capacity goes to landing first (a
  // landing request that cannot fit simply waits, exactly as it did before). The test is the same
  // liveness rule as everywhere else here, so an abandoned landing row (its owner stopped
  // attempting) cannot park every session on the host.
  const landingWaiting = requests.some((item) => item.state === 'REQUESTED' && isLanding(item) && !isStale(item));
  // A VERIFIER row outranks EVERY row on the host. While a REQUESTED, non-stale row
  // with `role === 'verifier'` exists, no row with `role !== 'verifier'` is admissible -- not a
  // session row, not a background/nightly row, and not a train/landing/admission-lint row. This only
  // ever STRENGTHENS the yield (a background row can no longer be admitted on the strength of
  // foreground rows being gone while a verifier waits), never weakens it. Among verifier rows the
  // existing order is untouched, and a stale verifier row (its owner stopped attempting) parks
  // nobody -- exactly like the landing rule above. `priority` false restores today's order.
  const verifierWaiting = priority && requests.some((item) => item.state === 'REQUESTED' && item.role === 'verifier' && !isStale(item));
  // The ONE read of the admission-lint switch, and only while the verifier priority applies --
  // `priority` false (LAND_BROKER_PRIORITY=0) restores the whole previous order, exception included.
  const lintFirst = priority && admissionLintFirstEnabled();
  // ONE wrapper feeds both the protected-head path and the candidate pool below,
  // so a protected background row cannot jump a waiting foreground request
  // either.
  const admit = (item) => (item.background === true && foregroundWaiting ? false : eligible(item));
  // The reserve is open to an interactive row while fewer than `reserve` cpu slots are
  // held by interactive leases. `reserveState` undefined (or reserve 0) leaves every rule below
  // byte-for-byte as it was, so a caller that never passes it (or disables the reserve) sees today's
  // order exactly.
  const reserveOpen = (item) => !!reserveState && reserveState.reserve > 0 && isInteractive(item) && reserveState.interactiveHeld < reserveState.reserve;
  const admitByRole = (item) => {
    // An interactive row inside the reserve is admissible FIRST -- before the verifier
    // precedence and before the landing precedence -- so a session gate takes a reserve slot the
    // cap keeps free for it, while a verifier/landing row waits. The rule bounds every non-interactive row
    // to C - R, so this exemption never takes a slot the verifier could have used.
    if (reserveOpen(item)) return admit(item);
    // The admission lint is the ONE row a waiting verifier does not outrank. With lintFirst
    // on, an 'admission-lint' row stays admissible while a verifier waits; every other non-verifier row
    // (session, nightly, train, landing) still yields to the verifier exactly as before.
    if (verifierWaiting && item.role !== 'verifier' && !(lintFirst && item.role === 'admission-lint')) return false;
    return landingWaiting && !isLanding(item) ? false : admit(item);
  };
  const fitsNow = (item) => admitByRole(item) && fits(item);
  const heads = tenantHeads(requests, isStale, admitByRole);
  // Inside the reserve, a reserve-open head is served one per pass, AHEAD of the
  // landing/role pools below -- otherwise the verifier's own landing path (below) would win and the
  // reserve could never admit a session while a verifier waits. Order: a tenant that holds no
  // allocation first (so one tenant cannot hold several reserve slots while a lease-less interactive
  // tenant waits), then the lowest ticket. `reserveState` undefined (or reserve 0) skips this block
  // entirely, so today's order is bit-for-bit.
  if (reserveState && reserveState.reserve > 0) {
    const reserved = heads.filter((item) => reserveOpen(item) && fits(item));
    if (reserved.length) {
      const alloc = allocations || {};
      const zero = (item) => ((alloc[item.tenantId] || {}).cpuSlots || 0) === 0 ? 0 : 1;
      return reserved.sort((a, b) => zero(a) - zero(b) || a.ticket - b.ticket)[0];
    }
  }
  // Rule 1: a REQUESTED landing row is selected before every row without a role,
  // whatever the protected flag or the size class says -- and the protected-head behaviour is kept
  // WITHIN the landing class, so a starved landing tenant still accumulates its turn instead of
  // being fragmented by a smaller landing vector.
  const landingHeads = heads.filter((item) => isLanding(item) && admitByRole(item));
  // With the switch on, an admission-lint head that FITS is served before every other
  // landing head -- before the protected-head bypass and before the byServiceOrder pool -- however
  // young its ticket is, so the lint never waits out its 120 s admission clock behind a verifier.
  const lintHeads = lintFirst ? landingHeads.filter((item) => item.role === 'admission-lint') : [];
  if (lintHeads.length) {
    const fittingLint = lintHeads.filter((item) => fits(item));
    if (fittingLint.length) return fittingLint.sort((a, b) => a.ticket - b.ticket)[0];
    // A lint head that does not fit YET is still selected, so freed capacity
    // accumulates for it exactly as it does for a protected head (below). Dropping it instead let every
    // other landing row take each freed slot, and the lint's 120 s admission clock ran out before it
    // was ever selected. The wait it imposes is bounded by one lint run.
    return lintHeads.sort((a, b) => a.ticket - b.ticket)[0];
  }
  const restHeads = lintHeads.length ? landingHeads.filter((item) => item.role !== 'admission-lint') : landingHeads;
  const landingProtected = restHeads.filter((item) => item.protected);
  if (landingProtected.length) return landingProtected.sort((a, b) => a.ticket - b.ticket)[0];
  const landingCandidates = restHeads.filter((item) => fits(item));
  if (landingCandidates.length) return landingCandidates.sort(byServiceOrder(allocations, limits))[0];
  // A protected, token-eligible large request deliberately remains selected
  // while free CPU/RAM accumulates. This is the bounded-utilisation cost that
  // prevents an endless stream of smaller vectors fragmenting its turn. The
  // bypass guard runs BEFORE the size class: a large tenant bypassed
  // bypassAllowance times is still selected unconditionally regardless of a
  // small tenant also waiting.
  // A NON-fitting admission-lint head is removed from the generic paths too, so it cannot
  // block by becoming a protected head or a candidate. With no lint head (or the switch off) `rolePool`
  // IS `heads` and every line below is byte-for-byte today's.
  const rolePool = lintHeads.length ? restHeads : heads;
  const protectedHeads = rolePool.filter((item) => item.protected && admitByRole(item));
  if (protectedHeads.length) return protectedHeads.sort((a, b) => a.ticket - b.ticket)[0];
  const candidates = rolePool.filter(fitsNow);
  if (!candidates.length) return null;
  const pool = candidates;
  return pool.sort(byServiceOrder(allocations, limits))[0];
}

function recordGrant({ requests, granted, eligible }) {
  for (const request of requests) {
    if (request.state !== 'REQUESTED' || request.tenantId === granted.tenantId || !eligible(request)) continue;
    // The rule chosen here is "do not count bypasses on
    // background requests". Bypasses exist to keep a WAITING tenant from being
    // starved; a background request is deliberately not in that competition --
    // it yields by design -- so it never accrues a bypass and therefore can
    // never turn `protected` while it is ineligible.
    if (request.background === true) continue;
    request.bypasses = (request.bypasses || 0) + 1;
    if (request.bypasses >= request.bypassAllowance) request.protected = true;
  }
}

function bypassAllowance(otherDemandingTenants) {
  return BYPASS_MULTIPLIER * Math.max(1, otherDemandingTenants);
}

module.exports = { BYPASS_MULTIPLIER, SMALL_TENANT_MAX_REMAINING, bypassAllowance, dominantShare, tenantHeads, selectRequest, recordGrant, sizeClass, isLanding, byServiceOrder, brokerPriorityEnabled, admissionLintFirstEnabled, interactiveReserveSlots, isInteractive, growthWaitLocalEnabled };
