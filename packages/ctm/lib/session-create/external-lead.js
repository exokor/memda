'use strict';

// the
// one module a lead CTM did NOT start is named, verified and given a posture in.
//
// A Claude Code or Codex session launched outside CTM has no CTM session id, so it identifies
// itself by its own provider session id (`ext:<harness>:<provider_id>`) and, on the two routes that
// create or resume a worker, by a claim about its own process (`caller_lead`). turns that claim
// into evidence: the pid must be alive, the real uid must equal this process's, `detectAgentType`
// must agree with the id's harness, the process cwd must realpath to the claimed cwd, and neither
// the named process nor any ancestor may be a live worker (a worker cannot become an ext: lead by
// launching `claude -p`).
// derives the posture from that evidence -- a Claude lead's own settings layers, a Codex lead's
// rollout turn context (read by the caller through readLeadPosture) -- and always fails toward
// CONFINEMENT, never escape.
//
// This module owns no CTM session map and requires nothing back into delegate-worker.js (no require
// cycle): the resolver it delegates to is passed IN by its caller. Every read is async (main-thread
// lint): the process-table read and the current-user read both go through the packages/shared/platform seam
// rather than any POSIX-only call spelled here.

const os = require('node:os');
const path = require('node:path');
const fsp = require('node:fs/promises');
const { detectAgentType } = require('../agent-capabilities');
// The platform seam owns the process-table read and the current-user id
// -- so no raw reader is spelled in this module.
const { readProcessFacts } = require('@memda/shared/platform/proc-info.js');
const { currentUserKey } = require('@memda/shared/platform/secure-fs.js');

// The one shape an external lead id can take. provider_id is deterministic (a codex resume or
// the same Claude session keeps ownership of its workers).
const EXTERNAL_LEAD_ID_RE = /^ext:(claude|codex):[0-9A-Za-z][0-9A-Za-z-]{7,127}$/;
// (e): how far up the ppid chain a worker's ancestor may hide.
const MAX_ANCESTRY = 64;
const LOOPBACK_REMOTES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const MANAGED_SETTINGS = {
  linux: '/etc/claude-code/managed-settings.json',
  darwin: '/Library/Application Support/ClaudeCode/managed-settings.json',
};

/** @returns {{ harness: 'claude'|'codex', providerId: string } | null} */
function parseExternalLeadId(id) {
  const raw = String(id == null ? '' : id).trim();
  const match = /^ext:(claude|codex):(.+)$/.exec(raw);
  if (!match || !EXTERNAL_LEAD_ID_RE.test(raw)) return null;
  return { harness: match[1], providerId: match[2] };
}

/** An ext: caller is local-only. `req.socket.remoteAddress` is loopback on this box. */
function isLoopbackRemote(req) {
  const address = req && req.socket && typeof req.socket.remoteAddress === 'string' ? req.socket.remoteAddress : '';
  return LOOPBACK_REMOTES.has(address);
}

function _unverified(failed) {
  return { ok: false, code: 'caller_unresolved', reason: 'external_evidence_unverified', failed };
}

/**
 * . Async, never throws. `proc` is injectable for tests
 *   { platform, readProc(pid) -> {uid, ppid, argv[], cwd, startTime} | null, listWorkerPids() -> Set,
 *     currentUserKey() -> Promise<string>|string }
 * A readProc that returns null means "no such process" (pid_dead); one that throws is an unreadable
 * read -- except a throw carrying `code:'platform_unsupported'`, which is the platform refusal.
 * Checks run in the listed order and stop at the first refusal.
 * @returns {Promise<{ok:true, lead:{id,harness,pid,cwd,argv}} | {ok:false, code, reason?, failed?}>}
 */
async function verifyExternalLeadEvidence({ id, callerLead, proc } = {}) {
  const parsed = parseExternalLeadId(id);
  const lead = callerLead && typeof callerLead === 'object' ? callerLead : null;
  // (0) the claim's own shape -- a malformed claim is unreadable, never a looser read.
  const claimOk = !!(parsed && lead
    && typeof lead.harness === 'string' && lead.harness === parsed.harness
    && Number.isInteger(lead.pid) && lead.pid > 1
    && typeof lead.cwd === 'string' && path.isAbsolute(lead.cwd));
  if (!claimOk) return _unverified('unreadable');
  const platform = proc && proc.platform;
  if (platform !== 'linux' && platform !== 'darwin') return _unverified('platform_unsupported');

  // (a)/(b) the process is alive and its real uid is ours.
  let info = null;
  try { info = await proc.readProc(lead.pid); }
  catch (error) {
    return _unverified(error && error.code === 'platform_unsupported' ? 'platform_unsupported' : 'unreadable');
  }
  if (!info || typeof info !== 'object') return _unverified('pid_dead');
  let uid;
  try { uid = await proc.currentUserKey(); } catch { return _unverified('unreadable'); }
  if (String(info.uid) !== String(uid)) return _unverified('uid_mismatch');

  // The claim binds to a start-time token, so a pid REUSED between the
  // claim and this read cannot pass as the lead. A claim with no token, or a live read that cannot
  // produce one, FAILS CLOSED -- the token is the whole point, so "unreadable" is a refusal, never
  // a skipped check.
  if (typeof lead.start_time !== 'string' || !lead.start_time
    || typeof info.startTime !== 'string' || !info.startTime) {
    return _unverified('start_time_unreadable');
  }
  if (lead.start_time !== info.startTime) return _unverified('start_time_mismatch');

  // (c) the argv names the harness the id claims.
  const argv = Array.isArray(info.argv) ? info.argv.filter((item) => typeof item === 'string') : [];
  if (detectAgentType(argv.join(' ')) !== parsed.harness) return _unverified('harness_mismatch');

  // (d) the process cwd realpaths to the claimed cwd (a symlinked inside-tree cwd cannot widen scope).
  const realProcCwd = await _realpathOrNull(info.cwd);
  const realLeadCwd = await _realpathOrNull(lead.cwd);
  if (!realProcCwd || !realLeadCwd || realProcCwd !== realLeadCwd) return _unverified('cwd_mismatch');

  // (e) the named process or any ancestor, up to 64 levels, is a live worker session's pid.
  let workerPids;
  try {
    const listed = proc.listWorkerPids();
    workerPids = listed instanceof Set ? listed : new Set(Array.isArray(listed) ? listed : []);
  } catch { return _unverified('unreadable'); }
  if (workerPids.has(Number(lead.pid))) return { ok: false, code: 'worker_nesting_refused' };
  let current = Number(info.ppid);
  for (let depth = 0; depth < MAX_ANCESTRY && Number.isInteger(current) && current > 1; depth += 1) {
    if (workerPids.has(current)) return { ok: false, code: 'worker_nesting_refused' };
    let ancestor = null;
    try { ancestor = await proc.readProc(current); } catch { break; /* expected: an unreadable ancestor ends the walk -- nothing above it can be proven a worker */ }
    if (!ancestor || !Number.isInteger(Number(ancestor.ppid))) break;
    current = Number(ancestor.ppid);
  }

  return { ok: true, lead: { id: String(id), harness: parsed.harness, pid: lead.pid, cwd: realLeadCwd, argv, start_time: lead.start_time } };
}

async function _realpathOrNull(p) {
  try { return await fsp.realpath(String(p)); } catch { return null; /* expected: an unresolvable path cannot prove a match */ }
}

/**
 * (Claude). Async fs only. `argv` is the verified lead argv (the `--settings` value lives there).
 * Any layer with `sandbox.enabled === true` confines the workers; a present-but-unreadable/non-JSON
 * layer confines them as unknown_default; otherwise the lead has no CTM sandbox ("none", parity with
 * today's ctm_launch answer for an unsandboxed Claude lead).
 * @returns {Promise<{source, sandbox, network, allowedDomains, cwd, writableRoots, reason?}>}
 */
async function readExternalClaudePosture({ cwd, argv, home = os.homedir(), platform = process.platform, fsp: fspMod = fsp } = {}) {
  const layers = _settingsLayers({ cwd, argv, home, platform });
  let enabled = false;
  let unreadable = false;
  for (const layer of layers) {
    const read = await _readSettingsLayer(layer, fspMod);
    if (read.missing) continue;
    if (read.error) unreadable = true;
    else if (read.value && read.value.sandbox && read.value.sandbox.enabled === true) enabled = true;
  }
  if (unreadable) {
    return { source: 'unknown_default', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd, reason: 'settings_unreadable', writableRoots: [] };
  }
  return enabled
    ? { source: 'external_claude_settings', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd, writableRoots: [] }
    : { source: 'external_claude_settings', sandbox: 'none', network: 'on', allowedDomains: null, cwd, writableRoots: [] };
}

function _settingsLayers({ cwd, argv, home, platform }) {
  const managed = MANAGED_SETTINGS[platform] || MANAGED_SETTINGS.linux;
  const projectCwd = typeof cwd === 'string' && cwd ? cwd : '';
  const layers = [
    { file: managed },
    { file: path.join(String(home), '.claude', 'settings.json') },
  ];
  if (projectCwd) {
    layers.push({ file: path.join(projectCwd, '.claude', 'settings.json') });
    layers.push({ file: path.join(projectCwd, '.claude', 'settings.local.json') });
  }
  const argLayer = _settingsArgLayer(argv);
  if (argLayer) layers.push(argLayer);
  return layers;
}

// The `--settings` argv value is inline JSON when it starts with `{`, else a file path. Both
// `--settings X` and `--settings=X` are accepted; an absent/blank value adds no layer.
function _settingsArgLayer(argv) {
  const list = Array.isArray(argv) ? argv.filter((item) => typeof item === 'string') : [];
  const eq = list.find((item) => item.startsWith('--settings='));
  const value = eq !== undefined
    ? eq.slice('--settings='.length)
    : (() => { const at = list.indexOf('--settings'); return at !== -1 && at + 1 < list.length ? list[at + 1] : null; })();
  if (typeof value !== 'string' || !value.trim()) return null;
  return value.trim().startsWith('{') ? { inline: value } : { file: value };
}

async function _readSettingsLayer(layer, fspMod) {
  let text;
  if (layer.inline !== undefined) text = layer.inline;
  else {
    try { text = await fspMod.readFile(layer.file, 'utf8'); }
    catch (error) {
      if (error && error.code === 'ENOENT') return { missing: true };
      return { error: true };
    }
  }
  let value;
  try { value = JSON.parse(text); }
  catch { return { error: true }; /* expected: a present, non-JSON settings layer is unreadable */ }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: true };
  return { value };
}

/**
 * . Today's resolveParentCtmSessionId answer when it resolves; otherwise the ext: id when it
 * matches EXTERNAL_LEAD_ID_RE; otherwise unresolved. `resolveParent` is the caller's own
 * resolveParentCtmSessionId, injected so this module never requires delegate-worker.js back.
 * @returns {{ parent_ctm_session_id: string, parent_resolution: 'live'|'owner'|'external'|'unresolved' }}
 */
function resolveDelegateLead(deps, input, resolveParent) {
  if (typeof resolveParent === 'function') {
    const base = resolveParent(deps, input);
    if (base && base.parent_ctm_session_id) return base;
  }
  const raw = String(input == null ? '' : input).trim();
  if (EXTERNAL_LEAD_ID_RE.test(raw)) return { parent_ctm_session_id: raw, parent_resolution: 'external' };
  return { parent_ctm_session_id: '', parent_resolution: 'unresolved' };
}

/**
 * The default proc: async process-table reads for plus the live-worker pid set for (e).
 * Both reads go through the platform seam: `readProcessFacts` owns the process-table read (the
 * kernel's own entries on Linux, one program-per-question on darwin) and `currentUserKey` owns the
 * current-user id. `deps` supplies the worker-pid evidence.
 */
function defaultProc(deps) {
  const platform = process.platform;
  return {
    platform,
    currentUserKey: () => currentUserKey({ platform }),
    readProc: (pid) => readProcessFacts(pid, { platform }),
    listWorkerPids: () => _listWorkerPids(deps),
  };
}

// The pids of live worker sessions. Every worker has a worker_sessions row (written in the
// same transaction as its session); its LIVE session object carries the pid. A `deps.listSessions`
// (if the caller injects one) also catches a live agentRole==='worker' session directly.
//
// Hardening: a read that THROWS here must NOT look like "no workers" (the fail-open the
// nesting guard must never take). Every read propagates its throw, and a deps with no enumerator at
// all (neither `listSessions` nor `dbModule.listLiveWorkerSessions`) throws too -- "no way to
// enumerate workers" is unreadable, never an empty set. `verifyExternalLeadEvidence` maps the throw
// to `external_evidence_unverified` / `failed:'unreadable'`.
function _listWorkerPids(deps) {
  const pids = new Set();
  const hasListSessions = !!(deps && typeof deps.listSessions === 'function');
  const hasLiveWorkers = !!(deps && deps.dbModule && typeof deps.dbModule.listLiveWorkerSessions === 'function');
  if (!hasListSessions && !hasLiveWorkers) throw new Error('no worker-session enumerator');
  if (hasListSessions) {
    const sessions = deps.listSessions() || [];
    for (const session of Array.isArray(sessions) ? sessions : []) {
      if (!session || !Number.isInteger(session.pid) || session.pid <= 1) continue;
      const isWorker = session.agentRole === 'worker'
        || !!(deps.dbModule && typeof deps.dbModule.getWorkerSession === 'function' && deps.dbModule.getWorkerSession(session.id));
      if (isWorker) pids.add(session.pid);
    }
  }
  if (hasLiveWorkers) {
    const rows = deps.dbModule.listLiveWorkerSessions() || [];
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = row && row.ctm_session_id;
      if (!id || typeof deps.getSession !== 'function') continue;
      const session = deps.getSession(id);
      if (session && Number.isInteger(session.pid) && session.pid > 1) pids.add(session.pid);
    }
  }
  return pids;
}

module.exports = {
  EXTERNAL_LEAD_ID_RE,
  parseExternalLeadId,
  isLoopbackRemote,
  verifyExternalLeadEvidence,
  readExternalClaudePosture,
  resolveDelegateLead,
  defaultProc,
};
