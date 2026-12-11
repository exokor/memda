'use strict';

// The MEMBER
// half of the population read-through — the read a MEMBER answers from its OWN co-located Memda
// brain, and the FAN-OUT a LOCAL caller may ask for. It is a MOVE out of lib/population-readthrough.js
// (which keeps the home half: caller classification, wire validation, the pinned target and the two
// serving/forwarding paths) because that file reached its size cap.
//
// NOTHING HERE IS RE-DERIVED. Every definition this code needs from that module arrives as
// `ctx.<name>` — the live FUNCTION (or the frozen constant), never a copy of state — so a later
// `configure({...})` still wins, the caller identity stays the one the readthrough proved, and this
// module mints no identity, reads no roster and never requires lib/population-readthrough.js (so the
// two can never form a require cycle).

/* ----------------------------------------------------------------------------------------------
 * The MEMBER read and the fan-out — moved here out of
 * lib/population-readthrough.js, which keeps only a one-line pointer to this module.
 * -------------------------------------------------------------------------------------------- */

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// The two EXTRA envelope fields a `scope:'members'` request may carry. lib/population-readthrough.js
// composes its fan-out envelope from this ONE definition, so `scope`/`deadlineMs` can never ride into
// a read that does not fan out.
const FANOUT_EXTRA_FIELDS = Object.freeze(['scope', 'deadlineMs']);

// The FAN-OUT the
// local caller may ask for. `scope:'members'` asks EVERY other enabled member of the pool in parallel,
// each answering from its OWN co-located Memda brain; the merge itself is Memda's job, so a
// member's answer is returned as it came. The vocabulary is deliberately the read operations the merge
// understands — never a write, never a generic tool and never a second fan-out (a member read that
// named a fan-out is refused, so no read can chain).
//
// `lane_outcomes.list` joins the list.
// It is NOT one of the four ROW-MERGED operations (`packages/agent/lib/population-fanout.js`'s frozen
// FANOUT_OPERATIONS and its row extractors stay untouched — that list is pinned by
// tests-integration/mcp-usage-member-outcomes.test.js and has no merge rule for a ledger row); it rides
// the SAME per-leg envelope and is read as each member's `result.rows`. Its rows come from THIS CTM's
// own core database, not a co-located brain, so it is served by `ctx.serveLedgerRead` below.
const LEDGER_OP = 'lane_outcomes.list';
// The
// routing-EVIDENCE read joins the ledger. Its three tables (`routing_studies` / `routing_item_labels` /
// `routing_measurements`) hold CTM's OWN core data exactly as `program_lane_outcomes` does, so it
// rides the same `scope:'members'` per-leg envelope, is admitted by the same operation set and is
// served from the same kind of handle — never dialled to a co-located Memda brain, which holds no
// routing table at all. The two CTM-served reads share ONE set, so a third can never be admitted by
// one half of the envelope and refused by the other.
const MEASUREMENTS_OP = 'routing_measurements.list';
const CORE_READ_OPERATIONS = Object.freeze([LEDGER_OP, MEASUREMENTS_OP]);
const CORE_READ_OPERATION_SET = new Set(CORE_READ_OPERATIONS);
const FANOUT_OPERATIONS = Object.freeze(['memory.search', 'agent_memory.recall', 'context.knowledge', 'context.entities', LEDGER_OP, MEASUREMENTS_OP]);
const FANOUT_OPERATION_SET = new Set(FANOUT_OPERATIONS);
// One member leg's deadline, INSIDE the Memda client's own whole-request budget (15000 ms). A
// downstream deadline must always be shorter than its upstream one, so the caller always gets an
// answer with the gaps named instead of a request that outlives its reader. `body.deadlineMs` may
// only LOWER it (integer 1..MEMBER_READ_DEADLINE_MS).
const MEMBER_READ_DEADLINE_MS = 8000;
// Low-connectivity mode: a leg whose
// caller named no deadline follows the member's measured RTO (4 RTO); MEMBER_READ_DEADLINE_MS stays the
// floor. The ceiling is 14 000 ms, NOT the table's 30 000: the rule above requires every leg to end inside
// the Memda client's own 15 000 ms whole-request budget, or the caller gets no answer at all.
const MEMBER_READ_BUDGET = Object.freeze({ rtts: 4, ceilingMs: 14_000 });
// Per-leg `payload.limit` ceiling: a fan-out multiplies one read by the number of members, and every
// leg's answer must fit the link's 1 MiB result cap, so one member can never be asked for an unbounded
// page.
const MEMBER_LEG_LIMIT_MAX = 50;
// The CTM-SERVED reads' own per-leg ceiling. A lane-outcome row is small (a fixed,
// flat projection of one lane), so a box's page — the caller asks for up to `LEDGER_LIMIT_MAX` — is
// bounded here at a page that still fits the link's 1 MiB result cap, well above any real box's whole
// ledger; the routing-evidence page is bounded by the same number.
const LEDGER_LEG_LIMIT_MAX = 1000;
/** The per-leg `payload.limit` ceiling for one operation — a CTM-served page is larger than a search page. */
function memberLegLimitMax(operation) {
  return CORE_READ_OPERATION_SET.has(operation) ? LEDGER_LEG_LIMIT_MAX : MEMBER_LEG_LIMIT_MAX;
}

/* ----------------------------------------------------------------------------------------------
 * The FAN-OUT helpers. Pure — they read only module constants and their own
 * arguments, never a readthrough instance's dependency object, so a test can pin each rule on its own.
 * -------------------------------------------------------------------------------------------- */

/** The marker a leg that ran past its deadline resolves to. Module-private identity, never on the wire. */
const LATE_LEG = Object.freeze({ late: true });

/**
 * The per-leg deadline `body.deadlineMs` names — or `null` for a malformed one (the caller then gets
 * a named refusal, never a silently substituted budget). It can only ever LOWER
 * `MEMBER_READ_DEADLINE_MS`: an upstream deadline must outlive its downstream ones.
 */
function fanoutDeadlineMs(body) {
  const raw = isPlainObject(body) ? body.deadlineMs : undefined;
  if (raw === undefined || raw === null) return MEMBER_READ_DEADLINE_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MEMBER_READ_DEADLINE_MS) return null;
  return value;
}

/**
 * The payload ONE member leg carries: the caller's own payload with `limit` CAPPED (never raised) at
 * that operation's own ceiling (`memberLegLimitMax`). A fan-out asks every member at once and every
 * answer must fit the link's 1 MiB result cap, so a caller cannot turn one read into an unbounded page
 * per member.
 */
function memberLegPayload(operation, payload) {
  const copy = { ...(isPlainObject(payload) ? payload : {}) };
  const raw = Number(copy.limit);
  if (Number.isFinite(raw) && raw > memberLegLimitMax(operation)) copy.limit = memberLegLimitMax(operation);
  return copy;
}

/**
 * ONE member's entry in the fan-out answer, read off the link verdict the leg resolved with. The
 * verdict's SHAPE decides: a verdict-level refusal keeps its own named code, a member answer that is
 * itself a refusal keeps the member's code (never an empty success), and an answer only counts as
 * `ok:true` when the MEMBER said so. Nothing here fails: an unreadable verdict is a named refusal.
 *
 * A refused leg ALSO carries a
 * bounded `message` — the member's own `error.message` (e.g. a hub-bridge validator's
 * "… is not a bridge frame field") — so the refuse reason can be named instead of only its code. It is
 * a short, truncated copy of the member's own text (never a payload echo): at most 160 characters,
 * and empty when the verdict carried no message.
 *
 * `readHomePosition` is the home half's OWN position reader (passed in, so the one id shape and the
 * one position rule stay defined once, in lib/population-readthrough.js).
 */
const MEMBER_ERROR_MESSAGE_MAX = 160;
function boundedErrorMessage(error) {
  if (!isPlainObject(error) || typeof error.message !== 'string' || !error.message) return '';
  return error.message.length > MEMBER_ERROR_MESSAGE_MAX
    ? error.message.slice(0, MEMBER_ERROR_MESSAGE_MAX)
    : error.message;
}

function memberLegVerdict(member, verdict, ms, readHomePosition) {
  const base = { instanceId: member.instanceId, name: member.name, ok: false, ms };
  if (!isPlainObject(verdict)) return { ...base, code: 'population_read_failed' };
  if (verdict.ok !== true) {
    const error = isPlainObject(verdict.error) ? verdict.error : null;
    const code = error && typeof error.code === 'string' && error.code ? error.code : '';
    return { ...base, code: code || 'population_read_failed', message: boundedErrorMessage(error) };
  }
  const body = verdict.result;
  if (!isPlainObject(body)) return { ...base, code: 'population_read_failed' };
  if (body.ok === true) {
    return {
      instanceId: member.instanceId,
      name: member.name,
      ok: true,
      result: body.result === undefined ? null : body.result,
      // The member's own `home_position` (its own brain's position), validated exactly as the home's is.
      position: readHomePosition(body),
      ms,
    };
  }
  return { ...base, code: typeof body.code === 'string' && body.code ? body.code : 'population_read_failed' };
}

/**
 * The members array, assembled in REGISTRY ORDER with a running size guard: once the
 * cumulative JSON of the member results would pass `maxBytes - 64 KiB`, every REMAINING ok leg is
 * reported as a named too-large refusal instead of being published — the answer stays a bounded,
 * honest one, and a failed leg is never re-labelled. `maxBytes` is the home half's own response cap
 * (`RESPONSE_MAX_BYTES`), passed in rather than read here.
 */
function assembleMemberAnswers(legs, maxBytes) {
  const budget = maxBytes - 64 * 1024;
  let used = 0;
  const out = [];
  for (const leg of legs) {
    if (leg.ok !== true) {
      out.push(leg);
      continue;
    }
    let size = Infinity;
    try {
      size = Buffer.byteLength(JSON.stringify(leg.result), 'utf8');
    } catch {
      size = Infinity; // expected: an answer that cannot be serialised is published as the named refusal below
    }
    if (used + size > budget) {
      out.push({ instanceId: leg.instanceId, name: leg.name, ok: false, code: 'population_read_response_too_large', ms: leg.ms });
      continue;
    }
    used += size;
    out.push(leg);
  }
  return out;
}

/**
 * ONE leg built from the home half's OWN ledger answer (`ctx.serveLedgerRead`, shaped
 * `{status, body:{ok, operation, result}}`). A refusal keeps its named code (never an empty success),
 * exactly as a peer leg does; an ok leg carries the answer's `result` verbatim. Pure.
 */
function ledgerSelfLeg(answer, member, ms) {
  const base = { instanceId: member.instanceId, name: member.name, ok: false, ms };
  const body = isPlainObject(answer) ? answer.body : null;
  if (!isPlainObject(body) || body.ok !== true) {
    return { ...base, code: (body && typeof body.code === 'string' && body.code) || 'population_read_failed' };
  }
  return { instanceId: member.instanceId, name: member.name, ok: true, result: body.result === undefined ? null : body.result, ms };
}

/**
 * Serve the routing EVIDENCE — the
 * studies, their item labels and their measurements (the three routing tables) — from THIS machine's own
 * core database, exactly as `ctx.serveLedgerRead` serves the lane ledger. Read-only and bounded; a
 * handle WITHOUT the routing tables answers empty lists, so a box that has measured nothing is an
 * ordinary empty page, never a refusal. It sits here rather than beside the ledger's own server because
 * the home half (lib/population-readthrough.js) is at its size cap and hands this module its seams —
 * `ctx.routingDb` is the core handle that owns the routing tables.
 *
 * The rows travel AS THE STORE HOLDS THEM (`findings_json` stays JSON text, a candidate's model and
 * route stay opaque strings), and the ROW SHAPE `computeRule` reads is built by the module that
 * computes, so the two can never disagree about what a measurement means. `limit`/`truncated` let a
 * caller tell a complete page from a PREFIX: a rule folded from a silently truncated sample is worse
 * than no rule, so the page is announced rather than guessed at.
 */
async function serveMeasurementsRead(ctx, validated) {
  const db = typeof ctx.routingDb === 'function' ? ctx.routingDb() : null;
  if (!db || typeof db.prepare !== 'function') {
    return ctx.refuse('population_read_home_unavailable', { cause: 'measurements_unavailable' });
  }
  const payload = isPlainObject(validated.payload) ? validated.payload : {};
  const axes = {};
  for (const [field, key] of [['role', 'role'], ['job', 'job'], ['condition_key', 'conditionKey']]) {
    if (typeof payload[field] === 'string' && payload[field]) axes[key] = payload[field];
  }
  const limit = Number.isInteger(payload.limit) && payload.limit >= 1 ? payload.limit : 0;
  let studies = [];
  let labels = [];
  let measurements = [];
  let truncated = false;
  try {
    const store = require('../bin/lib/routing-evidence/store');
    studies = store.listStudies(db);
    measurements = store.listMeasurements(db, axes);
    if (limit > 0 && measurements.length > limit) {
      measurements = measurements.slice(0, limit);
      truncated = true;
    }
    // Labels are per STUDY (their key is (study_id, item_id)), so the studies this page carries decide
    // the label set. The fold merges them with its own `screenItems` verdicts.
    labels = studies.flatMap((study) => store.listLabels(db, study.id));
  } catch {
    // expected: a torn or unreadable handle is a NAMED refusal — never an empty page a fold would read
    // as "this box has measured nothing"
    return ctx.refuse('population_read_failed', { cause: 'measurements_read_failed' });
  }
  return ctx.ok({
    operation: validated.operation,
    result: { studies, labels, measurements, limit: limit || null, truncated },
    // This answer is THIS machine's own core database, and it says so.
    servedBy: 'member',
    instanceId: ctx.selfInstanceId(),
  });
}

/**
 * The serving body for one CTM-SERVED read — the lane ledger's (the home half's own
 * `ctx.serveLedgerRead`) or the routing evidence's (this module's `serveMeasurementsRead`). `null` when
 * the half that owns the op was never wired, so the caller refuses BY NAME instead of answering from
 * the wrong store.
 */
function coreReadServer(ctx, operation) {
  if (operation === LEDGER_OP) return typeof ctx.serveLedgerRead === 'function' ? ctx.serveLedgerRead : null;
  if (operation === MEASUREMENTS_OP) return (validated) => serveMeasurementsRead(ctx, validated);
  return null;
}

/**
 * Serve from the CO-LOCATED Memda. The inner body is EXACTLY `{v, operation, payload}`: no digest,
 * no target, no token and no identity travels inward — CTM already authenticated the caller and
 * pinned the target, and Memda's own loopback handler repeats its own token check.
 *
 * The serving body itself is factored out here, because a MEMBER read serves
 * the very same way. It runs NO authority check (no primary role, no `memory-home` assignee), never
 * forwards and never reads through: the caller it answers (`servedBy:'member'`, `instanceId:<self>`)
 * is the member serving its OWN brain.
 *
 * `ctx` is the home half's own live seams (the live functions and frozen constants, never copies of
 * state), so the identity it mints and the transport it dials are always the instance it was built for.
 */
function createServeOwnBrain(ctx) {
  return async function serveOwnBrain(validated, options = {}) {
    const memda = ctx.memdaClient();
    if (!memda || typeof memda.requestJson !== 'function') return ctx.refuse('population_read_transport_unavailable');
    const held = ctx.deadlineSignal(ctx.READ_DEADLINE_MS);
    const combined = ctx.combineSignals([options.signal, held.signal]);
    let result = null;
    try {
      result = await memda.requestJson(ctx.MEMDA_READ_PATH, {
        method: 'POST',
        body: { v: ctx.WIRE_VERSION, operation: validated.operation, payload: validated.payload },
        maxResponseBytes: ctx.RESPONSE_MAX_BYTES,
        ...(combined ? { signal: combined } : {}),
      });
    } catch (err) {
      return ctx.refuse(ctx.mapTransportCode(err, options.signal, held));
    } finally {
      held.dispose();
    }
    const json = result && result.json ? result.json : null;
    // The co-located home's own HTTP status, carried onto every refusal below so the box can
    // tell where the refusal came from (an unreadable body, a named home refusal, a wrong operation).
    const upstreamStatus = result && Number.isInteger(result.status) ? result.status : undefined;
    if (!ctx.isPlainObject(json)) {
      return ctx.refuse(
        Number(result && result.status) === 413 ? 'population_read_response_too_large' : 'population_read_failed',
        { cause: 'home_non_json', upstreamStatus },
      );
    }
    if (json.ok !== true) {
      // A NAMED refusal from the home is passed through verbatim — never an empty success.
      const named = typeof json.code === 'string' && json.code ? json.code : '';
      return ctx.refuse(named || 'population_read_failed', {
        cause: named ? 'home_refused' : 'home_refused_unnamed',
        upstreamStatus,
      });
    }
    // The inner hop is `{v, operation, payload}` only, so the home has no digest to echo; it MAY echo
    // the operation, and one that names a DIFFERENT operation is a contract violation, never our
    // result. A home that omits it is tolerated (that is the inner contract's own shape).
    if (typeof json.operation === 'string' && json.operation && json.operation !== validated.operation) {
      return ctx.refuse('population_read_failed', { cause: 'home_operation_mismatch' });
    }
    return ctx.ok({
      operation: validated.operation,
      result: json.result === undefined ? null : json.result,
      // The answer is THIS machine's own brain, and it says so. Nothing here claims to be a home.
      servedBy: 'member',
      instanceId: ctx.selfInstanceId(),
      // The co-located Memda's own `home_position` is carried through unchanged (and
      // validated) so the box can record `home_position_last_seen` — the inner hop echoes no digest,
      // but its position is the home's own.
      home_position: ctx.readHomePosition(json),
    });
  };
}

/**
 * The scoped member-read factory: `ctx` is the home half's own seams, so this module closes over the
 * LIVE instance it was built for — never a copy of its state and never a second instance.
 */
function createMemberRead(ctx) {
  /** ONE member leg, raced against ITS OWN deadline. A leg that runs past it is named, never awaited. */
  async function runMemberLeg(member, envelope, deadlineMs) {
    const startedAt = ctx.nowMs();
    const callMember = ctx.callMember;
    let timer = null;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve(LATE_LEG), Math.max(1, Math.floor(deadlineMs)));
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    // The leg's own promise NEVER rejects: a transport fault is a named refusal, never an unhandled
    // rejection from a fan-out the caller already stopped waiting for.
    const leg = Promise.resolve()
      .then(() => callMember(ctx.MEMBER_READ_OP, envelope, member.instanceId, deadlineMs))
      .then((verdict) => ({ verdict }), () => ({ failed: true }));
    const settled = await Promise.race([leg, late]);
    try {
      clearTimeout(timer);
    } catch {
      /* expected: nothing to clear */
    }
    const ms = Math.max(0, Math.round(ctx.nowMs() - startedAt));
    if (settled === LATE_LEG) {
      // The timer that cut this leg IS its deadline, so a leg named `member_deadline` took AT LEAST
      // that long: never report less. A libuv timer may fire ~1 ms early against the wall clock
      // (`loop->time` is cached per loop iteration, and both `Date.now()` and a monotonic reader
      // round), which otherwise let a nominal 200 ms cut report 199 ms and contradict its own `code`.
      return { instanceId: member.instanceId, name: member.name, ok: false, code: 'member_deadline', ms: Math.max(ms, Math.floor(deadlineMs)) };
    }
    if (!settled || settled.failed === true) {
      return { instanceId: member.instanceId, name: member.name, ok: false, code: 'population_read_failed', ms };
    }
    return memberLegVerdict(member, settled.verdict, ms, ctx.readHomePosition);
  }

  /**
   * A MEMBER read. A peer — a fan-out leg, delivered over the link or the relay — asks THIS
   * machine for one operation served from its OWN co-located Memda brain. There is NO assignment
   * check, no pinned digest, no target and no primary/home requirement: the member answers for itself,
   * and it NEVER forwards (a member that forwarded would make a read chain across the pool).
   */
  async function handleMemberRead(req, body, options = {}) {
    const caller = ctx.classifyCaller(req);
    if (!caller.ok) return caller;
    if (caller.kind !== 'peer') return ctx.refuse('population_read_peer_required');
    const validated = ctx.validateRequest(body);
    if (!validated.ok) return validated;
    // Only the merged read operations may travel this way: a member read can never name a write, a
    // generic tool, a brain/api read or a second fan-out.
    if (!FANOUT_OPERATION_SET.has(validated.operation)) {
      return ctx.refuse('population_read_operation_not_allowed', { operation: validated.operation });
    }
    const signal = options.signal || null;
    const key = `member\u0000${caller.sourceId}\u0000${validated.operation}\u0000${ctx.payloadHash(validated.payload)}`;
    // A CTM-SERVED op is read from THIS machine's own core database — the ledger
    // by the home half's `serveLedgerRead`, the routing evidence by this module's own reader — never
    // from the co-located Memda brain, which holds neither store. A half that did not wire its op
    // refuses by name rather than answering from the wrong store.
    if (CORE_READ_OPERATION_SET.has(validated.operation)) {
      const serve = coreReadServer(ctx, validated.operation);
      if (typeof serve !== 'function') return ctx.refuse('population_read_home_unavailable');
      // `call(ctx, ...)`: the home half's own server is reached exactly as it was before the op set
      // grew, so a seam that reads `this` keeps working.
      return ctx.runBounded(caller.sourceId, key, () => serve.call(ctx, validated, { signal }));
    }
    return ctx.runBounded(caller.sourceId, key, () => ctx.serveOwnBrain(validated, { signal }));
  }

  /**
   * The FAN-OUT. ONLY a caller proven to be on THIS machine may ask for `scope:'members'` —
   * a peer is refused by name, so no read can chain from one member to the next. Every other ENABLED
   * pool member in this box's own registry (minus this machine) is asked IN PARALLEL, each bounded by
   * its own deadline, and the answer is returned in registry order for Memda to merge.
   *
   * The leg list is the
   * INBOUND admission predicate (`ctx.isFanoutMember`, lib/population-readthrough.js
   * `knownEnabledPoolSource`: the id shape, `pool.isMember`, and an enabled row), not "every enabled
   * registry row". This box's registry also carries REACH-ONLY rows (lib/machine-registry-reach.js
   * `appendLinkOnlyMachines` — a peer that reached us, or a stale fixture link) and rows for another
   * pool; dialling one answers `machine_unknown` on the peer and burns a leg of every fan-out. A
   * predicate the caller did not wire is `false` (never "admit"), so an unwired fan-out asks nobody
   * rather than asking everyone.
   */
  async function handleMemberFanout(req, body, options = {}) {
    const caller = ctx.classifyCaller(req);
    if (!caller.ok) return caller;
    if (caller.kind !== 'local') return ctx.refuse('population_read_fanout_local_only');
    const validated = ctx.validateRequest(body, { fanout: true });
    if (!validated.ok) return validated;
    if (!FANOUT_OPERATION_SET.has(validated.operation)) {
      return ctx.refuse('population_read_operation_not_allowed', { operation: validated.operation });
    }
    const deadlineMs = fanoutDeadlineMs(body);
    if (deadlineMs === null) return ctx.refuse('population_read_request_invalid', { field: 'deadlineMs' });
    const self = ctx.selfInstanceId();
    // The INBOUND predicate is the OUTBOUND one too — a reach-only row (no pool row, or a row
    // this box's pool does not hold) is never a fan-out leg. `ctx.isFanoutMember` is resolved per
    // call, so a later `configure({...})` still wins.
    const isFanoutMember = typeof ctx.isFanoutMember === 'function' ? ctx.isFanoutMember : () => false;
    // The SAME predicate the home
    // read already refuses to dial with (`rowProbedDialable`: a row is dialable iff its `health` is
    // missing/empty or exactly `'reachable'`). A member the registry records as not reachable is
    // answered AT ONCE from that row, never dialled, so a known-dead member no longer holds a leg
    // until the deadline. The predicate is resolved PER CALL, so a later `configure({...})` wins; an
    // unwired one (tests, older wiring) treats every member as dialable — today's behaviour.
    const isDialable = typeof ctx.isDialable === 'function' ? ctx.isDialable : () => true;
    const members = ctx.machineRows()
      .filter((row) => isPlainObject(row) && Number(row.enabled ?? 1) !== 0)
      // The raw row rides the member object so the dialability predicate can see its `health`.
      .map((row) => ({ instanceId: String(row.instanceId || ''), name: String(row.displayName || row.instanceId || ''), row }))
      // A row with no usable id is unroutable, and this machine is never asked for its own brain.
      .filter((member) => ctx.ID_RE.test(member.instanceId) && member.instanceId !== self)
      .filter((member) => isFanoutMember(member.instanceId) === true);
    // A CTM-SERVED leg carries the same `scope:'members'` its fan-out envelope
    // does — the ops are fan-out-only, so the peer's own validateRequest (which requires that scope for
    // them, and whose home path has no handler for either) admits the leg. No OTHER op's leg grows it.
    const envelope = { v: ctx.WIRE_VERSION, operation: validated.operation, payload: memberLegPayload(validated.operation, validated.payload) };
    if (CORE_READ_OPERATION_SET.has(validated.operation)) envelope.scope = 'members';
    // An explicit `body.deadlineMs` is the caller's and wins; otherwise each leg gets its member's budget.
    const explicitDeadline = isPlainObject(body) && body.deadlineMs !== undefined && body.deadlineMs !== null;
    const legDeadlineMs = (member) => (explicitDeadline
      ? deadlineMs
      : require('./link-quality-wiring').linkBudgetMs(member.instanceId, deadlineMs, MEMBER_READ_BUDGET));
    // A known-dead member produces its leg WITHOUT a dial — `ms: 0`, named
    // `member_unreachable` — in the SAME position it would have had, so `assembleMemberAnswers` and
    // the coverage gap still name it. Every other member is dialled exactly as before.
    const legs = await Promise.all(members.map((member) => (
      isDialable(member.row)
        ? runMemberLeg(member, envelope, legDeadlineMs(member))
        : Promise.resolve({ instanceId: member.instanceId, name: member.name, ok: false, code: 'member_unreachable', ms: 0 })
    )));
    // THIS machine is a member of its own CTM-SERVED fan-out. Every other op
    // answers from the caller's co-located brain (which the loopback read already serves, so self is
    // excluded); the ledger and the routing evidence live in this CTM's own database, so their rows
    // would otherwise be missing from a fan-out the home job asks for. This leg is assembled FIRST,
    // from the same wiring a peer gets — and only when the owning half wired its server.
    if (CORE_READ_OPERATION_SET.has(validated.operation)) {
      const serve = coreReadServer(ctx, validated.operation);
      if (typeof serve === 'function') {
        const startedAt = ctx.nowMs();
        const answer = await serve.call(ctx, validated, { signal: options.signal });
        const ms = Math.max(0, Math.round(ctx.nowMs() - startedAt));
        legs.unshift(ledgerSelfLeg(answer, { instanceId: self, name: self }, ms));
      }
    }
    return ctx.ok({ operation: validated.operation, scope: 'members', members: assembleMemberAnswers(legs, ctx.RESPONSE_MAX_BYTES) });
  }

  return { handleMemberRead, handleMemberFanout };
}

module.exports = {
  // The fan-out's closed operation set, its two extra envelope fields, its per-leg deadline and its
  // per-leg row ceiling — re-exported by lib/population-readthrough.js, which keeps exporting the
  // names it always did.
  FANOUT_OPERATIONS,
  FANOUT_EXTRA_FIELDS,
  MEMBER_READ_DEADLINE_MS,
  MEMBER_LEG_LIMIT_MAX,
  LEDGER_OP,
  // The second CTM-served read, and the ONE set that admits both.
  MEASUREMENTS_OP,
  CORE_READ_OPERATIONS,
  LEDGER_LEG_LIMIT_MAX,
  // The serving body both halves use: bound here to the home half's own seams.
  createServeOwnBrain,
  createMemberRead,
};
