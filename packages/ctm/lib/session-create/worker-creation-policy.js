'use strict';

const queuePolicy = require('../queue-session-policy');
const { resolveNamedMcpServers } = require('./worker-mcp-servers');

function _resolveWorkerOptions(opts, cfg) {
  const allowedTools = Array.isArray(opts.allowedTools) && opts.allowedTools.length
    ? opts.allowedTools
    : (cfg?.worker?.allowedTools || undefined);
  const mcpServerNames = Array.isArray(opts.mcpServers) && opts.mcpServers.length
    ? opts.mcpServers
    : (Array.isArray(cfg?.worker?.mcpServers) ? cfg.worker.mcpServers : undefined);
  const inheritUserSettings = typeof opts.inheritUserSettings === 'boolean'
    ? opts.inheritUserSettings
    : (typeof cfg?.worker?.inheritUserSettings === 'boolean' ? cfg.worker.inheritUserSettings : undefined);
  return { allowedTools, mcpServerNames, inheritUserSettings };
}

/**
 *
 * The ctm-chrome mount for a `browser: true` worker, resolved HERE rather than inline in
 * delegate-worker.js (whose `createWorkerSession` is a function-size-frozen function and must not
 * grow). Mints the worker's token FILE, derives the worker's browser grant from its lead's
 * live grant, and builds the mount spec. A derivation refusal NEVER blocks the launch: the
 * mount still ships and the caller records `browser: { granted:false, code }` on the response.
 *
 * @returns {Promise<{mount: object|null, browser: {granted:boolean, code?:string}|null}>}
 */
async function _prepareChromeDoor({ opts, deps, workerId, callerAuthority }) {
  if (!opts || opts.browser !== true || !workerId) return { mount: null, browser: null };
  const { resolveWorkerChrome } = require('../chrome-door/worker-grant');
  const resolved = await resolveWorkerChrome({
    workerSessionId: workerId,
    leadSessionId: String((callerAuthority && callerAuthority.parent_ctm_session_id) || ''),
    origins: opts.browserOrigins,
    deps: deps.chrome || {},
  });
  return { mount: resolved.mount, browser: resolved.browser };
}

// The PROBE DOOR's
// grant state for this worker. Mirrors `_prepareChromeDoor` above -- the decision is resolved HERE
// (not inline in delegate-worker.js, whose `createWorkerSession` is function-size-frozen) -- and it is
// recorded as ONE field on the worker's launch record (`launch_json.probeDoor`), beside the chrome
// door's own `browser` fact, so a later reader can read whether the door was offered.
//
// Three outcomes, and the FLAG is read first, so `CTM_PROBE_DOOR=0` records and renders NOTHING at
// all -- argv, MCP server list and brief stay byte-identical to a main launch without the door:
//
//   flag off (`CTM_PROBE_DOOR=0`)  -> `{ mount: null, door: null }`
//   harness mounts no MCP servers  -> `{ mount: null, door: { mounted:false, reason:'harness_without_mcp' } }`
//   harness mounts MCP servers     -> a minted `ctm-probe` mount + `{ mount, door: { mounted:true } }`
//
// A MINT FAILURE IS NEVER A LAUNCH FAILURE: a failed `mintProbeToken` degrades to
// `{ mounted:false, reason:'mint_failed' }`; the worker still launches, its brief saying the door is
// unavailable (worker-brief.js#probeDoorSentence). The mount is CONSUMED by
// `lib/create/resolve-launch-params.js` through `opts.probe` (claude MCP map + allow-list for BOTH
// profiles, codex `-c mcp_servers.ctm-probe.*`, dsh ACP map) -- never through this function's
// `mcpServers` map, which is the caller's own named-server set.
// Every harness whose launch path places an MCP server in the child: claude (--mcp-config), codex
// (the `-c mcp_servers.*` dotted keys, after its empty-table pin) and dsh (the ACP map) — the three
// resolveWorkerLaunchParams branches this mount rides. A fourth harness added later is deliberately
// NOT in this set until its branch consumes `opts.probe`, so it records `harness_without_mcp` rather
// than silently serving a worker a door it cannot reach.
const PROBE_MCP_HARNESSES = Object.freeze(['claude', 'codex', 'dsh']);

/**
 * @param {{ agent: string, workerId?: string, probe?: { mintProbeToken?: Function } }} input
 *   `probe.mintProbeToken` is an injected seam (defaults to the process-wide
 *   `lib/lane-probe/tokens.js#mintProbeToken`) so a test can drive a real mkdtemp store instead of
 *   CTM's own data dir.
 * @returns {Promise<{ mount: object|null, door: {mounted: boolean, reason?: string}|null }>}
 *   `mount` is the `ctm-probe` stdio mount `resolve-launch-params.js` places in the harness's MCP
 *   server list; `door` is the fact recorded on the launch record -- null when the flag is off, so a
 *   flag-off launch records and renders NOTHING at all.
 */
async function _prepareProbeDoor({ agent, workerId, probe = {} }) {
  const { probeDoorEnabled } = require('../lane-probe/flags');
  if (!probeDoorEnabled()) return { mount: null, door: null };
  if (!PROBE_MCP_HARNESSES.includes(agent)) return { mount: null, door: { mounted: false, reason: 'harness_without_mcp' } };
  const mint = typeof probe.mintProbeToken === 'function'
    ? probe.mintProbeToken
    : require('../lane-probe/tokens').mintProbeToken;
  const { buildProbeMount } = require('../lane-probe/mount');
  try {
    const minted = await mint(String(workerId || ''));
    return { mount: buildProbeMount({ tokenPath: (minted && minted.file) || '' }), door: { mounted: true } };
  } catch (error) {
    // REPORT: the door is unavailable for this worker (flag on, harness mounts MCP, mint failed). The
    // launch continues -- the worker's brief says the door is unavailable, and no capability file was
    // written.
    console.warn(`[lane-probe] probe token mint failed for ${workerId}: ${error && error.message ? error.message : error}`);
    return { mount: null, door: { mounted: false, reason: 'mint_failed' } };
  }
}

async function prepareWorkerCreation({ opts, cwd, agent, deps, callerAuthority, warnIgnoredConcurrencyKey, DelegateError }) {
  const queueOrigin = await queuePolicy.workerOrigin(callerAuthority.parent_ctm_session_id, deps.dbModule);
  // A delegated worker's model is the caller's request, never a queue substitution.
  // `undefined` reaches the existing route/default resolver unchanged; a queue parent confers
  // provenance, never a model rule.
  const requestModel = opts.model;
  const cfg = deps.findProjectConfig(cwd);
  warnIgnoredConcurrencyKey(cfg);
  const { allowedTools, mcpServerNames, inheritUserSettings } = _resolveWorkerOptions(opts, cfg?.data);
  let mcpServers = {};
  if (mcpServerNames && mcpServerNames.length) {
    const resolved = await resolveNamedMcpServers(mcpServerNames, { cwd, homedir: deps.homedir });
    if (resolved.missing.length) throw new DelegateError('mcp_server_unknown', 400, `unknown MCP server name(s): ${resolved.missing.join(', ')}`);
    mcpServers = resolved.mcpServers;
  }
  const settingSources = inheritUserSettings === true ? ['user', 'project', 'local'] : ['project', 'local'];
  const chromeDoor = await _prepareChromeDoor({ opts, deps, workerId: opts.workerId, callerAuthority });
  const probeDoor = await _prepareProbeDoor({ agent, workerId: opts.workerId, probe: deps.probe });
  return { cfg, allowedTools, mcpServerNames, inheritUserSettings, mcpServers, settingSources, queueOrigin, requestModel, chromeMount: chromeDoor.mount, browserGrant: chromeDoor.browser, probeMount: probeDoor.mount, probeDoor: probeDoor.door };
}

async function createSessionWithOrigin({ deps, parentId, origin }, spec) {
  const create = async () => {
    const created = await deps.createSession(spec);
    if (origin) {
      const live = deps.getSession(spec.id) || created;
      if (live?._startupPersistence && await live._startupPersistence !== true) {
        throw queuePolicy.refusal('queue_origin_persistence_failed');
      }
    }
    return created;
  };
  return origin ? queuePolicy.runWorker({ sessionId: spec.id, parentId, db: deps.dbModule, launch: queuePolicy.captureWorkerLaunch(spec) }, create) : create();
}

module.exports = { resolveWorkerOptions: _resolveWorkerOptions, prepareWorkerCreation, createSessionWithOrigin };
