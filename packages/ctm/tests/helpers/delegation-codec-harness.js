'use strict';

// ── Actual installed-Codex harness for the production collaboration codec ──
//
// The delegation codec harness (readable cross-provider delegation). The pure unit tests already
// pin the codec's own contracts; what they cannot prove is that the REAL `codex` binary is
// satisfied by what production code emits. This fixture runs that binary against a loopback
// "Responses face" whose only translation layer IS production:
//
//   codex exec (lead) ──POST /r/delegation/v1/responses──▶ loopback face
//        │                                            │ responsesToChat()            (production)
//        │                                            │ script() → chat chunks       (this fixture)
//        │                                            │ ChatDeltaToResponsesSse      (production)
//        │  ◀── function_call / message SSE ───────────┘
//        └─ codex's OWN multi-agent machinery ──▶ child request (x-openai-subagent header)
//                                                    └─ same face, same production codecs
//
// So the `namespace` field and the `encrypted_function_args: []` readable-plaintext marker a
// real Codex router acts on come from lib/model-proxy/collaboration-codec.js's one constructor,
// never from a hand-written stamp here. Nothing dials a model: the only credential is a
// synthetic local token, HOME/CODEX_HOME are temp dirs, and every non-loopback destination is
// refused by this fixture's own CONNECT handler.
//
// Measured facts about codex 0.162.1 this fixture depends on (probe artifacts under
// /private/tmp/codex-routed-probe; recorded here because they are not in any docs). Each
// one is a statement about the EXACT artifact measured -- none is a general claim about Codex:
//
//   * Catalog caveat, narrowly: in ONE earlier probe run (`r7-gpt-6.1-sol`) that passed a specific
//     catalog artifact (`cat-gpt-6.1-sol.json`, whose `experimental_supported_tools` list was empty
//     and which declared no collaboration tools) Codex sent `tools: []` and every collaboration call
//     came back `unsupported call:`. That measurement is about THAT catalog, and is NOT evidence that
//     a model catalog drops tools, or drops the collaboration tools, in general. This fixture passes
//     `-m` without a catalog and therefore does not depend on the question either way.
//   * Lifecycle-event limit, observed on the re-run V2 cell: the V2 (`collaboration`) build streams
//     NO `collab_tool_call: spawn_agent` item -- its completed-item inventory is
//     [error, collab_tool_call:wait, agent_message]. V1 (`multi_agent_v1`) DOES stream an exact
//     `collab_tool_call: spawn_agent` item whose `receiver_thread_ids` name the child thread. This
//     fixture never synthesizes a lifecycle event: V2 identity is proven from the canonical
//     spawn_agent call/output pair plus the real parent/child thread correlation instead.
//   * V1 (`multi_agent_v1`) spawn output is `{"agent_id":"…","nickname":"…"}` and its wait_agent
//     takes `{targets:[agent_id],timeout_ms}`; V2 (`collaboration`) spawn output is
//     `{"task_name":"/root/<name>"}` and its wait_agent takes `{timeout_ms}` only. The scripted
//     arguments below are validated against the ADVERTISED schema at run time, not assumed.
//   * Thread headers, measured on every V1/V2 child request: `x-codex-parent-thread-id` is a PLAIN
//     thread-id string (not JSON) equal to the root `thread.started` id; the JSON carrier is
//     `x-codex-turn-metadata` (`thread_id` = the child's own thread, `parent_thread_id` = the root,
//     `agent_name`, `subagent_kind: "thread_spawn"`, `thread_source: "subagent"`), with
//     `x-codex-window-id` = `<child thread id>:<n>`.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawn, execFileSync } = require('node:child_process');

const chatUpstream = require('../../lib/model-proxy/chat-upstream');
const collaborationCodec = require('../../lib/model-proxy/collaboration-codec');
const { codexWorkerProviderArgs } = require('../../lib/codex-launch-health');
const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');

const CODEX = '/opt/homebrew/bin/codex';
const ALIAS = 'delegation';
const LEAD_MODEL = 'delegation-lead-model';
const CHILD_MODEL = 'memda-worker';
const COLLABORATION_NAMESPACES = Object.freeze(['collaboration', 'multi_agent_v1']);
// The shell tool Codex exposes to a normal (non "responses lite") request; resolved from the
// ADVERTISEMENT at run time so a rename surfaces as an explicit protocol issue instead of a
// silently different call.
const SHELL_TOOL_CANDIDATES = Object.freeze(['exec_command', 'shell', 'local_shell_call']);
const ARTIFACT_NAME = 'child-artifact.txt';
const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_CAPTURE_CHARS = 4_000_000;
// The scripted lead waits at most this many times for a reply it has not observed yet. It never
// manufactures an answer: an unobserved child reply is a recorded protocol issue, not a pass.
const MAX_LEAD_WAITS = 3;

let codexDigestPromise = null;

/** The route object `responsesToChat` reads: chat upstream, one reasoning field, bounded output. */
function codecRoute(overrides) {
  return Object.assign({
    alias: 'delegation-codec',
    upstreamApis: ['openai-chat'],
    baseUrl: 'http://127.0.0.1:1/v1',
    headers: {},
    caPem: null,
    maxOutputTokens: 16384,
    reasoningField: 'reasoning',
    reasoningParams: {
      low: { reasoning_effort: 'low' },
      medium: { reasoning_effort: 'medium' },
      high: { reasoning_effort: 'high' },
      xhigh: { reasoning_effort: 'xhigh' },
      off: {},
    },
  }, overrides);
}

/** sha256 of the actual installed CLI, read once per process (sanitized version evidence). */
function codexBinaryDigest() {
  if (!codexDigestPromise) {
    codexDigestPromise = new Promise((resolve) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(CODEX);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', () => resolve('unreadable'));
      stream.on('end', () => resolve(hash.digest('hex')));
    });
  }
  return codexDigestPromise;
}

/**
 * `--version` of the EXACT binary this harness executes (never a PATH lookup).
 *
 * A PATH probe is a real misdiagnosis on this host: `~/.local/bin/codex` is 0.153.4 while the
 * runner spawns `/opt/homebrew/bin/codex` (0.162.1). Every version/path/hash diagnostic and the
 * skip reason must name the executed artifact, so they all read CODEX.
 */
function codexVersionFor(binaryPath = CODEX) {
  try {
    return execFileSync(binaryPath, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return 'unavailable'; }
}

/** Codex zstd-compresses request bodies on some transports; the header is the only signal. */
function decodeRequestBody(headers, raw) {
  const encoding = String((headers && headers['content-encoding']) || '').toLowerCase();
  const bytes = encoding.includes('zstd') ? zlib.zstdDecompressSync(raw) : raw;
  return JSON.parse(bytes.toString('utf8'));
}

// ── scripted chat/completions chunks (the fixture's only invention) ───────

function chatToolCallChunks({ callId, name, arguments: args }) {
  const text = typeof args === 'string' ? args : JSON.stringify(args);
  return [
    { id: 'chatcmpl-fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {
      role: 'assistant',
      tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: text } }],
    }, finish_reason: null }] },
    { id: 'chatcmpl-fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 8, completion_tokens: 4 } },
  ];
}

function chatTextChunks(text) {
  return [
    { id: 'chatcmpl-fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { id: 'chatcmpl-fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 8, completion_tokens: 4 } },
  ];
}

// ── the production OUTPUT WIRE (the only honest place to assert the readable-args marker) ──
//
// Measured on the host (V2 spawn cell): Codex does NOT reserialize function_call provider
// metadata when it writes the transcript forward -- `encrypted_function_args` is absent from the
// item the next request echoes back (only `namespace` survives). So the marker can only be proven
// against what production EMITTED: the `response.output_item.added`, `response.output_item.done`
// and `response.completed.response.output[]` snapshots below. The transcript echo is still asserted
// separately, but for namespace/identity only.

const OUTPUT_ITEM_SURFACES = Object.freeze([
  'response.output_item.added',
  'response.output_item.done',
  'response.completed.response.output[]',
]);

/** Parse recorded SSE frame strings into `{event, data}` records. */
function parseSseFrames(frames) {
  const events = [];
  for (const frame of Array.isArray(frames) ? frames : []) {
    const event = /^event: (.*)$/m.exec(frame);
    const data = /^data: (.*)$/m.exec(frame);
    if (!event || !data) continue;
    let parsed = null;
    try { parsed = JSON.parse(data[1]); } catch { /* a non-JSON frame carries no item snapshot */ }
    events.push({ event: event[1], data: parsed });
  }
  return events;
}

/** Every item snapshot production emitted, tagged with the surface that carried it. */
function emittedItemSnapshots(frames) {
  const snapshots = [];
  for (const { event, data } of parseSseFrames(frames)) {
    if (event === 'response.output_item.added' || event === 'response.output_item.done') {
      if (data && data.item) snapshots.push({ surface: event, item: data.item });
      continue;
    }
    if (event === 'response.completed' || event === 'response.incomplete') {
      const output = data && data.response && Array.isArray(data.response.output) ? data.response.output : [];
      for (const item of output) snapshots.push({ surface: `${event}.response.output[]`, item });
    }
  }
  return snapshots.filter((snapshot) => snapshot.item);
}

/** The production surfaces that carried a `function_call` of this name, in frame order. */
function functionCallSurfaces(frames, name) {
  return emittedItemSnapshots(frames)
    .filter((snapshot) => snapshot.item.type === 'function_call' && snapshot.item.name === name)
    .map((snapshot) => ({ surface: snapshot.surface, item: snapshot.item }));
}

// ── Responses-body readers (the shapes Codex actually sends) ──────────────

function itemsOf(body) {
  return Array.isArray(body && body.input) ? body.input : [];
}

function functionCalls(body) {
  return itemsOf(body).filter((item) => item && item.type === 'function_call');
}

function functionCallOutputs(body) {
  return itemsOf(body).filter((item) => item && item.type === 'function_call_output');
}

function agentMessages(body) {
  return itemsOf(body).filter((item) => item && item.type === 'agent_message');
}

// The Codex agent-message attribution envelope, matched exactly as the production codec does: the
// task/reply is everything after the `Payload:` header line.
const AGENT_PAYLOAD_LINE_RE = /(^|\n)[ \t]*Payload:([ \t]*)\n?/;

/** The readable text of one Codex `agent_message` (the envelope's payload when it has one). */
function agentMessagePayload(item) {
  const text = (Array.isArray(item && item.content) ? item.content : [])
    .map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('');
  const match = AGENT_PAYLOAD_LINE_RE.exec(text);
  return match ? text.slice(match.index + match[0].length) : text;
}

/**
 * Every child reply the parent's transcript ACTUALLY carries: a V2 readable `agent_message`
 * payload, or a V1 `wait_agent` output's `status[<agent id>].completed` text. The scripted lead may
 * only build its answer from one of these -- never from its own copy of the nonce.
 */
function childReplies(body) {
  const replies = [];
  for (const item of itemsOf(body)) {
    if (item && item.type === 'agent_message') {
      const text = agentMessagePayload(item);
      if (text) replies.push(text);
    }
  }
  for (const output of functionCallOutputs(body)) {
    let parsed = null;
    try { parsed = JSON.parse(String(output.output)); } catch { /* a non-JSON output carries no status map */ }
    for (const status of Object.values((parsed && parsed.status) || {})) {
      if (status && typeof status.completed === 'string' && status.completed) replies.push(status.completed);
    }
  }
  return replies;
}

/**
 * The initial-task text a child turn carries, exactly as that turn spells it: V2 delivers it as the
 * readable `agent_message` payload, V1 as an ordinary user turn. Only texts containing the task
 * challenge are returned, so Codex's own injected user context (AGENTS.md / environment block) can
 * never be mistaken for the task. Used to prove the payload is never mutated between turns.
 */
function childTaskPayloads(body, challenge) {
  const texts = [];
  for (const item of itemsOf(body)) {
    if (!item) continue;
    if (item.type === 'agent_message') {
      texts.push(agentMessagePayload(item));
      continue;
    }
    if (item.type === 'message' && item.role === 'user') {
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if (part && typeof part.text === 'string') texts.push(part.text);
      }
    }
  }
  return texts.filter((text) => typeof text === 'string' && text.length > 0 && text.includes(challenge));
}

/**
 * The `x-codex-turn-metadata` object a request carries, or null. Measured shape on 0.162.1: a JSON
 * object with this request's own `thread_id`, the spawning `parent_thread_id`, `agent_name`,
 * `subagent_kind: "thread_spawn"` and `thread_source: "subagent"` (see the header note).
 */
function parseTurnMetadata(headers) {
  const raw = headers && headers['x-codex-turn-metadata'];
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

function namespaceTools(body) {
  const tools = Array.isArray(body && body.tools) ? body.tools : [];
  return tools.filter((tool) => tool && tool.type === 'namespace' && typeof tool.name === 'string');
}

/** The collaboration namespace Codex actually advertised on this turn, or null. */
function collaborationDeclaration(body) {
  return namespaceTools(body).find((tool) => COLLABORATION_NAMESPACES.includes(tool.name)) || null;
}

function memberNames(declaration) {
  return (declaration && Array.isArray(declaration.tools) ? declaration.tools : [])
    .map((member) => member && member.name)
    .filter(Boolean);
}

function memberDeclaration(declaration, name) {
  const members = declaration && Array.isArray(declaration.tools) ? declaration.tools : [];
  return members.find((member) => member && member.name === name) || null;
}

/** Every bare tool name the request advertised (plain functions and custom tools). */
function advertisedToolNames(body) {
  const tools = Array.isArray(body && body.tools) ? body.tools : [];
  return tools.filter((tool) => tool && (tool.type === 'function' || tool.type === 'custom'))
    .map((tool) => tool.name).filter(Boolean);
}

function resolveShellTool(body) {
  const names = advertisedToolNames(body);
  return SHELL_TOOL_CANDIDATES.find((name) => names.includes(name)) || null;
}

function schemaKeys(member) {
  const properties = member && member.parameters && member.parameters.properties;
  return properties && typeof properties === 'object' ? Object.keys(properties) : [];
}

function requiredKeys(member) {
  const required = member && member.parameters && member.parameters.required;
  return Array.isArray(required) ? required : [];
}

/** True when a content part carries non-null ciphertext (the V2 task-encryption shape). */
function hasOpaqueContent(item) {
  if (!item || typeof item !== 'object') return false;
  const holders = [item, ...(Array.isArray(item.content) ? item.content : [])];
  return holders.some((holder) => holder && typeof holder === 'object'
    && holder.encrypted_content !== null && holder.encrypted_content !== undefined);
}

// ── codex --json output ──────────────────────────────────────────────────

function jsonLines(stdout) {
  return String(stdout || '').split('\n').filter((line) => line.trim())
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
}

/** Every `item.completed` item codex printed (0.162.1 uses the dotted event name). */
function completedItems(stdout) {
  return jsonLines(stdout)
    .filter((event) => event.type === 'item.completed' || event.type === 'item_completed')
    .map((event) => event.item)
    .filter(Boolean);
}

/** The lead's own final answer text(s). */
function agentMessageTexts(stdout) {
  return completedItems(stdout).filter((item) => item.type === 'agent_message')
    .map((item) => String(item.text == null ? '' : item.text));
}

// ── scripted conversation ────────────────────────────────────────────────

/**
 * The one conversation this fixture knows how to drive, parameterised per cell:
 *   lead:  spawn_agent(advertised namespace) → wait_agent(advertised args) → [followup_task] → final text
 *   child: exec_command writes a fresh nonce + the challenge, then answers with them
 *
 * Every tool name and argument key is taken from the ADVERTISED declaration (and validated
 * against it), so a shape change in the installed CLI surfaces as a recorded protocol issue
 * instead of a silently different tool call.
 */
function createDelegationConversation({ namespace, challenge, nonce, artifactPath, correction = null, correctionNonce = null }) {
  const taskMessage = `Task challenge: ${challenge}`;
  const childCommand = `printf '%s\\n' '${challenge}:${nonce}' > '${artifactPath}' && cat '${artifactPath}'`;
  const childFinal = `child finished ${challenge} nonce ${nonce}`;
  const correctionFinal = `child applied correction ${correction} nonce ${correctionNonce}`;
  const state = {
    namespace, namespaceSeen: null, namespaceMembers: [], spawnArgs: null, waitArgs: null,
    followupArgs: null, childCommand: null, childFinal: null, correctionFinal: null,
    protocolIssues: [], leadTurns: 0, childTurns: 0, spawned: false, childExecSent: false,
    followupSent: false, waitSent: 0, shellTool: null,
    observedReply: null, observedCorrectionReply: null,
  };

  function issue(entry) {
    state.protocolIssues.push(entry);
  }

  /** Validate scripted args against the advertised declaration, recording every mismatch. */
  function scriptedArgs(memberName, member, candidate, where) {
    if (!member) {
      issue({ where, member: memberName, issue: 'advertised member missing from the collaboration namespace' });
      return candidate;
    }
    for (const key of Object.keys(candidate)) {
      if (!schemaKeys(member).includes(key)) {
        issue({ where, member: memberName, issue: 'argument not in the advertised schema', argument: key, advertised: schemaKeys(member) });
      }
    }
    for (const key of requiredKeys(member)) {
      if (!(key in candidate)) {
        issue({ where, member: memberName, issue: 'advertised required argument not sent', argument: key });
      }
    }
    return candidate;
  }

  function spawnArguments(member) {
    const base = namespace === 'collaboration'
      ? { task_name: 'wp5_probe_worker', message: taskMessage, agent_type: 'worker', fork_turns: 'none' }
      // V1's spawn_agent takes fork_context (false/omitted = no parent history).
      : { message: taskMessage, agent_type: 'worker' };
    return scriptedArgs('spawn_agent', member, base, 'spawn');
  }

  function waitArguments(member, spawnOutput) {
    const base = namespace === 'collaboration'
      ? { timeout_ms: 30000 }
      : { targets: [spawnTarget(spawnOutput)], timeout_ms: 30000 };
    return scriptedArgs('wait_agent', member, base, 'wait');
  }

  /** V1's spawn output carries the agent id; V2's carries the canonical task name. */
  function spawnTarget(spawnOutput) {
    const raw = spawnOutput && typeof spawnOutput.output === 'string' ? spawnOutput.output : '';
    try {
      const parsed = JSON.parse(raw);
      if (namespace === 'collaboration') return parsed.task_name || parsed.agent_id || raw;
      return parsed.agent_id || parsed.id || parsed.task_name || raw;
    } catch { return raw; }
  }

  function leadTurn(record) {
    state.leadTurns += 1;
    const declaration = collaborationDeclaration(record.body);
    const calls = functionCalls(record.body);
    const outputs = functionCallOutputs(record.body);
    const spawnCall = calls.find((call) => call.name === 'spawn_agent');
    const spawnOutput = spawnCall ? outputs.find((output) => output.call_id === spawnCall.call_id) : null;
    const waitCall = calls.find((call) => call.name === 'wait_agent');
    const waitOutput = waitCall ? outputs.find((output) => output.call_id === waitCall.call_id) : null;
    // Only a reply the parent transcript ACTUALLY carries counts (V2: a readable agent_message; V1:
    // the wait output's completed status). The scripted lead never invents the child's answer.
    const replies = childReplies(record.body);
    const firstReply = replies[0] || null;
    const correctedReply = correction ? replies.find((text) => text.includes(correction)) || null : null;
    if (firstReply) state.observedReply = firstReply;
    if (correctedReply) state.observedCorrectionReply = correctedReply;

    if (!declaration) {
      issue({ where: 'lead', turn: state.leadTurns, issue: 'no collaboration namespace advertised',
        namespaces: namespaceTools(record.body).map((tool) => tool.name) });
      return chatTextChunks('delegation harness: no collaboration namespace was advertised');
    }
    state.namespaceSeen = declaration.name;
    state.namespaceMembers = memberNames(declaration);
    if (declaration.name !== namespace) {
      issue({ where: 'lead', turn: state.leadTurns, issue: 'advertised namespace differs from this cell',
        advertised: declaration.name, expected: namespace });
    }

    if (!spawnCall) {
      // A turn with no spawn_agent call after we already spawned one is codex re-asking in a
      // fresh conversation; answer it instead of spawning a second worker.
      if (state.spawned) return chatTextChunks('delegation harness: the transcript lost its spawn_agent call');
      state.spawned = true;
      state.spawnArgs = spawnArguments(memberDeclaration(declaration, 'spawn_agent'));
      return chatToolCallChunks({ callId: 'call_spawn', name: 'spawn_agent', arguments: state.spawnArgs });
    }
    if (spawnCall && !spawnOutput) {
      issue({ where: 'lead', turn: state.leadTurns, issue: 'spawn_agent call carried no function_call_output' });
      return chatTextChunks('delegation harness: spawn produced no tool output');
    }
    if (!waitCall) return emitWait(declaration, spawnOutput);
    if (!waitOutput) {
      issue({ where: 'lead', turn: state.leadTurns, issue: 'wait_agent call carried no function_call_output' });
      return chatTextChunks('delegation harness: wait produced no tool output');
    }

    if (correction && !state.followupSent) {
      if (!firstReply) return boundedWait(declaration, spawnOutput, 'the first worker reply has not arrived in the parent transcript');
      const followupName = memberDeclaration(declaration, 'followup_task') ? 'followup_task'
        : memberDeclaration(declaration, 'send_message') ? 'send_message' : null;
      if (!followupName) {
        issue({ where: 'lead', turn: state.leadTurns, issue: 'no followup_task/send_message advertised for the correction cell',
          members: state.namespaceMembers });
        return chatTextChunks('delegation harness: no follow-up operation advertised');
      }
      state.followupSent = true;
      state.followupArgs = scriptedArgs(followupName, memberDeclaration(declaration, followupName),
        { target: spawnTarget(spawnOutput), message: correction }, 'followup');
      return chatToolCallChunks({ callId: 'call_followup', name: followupName, arguments: state.followupArgs });
    }
    const reply = correction ? correctedReply : firstReply;
    if (!reply) {
      return boundedWait(declaration, spawnOutput, correction
        ? 'the corrected worker reply has not arrived in the parent transcript'
        : 'the worker reply has not arrived in the parent transcript');
    }
    // Built FROM the observed reply: an unobserved child answer can never become the lead's final.
    return chatTextChunks(`lead final: ${reply}`);
  }

  function emitWait(declaration, spawnOutput) {
    state.waitSent += 1;
    state.waitArgs = waitArguments(memberDeclaration(declaration, 'wait_agent'), spawnOutput);
    return chatToolCallChunks({ callId: `call_wait_${state.waitSent}`, name: 'wait_agent', arguments: state.waitArgs });
  }

  /** Wait again (bounded) for a reply that has not appeared yet; never manufacture one. */
  function boundedWait(declaration, spawnOutput, reason) {
    if (state.waitSent < MAX_LEAD_WAITS) return emitWait(declaration, spawnOutput);
    issue({ where: 'lead', turn: state.leadTurns, issue: reason, waits: state.waitSent });
    return chatTextChunks('delegation harness: the worker reply never arrived');
  }

  function childTurn(record) {
    state.childTurns += 1;
    const calls = functionCalls(record.body);
    const shellTool = resolveShellTool(record.body) || state.shellTool;
    if (shellTool) state.shellTool = shellTool;
    const execCall = calls.find((call) => call.name === (shellTool || 'exec_command'));
    const execOutput = execCall ? functionCallOutputs(record.body).find((output) => output.call_id === execCall.call_id) : null;
    const transcript = JSON.stringify(itemsOf(record.body));

    if (!execCall && !state.childExecSent) {
      if (!shellTool) {
        issue({ where: 'child', turn: state.childTurns, issue: 'no supported shell tool advertised',
          tools: advertisedToolNames(record.body) });
      }
      state.childExecSent = true;
      state.childCommand = childCommand;
      return chatToolCallChunks({ callId: 'call_child_exec', name: shellTool || 'exec_command', arguments: { cmd: childCommand } });
    }
    if (execCall && !execOutput) {
      issue({ where: 'child', turn: state.childTurns, issue: 'the shell tool produced no tool output in the next child turn' });
      return chatTextChunks('delegation harness: child tool output missing');
    }
    if (correction && transcript.includes(correction)) {
      state.correctionFinal = correctionFinal;
      return chatTextChunks(correctionFinal);
    }
    state.childFinal = childFinal;
    return chatTextChunks(childFinal);
  }

  return {
    script: (record) => (record.isChild ? childTurn(record) : leadTurn(record)),
    evidence: () => ({
      namespace, namespaceSeen: state.namespaceSeen, namespaceMembers: state.namespaceMembers,
      spawnArgs: state.spawnArgs, waitArgs: state.waitArgs, followupArgs: state.followupArgs,
      childCommand: state.childCommand, childFinal: state.childFinal, correctionFinal: state.correctionFinal,
      shellTool: state.shellTool, protocolIssues: state.protocolIssues,
      leadTurns: state.leadTurns, childTurns: state.childTurns,
      observedReply: state.observedReply, observedCorrectionReply: state.observedCorrectionReply,
      artifactPath, taskMessage, challenge, nonce, correction, correctionNonce,
    }),
  };
}

// ── process + server plumbing ────────────────────────────────────────────

function isolatedEnv(root, home, port) {
  const proxy = `http://127.0.0.1:${port}`;
  // The real `codex` child gets the
  // sandbox env -- PATH is rebuilt by the builder (no inherited PATH key here), so the platform
  // plugin-wrapper dir that auto-runs `gh auth login` can never be on it, and no credential
  // handed down from the caller's shell survives. Keeps every key this fixture set.
  return buildSandboxCliEnv({
    baseEnv: {
      HOME: root,
      CODEX_HOME: home,
      TMPDIR: os.tmpdir(),
      // The local face is the ONLY reachable provider: every other destination is refused by
      // this fixture's own CONNECT handler, and the only credential is synthetic.
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      http_proxy: proxy,
      https_proxy: proxy,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      CTM_WORKER_TOKEN: 'delegation-local-fixture-token',
      CTM_TEST_AGENT_LAUNCH_DISABLED: '',
    },
  });
}

function runCodexProcess(argv, { cwd, env, timeoutMs, activeChildren }) {
  return new Promise((resolve) => {
    const child = spawn(CODEX, argv, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
      activeChildren.delete(child);
      resolve(result);
    };
    // A hang bound only: no test decision below reads elapsed time.
    const timer = setTimeout(() => {
      finish({ code: null, signal: 'SIGKILL', stdout, stderr: `${stderr}\n[delegation harness] killed after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk.toString()).slice(-MAX_CAPTURE_CHARS); });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-MAX_CAPTURE_CHARS); });
    child.on('error', (error) => finish({ code: null, signal: null, stdout, stderr: `${stderr}\n[delegation harness] spawn error: ${error.message}` }));
    child.on('close', (code, signal) => finish({ code, signal, stdout, stderr }));
    child.stdin.end();
  });
}

/**
 * @param {import('node:test').TestContext} t
 * @param {{ task?: object, timeoutMs?: number }} [options]
 *   `task` is createDelegationConversation()'s options; `artifactPath` is supplied by the
 *   fixture (it must live under this run's temp workspace, never in the repo).
 */
async function createDelegationCodecHarness(t, options = {}) {
  const { task, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delegation-codec-harness-'));
  const home = path.join(root, 'codex-home');
  const cwd = path.join(root, 'cwd');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });

  const artifactPath = path.join(cwd, ARTIFACT_NAME);
  const conversation = createDelegationConversation({ ...(task || {}), artifactPath });
  const roleFile = path.join(root, 'worker-role.toml');
  fs.writeFileSync(roleFile, `model = ${JSON.stringify(CHILD_MODEL)}\n`);
  // A REGULAR $HOME/.codex directory: Codex's sandbox rule refuses a symlinked
  // HOME/.codex, and the MDM-managed config names ~/.codex/example-skills as a writable root, so the
  // isolated policy conformance path needs the real directory to exist alongside the relocated
  // CODEX_HOME. Never the user's own ~/.codex: HOME is this run's temp root.
  fs.mkdirSync(path.join(root, '.codex', 'example-skills'), { recursive: true });

  const route = codecRoute();
  const requests = [];
  const activeChildren = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const url = String(req.url || '');
      // Codex's models manager expects {"models":[...]}; anything else (the analytics
      // probe, favicon, ...) 404s exactly like the capture stub.
      if (!/\/responses$/.test(url)) {
        const payload = /\/models$/.test(url) ? { models: [] } : {};
        res.writeHead(/\/models$/.test(url) ? 200 : 404, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
        return;
      }
      const record = {
        index: requests.length + 1,
        method: req.method,
        path: url,
        headers: req.headers,
        bytes: raw.length,
        contentEncoding: req.headers['content-encoding'] || null,
        isChild: Boolean(req.headers['x-openai-subagent']),
        subagent: req.headers['x-openai-subagent'] || null,
        parentThreadId: req.headers['x-codex-parent-thread-id'] || null,
        body: null,
        decodeError: null,
        mode: null,
        chatBody: null,
        toolNamespaceMap: {},
        refusal: null,
        scriptError: null,
        sse: [],
      };
      requests.push(record);
      try {
        record.body = decodeRequestBody(req.headers, raw);
      } catch (error) {
        record.decodeError = String((error && error.message) || error);
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `delegation harness could not decode the request body: ${record.decodeError}` } }));
        return;
      }
      // Production preflight (mode/refusal) then production request translation.
      const preflight = collaborationCodec.validateCollaborationInput(record.body);
      record.mode = preflight.ok ? preflight.value.mode : null;
      const translated = chatUpstream.responsesToChat(record.body, route);
      if (translated.error) {
        record.refusal = translated.error;
        res.writeHead(translated.error.status || 400, { 'content-type': 'application/json' });
        res.end(JSON.stringify(translated.error.body));
        return;
      }
      record.chatBody = translated.chatBody;
      record.toolNamespaceMap = translated.toolNamespaceMap;
      const transformer = new chatUpstream.ChatDeltaToResponsesSse({
        model: record.body.model,
        route,
        toolNamespaceMap: translated.toolNamespaceMap,
        customToolNames: translated.customToolNames,
      });
      const frames = [];
      try {
        for (const chunk of conversation.script(record) || []) frames.push(...transformer.onChunk(chunk));
        frames.push(...transformer.end());
      } catch (error) {
        record.scriptError = String((error && error.stack) || error);
        frames.length = 0;
        frames.push(...transformer.fail({
          error: { type: 'server_error', code: 'delegation_harness_script_error', message: 'loopback codec harness failed to script this turn' },
        }));
      }
      record.sse = frames;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.end(frames.join(''));
    });
  });
  server.on('connect', (_request, socket) => {
    // The loopback face is the only provider. Any accidental public HTTPS destination is
    // refused here and never receives a network tunnel.
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const env = isolatedEnv(root, home, port);

  t.after(async () => {
    for (const child of [...activeChildren]) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
    activeChildren.clear();
    await new Promise((resolve) => server.close(resolve));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
    catch { /* cleanup is best-effort */ }
  });

  const argsFor = ({ prompt, multiAgentV2 = false, extraArgs = [] }) => [
    'exec', '--skip-git-repo-check', '--json',
    ...codexWorkerProviderArgs({ proxyPort: port, alias: ALIAS, model: LEAD_MODEL }),
    // criterion 2: multi_agent on for both cells, multi_agent_v2 explicit per cell. There is no
    // multi_agent_v1 flag: V1 is what multi_agent_v2=false selects.
    '-c', 'features.multi_agent=true',
    '-c', `features.multi_agent_v2=${multiAgentV2 ? 'true' : 'false'}`,
    // A declared, isolated role: it sets only the child's model, so the parent keeps its own
    // model/account/provider (the role file lives in this run's temp root).
    '-c', `agents.worker.description=${JSON.stringify('delegation isolated conformance worker role')}`,
    '-c', `agents.worker.config_file=${JSON.stringify(roleFile)}`,
    '-s', 'workspace-write',
    ...extraArgs,
    prompt,
  ];

  return {
    root, home, cwd, port, baseUrl: `http://127.0.0.1:${port}`, env, route, requests,
    artifactPath, roleFile, conversation,
    argsFor,
    run: (argv, overrides = {}) => runCodexProcess(argv, {
      cwd: overrides.cwd || cwd, env: overrides.env || env, timeoutMs: overrides.timeoutMs || timeoutMs, activeChildren,
    }),
    leadRequests: () => requests.filter((record) => !record.isChild),
    childRequests: () => requests.filter((record) => record.isChild),
    evidence: () => conversation.evidence(),
  };
}

module.exports = {
  ARTIFACT_NAME,
  CHILD_MODEL,
  CODEX,
  COLLABORATION_NAMESPACES,
  LEAD_MODEL,
  agentMessages,
  agentMessageTexts,
  agentMessagePayload,
  chatTextChunks,
  chatToolCallChunks,
  childReplies,
  codecRoute,
  codexBinaryDigest,
  codexVersionFor,
  collaborationDeclaration,
  completedItems,
  createDelegationCodecHarness,
  createDelegationConversation,
  emittedItemSnapshots,
  functionCallOutputs,
  functionCallSurfaces,
  functionCalls,
  hasOpaqueContent,
  itemsOf,
  jsonLines,
  memberDeclaration,
  memberNames,
  namespaceTools,
  OUTPUT_ITEM_SURFACES,
  parseTurnMetadata,
  parseSseFrames,
  childTaskPayloads,
};
