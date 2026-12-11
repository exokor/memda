'use strict';

// chat-completions translator + upstream dialer. Both client faces
// (anthropic-face.js, responses-face.js) call into this module when
// routes.selectUpstream(route, face) returns mode 'chat-translate' (see the route protocol notes).
//
// Only translated to/from OpenAI-style chat/completions. No fallback, no
// retries: callers get exactly one upstream request per client request.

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

// Hand-split (1500-line cap, tools/file-size-lint.js): the REQUEST-side translators moved VERBATIM into
// lib/model-proxy/chat-request-translators.js. They are a leaf (no path back to this file), so
// lib/** stays acyclic; every name the old module exported is re-exported below, so no caller changes.
const {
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
  responsesToChat,
} = require('./chat-request-translators');

const { createChatResponseTranslators } = require("./chat-response-translators");
const { chatUsageToAnthropic, chatResponseToAnthropic, chatResponseToResponses, failedResponsesResult: _failedResponsesResult, anthropicErrorType: _anthropicErrorType } = createChatResponseTranslators({ normalizeUpstreamOutcome, firstString, reasoningFieldsFor, randId: _randId, customToolInputFromArgs, responsesTerminalFor });

// ── upstream dialer ─────────────────────────────────────────────────────

/**
 * Exactly one request, via lib/model-proxy/upstream-http.js so route.caPem (a private
 * upstream CA) is honoured. No retries.
 * @param {object} route
 * @param {object} chatBody
 * @param {{signal:AbortSignal}} opts
 * @returns {Promise<{status:number, headers:object, body:import('stream').Readable}>}
 */
async function callChatUpstream(route, chatBody, { signal } = {}) {
  const url = `${route.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const headers = Object.assign({ 'content-type': 'application/json' }, route.headers || {});
  return upstreamRequest({
    url,
    method: 'POST',
    headers,
    body: Buffer.from(JSON.stringify(chatBody)),
    signal,
    caPem: route.caPem,
  });
}

// ── Streaming chat-completions delta → Anthropic Messages SSE ────────

function sseFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

// Shared by ChatDeltaToAnthropicSse.onChunk/end() and chatResponseToAnthropic.
const STOP_REASON_MAP = { tool_calls: 'tool_use', stop: 'end_turn', length: 'max_tokens' };

/**
 * Consumes chat/completions streaming delta objects one at a time and
 * produces Anthropic Messages SSE frame strings, flushed per upstream chunk
 * One instance per client request.
 */
class ChatDeltaToAnthropicSse {
  constructor({ model, route } = {}) {
    this.model = model;
    this.reasoningField = reasoningFieldFor(route);
    // response-side reasoning read uses the detect list (a route whose
    // capability has no reasoning_field still gets GLM/DeepSeek's
    // reasoning_content streamed as thinking); this.reasoningField stays as the
    // single configured field for history replay/contract purposes.
    this.reasoningFields = reasoningFieldsFor(route);
    this._started = false;
    this._nextIndex = 0;
    this._thinkingIndex = null;
    this._textIndex = null;
    this._toolBlocks = new Map(); // chat tool_calls[].index -> {anthropicIndex, id, name}
    this._openOrder = []; // anthropic indices in open order, for ordered close
    // message_start.usage carries the cache keys from the start; the later
    // Object.assign (:256 Anthropic, :495 Responses, chatUsageToAnthropic) overwrites all four with real values.
    this._usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    this._msgId = _randId('msg');
    // finish_reason/usage are recorded as they arrive but the terminal
    // message_delta+message_stop frames are only emitted from end() -- a trailing
    // usage-only chunk (choices: [], usage: {...}) arrives AFTER the finish_reason
    // chunk, so emitting eagerly on finish_reason would report 0/0 usage.
    this._finishReason = null;
    this._ended = false;
    this._completedToolCalls = 0;
    this._visibleTextBytes = 0;
    // top-level keys seen on choices[0].delta, telemetry-only (bounded so a
    // hostile/garbled upstream can't grow the set or the log line unboundedly).
    this._deltaKeys = new Set();
  }

  /** Read-only: cumulative Anthropic-shaped usage seen so far. */
  get usage() {
    return this._usage;
  }

  /** Read-only: the raw chat/completions finish_reason last seen, or null. */
  get finishReason() {
    return this._finishReason;
  }

  get terminalValid() {
    return Object.prototype.hasOwnProperty.call(STOP_REASON_MAP, this._finishReason);
  }

  /** Read-only: finishReason mapped to an Anthropic stop_reason (default 'end_turn'). */
  get stopReason() {
    return STOP_REASON_MAP[this._finishReason] || 'stream_interrupted';
  }

  get completedToolCalls() { return this._completedToolCalls; }
  get visibleTextBytes() { return this._visibleTextBytes; }

  /** Read-only: has message_start been sent (the liveness ping relay gate)? */
  get started() { return this._started; }

  /** Read-only: sorted top-level keys seen on choices[0].delta. */
  get deltaKeys() { return [...this._deltaKeys].sort(); }

  _start() {
    if (this._started) return [];
    this._started = true;
    return [
      sseFrame('message_start', {
        type: 'message_start',
        message: {
          id: this._msgId,
          type: 'message',
          role: 'assistant',
          model: this.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: this._usage,
        },
      }),
    ];
  }

  // Blocks are opened strictly in the order the model emits content
  // (thinking, then text, then tool_use) — close whatever singular
  // thinking/text block is still open before opening the next one, mirroring
  // real Anthropic streaming (a content_block_stop always precedes the next
  // content_block_start for a different content type).
  _closeThinkingIfOpen() {
    if (this._thinkingIndex === null) return [];
    const idx = this._thinkingIndex;
    this._thinkingIndex = null;
    this._openOrder = this._openOrder.filter((i) => i !== idx);
    return [sseFrame('content_block_stop', { type: 'content_block_stop', index: idx })];
  }

  _closeTextIfOpen() {
    if (this._textIndex === null) return [];
    const idx = this._textIndex;
    this._textIndex = null;
    this._openOrder = this._openOrder.filter((i) => i !== idx);
    return [sseFrame('content_block_stop', { type: 'content_block_stop', index: idx })];
  }

  _openThinking() {
    const closeFrames = this._closeTextIfOpen();
    const idx = this._nextIndex++;
    this._thinkingIndex = idx;
    this._openOrder.push(idx);
    return [
      ...closeFrames,
      sseFrame('content_block_start', {
        type: 'content_block_start',
        index: idx,
        content_block: { type: 'thinking', thinking: '' },
      }),
    ];
  }

  _openText() {
    const closeFrames = this._closeThinkingIfOpen();
    const idx = this._nextIndex++;
    this._textIndex = idx;
    this._openOrder.push(idx);
    return [
      ...closeFrames,
      sseFrame('content_block_start', {
        type: 'content_block_start',
        index: idx,
        content_block: { type: 'text', text: '' },
      }),
    ];
  }

  _openTool(toolIndex, id, name) {
    // Only close the text/thinking "phase" once, on the first tool_use block.
    const closeFrames = this._toolBlocks.size === 0 ? [...this._closeThinkingIfOpen(), ...this._closeTextIfOpen()] : [];
    const idx = this._nextIndex++;
    const entry = { anthropicIndex: idx, id, name, arguments: '' };
    this._toolBlocks.set(toolIndex, entry);
    this._openOrder.push(idx);
    return [
      ...closeFrames,
      sseFrame('content_block_start', {
        type: 'content_block_start',
        index: idx,
        content_block: { type: 'tool_use', id, name, input: {} },
      }),
    ];
  }

  /**
   * @param {object|null} chatChunk parsed chat/completions SSE data object, or null for [DONE]
   * @returns {string[]} SSE frame strings to write immediately
   */
  onChunk(chatChunk) {
    const frames = [];
    if (chatChunk === null) return frames; // [DONE] handled by caller via end()
    if (chatChunk && typeof chatChunk === 'object' && chatChunk.error) {
      return this.fail(normalizeUpstreamOutcome({ body: chatChunk }));
    }
    frames.push(...this._start());

    // A usage-only trailing chunk (choices: [], usage: {...}) has no choices[0] --
    // record its usage before indexing into choice/delta so it isn't dropped.
    if (chatChunk.usage) {
      Object.assign(this._usage, chatUsageToAnthropic(chatChunk.usage));
    }

    const choice = (chatChunk.choices && chatChunk.choices[0]) || {};
    const delta = choice.delta || {};

    // telemetry-only inventory of the delta shape (capped).
    if (delta !== null && typeof delta === 'object') {
      for (const k of Object.keys(delta)) {
        if (this._deltaKeys.size >= DELTA_KEY_CAP) break;
        this._deltaKeys.add(k.length > DELTA_KEY_MAX_LEN ? k.slice(0, DELTA_KEY_MAX_LEN) : k);
      }
    }

    const reasoningDelta = firstString(delta, this.reasoningFields);
    if (typeof reasoningDelta === 'string' && reasoningDelta.length > 0) {
      if (this._thinkingIndex === null) frames.push(...this._openThinking());
      frames.push(
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: this._thinkingIndex,
          delta: { type: 'thinking_delta', thinking: reasoningDelta },
        }),
      );
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      this._visibleTextBytes += Buffer.byteLength(delta.content, 'utf8');
      if (this._textIndex === null) frames.push(...this._openText());
      frames.push(
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: this._textIndex,
          delta: { type: 'text_delta', text: delta.content },
        }),
      );
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const toolIndex = tc.index;
        if (!this._toolBlocks.has(toolIndex)) {
          frames.push(...this._openTool(toolIndex, tc.id, tc.function && tc.function.name));
        }
        const entry = this._toolBlocks.get(toolIndex);
        const argsChunk = tc.function && tc.function.arguments;
        if (typeof argsChunk === 'string' && argsChunk.length > 0) {
          entry.arguments += argsChunk;
          frames.push(
            sseFrame('content_block_delta', {
              type: 'content_block_delta',
              index: entry.anthropicIndex,
              delta: { type: 'input_json_delta', partial_json: argsChunk },
            }),
          );
        }
      }
    }

    // Record finish_reason but never emit message_delta/message_stop
    // here -- a trailing usage-only chunk can still arrive after this one, and
    // Anthropic clients expect exactly one message_delta+message_stop pair,
    // emitted once from end() after the upstream stream is fully drained.
    if (choice.finish_reason) this._finishReason = choice.finish_reason;
    return frames;
  }

  _closeAllBlocks() {
    const frames = [];
    for (const idx of this._openOrder) {
      frames.push(sseFrame('content_block_stop', { type: 'content_block_stop', index: idx }));
    }
    this._openOrder = [];
    return frames;
  }

  /**
   * Closes any open content blocks, then emits exactly one message_delta +
   * message_stop pair (idempotent -- a second call returns []). Call once the
   * upstream stream is fully drained (after the for-await loop, and from the
   * catch path if the upstream errors mid-stream) so a trailing usage-only
   * chunk is never lost.
   */
  fail(outcome) {
    return this.end({ interrupted: true, outcome });
  }

  end({ interrupted: interruptedOption, outcome } = {}) {
    if (this._ended) return [];
    this._ended = true;
    const interrupted = interruptedOption ?? !this.terminalValid;
    this._completedToolCalls = !interrupted && this._finishReason === 'tool_calls' ? [...this._toolBlocks.values()].filter((entry) => {
      if (!entry.id || !entry.name) return false;
      try { JSON.parse(entry.arguments || '{}'); return true; } catch { return false; }
    }).length : 0;
    const frames = this._closeAllBlocks();
    if (interrupted) {
      const failure = outcome && outcome.error ? outcome : normalizeUpstreamOutcome({ interrupted: true });
      frames.push(sseFrame('error', {
        type: 'error',
        error: { type: _anthropicErrorType(failure.kind), message: failure.message },
      }));
      return frames;
    }
    frames.push(
      sseFrame('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: this.stopReason, stop_sequence: null },
        usage: this._usage,
      }),
    );
    frames.push(sseFrame('message_stop', { type: 'message_stop' }));
    return frames;
  }
}

// ── Streaming chat-completions delta → Responses SSE ─────────────────

// Responses-shaped usage from Anthropic-net usage: input_tokens is GROSS (OpenAI
// convention -- cached tokens are a subset, reported in input_tokens_details).
// Codex reads total_tokens to decide auto-compaction, so emitting the net figure
// here made it see ~1% of the real context and never compact.
function responsesUsageFromNet(u, reasoningTokens = 0) {
  const cached = (u && u.cache_read_input_tokens) || 0;
  const input = ((u && u.input_tokens) || 0) + cached;
  const output = (u && u.output_tokens) || 0;
  const reasoning = Number.isSafeInteger(reasoningTokens) ? reasoningTokens : 0;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: output,
    // The reasoning count is accumulated separately on the Responses stream (the net
    // Anthropic usage this function receives already dropped completion_tokens_details).
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: input + output,
  };
}

class ChatDeltaToResponsesSse {
  constructor({ model, route, toolNamespaceMap, toolWireNames, customToolNames } = {}) {
    this.model = model;
    this.reasoningField = reasoningFieldFor(route);
    // The route's configured reasoning field, or null so the detect list
    // (reasoning_content, then reasoning) decides -- the same list the Anthropic
    // stream uses. Once one candidate has produced a delta it is pinned for the turn.
    this.reasoningKey = (route && typeof route.reasoningField === 'string' && route.reasoningField.length > 0)
      ? route.reasoningField
      : null;
    this._reasoningText = '';
    // memberName -> namespaceName (from responsesToChat), so a
    // function_call item for a namespace member carries the extra `namespace`
    // field Codex's router requires (see chatResponseToResponses's comment).
    this.toolNamespaceMap = toolNamespaceMap || {};
    // Requirement 4: a QUALIFIED wire name (unique-wire-name plan) maps back to the
    // original bare member name + namespace; consulted first, the map above is the
    // non-qualified fallback.
    this.toolWireNames = toolWireNames || {};
    // Names of the Responses `custom` tools this request converted; their
    // calls come back as `custom_tool_call` items instead of `function_call`.
    this.customToolNames = customToolNames instanceof Set
      ? customToolNames
      : new Set(Array.isArray(customToolNames) ? customToolNames : []);
    this._created = false;
    this._respId = _randId('resp');
    this._msgItemId = null;
    this._msgOpened = false;
    this._msgText = ''; // accumulated, so response.completed carries the full text (see below)
    this._toolItems = new Map(); // chat tool_calls[].index -> {itemId, callId, name, args, custom}
    this._toolOrder = []; // insertion order, for a stable final output[] array
    this._reasoningItemId = null;
    this._usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 };
    // Reasoning tokens are a chat/completions-only detail dropped by chatUsageToAnthropic,
    // so they are accumulated here and surfaced as the Responses usage's output_tokens_details.
    this._reasoningTokens = 0;
    // Terminal emission moves to end() (see onChunk/end() below) so a
    // trailing usage-only chunk is captured before response.completed is sent.
    this._finishReason = null;
    this._ended = false;
    // top-level keys seen on choices[0].delta, telemetry-only (bounded so a
    // hostile/garbled upstream can't grow the set or the log line unboundedly).
    this._deltaKeys = new Set();
  }

  /** Read-only: cumulative usage seen so far, Anthropic-shaped for the telemetry log line. */
  get usage() {
    return this._usage;
  }

  /** Read-only: the raw chat/completions finish_reason last seen, or null. */
  get finishReason() {
    return this._finishReason;
  }

  /** Read-only: sorted top-level keys seen on choices[0].delta. */
  get deltaKeys() { return [...this._deltaKeys].sort(); }

  get terminalValid() {
    // 'length' and 'content_filter' are valid terminals too (they map to
    // response.incomplete), alongside 'stop'/'tool_calls' (response.completed).
    return responsesTerminalFor(this._finishReason).status !== 'stream_interrupted';
  }

  _start() {
    if (this._created) return [];
    this._created = true;
    return [
      sseFrame('response.created', {
        type: 'response.created',
        response: { id: this._respId, object: 'response', status: 'in_progress', model: this.model, output: [] },
      }),
    ];
  }

  _openMessage() {
    this._msgItemId = _randId('msg');
    this._msgOpened = true;
    return sseFrame('response.output_item.added', {
      type: 'response.output_item.added',
      item: { type: 'message', id: this._msgItemId, status: 'in_progress', role: 'assistant', content: [] },
    });
  }

  // The reasoning item is opened lazily on the first reasoning delta and its
  // id is stable, so response.output_item.done can carry the completed item.
  _openReasoning() {
    this._reasoningItemId = _randId('rs');
    return sseFrame('response.output_item.added', {
      type: 'response.output_item.added',
      item: { type: 'reasoning', id: this._reasoningItemId, summary: [], content: [] },
    });
  }

  onChunk(chatChunk) {
    const frames = [];
    if (chatChunk === null) return frames;
    if (chatChunk && typeof chatChunk === 'object' && chatChunk.error) {
      return this.fail(normalizeUpstreamOutcome({ body: chatChunk }));
    }
    frames.push(...this._start());

    // A usage-only trailing chunk (choices: [], usage: {...}) has no choices[0] --
    // record its usage before indexing into choice/delta so it isn't dropped.
    if (chatChunk.usage) {
      Object.assign(this._usage, chatUsageToAnthropic(chatChunk.usage));
      // Read the reasoning count off the raw chat usage (chatUsageToAnthropic drops it).
      const reasoning = chatChunk.usage.completion_tokens_details?.reasoning_tokens;
      if (Number.isSafeInteger(reasoning)) this._reasoningTokens = reasoning;
    }

    const choice = (chatChunk.choices && chatChunk.choices[0]) || {};
    const delta = choice.delta || {};

    // telemetry-only inventory of the delta shape (capped).
    if (delta !== null && typeof delta === 'object') {
      for (const k of Object.keys(delta)) {
        if (this._deltaKeys.size >= DELTA_KEY_CAP) break;
        this._deltaKeys.add(k.length > DELTA_KEY_MAX_LEN ? k.slice(0, DELTA_KEY_MAX_LEN) : k);
      }
    }

    // Accumulate reasoning (route field, else the first detect-list candidate
    // that fires; the winner is pinned so the rest of the turn keeps reading it).
    // Emitted as one reasoning item ordered before the message/tool items.
    let reasoningDelta = null;
    if (this.reasoningKey) {
      reasoningDelta = firstString(delta, [this.reasoningKey]);
    } else {
      for (const f of DETECTED_REASONING_FIELDS) {
        if (typeof delta[f] === 'string' && delta[f].length > 0) {
          this.reasoningKey = f;
          reasoningDelta = delta[f];
          break;
        }
      }
    }
    if (typeof reasoningDelta === 'string' && reasoningDelta.length > 0) {
      if (this._reasoningItemId === null) frames.push(this._openReasoning());
      this._reasoningText += reasoningDelta;
      frames.push(
        sseFrame('response.reasoning_text.delta', {
          type: 'response.reasoning_text.delta',
          item_id: this._reasoningItemId,
          delta: reasoningDelta,
        }),
      );
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      if (!this._msgOpened) frames.push(this._openMessage());
      this._msgText += delta.content;
      frames.push(
        sseFrame('response.output_text.delta', {
          type: 'response.output_text.delta',
          item_id: this._msgItemId,
          delta: delta.content,
        }),
      );
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const toolIndex = tc.index;
        if (!this._toolItems.has(toolIndex)) {
          const wireName = tc.function && tc.function.name;
          // Requirement 4: a qualified wire name resolves back to the original bare
          // member name + namespace; a non-qualified name keeps today's lookup.
          const qualified = this.toolWireNames[wireName];
          const name = qualified ? qualified.name : wireName;
          // A custom tool call is emitted as `custom_tool_call` and buffers
          // its argument text until end() (no arguments.delta frames for it).
          const custom = this.customToolNames.has(name);
          const itemId = _randId(custom ? 'ctc' : 'fc');
          const callId = tc.id || _randId('call');
          const namespace = qualified ? qualified.namespace : this.toolNamespaceMap[name];
          const entry = { itemId, callId, name, namespace, custom, args: '' };
          this._toolItems.set(toolIndex, entry);
          this._toolOrder.push(toolIndex);
          frames.push(
            sseFrame('response.output_item.added', {
              type: 'response.output_item.added',
              item: custom
                ? { type: 'custom_tool_call', id: itemId, call_id: callId, name, input: '', status: 'in_progress' }
                // The shared constructor, so the added item carries its
                // namespace (and the readable-plaintext marker) as soon as identity
                // is known -- identical to the done/completed snapshots below.
                : makeTranslatedFunctionCall({
                  id: itemId,
                  callId,
                  name: entry.name,
                  arguments: '',
                  status: 'in_progress',
                  namespace,
                }),
            }),
          );
        }
        const entry = this._toolItems.get(toolIndex);
        const argsChunk = tc.function && tc.function.arguments;
        if (typeof argsChunk === 'string' && argsChunk.length > 0) {
          entry.args += argsChunk;
          // No function_call_arguments.delta frames for a custom call -- its
          // args are buffered and delivered whole on response.output_item.done.
          if (!entry.custom) {
            frames.push(
              sseFrame('response.function_call_arguments.delta', {
                type: 'response.function_call_arguments.delta',
                item_id: entry.itemId,
                delta: argsChunk,
              }),
            );
          }
        }
      }
    }

    // Record finish_reason but defer the response.completed emission
    // to end() -- a trailing usage-only chunk can still arrive after this one
    // (choices: [], usage: {...}), and Codex waits for response.completed
    // before reading the turn, so it must carry the real usage, not 0/0.
    if (choice.finish_reason) this._finishReason = choice.finish_reason;
    return frames;
  }

  _buildFinalOutput() {
    const output = [];
    // The reasoning item is always first (before message and tool items).
    if (this._reasoningItemId !== null) {
      output.push({
        type: 'reasoning',
        id: this._reasoningItemId,
        summary: [],
        content: [{ type: 'reasoning_text', text: this._reasoningText }],
      });
    }
    if (this._msgOpened) {
      output.push({
        type: 'message',
        id: this._msgItemId,
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: this._msgText, annotations: [] }],
      });
    }
    for (const toolIndex of this._toolOrder) {
      const entry = this._toolItems.get(toolIndex);
      if (entry.custom) {
        // A custom tool call carries its buffered args decoded into `input`.
        output.push({
          type: 'custom_tool_call',
          id: entry.itemId,
          call_id: entry.callId,
          name: entry.name,
          input: customToolInputFromArgs(entry.args),
          status: 'completed',
        });
        continue;
      }
      output.push(
        // Same constructor as the added frame, so the completed snapshot and
        // the output_item.done frame (looked up from this same array) agree on
        // name/namespace/arguments and carry the marker consistently.
        makeTranslatedFunctionCall({
          id: entry.itemId,
          callId: entry.callId,
          name: entry.name,
          arguments: entry.args,
          status: 'completed',
          namespace: entry.namespace,
        }),
      );
    }
    return output;
  }

  _closeAll(finalOutput) {
    const frames = [];
    const byId = new Map(finalOutput.map((item) => [item.id, item]));
    if (this._reasoningItemId !== null) {
      frames.push(
        sseFrame('response.output_item.done', {
          type: 'response.output_item.done',
          item: byId.get(this._reasoningItemId),
        }),
      );
    }
    if (this._msgOpened) {
      frames.push(
        sseFrame('response.output_item.done', {
          type: 'response.output_item.done',
          item: byId.get(this._msgItemId),
        }),
      );
    }
    for (const [, entry] of this._toolItems) {
      // No function_call_arguments.done for a custom call -- its input arrives
      // whole on the output_item.done frame below.
      if (!entry.custom) {
        frames.push(
          sseFrame('response.function_call_arguments.done', {
            type: 'response.function_call_arguments.done',
            item_id: entry.itemId,
          }),
        );
      }
      frames.push(
        sseFrame('response.output_item.done', {
          type: 'response.output_item.done',
          item: byId.get(entry.itemId),
        }),
      );
    }
    return frames;
  }

  /**
   * Emits the terminal event exactly once (idempotent -- a second call returns
   * []). Call once the upstream stream is fully drained (after the for-await
   * loop, and from the catch path if the upstream errors mid-stream) so a
   * trailing usage-only chunk is never lost.
   *
   * The terminal event is response.completed for stop/tool_calls and
   * response.incomplete for length/content_filter; a missing/unknown reason keeps
   * today's error stream_interrupted.
   */
  end({ interrupted: interruptedOption } = {}) {
    if (this._ended) return [];
    const interrupted = interruptedOption ?? !this.terminalValid;
    if (interrupted) return this.fail(normalizeUpstreamOutcome({ interrupted: true }));
    this._ended = true;
    const frames = [];
    if (!this._created) frames.push(...this._start());
    const finalOutput = this._buildFinalOutput();
    frames.push(...this._closeAll(finalOutput));
    // Codex's Responses client reads the turn's tool calls / message off
    // response.completed.response.output[] (the aggregated snapshot), not by
    // reassembling the incremental events itself -- an empty output[] here (the
    // pre-fix shape) made a real codex exec silently end the turn without
    // ever invoking the tool it was just streamed.
    // A truncated/filtered reply is a response.incomplete with the same snapshot,
    // which Codex reports and the budget guard sees (responses-sse-telemetry.rs).
    const terminal = responsesTerminalFor(this._finishReason);
    frames.push(
      sseFrame(terminal.status === 'incomplete' ? 'response.incomplete' : 'response.completed', {
        type: terminal.status === 'incomplete' ? 'response.incomplete' : 'response.completed',
        response: {
          id: this._respId,
          object: 'response',
          status: terminal.status,
          ...(terminal.incomplete_details ? { incomplete_details: terminal.incomplete_details } : {}),
          model: this.model,
          output: finalOutput,
          usage: responsesUsageFromNet(this._usage, this._reasoningTokens),
        },
      }),
    );
    return frames;
  }

  fail(outcome) {
    if (this._ended) return [];
    this._ended = true;
    const frames = this._created ? [] : this._start();
    const failure = outcome && outcome.error ? outcome : normalizeUpstreamOutcome({ interrupted: true });
    frames.push(sseFrame('response.failed', {
      type: 'response.failed',
      response: {
        id: this._respId,
        object: 'response',
        status: 'failed',
        model: this.model,
        output: [],
        error: { ...failure.error },
        usage: responsesUsageFromNet(this._usage, this._reasoningTokens),
      },
    }));
    return frames;
  }
}

module.exports = {
  EFFORT_ALIAS,
  RESPONSES_INCOMPLETE,
  mapEffort,
  foldAssistantRun,
  customToolToChatFunction,
  anthropicMessagesToChat,
  anthropicCountTokens,
  responsesToChat,
  chatResponseToAnthropic,
  chatResponseToResponses,
  choiceFinishReason,
  chatUsageToAnthropic,
  callChatUpstream,
  ChatDeltaToAnthropicSse,
  ChatDeltaToResponsesSse,
  responsesUsageFromNet,
  sseFrame,
  _randId,
  _extractText,
  IMAGE_OMITTED_TEXT,
};
