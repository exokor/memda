'use strict';

// THE AGENT ESCALATION — the layer that, when the watchdog cannot fix a fault itself, escalates to a
// debugger agent (the default LLM model) to help diagnose and fix it.
//
// WHAT IT IS. One incident in (opened by lib/self-restart-judging.js on a trigger), at most one
// debugger session out. It owns the three things the watchdog must not: the OFF SWITCH, the
// RATE CAPS and the WHERE. It never decides whether an incident exists — that is the
// judging runtime's — and it never builds a brief — that is lib/self-restart-agent-brief.js's.
//
// THE ORDER (and why the lease comes before the pick): flag → lease → pick → brief → spawn. The
// lease is taken first because it is the cheap refusal — a hub's pool ledger, or this machine's own
// 24 h ledger — and a refused launch must not spend a session resolution, a worktree or a prompt. The
// caps are the whole point: an agent that answers a blind spot must never become a second,
// unbounded restart loop.
//
// THE WHERE (and the anti-goal that shapes it). A machine healthy enough to spawn does so
// locally; one that is not hands its evidence to a hub, which launches from its own checkout. A
// machine that is BOTH unhealthy and hub-less does nothing at all: "the hub never launches because a
// machine is unreachable alone", and a closed laptop looks exactly like a broken one.
//
// NO MODEL LITERAL ANYWHERE. The pick arrives from `deps.resolvePick` —
// the effects module's QUEUE POLICY resolution (lib/fleet-resolver-effects.js) — and this file
// only reads it. `'claude'` names the AGENT (a vendor slot), never a model.
//
// The notifier is the code-red pattern (lib/landing-fix-sessions/parts/01-code-red.js:636): one push
// plus one desktop notice per launch and per end, both best-effort, neither able to stop the tick.

const fs = require('node:fs');
const path = require('node:path');
// Platform seam: tmp + rename + dir fsync through the one shared primitive (platform-seam-lint).
const { writeFileAtomic } = require('@memda/shared/platform/fs-replace');

const policy = require('./self-restart-policy');

const { AGENT_PER_KEY_MS, AGENT_LOCAL_DAILY_CAP } = policy.DEFAULTS;

/** The one family and work kind this launcher spawns (lib/oneoff/families.js classifies both). */
const FAMILY = 'self_restart_debugger';
const WORK_KIND = 'self_restart_incident';
/** The vendor slot the debugger runs in. Never a model — the model is the pick's. */
const AGENT = 'claude';
const LEDGER_DIR = 'self-restart';
const LEDGER_FILE = 'agent-ledger.json';
/** The diagnostics snapshot is bounded; a launcher's state must never grow with its history. */
const SNAPSHOT_MAX_BYTES = 4 * 1024;
const LAUNCHES_KEPT = 10;
const SUPPRESSED_KEPT = 20;
const LOCAL_LEDGER_MAX = 128;
/** A refusal reason recorded on `agent_suppressed`. */
const SUPPRESS_REASONS = Object.freeze(['per_key', 'pool_cap', 'flag_off', 'unreachable', 'unavailable', 'report_failed']);

function stringOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

function errText(err) {
  if (err == null) return null;
  if (typeof err === 'string') return err;
  return err.code ? `${err.code}: ${err.message || String(err)}` : (err.message || String(err));
}

function messageOf(error) {
  return error && error.message ? error.message : String(error);
}

/**
 * This machine's own launch ledger — the 24 h window the local cap (AGENT_LOCAL_DAILY_CAP) is
 * counted over when there is no hub. One JSON file under the data dir, atomic tmp+rename, pruned at
 * 24 h and capped so it can never grow without bound. With no `dataDir` it is in-memory, which is the
 * unit-test seam (no real file is ever written by a test that does not ask for one).
 */
function createLocalAgentLedger({ dataDir = null, now = Date.now, log = () => {} } = {}) {
  const file = dataDir ? path.join(dataDir, LEDGER_DIR, LEDGER_FILE) : null;
  let rows = []; // [{ at, key }]
  let loading = null;

  function prune(at) {
    const cutoff = at - AGENT_PER_KEY_MS;
    rows = rows.filter((r) => r && typeof r.at === 'number' && r.at > cutoff);
    while (rows.length > LOCAL_LEDGER_MAX) rows.shift();
  }

  async function load() {
    if (loading) return loading;
    loading = (async () => {
      if (!file) return;
      try {
        const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8'));
        if (parsed && Array.isArray(parsed.rows)) {
          rows = parsed.rows
            .filter((r) => r && typeof r.at === 'number' && Number.isFinite(r.at))
            .map((r) => ({ at: r.at, key: stringOf(r.key) }));
        }
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          log('self-restart-agent.ledger-read-failed', { error: errText(err) });
        }
      }
      prune(now());
    })();
    return loading;
  }

  async function save() {
    if (!file) return;
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await writeFileAtomic(file, JSON.stringify({ v: 1, rows }, null, 2));
    } catch (err) {
      // REPORT: a read-only or full data dir must not take escalation down — the in-memory rows still
      // cap THIS process, and the per-key incident dedup is the durable backstop.
      log('self-restart-agent.ledger-write-failed', { error: errText(err) });
    }
  }

  /** The launch rows inside the 24 h window ending at `at` (the cap is counted over these). */
  async function recent(at) {
    await load();
    prune(at);
    return rows.slice();
  }

  /** Record one LOCAL launch. A hub-delegated launch is the hub's row, never this ledger's. */
  async function record(entry, at) {
    await load();
    rows.push({ at, key: stringOf(entry && entry.key) });
    prune(at);
    await save();
  }

  return { recent, record, load, path: file };
}

/** The one-sentence owner-facing line for a launch, and for its end. Pure, so both are testable. */
function launchedSummary(row) {
  const r = row && typeof row === 'object' ? row : {};
  return `Self-restart debugger launched (${stringOf(r.where) || 'local'}) for ${stringOf(r.key) || 'an incident'}`
    + ` — trigger ${stringOf(r.trigger) || 'escalate'}, model ${stringOf(r.model) || 'stored default'},`
    + ` branch ${stringOf(r.branch) || 'pending'}`;
}

function endedSummary(row) {
  const r = row && typeof row === 'object' ? row : {};
  return `Self-restart debugger ${stringOf(r.where) || 'local'} session for ${stringOf(r.key) || 'an incident'}`
    + ` ended${stringOf(r.outcome) ? `: ${stringOf(r.outcome)}` : ''}`;
}

/**
 * The owner-visible notice seam — the code-red notifier's shape, its own ids so a debugger
 * notice can never overwrite (or be deduped against) a landing code red. Both deliveries are
 * best-effort; a push failure is REPORTED and never stops the desktop notice.
 */
function createAgentNotifier({ notifyCodeRed = null, notifyDesktop = null, log = console } = {}) {
  const desktop = typeof notifyDesktop === 'function' ? notifyDesktop : () => {};
  const logger = log && typeof log.warn === 'function' ? log : console;

  async function deliver({ id, summary, desktopTitle }) {
    if (typeof notifyCodeRed === 'function') {
      // Fire-and-forget, exactly like the fleet resolver's own ping: a push endpoint that hangs must
      // never hold the tick (the launcher's own snapshot is the record).
      Promise.resolve(notifyCodeRed({ id, privatePreview: summary })).catch((error) => {
        /* REPORT: a failed push is not a failed notification — the desktop notice below still runs */
        logger.warn(`[self-restart-agent] ${id} push failed: ${messageOf(error)}`);
      });
    }
    try {
      desktop(desktopTitle, summary);
    } catch (error) {
      /* REPORT: a desktop notice is best-effort (lib/desktop-notify.js is a no-op off darwin) */
      logger.warn(`[self-restart-agent] ${id} desktop notify failed: ${messageOf(error)}`);
    }
  }

  return {
    async launched(row) {
      await deliver({
        id: `self-restart-agent:${stringOf(row && row.incidentId)}`,
        summary: launchedSummary(row),
        desktopTitle: 'CTM self-restart: debugger launched',
      });
    },
    async ended(row) {
      await deliver({
        id: `self-restart-agent-done:${stringOf(row && row.incidentId)}`,
        summary: endedSummary(row),
        desktopTitle: 'CTM self-restart: debugger ended',
      });
    },
  };
}

/**
 * createSelfRestartAgent(deps) → { onIncident(incident), snapshot(), noteEnded(row) }
 *
 * @param {object}   deps
 * @param {Function} [deps.resolvePick]     () => pick — used only when spawnOneOff does not return one
 * @param {Function} [deps.spawnOneOff]     lib/oneoff/spawn.js — the door this launcher must use
 * @param {object}   [deps.ledger]          the one-off ledger (null in a unit test)
 * @param {object}   [deps.effects]         the door's effects (lib/self-restart-agent-effects.js)
 * @param {Function} [deps.briefFor]        lib/self-restart-agent-brief.js
 * @param {object}   [deps.notifier]        { launched(row), ended(row) } (defaults to the code-red shape)
 * @param {Function} [deps.askAgentLease]   the hub's agent lease; ABSENT = no hub
 * @param {Function} [deps.poolLease]       ({ machineId, key }) => { verdict } — the SHARED pool
 *                                          ledger (`S._selfRestartOps.localAgentLease`);
 *                                          ABSENT = this process is not the pool holder
 * @param {Function} [deps.reportIncident]  hand the incident to a hub; ABSENT = no hub
 * @param {object}   [deps.localLedger]     the 24 h local ledger (defaults to the data-dir file)
 * @param {object}   [deps.flags]           { agentEnabled: boolean|Function }
 * @param {object}   [deps.machine]         { id, name, role, roleClass, build, platform, node }
 * @param {string}   [deps.repoRoot]        the checkout the worktree is cut from
 * @param {string}   [deps.baseRef]         the branch the worktree is based on (default 'main')
 * @param {Function} [deps.readEvidence]    async (evidenceId) => object|null — for the brief
 * @param {Function} [deps.readState]       async () => { outcomes, restarts } — for the brief
 * @param {Function} [deps.landingJobFor]   async (branch) => { id }|null — the landing join
 * @param {Function} [deps.now]             () => epoch-ms
 * @param {Function} [deps.log]             (event, meta) => void
 */
function createSelfRestartAgent(deps = {}) {
  const resolvePick = typeof deps.resolvePick === 'function' ? deps.resolvePick : null;
  const spawnOneOff = typeof deps.spawnOneOff === 'function' ? deps.spawnOneOff : null;
  const briefFor = typeof deps.briefFor === 'function' ? deps.briefFor : null;
  const ledger = deps.ledger || null;
  const effects = deps.effects || null;
  const askAgentLease = typeof deps.askAgentLease === 'function' ? deps.askAgentLease : null;
  const poolLease = typeof deps.poolLease === 'function' ? deps.poolLease : null;
  const reportIncident = typeof deps.reportIncident === 'function' ? deps.reportIncident : null;
  const machine = deps.machine && typeof deps.machine === 'object' ? deps.machine : {};
  const repoRoot = stringOf(deps.repoRoot);
  const baseRef = stringOf(deps.baseRef) || 'main';
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const readEvidence = typeof deps.readEvidence === 'function' ? deps.readEvidence : async () => null;
  const readState = typeof deps.readState === 'function' ? deps.readState : null;
  const landingJobFor = typeof deps.landingJobFor === 'function' ? deps.landingJobFor : null;
  const localLedger = deps.localLedger || createLocalAgentLedger({ dataDir: deps.dataDir, now, log });
  const notifier = deps.notifier || createAgentNotifier({
    notifyCodeRed: deps.notifyCodeRed, notifyDesktop: deps.notifyDesktop, log: console,
  });
  // The flag may be a value or a reader; a reader is re-read on every incident so a flip is live.
  const flagValue = deps.flags && Object.prototype.hasOwnProperty.call(deps.flags, 'agentEnabled')
    ? deps.flags.agentEnabled : true;
  const enabledFlag = typeof flagValue === 'function' ? flagValue : () => flagValue !== false;

  const launches = [];       // diagnostics: one row per launch (local or hub)
  const suppressed = [];     // One row per refused launch
  const handledIds = [];     // one launch per incident record ("one incident launches at most one session")
  const attemptsByKey = new Map(); // The `a<n>` attempt suffix for the debugger's names
  let lastIncident = null;
  let lastLaunch = null;
  let lastSuppressed = null;
  let launchTotal = 0;       // the true count; `launches` is bounded, so its length is not the total

  async function notify(event, row) {
    try {
      await notifier[event](row);
    } catch (error) {
      /* REPORT: an owner notice that fails is never a launch that failed — the row is already recorded */
      log('self-restart-agent.notify-failed', { level: 'warn', event, error: errText(error) });
    }
  }

  function recordSuppression(row) {
    suppressed.push(row);
    while (suppressed.length > SUPPRESSED_KEPT) suppressed.shift();
    lastSuppressed = row;
    log('self-restart-agent.suppressed', { level: 'info', key: row.key, reason: row.reason, where: row.where });
    return row;
  }

  /**
   * Is this incident a HUB HAND-OFF — i.e. did ANOTHER machine send it here over
   * the hub link? `server/init/13.js` marks such an incident `where: 'hub'` and names the machine it
   * came from (`sourceMachineId`), so the hub is launching on that member's behalf, from the hub's own
   * checkout.
   */
  function hubHandOff(incident) {
    const inc = incident && typeof incident === 'object' ? incident : {};
    return inc.where === 'hub' || !!stringOf(inc.sourceMachineId);
  }

  /**
   * ONE pool verdict, normalised. The pool ledger is the hub's own
   * `S._selfRestartOps.localAgentLease` — the SAME store a member's `selfRestart.agentLease` op writes
   * to — so counting through it is what makes AGENT_POOL_DAILY_CAP a POOL cap and not a per-process
   * one. A verdict the ledger does not name, or an unreadable ledger, is `unavailable`: fail CLOSED —
   * a cap that cannot be read is never spent.
   */
  async function takePoolLease(machineId, key, where) {
    const w = where === 'hub' ? 'hub' : 'local';
    try {
      const answer = await poolLease({ machineId: stringOf(machineId), key });
      const verdict = answer ? stringOf(answer.verdict) : '';
      if (verdict === 'granted' || verdict === 'per_key' || verdict === 'pool_cap') {
        return { verdict, where: w };
      }
      /* REPORT: a pool answer this file does not recognise is a refusal, not a grant — a cap that
         cannot be read is never spent */
      log('self-restart-agent.pool-lease-unknown', { level: 'warn', key, verdict });
      return { verdict: 'unavailable', where: 'pool' };
    } catch (error) {
      /* REPORT: a pool ledger that cannot be read refuses THIS launch rather than granting it blind —
         the next incident retries, and no cap is ever silently skipped */
      log('self-restart-agent.pool-lease-failed', { level: 'warn', key, error: errText(error) });
      return { verdict: 'unavailable', where: 'pool' };
    }
  }

  /**
   * May this incident launch? The hub's pool ledger when one answers (`askAgentLease`), else this
   * machine's own 24 h ledger. A hub verdict of `per_key`/`pool_cap` is final; `local_fallback` — or a
   * hub that cannot be reached — is exactly "no hub", and the local cap decides.
   *
   * The pool cap is POOL-WIDE. A hub that launches on a member's behalf (a hand-off
   * incident) spends the member's row in the shared ledger and nothing else — its own 1/24 h file is
   * not the member's to hold. A machine's OWN incident keeps the local order above, and then, only
   * once that has allowed a launch, also books the launch in the shared ledger so a hub's own
   * escalation can never sit outside the cap its members' launches are counted against. A refused
   * launch never reaches the pool write, so it can never leave a phantom row behind.
   */
  async function takeLease(key, at, incident) {
    const inc = incident && typeof incident === 'object' ? incident : {};
    if (poolLease && hubHandOff(inc)) {
      return takePoolLease(stringOf(inc.sourceMachineId) || stringOf(machine.id), key, 'hub');
    }
    if (askAgentLease) {
      try {
        const answer = await askAgentLease({ key });
        const verdict = answer ? stringOf(answer.verdict) : '';
        if (verdict === 'granted') return { verdict: 'granted', where: 'local' };
        if (verdict === 'per_key' || verdict === 'pool_cap') return { verdict, where: 'hub' };
      } catch (error) {
        /* REPORT: a hub that cannot be asked is "no hub" for THIS launch; the local cap then applies,
           which is the stricter of the two (AGENT_LOCAL_DAILY_CAP < AGENT_POOL_DAILY_CAP) */
        log('self-restart-agent.lease-failed', { level: 'warn', key, error: errText(error) });
      }
    }
    const rows = await localLedger.recent(at);
    if (rows.some((r) => r && r.key === key)) return { verdict: 'per_key', where: 'local' };
    if (rows.length >= AGENT_LOCAL_DAILY_CAP) return { verdict: 'pool_cap', where: 'local' };
    // This machine's own launch is also a POOL launch. Only now — after the local checks
    // have allowed it — is the shared row written, so a refusal above never books a phantom launch.
    if (poolLease) {
      const pooled = await takePoolLease(stringOf(machine.id), key, 'local');
      if (pooled.verdict !== 'granted') return pooled;
    }
    return { verdict: 'granted', where: 'local' };
  }

  /** The brief's inputs — the incident, its evidence, and the machine's own two histories. */
  async function buildBrief(incident, key, at) {
    const state = readState ? await readState() : null;
    const evidence = incident.evidenceId ? await readEvidence(incident.evidenceId) : null;
    return briefFor({
      incident,
      evidence,
      outcomes: state && Array.isArray(state.outcomes) ? state.outcomes : [],
      ledgerRows: state && Array.isArray(state.restarts) ? state.restarts : [],
      machine: {
        name: machine.name, role: machine.role, roleClass: machine.roleClass,
        platform: machine.platform, node: machine.node, build: machine.build,
        supervisor: machine.supervisor,
      },
      synthetic: incident.synthetic === true,
      reportPath: `self-restart/incident-${key.replace(/[^A-Za-z0-9._-]/g, '_')}.md`,
    });
  }

  /** The diagnostics row for one LOCAL launch, with the landing job joined by branch. */
  async function localRow(incident, run, at) {
    const pick = run && run.pick ? run.pick : (resolvePick ? await resolvePick({ agent: AGENT }) : null);
    const row = {
      incidentId: stringOf(incident.id),
      key: stringOf(incident.key),
      trigger: stringOf(incident.trigger),
      at,
      where: 'local',
      sessionId: stringOf(run && run.ctmSessionId),
      model: pick ? stringOf(pick.model) : '',
      routeId: pick ? stringOf(pick.routeId) : '',
      pickSource: pick ? stringOf(pick.source) : '',
      branch: stringOf(run && run.branch),
      landingJobId: null,
      endedAt: null,
      outcome: 'running',
    };
    if (landingJobFor && row.branch) {
      try {
        const job = await landingJobFor(row.branch);
        row.landingJobId = job ? stringOf(job.id || job.jobId) || null : null;
      } catch (error) {
        /* REPORT: an unreadable landing store leaves landingJobId null — the row is otherwise complete */
        log('self-restart-agent.landing-join-failed', { level: 'warn', branch: row.branch, error: errText(error) });
      }
    }
    return row;
  }

  /**
   * One incident in, at most one debugger session out.
   *
   * @returns {Promise<object>} the launch row, or the `agent_suppressed` row that refused it
   */
  async function onIncident(incident) {
    const inc = incident && typeof incident === 'object' ? incident : {};
    const at = now();
    const key = stringOf(inc.key);
    const incidentId = stringOf(inc.id) || `${key}:${at}`;
    const trigger = stringOf(inc.trigger);
    lastIncident = {
      id: incidentId, key, trigger, cause: stringOf(inc.cause),
      local: inc.local !== false, synthetic: inc.synthetic === true, at,
    };
    const base = { at, incidentId, key, trigger };

    // `where`. A machine that is not healthy enough to spawn hands the incident to a hub; with no
    // hub it does NOTHING — an unreachable machine is not evidence of a fault.
    const local = inc.local !== false;

    // One incident record may arrive TWICE — first as
    // `local:false` (handed to the hub), then, once the machine's own health evidence lets it spawn
    // again, as `local:true` (the judging runtime's deferred local hand-over). Key the dedup on the
    // route as well as the id, so each record gets at most ONE hub hand-off and at most ONE local
    // launch — never a second launch for the same route.
    const dedupKey = `${incidentId}:${local ? 'local' : 'hub'}`;
    if (handledIds.includes(dedupKey)) return null; // never twice for one incident record on one route
    handledIds.push(dedupKey);
    while (handledIds.length > 64) handledIds.shift();

    // The off switch stops ONLY the launch; detection, restarts and the incident all keep going.
    if (!enabledFlag()) return recordSuppression({ ...base, reason: 'flag_off', where: 'none' });
    if (!spawnOneOff || !briefFor) return recordSuppression({ ...base, reason: 'unavailable', where: 'none' });

    if (!local) {
      if (!reportIncident) return recordSuppression({ ...base, reason: 'unreachable', where: 'none' });
      let acked = null;
      try {
        acked = await reportIncident({
          id: incidentId, key, trigger, cause: stringOf(inc.cause),
          openedAt: inc.openedAt == null ? at : inc.openedAt,
          evidenceId: inc.evidenceId == null ? null : stringOf(inc.evidenceId),
          synthetic: inc.synthetic === true,
        });
      } catch (error) {
        /* REPORT: the box keeps `reported:false` and resends next tick, so a failed hand-off is
           a suppression here, never a silent loss */
        log('self-restart-agent.report-failed', { level: 'warn', key, error: errText(error) });
        return recordSuppression({ ...base, reason: 'report_failed', where: 'hub' });
      }
      const row = {
        ...base, where: 'hub', sessionId: '', model: '', routeId: '', pickSource: '',
        branch: '', landingJobId: null, endedAt: null, outcome: 'reported',
        acked: !!(acked && acked.acked),
      };
      launches.push(row);
      while (launches.length > LAUNCHES_KEPT) launches.shift();
      launchTotal += 1;
      lastLaunch = row;
      log('self-restart-agent.reported', { level: 'warn', key, acked: row.acked });
      await notify('launched', row);
      return row;
    }

    // The caps, taken BEFORE the pick so a refusal costs no resolution, worktree or prompt.
    const lease = await takeLease(key, at, inc);
    if (lease.verdict !== 'granted') {
      return recordSuppression({ ...base, reason: lease.verdict, where: lease.where || 'local' });
    }

    const attempt = (attemptsByKey.get(key) || 0) + 1;
    let brief;
    try {
      brief = await buildBrief(inc, key, at);
    } catch (error) {
      /* REPORT: a brief that cannot be built is a failed launch, not a thrown tick */
      log('self-restart-agent.brief-failed', { level: 'error', key, error: errText(error) });
      return recordSuppression({ ...base, reason: 'unavailable', where: 'local' });
    }

    let run;
    try {
      run = await spawnOneOff({
        family: FAMILY,
        workKind: WORK_KIND,
        workKeys: [key],
        repoRoot,
        baseRef,
        // The effects' prepareWorkspace derives fix-self-restart-<hash16>-a<n> from these two.
        key,
        attempt,
        title: `self-restart debugger: ${stringOf(machine.name)} ${stringOf(inc.cause)}`,
        label: `self-restart:${key}`,
        brief,
        agent: AGENT,
        landingRoot: stringOf(deps.landingRoot),
        ownerInstanceId: stringOf(machine.id),
      }, { ledger, effects });
    } catch (error) {
      // HANDLE: the door already wrote `dropped` on its own row and rethrew. The attempt is NOT spent
      // (the local ledger records only real launches), so the next incident on this key may retry.
      // The refusal CODE rides alongside `error` so a swallowed create names its real reason
      // (lib/self-restart-agent-effects.js#readRefusalCode sets `refusalCode`); never a model id.
      const code = error && typeof error === 'object' ? stringOf(error.refusalCode || error.code) : '';
      log('self-restart-agent.spawn-failed', { level: 'error', key, error: errText(error), code });
      return recordSuppression({ ...base, reason: 'unavailable', where: 'local' });
    }
    attemptsByKey.set(key, attempt);

    const row = await localRow({ ...inc, id: incidentId, key, trigger }, run, at);
    // A hub hand-off is the POOL ledger's row (the member's spend), never this
    // machine's 24 h file — booking it here too would quietly spend the HUB's own local budget, so a
    // hub that escalated three members' faults would have no room left for its own.
    if (!(poolLease && hubHandOff(inc))) await localLedger.record({ key }, at);
    launches.push(row);
    while (launches.length > LAUNCHES_KEPT) launches.shift();
    launchTotal += 1;
    lastLaunch = row;
    log('self-restart-agent.launched', {
      level: 'warn', key, sessionId: row.sessionId, model: row.model, routeId: row.routeId, branch: row.branch,
    });
    await notify('launched', row);
    return row;
  }

  /** The one-off's end raises the second owner notice (the launcher does not own the session). */
  async function noteEnded({ incidentId = '', outcome = '', at = null } = {}) {
    const row = [...launches].reverse().find((r) => r && r.incidentId === stringOf(incidentId));
    if (!row) return null;
    row.endedAt = at == null ? now() : at;
    row.outcome = stringOf(outcome) || 'ended';
    lastLaunch = row;
    await notify('ended', row);
    return row;
  }

  /**
   * The diagnostics view. `agent.launches[]` is the row list and `agent.suppressed[]` the
   * `agent_suppressed` rows; both are bounded, and the whole body is under SNAPSHOT_MAX_BYTES —
   * a launcher's state must never grow with its history.
   */
  function snapshot() {
    const agent = {
      launches: launches.slice(),
      suppressed: suppressed.slice(),
      launchCount: launchTotal,
      suppressedCount: suppressed.length,
      lastIncident,
      lastLaunch,
      lastSuppressed,
      localLedger: { path: localLedger.path || null },
      reasons: SUPPRESS_REASONS.slice(),
    };
    // Holding the pool ledger (`poolLease`) IS being the hub, so it reads as `hub: true`
    // alongside the peer link (askAgentLease/reportIncident).
    const body = { enabled: !!enabledFlag(), hub: !!(askAgentLease || reportIncident || poolLease), agent };
    let json = JSON.stringify(body);
    if (Buffer.byteLength(json, 'utf8') > SNAPSHOT_MAX_BYTES) {
      agent.launches = agent.launches.slice(-2);
      agent.suppressed = agent.suppressed.slice(-2);
      agent.reasons = [];
      json = JSON.stringify(body);
    }
    return body;
  }

  return { onIncident, snapshot, noteEnded };
}

module.exports = {
  createSelfRestartAgent,
  createLocalAgentLedger,
  createAgentNotifier,
  launchedSummary,
  endedSummary,
  FAMILY,
  WORK_KIND,
  AGENT,
  SUPPRESS_REASONS,
};
