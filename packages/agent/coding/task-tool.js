'use strict';

const crypto = require('node:crypto');
const { AgentCatalog } = require('./agent-catalog');
const { taskPacketFromToolArgs, validateTaskPacket } = require('../agent-runtime/task-packet');

class TaskTool {
  constructor({ agentCatalog = null, runner = null, agentRuntime = null, brain = null, transcript = null, lifecycleHooks = null, limiter = null } = {}) {
    this.agentCatalog = agentCatalog || new AgentCatalog();
    this.runner = runner || null;
    this.agentRuntime = agentRuntime || null;
    this.brain = brain || null;
    this.transcript = transcript || null;
    this.lifecycleHooks = lifecycleHooks || null;
    this.limiter = limiter || new TaskConcurrencyLimiter();
  }

  definition() {
    return {
      name: 'task',
      description: `Run a child Memda coding task synchronously with a selected agent and return its result.\nAvailable agents:\n${this.agentCatalog.describeForTool()}`,
      input_schema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Task prompt for the child agent' },
          agent: { type: 'string', description: 'Agent id, such as build, plan, review, or explore' },
          packet: { type: 'object', description: 'Optional typed task packet with objective, scope, branchPolicy, acceptanceTests, reportingContract, and escalationPolicy.' },
          scope: { type: 'string', description: 'Task scope kind: workspace, module, single_file, or custom.' },
          scope_path: { type: 'string', description: 'Path required for non-workspace scopes.' },
          acceptance_tests: { type: 'array', items: { type: 'string' }, description: 'Commands that define acceptance for this child task.' },
          fork_turns: { oneOf: [{ type: 'string', enum: ['none', 'all'] }, { type: 'number' }], description: 'Optional parent history slice to provide to the child: none, all, or last N turns.' },
        },
        required: [],
      },
    };
  }

  async execute(args = {}, ctx = {}) {
    if ((args.action && String(args.action).toLowerCase() !== 'run') || args.defer || args.async || args.resume || args.task_id) {
      return { error: 'task: only synchronous runs are supported — child tasks are not persisted (task ledger removed in migration 97); call task with a prompt', invalid: true };
    }
    const agentId = args.agent || 'build';
    const agent = this.agentCatalog.get(agentId);
    if (!agent) return { error: `Unknown agent: ${agentId}`, invalid: true };
    const packetValidation = validateTaskPacket(taskPacketFromToolArgs(args, ctx));
    const taskPacket = packetValidation.packet;
    if (!packetValidation.ok) {
      return { error: `Invalid task packet: ${packetValidation.errors.join('; ')}`, invalid: true, taskPacket };
    }

    // Brain.insertTask is gone with the `tasks` table
    // (migration 97). The run keeps the fallback id it always used when the brain
    // had no task ledger; the packet still flows through the transcript parts.
    const taskId = `task_${crypto.randomUUID().slice(0, 8)}`;
    const prompt = args.prompt || taskPacket.objective || '';
    if (!prompt) return { error: 'prompt is required for new task' };

    await this._appendPart(ctx, {
      task_id: taskId,
      parent_id: ctx.sessionId || '',
      agent: agentId,
      state: 'created',
      prompt,
      taskPacket,
    });
    await this._emitTaskEvent('task_started', {
      taskId,
      parentId: ctx.sessionId || '',
      agentId,
      state: 'created',
      prompt,
      taskPacket,
    }, ctx);

    await this._emitTaskEvent('task_updated', {
      taskId,
      parentId: ctx.sessionId || '',
      agentId,
      state: 'running',
      status: 'running',
      prompt,
      taskPacket,
    }, ctx);
    // Children answer questions; they don't dump transcripts into the
    // parent's context (Cognition: parallel children should return
    // condensed findings, not full traces). Hidden/internal agents
    // (summary, title, compaction) keep their exact prompts.
    const childPrompt = (agent.hidden || agent.mode === 'summary')
      ? prompt
      : `${prompt}${PARENT_REPORT_CONTRACT}`;
    let result;
    const residency = taskResidencyForAgent(agent);
    const releaseLimiter = await this.limiter.acquire({
      taskId,
      writer: residency === 'writer',
      signal: ctx.signal,
    });
    try {
      if (this.agentRuntime) {
        result = await this.agentRuntime.spawnAgentSession({
          parentRunId: ctx.runId || ctx.sessionId || '',
          runnerId: agent.runnerId || agent.id,
          providerType: agent.providerType,
          mode: agent.mode,
          task: childPrompt,
          cwd: ctx.cwd || '',
          sessionId: args.session_id || args.agent_session_id,
          persistent: Boolean(args.persistent),
          cleanupPolicy: args.cleanup_policy,
          metadata: {
            taskPacket,
            forkTurns: sliceForkTurns(ctx.messages || ctx.history || [], args.fork_turns ?? 'none'),
          },
        });
      } else {
        result = this.runner
          ? await this.runner({ prompt: childPrompt, agent, taskId, ctx, taskPacket, forkTurns: sliceForkTurns(ctx.messages || ctx.history || [], args.fork_turns ?? 'none') })
          : { success: true, output: 'Task created but no runner is configured.', deferred: true };
      }
    } catch (err) {
      result = { success: false, error: err.message };
    } finally {
      releaseLimiter();
    }
    if (!result || typeof result !== 'object') result = { success: true, output: String(result ?? '') };

    await this._appendPart(ctx, {
      task_id: taskId,
      parent_id: ctx.sessionId || '',
      agent: agentId,
      state: result.success === false ? 'error' : 'completed',
      result,
    });
    await this._emitTaskEvent(result.success === false ? 'task_failed' : 'task_finished', {
      taskId,
      parentId: ctx.sessionId || '',
      agentId,
      state: result.success === false ? 'error' : 'completed',
      status: result.success === false ? 'failed' : 'completed',
      result,
    }, ctx);

    // The result reaches the parent through the transcript parts and the task
    // events above — there is no task row to update (migration 97).
    return { task_id: taskId, agent: agentId, taskPacket, result: capResultForParent(result) };
  }

  async _appendPart(ctx, data) {
    const target = ctx.transcript || this.transcript;
    if (target?.appendPart) {
      await target.appendPart({ sessionId: ctx.sessionId || '', cwd: ctx.cwd || '', partType: 'subtask', data });
    } else if (target?.append) {
      await target.append({ type: 'memda_part', sessionId: ctx.sessionId || '', cwd: ctx.cwd || '', partType: 'subtask', data });
    }
  }

  async _emitTaskEvent(type, data, ctx = {}) {
    const hooks = ctx.lifecycleHooks || this.lifecycleHooks;
    if (!hooks?.emit) return null;
    return hooks.emit(type, taskEventPayload(data), {
      sessionId: ctx.sessionId || data.parentId || '',
      cwd: ctx.cwd || '',
      actor: 'task-tool',
    });
  }
}

const PARENT_REPORT_CONTRACT = '\n\n[Parent contract] Your final message IS the report returned to the parent agent. Return condensed findings — what changed, where, and the verification evidence — not a transcript or play-by-play.';
const MAX_PARENT_OUTPUT_CHARS = 4000;

/** Bound what flows back into the parent's context window. */
function capResultForParent(result) {
  if (!result || typeof result !== 'object') return result;
  const output = typeof result.output === 'string' ? result.output : null;
  if (!output || output.length <= MAX_PARENT_OUTPUT_CHARS) return result;
  return {
    ...result,
    output: `${output.slice(0, MAX_PARENT_OUTPUT_CHARS)}\n[child output truncated: ${output.length - MAX_PARENT_OUTPUT_CHARS} chars omitted — ask the child for a narrower result if more detail is needed]`,
    outputTruncated: true,
  };
}

class TaskConcurrencyLimiter {
  constructor({ maxConcurrent = 4, maxTotal = 50 } = {}) {
    this.maxConcurrent = Math.max(1, Number(maxConcurrent) || 4);
    this.maxTotal = Math.max(1, Number(maxTotal) || 50);
    this.started = 0;
    this.active = 0;
    this.writerActive = false;
    this.queue = [];
  }

  acquire({ taskId = '', writer = false, signal = null } = {}) {
    if (this.started >= this.maxTotal) {
      return Promise.reject(new Error(`Task limit exceeded (${this.maxTotal} total child tasks this run)`));
    }
    this.started += 1;
    if (this._canRun(writer)) {
      this._take(writer);
      return Promise.resolve(this._release(writer));
    }
    return new Promise((resolve, reject) => {
      const waiter = { taskId, writer, resolve, reject };
      this.queue.push(waiter);
      const abort = () => {
        this.queue = this.queue.filter((item) => item !== waiter);
        reject(new Error(`Task ${taskId || ''} aborted before start`.trim()));
      };
      if (signal?.aborted) abort();
      else if (signal?.addEventListener) signal.addEventListener('abort', abort, { once: true });
    });
  }

  _canRun(writer) {
    if (writer) return this.active === 0 && !this.writerActive;
    return !this.writerActive
      && this.active < this.maxConcurrent
      && !this.queue.some((waiter) => waiter.writer);
  }

  _take(writer) {
    this.active += 1;
    if (writer) this.writerActive = true;
  }

  _release(writer) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      if (writer) this.writerActive = false;
      this._drain();
    };
  }

  _drain() {
    if (this.writerActive || this.queue.length === 0) return;

    const first = this.queue[0];
    if (first.writer) {
      if (this.active !== 0) return;
      const waiter = this.queue.shift();
      this._take(waiter.writer);
      waiter.resolve(this._release(waiter.writer));
      return;
    }

    while (this.queue.length > 0 && !this.queue[0].writer && this._canRun(false)) {
      const waiter = this.queue.shift();
      this._take(false);
      waiter.resolve(this._release(false));
    }
  }
}

function taskResidencyForAgent(agent = {}) {
  if (agent.tools === 'read-only' || agent.mode === 'plan' || agent.mode === 'review' || agent.mode === 'summary') return 'reader';
  return 'writer';
}

function sliceForkTurns(messages = [], forkTurns = 'none') {
  if (forkTurns === 'none' || forkTurns == null || forkTurns === false) return [];
  const source = Array.isArray(messages) ? messages : [];
  const picked = forkTurns === 'all' ? [...source] : source.slice(-Math.max(0, Number(forkTurns) || 0));
  return repairToolPairs(picked.map((msg) => JSON.parse(JSON.stringify(msg))));
}

function repairToolPairs(messages = []) {
  while (messages.length && startsWithToolResult(messages[0])) messages.shift();
  while (messages.length && endsWithDanglingToolUse(messages[messages.length - 1])) messages.pop();
  return messages;
}

function startsWithToolResult(message = {}) {
  if (message.role === 'tool') return true;
  return Array.isArray(message.content) && message.content.some((part) => part?.type === 'tool_result');
}

function endsWithDanglingToolUse(message = {}) {
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return false;
  return message.content.some((part) => part?.type === 'tool_use');
}

function taskEventPayload(data = {}) {
  const payload = {
    taskId: data.taskId || '',
    parentId: data.parentId || '',
    agent: data.agentId || '',
    state: data.state || '',
  };
  if (data.status) payload.status = data.status;
  if (data.reason) payload.reason = data.reason;
  if (data.prompt) {
    payload.promptPreview = previewText(data.prompt, 240);
    payload.promptHash = hashValue(data.prompt);
  }
  if (data.taskPacket) {
    payload.taskPacket = {
      objectiveHash: hashValue(data.taskPacket.objective || ''),
      scope: data.taskPacket.scope || null,
      acceptanceTestCount: Array.isArray(data.taskPacket.acceptanceTests) ? data.taskPacket.acceptanceTests.length : 0,
    };
  }
  if (data.result) {
    payload.result = previewResult(data.result);
  }
  return payload;
}

function previewText(value, max) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 16))} [truncated]`;
}

function previewResult(result) {
  if (!result || typeof result !== 'object') return result;
  const out = {
    success: result.success !== false,
    deferred: Boolean(result.deferred),
  };
  if (result.error) out.error = previewText(result.error, 240);
  if (result.output) {
    out.outputPreview = previewText(result.output, 320);
    out.outputHash = hashValue(result.output);
  }
  if (result.sessionId) out.sessionId = result.sessionId;
  if (result.exitCode !== undefined) out.exitCode = result.exitCode;
  return out;
}

function hashValue(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

module.exports = {
  TaskTool,
  taskEventPayload,
  capResultForParent,
  PARENT_REPORT_CONTRACT,
  MAX_PARENT_OUTPUT_CHARS,
  TaskConcurrencyLimiter,
  taskResidencyForAgent,
  sliceForkTurns,
  repairToolPairs,
};
