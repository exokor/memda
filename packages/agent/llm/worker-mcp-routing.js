'use strict';

const path = require('node:path');
const { HARNESS_AGENT } = require('../lib/harness-agent');
// The ONE CTM-leg classifier; the ONE resumable-wait tool map and its budget
// policy, shared with the stdio proxy and the landing wait handler. Re-exported below unchanged.
const { asCtmUnreachable, RESUMABLE_WAIT_TOOLS, normalizeWaitToolBudget } = require('../lib/mcp-resumable-wait');
// The ONE owner of the external (non-CTM) lead id shape and its derivation.
const { EXTERNAL_LEAD_TOOLS, EXTERNAL_EVIDENCE_TOOLS, resolveExternalLead } = require('./external-lead-identity');
const { getDataDir } = require('../lib/ctm-data-dir');

function _inputError(error, detail) {
  const wrapped = new Error(JSON.stringify({ error, detail }));
  wrapped.code = error;
  return wrapped;
}

function normalizeWorkerExecutionOptions(args = {}) {
  const suppliedAgent = args.agent !== undefined && args.agent !== null;
  const suppliedHarness = args.harness !== undefined && args.harness !== null;
  // The harness -> agent map is lib/harness-agent.js's HARNESS_AGENT, shared with
  // the stats read; an own-property check keeps a non-key like 'constructor' out (it would otherwise
  // read a prototype member and slip past the harness_invalid refusal below).
  const harnessAgent = typeof args.harness === 'string' && Object.prototype.hasOwnProperty.call(HARNESS_AGENT, args.harness) ? HARNESS_AGENT[args.harness] : null;
  if (suppliedHarness && !harnessAgent) throw _inputError('harness_invalid', 'harness must be claude-code, codex-cli or dsh-acp');
  if (suppliedAgent && !['claude', 'codex', 'dsh'].includes(args.agent)) throw _inputError('agent_invalid', 'agent must be claude, codex or dsh');
  if (suppliedAgent && harnessAgent && args.agent !== harnessAgent) throw _inputError('harness_conflict', 'agent and harness select different worker CLIs');

  const agent = harnessAgent || (suppliedAgent ? args.agent : 'claude');
  const harness = suppliedHarness ? args.harness : agent === 'codex' ? 'codex-cli' : agent === 'dsh' ? 'dsh-acp' : 'claude-code';
  const suppliedProfile = args.worker_profile ?? args.workerProfile;
  const workerProfile = suppliedProfile === undefined ? 'implementation' : suppliedProfile;
  if (!['legacy', 'implementation', 'review'].includes(workerProfile)) {
    throw _inputError('worker_profile_invalid', 'worker_profile must be legacy, implementation or review');
  }
  return { agent, harness, workerProfile };
}

// A caller-supplied value is only ever a claim, so the
// explicit path stays (the HTTP transport still accepts it for operators and dev
// probes, bearer-gated), but the DAEMON never substitutes its own identity:
// with nothing (or a blank) supplied this returns '' and CTM's refusal
// (`caller_unresolved`) answers. The stdio proxy keeps the env resolution —
// resolveCallerParentAgentSessionId below (`CODEX_THREAD_ID || CTM_SESSION_ID`),
// used only by the caller-side process — only the daemon-side fallback is gone.
function resolveDelegateParentAgentSessionId(explicitValue, isExplicit = false) {
  if (isExplicit) {
    if (typeof explicitValue !== 'string') throw new Error('parent_agent_session_id must be a string');
    if (explicitValue.length > 160) throw new Error('parent_agent_session_id must be at most 160 characters');
    if (/[\x00-\x1f\x7f]/.test(explicitValue)) throw new Error('parent_agent_session_id must not contain control characters');
    const parentId = explicitValue.trim();
    if (parentId) return parentId;
  }
  return '';
}

// The caller identity rides
// memda_delegate_implementation, memda_worker_wait and memda_resume_worker. The proxy's
// env-resolved identity ALWAYS wins over any supplied value when it resolved one — a
// supplied value survives only when the env resolved nothing (then CTM refuses
// downstream with caller_unresolved).
const CALLER_CONTEXT_TOOLS = new Set(['memda_delegate_implementation', 'memda_worker_wait', 'memda_resume_worker', 'memda_stop_worker']);

// The three simple memory tools. They are the ONLY tools that must not
// merely prefer the proxy identity over a supplied one but REFUSE to work without it: a memory call
// reads and writes the caller's own session/repository scope, so the id decides whose private notes
// are touched. They join CALLER_CONTEXT_TOOLS (the bearer-gated HTTP door) and, unlike every
// other caller-identity tool, a call that resolved no proxy identity has any supplied
// `parent_agent_session_id` STRIPPED here -- the handler then sees no caller at all and refuses
// (`caller_unresolved`) instead of acting as whichever session the model named.
const MEMORY_CALLER_TOOLS = new Set(['memda_memory_recall', 'memda_memory_read', 'memda_memory_record']);
CALLER_CONTEXT_TOOLS.add('memda_memory_recall');
CALLER_CONTEXT_TOOLS.add('memda_memory_read');
CALLER_CONTEXT_TOOLS.add('memda_memory_record');

// The three read-only GitHub tools. They resolve the caller's
// account FROM CTM's session binding, so a model-supplied `parent_agent_session_id` is never an
// authorization: the proxy's resolved identity always OVERWRITES it, and when the proxy resolved
// nothing the field is set to the EXPLICIT blank string (see attachDelegateCallerContext) — the
// service refuses that as an untrusted identity rather than reading it as a callerless client.
const GITHUB_CALLER_TOOLS = new Set(['memda_github_accounts', 'memda_github_read', 'memda_github_search']);
CALLER_CONTEXT_TOOLS.add('memda_github_accounts');
CALLER_CONTEXT_TOOLS.add('memda_github_read');
CALLER_CONTEXT_TOOLS.add('memda_github_search');

// The four landing
// tools take the SAME caller identity the delegate tools do (the stdio proxy's env-resolved
// CODEX_THREAD_ID || CTM_SESSION_ID, injected as `parent_agent_session_id`), so `session` can
// default to the caller's CTM session id. They are deliberately NOT in CALLER_CONTEXT_TOOLS: that
// set is the bearer-gated HTTP door, and these are read-mostly surface every harness must
// reach -- landing status/conflicts/wait are read-only, and land submit is already loopback-gated by
// CTM's own auth rules. `memda_context_hint` rides here too: the caller line is appended for the
// caller's session, so the hint needs the caller identity.
const LANDING_CALLER_TOOLS = new Set([
  'memda_landing_status', 'memda_landing_submit', 'memda_landing_wait', 'memda_landing_conflicts', 'memda_landing_owner_merge',
  'memda_context_hint',
]);

// The hub-bridge tools ask the hub
// that drives THIS session to act, and the hub binds every request to the caller's own session
// (caller_session_not_on_machine otherwise), so they need the same injected caller identity. Not in
// CALLER_CONTEXT_TOOLS: the box CTM route they reach is loopback-gated, not bearer-gated.
const HUB_BRIDGE_CALLER_TOOLS = new Set([
  'hub_session_read', 'hub_read_file', 'hub_list', 'hub_exec', 'hub_mcp_list_tools', 'hub_mcp_call',
  'hub_put_file',
  // The
  // typed state read is bound to the caller's own session exactly as the other hub_* tools are.
  'hub_machine_state',
  // The owner-presence read rides the same lane — its `presence.read` relay leg needs the caller identity.
  'memda_owner_presence',
]);

// The one gate the identity injection consults: the bearer-gated caller-context tools plus the
// landing and hub-bridge surfaces above.
// The owner-grant tools act as the caller (the EM requests,
// the grantee lane checks/consumes); CTM matches the injected id against the grant's grantee.
const PROGRAM_GRANT_CALLER_TOOLS = new Set([
  'memda_program_grant_request', 'memda_program_grant_check', 'memda_program_grant_consume', 'memda_program_grant_revoke',
  // The
  // publication-hold door acts as the caller too — CTM resolves the EM (and refuses `not_em`) from the
  // injected id, which the tool sends as both the `X-CTM-Session-Id` header and the body's `session`.
  'memda_program_publication_hold',
]);
// The ten program doors act as the caller too — CTM
// resolves the EM/TL from the injected id (lib/api/programs.js#callerSessionIdOf), so a blank
// identity would answer `not_em` for every one of them.
const PROGRAM_CALLER_TOOLS = new Set([
  'memda_program_start', 'memda_program_board', 'memda_program_lane_create', 'memda_program_staffing_set',
  'memda_program_report', 'memda_program_lane_message', 'memda_program_lane_answer', 'memda_program_lane_approval', 'memda_program_lane_denial', 'memda_program_lane_hub_access', 'memda_program_lane_key', 'memda_program_lane_end', 'memda_program_lane_resume', 'memda_program_ruling_add',
  'memda_program_ruling_revoke', 'memda_program_adopt',
  // The EM-only follow-up door acts as the
  // caller too — CTM resolves the EM (and refuses `not_em`) from the injected id.
  'memda_program_followup',
  // The model-change door acts as the caller too.
  'memda_program_lane_model',
  // The EM-only lane-trial door acts as the caller —
  // CTM resolves the program's EM from the injected session id.
  'memda_program_trial',
  // The checkpoint door acts as the caller too — CTM resolves the caller's own
  // lane + enrollment from the injected session id, so a blank identity could never be an arm-B lead.
  'memda_checkpoint_review',
  // The per-program lane SUGGESTION acts as the caller — CTM resolves the
  // program's EM (or the owner) from the injected id.
  'memda_program_lane_suggestion',
  // The batch doors — a hand-in is authorised by the caller being THAT lane's TL, so
  // the identity must ride with the call.
  'memda_program_handin', 'memda_program_batch_close', 'memda_program_batch_status',
  // The program end door is EM-only,
  // and CTM resolves that EM — and the program it ends — from the injected id, never an argument.
  'memda_program_end',
  // The three owner-question doors act as the caller — CTM takes the asking session from the injected
  // id (lib/api/programs.js#callerSessionIdOf), so a blank identity could not open, close or list
  // anyone's question.
  'memda_owner_question_open', 'memda_owner_question_close', 'memda_owner_questions',
]);
// The /sa watch doors are EM-only and
// CTM resolves that EM from the injected id (lib/api/session-asks.js#callerSessionIdOf), so they need
// the identity too — never an argument.
// The usage-limit report acts as the caller too —
// CTM resolves the caller's own program from the injected session id to join the board's lanes.
const PROGRAM_WATCH_CALLER_TOOLS = new Set(['memda_program_watch', 'memda_program_unwatch']);
const PROGRAM_USAGE_LIMIT_CALLER_TOOLS = new Set(['memda_program_usage_limit']);

// The four session ask/reply tools act as the caller on both sides — the ask
// records who asked, and the reply/wait rows refuse anyone but the ask's target/owner — so a blank
// identity would answer `caller_unresolved` for every one of them.
const SESSION_ASK_CALLER_TOOLS = new Set([
  'memda_session_ask', 'memda_session_reply', 'memda_session_asks', 'memda_session_ask_wait',
]);
// The owner-words tools: each one proves (or scopes) its input against THE CALLER'S OWN retained
// human prompts through lib/agent-memory-tools#callerSessionId, which reads only
// `parent_agent_session_id` (or a transport context the stdio door never sets). Without the proxy
// injecting the identity, every call from a stdio client answered `caller_unresolved` — a live EM's
// `memda_routing_rule set` was refused while its program tools, on this list, resolved the same
// session. Like the memory tools, the caller is never an argument here: the proxy identity always
// wins, and a supplied claim is stripped when the proxy resolved none. Not in CALLER_CONTEXT_TOOLS
// (the bearer-gated HTTP door is unchanged).
const OWNER_WORDS_CALLER_TOOLS = new Set([
  'memda_routing_rule', 'memda_writing_rule', 'memda_writing_check', 'memda_claim_state', 'memda_fact',
]);
const CALLER_IDENTITY_TOOLS = new Set([...CALLER_CONTEXT_TOOLS, ...LANDING_CALLER_TOOLS, ...HUB_BRIDGE_CALLER_TOOLS, ...PROGRAM_GRANT_CALLER_TOOLS, ...PROGRAM_CALLER_TOOLS, ...PROGRAM_WATCH_CALLER_TOOLS, ...PROGRAM_USAGE_LIMIT_CALLER_TOOLS, ...SESSION_ASK_CALLER_TOOLS, ...GITHUB_CALLER_TOOLS, ...OWNER_WORDS_CALLER_TOOLS]);

// The two LAUNCH tools -- the ones that
// start a worker as a side effect. They differ from the other caller-context tools twice:
// their proxy deadline must outlast the daemon's own CTM fetch deadline
// (mcp-server.js: `args.timeout_ms || 30000`, delegate and resume), and the proxy copies
// the lead's own tool-call id out of the request `_meta` for them.
const LAUNCH_TOOLS = new Set(['memda_delegate_implementation', 'memda_resume_worker']);
// 30000 (the daemon's CTM fetch deadline, mcp-server.js delegate/resume) + 5000, so the
// daemon's answer lands before the proxy gives up -- the old 30000 fallback fired FIRST and
// the lead lost the worker id of a launch that had already happened.
const LAUNCH_TOOL_PROXY_TIMEOUT_MS = 35000;

// The two tools that are re-issued after a reachability failure, each with its
// own budget argument. The map now lives in lib/mcp-resumable-wait.js, where it keys the shared
// budget policy this module, the landing wait handler and the stdio proxy all resolve through;
// it is re-exported from here unchanged (the re-issue loop itself lives in the stdio proxy).

// The deadline a proxied tools/call gets under breaker admission. The breaker's readiness
// probe is its OWN request (mcp-daemon-breaker.js `execute(operation, { probe })`), so the
// caller's message is never the probe and is always sent at the deadline it resolved for itself
// (`_proxyTimeoutForOne`). Admission no longer shortens anything -- a long-poll truncated to the
// 1 s probe window could never answer by construction. The export and the 4-arg signature stay so
// the proxy's call site compiles unchanged.
function admittedToolTimeoutMs(toolName, toolTimeoutMs /*, admission, probeTimeoutMs */) {
  return toolTimeoutMs;
}

// The lead's own tool-call id, as the clients already send it in tools/call
// `_meta` -- Claude Code sets `_meta['claudecode/toolUseId']`, Codex `_meta.callId`
// (codex-rs mcp_tool_call.rs). Anything that is not a non-empty string of at most 200
// characters is IGNORED (dropped, never truncated), and the first key that answers wins.
const CALLER_TOOL_USE_ID_MAX = 200;

function callerToolUseIdFromMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  for (const key of ['claudecode/toolUseId', 'callId']) {
    const value = meta[key];
    if (typeof value === 'string' && value.length > 0 && value.length <= CALLER_TOOL_USE_ID_MAX) return value;
  }
  return null;
}

function attachDelegateCallerContext(message, callerParentId) {
  if (Array.isArray(message)) {
    let changed = false;
    const items = message.map((item) => {
      const attached = attachDelegateCallerContext(item, callerParentId);
      if (attached !== item) changed = true;
      return attached;
    });
    return changed ? items : message;
  }
  if (!message || message.method !== 'tools/call'
      || !CALLER_IDENTITY_TOOLS.has(message.params?.name)) return message;
  const resolvedCaller = typeof callerParentId === 'string' ? callerParentId.trim() : '';
  const args = message.params.arguments;
  // The memory tools never trust a supplied id: with no resolved identity the claim is REMOVED (so
  // the call arrives callerless and is refused), and with one the resolved id always wins.
  if (MEMORY_CALLER_TOOLS.has(message.params.name) || OWNER_WORDS_CALLER_TOOLS.has(message.params.name)) {
    const hasArgs = Boolean(args) && typeof args === 'object' && !Array.isArray(args);
    if (!resolvedCaller && (!hasArgs || !Object.prototype.hasOwnProperty.call(args, 'parent_agent_session_id'))) return message;
    const next = hasArgs ? { ...args } : {};
    if (resolvedCaller) next.parent_agent_session_id = resolvedCaller;
    else delete next.parent_agent_session_id;
    return { ...message, params: { ...message.params, arguments: next } };
  }
  // The GitHub tools sit behind a bearer-only MCP door, so the service cannot tell an independent
  // callerless client from a proxy that could not resolve the caller. The proxy therefore states the
  // fact EXPLICITLY: an unresolved caller is written as the blank string -- never a missing field
  // (which would read as a contextless client and take the local default) and never a value the model
  // supplied. A resolved caller always overwrites whatever the model claimed.
  if (GITHUB_CALLER_TOOLS.has(message.params.name)) {
    const hasArgs = Boolean(args) && typeof args === 'object' && !Array.isArray(args);
    const next = hasArgs ? { ...args } : {};
    next.parent_agent_session_id = resolvedCaller || '';
    return { ...message, params: { ...message.params, arguments: next } };
  }
  if (!resolvedCaller) {
    // An UNRESOLVED caller on one of the four worker verbs may still be a lead
    // CTM did not start. The proxy names it from the facts the harness already sent, and marks the
    // four tools it could not name so CTM can report `external_identity_missing` instead of the
    // generic blank-caller refusal. Every other tool keeps today's untouched pass-through.
    if (EXTERNAL_LEAD_TOOLS.has(message.params.name)) return attachExternalLeadContext(message, args);
    return message;
  }
  if (args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args))) return message;
  const supplied = args?.parent_agent_session_id;
  if (typeof supplied !== 'string' && supplied !== undefined) return message;
  const next = { ...(args || {}), parent_agent_session_id: callerParentId };
  // A LAUNCH also carries the lead's own call id, when the client sent one in _meta.
  // The proxy's value wins over a supplied one; no _meta value leaves `caller_tool_use_id`
  // exactly as the caller wrote it (mirrors parent_agent_session_id).
  if (LAUNCH_TOOLS.has(message.params.name)) {
    const callId = callerToolUseIdFromMeta(message.params._meta);
    if (callId !== null) next.caller_tool_use_id = callId;
  }
  return {
    ...message,
    params: {
      ...message.params,
      arguments: next,
    },
  };
}

// The unresolved-caller branch of attachDelegateCallerContext for the four worker
// verbs. When the harness named the lead, its id OVERWRITES any supplied parent_agent_session_id
// and, for the launch verbs, carries the evidence and the lead's own tool-call id.
// When it did not, nothing is invented: the explicit `external_lead_state: 'unidentified'` marker is
// added so CTM can name the cause (`external_identity_missing`) instead of the generic blank caller.
function attachExternalLeadContext(message, args) {
  const hasArgs = Boolean(args) && typeof args === 'object' && !Array.isArray(args);
  // A non-object `arguments` is exactly as unusable here as it is in the resolved-caller branch.
  if (args !== undefined && !hasArgs) return message;
  const external = resolveExternalLead({
    env: process.env, meta: message.params._meta, ppid: process.ppid, cwd: process.cwd(),
  });
  const next = { ...(args || {}) };
  if (external) {
    next.parent_agent_session_id = external.id;
    if (EXTERNAL_EVIDENCE_TOOLS.has(message.params.name)) {
      next.caller_lead = external.evidence;
      // The launch verbs also carry the lead's own call id, exactly as the resolved branch does.
      const callId = callerToolUseIdFromMeta(message.params._meta);
      if (callId !== null) next.caller_tool_use_id = callId;
    }
  } else {
    // The marker only matters for a BLANK caller (CTM reads it only then). A supplied id keeps
    // today's byte-identical pass-through (tests/worker-delegate-args.test pins it).
    const supplied = hasArgs ? args.parent_agent_session_id : undefined;
    if (typeof supplied === 'string' && supplied.trim()) return message;
    next.external_lead_state = 'unidentified';
  }
  return {
    ...message,
    params: {
      ...message.params,
      arguments: next,
    },
  };
}

// (bearer over HTTP): the three caller-context tools may only run over the HTTP
// transport with the Memda runtime bearer (`Authorization: Bearer $MEMDA_API_TOKEN`),
// even from loopback — the loopback auto-admin of http/auth.js stays for every other
// tool. The decision lives here so mcp-server.js (frozen line ceiling) stays small.
const CALLER_UNAUTHENTICATED_NEXT_STEP = 'This route needs the CTM runtime bearer; call it through the Memda MCP tools, not directly.';

function callerContextAuthError(name, context) {
  if (context?.transport !== 'http' || !CALLER_CONTEXT_TOOLS.has(name)) return null;
  if (context.bearerOk === true) return null;
  return {
    code: -32001,
    message: 'caller_unauthenticated',
    data: { next_step: CALLER_UNAUTHENTICATED_NEXT_STEP },
  };
}

// The single entry the two dispatch sites use: a tools/call message (or any
// caller-context item of a batch) without the bearer answers with the -32001 error
// response right there; null means the call proceeds. A single message keeps its own
// id so the JSON-RPC caller can match the refusal; a batch answers id:null (the
// daemon's batch path refuses before per-item dispatch).
function callerDoorResponse(msg, context) {
  const refusedItem = Array.isArray(msg)
    ? msg.find((item) => callerContextAuthError(item?.params?.name, context))
    : callerContextAuthError(msg?.params?.name, context) ? msg : null;
  if (!refusedItem) return null;
  const error = callerContextAuthError(refusedItem.params?.name, context);
  const id = Array.isArray(msg) ? null : (Object.prototype.hasOwnProperty.call(msg || {}, 'id') ? msg.id : null);
  return { response: { jsonrpc: '2.0', id, error }, status: 200 };
}

// The stdio proxy process is the CALLER, so HERE — and only here —
// CODEX_THREAD_ID / CTM_SESSION_ID identify the lead (CODEX_THREAD_ID first: the
// stale-in-resume rule). The daemon-side fallback is gone; the id this resolves
// always overrides any supplied `parent_agent_session_id` (the proxy identity wins).
function resolveCallerParentAgentSessionId() {
  const { strFlag } = require('../lib/env-flags');
  return strFlag('CODEX_THREAD_ID', '') || strFlag('CTM_SESSION_ID', '');
}

// The runtime bearer rides every daemon request when set, so the
// caller-context tools pass the daemon's HTTP door. Never logged, never in a body.
// Credential exposure: ONLY to a loopback hostname — MEMDA_HOST can be a LAN
// address (a private Linux box), and the token must never leave this machine in plaintext.
// Loopback spellings: '127.0.0.1', '::1', '[::1]', 'localhost' (case-insensitive);
// an empty hostname means "no explicit host", i.e. the proxy's loopback default.
function isLoopbackHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  return !host || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === 'localhost';
}

// The proxy's second bearer source. A session CTM did not start has no
// MEMDA_API_TOKEN in its env, so the proxy reads the same 0600 config.json the server writes
// and uses its `memdaToken` -- but ONLY when the file is a regular file (not a symlink), owned by
// this uid, with no group/other bits (filesystem permissions are the portable same-user proof).
// The read is synchronous on purpose: the stdio proxy is a per-session child, not the primary event
// loop, and the result is memoised for the process lifetime (keyed by data dir, so a test that
// switches MEMDA_DATA_DIR is not answered from another directory's read).
// `{ token, source: 'file' }` or `{ token: '', source: 'none', cause: 'token_file_missing'|'token_file_insecure' }`.
let _localBearerMemo = null;

function _readLocalBearerFile({ dataDir, fsMod, uid } = {}) {
  const dir = dataDir !== undefined ? dataDir : getDataDir();
  const fs = fsMod !== undefined ? fsMod : require('node:fs');
  const ownerUid = uid !== undefined ? uid : (typeof process.getuid === 'function' ? process.getuid() : undefined);
  const file = path.join(dir, 'config.json');
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    // expected: no config.json at this path -- the token was never written here
    return { token: '', source: 'none', cause: 'token_file_missing' };
  }
  // A symlink (or any non-regular file) is refused, not followed: lstatSync above already told us.
  if (typeof stat.isFile !== 'function' || !stat.isFile()) return { token: '', source: 'none', cause: 'token_file_insecure' };
  if (ownerUid !== undefined && stat.uid !== ownerUid) return { token: '', source: 'none', cause: 'token_file_insecure' };
  if ((stat.mode & 0o077) !== 0) return { token: '', source: 'none', cause: 'token_file_insecure' };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // expected: an unreadable/unparseable file names no token -- reported as missing, never thrown
    return { token: '', source: 'none', cause: 'token_file_missing' };
  }
  const token = parsed && typeof parsed.memdaToken === 'string' ? parsed.memdaToken.trim() : '';
  if (!token) return { token: '', source: 'none', cause: 'token_file_missing' };
  return { token, source: 'file' };
}

function readLocalBearerFile(options = {}) {
  const injected = options.dataDir !== undefined || options.fsMod !== undefined || options.uid !== undefined;
  if (injected) return _readLocalBearerFile(options);
  const dir = getDataDir();
  if (_localBearerMemo && _localBearerMemo.dir === dir) return _localBearerMemo.result;
  const result = _readLocalBearerFile({ dataDir: dir });
  _localBearerMemo = { dir, result };
  return result;
}

function callerBearerHeader(hostname) {
  if (!isLoopbackHost(hostname)) return {};
  const { strFlag } = require('../lib/env-flags');
  const token = strFlag('MEMDA_API_TOKEN', '');
  if (token) return { Authorization: `Bearer ${token}` };
  // Env first (never opened the file when it answered); then the local 0600 file.
  const local = readLocalBearerFile();
  return local.token ? { Authorization: `Bearer ${local.token}` } : {};
}

// The next step each proxy-side refusal
// cause carries. Same refusal code/message as the daemon door (skill handling
// stays one branch); only data.cause and data.next_step differ. Frozen: the
// skill templates and delegate-skill-templates.test.js pin these verbatim.
const PROXY_NEXT_STEPS = Object.freeze({
  proxy_token_missing: 'The Memda MCP server for this session was started without MEMDA_API_TOKEN, so it cannot present the CTM runtime bearer. Memda rewrites the managed Codex [mcp_servers."memda"] block (env_vars) when Memda starts; restart this session so Codex respawns the MCP server with the token. Do not edit config.toml by hand.',
  non_loopback_daemon: 'The Memda daemon for this session is not on loopback, so routed delegation is unavailable from here. Tell the user and wait for their word; do not substitute a native helper.',
  // The two cause-specific next steps. `<data dir>` is substituted with
  // the real data dir at refusal time (proxyNextStep) so a user can act on the exact path; the
  // entries themselves are the frozen templates the skill templates pin.
  token_file_missing: 'No Memda runtime token was found for this session: MEMDA_API_TOKEN is unset and <data dir>/config.json has no memdaToken. Start CTM/Memda on this machine once, then restart this session.',
  token_file_insecure: 'The Memda runtime token file is not private (it must be a regular file owned by you with mode 0600), so it was not used. Run: chmod 600 <data dir>/config.json',
});

// The next step for a `cause`, with `<data dir>` resolved to THIS process's data dir.
// Existing causes carry no placeholder and pass through unchanged.
function proxyNextStep(cause) {
  const template = PROXY_NEXT_STEPS[cause];
  if (typeof template !== 'string' || !template.includes('<data dir>')) return template;
  return template.split('<data dir>').join(getDataDir());
}

// The stdio proxy refuses a caller-context call it cannot
// authenticate BEFORE any daemon round trip. `headers` is the exact object
// proxyMcpMessage built for this request (so the decision matches what the
// daemon would see); `hostname` is the resolved target. null = proceed.
// Id rule mirrors callerDoorResponse: a batch answers id:null (refused before
// per-item dispatch), a single message keeps its own id (null when absent).
function proxyCallerDoorResponse(msg, headers, hostname) {
  if (headers?.Authorization) return null;
  const refusedItem = Array.isArray(msg)
    ? msg.find((item) => item?.method === 'tools/call' && CALLER_CONTEXT_TOOLS.has(item?.params?.name))
    : (msg?.method === 'tools/call' && CALLER_CONTEXT_TOOLS.has(msg?.params?.name)) ? msg : null;
  if (!refusedItem) return null;
  const cause = _proxyRefusalCause(hostname);
  const id = Array.isArray(msg) ? null : (Object.prototype.hasOwnProperty.call(msg || {}, 'id') ? msg.id : null);
  return {
    response: {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32001,
        message: 'caller_unauthenticated',
        data: { cause, next_step: proxyNextStep(cause) },
      },
    },
    status: 200,
  };
}

// Which refusal a proxied caller-context call the proxy cannot authenticate carries.
// A non-loopback daemon is refused before the file is ever considered (the token never leaves
// this machine). On loopback the file path WAS tried -- env was empty, else a header would exist --
// so the cause names why the file did not answer. `proxy_token_missing` remains only for a case
// neither new cause covers (kept for the legacy entry, unreachable on the current two paths).
function _proxyRefusalCause(hostname) {
  if (!isLoopbackHost(hostname)) return 'non_loopback_daemon';
  // A session CTM started (its env names it) is missing its managed env token: keep the existing
  // cause and its restart next step. Only an external lead (no env identity) is told about the file.
  if (resolveCallerParentAgentSessionId()) return 'proxy_token_missing';
  const local = readLocalBearerFile();
  if (local.source === 'file') return 'proxy_token_missing';
  if (local.cause === 'token_file_insecure' || local.cause === 'token_file_missing') return local.cause;
  return 'proxy_token_missing';
}

// The truthful transport fields for memda_memory_status — whether
// the proxy holds a bearer, and which env name identified the caller. NEVER
// the values themselves (the token must not be serialized anywhere).
function callerBearerStatus(hostname) {
  const { strFlag } = require('../lib/env-flags');
  const callerIdSource = strFlag('CODEX_THREAD_ID', '') ? 'CODEX_THREAD_ID'
    : strFlag('CTM_SESSION_ID', '') ? 'CTM_SESSION_ID'
      : 'none';
  // WHICH source supplied the bearer -- the value itself is never serialized. 'none'
  // for a non-loopback host (the token would not be sent anyway) or when neither source answered.
  let source = 'none';
  if (isLoopbackHost(hostname)) {
    if (strFlag('MEMDA_API_TOKEN', '')) source = 'env';
    else if (readLocalBearerFile().source === 'file') source = 'file';
  }
  return {
    caller_bearer: source === 'none' ? 'absent' : 'present',
    caller_bearer_source: source,
    caller_id_source: callerIdSource,
  };
}

// Merge callerBearerStatus into a memda_memory_status response the proxy
// proxied (or served degraded). Only touches a SINGLE tools/call for
// memda_memory_status whose structuredContent is a plain object; merges the
// same fields into content[0].text when that text parses as a JSON object.
// Returns the response unchanged (same reference) in every other case and
// never throws.
function withCallerBearerStatus(message, response, hostname) {
  if (!message || Array.isArray(message) || message.method !== 'tools/call'
    || message.params?.name !== 'memda_memory_status') return response;
  if (!response || typeof response !== 'object' || !response.result
    || typeof response.result !== 'object') return response;
  const structured = response.result.structuredContent;
  if (!structured || typeof structured !== 'object' || Array.isArray(structured)) return response;
  const status = callerBearerStatus(hostname);
  const next = { ...response, result: { ...response.result } };
  next.result.structuredContent = {
    ...structured,
    transport: { ...(structured.transport || {}), ...status },
  };
  const content = Array.isArray(next.result.content) ? next.result.content : [];
  const textPart = content[0] && typeof content[0] === 'object' ? content[0] : null;
  if (textPart && typeof textPart.text === 'string') {
    try {
      const parsed = JSON.parse(textPart.text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const merged = { ...parsed, transport: { ...(parsed.transport || {}), ...status } };
        next.result.content = [{ ...textPart, text: JSON.stringify(merged) }, ...content.slice(1)];
      }
    } catch {
      /* expected: a non-JSON text part (human prose) keeps its text as is */
    }
  }
  return next;
}

// The daemon's caller-door bearer verdict — the same requireBearer the outer
// HTTP auth gate applies, computed here so mcp-server.js (frozen ceiling) stays small.
function callerDoorBearerOk(req) {
  const { strFlag } = require('../lib/env-flags');
  return require('../http/auth').requireBearer(req, strFlag('MEMDA_API_TOKEN', ''));
}

// The rule cell decides whether a wait parks the
// watcher. `off` is a user veto (final) or the evaluator's demotion — a watcher that has
// proved useless is parked outright. Silent mode is RETIRED in Memda (it collected 1-in-10 ticks
// inside a watcher that never lived long enough to produce a row), so the only modes are `off` and
// `on`; a cell in `probe` collects through CTM's own default. CTM still accepts `watch=silent`
// for mixed-version safety, but Memda never sends it. `on` is CTM's default and is returned as
// null so an unchanged request keeps its exact shape (`watch=` is omitted entirely). A route wait
// starts no watcher, and a wait whose worker has no recorded route has no cell to read.
const WATCH_ORDER = Object.freeze({ off: 0, on: 1 });
const WATCH_OFF_CELL = 'off';

function _helperRulesDb() {
  try {
    // lib/brain-events is the one legal way to the db handle from llm/ (dependency-rules.json).
    return require('../lib/brain-events').getDb();
  } catch {
    // expected: the brain is not initialized (a bare unit call) -- a missing handle reads 'on'
    return null;
  }
}

function _watchModeOfRoute(route, db) {
  const { readCell, readCellState } = require('../lib/helper-rules/store');
  const cellKey = `wait-watch|default|${route}`;
  const row = readCell(db, cellKey);
  if (row && Number(row.user_veto) === 1) return 'off';
  return readCellState(db, cellKey) === WATCH_OFF_CELL ? 'off' : 'on';
}

// A null below is CTM's default `on` -- a full-rate watcher for a worker whose cell
// may be off. The reason is counted (and named once) so the dominant fail-open cause can be read
// off the panel instead of guessed. Counting is advisory: it may never fail a lead's wait.
function _noteWatchFallback(hook, reason, workerId) {
  if (!hook || typeof hook.noteWatchFallback !== 'function') return;
  try {
    hook.noteWatchFallback(reason, workerId || null);
  } catch {
    // expected: a stub hook that throws on the counter -- the count is lost, the wait is not
    return;
  }
}

/**
 * The `watch` mode one wait request carries, or null to omit the parameter (CTM's default
 * 'on'). `hook` is lib/helper-rules/lead-call-hook.js and `db` the brain handle — both
 * injectable so a test can drive the cell state directly.
 */
function watchModeFor(args = {}, hook = require('../lib/helper-rules/lead-call-hook'), db = _helperRulesDb()) {
  const routes = new Set();
  if (args.route) return null; // a route wait starts no watcher, and is not a fallback
  try {
    if (args.ctm_session_id) {
      const entry = hook.workerRouteOf(args.ctm_session_id);
      if (!entry || !entry.route) {
        _noteWatchFallback(hook, 'unknown_worker', args.ctm_session_id);
        return null; // unknown -> 'on'
      }
      routes.add(entry.route);
    } else {
      for (const worker of hook.leadWorkersOf(args.parent_agent_session_id) || []) {
        if (worker && worker.route) routes.add(worker.route);
      }
      if (!routes.size) {
        _noteWatchFallback(hook, 'no_lead_workers', args.parent_agent_session_id);
        return null; // nothing recorded -> 'on'
      }
    }
  } catch {
    // expected: the hook cannot answer -- 'on' is the fail-open default, never a failed wait
    _noteWatchFallback(hook, 'hook_error', args.ctm_session_id || args.parent_agent_session_id);
    return null;
  }
  let mode = 'on';
  for (const route of routes) {
    const next = _watchModeOfRoute(route, db);
    if (WATCH_ORDER[next] < WATCH_ORDER[mode]) mode = next; // the most restrictive route wins
  }
  return mode === 'on' ? null : mode;
}

// The terminal completeness block, PROJECTED for the lead.
//
// CTM writes the full block (5 unaddressed rows, `site` ≤120, `via` ≤80, plus `v`/`at`/`generation`/
// `related_rows`/`ledger`); a richer view renders that, not this. The lead needs the verdict and the few paths
// it can act on, and the block rides on EVERY terminal status read, so the view carries a narrower
// shape: the state and reason, the two counts, and at most three site strings. `relation`/`via` name
// the engine's evidence, which is CTM's to keep; `generation`/`at`/`related_rows`/`ledger` are
// bookkeeping the lead never decides on. `unaddressed_count` is how many sites CTM left with no
// disposition -- its `unaddressed` row count (capped at 5), or a count CTM states itself --
// while `unaddressed` lists at most COMPLETENESS_LEAD_SITES of them, so the truncated list is never
// read as the whole story. Returns null when CTM sent no block (flag off / not yet written) or sent
// something that names no state, and the caller then omits the key entirely.
const COMPLETENESS_LEAD_SITES = 3;
const COMPLETENESS_LEAD_SITE_MAX = 100;

function completenessLeadView(block) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return null;
  if (typeof block.state !== 'string' || !block.state) return null;
  const count = (value) => (Number.isInteger(value) && value >= 0 ? value : 0);
  const rows = Array.isArray(block.unaddressed) ? block.unaddressed : [];
  return {
    state: block.state,
    ...(typeof block.reason === 'string' && block.reason ? { reason: block.reason } : {}),
    candidates: count(block.candidates),
    addressed: count(block.addressed),
    // How many sites CTM left with no disposition: its own count when it states one, else the length
    // of its array -- never the length of the (capped) list below, which would understate it.
    unaddressed_count: Number.isInteger(block.unaddressed_count) && block.unaddressed_count >= 0
      ? block.unaddressed_count : rows.length,
    unaddressed: rows
      .map((row) => (typeof row === 'string' ? row : (row && typeof row.site === 'string' ? row.site : '')))
      .filter((site) => site !== '')
      .slice(0, COMPLETENESS_LEAD_SITES)
      .map((site) => site.slice(0, COMPLETENESS_LEAD_SITE_MAX)),
  };
}

// ("lead view", "one report delivery per generation"): the ONE projection both worker
// tools answer with by default. A lead that waits on a worker does not need that worker's
// bookkeeping -- receipts, the budget ledger, the lease, the watcher's decisions, the context
// counters, the tool log -- and paying for it on every wake sent a large amount of lead context
// over the wire. `verbose: true` returns today's payload, untouched.
//
// PURE and payload-only: no I/O, no CTM call, no clock. Rules, in order:
//   1. a CTM refusal body (wait_args_conflict / wait_scope_unresolved / worker_status_failed)
//      describes no worker: it passes through untouched, `error` and all;
//   2. a result that names a route is the route-hold wait (it carries no worker at all): the
//      route and its admission snapshot are the answer, so it passes through too;
//   3. otherwise the payload describes a worker status -- nested under `worker` for the
//      whole-set wait, the body itself for a status/named wait -- and is projected.
// The report text is handed to the lead ONCE per generation. Two CTM stamps say "already handed
// over": `report_previously_delivered` (the original) and the later `report_already_returned`, which
// `wait-payload.js#applyTerminalReportDedup` sets INSTEAD -- it deletes `report_text` and names
// `report_sha256` beside it. Reading only the first name made the view fall back to `final_result`
// (the worker's last message, usually the report itself) and re-deliver the text on every later read
// of the same generation. Either stamp counts, and when the report was already returned the view
// says so plus the withheld digest, so the lead reads `report_path` instead of paying for the text
// again. When CTM sent no text and no such stamp (a failed/exited worker whose report never landed),
// the provider's `final_result` is what the lead gets, as `report_text`, and `final_result` is never
// carried beside it -- it repeats the same text. The ONE exception is the advisory
// `report_superseded: 'final_answer'` below: there `report_text` is the report FILE and `final_result`
// is the worker's NEWER answer, a genuinely different text the lead must be able to read.
function leadView(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  if (typeof payload.error === 'string' && payload.error) return payload;
  if (payload.route) return payload;
  const source = payload.worker && typeof payload.worker === 'object' && !Array.isArray(payload.worker) ? payload.worker : payload;
  const delivered = source.report_previously_delivered === true || source.report_already_returned === true;
  // Delivered means the text was paid for already, so `final_result` -- which for a report-carrying
  // worker is that same text -- must not stand in for it.
  const text = delivered ? '' : (typeof source.report_text === 'string' && source.report_text
    ? source.report_text
    : (typeof source.final_result === 'string' ? source.final_result : ''));
  const usd = source.spend && typeof source.spend === 'object' && Number.isFinite(source.spend.usd) ? source.spend.usd : null;
  const completeness = completenessLeadView(source.completeness);
  return {
    status: typeof source.status === 'string' ? source.status : '',
    ...(typeof payload.woke_on === 'string' ? { woke_on: payload.woke_on } : {}),
    ctm_session_id: typeof source.ctm_session_id === 'string' ? source.ctm_session_id : '',
    generation: Number.isInteger(source.generation) ? source.generation : 0,
    // The report rides the FIRST lead-view response for this generation; every later one
    // says so instead of paying for the text again.
    ...(delivered ? {} : (text ? { report_text: text } : {})),
    report_truncated: source.report_text_truncated === true,
    ...(delivered ? { report_delivered: true } : {}),
    // The text was returned on an earlier read of this generation -- say so, and name
    // the digest of what was withheld when CTM sent one, so the lead can read `report_path` itself.
    ...(delivered ? { report_already_returned: true } : {}),
    ...(delivered && typeof source.report_sha256 === 'string' && source.report_sha256
      ? { report_sha256: source.report_sha256 }
      : {}),
    // A live worker's interim report_ready is not its report: say so, so the lead keeps waiting.
    ...(source.report_provisional === true ? { report_provisional: true } : {}),
    // CTM marks a report file that
    // the worker's final answer supersedes ('finalization' after its request limit, or 'final_answer'
    // when it exited without rewriting the file in its last turn); pass EITHER value through so the
    // lead knows the file it can still open is not the last word. Absent key when CTM sent none (an
    // older CTM, or no override).
    ...(typeof source.report_superseded === 'string' && source.report_superseded ? { report_superseded: source.report_superseded } : {}),
    // Lead correction (advisory 'final_answer'): under the mtime rule the report FILE is still the
    // report -- report_text above is the file, so the reader kept report_source 'report' -- but the
    // worker's final answer is NEWER than it. Carry that newer answer BESIDE the file as
    // `final_result`, capped exactly as CTM already caps it (WORKER_FINAL_RESULT_CAP_BYTES = 64 KB),
    // so the lead can read both. Only 'final_answer' needs this: under 'finalization' the final
    // answer IS report_text (the reader swapped it in), so carrying it again would just repeat it.
    ...(source.report_superseded === 'final_answer' && typeof source.final_result === 'string' && source.final_result
      ? { final_result: source.final_result }
      : {}),
    report_path: typeof source.report_path === 'string' ? source.report_path : '',
    // The lead's
    // view is where an attention wake is read -- `attention` is the newest fact CTM recorded
    // ({ kind, generation, tool, path, at_ms }) and `denied_tool_calls` is the worker's whole deduped
    // refusal list, so "the wake is one line; the truth is in status" needs no second tool call.
    // Both ride only when CTM sent them (an older CTM, or a worker that never hit a refusal).
    ...(source.attention && typeof source.attention === 'object' && !Array.isArray(source.attention)
      ? { attention: source.attention } : {}),
    ...(Array.isArray(source.denied_tool_calls) ? { denied_tool_calls: source.denied_tool_calls } : {}),
    // The terminal completeness block, PROJECTED (see completenessLeadView above). CTM omits
    // the key when the flag is off and while the block is not yet written for the generation, so an
    // absent block keeps the view absent in exactly those cases.
    ...(completeness ? { completeness } : {}),
    failure: source.failure === undefined ? null : source.failure,
    lead_next_step: payload.lead_next_step === undefined ? null : payload.lead_next_step,
    spend: { usd },
    ...(Array.isArray(payload.workers)
      ? { workers: payload.workers.filter((row) => row && typeof row === 'object').map((row) => ({
        ctm_session_id: typeof row.ctm_session_id === 'string' ? row.ctm_session_id : '',
        status: typeof row.status === 'string' ? row.status : '',
        terminal: row.terminal === true,
      })) }
      : {}),
  };
}

// One place decides which CTM call a worker
// status/wait tool makes and caps any report text it carries. It lives here, outside
// mcp-server.js's frozen ceiling: a named worker reads/waits on that worker alone with the
// caller's lead identity (CTM wakes that wait on the lead's human input too); a wait with
// no id is the whole-set wait over every live worker of the lead; a wait with no identity
// at all gets CTM's 400 wait_scope_unresolved body back as a result, never a throw.
async function resolveWorkerWaitResult(ctmContextClient, toolName, args, reportTextCapBytes) {
  const isWait = toolName === 'memda_worker_wait';
  // The worker long-poll's budget comes from the shared policy (declared `wait_ms`, integer
  // only, clamped 1000..540000, default 240000) -- the same value the stdio proxy derives its
  // transport deadline and re-issue budget from, so the two can no longer disagree.
  const waitMs = isWait ? normalizeWaitToolBudget(toolName, args) : undefined;
  let result;
  if (isWait && args.route && args.ctm_session_id) {
    return { error: 'wait_args_conflict', detail: 'ctm_session_id and route are mutually exclusive' };
  }
  // The watcher mode rides the WAIT request only (a plain status read starts none).
  const watch = isWait ? watchModeFor(args) : null;
  try {
    if (args.ctm_session_id) {
      result = await ctmContextClient.workerStatus(args.ctm_session_id, {
        timeoutMs: args.timeout_ms || 30000, includeReport: true, waitMs,
        leadAgentSessionId: isWait ? args.parent_agent_session_id : undefined,
        ...(watch ? { watch } : {}),
      });
    } else if (isWait) {
      result = await ctmContextClient.waitForWorkers({
        leadAgentSessionId: args.parent_agent_session_id, waitMs, timeoutMs: args.timeout_ms || 30000,
        ...(args.route ? { route: String(args.route) } : {}),
        ...(watch ? { watch } : {}),
      });
    } else {
      result = await ctmContextClient.workerStatus(args.ctm_session_id, { timeoutMs: args.timeout_ms || 30000, includeReport: true });
    }
  } catch (err) {
    // RETHROW: the WAIT tool's CTM leg is the one the stdio proxy re-issues across a daemon
    // restart, so its network failure becomes the typed `ctm_unreachable` (the plain status read
    // is not resumable and keeps its current shape). Anything else is rethrown untouched.
    if (!isWait) throw err;
    throw asCtmUnreachable(err);
  }
  const capReportText = (payload) => {
    if (payload && typeof payload.report_text === 'string' && payload.report_text.length > reportTextCapBytes) {
      payload.report_text = payload.report_text.slice(0, reportTextCapBytes);
      payload.report_text_truncated = true;
    }
  };
  capReportText(result);
  capReportText(result && result.worker);
  return result;
}

// The LEAD VIEW projection is applied by the DISPATCH, after the
// helper-rules hook has been handed the internal payload -- exactly the shape
// worker-resume-result.js's projectWorkerResumeResult already has. Keeping it here (rather than
// inside resolveWorkerWaitResult) is what lets `lead-call-hook.js` keep labelling from the full
// CTM body: it reads report_source / report_present / report_citation_rows / harness /
// report_provisional / tool_counts / touched_paths / watcher_decisions, none of which the lead
// view carries (kept small on purpose; budgeted at 1.5 kB).
//
// PURE: `result` is returned unchanged when `verbose` is true, and never mutated otherwise.
function projectWorkerWaitResult(result, args = {}) {
  if (args.verbose === true) return result;
  const view = leadView(result);
  // CTM's status-by-id body carries no `ctm_session_id` of its own (only the whole-set wait names
  // its worker), so the id the caller ASKED about is filled back in rather than left blank in a
  // field the lead view promises.
  if (view && typeof view === 'object' && !view.error && !view.ctm_session_id && args.ctm_session_id) {
    view.ctm_session_id = String(args.ctm_session_id);
  }
  return view;
}

// (stop verb): relay CTM's structured stop answer. `accepted` is true only when CTM says so.
async function resolveWorkerStopResult(ctmContextClient, args) {
  const result = await ctmContextClient.stopWorker(args.ctm_session_id, {
    mode: args.mode, reason: args.reason, graceMs: args.grace_ms, timeoutMs: args.timeout_ms || 30000,
    parentAgentSessionId: args.parent_agent_session_id,
  });
  const out = { accepted: Boolean(result) && result.accepted === true, code: (result && (result.code || result.error)) || '' };
  const message = result && (result.message || result.detail);
  if (message) out.message = message;
  for (const key of ['ctm_session_id', 'mode', 'status', 'next_step']) if (result && typeof result[key] === 'string') out[key] = result[key];
  for (const key of ['generation', 'stop_record_at_ms']) if (result && Number.isInteger(result[key])) out[key] = result[key];
  // The stop verb's diagnostics. `process_stopped`
  // says whether a signal was actually sent, `terminal_status` is the row's terminal state, and
  // `repaired` is the repair outcome CTM already reports (a status string, or true for any other
  // non-null marker). A null/undefined `repaired` means no repair happened, so the key stays absent.
  if (result && typeof result.terminal_status === 'string') out.terminal_status = result.terminal_status;
  if (result && typeof result.process_stopped === 'boolean') out.process_stopped = result.process_stopped;
  if (result && result.repaired != null) out.repaired = typeof result.repaired === 'string' ? result.repaired : true;
  return out;
}

function applyAdmissionHealth(routes, admissionSnapshot) {
  if (!Array.isArray(routes) || !admissionSnapshot || typeof admissionSnapshot !== 'object') return routes;
  for (const route of routes) {
    if (!route) continue;
    const state = admissionSnapshot[route.route];
    if (state && state.quota_held === true) route.quota_held = true;
    if (state && (state.throttled_until || state.quota_held === true)) {
      route.health = 'throttled';
      route.throttled_until = state.throttled_until || null;
    }
    if (state) {
      route.reason = state.reason || null;
      route.refusals = Number.isInteger(state.refusals) ? state.refusals : 0;
    }
  }
  return routes;
}

module.exports = {
  resolveDelegateParentAgentSessionId, attachDelegateCallerContext, callerContextAuthError, callerDoorResponse,
  resolveCallerParentAgentSessionId, callerBearerHeader, callerDoorBearerOk,
  isLoopbackHost, PROXY_NEXT_STEPS, proxyCallerDoorResponse, callerBearerStatus, withCallerBearerStatus,
  readLocalBearerFile, proxyNextStep,
  CALLER_CONTEXT_TOOLS, applyAdmissionHealth, normalizeWorkerExecutionOptions, resolveWorkerWaitResult, resolveWorkerStopResult, leadView, projectWorkerWaitResult,
  LANDING_CALLER_TOOLS, CALLER_IDENTITY_TOOLS, MEMORY_CALLER_TOOLS, GITHUB_CALLER_TOOLS, OWNER_WORDS_CALLER_TOOLS,
  LAUNCH_TOOLS, LAUNCH_TOOL_PROXY_TIMEOUT_MS, callerToolUseIdFromMeta, admittedToolTimeoutMs,
  RESUMABLE_WAIT_TOOLS,
};
