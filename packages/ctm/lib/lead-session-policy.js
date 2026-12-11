'use strict';

// claude-token-burn: ONE pure module for the spawn-time env and argv every CTM-spawned CLAUDE
// LEAD / program LANE gets:
//
//   CLAUDE_CODE_AUTO_COMPACT_WINDOW     program TL lane: 400000 (arm A); every other lead: 400000
//                                       (re-tuned — see below)
//   CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS  every lead: 600000 (above memda_worker_wait's 540000
//                                       maximum plus the 5000 proxy grace, so a long wait stays in turn)
//   codex `-c model_auto_compact_token_limit=<n>`  EVERY interactive codex session: owner tab, staff and
//                                       program lane (for the lane; the
//                                       rule extends it to all of them, and to both lane arms — see
//                                       `codexCompactArgs`). A worker
//                                       keeps lib/worker-context-policy.js's own 244,800.
//
// Spawn side, later amended: a new
// lane was deterministically assigned arm A (CTM_PROGRAM_LANE_COMPACT_WINDOW, 400000) or arm B
// (CTM_PROGRAM_LANE_COMPACT_WINDOW_B, 250000) from sha256(ticket_id)'s last hex digit parity — see
// `laneArm`. Arm B is retired by default: the A/B test settled (it never produced a clean
// verdict) and the configured value is 400000 for every lead, yet arm B was still being handed out —
// arm-B `membership` rows kept appearing, the newest after the change landed, and
// arm-B lanes are the ones that compact at ~216 k. So arm B is now assigned ONLY when
// CTM_PROGRAM_LANE_COMPACT_WINDOW_B is a literal positive integer (setting it, e.g. 250000, restarts
// the experiment); unset/empty/'0'/non-numeric leaves every lane on arm A's
// LANE_COMPACT_WINDOW_DEFAULT (400000). `armOfTicket` and the census `--arms` readers are untouched,
// and a lane already running under arm B is still handled by the existing drift relaunch (below),
// which is deliberately NOT changed here. The ticket id rides the in-memory lane marker
// (`markProgramLaneSpawn(id, { ticketId })`), so nothing is persisted and a restored lane falls back to
// the arm-A value exactly as it falls back to the lane window today. This module adds the
// program-membership fallback `setProgramLaneResolver` for exactly that restored case — see below.
//
// Measured the two burn sources this addresses: a 1M-context lead compacts only near 967k, so most
// calls re-read 300k-970k tokens, and Claude Code moves a still-running MCP call to the background
// after 120 s, costing an extra acknowledgement call plus a separate re-wake.
//
// Scope: a LEAD only. A delegated worker runs a strict empty MCP config and keeps its own compaction
// policy in lib/worker-context-policy.js (deliberately NOT modified here). The values reach the child
// through the spawn env of THIS launch alone: they are never written into a stored session env,
// `session.args` or `startup_tasks`, so a later restore re-resolves the policy from the flag/env state
// of that moment.
//
// The CTM flags below are read through `envSource(env)[NAME]` rather than a raw `process.env.<NAME>`
// member expression on purpose: the flag-read / feature-registry ratchets treat a new raw read as a new
// unregistered flag surface, and this module deliberately owns no new registered flag.
//
// Pure except for three module-level records (the warn ledger, the bounded lane marker and the
// bounded applied-policy index): no I/O, no DB, no require-time env read. `crypto` is used for the
// arm hash only (a pure digest).

const crypto = require('crypto');

const LANE_COMPACT_WINDOW_FLAG = 'CTM_PROGRAM_LANE_COMPACT_WINDOW'; // default 400000 (arm A)
// Arm B, retired by default: this flag now arms the split ONLY when it is a literal
// positive integer (see `laneArm`); unset/''/'0'/non-numeric gives every lane arm A's 400000.
const LANE_COMPACT_WINDOW_B_FLAG = 'CTM_PROGRAM_LANE_COMPACT_WINDOW_B'; // 250000, only when set
const LEAD_COMPACT_WINDOW_FLAG = 'CTM_LEAD_COMPACT_WINDOW'; // default 400000
const MCP_AUTO_BACKGROUND_FLAG = 'CTM_LEAD_MCP_AUTO_BACKGROUND_MS'; // default 600000
// Design rule: the ONE cap every
// INTERACTIVE Codex session gets — owner tab, sa/EM and TL lane, both lane arms. A delegated worker is
// EXCLUDED: it keeps its own 244,800 catalog policy (lib/worker-context-policy.js), untouched here.
const CODEX_COMPACT_LIMIT_FLAG = 'CTM_CODEX_COMPACT_LIMIT'; // default 250000
// The unattended policy-drift relaunch switch. The
// rule is to close, relaunch and resume, so the pass is ON in source and only the
// literal '0' turns it off (with it off the pass still DETECTS and records drift, and parks nothing).
const POLICY_DRIFT_RELAUNCH_FLAG = 'CTM_POLICY_DRIFT_RELAUNCH';

// Defaults. 400000 is the replay-favoured lane value; the same 400000 is the owner-tab/EM lead
// window — 600k still let a lead's calls re-read most of a 1M context.
const LANE_COMPACT_WINDOW_DEFAULT = 400000;
const LEAD_COMPACT_WINDOW_DEFAULT = 400000;
// Arm B: the tighter window the split measures against arm A (-27% to -31% below 300k,
// with the post-compaction re-read cost unmeasured — which is exactly what the split was for). The split is
// retired by default, so this is the value the B flag must be set to (a positive integer) to
// restart the experiment — it is no longer reached from an unset flag (see `laneArm`).
const LANE_COMPACT_WINDOW_B_DEFAULT = 250000;
// Default: > 540000 (the memda_worker_wait maximum) + 5000 (proxy grace).
const MCP_AUTO_BACKGROUND_DEFAULT = 600000;
// Design rule: Codex prices every token about 2x once inclusive input +
// cache_read passes 272,000 (packages/agent/data/model-facts.seed.json's long-context tier, reproduced exactly
// by the usage ledger — lib/usage-tariff.js:377-393), a large share of Codex calls ran above it, and
// with no limit Codex compacts on its own only near 450k. 250,000 keeps every call inside the
// short-context tier with headroom.
const CODEX_COMPACT_LIMIT_DEFAULT = 250000;
// codex-rs clamps a configured limit to 90% of the window and a configured value can only LOWER the
// native 244,800 (lib/worker-context-policy.js:80-84), so the band this module accepts is
// [20000, 1000000]: the same 20k floor the worker knob uses, and the 1M context ceiling. The flag's
// own parse rule applies unchanged: unset/invalid -> the default, the literal '0' -> no `-c` pair at all.
const CODEX_COMPACT_LIMIT_MIN = 20000;
const CODEX_COMPACT_LIMIT_MAX = 1000000;
/** The codex-cli config key the cap rides (the pinned 0.169.0 key name). */
const CODEX_COMPACT_KEY = 'model_auto_compact_token_limit';

// Claude Code's accepted auto-compact window is 100000..1000000; the auto-background threshold is
// bounded below by Claude Code's own 120000 default and above by one hour.
const COMPACT_WINDOW_MIN = 100000;
const COMPACT_WINDOW_MAX = 1000000;
const MCP_AUTO_BACKGROUND_MIN = 120000;
const MCP_AUTO_BACKGROUND_MAX = 3600000;

// The lane marker is bounded. A restored lane has no marker, so it gets the 400000 lead value --
// accepted for this milestone (the marker is not persisted).
//
// The marker alone was the P0 bug — lanes spawned after this policy shipped
// got the (then 600000, now 400000) lead window, because a CTM restart, a restore, a revival or a
// resume of an existing lane leaves the in-process Map empty and a lane then looks exactly like an
// owner tab. The fix is a FALLBACK to the program membership the tree already caches
// (`lib/program/payload-program.js` #programFieldFor, a whole-table read cached for 30 s), injected
// below as `programLaneResolver` so this module still reads nothing itself: no DB, no require of
// program code.
const MAX_TRACKED_LANES = 2048;
/** The same bound and eviction style for the applied-policy index below. */
const MAX_TRACKED_POLICIES = 2048;

// The two env keys the policy is READ BACK from — the ones `leadPolicyEnv`
// writes, and the only two an adoption read keeps out of a process's whole environment block.
const WINDOW_ENV_KEY = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
const BACKGROUND_ENV_KEY = 'CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS';

/** Flag names whose invalid value has already been warned about (ONE warn per flag per process). */
const warnedFlags = new Set();
/**
 * Program-LANE session ids marked before their createSession -> the ticket id the lane was launched
 * for (insertion order = oldest first). A Map rather than a Set because the arm is a pure function
 * of the ticket id, and the spawn path resolves the ticket from this same bound record.
 */
const laneTicketBySession = new Map();
/**
 * Session id -> the policy that session's Claude lead process ACTUALLY got, as
 * `{window, mcpBackgroundMs, source, at}` (spawn time) or the string `'unknown'` (adoption could not
 * read it). Bounded and evicted exactly like `laneTicketBySession`; the drift pass reads it
 * through `appliedPolicyFor` and falls back to the session record.
 */
const appliedBySession = new Map();
/**
 * The injected program-membership resolver — `(sessionId) => ({ticketId} | null)`, set by
 * lib/api/programs/parts/03-register.js#configure from the program read cache. null = no fallback
 * installed (a test module, or a boot that has not configured the programs surface): a lane whose
 * marker is gone then keeps today's 400000 lead window.
 */
let programLaneResolver = null;

/** A caller-supplied env object, else the live process env. Pure — never reads anything else. */
function envSource(env) {
  return env && typeof env === 'object' ? env : process.env;
}

function warnInvalid(name, raw, fallback) {
  if (warnedFlags.has(name)) return;
  warnedFlags.add(name);
  console.warn(`[lead-session-policy] invalid ${name}=${raw}; using default ${fallback}`);
}

/**
 * The parse rule, shared by all four flags:
 *   unset or ''                    -> the default (the key IS set)
 *   '0'                            -> null (the key is NOT set at all; Claude Code keeps its own value)
 *   an integer string in [min,max] -> that integer
 *   anything else                  -> the default, plus ONE console.warn per flag per process
 * @param {string} name @param {unknown} raw @param {number} fallback @param {number} min @param {number} max
 * @returns {number|null}
 */
function parseFlagValue(name, raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const text = String(raw);
  if (text === '0') return null;
  if (/^[0-9]+$/.test(text)) {
    const value = Number(text);
    if (value >= min && value <= max) return value;
  }
  warnInvalid(name, text, fallback);
  return fallback;
}

/**
 * The same parse rule as a PURE predicate: true when a value is present and would be rejected (the
 * caller then names the flag on the spawn record). Emits no warn — parseFlagValue owns the one warn.
 * @param {unknown} raw @param {number} min @param {number} max @returns {boolean}
 */
function isRejectedFlagValue(raw, min, max) {
  if (raw === undefined || raw === null || raw === '') return false;
  const text = String(raw);
  if (text === '0') return false;
  if (/^[0-9]+$/.test(text)) {
    const value = Number(text);
    if (value >= min && value <= max) return false;
  }
  return true;
}

/**
 * The program TL lane's auto-compact window (CTM_PROGRAM_LANE_COMPACT_WINDOW, default 400000).
 * @param {NodeJS.ProcessEnv} [env] @returns {number|null} null = the flag is '0' (set no key)
 */
function laneCompactWindow(env = process.env) {
  const source = envSource(env);
  return parseFlagValue(LANE_COMPACT_WINDOW_FLAG, source[LANE_COMPACT_WINDOW_FLAG],
    LANE_COMPACT_WINDOW_DEFAULT, COMPACT_WINDOW_MIN, COMPACT_WINDOW_MAX);
}

/**
 * Every other CTM-spawned Claude lead's auto-compact window (CTM_LEAD_COMPACT_WINDOW, default 400000).
 * @param {NodeJS.ProcessEnv} [env] @returns {number|null}
 */
function leadCompactWindow(env = process.env) {
  const source = envSource(env);
  return parseFlagValue(LEAD_COMPACT_WINDOW_FLAG, source[LEAD_COMPACT_WINDOW_FLAG],
    LEAD_COMPACT_WINDOW_DEFAULT, COMPACT_WINDOW_MIN, COMPACT_WINDOW_MAX);
}

/**
 * The MCP auto-background threshold for every CTM-spawned Claude lead
 * (CTM_LEAD_MCP_AUTO_BACKGROUND_MS, default 600000).
 * @param {NodeJS.ProcessEnv} [env] @returns {number|null}
 */
function leadMcpAutoBackgroundMs(env = process.env) {
  const source = envSource(env);
  return parseFlagValue(MCP_AUTO_BACKGROUND_FLAG, source[MCP_AUTO_BACKGROUND_FLAG],
    MCP_AUTO_BACKGROUND_DEFAULT, MCP_AUTO_BACKGROUND_MIN, MCP_AUTO_BACKGROUND_MAX);
}

/**
 * The arm rule, exactly as the census computes it — the parity of
 * sha256(ticket id)'s LAST hex digit. Do not deviate: the two sides must agree byte for byte.
 * @param {unknown} ticketId @returns {'A'|'B'}
 */
function armOfTicket(ticketId) {
  const hash = crypto.createHash('sha256').update(String(ticketId)).digest('hex');
  return (parseInt(hash.slice(-1), 16) % 2 === 0) ? 'A' : 'B';
}

/**
 * Is the A/B split armed for this env?
 * The flag arms it ONLY when it is a literal positive integer — unset, '' , '0' and every non-numeric
 * value leave it retired, so no lane is handed arm B's tighter window by accident. PURE: it reads
 * nothing but its argument and warns about nothing — `laneArm` still runs the flag through the shared
 * parse, so an unusable value is named (`invalid`) and warned about exactly once per process, as before.
 * @param {unknown} raw the CTM_PROGRAM_LANE_COMPACT_WINDOW_B value
 * @returns {boolean}
 */
function laneSplitArmed(raw) {
  if (raw === undefined || raw === null || raw === '') return false;
  const text = String(raw);
  if (!/^[0-9]+$/.test(text)) return false;
  return Number(text) > 0;
}

/**
 * This ticket's arm and the auto-compact window it resolves to.
 *   the split retired (the B flag is unset/empty/'0'/non-numeric — the default) -> arm 'A',
 *                     window laneCompactWindow(env) (400000), i.e. every lane gets arm A
 *   the split armed (the B flag is a positive integer) ->
 *     arm A -> laneCompactWindow(env)        (default 400000)
 *     arm B -> CTM_PROGRAM_LANE_COMPACT_WINDOW_B (default 250000)
 *   the A flag '0' -> the whole lane window is OFF: window null, today's behaviour (so no lane
 *                     resolves to an arm either — there is no split to measure)
 *   no ticket id   -> arm null and arm A's window (nothing to hash)
 * @param {unknown} ticketId
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{arm: 'A'|'B'|null, window: number|null, invalid: string[]}} `invalid` names every flag
 *   whose value was rejected (the caller records it on the spawn record; the warn is emitted once by
 *   the parse itself).
 */
function laneArm(ticketId, env = process.env) {
  const source = envSource(env);
  const rawA = source[LANE_COMPACT_WINDOW_FLAG];
  const rawB = source[LANE_COMPACT_WINDOW_B_FLAG];
  const windowA = parseFlagValue(LANE_COMPACT_WINDOW_FLAG, rawA,
    LANE_COMPACT_WINDOW_DEFAULT, COMPACT_WINDOW_MIN, COMPACT_WINDOW_MAX);
  const windowB = parseFlagValue(LANE_COMPACT_WINDOW_B_FLAG, rawB,
    LANE_COMPACT_WINDOW_B_DEFAULT, COMPACT_WINDOW_MIN, COMPACT_WINDOW_MAX);
  const invalid = [];
  if (isRejectedFlagValue(rawA, COMPACT_WINDOW_MIN, COMPACT_WINDOW_MAX)) invalid.push(LANE_COMPACT_WINDOW_FLAG);
  if (isRejectedFlagValue(rawB, COMPACT_WINDOW_MIN, COMPACT_WINDOW_MAX)) invalid.push(LANE_COMPACT_WINDOW_B_FLAG);
  if (windowA === null) return { arm: null, window: null, invalid };
  const id = ticketId === null || ticketId === undefined ? '' : String(ticketId);
  if (id === '') return { arm: null, window: windowA, invalid };
  // The split is OFF unless the flag is a positive integer, so the hash never decides a
  // window by itself any more — an unset flag (the default) resolves to arm A / 400000 for every
  // ticket, including one whose parity used to give B.
  if (!laneSplitArmed(rawB) || windowB === null) return { arm: 'A', window: windowA, invalid };
  const arm = armOfTicket(id);
  return { arm, window: arm === 'A' ? windowA : windowB, invalid };
}

/**
 * The 250k Codex auto-compact cap (design rule) as the `-c` pair a codex-cli argv carries:
 * `['-c', 'model_auto_compact_token_limit=250000']`. PURE — reads nothing but its arguments.
 *
 * This is the ONE site the cap is computed at, so the lane builder (below) and the plan path
 * (lib/launch-plan-worker.js#applyCodexCompactCap, which calls this on the prepared-plan argv) can
 * never drift apart. It is deliberately NOT applied in
 * lib/session-create/provider-process/parts/02-create-provider.js any more: that function is 558
 * own-lines over its ratchet budget, every codex create/restore/resume/auto-restart is plan-backed
 * (lib/session-create/identity.js#prepareCreate refuses a create with no trusted plan;
 * parts/01-read-codex.js#prepareProviderSession refuses a codex plan with no generation), and
 * lib/create/resolve-launch-params.js:159 already takes its `args` from `preparedLaunchPlan.args`.
 * @param {{agentRole?: string}} [who] a delegated worker is `[]` — it keeps its own 244,800 policy
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]} `[]` when the caller is a worker, or when the flag is the literal '0'
 */
function codexCompactArgs(who = {}, env = process.env) {
  const options = who && typeof who === 'object' ? who : {};
  if (options.agentRole === 'worker') return [];
  const source = envSource(env);
  const limit = parseFlagValue(CODEX_COMPACT_LIMIT_FLAG, source[CODEX_COMPACT_LIMIT_FLAG],
    CODEX_COMPACT_LIMIT_DEFAULT, CODEX_COMPACT_LIMIT_MIN, CODEX_COMPACT_LIMIT_MAX);
  if (limit === null || limit === undefined) return [];
  return ['-c', `${CODEX_COMPACT_KEY}=${limit}`];
}

/**
 * True when this argv already carries a Codex compaction limit — a lane's own pair
 * (lib/program/lane-launch.js#buildLaneArgv), or an owner-set/replayed one. The plan path
 * (lib/launch-plan-worker.js#applyCodexCompactCap) uses it as its exactly-once rule. PURE.
 * @param {unknown} args @returns {boolean}
 */
function hasCodexCompactArg(args) {
  return (Array.isArray(args) ? args : []).some((arg) => String(arg).includes(CODEX_COMPACT_KEY));
}

/**
 * The `-c` pair a codex-cli LANE's argv carries. A Codex
 * lane no longer resolves to its arm window — BOTH arms take the Codex cap, so the A/B split keeps
 * measuring the Claude lane alone (a Claude lane's arm still rides CLAUDE_CODE_AUTO_COMPACT_WINDOW
 * through `leadPolicyEnv`, untouched). The ticket id is still accepted for its caller's sake
 * (lib/program/lane-launch.js passes it) and is deliberately unused: the cap does not depend on the arm.
 * @param {{ticketId?: string, agentRole?: string}} [input] the lane's ticket id (ignored — see above)
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
function codexLaneCompactArgs(input = {}, env = process.env) {
  const options = input && typeof input === 'object' ? input : {};
  return codexCompactArgs({ agentRole: options.agentRole }, env);
}

/**
 * Remember a program-lane session id BEFORE its createSession, so the spawn path can tell a lane from an
 * owner tab. Bounded: at most MAX_TRACKED_LANES ids, oldest evicted first (a lane launch is long over by
 * the time 2048 newer ones exist). Re-marking an id moves it to the newest position.
 * @param {string} sessionId
 * @param {{ticketId?: string}} [lane] the ticket id this lane was launched for (the arm source).
 */
function markProgramLaneSpawn(sessionId, { ticketId } = {}) {
  const id = String(sessionId == null ? '' : sessionId);
  if (!id) return;
  const ticket = ticketId === null || ticketId === undefined ? '' : String(ticketId);
  laneTicketBySession.delete(id);
  laneTicketBySession.set(id, ticket);
  while (laneTicketBySession.size > MAX_TRACKED_LANES) {
    const oldest = laneTicketBySession.keys().next().value;
    if (oldest === undefined) break;
    laneTicketBySession.delete(oldest);
  }
}

/** @param {string} sessionId @returns {boolean} true when this id was marked as a program lane spawn. */
function isProgramLaneSpawn(sessionId) {
  const id = String(sessionId == null ? '' : sessionId);
  return id !== '' && laneTicketBySession.has(id);
}

/**
 * The ticket id a marked program lane was launched for ('' when unmarked or marked without one).
 * @param {string} sessionId @returns {string}
 */
function programLaneTicket(sessionId) {
  const id = String(sessionId == null ? '' : sessionId);
  if (id === '' || !laneTicketBySession.has(id)) return '';
  return String(laneTicketBySession.get(id) || '');
}

/**
 * Install the program-membership fallback the spawn path asks when the lane marker is empty
 * (after a restart / restore / revival / resume). A non-function clears it. The resolver is called
 * INSIDE try/catch by `laneTicketFor` — a broken one must never break a spawn.
 * @param {((sessionId: string) => ({ticketId?: string}|null))|null|undefined} fn
 */
function setProgramLaneResolver(fn) {
  programLaneResolver = typeof fn === 'function' ? fn : null;
}

/**
 * The ONE program-lane predicate the spawn path uses — the in-process marker first (a fresh
 * lane launch), the injected program membership second (a lane whose marker a restart dropped).
 * @param {string} sessionId
 * @returns {{ticketId: string, source: 'mark'|'membership'} | null}
 */
function laneTicketFor(sessionId) {
  const id = String(sessionId == null ? '' : sessionId);
  if (id === '') return null;
  if (laneTicketBySession.has(id)) {
    return { ticketId: String(laneTicketBySession.get(id) || ''), source: 'mark' };
  }
  if (typeof programLaneResolver !== 'function') return null;
  let field;
  try {
    field = programLaneResolver(id);
  } catch (err) {
    // REPORT: a broken resolver degrades to "not a lane" (the 400000 lead window) and is never silent.
    console.error('[lead-policy] lane resolver failed', err && err.message);
    return null;
  }
  const raw = field ? field.ticketId : null;
  const ticketId = typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '';
  return ticketId === '' ? null : { ticketId, source: 'membership' };
}

/**
 * Build the resolver `setProgramLaneResolver` is given, from the program read cache's own
 * `programFieldFor` (`lib/program/payload-program.js`) and the deps it is read with. Its own module
 * requires nothing — the caller injects both halves, and a caller that hands in a non-function gets a
 * resolver that answers null (no membership, no crash). A program EM/lead that is not a LANE has no
 * ticket id, and a lane always does, so both tests are the whole rule.
 * @param {(sessionId: string, deps?: object) => ({role?: string, ticketId?: unknown}|null)} programFieldFor
 * @param {object} [deps] the read cache's deps (`{ dbModule }`)
 * @returns {(sessionId: string) => ({ticketId: string}|null)}
 */
function laneResolverFromProgramField(programFieldFor, deps) {
  const read = typeof programFieldFor === 'function' ? programFieldFor : () => null;
  const readDeps = deps && typeof deps === 'object' ? deps : {};
  return (sessionId) => {
    const field = read(sessionId, readDeps);
    if (!field || String(field.role || '') !== 'tl') return null;
    const ticketId = field.ticketId == null ? '' : String(field.ticketId);
    return ticketId === '' ? null : { ticketId };
  };
}

/**
 * The env keys a CTM-spawned Claude LEAD should carry, as strings (an env value is always a string).
 * A flag that is unset/invalid contributes its default; a flag set to '0' contributes no key at all.
 * A program LANE's window is its arm window (`laneArm(ticketId)`); every other lead stays on
 * `leadCompactWindow`.
 * @param {{isProgramLane?: boolean, ticketId?: string}} who
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{CLAUDE_CODE_AUTO_COMPACT_WINDOW?: string, CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS?: string}}
 */
function leadPolicyEnv(who = {}, env = process.env) {
  const isProgramLane = !!(who && who.isProgramLane);
  const window = isProgramLane ? laneArm(who && who.ticketId, env).window : leadCompactWindow(env);
  const background = leadMcpAutoBackgroundMs(env);
  const out = {};
  if (window !== null && window !== undefined) out.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(window);
  if (background !== null && background !== undefined) out.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = String(background);
  return out;
}

/**
 * Apply the lead policy to ONE spawn env. Returns a NEW object: a key already present in `spawnEnv`
 * (the owner set it explicitly) is NEVER overwritten, and the input object is never mutated. Every other
 * key/value is carried over verbatim. A marked lane's ticket id comes from the lane marker, so its arm
 * window is resolved here without the caller having to thread it through the spawn; this module adds
 * the membership fallback for a lane the marker no longer knows (restart/restore/revival/resume), and
 * names that fallback in one `[lead-policy] ... source membership` line so the live census can tell the
 * two apart.
 * @param {object} spawnEnv
 * @param {{sessionId?: string}} [session]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {object}
 */
function applyLeadPolicyEnv(spawnEnv, session = {}, env = process.env) {
  const base = spawnEnv && typeof spawnEnv === 'object' ? spawnEnv : {};
  const sessionId = session && session.sessionId;
  const lane = laneTicketFor(sessionId);
  if (lane && lane.source === 'membership') {
    const { arm, window } = laneArm(lane.ticketId, env);
    console.log(`[lead-policy] lane ${lane.ticketId} arm ${arm} window ${window} source membership`);
  }
  const policy = leadPolicyEnv({
    isProgramLane: !!lane,
    ticketId: lane ? lane.ticketId : undefined,
  }, env);
  const out = { ...base };
  for (const [key, value] of Object.entries(policy)) {
    if (!Object.hasOwn(base, key)) out[key] = value;
  }
  return out;
}

/**
 * claude-token-burn: the spawn-path entry. createProviderSession is over its function-size
 * budget, so it calls this inline inside its existing applyAgentBundleToSpawn(...) argument (no new
 * line there). A delegated worker (agentRole 'worker') and any non-Claude agent get spawnEnv unchanged.
 * @param {object} spawnEnv
 * @param {{agentRole?: string, agentType?: string, sessionId?: string}} who
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {object}
 */
function leadSpawnEnv(spawnEnv, who = {}, env = process.env) {
  if (!who || who.agentRole === 'worker' || who.agentType !== 'claude') return spawnEnv;
  return applyLeadPolicyEnv(spawnEnv, { sessionId: who.sessionId }, env);
}

/** A numeric env value, or null for missing/empty/non-numeric (the parse rule: never a fabricated 0). */
function numericOrNull(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/**
 * The policy ONE spawn env carries, read back out of the env object
 * actually handed to the process — so an owner-set value is reported as the value that ran. `null` for
 * a key the env does not carry (a non-numeric value counts as absent). PURE.
 * @param {object} spawnEnv @returns {{window: number|null, mcpBackgroundMs: number|null}}
 */
function appliedLeadPolicy(spawnEnv) {
  const env = spawnEnv && typeof spawnEnv === 'object' ? spawnEnv : {};
  return {
    window: numericOrNull(env[WINDOW_ENV_KEY]),
    mcpBackgroundMs: numericOrNull(env[BACKGROUND_ENV_KEY]),
  };
}

/**
 * Parse an environment BLOCK into the policy it carries, and nothing else. An adoption
 * read hands in the whole environment of a process that was not spawned by this box, so the return
 * value must never carry a byte of any other key: only the two key names below are ever looked at, and
 * a key that is missing (or non-numeric) reads as null rather than as a failure.
 * @param {unknown} text the environment text (`/proc/<pid>/environ` or `ps eww`)
 * @param {string|RegExp} [sep] the separator — `'\0'` for /proc, `/\s+/` for ps. Defaults to NUL.
 * @returns {{window: number|null, mcpBackgroundMs: number|null}}
 */
function parseLeadPolicyEnvText(text, sep = '\0') {
  const out = { window: null, mcpBackgroundMs: null };
  if (typeof text !== 'string' || text === '') return out;
  const windowPrefix = `${WINDOW_ENV_KEY}=`;
  const backgroundPrefix = `${BACKGROUND_ENV_KEY}=`;
  for (const part of text.split(sep)) {
    const token = String(part).trim();
    if (token.startsWith(windowPrefix)) out.window = numericOrNull(token.slice(windowPrefix.length));
    else if (token.startsWith(backgroundPrefix)) out.mcpBackgroundMs = numericOrNull(token.slice(backgroundPrefix.length));
  }
  return out;
}

/**
 * What this session WOULD be given if it were spawned now — the same decision
 * `leadSpawnEnv` makes for a Claude lead, as numbers, plus the lane identity behind it. A lane is a
 * lane by `laneTicketFor` (the launch mark, then the membership fallback) and its window is that
 * ticket's arm window; anything else is `leadCompactWindow` with no arm and no ticket. PURE and
 * NEVER logging — the drift pass calls it per session per sweep.
 * @param {string} sessionId @param {NodeJS.ProcessEnv} [env]
 * @returns {{window: number|null, mcpBackgroundMs: number|null, arm: 'A'|'B'|null,
 *   ticketId: string|null, source: 'mark'|'membership'|'lead'}}
 */
function expectedLeadPolicy(sessionId, env = process.env) {
  const mcpBackgroundMs = leadMcpAutoBackgroundMs(env);
  const lane = laneTicketFor(sessionId);
  if (!lane) return { window: leadCompactWindow(env), mcpBackgroundMs, arm: null, ticketId: null, source: 'lead' };
  const { arm, window } = laneArm(lane.ticketId, env);
  return { window, mcpBackgroundMs, arm, ticketId: lane.ticketId, source: lane.source };
}

/**
 * Remember the policy a session's process got. Bounded exactly like `laneTicketBySession` (at
 * most MAX_TRACKED_POLICIES ids, oldest evicted first); re-remembering an id moves it to the newest
 * position, so a long-lived CTM keeps the recent sessions and drops the ancient ones.
 * @param {string} sessionId
 * @param {{window: number|null, mcpBackgroundMs: number|null, source: string, at: number}|'unknown'} applied
 */
function rememberAppliedPolicy(sessionId, applied) {
  const id = String(sessionId == null ? '' : sessionId);
  if (!id) return;
  appliedBySession.delete(id);
  appliedBySession.set(id, applied);
  while (appliedBySession.size > MAX_TRACKED_POLICIES) {
    const oldest = appliedBySession.keys().next().value;
    if (oldest === undefined) break;
    appliedBySession.delete(oldest);
  }
}

/** @param {string} sessionId @returns {{window, mcpBackgroundMs, source, at}|'unknown'|undefined} */
function appliedPolicyFor(sessionId) {
  const id = String(sessionId == null ? '' : sessionId);
  if (id === '') return undefined;
  return appliedBySession.get(id);
}

/**
 * The ONE drift truth table, pure. `applied` is what the running
 * process got (`appliedPolicyFor`, or the string `'unknown'` an unreadable adoption read reports);
 * `expected` is what `expectedLeadPolicy` would give this session NOW. Rows are checked in this order,
 * and only the two middle value comparisons can drift:
 *
 *   applied === 'unknown'                          -> {drift:false, case:'unknown-applied'}  // never relaunch on ignorance
 *   applied === undefined | null                   -> {drift:false, case:'unrecorded'}       // nothing known at all
 *   applied.source === 'owner-env'                 -> {drift:false, case:'owner-env'}         // the owner's own value is never "drift"
 *   applied.window === null && expected.window ≠ null -> {drift:true,  case:'no-policy'}      // a pre-policy process
 *   applied.window !== expected.window             -> {drift:true,  case:'stale-window'}
 *   applied.mcpBackgroundMs !== expected.mcp…      -> {drift:true,  case:'stale-background'}
 *   otherwise                                      -> {drift:false, case:'none'}
 *
 * PURE — reads nothing, logs nothing, throws nothing. A missing/!object `expected` reads as both
 * fields null rather than as an error.
 * @param {{applied?: ({window: number|null, mcpBackgroundMs: number|null, source?: string}|'unknown'|null|undefined),
 *   expected?: {window: number|null, mcpBackgroundMs: number|null}}} [input]
 * @returns {{drift: boolean, case: 'none'|'unknown-applied'|'unrecorded'|'owner-env'|'no-policy'|'stale-window'|'stale-background'}}
 */
function computePolicyDrift({ applied, expected } = {}) {
  if (applied === 'unknown') return { drift: false, case: 'unknown-applied' };
  if (applied === undefined || applied === null) return { drift: false, case: 'unrecorded' };
  if (applied.source === 'owner-env') return { drift: false, case: 'owner-env' };
  const record = expected && typeof expected === 'object' ? expected : {};
  const expectedWindow = record.window === undefined ? null : record.window;
  const expectedBackground = record.mcpBackgroundMs === undefined ? null : record.mcpBackgroundMs;
  if (applied.window === null && expectedWindow !== null) return { drift: true, case: 'no-policy' };
  if (applied.window !== expectedWindow) return { drift: true, case: 'stale-window' };
  if (applied.mcpBackgroundMs !== expectedBackground) return { drift: true, case: 'stale-background' };
  return { drift: false, case: 'none' };
}

/**
 * Is the unattended policy-drift relaunch on? The default is ON in source and only the literal '0' turns it off (`CTM_POLICY_DRIFT_RELAUNCH`). With it
 * off the pass still detects and records drift — it just parks and starts nothing. Read through
 * `envSource`, never a raw `process.env.<NAME>` member (tools/flag-lint.js ratchets those).
 * @param {NodeJS.ProcessEnv} [env] @returns {boolean}
 */
function policyDriftRelaunchEnabled(env = process.env) {
  return envSource(env)[POLICY_DRIFT_RELAUNCH_FLAG] !== '0';
}

/**
 * Record what ONE Claude lead spawn actually got — into the
 * bounded index a later pass reads, and into telemetry as the `lead-policy-applied` row the census
 * and the arm verdict read. `source` is `'owner-env'` when the owner's own
 * pre-policy env already carried the window (an owner-set value wins inside `applyLeadPolicyEnv`, so
 * the record must say so), else whatever `expectedLeadPolicy` resolved (mark / membership / lead).
 * NEVER throws: a spawn must not fail because its own telemetry did.
 * @param {{sessionId: string, spawnEnv: object, isRestore?: boolean, ownerEnv?: object,
 *   recordSessionDiagnostic?: Function}} input
 */
function recordLeadPolicyApplied({ sessionId, spawnEnv, isRestore, ownerEnv, recordSessionDiagnostic } = {}) {
  try {
    const applied = appliedLeadPolicy(spawnEnv);
    const expected = expectedLeadPolicy(sessionId);
    const ownerSet = !!(ownerEnv && typeof ownerEnv === 'object' && Object.hasOwn(ownerEnv, WINDOW_ENV_KEY));
    const source = ownerSet ? 'owner-env' : expected.source;
    rememberAppliedPolicy(sessionId, {
      window: applied.window, mcpBackgroundMs: applied.mcpBackgroundMs, source, at: Date.now(),
    });
    if (typeof recordSessionDiagnostic === 'function') {
      recordSessionDiagnostic(sessionId, 'lead-policy-applied', {
        window: applied.window,
        mcp_background_ms: applied.mcpBackgroundMs,
        arm: expected.arm,
        ticket_id: expected.ticketId,
        source,
        spawn: isRestore ? 'restore' : 'create',
      });
    }
  } catch (err) {
    // REPORT: the record is evidence, never a reason for a spawn to fail.
    console.error('[lead-policy] record failed', err && err.message);
  }
}

module.exports = {
  laneCompactWindow,
  laneArm,
  codexCompactArgs,
  codexLaneCompactArgs,
  hasCodexCompactArg,
  leadCompactWindow,
  leadMcpAutoBackgroundMs,
  markProgramLaneSpawn,
  isProgramLaneSpawn,
  programLaneTicket,
  setProgramLaneResolver,
  laneTicketFor,
  laneResolverFromProgramField,
  leadPolicyEnv,
  applyLeadPolicyEnv,
  leadSpawnEnv,
  appliedLeadPolicy,
  parseLeadPolicyEnvText,
  expectedLeadPolicy,
  rememberAppliedPolicy,
  appliedPolicyFor,
  computePolicyDrift,
  policyDriftRelaunchEnabled,
  recordLeadPolicyApplied,
  LANE_COMPACT_WINDOW_DEFAULT: 400000,
  LANE_COMPACT_WINDOW_B_DEFAULT: 250000,
  LEAD_COMPACT_WINDOW_DEFAULT: 400000,
  MCP_AUTO_BACKGROUND_DEFAULT: 600000,
  CODEX_COMPACT_LIMIT_DEFAULT: 250000,
};
