'use strict';

// Bounded observer for Anthropic Messages SSE. It sees a copy of each byte chunk;
// callers continue forwarding the original Buffer unchanged.
const MAX_FRAME_CHARS = 64 * 1024;
const { normalizeUpstreamOutcome } = require('./upstream-outcome');
// Presence-only review-result detection: one contract (own `safeguard_results`), shared
// with the JSON observation path. Nothing here parses or judges a safety decision.
const { hasSafeguardResults } = require('./auto-mode-review');

class AnthropicSseTelemetry {
  /**
   * @param {{trackToolState?:boolean,trackUsage?:boolean}} [options] The presence-only mode
   *   (Legacy relay) passes `trackToolState:false, trackUsage:false`: tool indices and
   *   provider usage keys are then not retained at all, so neither an unmatched tool start
   *   nor an arbitrary upstream usage object can accumulate. The routed budget observer
   *   keeps the existing default accounting for both.
   */
  constructor({ trackToolState = true, trackUsage = true } = {}) {
    this.buffer = '';
    this.event = '';
    this.data = '';
    this.usage = null;
    this.stop = null;
    this.completedToolCalls = 0;
    this.completedToolBlocks = 0;
    this.visibleTextBytes = 0;
    this.streamIntegrity = 'stream_interrupted';
    this.openTools = new Set();
    this.discardFrame = false;
    this.sawMessageDeltaStop = false;
    this.responseId = null;
    this.upstreamOutcome = null;
    this.failed = false;
    this.trackToolState = Boolean(trackToolState);
    this.trackUsage = Boolean(trackUsage);
    this.safeguardResultsPresent = false;
    this.sawInput = false;
  }

  push(text) {
    if (typeof text === 'string' && text.length > 0) this.sawInput = true;
    this.buffer += text;
    let i;
    while ((i = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, i).replace(/\r$/, '');
      this.buffer = this.buffer.slice(i + 1);
      if (line.length > MAX_FRAME_CHARS) {
        this.failed = true;
        this.discardFrame = true;
        this.upstreamOutcome = normalizeUpstreamOutcome({ interrupted: true });
        this.streamIntegrity = 'stream_interrupted';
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
          this.streamIntegrity = 'stream_interrupted';
        } else if (!this.discardFrame) this.data = next;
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
      this.streamIntegrity = 'stream_interrupted';
    }
  }

  _frame() {
    let value;
    try { value = JSON.parse(this.data); } catch {
      this.upstreamOutcome = normalizeUpstreamOutcome({ interrupted: true });
      this.failed = true;
      this.streamIntegrity = 'stream_interrupted';
      return;
    }
    if (this.event === 'error' || value.type === 'error' || value.error) {
      this.upstreamOutcome = normalizeUpstreamOutcome({ body: value });
      this.failed = true;
      this.streamIntegrity = 'stream_interrupted';
    }
    if (value.type === 'message_start' && value.message) {
      if (this.trackUsage && value.message.usage) this.usage = value.message.usage;
      if (typeof value.message.id === 'string') this.responseId = value.message.id;
      // Extension field: a result carried on the message object counts as presence
      // only -- it is read, never moved, rewritten or interpreted.
      if (hasSafeguardResults(value.message)) this.safeguardResultsPresent = true;
    }
    if (value.type === 'message_delta') {
      // Presence-only callers must not retain provider usage: the merge is a copy of an
      // unbounded, upstream-controlled key set.
      if (this.trackUsage && value.usage) this.usage = { ...(this.usage || {}), ...value.usage };
      // Claude Code updates its remembered stop only for a nonempty string
      // stop_reason, so a later review-only delta (safeguard_results, no stop_reason) must
      // not erase an earlier terminal stop -- and must never invent one.
      const stopReason = value.delta?.stop_reason;
      if (typeof stopReason === 'string' && stopReason.length > 0) {
        this.stop = stopReason;
        this.sawMessageDeltaStop = true;
      }
      if (hasSafeguardResults(value.delta)) this.safeguardResultsPresent = true;
    }
    if (value.type === 'content_block_delta') {
      if (value.delta?.type === 'text_delta' && typeof value.delta.text === 'string') {
        this.visibleTextBytes += Buffer.byteLength(value.delta.text, 'utf8');
      }
    }
    if (this.trackToolState && value.type === 'content_block_start' && value.content_block?.type === 'tool_use') this.openTools.add(value.index);
    if (value.type === 'content_block_stop' && this.openTools.has(value.index)) {
      this.completedToolBlocks++;
      this.openTools.delete(value.index);
    }
    if (!this.failed && value.type === 'message_stop' && this.sawMessageDeltaStop) {
      this.streamIntegrity = 'complete';
      this.completedToolCalls = this.stop === 'tool_use' ? this.completedToolBlocks : 0;
    }
  }

  /**
   * Explicit finalization: decides the presence-only observation verdict for the WHOLE relayed stream.
   *
   * `streamIntegrity` alone is not enough -- a valid message_stop followed by a partial
   * tail, an undelivered frame, a discarded/oversized frame or a decoder that ended
   * mid-character all leave the observation incomplete. The caller feeds the final
   * TextDecoder flush through push() before calling this, so trailing bytes are part of
   * the same state.
   *
   * A partial observation is `unobserved`, never a presence/absence claim -- only a
   * complete observation can report results at all, so a caller-known interruption (read
   * error, client disconnect) can never yield complete/present/absent. The raw
   * `safeguardResultsPresent` boolean stays on the observer for callers that need it.
   *
   * @param {{interrupted?:boolean}} [options]
   * @returns {{results:'present'|'absent'|'unobserved', completion:'complete'|'incomplete'|'unobserved'}}
   */
  finishObservation({ interrupted = false } = {}) {
    const trailing = this.buffer !== '' || this.data !== '' || this.event !== '' || this.discardFrame;
    const complete = !interrupted && !this.failed && !trailing && this.streamIntegrity === 'complete';
    return {
      results: complete ? (this.safeguardResultsPresent ? 'present' : 'absent') : 'unobserved',
      completion: complete ? 'complete' : (this.sawInput ? 'incomplete' : 'unobserved'),
    };
  }

  applyTo(telemetry) {
    if (!telemetry) return;
    if (this.usage) telemetry.usage = this.usage;
    if (this.failed) telemetry.stop = 'stream_interrupted';
    else if (this.stop) telemetry.stop = this.stop;
    telemetry.completedToolCalls = this.completedToolCalls;
    telemetry.visibleTextBytes = this.visibleTextBytes;
    telemetry.streamIntegrity = this.failed ? 'stream_interrupted' : this.streamIntegrity;
    if (this.upstreamOutcome) telemetry.upstreamOutcome = {
      kind: this.upstreamOutcome.kind,
      upstreamStatus: this.upstreamOutcome.upstreamStatus,
      upstreamCode: this.upstreamOutcome.upstreamCode,
      retryable: this.upstreamOutcome.retryable,
    };
    if (this.responseId) telemetry.downstreamResponseId = this.responseId;
  }
}

module.exports = { AnthropicSseTelemetry, MAX_FRAME_CHARS };
