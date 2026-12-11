'use strict';

// Bounded passive observer for OpenAI Responses SSE. Callers feed decoded copies
// of upstream chunks and continue writing the original bytes to the client.
const MAX_FRAME_CHARS = 64 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const { normalizeUpstreamOutcome } = require('./upstream-outcome');

class ResponsesSseTelemetry {
  constructor() {
    this.buffer = '';
    this.data = '';
    this.event = '';
    this.discardFrame = false;
    this.outputTokens = null;
    this.inputTokens = null;
    this.cachedTokens = null;
    this.stop = null;
    this.completedToolCalls = 0;
    this.visibleTextBytes = 0;
    this.sawTextDelta = false;
    this.streamIntegrity = 'stream_interrupted';
    this.sawTerminal = false;
    this.responseId = null;
    this.upstreamOutcome = null;
    this.failed = false;
  }

  push(text) {
    this.buffer += text;
    let i;
    while ((i = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, i).replace(/\r$/, '');
      this.buffer = this.buffer.slice(i + 1);
      if (line.length > MAX_FRAME_CHARS) {
        this.failed = true;
        this.discardFrame = true;
        this.upstreamOutcome = normalizeUpstreamOutcome({ interrupted: true });
        this.event = '';
        this.data = '';
        continue;
      }
      if (line.startsWith('event:')) this.event = line.slice(6).trim();
      else if (line.startsWith('data:')) {
        const next = this.data ? `${this.data}\n${line.slice(5).trim()}` : line.slice(5).trim();
        if (next.length > MAX_FRAME_CHARS) {
          this.data = '';
          this.discardFrame = true;
          this.upstreamOutcome = normalizeUpstreamOutcome({ interrupted: true });
          this.failed = true;
        }
        else if (!this.discardFrame) this.data = next;
      } else if (!line) {
        if (this.data && !this.discardFrame) this._frame();
        this.event = '';
        this.data = '';
        this.discardFrame = false;
      }
    }
    if (this.buffer.length > MAX_FRAME_CHARS) {
      this.failed = true;
      this.buffer = '';
      this.event = '';
      this.data = '';
      this.discardFrame = true;
      this.upstreamOutcome = normalizeUpstreamOutcome({ interrupted: true });
    }
  }

  _response(response) {
    if (!response || typeof response !== 'object') return;
    if (response.error) {
      this.upstreamOutcome = normalizeUpstreamOutcome({ body: { error: response.error } });
      this.failed = true;
    }
    if (typeof response.id === 'string') this.responseId = response.id;
    const usage = response.usage;
    if (Number.isSafeInteger(usage?.output_tokens) && usage.output_tokens >= 0) this.outputTokens = usage.output_tokens;
    // Responses API `input_tokens` INCLUDES cached tokens (OpenAI convention);
    // keep the raw pair here and net it in applyTo, matching chatUsageToAnthropic.
    if (Number.isSafeInteger(usage?.input_tokens) && usage.input_tokens >= 0) this.inputTokens = usage.input_tokens;
    const cached = usage?.input_tokens_details?.cached_tokens;
    if (Number.isSafeInteger(cached) && cached >= 0) this.cachedTokens = cached;
    const output = Array.isArray(response.output) ? response.output : [];
    const calls = output.filter((item) => item && item.type === 'function_call' && item.status === 'completed').length;
    if (calls) this.completedToolCalls = Math.max(this.completedToolCalls, calls);
    for (const item of output) {
      if (!this.sawTextDelta && item?.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) if (part?.type === 'output_text' && typeof part.text === 'string') this.visibleTextBytes += Buffer.byteLength(part.text, 'utf8');
      }
    }
    if (response.status === 'failed') this.failed = true;
    if (!this.failed && response.status === 'completed') {
      this.sawTerminal = true;
      this.streamIntegrity = 'complete';
      this.stop = this.completedToolCalls > 0 ? 'tool_use' : 'end_turn';
    } else if (!this.failed && response.status === 'incomplete') {
      this.sawTerminal = true;
      this.streamIntegrity = 'complete';
      this.stop = response.incomplete_details?.reason === 'max_output_tokens' ? 'max_tokens' : 'stream_interrupted';
    } else if (response.status === 'failed') {
      this.sawTerminal = true;
      this.streamIntegrity = 'stream_interrupted';
      this.stop = 'stream_interrupted';
    }
  }

  _frame() {
    let value;
    try { value = JSON.parse(this.data); } catch {
      this.upstreamOutcome = normalizeUpstreamOutcome({ interrupted: true });
      this.failed = true;
      return;
    }
    const event = value.type || this.event;
    if (event === 'response.output_text.delta' && typeof value.delta === 'string') {
      this.sawTextDelta = true;
      this.visibleTextBytes += Buffer.byteLength(value.delta, 'utf8');
    }
    if (event === 'error') {
      this.upstreamOutcome = normalizeUpstreamOutcome({ body: value.error ? value : { error: value } });
      this.failed = true;
    }
    if (event === 'response.output_item.done' && value.item?.type === 'function_call' && value.item.status === 'completed') this.completedToolCalls += 1;
    if (event === 'response.completed') this._response(value.response);
    else if (event === 'response.incomplete') this._response(value.response || { status: 'incomplete' });
    else if (event === 'response.failed') this._response(value.response || { status: 'failed' });
  }

  applyResponse(response, telemetry) {
    this._response(response);
    this.applyTo(telemetry);
  }

  applyTo(telemetry) {
    if (!telemetry) return;
    if (this.responseId) telemetry.downstreamResponseId = this.responseId;
    if (this.outputTokens !== null) telemetry.usage = { ...(telemetry.usage || {}), output_tokens: this.outputTokens };
    if (this.inputTokens !== null) {
      const cached = this.cachedTokens ?? 0;
      // Anthropic shape: input_tokens is NET of cache reads (see
      // chat-upstream.js chatUsageToAnthropic); Responses input includes cached.
      telemetry.usage = {
        ...(telemetry.usage || {}),
        input_tokens: Math.max(0, this.inputTokens - cached),
        cache_read_input_tokens: cached,
      };
    }
    telemetry.stop = this.failed ? 'stream_interrupted' : (this.stop || 'stream_interrupted');
    telemetry.completedToolCalls = this.streamIntegrity === 'complete' && this.stop === 'tool_use' ? this.completedToolCalls : 0;
    telemetry.visibleTextBytes = this.visibleTextBytes;
    telemetry.streamIntegrity = this.failed ? 'stream_interrupted' : this.streamIntegrity;
    if (this.upstreamOutcome) telemetry.upstreamOutcome = {
      kind: this.upstreamOutcome.kind,
      upstreamStatus: this.upstreamOutcome.upstreamStatus,
      upstreamCode: this.upstreamOutcome.upstreamCode,
      retryable: this.upstreamOutcome.retryable,
    };
  }
}

module.exports = { ResponsesSseTelemetry, MAX_FRAME_CHARS, MAX_RESPONSE_BYTES };
