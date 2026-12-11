'use strict';

const { normalizeUpstreamOutcome } = require('./upstream-outcome');

const MAX_SSE_EVENT_BYTES = 1024 * 1024;

/** Incremental bounded SSE decoder. It returns complete events only. */
class SseEventParser {
  constructor({ maxEventBytes = MAX_SSE_EVENT_BYTES } = {}) {
    this.maxEventBytes = maxEventBytes;
    this.decoder = new TextDecoder('utf-8', { fatal: true });
    this.buffer = '';
    this.event = '';
    this.data = [];
    this.eventBytes = 0;
    this.started = false;
    this.sawDone = false;
    this.failure = null;
    this.closed = false;
  }

  push(chunk) {
    if (this.closed || this.failure) return [];
    let decoded;
    try {
      decoded = this.decoder.decode(typeof chunk === 'string' ? Buffer.from(chunk) : chunk, { stream: true });
    } catch {
      return this._fail('malformed_sse', 'invalid UTF-8 in provider stream');
    }
    if (!this.started) {
      this.started = true;
      if (decoded.charCodeAt(0) === 0xFEFF) decoded = decoded.slice(1);
    }
    this.buffer += decoded;
    const events = [];
    for (;;) {
      let end = -1;
      for (let i = 0; i < this.buffer.length; i++) {
        if (this.buffer[i] === '\n' || this.buffer[i] === '\r') { end = i; break; }
      }
      if (end < 0 || (this.buffer[end] === '\r' && end === this.buffer.length - 1)) break;
      const separator = this.buffer[end] === '\r' && this.buffer[end + 1] === '\n' ? 2 : 1;
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + separator);
      this.eventBytes += Buffer.byteLength(line, 'utf8') + separator;
      if (this.eventBytes > this.maxEventBytes) return this._fail('oversized_sse_event', 'provider event exceeded the size limit');
      if (!line) {
        const event = this._dispatch();
        if (event) {
          events.push(event);
          if (event.failure) { this.failure = event; break; }
        }
        this.eventBytes = 0;
        if (this.failure) break;
        continue;
      }
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') this.event = value.slice(0, 128);
      else if (field === 'data') this.data.push(value);
    }
    if (!this.failure && Buffer.byteLength(this.buffer, 'utf8') + this.eventBytes > this.maxEventBytes) {
      return this._fail('oversized_sse_event', 'provider event exceeded the size limit');
    }
    return events;
  }

  end() {
    if (this.closed) return this.failure ? [this.failure] : [];
    this.closed = true;
    if (this.failure) return [this.failure];
    try {
      const tail = this.decoder.decode();
      if (tail) this.buffer += tail;
    } catch {
      return this._fail('malformed_sse', 'invalid UTF-8 at end of provider stream');
    }
    const events = [];
    // A CR is a complete SSE line ending even when it is the final byte. push()
    // holds a trailing CR because it may be the first half of CRLF; at EOF it
    // must be consumed as a real line ending instead of left as partial input.
    if (this.buffer.endsWith('\r')) {
      const line = this.buffer.slice(0, -1);
      this.buffer = '';
      this.eventBytes += Buffer.byteLength(line, 'utf8') + 1;
      if (this.eventBytes > this.maxEventBytes) {
        return this._fail('oversized_sse_event', 'provider event exceeded the size limit');
      }
      if (!line) {
        const event = this._dispatch();
        if (event) {
          events.push(event);
          if (event.failure) this.failure = event;
        }
        this.eventBytes = 0;
      } else if (!line.startsWith(':')) {
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') this.event = value.slice(0, 128);
        else if (field === 'data') this.data.push(value);
      }
      if (this.failure) return [this.failure];
    }
    if (this.buffer || this.event || this.data.length || this.eventBytes) {
      return this._fail('unterminated_sse_event', 'provider stream ended before an event boundary');
    }
    return events;
  }

  _dispatch() {
    if (!this.data.length) { this.event = ''; return null; }
    const eventName = this.event || 'message';
    const text = this.data.join('\n');
    this.event = '';
    this.data = [];
    if (this.sawDone) return { failure: normalizeUpstreamOutcome({ interrupted: true }), parserCode: 'event_after_done' };
    if (text === '[DONE]') { this.sawDone = true; return { done: true, event: eventName }; }
    let value;
    try { value = JSON.parse(text); }
    catch { return this._frameFailure('malformed_sse_json'); }
    if (eventName === 'error' || (value && typeof value === 'object' && value.error)) {
      const body = value && value.error ? value : { error: value };
      return { failure: normalizeUpstreamOutcome({ body, status: null }), event: eventName };
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || (Object.hasOwn(value, 'choices') && (!Array.isArray(value.choices)
          || value.choices.some((choice) => !choice || typeof choice !== 'object' || Array.isArray(choice)
            || (Object.hasOwn(choice, 'delta') && (!choice.delta || typeof choice.delta !== 'object' || Array.isArray(choice.delta)))
            || (Object.hasOwn(choice, 'finish_reason') && choice.finish_reason !== null && typeof choice.finish_reason !== 'string')
            || (!Object.hasOwn(choice, 'delta') && !Object.hasOwn(choice, 'finish_reason') && !Object.hasOwn(choice, 'logprobs')))))
        || (Object.hasOwn(value, 'usage') && value.usage !== null && (typeof value.usage !== 'object' || Array.isArray(value.usage)))
        || (!Array.isArray(value.choices) && (!value.usage || typeof value.usage !== 'object' || Array.isArray(value.usage)))
        || (Array.isArray(value.choices) && value.choices.length === 0 && (!value.usage || typeof value.usage !== 'object' || Array.isArray(value.usage)))) {
      return this._frameFailure('invalid_sse_shape');
    }
    return { event: eventName, data: value };
  }

  _frameFailure(parserCode) {
    return { failure: normalizeUpstreamOutcome({ interrupted: true }), parserCode };
  }

  _fail(parserCode, safeMessage) {
    this.failure = {
      failure: normalizeUpstreamOutcome({ kind: 'server_error', interrupted: true }),
      parserCode,
      message: safeMessage,
    };
    this.buffer = '';
    this.event = '';
    this.data = [];
    return [this.failure];
  }
}

module.exports = { SseEventParser, MAX_SSE_EVENT_BYTES };
