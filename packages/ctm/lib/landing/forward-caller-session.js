'use strict';
// A session CTM did not start can land from a MIRROR — mirror-never-loses-a-commit.
//
// A MIRROR cannot land a job itself, so a submit with NO caller session id would build its packet with
// `callerSessionId: ''` (the pool transport falls back to `strFlag('CTM_SESSION_ID')`), be refused by
// the hub bridge as `bad_request` ("callerSessionId must be a non-empty string"), and the job would be
// finished `failed/forward_failed` — the commits never reached main and, before this fix, nothing
// alarmed. THE REFUSAL IS SYNCHRONOUS and BEFORE anything is queued, so no job record and no packet are
// ever created for a submit this box cannot complete. Reuses the ONE role resolver (`integrator.role`)
// — never re-derived here. On the integrator, or with no integrator configured, this is a no-op: a
// session is optional there, exactly as it was before.
//
// Changes WHO decides. A Claude or Codex session CTM did NOT start has no `CTM_SESSION_ID`, so it
// NAMES itself from its own environment (`ext:<harness>:<id>`, the ONE scheme
// lib/session-create/external-lead.js already verifies) and ASKS the mirror's own CTM whether the
// process behind that name is real (`POST /api/landing/caller-verify`). The CLI holds NO verifier and
// NO worker-list reader: it decides nothing alone. Any non-ok answer — a refused pid, an
// unreachable CTM, a malformed reply — throws the SAME `session_required` refusal, now carrying
// `external_evidence_unverified`. A CTM-started session (a uuid) reads no other env and makes no route
// call: its path is byte-identical to before.
//
// A leaf module (integrator + git + the route client only) so `bin/land.js` — size-frozen — can reach
// both predicates through `forward` without forward.js growing past its own 1500-line cap.

const integrator = require('./integrator');
const { landingError } = require('./git');
// The ONE `ext:<harness>:<id>` shape (lib/landing/ext-caller.js), read — never restated — so the
// follow side and the verifier can never disagree about what an outside-CTM caller is called.
const { isExtCallerId } = require('./ext-caller');
// The follow side reads the caller's OWN jobs off this box, so this leaf needs the
// queue facade. queue.js requires no landing module that requires this one back, so no cycle is added.
const queue = require('./queue');
// The ppid walk that names a Codex caller (Codex exports CODEX_THREAD_ID but no pid variable). The
// shared platform seam owns the process-table read — never a POSIX call spelled here.
const { readProcessFacts } = require('@memda/shared/platform/proc-info.js');
// The route client — the SAME base url / token / fetch the pool transport already uses, so a
// dev shell targets the dev port and no second CTM client is invented.
const { resolveApiBaseUrl, resolveToken } = require('./forward-pool-transport');
const { meshFetch } = require('@memda/shared/network/egress-proxy');

// The provider id half of an `ext:<harness>:<id>` caller — the ONE shape (parity with
// packages/agent/llm/external-lead-identity.js). The harness half is the literal `claude`/`codex` below.
const PROVIDER_ID_RE = /^[0-9A-Za-z][0-9A-Za-z-]{7,127}$/;
// How far up the ppid chain the Codex process may sit.
const MAX_ANCESTRY = 16;
// The Codex harness binary's basename (argv[0] is `.../codex`).
const CODEX_BASENAME = 'codex';
// The loopback route call is bounded — a hung CTM is the named `ctm_unreachable`, never a hang.
const VERIFY_TIMEOUT_MS = 5000;
const CTM_UNREACHABLE = 'ctm_unreachable';

function _trim(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function _basename(value) {
  const text = typeof value === 'string' ? value : '';
  const slash = text.lastIndexOf('/');
  return slash >= 0 ? text.slice(slash + 1) : text;
}

// A start-time token is `ticks:<n>` (Linux) or
// `lstart:<epoch s>` (darwin). Two tokens bind only within the same kind; anything else is no proof.
function _token(value) {
  const match = typeof value === 'string' ? /^(ticks|lstart):(\d+)$/.exec(value) : null;
  return match ? { kind: match[1], value: Number(match[2]) } : null;
}

// The lead's start-time token, or null when it cannot be proven. The lead must be an ANCESTOR
// process, so it started BEFORE this CLI process — a reused pid always started later and is refused
// here. An unreadable fact, a missing token, or two different token kinds all mean "do not name".
async function _leadStartTime(readProc, pid) {
  let lead;
  let self;
  try {
    lead = await readProc(pid);
    self = await readProc(process.pid);
  } catch {
    return null; /* expected: an unreadable process table names nothing, never a half-checked pid */
  }
  if (!lead || !self || typeof lead !== 'object' || typeof self !== 'object') return null;
  const leadToken = _token(lead.startTime);
  const selfToken = _token(self.startTime);
  if (!leadToken || !selfToken || leadToken.kind !== selfToken.kind) return null;
  return leadToken.value > selfToken.value ? null : lead.startTime;
}

// The nearest ancestor of `startPid` whose `argv[0]` basename is `codex`, walking ppid at most
// MAX_ANCESTRY hops. `null` when none is found (or the walk cannot be read) — never a wrong pid.
async function _nearestCodexAncestor({ readProc, startPid }) {
  let current = Number(startPid);
  for (let hop = 0; hop < MAX_ANCESTRY && Number.isInteger(current) && current > 1; hop += 1) {
    let facts;
    try { facts = await readProc(current); }
    catch { return null; /* expected: an unreadable ancestor ends the walk — no pid may be named from it */ }
    if (!facts || typeof facts !== 'object') return null;
    const argv = Array.isArray(facts.argv) ? facts.argv : [];
    if (argv.length && _basename(argv[0]) === CODEX_BASENAME) return current;
    current = Number(facts.ppid);
  }
  return null;
}

/**
 * Name the caller from its OWN environment. Returns `null` when `CTM_SESSION_ID` is set (the
 * CTM-started path reads nothing else), or when nothing answers with a well-formed identity — never a
 * half-built one. `readProc` / `startPid` are injectable so tests never touch a real process table.
 * @returns {Promise<null | { id: string, harness: 'claude'|'codex', callerLead: {harness, pid, cwd, start_time} }>}
 */
async function resolveCallerIdentity({ env = process.env, cwd = process.cwd(), readProc, startPid = process.ppid } = {}) {
  const environment = env && typeof env === 'object' ? env : {};
  if (_trim(environment.CTM_SESSION_ID)) return null;
  const read = readProc || ((value) => readProcessFacts(value));
  // Claude Code: `CLAUDECODE=1` + a well-formed `CLAUDE_CODE_SESSION_ID`; the pid is `CLAUDE_PID`
  // (the claude process, not this shell), the cwd is `CLAUDE_PROJECT_DIR` else the process cwd.
  if (_trim(environment.CLAUDECODE) === '1') {
    const sessionId = _trim(environment.CLAUDE_CODE_SESSION_ID);
    const pid = Number(environment.CLAUDE_PID);
    if (PROVIDER_ID_RE.test(sessionId) && Number.isInteger(pid) && pid > 1) {
      // The claim binds to the lead's start time, and the lead must predate this CLI process.
      const startTime = await _leadStartTime(read, pid);
      if (!startTime) return null;
      return {
        id: `ext:claude:${sessionId}`,
        harness: 'claude',
        callerLead: { harness: 'claude', pid, cwd: _trim(environment.CLAUDE_PROJECT_DIR) || cwd, start_time: startTime },
      };
    }
    return null; // a half-named Claude identity is never completed from another harness
  }
  // Codex: no pid variable exists, so the walk names the nearest `codex` ancestor.
  const threadId = _trim(environment.CODEX_THREAD_ID);
  if (PROVIDER_ID_RE.test(threadId)) {
    const pid = await _nearestCodexAncestor({ readProc: read, startPid });
    if (Number.isInteger(pid) && pid > 1) {
      // The same binding and older-than-self rule as the Claude path.
      const startTime = await _leadStartTime(read, pid);
      if (!startTime) return null;
      return { id: `ext:codex:${threadId}`, harness: 'codex', callerLead: { harness: 'codex', pid, cwd, start_time: startTime } };
    }
  }
  return null;
}

/**
 * The default `verify` — a JSON POST to the mirror's own CTM (`POST /api/landing/caller-verify`).
 * Never throws: a network fault, a timeout and a malformed reply are ALL the named `ctm_unreachable`, so
 * the caller has exactly one mapping. The bearer is sent only when this session's env carries one
 * (loopback needs none).
 */
async function defaultVerify({ id, caller_lead }) {
  try {
    const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
    const token = resolveToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await meshFetch(`${resolveApiBaseUrl()}/api/landing/caller-verify`, {
      method: 'POST', headers, body: JSON.stringify({ id, caller_lead }), signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
    const text = await response.text();
    const parsed = text ? JSON.parse(text) : null;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') {
      return { ok: false, error: { code: CTM_UNREACHABLE } };
    }
    return parsed;
  } catch (error) {
    // REPORT: a refused/aborted/timed-out/malformed reply is the named ctm_unreachable the caller maps.
    void error;
    return { ok: false, error: { code: CTM_UNREACHABLE } };
  }
}

// The ONE `session_required` refusal. `failed` is the verifier's own reason or a transport code — never
// an env value.
function callerSessionRequired(role, failed) {
  return landingError(
    'session_required',
    'this box is a mirror (not the landing integrator), so `land submit` forwards to the integrator and needs a caller session id: run `land submit` inside a CTM session (CTM sets CTM_SESSION_ID), or set CTM_SESSION_ID=<a live CTM session id on this box>',
    { integrator: role.integrator, external_evidence_unverified: failed },
  );
}

// The ONE mapping from a route verdict to `external_evidence_unverified`. A `{ok:true}` verdict
// never reaches here. Anything else — a refusal (`error.failed`), a bare code, a non-object reply — is
// the named reason; only a reply that names nothing is `ctm_unreachable`.
function _verdictFailure(verdict) {
  const error = verdict && typeof verdict === 'object' ? verdict.error : null;
  if (error && typeof error === 'object') {
    if (typeof error.failed === 'string' && error.failed) return error.failed;
    if (typeof error.code === 'string' && error.code) return error.code;
  }
  if (verdict && typeof verdict === 'object' && typeof verdict.failed === 'string' && verdict.failed) return verdict.failed;
  return CTM_UNREACHABLE;
}

// The synchronous predicate the CLI used before ext-caller support: a mirror with no caller session refuses, every
// other role/session is a no-op. Kept (and exported) so a caller that does not resolve an `ext:`
// identity still gets the same refusal as before.
function assertCallerSession({ config, cwd, session }) {
  const role = integrator.role(config, cwd);
  if (role.role !== 'mirror') return;
  if (typeof session === 'string' && session) return;
  throw callerSessionRequired(role, 'unidentified');
}

/**
 * Resolve the caller session a mirror must forward.
 *   non-mirror role, or a non-empty `session` -> `{ session, callerLead: null }` (NO env read, NO
 *     route call: a CTM-started caller takes exactly today's path);
 *   mirror + verified ext: caller               -> `{ session: 'ext:…', callerLead }`;
 *   anything else                               -> throws `session_required` carrying
 *     `external_evidence_unverified` (`unidentified`, the verifier's `failed`, or `ctm_unreachable`).
 * `verify` and `readProc` are injectable (tests); `verify` defaults to the loopback route call above
 * and `readProc` to the platform seam's own process-table read (the caller's start-time token
 * is read through the SAME seam as the delegation verifier, so a test can inject one table for both).
 * @returns {Promise<{ session: string|null, callerLead: object|null }>}
 */
async function resolveCallerSession({ config, cwd, session, env = process.env, verify, readProc } = {}) {
  const role = integrator.role(config, cwd);
  if (role.role !== 'mirror') return { session: session == null ? null : session, callerLead: null };
  if (typeof session === 'string' && session) return { session, callerLead: null };
  const identity = await resolveCallerIdentity({ env, cwd, readProc });
  if (!identity) throw callerSessionRequired(role, 'unidentified');
  const check = typeof verify === 'function' ? verify : defaultVerify;
  let verdict;
  try { verdict = await check({ id: identity.id, caller_lead: identity.callerLead }); }
  catch (error) {
    // HANDLE: a verify that THROWS is the named ctm_unreachable — the caller maps a fault and a refusal
    // identically. (The default `verify` above never throws; an injected one may.)
    void error;
    throw callerSessionRequired(role, CTM_UNREACHABLE);
  }
  if (!verdict || verdict.ok !== true) throw callerSessionRequired(role, _verdictFailure(verdict));
  return { session: identity.id, callerLead: identity.callerLead };
}

// The FOLLOW side. `land submit` already names and verifies an outside-CTM caller (above), but the
// mirror's LOCAL job then has to LEARN the integrator's verdict: `land wait` polls through
// `forward.js#syncForwardedOnce`, whose pool transport falls back to `strFlag('CTM_SESSION_ID')` for
// the caller session (empty for a session CTM did not start, forward-pool-transport.js) and sends no
// `callerLead` — so the mirror's own box bridge cannot vouch and refuses the inspect
// (`caller_session_not_on_machine`), and the job sits `forwarded` for ever. These two helpers resolve
// the SAME caller the submit did and hand `{ session, callerLead }` to the transport, so the follow
// read is verified. Both live here (a leaf) so `bin/land.js` and `lib/landing/forward.js` — the
// size-frozen files — barely grow.

function _envSession(env) {
  const environment = env && typeof env === 'object' ? env : {};
  return _trim(environment.CTM_SESSION_ID) || null;
}

// `forward.js#followsForward`, restated: this leaf may not require forward.js. A job whose outcome
// lives on the integrator — forwarded, or parked for replay. Kept identical so the two readers of the
// same record cannot switch on a different shape.
function _followsForward(job) {
  if (!job) return false;
  if (job.state === 'forwarded') return Boolean(job.forwarded && job.forwarded.integratorJobId);
  if (job.state === 'forwarding') return Boolean(job.forwardPending);
  return false;
}

// The target's committed landing policy, or `null` when it cannot be read. `integrator.role(null, cwd)`
// resolves as 'integrator', so the follow then keeps today's fallback and never refuses — a config fault
// must not turn a local `land wait` into a refusal.
function _targetConfig(cwd) {
  try { return require('./config').loadTargetLandingConfig(cwd); }
  catch { return null; /* expected: no readable target config -> no role to resolve -> today's path */ }
}

/**
 * The deps a MIRROR's `land wait` must carry so its follow read is verified.
 *   - `CTM_SESSION_ID` set                       -> `{}` (a CTM-started caller keeps today's path);
 *   - the job at `id` is not followed forward    -> `{}` (nothing to add; a local job is untouched);
 *   - the job was forwarded under another name   -> `{}` (a CTM-session job's wait is unchanged, byte for
 *     byte: no caller id was ever carried on its forward, so none is resolved here);
 *   - the job was forwarded under an `ext:` id   -> the SAME `resolveCallerSession` the submit used:
 *     mirror + verified caller -> `{ session, callerLead }`; a caller that cannot be named or verified
 *     throws the ONE `session_required` refusal, exactly as `land submit` does.
 * `config` / `verify` / `env` are the test seams.
 * @returns {Promise<{session: string|null, callerLead: object|null}>}
 */
async function followCallerDeps({ ctx, cwd, id, env = process.env, config, verify, readProc } = {}) {
  if (_envSession(env)) return {};
  const job = queue.readJob(ctx.root, id);
  if (!_followsForward(job)) return {};
  // Only the job that NAMED an outside-CTM caller is followed with caller evidence: the mirror's box
  // bridge vouches a caller it can name and verify, and nothing else needs naming. Requiring the job's
  // own record (never the caller's env alone) is what keeps a CTM-session job's wait byte-identical —
  // an ambient `CLAUDECODE` in the polling shell must not turn today's ssh carried wait into a refusal.
  if (!job.submittedBy || !isExtCallerId(job.submittedBy.session)) return {};
  return resolveCallerSession({ config: config === undefined ? _targetConfig(cwd) : config, cwd, session: null, env, verify, readProc });
}

/**
 * A MIRROR's `land status` syncs ONCE every non-terminal job THIS caller forwarded, so the
 * local record converges on the integrator's own answer while the caller polls — no wake, no daemon,
 * no second loop (the caller's poll IS the loop). NEVER throws and never refuses: a caller this box
 * cannot name or verify keeps today's pure local read, and a per-job sync fault is REPORTED, not
 * raised (status is a read verb). `config` / `verify` / `sync` / `env` / `warn` are the test seams —
 * `warn(line)` is how a fault reaches the caller's stderr (production passes `bin/land.js#progress`).
 * @returns {Promise<{session: string|null, synced: string[], errors: Array<{jobId:string, code:string}>}>}
 */
async function syncCallerForwardedJobs({ ctx, config, cwd, env = process.env, verify, sync, warn, readProc } = {}) {
  const out = { session: null, synced: [], errors: [] };
  if (_envSession(env)) return out; // A CTM-started caller's `land status` is today's, untouched
  let resolved;
  try { resolved = await resolveCallerSession({ config, cwd, session: null, env, verify, readProc }); }
  catch (error) {
    /* HANDLE: status NEVER refuses — a caller this box cannot name or verify just skips the sync and
       keeps today's pure local read (its own refusal would be a status regression) */
    void error;
    return out;
  }
  if (!resolved.session) return out; // the integrator, or a box with no integrator: nothing to sync
  out.session = resolved.session;
  const deps = { session: resolved.session, callerLead: resolved.callerLead };
  for (const job of queue.listJobs(ctx.root)) {
    if (!_followsForward(job)) continue;
    if (!job.submittedBy || job.submittedBy.session !== resolved.session) continue;
    try {
      await sync(ctx, job.id, deps); // eslint-disable-line no-await-in-loop -- one job, read once
      out.synced.push(job.id);
    } catch (error) {
      // REPORT: a sync fault is this caller's job's, never the status read's — it rides `errors` AND the
      // injected `warn`, so `bin/land.js` prints it as a warning.
      const code = (error && error.code) || 'unexpected';
      out.errors.push({ jobId: job.id, code });
      if (typeof warn === 'function') warn(`warning: could not sync job ${job.id} (${code})`);
    }
  }
  return out;
}

module.exports = {
  assertCallerSession,
  resolveCallerIdentity,
  resolveCallerSession,
  // The follow-side caller resolution (reached through `forward.js`'s spread of this module).
  followCallerDeps,
  syncCallerForwardedJobs,
};
