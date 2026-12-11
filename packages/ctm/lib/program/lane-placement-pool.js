'use strict';

// Remote-lane placement
// the N-machine placement candidates — the HOME side of "which box runs this lane".
//
//   probeCandidates(...)   one parallel `program.lane_probe` per candidate box (5 s each),
//                          mapped into the SAME machine-row shape `lib/program/placement.js` scores
//   machinesFor(...)       the list the placement is handed: the local entry, plus PROBED remote
//                          entries — and only when the local box cannot take the lane itself
//
// WHY THE PROBES ARE CONDITIONAL. A probe costs up to 5 s of the EM's request, and the
// common case is a healthy local box. So the home probes NOTHING unless it must: `requested` names a
// machine that is not this one, or this box is overloaded. "A healthy box makes zero probes" is the
// acceptance test and the reason `machinesFor` — not the caller — owns the
// decision.
//
// A PROBE THAT FAILS IS A NAMED MACHINE, NEVER A SILENT DROP. A box that did not answer
// (or answered `probe_failed`) comes back as `{id, instanceId, name, remote:true, healthy:false,
// probe_code}` — a row `placement.js#filterReason` reports as `unreachable`, carrying the transport's
// own code. The EM can then read WHY the box they named was not used.
//
// NOT WIRED YET: nothing here is reached from `createLane` or `server/init/14.js`; the wiring
// that installs `machinesFor` as `deps.machines` sits behind the kill switch
// (`lib/program/remote-lanes-flag.js#remoteLanesEnabled`) — the flag is deliberately NOT read here, so
// the primitive stays a pure function of its inputs.

const { machineAllowed } = require('./placement');

/** The home-side probe deadline — "probe 5 s". */
const PROBE_DEADLINE_MS = 5000;

/**
 * Read ONE probe answer into a placement machine row.
 *
 * The transport wraps the op's own result (`{ok:true, result}` — lib/program/peer-transport.js#sendToMachine),
 * and the op result is itself `{ok:true, machine}`. Both layers are unwrapped here, and both
 * failure spellings are honoured: the TRANSPORT's (`{ok:false, code}` — a box that never answered) and
 * the OP's (`{ok:false, error:{code}}` — a box that answered `invalid_request`/`probe_failed`).
 *
 * @param {object} answer the `sendToMachine` answer
 * @param {{instanceId:string, name:string}} candidate the row the home asked about
 * @returns {object} a machine row, `healthy:false` + `probe_code` when the probe did not answer
 */
function probeRow(answer, candidate) {
  const instanceId = String((candidate && candidate.instanceId) || '');
  const name = String((candidate && candidate.name) || '');
  const failed = (code) => ({
    id: instanceId,
    ...(instanceId ? { instanceId } : {}),
    ...(name ? { name } : {}),
    // A probed machine is REMOTE by construction — it is a pool member the caller asked about, never
    // this process's own host (the local candidate is built by laneMachineFacts, id `''`).
    remote: true,
    healthy: false,
    probe_code: String(code || 'op_failed'),
  });
  if (!answer || answer.ok !== true) return failed(answer && answer.code);
  const result = answer.result && typeof answer.result === 'object' ? answer.result : null;
  if (!result || result.ok !== true) {
    const code = result && result.error && typeof result.error === 'object' ? result.error.code : '';
    return failed(code || 'probe_failed');
  }
  const machine = result.machine && typeof result.machine === 'object' ? result.machine : null;
  if (!machine) return failed('probe_failed');
  // The box's own facts win; the fields the home addressed it by are filled in only when the box could
  // not answer them, so a machine row always carries the key the placement was asked for.
  return {
    ...machine,
    ...(machine.id ? {} : { id: instanceId }),
    ...(machine.instanceId ? {} : (instanceId ? { instanceId } : {})),
    ...(machine.name ? {} : (name ? { name } : {})),
    remote: true,
  };
}

/**
 * Probe EVERY candidate box in PARALLEL (the EM waits for the slowest, not the sum) and
 * map each answer to its placement row. Never throws: a transport that rejects is a failed probe.
 *
 * @param {{programId?:string, harness?:string, repoRemoteKey?:string, homePluginsHash?:string,
 *          machines?:Array<{instanceId?:string, name?:string}>, callerSessionId?:string}} [input]
 * @param {{sendToMachine?:Function, hubBridgeBox?:object, callerSessionId?:string, deadlineMs?:number}} [deps]
 *   `sendToMachine` defaults to the peer transport itself (`lib/program/peer-transport.js`), the ONE
 *   sender — a test injects its own and asserts on the calls it receives (a spy).
 * @returns {Promise<Array<object>>} one machine row per candidate, in input order
 */
async function probeCandidates(input = {}, deps = {}) {
  const machines = Array.isArray(input.machines) ? input.machines : [];
  if (!machines.length) return [];
  const send = typeof deps.sendToMachine === 'function'
    ? deps.sendToMachine
    : (req) => require('./peer-transport').sendToMachine(req, deps.hubBridgeBox ? { hubBridgeBox: deps.hubBridgeBox } : {});
  const callerSessionId = deps.callerSessionId === undefined ? input.callerSessionId : deps.callerSessionId;
  const deadlineMs = Number.isFinite(Number(deps.deadlineMs)) && Number(deps.deadlineMs) > 0
    ? Number(deps.deadlineMs)
    : PROBE_DEADLINE_MS;
  const args = {
    program_id: String(input.programId == null ? '' : input.programId),
    harness: String(input.harness == null ? '' : input.harness),
    repo_remote_key: String(input.repoRemoteKey == null ? '' : input.repoRemoteKey),
    home_plugins_hash: String(input.homePluginsHash == null ? '' : input.homePluginsHash),
  };
  return Promise.all(machines.map(async (candidate) => {
    const req = {
      machineInstanceId: String((candidate && candidate.instanceId) || ''),
      callerSessionId: callerSessionId === undefined || callerSessionId === null ? '' : String(callerSessionId),
      op: 'program.lane_probe',
      args,
      deadlineMs,
    };
    let answer = null;
    try {
      answer = await send(req);
    } catch (error) {
      // REPORT via the row: `sendToMachine` is documented never to reject, so a reject is a wiring
      // fault — it is still this candidate's failure, never the whole placement's.
      answer = { ok: false, code: 'op_failed', message: (error && error.message) || String(error) };
    }
    return probeRow(answer, candidate);
  }));
}

/**
 * The machine list ONE placement is decided over — `[local, ...probed remotes]`.
 *
 * The rule, and the only two reasons to spend a probe:
 *   1. `requested` names a machine that is not THIS one (the allow-list match: `id`, `instanceId`
 *      or `name` — so a home named by its own display name still costs zero probes), or
 *   2. this box is overloaded (`isOverloaded` — load1/cores ≥ 1.0 or no free test slot), so a remote
 *      is the only way the lane runs now.
 *
 * @param {{local?:object, requested?:string, localOverloaded?:boolean, candidates?:Array,
 *          programId?:string, harness?:string, repoRemoteKey?:string, homePluginsHash?:string}} [input]
 * @param {object} [deps] as `probeCandidates`
 * @returns {Promise<Array<object>>} the local row alone, or the local row followed by the probed ones
 */
async function machinesFor(input = {}, deps = {}) {
  const local = input.local && typeof input.local === 'object' ? input.local : null;
  const requested = String(input.requested == null ? '' : input.requested).trim();
  const candidates = Array.isArray(input.candidates) ? input.candidates : [];
  const namesThisBox = requested ? machineAllowed(local || {}, [requested]) : false;
  const mustProbe = (requested !== '' && !namesThisBox) || input.localOverloaded === true;
  if (!mustProbe) return local ? [local] : [];
  const probed = await probeCandidates({
    programId: input.programId,
    harness: input.harness,
    repoRemoteKey: input.repoRemoteKey,
    homePluginsHash: input.homePluginsHash,
    machines: candidates,
    callerSessionId: input.callerSessionId,
  }, deps);
  return local ? [local, ...probed] : probed;
}

module.exports = {
  probeCandidates,
  machinesFor,
  probeRow,
  PROBE_DEADLINE_MS,
};
