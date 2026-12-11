'use strict';

// REQUEST-side chat/completions translation, hand-split VERBATIM out of
// lib/model-proxy/chat-upstream.js when that file reached the 1500-line cap (tools/file-size-lint.js).
//
// Everything here turns a CLIENT request into the OpenAI-style chat/completions body an upstream
// understands: the Anthropic Messages and Responses payloads plus their tool/reasoning/effort
// mapping, the token counter, the collaboration-codec preflight, and the two small text/extraction
// helpers and constants both halves share. The response/streaming half (the delta -> SSE encoders)
// stays in chat-upstream.js, which re-exports every name below, so no caller changes.
//
// Pure translation: no I/O, no module state. A leaf — it requires nothing that reaches
// chat-upstream.js back, so lib/** stays acyclic.

const crypto = require('node:crypto');
const { POLICY_MAX_OUTPUT_TOKENS_PER_REQUEST } = require('./output-cap');
const { upstreamRequest } = require('./upstream-http');
const localTokenCount = require('./local-token-count');
const { normalizeUpstreamOutcome } = require('./upstream-outcome');
// The pure
// collaboration codec -- request preflight, readable agent_message conversion and
// the one translated function-call constructor. A leaf module: no I/O, no state.
const {
  validateCollaborationInput,
  agentMessageToChat,
  makeTranslatedFunctionCall,
  messageForCode,
} = require('./collaboration-codec');
// Pure wire-name planning: flatten the codec's namespace declarations to chat
// functions that can never share a name (the Bedrock duplicate-name 400).
const { planToolWireNames } = require('./tool-wire-names');

function _randId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

function _extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === 'text')
      .map((b) => (typeof b.text === 'string' ? b.text : ''))
      .join('\n');
  }
  return '';
}

// This chat-translate route has no image input, so an image that the client
// did send must be VISIBLE to the model as an omitted marker rather than silently
// dropped (which made the model claim it saw nothing). Order is
// preserved: the marker lands at the image block's position in the text run.
const IMAGE_OMITTED_TEXT = '[image omitted: this model route has no image input]';

// Text+image extraction used ONLY for tool_result content and user content
// block runs. Kept separate from _extractText so that function's other callers
// (system hoisting, assistant text, Responses content) keep their exact
// text-only behaviour.
function _extractTextWithImages(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (!b) return null;
        if (b.type === 'text') return typeof b.text === 'string' ? b.text : '';
        if (b.type === 'image') return IMAGE_OMITTED_TEXT;
        return null;
      })
      .filter((s) => s !== null)
      .join('\n');
  }
  return '';
}

// A client-supplied effort value
// (Claude Code's output_config.effort, or the Responses API's reasoning.effort)
// maps onto the chat/completions body's reasoning_effort field. EFFORT_ALIAS
// normalizes the small set of values clients actually send; anything not in this
// table falls back to the route's configured default (the
// route.reasoningEffortDefault) rather than propagating an unrecognized string
// to the upstream template.
const EFFORT_ALIAS = Object.freeze({
  low: 'low',
  medium: 'medium',
  high: 'medium',
  xhigh: 'xhigh',
  max: 'xhigh',
  minimal: 'low',
});

function reasoningFieldFor(route) {
  return route && Object.prototype.hasOwnProperty.call(route, 'reasoningField')
    ? route.reasoningField
    : 'reasoning';
}

// The raw chat/completions finish_reason of a non-stream response (or null),
// exposed so the faces can put it on the telemetry log line without re-reading the
// response shape themselves.
function choiceFinishReason(chatJson) {
  return (chatJson && chatJson.choices && chatJson.choices[0] && chatJson.choices[0].finish_reason) || null;
}

// null/absent = "not configured, detect" (GLM/DeepSeek send reasoning_content; vLLM/OpenRouter send reasoning).
const DETECTED_REASONING_FIELDS = Object.freeze(['reasoning_content', 'reasoning']);

// delta-key telemetry caps -- a hostile/garbled upstream can't grow the
// set (or the log line it feeds) unboundedly.
const DELTA_KEY_CAP = 16;
const DELTA_KEY_MAX_LEN = 32;

function reasoningFieldsFor(route) {
  const f = route && route.reasoningField;
  return typeof f === 'string' && f.length > 0 ? [f] : DETECTED_REASONING_FIELDS;
}

/**
 * Returns the value of the first field in `fields` that holds a non-empty string
 * on `obj`, else null. The response-reading mirror of reasoningFieldsFor --
 * a route without a configured reasoning field gets probed across the known
 * upstream candidates in order, so GLM/DeepSeek's `reasoning_content` streams
 * as thinking instead of being dropped.
 * @param {object|null} obj parsed chat/completions delta or message object
 * @param {string[]} fields candidate reasoning field names
 * @returns {string|null}
 */
function firstString(obj, fields) {
  if (!obj) return null;
  for (const f of fields) {
    const v = obj[f];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return null;
}

/**
 * @param {*} effortIn client-supplied effort value (any type; only strings are looked up)
 * @param {object} route route.reasoningEffortDefault ∈ {'low','medium','xhigh','off'}; missing route/field treated as 'medium'
 * @returns {'low'|'medium'|'xhigh'|null} null means "omit reasoning_effort" (route default is 'off')
 */
function mapEffort(effortIn, route) {
  if (typeof effortIn === 'string') {
    const alias = EFFORT_ALIAS[effortIn.toLowerCase()];
    if (alias) return alias;
  }
  const routeDefault = (route && route.reasoningEffortDefault) || 'medium';
  return routeDefault === 'off' ? null : routeDefault;
}

// ── Responses custom (freeform) tool → chat function ────────────────
//
// Chat Completions has no freeform tool type, so a Responses `{type:'custom'}`
// tool (Codex's apply_patch) crosses the wire as an ordinary function with one
// required string parameter `input`. The original description is kept verbatim;
// when the tool declares a grammar, one extra sentence tells the model what
// `input` must contain. The no-format variant omits that sentence.
function customToolToChatFunction(tool) {
  const format = tool.format;
  const grammar = format && format.type === 'grammar' && typeof format.definition === 'string' && format.definition.length > 0
    ? `\n\nPass the raw tool input in the string argument \`input\` (not JSON-encoded content). It must match this ${format.syntax || 'lark'} grammar:\n${format.definition}`
    : '';
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: `${tool.description || ''}${grammar}`,
      parameters: {
        type: 'object',
        properties: { input: { type: 'string', description: 'Raw input, e.g. the complete patch text.' } },
        required: ['input'],
        additionalProperties: false,
      },
    },
  };
}

// The chat `input` of a custom tool call is the decoded `input` string when
// the args parse to one, else the raw args string. There is no repair: a
// malformed patch reaches apply_patch, which reports its own parse error.
function customToolInputFromArgs(args) {
  try {
    const parsed = JSON.parse(args);
    if (parsed && typeof parsed.input === 'string') return parsed.input;
  } catch {
    /* expected: malformed args are passed raw so apply_patch reports the parse error to the model */
  }
  return args;
}

// The chat field reasoning is replayed under. A configured non-empty field
// wins; otherwise the default 'reasoning_content' (NOT the Anthropic face's
// 'reasoning'). effectiveRoute.reasoningField is null whenever the capability means
// "detect" (a route with no capability is null too) -- so a null must never
// reach the safety check or the write, or every such request would 400/land under the
// wrong key. Shared by the Anthropic replay write and the Responses fold.
function replayReasoningField(route) {
  const f = route && route.reasoningField;
  return typeof f === 'string' && f.length > 0 ? f : 'reasoning_content';
}

// The truthful terminal outcome for a chat finish_reason. `length` and
// `content_filter` are truncated/filtered replies, NOT completed turns -- Codex
// raises them as incomplete instead of silently ending the turn. 'stop' and
// 'tool_calls' are the only completed reasons; anything else keeps the pre-existing
// stream_interrupted error.
const RESPONSES_INCOMPLETE = Object.freeze({ length: 'max_output_tokens', content_filter: 'content_filter' });

/**
 * @param {string|undefined} finish raw chat/completions finish_reason
 * @returns {{status:string, incomplete_details?:{reason:string}}}
 */
function responsesTerminalFor(finish) {
  if (finish === 'stop' || finish === 'tool_calls') return { status: 'completed' };
  if (Object.hasOwn(RESPONSES_INCOMPLETE, finish)) {
    return { status: 'incomplete', incomplete_details: { reason: RESPONSES_INCOMPLETE[finish] } };
  }
  return { status: 'stream_interrupted' };
}

// Requirement 5: a replayed `function_call` that names a namespace member whose
// pair was qualified in THIS request must carry the qualified wire name (the name
// the model was declared and will echo back); every other call keeps its own name
// byte-for-byte. The reverse map is empty for a collision-free request.
function _replayWireName(item, wireNameByMember) {
  if (!(wireNameByMember instanceof Map) || typeof item.namespace !== 'string' || !item.namespace) return item.name;
  const wire = wireNameByMember.get(`${item.namespace}\0${item.name}`);
  return typeof wire === 'string' ? wire : item.name;
}

// Fold a maximal run of consecutive Responses items that represent ONE model
// step -- `reasoning`, an assistant `message`, `function_call` and
// `custom_tool_call` -- into a single chat assistant message. DeepSeek renders a
// split pair (text, then tool call) as TWO assistant turns, and Codex/Claude both
// echo the run as one step. Any other item type ends the run.
// @param {object[]} run consecutive foldable items, in input order
// @param {string} reasoningField chat field to carry the run's reasoning text under
// @param {Map<string,string>} [wireNameByMember] `namespace\0name` -> qualified wire
//   name, so a replayed `function_call` for a colliding namespace member uses the
//   SAME qualified name the model was declared (and will echo back). Absent/empty for
//   a request with no collision, which keeps the bare name exactly as today.
// @returns {{role:'assistant', content:string|null, tool_calls?:object[]}} folded message
function foldAssistantRun(run, reasoningField, wireNameByMember) {
  const texts = [];
  const reasoningTexts = [];
  const toolCalls = [];
  for (const item of run) {
    if (item.type === 'reasoning') {
      // The Responses request preflight refuses opaque encrypted history before
      // folding; this helper only replays the plain reasoning_text surface.
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if (part && part.type === 'reasoning_text' && typeof part.text === 'string') reasoningTexts.push(part.text);
      }
      continue;
    }
    if (item.type === 'function_call') {
      toolCalls.push({
        id: item.call_id || item.id,
        type: 'function',
        function: { name: _replayWireName(item, wireNameByMember), arguments: item.arguments || '{}' },
      });
      continue;
    }
    if (item.type === 'custom_tool_call') {
      // A custom tool call replays as a normal function call whose single
      // `input` argument carries the raw tool input.
      toolCalls.push({
        id: item.call_id || item.id,
        type: 'function',
        function: { name: item.name, arguments: JSON.stringify({ input: item.input }) },
      });
      continue;
    }
    if (item.type === 'message') {
      const text = _extractText(
        Array.isArray(item.content)
          ? item.content.map((c) => ({ type: 'text', text: c && (c.text || '') }))
          : item.content,
      );
      if (text) texts.push(text);
    }
  }
  const out = { role: 'assistant' };
  out.content = texts.length > 0 ? texts.join('\n') : null;
  if (reasoningTexts.length > 0) out[reasoningField] = reasoningTexts.join('\n');
  if (toolCalls.length > 0) out.tool_calls = toolCalls;
  return out;
}

// ── Anthropic Messages request → chat/completions request ───────

// A request whose ONLY tools are Anthropic SERVER tools is refused, never
// answered from memory. Claude Code's WebSearch sends its own nested request
// `tools:[{type:'web_search_20250305',name:'web_search',max_uses:8}]` with
// tool_choice auto; dropping that (the legacy behaviour) left a plain completion
// the routed model answered from its own knowledge, which Claude Code then showed
// as a successful search. Returns the translator's
// existing error shape, or null when the request is not server-tool-only -- a
// mixed list (>=1 client tool) keeps today's drop-the-server-tool behaviour
// and a request without tools is untouched.
function _serverToolOnlyRefusal(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return null;
  const isServerTool = (t) => t && typeof t.type === 'string' && t.type !== 'custom';
  const serverTools = tools.filter(isServerTool);
  if (serverTools.length === 0) return null;
  if (tools.some((t) => t && !isServerTool(t))) return null;
  const names = serverTools.slice(0, 8).map((t) => String(t.name || '').slice(0, 64)).join(', ');
  return { error: { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'server_tool_unsupported: this route cannot run Anthropic server tools (' + names + ')' } } } };
}

/**
 * @param {object} anthropicBody
 * @param {object} route
 * @returns {{chatBody:object}|{error:{status:number, body:object}}}
 */
function anthropicMessagesToChat(anthropicBody, route) {
  const body = anthropicBody || {};
  // Reasoning replay into the chat history is ON by default -- a route whose
  // capability sets reasoning_replay to null (or omits it) still replays, exactly
  // as 'text' does. Only a protected chat field would make that unsafe.
  const replayReasoning = !route || route.reasoningReplay == null || route.reasoningReplay === 'text';
  // Check the field replay will ACTUALLY write to (replayReasoningField maps a
  // null/unset field to the default), so the 400 fires only for a CONFIGURED
  // unsafe field -- a route whose capability means "detect" (null) must not 400.
  if (route && replayReasoning && !localTokenCount.isSafeReasoningField(replayReasoningField(route))) {
    return { error: { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'reasoning history field is invalid' } } } };
  }
  const systemParts = [];

  // top-level system (string or text blocks).
  if (typeof body.system === 'string' && body.system.length > 0) {
    systemParts.push(body.system);
  } else if (Array.isArray(body.system)) {
    const t = _extractText(body.system);
    if (t) systemParts.push(t);
  }

  const chatMessages = [];
  const inMessages = Array.isArray(body.messages) ? body.messages : [];
  // Only a LEADING run of role:"system" entries (before
  // any user/assistant message) hoists into the single leading system message.
  // A role:"system" entry after the first user/assistant message is per-turn
  // content (Claude Code's <system-reminder> blocks) -- hoisting it would move
  // fresh text to the head of the prompt and break the upstream prefix cache on
  // every turn. Emit it in place as a user message instead.
  let sawConversationMessage = false;

  for (const msg of inMessages) {
    if (msg.role === 'system') {
      if (!sawConversationMessage) {
        // Leading role:"system" entries still hoist.
        const t = _extractText(msg.content);
        if (t) systemParts.push(t);
      } else {
        // Mid-conversation system entry -> in-place user message.
        const t = _extractText(msg.content);
        if (t) chatMessages.push({ role: 'user', content: t });
      }
      continue;
    }
    if (msg.role === 'user' || msg.role === 'assistant') sawConversationMessage = true;
    if (msg.role === 'user') {
      const content = msg.content;
      if (typeof content === 'string') {
        if (content.length > 0) chatMessages.push({ role: 'user', content });
        continue;
      }
      if (!Array.isArray(content)) continue;
      // tool_result blocks -> tool messages; text blocks before/after
      // become separate user messages, order preserved.
      let textBuf = [];
      const flushText = () => {
        if (textBuf.length > 0) {
          chatMessages.push({ role: 'user', content: textBuf.join('\n') });
          textBuf = [];
        }
      };
      for (const block of content) {
        if (block && block.type === 'tool_result') {
          flushText();
          const raw = block.content;
          let text;
          if (typeof raw === 'string') text = raw;
          else if (Array.isArray(raw)) text = _extractTextWithImages(raw);
          else text = '';
          chatMessages.push({
            role: 'tool',
            tool_call_id: block.tool_use_id,
            content: text && text.length > 0 ? text : '(no output)',
          });
        } else if (block && block.type === 'text') {
          if (typeof block.text === 'string') textBuf.push(block.text);
        } else if (block && block.type === 'image') {
          // An image block in a user turn contributes the omitted marker at
          // its position so text order is preserved.
          textBuf.push(IMAGE_OMITTED_TEXT);
        }
      }
      flushText();
      continue;
    }
    if (msg.role === 'assistant') {
      const content = msg.content;
      if (typeof content === 'string') {
        if (content.length > 0) chatMessages.push({ role: 'assistant', content });
        continue;
      }
      if (!Array.isArray(content)) continue;
      // Text -> content; tool_use -> tool_calls; thinking dropped.
      const textParts = [];
      const toolCalls = [];
      const reasoningParts = [];
      for (const block of content) {
        if (!block) continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text);
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input || {}),
            },
          });
        } else if (replayReasoning && block.type === 'thinking' && typeof block.thinking === 'string'
          && !(Object.hasOwn(block, 'signature') && (typeof block.signature !== 'string' || block.signature.length !== 0))) {
          // An UNSIGNED thinking block replays into the reasoning field.
          // A signed thinking block, a redacted_thinking block, or any other opaque
          // block is dropped -- with replay on by default, a mixed-model history
          // (e.g. a lead switched from Opus to a chat model) must degrade to "no
          // prior reasoning" instead of 400ing every request.
          reasoningParts.push(block.thinking);
        }
        // signed 'thinking' / 'redacted_thinking' / malformed blocks dropped.
      }
      const out = { role: 'assistant' };
      if (textParts.length > 0) out.content = textParts.join('');
      else out.content = null;
      if (toolCalls.length > 0) out.tool_calls = toolCalls;
      if (reasoningParts.length > 0) out[replayReasoningField(route)] = reasoningParts.join('');
      chatMessages.push(out);
      continue;
    }
  }

  const messages = [];
  if (systemParts.length > 0) {
    messages.push({ role: 'system', content: systemParts.join('\n\n') });
  }
  messages.push(...chatMessages);

  const chatBody = {
    model: body.model,
    messages,
    stream: !!body.stream,
  };
  // Ask the upstream for a trailing usage-only chunk on every streaming
  // request so ChatDeltaToAnthropicSse/ChatDeltaToResponsesSse have real token
  // counts to report instead of the 0/0 the client was seeing.
  if (chatBody.stream) chatBody.stream_options = { include_usage: true };

  // Only CLIENT tools become chat functions. Anthropic SERVER tools
  // (web_search_20250305, web_fetch_*, ...) carry a versioned `type`; Claude
  // Code's own tools have no `type` (or `type:'custom'`). A server tool used to
  // become a fake function with an empty schema, which the upstream called with
  // garbage args -- drop it instead.
  const clientTools = Array.isArray(body.tools)
    ? body.tools.filter((t) => t && !(typeof t.type === 'string' && t.type !== 'custom'))
    : [];
  const serverToolRefusal = _serverToolOnlyRefusal(body.tools);
  if (serverToolRefusal) return serverToolRefusal;
  if (clientTools.length > 0) {
    chatBody.tools = clientTools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.input_schema || { type: 'object', properties: {} },
      },
    }));
    // tool_choice is only meaningful alongside tools -- emitting one
    // without a tools[] array is rejected by strict OpenAI-compatible servers,
    // so a request carrying no tools at all gets NEITHER key, not a bare
    // tool_choice; an all-server-tool request already 400'd above.
    if (body.tool_choice) {
      const tc = body.tool_choice;
      // `none` is a REAL Anthropic tool_choice value ("the model must not
      // call any tool") and Chat Completions has the identical value, so it is translated, not
      // dropped into the `auto` fallthrough. This is what carries CTM's bounded finalization to a
      // chat-translated worker route: the final request asks for a written report and no tool call.
      if (tc.type === 'none') chatBody.tool_choice = 'none';
      else if (tc.type === 'any') chatBody.tool_choice = 'required';
      else if (tc.type === 'tool') {
        // A tool_choice naming a dropped server tool must not become a
        // function choice the upstream can't resolve -- fall back to 'auto'.
        const keptNames = new Set(clientTools.map((t) => t.name));
        chatBody.tool_choice = keptNames.has(tc.name)
          ? { type: 'function', function: { name: tc.name } }
          : 'auto';
      } else chatBody.tool_choice = 'auto';
    }
  }

  // max_tokens capped by route.maxOutputTokens; thinking/metadata/cache_control
  // still ignored (never copied above) -- but output_config.effort is now mapped
  // rather than dropped.
  const cap = route && Number.isFinite(route.maxOutputTokens) ? route.maxOutputTokens : POLICY_MAX_OUTPUT_TOKENS_PER_REQUEST;
  const requested = Number.isFinite(body.max_tokens) ? body.max_tokens : cap;
  chatBody.max_tokens = Math.min(requested, cap);

  // Claude Code's output_config.effort -> the route contract's
  // per-level reasoning params (route.reasoningParams[level]), not a hardcoded
  // reasoning_effort field -- a route's shape (thinking:{...}, reasoning_effort,
  // or nothing) comes entirely from the worker-route contract.
  const effortIn = body.output_config && body.output_config.effort;
  const mapped = mapEffort(effortIn, route);
  const exactConfiguredEffort = typeof effortIn === 'string' && route && route.reasoningParams
    && Object.hasOwn(route.reasoningParams, effortIn);
  const level = exactConfiguredEffort ? effortIn : (mapped || 'off');
  Object.assign(chatBody, (route && route.reasoningParams && route.reasoningParams[level]) || {});

  return { chatBody, effortLevel: level };
}

// ── count_tokens ───────────────────────────────────────────────────

function anthropicCountTokens(anthropicBody) {
  const body = anthropicBody || {};
  const parts = [];
  if (body.system !== undefined) parts.push(JSON.stringify(body.system));
  if (body.messages !== undefined) parts.push(JSON.stringify(body.messages));
  if (body.tools !== undefined) parts.push(JSON.stringify(body.tools));
  const bytes = Buffer.byteLength(parts.join(''), 'utf8');
  return { input_tokens: Math.ceil(bytes / 4) };
}

// ── Responses request → chat/completions request ────────────────

// This route's existing refusal envelope (400 / invalid_request_error) plus
// only the codec's safe typed facts -- never provider text and never the payload.
function collaborationRefusal(issue) {
  return {
    error: {
      status: 400,
      body: { error: {
        type: 'invalid_request_error',
        code: issue.code,
        message: messageForCode(issue.code),
        itemIndex: issue.itemIndex,
        field: issue.field,
        itemType: issue.itemType,
      } },
    },
  };
}

/**
 * @param {object} responsesBody
 * @param {object} route
 * @returns {{chatBody:object}|{error:{status:number, body:object}}}
 */
function responsesToChat(responsesBody, route) {
  const body = responsesBody || {};

  if (body.store === true || body.previous_response_id) {
    return {
      error: {
        status: 400,
        body: {
          error: {
            type: 'invalid_request_error',
            code: 'unsupported_parameter',
            message: 'store:true and previous_response_id are not supported by this proxy; send full input each turn.',
          },
        },
      },
    };
  }

  const systemParts = [];
  if (typeof body.instructions === 'string' && body.instructions.length > 0) {
    systemParts.push(body.instructions);
  }

  const chatMessages = [];
  // One shared preflight, before ANY upstream request. It owns the
  // opaque/encrypted history refusal (compaction/item_reference, non-null
  // encrypted_content, nonempty or malformed encrypted_function_args), the readable
  // agent_message check, and the tool-declaration collection over top-level `tools`
  // plus developer `additional_tools` items. The refusal keeps this route's exact
  // error envelope (400 / invalid_request_error) and adds only safe item-index/field
  // facts -- never provider text and never the payload.
  const preflight = validateCollaborationInput(body);
  if (!preflight.ok) {
    return collaborationRefusal(preflight.error);
  }
  // The preflight dropped any reasoning item's own foreign ciphertext
  // (its plaintext reasoning_text survives). Never a silent drop -- one line, once
  // per request, matching the [model-proxy] tag this proxy's neighbours use.
  if (preflight.value.droppedReasoningCiphertext > 0) {
    process.stderr.write(`[model-proxy] dropped ${preflight.value.droppedReasoningCiphertext} foreign reasoning ciphertext item(s)\n`);
  }
  // `input` may be a plain string per the Responses API spec
  // (e.g. codex/other clients sending `{"input":"Say OK."}`) -- the codec normalizes
  // it to exactly one user turn so an empty conversation is never sent (vLLM
  // rejected that outright: "Cannot apply chat template to an empty conversation").
  const { items, tools: declaredTools } = preflight.value;

  // (Requirement 5) The wire-name plan is computed from the DECLARATIONS before any
  // input item is folded, so a replayed function_call can be re-emitted under the
  // qualified name its namespace member was declared with (see _replayWireName).
  const plan = planToolWireNames(declaredTools);

  // Same leading-run rule as anthropicMessagesToChat --
  // only a system/developer item before the first user/assistant item hoists.
  let sawConversationItem = false;

  // Consecutive reasoning / assistant-message / function_call /
  // custom_tool_call items are ONE model step; foldAssistantRun merges the run
  // into a single assistant message (a split pair renders as two assistant turns
  // upstream). Any other item type ends the run.
  const reasoningField = replayReasoningField(route);
  let run = [];
  const flushRun = () => {
    if (run.length === 0) return;
    const folded = foldAssistantRun(run, reasoningField, plan.wireNameByMember);
    run = [];
    // A run that contributed only an opaque encrypted_content reasoning item
    // (no text, no calls, no reasoning) folds to nothing -- drop the empty message
    // rather than emit `{role:'assistant', content:null}`.
    if (folded.content !== null || folded.tool_calls || folded[reasoningField] !== undefined) chatMessages.push(folded);
  };

  for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
    const item = items[itemIndex];
    if (!item) continue;
    // A readable Codex `agent_message` -- the initial NEW_TASK, a
    // follow-up, or a child's FINAL_ANSWER -- is one chat USER message. The
    // assistant run is flushed first so the run boundary stays a real model step
    // (the invariant forbids two adjacent assistant messages), and the message
    // text keeps Codex's own attribution envelope byte-exact.
    if (item.type === 'agent_message') {
      flushRun();
      const converted = agentMessageToChat(item, itemIndex);
      if (!converted.ok) return collaborationRefusal(converted.error);
      chatMessages.push(converted.value);
      sawConversationItem = true;
      continue;
    }
    if (item.type === 'message' || (item.role && !item.type)) {
      const role = item.role;
      const text = _extractText(
        Array.isArray(item.content)
          ? item.content.map((c) => {
            // An input_image part is visible as the omitted marker instead of
            // silently vanishing.
            if (c && c.type === 'input_image') return { type: 'text', text: IMAGE_OMITTED_TEXT };
            return { type: 'text', text: c && (c.text || '') };
          })
          : item.content,
      );
      if (role === 'system' || role === 'developer') {
        flushRun();
        if (!sawConversationItem) {
          if (text) systemParts.push(text);
        } else if (text) {
          chatMessages.push({ role: 'user', content: text });
        }
        continue;
      }
      if (role === 'user') {
        flushRun();
        sawConversationItem = true;
        if (text) chatMessages.push({ role: 'user', content: text });
        continue;
      }
      if (role === 'assistant') {
        sawConversationItem = true;
        run.push(item);
        continue;
      }
      // An unknown-role message carries nothing to translate -- skip it WITHOUT
      // ending the run, so it can't split one model step into two assistant
      // messages (the invariant forbids adjacent assistant messages).
      continue;
    }
    if (item.type === 'reasoning' || item.type === 'function_call' || item.type === 'custom_tool_call') {
      run.push(item);
      continue;
    }
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      flushRun();
      const out = item.output;
      const text = typeof out === 'string' ? out : JSON.stringify(out);
      chatMessages.push({
        role: 'tool',
        tool_call_id: item.call_id,
        content: text && text.length > 0 ? text : '(no output)',
      });
      continue;
    }
    // local_shell_call / web_search_call / tool_search_call / mcp_* and anything
    // else stay dropped, and -- being
    // invisible to the chat wire -- do NOT end the run (a dropped item between two
    // halves of one model step must still fold to a single assistant message).
  }
  flushRun();

  const messages = [];
  if (systemParts.length > 0) messages.push({ role: 'system', content: systemParts.join('\n\n') });
  messages.push(...chatMessages);

  const chatBody = {
    model: body.model,
    messages,
    stream: !!body.stream,
  };
  // See the matching comment in anthropicMessagesToChat above.
  if (chatBody.stream) chatBody.stream_options = { include_usage: true };

  // Codex tools[] is not flat -- alongside plain
  // {type:'function',...} entries it carries {type:'namespace', name, tools:[...]}
  // (MCP servers grouped under one namespace, e.g. mcp__memda with 35 member
  // functions) and non-function entries like {type:'web_search', ...} with no
  // `name` at all. Mapping every top-level entry straight to a chat function (the
  // pre-fix behaviour) turned each namespace into a nameless/misnamed function and
  // sent web_search through with `function.name: undefined` -- vLLM's strict schema
  // rejects that ("Field required"). Flatten namespaces to their member functions,
  // drop anything that isn't `function`/`namespace`/`custom`, and never emit a tool
  // without a string name. The plan above (tool-wire-names.js) owns the FLATTENING
  // and the naming: a bare name claimed by more than one declaration is qualified
  // for its namespace members so every emitted name is unique (Bedrock rejects a
  // duplicate "already defined" tool).
  const { toolNamespaceMap, toolWireNames } = plan;
  // Names of the Responses `custom` (freeform) tools this request
  // converted, so the response side can emit their calls back as `custom_tool_call`.
  const customToolNames = new Set();
  // The declaration set is exactly what the codec collected --
  // top-level `tools` plus every developer `additional_tools` container, deduped,
  // with collaboration-world flattening collisions already refused.
  if (plan.entries.length > 0) {
    const flatTools = [];
    for (const entry of plan.entries) {
      if (entry.kind === 'custom') {
        customToolNames.add(entry.name);
        flatTools.push(customToolToChatFunction(entry.decl));
        continue;
      }
      flatTools.push({ type: 'function', function: { name: entry.wireName, description: entry.decl.description, parameters: entry.decl.parameters } });
    }
    if (flatTools.length > 0) chatBody.tools = flatTools;
  }
  if (body.tool_choice !== undefined) {
    const tc = body.tool_choice;
    if (typeof tc === 'string') chatBody.tool_choice = tc;
    else if (tc && tc.type === 'function' && tc.function) chatBody.tool_choice = tc;
    else if (tc && tc.type === 'function') chatBody.tool_choice = { type: 'function', function: { name: tc.name } };
  }

  const cap = route && Number.isFinite(route.maxOutputTokens) ? route.maxOutputTokens : POLICY_MAX_OUTPUT_TOKENS_PER_REQUEST;
  const requested = Number.isFinite(body.max_output_tokens) ? body.max_output_tokens : cap;
  chatBody.max_tokens = Math.min(requested, cap);

  // Responses API's reasoning.effort -> the route contract's
  // per-level reasoning params (route.reasoningParams[level]); a client value that
  // is an exact configured key wins over the EFFORT_ALIAS normalization, exactly
  // as in anthropicMessagesToChat above (effort parity).
  const effortIn = body.reasoning && body.reasoning.effort;
  const mapped = mapEffort(effortIn, route);
  const exactConfiguredEffort = typeof effortIn === 'string' && route && route.reasoningParams
    && Object.hasOwn(route.reasoningParams, effortIn);
  const level = exactConfiguredEffort ? effortIn : (mapped || 'off');
  Object.assign(chatBody, (route && route.reasoningParams && route.reasoningParams[level]) || {});

  return { chatBody, toolNamespaceMap, toolWireNames, customToolNames, effortLevel: level };
}
module.exports = {
  _randId,
  _extractText,
  IMAGE_OMITTED_TEXT,
  EFFORT_ALIAS,
  reasoningFieldFor,
  choiceFinishReason,
  DETECTED_REASONING_FIELDS,
  DELTA_KEY_CAP,
  DELTA_KEY_MAX_LEN,
  reasoningFieldsFor,
  firstString,
  mapEffort,
  customToolToChatFunction,
  customToolInputFromArgs,
  RESPONSES_INCOMPLETE,
  responsesTerminalFor,
  foldAssistantRun,
  anthropicMessagesToChat,
  anthropicCountTokens,
  collaborationRefusal,
  responsesToChat,
};
