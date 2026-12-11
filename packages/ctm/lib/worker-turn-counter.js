'use strict';

const crypto = require('node:crypto');

// Was WorkerTurnCounter: it counted one turn per distinct assistant message.id on a
// `type: "assistant"` JSONL line, Claude-only.
// worker-status was wrong for a Codex worker (its `type:"assistant"` never appears, so turns
// stayed 0 the whole run) and exposed only exitCode on failure -- three Codex workers ran for
// minutes reporting `starting`, then died on an upstream 429 with no visible reason.
//
// WorkerStreamObserver replaces it with a provider-aware two-grammar parser: it still
// buffers partial lines across chunk boundaries and caps the pending buffer the same way, but
// now also tracks activity (any turn-shaped event, not just a counted turn), a throttle signal,
// and a terminal outcome -- so getWorkerStatus (delegate-worker.js) can derive status from the
// worker's own stream instead of guessing off exit code and a TUI heuristic.
//
// The old name is kept as an alias so the three PTY feed sites (server.js x2,
// lib/session-create/response.js) compile unchanged; their construction was updated to pass
// `{ agent: session._workerAgent }`.

const { extractHttpStatus, extractCode } = require('./worker-failure-classify');

// Cap on the pending (no-newline-yet) buffer: a stuck/garbled line should
// never grow unbounded. When exceeded, drop the oldest half rather than the
// whole buffer, so a line that is merely long (not infinite) still has a
// chance to complete once its terminator finally arrives.
const MAX_PENDING_BYTES = 1024 * 1024;
const MAX_FINAL_TEXT_BYTES = 64 * 1024;
const MAX_PENDING_SHELL_CALLS = 1024;
const MISSING_PROMPT_DIAGNOSTIC = 'Error: Input must be provided either through stdin or as a prompt argument when using --print';
const MISSING_PROMPT_MESSAGE = 'Claude CLI could not start because the prompt input was missing.';
const ANSI_ESCAPE_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g;
// Codex reports each in-flight transport retry as a top-level `error` event whose message
// starts with "Reconnecting" (codex `exec --json` contract: `core/src/responses_retry.rs`
// formats `Reconnecting... {retry_count}/{max_retries}` and `Reconnecting... waiting for
// network`). Memda's codex runner already encodes this rule
// (packages/agent/agent-runners/codex-events.js `RECONNECTING_RE` / `isReconnectingNotice`); this is
// the same rule, local to CTM on purpose (no cross-project import).
const RECONNECTING_RE = /^Reconnecting/;

function boundedText(value) {
  if (typeof value !== 'string') return '';
  return Buffer.from(value, 'utf8').subarray(0, MAX_FINAL_TEXT_BYTES).toString('utf8').replace(/\uFFFD$/, '');
}

function messageText(item) {
  if (typeof item?.text === 'string') return item.text;
  if (!Array.isArray(item?.content)) return '';
  return item.content.filter((part) => part && part.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('');
}

const MAX_TRACKED_TOOL_IDS = 4096;
// The raw tool inputs kept for path resolution, keyed by tool_use id. Only a denial
// reads them, and it never arrives more than a few turns after its own tool_use.
const MAX_TOOL_INPUT_IDS = 256;
const MAX_DENIED_TOOL_CALLS = 64;
const MAX_OBSERVATION_CHARS = 65536;

function normaliseWs(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

/** sha1 of the whitespace-normalised first 64 KiB of a tool result; null when there is no text. */
function observationHash(text) {
  if (typeof text !== 'string') return null;
  const normalised = normaliseWs(text).slice(0, MAX_OBSERVATION_CHARS);
  if (!normalised) return null;
  return crypto.createHash('sha1').update(normalised).digest('hex');
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = content.filter((item) => item && item.type === 'text' && typeof item.text === 'string').map((item) => item.text);
  return parts.length ? parts.join('') : null;
}

const WRITER_TOOL_NAMES = ['Edit', 'Write', 'MultiEdit', 'file_change'];

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
    return out;
  }
  return value;
}

/** sha1 of the key-sorted JSON of a tool input; null when the input is unavailable. */
function canonicalInputHash(input) {
  if (input === undefined || input === null) return null;
  let text;
  try { text = JSON.stringify(sortKeys(input)); }
  catch { return null; } // expected: a cyclic/unserialisable input has no canonical form
  return typeof text === 'string' ? crypto.createHash('sha1').update(text).digest('hex') : null;
}

class WorkerStreamObserver {
  constructor({ agent, now = Date.now } = {}) {
    this._agent = agent === 'codex' ? 'codex' : 'claude';
    this._now = typeof now === 'function' ? now : Date.now;
    this._pending = '';
    this._seenTurnIds = new Set();
    this._seenToolIds = new Set();
    this._toolNamesById = new Map();
    this._toolInputsById = new Map();
    // The raw input per tool_use id, for resolving a denial's path (the 2.1.327
    // `permission_denied` event carries no `tool_input`).
    this._rawToolInputById = new Map();
    this._resultIds = new Set();
    this._seenWriterIds = new Set();
    this._pendingShellIds = new Set();
    this._pendingShellUnknown = false;
    this._writerActions = 0;
    this._toolCounts = Object.create(null);
    this._readToolCalls = 0;
    this._count = 0;
    this._lastActivityAt = 0;
    this._throttledAt = 0;
    this._retryStatus = null;
    this._terminal = null;
    this._errorTail = '';
    this._contextTokens = null;
    this._peakContextTokens = null;
    this._compactions = [];
    this._finalText = '';
    this._costUsd = null;
    this._pendingCodexText = '';
    this._providerThreadId = '';
    this._listeners = new Set();
    this._deniedToolCalls = [];
    this._lastTool = null;
    this._listenerWarned = false;
    // The number of
    // background tasks the CLI last reported live (`system/background_tasks_changed.tasks.length`; 0
    // until such a line is seen, so a stream that never emits one never fires the event) and the
    // once-per-observer latch for the `turn_end_waiting` event below.
    this._backgroundTaskCount = 0;
    this._waitingEmitted = false;
  }

  /** Subscribe to parse events ({type:'turn'|'tool'|'tool_result'|'terminal'}); returns an unsubscribe function. */
  onEvent(listener) {
    if (typeof listener !== 'function') return () => {};
    this._listeners.add(listener);
    return () => { this._listeners.delete(listener); };
  }

  _emit(event) {
    for (const listener of [...this._listeners]) {
      try { listener(event); }
      catch (error) {
        if (!this._listenerWarned) {
          this._listenerWarned = true;
          console.warn(`[worker-turn-counter] event listener failed (${String(error && error.code || 'listener_error').slice(0, 48)})`);
        }
      }
    }
  }

  _setTerminal(value) {
    this._terminal = value;
    this._emit({ type: 'terminal' });
  }

  get lastTool() { return this._lastTool ? { ...this._lastTool } : null; }

  get count() {
    return this._count;
  }

  get lastActivityAt() {
    return this._lastActivityAt;
  }

  /** @returns {number} ms epoch of the last throttle signal, or 0 if none seen */
  get throttledAt() {
    return this._throttledAt;
  }

  /** @returns {null | { ok: boolean, message: string, http_status: number|null, subtype: string }} */
  get terminal() {
    return this._terminal;
  }

  /** Read-only count of background tasks the
   *  CLI last reported live -- a resume may wait on an exit already under way only while this is 0
   *  (a worker with live background tasks is genuinely still working, not merely slow to exit).
   *  @returns {number} */
  get backgroundTaskCount() { return this._backgroundTaskCount; }

  get contextTokens() { return this._contextTokens; }
  get peakContextTokens() { return this._peakContextTokens; }
  get compactions() { return this._compactions.map((item) => ({ ...item })); }
  get finalText() { return this._finalText; }
  get providerThreadId() { return this._providerThreadId; }
  /** @returns {number|null} the CLI-reported total_cost_usd of the final stream-json result, or null when none was seen. */
  get cliReportedCostUsd() { return this._costUsd; }
  /** deprecated alias, removed next release */
  get costUsd() { return this._costUsd; }
  /** permission_denied stream events and the final result's permission_denials, deduped by tool+path, bounded at 64. */
  get deniedToolCalls() { return this._deniedToolCalls.map((item) => ({ ...item })); }
  get toolCounts() { return { ...this._toolCounts }; }
  get readToolCalls() { return this._readToolCalls; }
  get writerActions() { return this._writerActions; }
  get pendingShellCalls() { return this._pendingShellUnknown ? null : this._pendingShellIds.size; }
  get bashCalls() {
    return this._agent === 'codex'
      ? (this._toolCounts.command_execution || 0)
      : (this._toolCounts.Bash || 0);
  }

  // A denial is an EVENT, not only a status counter. The real 2.1.327
  // emitter's `system/permission_denied` line carries `tool_use_id` and NO `tool_input` (read from
  // the CLI binary), so the path it names is resolved from the tool_use the observer already
  // recorded under that id (`_rawToolInputById`). The event fires only for a NEW (tool, path) pair --
  // the existing dedupe and 64-entry cap are unchanged.
  _recordDenied(entry) {
    if (!entry || typeof entry !== 'object') return;
    const tool = entry.tool_name || entry.toolName || entry.tool || entry.name;
    if (typeof tool !== 'string' || !tool) return;
    const stored = typeof entry.tool_use_id === 'string' && entry.tool_use_id
      ? this._rawToolInputById.get(entry.tool_use_id) : null;
    const input = entry.tool_input || entry.toolInput || entry.input || stored || {};
    const p = (input && (input.file_path || input.path || input.notebook_path)) || null;
    const path = typeof p === 'string' ? p : null;
    if (this._deniedToolCalls.some((item) => item.tool === tool && item.path === path)) return;
    if (this._deniedToolCalls.length >= MAX_DENIED_TOOL_CALLS) return;
    this._deniedToolCalls.push({ tool, path, at_ms: this._now() });
    this._emit({
      type: 'denied',
      tool,
      path,
      tool_use_id: typeof entry.tool_use_id === 'string' && entry.tool_use_id ? entry.tool_use_id : null,
      reason: entry.decision_reason_type || null,
    });
  }

  _recordToolCall(id, name, input) {
    if (typeof id !== 'string' || !id || typeof name !== 'string' || !name || this._seenToolIds.has(id)) return;
    this._seenToolIds.add(id);
    this._toolNamesById.set(id, name);
    this._toolInputsById.set(id, canonicalInputHash(input));
    // The raw input, by tool_use id, so a later `permission_denied` event can name
    // the file it refused (the real 2.1.327 emitter carries no `tool_input`). Bounded on its own
    // (last MAX_TOOL_INPUT_IDS ids): a denial arrives at most a few turns after its tool_use, so a
    // small window is enough and it costs no memory on a long run.
    this._rawToolInputById.set(id, input === undefined ? null : input);
    if (this._rawToolInputById.size > MAX_TOOL_INPUT_IDS) this._rawToolInputById.delete(this._rawToolInputById.keys().next().value);
    if (this._toolNamesById.size > MAX_TRACKED_TOOL_IDS) {
      const oldest = this._toolNamesById.keys().next().value;
      this._toolNamesById.delete(oldest);
      this._toolInputsById.delete(oldest);
    }
    this._toolCounts[name] = (this._toolCounts[name] || 0) + 1;
    if (name === 'Read' || name === 'Grep' || name === 'Glob') this._readToolCalls += 1;
    const canonicalInput = canonicalInputHash(input);
    this._lastTool = { name, canonicalInput };
    this._emit({ type: 'tool', name, canonicalInput, isWrite: WRITER_TOOL_NAMES.includes(name) });
  }

  /** At most one tool_result event per tool id. */
  _recordToolResult(id, name, canonicalInput, text, isError) {
    if (typeof id !== 'string' || !id || this._resultIds.has(id)) return;
    this._resultIds.add(id);
    if (this._resultIds.size > MAX_TRACKED_TOOL_IDS) this._resultIds.delete(this._resultIds.values().next().value);
    this._emit({ type: 'tool_result', id, name: name || null, canonicalInput: canonicalInput ?? null, observationHash: observationHash(text), isError: isError === true });
  }

  _recordWriterCompletion(id, name) {
    if (typeof id !== 'string' || !id || this._seenWriterIds.has(id)) return;
    if (!WRITER_TOOL_NAMES.includes(name)) return;
    this._seenWriterIds.add(id);
    this._writerActions += 1;
  }

  _recordPendingShell(id) {
    if (typeof id !== 'string' || !id) {
      this._pendingShellUnknown = true;
      return;
    }
    this._pendingShellIds.add(id);
    if (this._pendingShellIds.size > MAX_PENDING_SHELL_CALLS) {
      this._pendingShellUnknown = true;
      this._pendingShellIds.clear();
    }
  }

  _clearPendingShell(id) {
    if (typeof id === 'string' && id) this._pendingShellIds.delete(id);
  }

  /**
   * @param {string} chunk raw PTY output (may contain partial lines and ANSI bytes)
   * @returns {boolean} true iff this feed call counted at least one NEW turn
   */
  feed(chunk) {
    if (typeof chunk !== 'string' || chunk.length === 0) return false;
    this._pending += chunk;

    let newTurn = false;
    let idx;
    while ((idx = this._pending.indexOf('\n')) !== -1) {
      const line = this._pending.slice(0, idx);
      this._pending = this._pending.slice(idx + 1);
      if (this._processLine(line)) newTurn = true;
    }

    if (this._pending.length > MAX_PENDING_BYTES) {
      // Not JSON (expected: PTY output mixes ANSI escape sequences with JSONL; a
      // pending fragment this large without a newline is never going to parse) --
      // drop the oldest half so a genuinely long line still has a chance to
      // complete once its terminator arrives.
      this._pending = this._pending.slice(this._pending.length - Math.floor(MAX_PENDING_BYTES / 2));
    }

    return newTurn;
  }

  /** @returns {boolean} true iff this line was a new counted turn */
  _processLine(line) {
    const trimmed = line.replace(ANSI_ESCAPE_RE, '').trim();
    // Claude emits this startup diagnostic as plain text (not stream-json). Match only
    // the known complete line so other terminal output remains outside the event grammar.
    if (this._agent === 'claude' && trimmed === MISSING_PROMPT_DIAGNOSTIC) {
      this._setTerminal({
        ok: false,
        message: MISSING_PROMPT_MESSAGE,
        http_status: null,
        subtype: 'error_during_execution',
        code: 'worker_prompt_missing',
      });
      return false;
    }
    if (!trimmed || trimmed[0] !== '{') return false; // cheap pre-filter before JSON.parse
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      // expected: PTY output mixes ANSI-decorated text with JSONL; a non-JSON line
      // (or a line split mid-escape-sequence) is normal and simply ignored, not an error.
      return false;
    }
    if (!obj || typeof obj.type !== 'string') return false;
    return this._agent === 'codex' ? this._processCodex(obj) : this._processClaude(obj);
  }

  // Claude `stream-json` grammar (Claude column):
  //   turn: type:"assistant", dedupe message.id
  //   activity: any assistant/user line
  //   throttled: type:"system", subtype:"api_retry" (error_status, error)
  //   terminal ok: type:"result", subtype:"success"
  //   terminal error: type:"result", subtype != success (is_error corroborates)
  _processClaude(obj) {
    let newTurn = false;
    if (obj.type === 'assistant' || obj.type === 'user') {
      this._lastActivityAt = this._now();
    }
    if (obj.type === 'assistant') {
      const id = obj.message && obj.message.id;
      if (typeof id === 'string' && id.length > 0 && !this._seenTurnIds.has(id)) {
        this._seenTurnIds.add(id);
        this._count += 1;
        newTurn = true;
        this._emit({ type: 'turn', turns: this._count });
      }
      const usage = obj.message && obj.message.usage;
      if (usage && typeof usage === 'object') {
        const usageFields = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
        const observed = usageFields.filter((key) => Number.isFinite(usage[key]) && usage[key] >= 0);
        if (observed.length) {
          const contextTokens = observed.reduce((sum, key) => sum + usage[key], 0);
          // Some Claude-compatible bridges emit zero-filled usage placeholders even
          // when the assistant produced content. Treat that unproven measurement as
          // unknown and preserve the latest known value and peak.
          if (contextTokens > 0) {
            this._contextTokens = contextTokens;
            this._peakContextTokens = this._peakContextTokens == null ? contextTokens : Math.max(this._peakContextTokens, contextTokens);
          }
        }
      }
      if (obj.message && Array.isArray(obj.message.content)) {
        const compact = obj.message.content.find((part) => part && part.type === 'compact_boundary');
        if (compact) this._recordCompaction(compact);
        for (const part of obj.message.content) {
          if (part && part.type === 'tool_use') {
            const isNewCall = typeof part.id === 'string' && part.id.length > 0 && !this._seenToolIds.has(part.id);
            if (part.name === 'Bash' && (isNewCall || !part.id || typeof part.id !== 'string')) this._recordPendingShell(part.id);
            this._recordToolCall(part.id, part.name, part.input);
          }
        }
      }
    } else if (obj.type === 'user' && obj.message && Array.isArray(obj.message.content)) {
      for (const part of obj.message.content) {
        if (part && part.type === 'tool_result') {
          const id = part.tool_use_id;
          this._clearPendingShell(id);
          if (part.is_error !== true) this._recordWriterCompletion(id, this._toolNamesById.get(id));
          this._recordToolResult(id, this._toolNamesById.get(id), this._toolInputsById.get(id), toolResultText(part.content), part.is_error === true);
        }
      }
    } else if (obj.type === 'system' && obj.subtype === 'api_retry') {
      this._throttledAt = this._now();
      // Claude's final result text often drops the upstream status; the api_retry event
      // carried it as a number -- keep the last one for the error result below.
      const retryStatus = Number(obj.error_status);
      if (Number.isInteger(retryStatus) && retryStatus >= 100 && retryStatus <= 599) this._retryStatus = retryStatus;
    } else if (obj.type === 'system' && obj.subtype === 'permission_denied') {
      this._recordDenied(obj);
    } else if (obj.type === 'system' && obj.subtype === 'background_tasks_changed') {
      // The live background-task set. A non-array `tasks` is ignored (the
      // count keeps its last value) -- Claude grammar only; Codex has no such event.
      if (Array.isArray(obj.tasks)) this._backgroundTaskCount = obj.tasks.length;
    } else if (obj.type === 'system' && obj.subtype === 'compact_boundary') {
      this._recordCompaction(obj.compactMetadata || obj.compact_metadata || obj);
    } else if (obj.type === 'result') {
      this._lastActivityAt = this._now();
      if (Array.isArray(obj.permission_denials)) for (const denial of obj.permission_denials) this._recordDenied(denial);
      // The CLI's own final cost, display-only (never a budget input).
      this._costUsd = Number.isFinite(obj.total_cost_usd) ? obj.total_cost_usd : this._costUsd;
      // A turn-end `result` while a background task is still live. The
      // process stays alive and runs another turn when the task finishes, so this is NOT terminal --
      // emit BEFORE `_setTerminal` (the observer's listener contract: any non-terminal event a
      // consumer needs must arrive before the terminal one). At most once per observer instance; a
      // `result` with no live task (or no `background_tasks_changed` ever seen) emits nothing.
      if (this._backgroundTaskCount > 0 && !this._waitingEmitted) {
        this._waitingEmitted = true;
        this._emit({ type: 'turn_end_waiting', background_tasks: this._backgroundTaskCount });
      }
      if (obj.subtype === 'success' && !obj.is_error) {
        this._finalText = boundedText(obj.result);
        this._setTerminal({ ok: true, message: '', http_status: null, subtype: 'success' });
      } else {
        const message = typeof obj.result === 'string' && obj.result ? obj.result : String(obj.subtype || 'error');
        this._setTerminal({
          ok: false,
          message,
          http_status: extractHttpStatus(message) || this._retryStatus,
          subtype: String(obj.subtype || 'error'),
        });
      }
    }
    return newTurn;
  }

  // Codex `exec --json` grammar (Codex column):
  //   turn: type:"item.completed" with item.type:"agent_message", dedupe item.id
  //   activity: any item.* or turn.started
  //   throttled: none emitted; inferred when the terminal error message contains 429
  //   terminal ok: type:"turn.completed"
  //   terminal error: type:"turn.failed" -> error.message; top-level type:"error" -> message
  _processCodex(obj) {
    let newTurn = false;
    if (obj.type.startsWith('item.') || obj.type === 'turn.started') {
      this._lastActivityAt = this._now();
    }
    if (obj.type === 'thread.started') {
      const threadId = obj.thread_id || obj.thread && obj.thread.id;
      if (typeof threadId === 'string') this._providerThreadId = threadId;
    }
    if ((obj.type === 'item.started' || obj.type === 'item.updated') && obj.item
      && obj.item.type === 'command_execution'
      && (obj.type === 'item.started' || String(obj.item.status || '').toLowerCase() === 'in_progress')) {
      if (!(typeof obj.item.id === 'string' && this._seenToolIds.has(obj.item.id))) this._recordPendingShell(obj.item.id);
    } else if (obj.type === 'item.completed' && obj.item && obj.item.type === 'command_execution') {
      const item = obj.item;
      this._clearPendingShell(item.id);
      const input = { command: item.command };
      this._recordToolCall(item.id, item.type, input);
      const failed = (Number.isInteger(item.exit_code) && item.exit_code !== 0) || String(item.status).toLowerCase() === 'failed';
      this._recordToolResult(item.id, item.type, canonicalInputHash(input),
        typeof item.aggregated_output === 'string' ? item.aggregated_output : null, failed);
    } else if (obj.type === 'item.completed' && obj.item && obj.item.type === 'agent_message') {
      this._pendingCodexText = boundedText(messageText(obj.item));
      const id = obj.item.id;
      if (typeof id === 'string' && id.length > 0 && !this._seenTurnIds.has(id)) {
        this._seenTurnIds.add(id);
        this._count += 1;
        newTurn = true;
        this._emit({ type: 'turn', turns: this._count });
      }
    } else if (obj.type === 'item.completed' && obj.item && obj.item.type === 'file_change') {
      const item = obj.item;
      const input = Array.isArray(item.changes) ? { changes: item.changes } : null;
      this._recordToolCall(item.id, item.type, input);
      if (typeof item.status === 'string'
        && ['completed', 'success'].includes(item.status.toLowerCase())) {
        this._recordWriterCompletion(item.id, item.type);
      }
      // A completed patch is a tool RESULT, exactly as Claude's Edit result is -- with no
      // observation text it resets the progress guard's action run, and a non-error patch
      // resets its error run, so test(fail) -> patch -> test(fail) is never a repeat.
      this._recordToolResult(item.id, item.type, canonicalInputHash(input), null,
        String(item.status || '').toLowerCase() === 'failed');
    } else if (obj.type === 'turn.completed') {
      this._lastActivityAt = this._now();
      this._finalText = this._pendingCodexText;
      this._setTerminal({ ok: true, message: '', http_status: null, subtype: 'turn.completed' });
    } else if (obj.type === 'turn.failed' || obj.type === 'error') {
      const message = obj.type === 'turn.failed' ? String((obj.error && obj.error.message) || '') : String(obj.message || '');
      // A "Reconnecting..." notice is a transport RETRY, not an outcome: the run normally
      // continues and ends with `turn.completed`. Treat it as activity only (a run reported
      // status:"failed"/class:"transient" with a "Reconnecting... 1/5 (...)" message while it was
      // still running, then reached report_ready -- the lead then needlessly asked the user to pick a
      // model).
      if (obj.type === 'error' && RECONNECTING_RE.test(message)) {
        this._lastActivityAt = this._now();
        if (extractHttpStatus(message) === 429) this._throttledAt = this._now();
        // Keep the notice in the tail exactly as the terminal path does: a later
        // `turn.failed` whose own message dropped the upstream status ("exceeded retry
        // limit, last status: 429") can still extract a code from it.
        this._errorTail = `${this._errorTail} ${message}`.slice(-2048);
      } else {
        this._lastActivityAt = this._now();
        const httpStatus = extractHttpStatus(message);
        if (httpStatus === 429) this._throttledAt = this._now();
        // The CLI's final message often drops the upstream body ("exceeded retry limit,
        // last status: 429"); an earlier error event of the same run may carry it. Extract a
        // code only from text actually seen (final message, earlier error tail, or a structured
        // error.code) -- never invent one.
        const structured = obj.error && obj.error.code != null ? String(obj.error.code) : (obj.code != null ? String(obj.code) : '');
        const code = extractCode(message) || extractCode(this._errorTail) || structured;
        this._errorTail = `${this._errorTail} ${message}`.slice(-2048);
        this._setTerminal({ ok: false, message, http_status: httpStatus, subtype: obj.type, code });
      }
    }
    return newTurn;
  }

  _recordCompaction(value) {
    const source = value && (value.compactMetadata || value.compact_metadata) || value || {};
    const metadata = {};
    if (typeof source.trigger === 'string') metadata.trigger = source.trigger;
    const preTokens = source.preTokens ?? source.pre_tokens;
    if (Number.isFinite(preTokens)) metadata.preTokens = preTokens;
    const durationMs = source.durationMs ?? source.duration_ms;
    if (Number.isFinite(durationMs)) metadata.durationMs = durationMs;
    this._compactions.push(metadata);
    if (this._compactions.length > 32) this._compactions.shift();
  }
}

module.exports = { observationHash, normaliseWs, WorkerStreamObserver, WorkerTurnCounter: WorkerStreamObserver };
