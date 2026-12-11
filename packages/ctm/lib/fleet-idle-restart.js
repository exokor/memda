'use strict';

// The ONE idle-restart sequence — wait for the update gate to
// go clear, POST a NON-force `/api/restart/ctm`, then confirm the build on `/readyz`.
//
// It is factored out of `tools/fleet-apply.js` so the box-side apply helper and the
// two-repo `fleet-sync` script share ONE implementation: a second copy is exactly how "the restart is
// never forced" and "the box really came back" drift apart. `fleet-apply` keeps its own verdicts, its
// state writes and its adopt-latest loop; this module owns only the sequence itself.
//
// Nothing here decides WHETHER a restart may happen: the scheduler guards live in
// `lib/fleet-update.js#scheduleLocalApply` (`no_env` / `dev_instance` / `foreign_repo` /
// `already_current` / `self_restart_off`) and stay there. A caller that OWNS its restart — one the
// `foreign_repo` guard cannot describe by construction, e.g. `fleet-sync` converging the private
// checkout onto the CORE instance — re-applies the two guards that ARE about the box
// (`restartRefusalReason`: `no_env`, `dev_instance`) and never adds a third way around them. This
// module never sends `force=true`; that flag exists only on fleet-apply's rollback path (step 9).

const DEFAULTS = Object.freeze({
  // Steps 5-7 as fleet-apply has always run them: a 15 s idle tick, a 3 min readyz window and a
  // 24 h ceiling on "the box never went idle".
  idlePollMs: 15000,
  readyPollMs: 2000,
  readyTimeoutMs: 180000,
  idleMaxMs: 24 * 3600 * 1000,
  // How many CONSECUTIVE refused connections (45 s at the idle tick) make "unreadable" worth a
  // unit probe. Three ticks, not one: a CTM that is restarting refuses connections for seconds.
  downAfterPolls: 3,
});

/** The two states that mean the unit is NOT coming back on its own — the `primary_down` verdict. */
const DOWN_UNIT_STATES = Object.freeze(['inactive', 'failed']);

/**
 * The two refusal codes a caller that owns its restart must re-apply, spelled exactly as
 * `lib/fleet-update.js#FLEET_LOCAL_RESTART_REASONS` spells them so one vocabulary covers both callers.
 * `foreign_repo` (the third guard) is deliberately absent: it says "this sync ran in a repository that
 * does not ship this code", which is not a statement any restart owner can make about itself.
 */
const RESTART_REFUSAL_REASONS = Object.freeze(['no_env', 'dev_instance']);

function sleep(ms) { return new Promise((resolve) => { setTimeout(resolve, ms); }); }

/**
 * The gate read and the restart POST: `open_turn_hold=0` rides ONLY on an attempt that
 * has waited the hold out, so the URLs of every other attempt are byte-for-byte what they always were.
 */
function gateUrl(baseUrl, openTurnHoldWaived) {
  return openTurnHoldWaived ? `${baseUrl}/api/instance/update-gate?open_turn_hold=0` : `${baseUrl}/api/instance/update-gate`;
}

function restartUrl(baseUrl, openTurnHoldWaived) {
  return openTurnHoldWaived ? `${baseUrl}/api/restart/ctm?open_turn_hold=0` : `${baseUrl}/api/restart/ctm`;
}

/** The 12-char display form of a sha — log lines and the restart requester both use it. */
function shortSha(sha) { return String(sha == null ? '' : sha).slice(0, 12); }

/** One `GET`/`POST` returning `{ status, json, ok }`; a connection error is data, not a throw. */
async function httpJson(fetchImpl, url, options) {
  try {
    const res = await fetchImpl(url, options);
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    return { status: res.status, json, ok: true };
  } catch (error) {
    return { status: 0, json: null, ok: false, error: String((error && error.message) || error) };
  }
}

/** The restart-guard verdict this box would act on; the field is `active_sessions` (server.js:55042). */
function gateBlockingCount(json) {
  if (!json || typeof json !== 'object') return null;
  if (json.ok === true || json.gate === 'clear') return 0;
  const count = Number(json.active_sessions);
  if (!Number.isFinite(count)) return null;
  // A blocked gate with no blocking SESSIONS is still blocked, whatever the future blocker kind:
  // this reader must never turn `ok:false` into "clear".
  return count > 0 ? count : 1;
}

/** The running build's sha as /readyz reports it (`build.sha`, server.js:52032 ↔ tools/ctm-update:79-99). */
function readyzSha(json) {
  return json && json.build ? String(json.build.sha || '') : '';
}

/** True when the running CTM already reports `sha` — a restart would only repeat the boot. */
async function alreadyRunning(fetchImpl, baseUrl, sha) {
  const want = shortSha(sha);
  if (!want) return false;
  const res = await httpJson(fetchImpl, `${baseUrl}/readyz`);
  return readyzSha(res.json).startsWith(want);
}

/** Poll `/readyz` until its build sha starts with `<sha>.slice(0,12)`; connection errors are expected. */
async function waitForReady(fetchImpl, baseUrl, sha, { readyTimeoutMs, readyPollMs, sleepImpl, now, log }) {
  const want = shortSha(sha);
  const deadline = now() + readyTimeoutMs;
  for (;;) {
    const res = await httpJson(fetchImpl, `${baseUrl}/readyz`);
    if (readyzSha(res.json).startsWith(want) && want) return true;
    if (now() >= deadline) { log(`/readyz never reported ${want} within ${readyTimeoutMs} ms`); return false; }
    await sleepImpl(readyPollMs);
  }
}

/** `X-CTM-Restart-Requester` — a label, or a function that builds the whole value from the target sha. */
function requesterHeader(requester, sha) {
  if (typeof requester === 'function') return String(requester(sha));
  return `${requester || 'fleet-idle-restart'} pid=${process.pid} to=${shortSha(sha)}`;
}

/**
 * Steps 6-7 as one unit: POST the NON-force CTM restart, then wait for /readyz to report `sha`.
 * Returns `'confirmed' | 'timeout' | 'refused'` — the caller owns what each means (bundle mode rolls
 * back, local mode is `manual_intervention`), so this helper never writes state or picks a verdict.
 * `force` is never sent, here or anywhere: the rollback path (the one place that forces) is
 * fleet-apply's own.
 *
 * Any 409 is a plain `'refused'`: the door's only remaining refusals are the session guard and the
 * in-flight backup, both of which want "back to waiting_idle". (The former `unvalidated_boot` refusal
 * was removed — the door no longer refuses on a HEAD ahead of the validated ref.)
 *
 * A 409 whose body is the NON-BLOCKING warning-confirm (`needsAck:true` + `warnings`) is NOT that
 * — it is the box asking to acknowledge a warning (its last relay link would be cut), and a headless
 * caller must not stall on it. The warning(s) are logged ONCE and the SAME request is re-sent with
 * `ack_warnings=<codes>`. This is never a `force`.
 */
async function restartAndConfirm(fetchImpl, baseUrl, sha, { readyTimeoutMs, readyPollMs, sleepImpl, now, log, requester = 'fleet-idle-restart', openTurnHoldWaived = false }) {
  const url = restartUrl(baseUrl, openTurnHoldWaived);
  const headers = { 'X-CTM-Restart-Requester': requesterHeader(requester, sha) };
  let restart = await httpJson(fetchImpl, url, { method: 'POST', headers });
  if (restart.status === 409 && restart.json && restart.json.needsAck === true && Array.isArray(restart.json.warnings)) {
    for (const warning of restart.json.warnings) {
      log(`restart warning (${(warning && warning.code) || 'warning'}): ${(warning && warning.title) || ''} — ${(warning && warning.detail) || ''}`);
    }
    const codes = restart.json.warnings.map((w) => String((w && w.code) || '')).filter(Boolean).join(',');
    if (codes) restart = await httpJson(fetchImpl, `${url}${url.includes('?') ? '&' : '?'}ack_warnings=${codes}`, { method: 'POST', headers });
  }
  if (!(restart.status >= 200 && restart.status < 300)) {
    log(`restart refused (${restart.status}) — a session became active again, back to waiting_idle`);
    return 'refused';
  }
  log(`restart accepted (${restart.status}); waiting for /readyz to report ${shortSha(sha)}`);
  const ready = await waitForReady(fetchImpl, baseUrl, sha, { readyTimeoutMs, readyPollMs, sleepImpl, now, log });
  return ready ? 'confirmed' : 'timeout';
}

/**
 * The two guards a restart OWNER re-applies, as a reason code or `null`: the box must be CTM-managed
 * (`CTM_DATA_DIR` and `CTM_PORT` set) and must not be a `dev-*` instance (a dev instance never
 * restarts itself). `env` is injected so a caller — and a test — can pin it.
 */
const { restartRefusalReason, OPEN_TURN_HOLD_MS } = require('./restart-guard');

/**
 * Steps 5-7: poll `GET /api/instance/update-gate` until nothing blocks, then restart (never forced)
 * and confirm on `/readyz`. Returns `{ status, sha }`:
 *
 *   'confirmed'       — the restart was accepted and /readyz reported the target
 *   'already_running' — the gate was clear and /readyz ALREADY reported the target (no restart);
 *                       only reachable with `skipIfAlreadyRunning`, which fleet-apply's bundle mode wants
 *                       and a two-repo sync does not (a private-checkout move changes no build sha)
 *   'readyz_timeout'  — accepted, but /readyz never confirmed inside `readyTimeoutMs`
 *   'busy_timeout'    — the box never went idle inside the deadline (nothing was posted)
 *   'primary_down'    — `downAfterPolls` consecutive refused connections AND the unit is
 *                       `inactive`/`failed`; nothing was posted and nothing was started.
 *                       Carries `unitState` — the state the verdict was made on
 *   'hook_failed'     — `onIdlePoll` reported a failure (`reason`); the caller owns the verdict
 *   or whatever `stop` value `onIdlePoll` returned (fleet-apply's `superseded` / `adoption_limit`)
 *
 * `sha` may be a string or a function — fleet-apply's adopt-latest changes the target while it waits,
 * and the value that is compared, requested and confirmed must be the one in force at that moment.
 * `onIdlePoll` is called once per idle iteration BEFORE the gate read (fleet-apply's adoption);
 * `beforeRestart` runs once, just before the POST.
 *
 * A poll may also return `{ hold: '<text>' }` — "do not read the gate, do not restart, wait
 * longer". The text is logged only when it CHANGED since the previous hold line, so a hold that lasts
 * an hour writes a line per decision rather than one per 15 s tick (main lands p50 6 times an hour, so
 * the wait itself is normal, not an anomaly). A hold checks the deadline exactly as a busy gate does
 * (`busy_timeout`) and sleeps `idlePollMs`; every `stop`/`fail` semantic is unchanged.
 *
 * The open-turn hold is bounded PER RESTART ATTEMPT, not per turn. While the gate is
 * blocked by open turns ALONE (`open_turn_only`), this wait is inside one attempt's hold; the first
 * such poll starts the clock, and once `OPEN_TURN_HOLD_MS` has passed the next gate read and the
 * restart POST carry `open_turn_hold=0`, which is the server's own "cut these" verdict. Every other
 * blocker (a non-hosted running session, an approval/choice wait, a revive, a restore, a create)
 * resets the clock and keeps the wait exactly as it was: never widens what may be cut.
 *
 * An unreadable gate is not "busy" forever. `downAfterPolls` consecutive refused connections are
 * long enough that the unit — not the load — decides: `inactive`/`failed` ends the wait with
 * `primary_down` (a stopped unit polled for hours), while
 * `active`/`activating`/`unknown` keeps waiting on a fresh count.
 *
 * `unitState` is INJECTED — reading a unit's state is process-role knowledge (a service manager, an
 * argv, a platform), so it lives with the caller that owns that role (`tools/fleet-apply.js`'s
 * `unitStateProbe`) rather than in this module. The default is inert on purpose: `unknown` never
 * becomes `primary_down`, so a caller that injects nothing keeps polling exactly as it did before.
 */
async function waitForIdleAndRestart({
  baseUrl,
  sha = '',
  fetchImpl = fetch,
  sleepImpl = sleep,
  now = Date.now,
  log = () => {},
  idlePollMs = DEFAULTS.idlePollMs,
  idleMaxMs = DEFAULTS.idleMaxMs,
  idleDeadline = null,
  readyPollMs = DEFAULTS.readyPollMs,
  readyTimeoutMs = DEFAULTS.readyTimeoutMs,
  openTurnHoldMs = OPEN_TURN_HOLD_MS,
  requester = 'fleet-idle-restart',
  skipIfAlreadyRunning = true,
  beforeRestart = null,
  onIdlePoll = null,
  unitState = async () => 'unknown',
  downAfterPolls = DEFAULTS.downAfterPolls,
} = {}) {
  const current = () => (typeof sha === 'function' ? sha() : sha);
  // The deadline is computed ONCE per wait — a caller that waits across several adopted heads
  // hands its own absolute deadline in so a churning main cannot extend the window forever.
  const deadline = idleDeadline === null || idleDeadline === undefined ? now() + idleMaxMs : idleDeadline;
  // The last hold line this wait wrote. The hook holds its text still for as long as its reason
  // holds (see onIdlePoll above), so comparing the TEXT is what turns "one line per poll" into "one
  // line per decision".
  let lastHold = '';
  // The first poll of THIS attempt that saw an open-turn-only gate, and whether that
  // attempt's hold has expired yet. Both are cleared by a clear gate (the attempt is over) or by any
  // blocker that is not an open turn (the attempt is waiting on something that may not cut).
  let openTurnWaitStartedAt = null;
  let openTurnWaived = false;
  let openTurnCount = 0;
  // Consecutive refused connections (httpJson's `status: 0`). A readable gate — even one whose
  // body does not parse, i.e. a live server answering garbage — resets it, so only a port that went
  // quiet COUNTS, and the count is what makes a stopped unit worth probing.
  let downPolls = 0;
  for (;;) {
    if (onIdlePoll) {
      const hook = await onIdlePoll();
      if (hook && hook.stop) return { status: hook.stop, sha: current() };
      if (hook && hook.fail) return { status: 'hook_failed', reason: hook.fail, sha: current() };
      if (hook && hook.hold) {
        const text = String(hook.hold);
        if (text !== lastHold) { lastHold = text; log(text); }
        // Same deadline, same verdict as a busy gate: "the box never went idle inside the window".
        if (now() >= deadline) return { status: 'busy_timeout', sha: current() };
        await sleepImpl(idlePollMs);
        continue;
      }
      // A poll that is not holding ends the streak, so the SAME text may be logged again later.
      lastHold = '';
    }
    const target = current();
    // Decide BEFORE the read whether this attempt has waited the open-turn hold out, so
    // the read and the POST that follows it agree. The summary's `open_turn_only` field is what the
    // server already answers; nothing here re-derives it.
    if (!openTurnWaived && openTurnWaitStartedAt !== null && (now() - openTurnWaitStartedAt) >= openTurnHoldMs) {
      openTurnWaived = true;
      log(`open-turn hold expired after ${now() - openTurnWaitStartedAt} ms — restarting with open_turn_hold=0 (${openTurnCount} open turn${openTurnCount === 1 ? '' : 's'})`);
    }
    const gate = await httpJson(fetchImpl, gateUrl(baseUrl, openTurnWaived));
    downPolls = gate.status === 0 ? downPolls + 1 : 0;
    const blocking = gateBlockingCount(gate.json);
    if (blocking === 0) {
      // The box is ALREADY serving the target — a restart would only repeat the boot it just did,
      // so it is skipped and the read below IS the confirmation.
      // A clear gate ends this attempt's hold, but the POST still carries the waiver this read
      // was made with — the box is open-turn-idle-or-waived and the POST is what must cut them.
      const waivedForPost = openTurnWaived;
      openTurnWaitStartedAt = null; openTurnWaived = false; openTurnCount = 0;
      if (skipIfAlreadyRunning && await alreadyRunning(fetchImpl, baseUrl, target)) {
        log(`already running ${shortSha(target)} — no restart needed`);
        return { status: 'already_running', sha: target };
      }
      if (beforeRestart) await beforeRestart(target);
      const restarted = await restartAndConfirm(fetchImpl, baseUrl, target, {
        readyTimeoutMs, readyPollMs, sleepImpl, now, log, requester, openTurnHoldWaived: waivedForPost,
      });
      if (restarted === 'confirmed') return { status: 'confirmed', sha: target };
      if (restarted === 'timeout') return { status: 'readyz_timeout', sha: target };
      // 'refused': a session became active between the gate read and the POST — wait for idle again.
    } else if (blocking === null) {
      log(`update-gate unreadable (${gate.status}) — treating as busy`);
      // An unreadable gate is not evidence of an open-turn-only block, so it restarts the hold.
      openTurnWaitStartedAt = null; openTurnWaived = false; openTurnCount = 0;
    } else if (gate.json && gate.json.open_turn_only === true) {
      // The clock: the first poll that saw the gate blocked by open turns ALONE, and how many of
      // them it named. A later poll does not move it — the bound is per attempt, not per turn.
      if (openTurnWaitStartedAt === null) openTurnWaitStartedAt = now();
      openTurnCount = blocking;
    } else {
      // Anything else blocking (a non-hosted running session, an approval/choice wait, a revive, a
      // restore, a create) is exactly as blocking as it was, and it restarts the hold.
      openTurnWaitStartedAt = null; openTurnWaived = false; openTurnCount = 0;
    }
    // The port has refused `downAfterPolls` polls in a row, so the UNIT decides, not the load.
    // A stopped or failed unit is reported and this wait ENDS — nothing is posted and nothing is started
    // (Starting the primary is the owner's word, and a stopped unit may be their own stop). A unit
    // that is alive, or a probe this module cannot read (`unknown`, the default), goes back to waiting on
    // a fresh count: "cannot read the unit" is never evidence the box is down.
    if (gate.status === 0 && downPolls >= downAfterPolls) {
      const state = await unitState();
      if (DOWN_UNIT_STATES.includes(state)) {
        log(`primary down (unit ${state}) — not restarting it; start it with the owner's word`);
        return { status: 'primary_down', sha: current(), unitState: state };
      }
      downPolls = 0;
    }
    if (now() >= deadline) return { status: 'busy_timeout', sha: current() };
    await sleepImpl(idlePollMs);
  }
}

module.exports = {
  DEFAULTS,
  RESTART_REFUSAL_REASONS,
  alreadyRunning,
  gateBlockingCount,
  httpJson,
  readyzSha,
  requesterHeader,
  restartAndConfirm,
  restartRefusalReason,
  shortSha,
  sleep,
  waitForIdleAndRestart,
  waitForReady,
};
