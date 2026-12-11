'use strict';

const { dispatchExternalAction } = require('../../actions/dispatch');
const { approveEnvelope } = require('../../actions/approvals');

// Map a door outcome onto the tool result the
// model and the CTM client already understand. ONE mapper for both call sites, so
// an admitted and a non-admitted action cannot describe the same outcome in two
// different shapes.
//
// Shapes are pinned by the mapper:
//   pending_approval → the existing blocked result plus `approval_id` and
//                      `outcome` — `external_action:true, blocked:true` stays,
//                      which is what CTM's `externalActionFromParsedPayload` keys
//                      on to render its card.
//   denied           → blocked, not executed, no approval options.
//   sent             → the sender's own result, marked executed, plus the rule id.
//   failed           → an error, marked not executed.
function toolResultForExternalActionOutcome(outcome, envelope, blockedResult = null) {
  switch (outcome && outcome.outcome) {
    case 'pending_approval':
      return {
        ...(blockedResult || {}),
        approval_id: outcome.approval_id,
        outcome: 'pending_approval',
      };
    case 'denied':
      return {
        external_action: true,
        blocked: true,
        executed: false,
        sent: false,
        decision: 'denied',
        outcome: 'denied',
        reason: 'An action policy denies this target.',
        action: envelope,
        approval_options: [],
      };
    case 'sent':
      return {
        ...(outcome.result || {}),
        external_action: true,
        executed: true,
        sent: true,
        outcome: 'sent',
        policy_rule_id: outcome.rule_id,
        ...(outcome.alreadyExecuted
          ? { already_executed: true, approval_id: outcome.approval ? outcome.approval.id : undefined }
          : {}),
      };
    case 'failed':
      return {
        // `dispatch` puts the reason at the top level; `approveEnvelope` records
        // it on the row (its `result.error`). Accept either.
        error: outcome.error || (outcome.result && outcome.result.error) || 'external action failed',
        external_action: true,
        executed: false,
        sent: false,
        outcome: 'failed',
      };
    default:
      return {
        error: `external action did not complete (${String(outcome && outcome.outcome)})`,
        external_action: true,
        executed: false,
        sent: false,
        outcome: (outcome && outcome.outcome) || 'failed',
      };
  }
}

// Extracted verbatim from chat.js's `chat`
// function body — this was the inline `executeChatTool(name, input,
// executionContext = {})` function declaration, invoked only from the two
// registry closures built inside the same `chat()` function
// (`createMemdaToolRegistry({ executeBuiltinTool, unknownToolHandler })`,
// still in chat.js). No statement was reordered and no local was renamed;
// every bare reference to one of the names below became `ctx.<name>` via
// an AST-based codemod (acorn, free-variable analysis — same technique as
// run-step.js's extraction).
//
// Threaded ctx surface (35 names, alphabetical):
//   ASSISTANT_SAFE_ALLOW_TOOLS, chatTools, checkPermission,
//   classifyAuthInteractiveError, codingActionRequested, ctmContextClient,
//   ctmOperationalContext, effectiveCwd, errorSink, execFileAsync,
//   executeLocalTool, formatCodingProgress, fsp, getCodingDefaultCwd,
//   getCodingOrchestrator, interactiveChatPermissions, isExternalActionTool,
//   mergeRuntimeToolContext, message, normalizeToolCall, onProgress, opts,
//   path, readApi, readBrain, recordContextSource, resolveProjectPath,
//   reviewExternalAction, reviewExternalActionGateway, routingMessage,
//   sanitizeQuery, sessionId, slackMcp, memdaCodingMode, writeBrain.
//
// All 35 are threaded as PLAIN VALUES — none are LIVE ACCESSORS. Unlike
// run-step.js's 17 live-accessor `let`s, every one of these free variables
// resolves to either a module-level `require()`/const/function declaration
// (e.g. `errorSink`, `fsp`, `path`, `checkPermission`,
// `classifyAuthInteractiveError`, `ctmContextClient`,
// `ctmOperationalContext`, `execFileAsync`, `executeLocalTool`,
// `normalizeToolCall`, `resolveProjectPath`, `reviewExternalActionGateway`,
// `sanitizeQuery`, `slackMcp`, `ASSISTANT_SAFE_ALLOW_TOOLS`,
// `isExternalActionTool`, `mergeRuntimeToolContext`, `readApi`,
// `readBrain`, `writeBrain`, `formatCodingProgress`,
// `getCodingOrchestrator`, `getCodingDefaultCwd`) or a `const` binding /
// function parameter declared once inside `chat()`'s body, above the
// original `executeChatTool` declaration, and never reassigned by bare
// identifier anywhere in `chat()` (`message`, `opts`, `effectiveCwd`,
// `routingMessage`, `codingActionRequested`, `memdaCodingMode`,
// `interactiveChatPermissions`, `sessionId`,
// `chatTools`, `onProgress`, `reviewExternalAction`). A codemod-driven
// free-variable scan of `executeChatTool`'s body (35 names) plus a
// whole-function-body grep for bare `<name> =` assignment confirmed zero
// mutations — MUTATED_COUNT 0 — so a snapshot ctx value is behaviorally
// identical to a live accessor here; there is no unmoved sibling closure
// (the run-step.js aliasing hazard) that mutates any of these same bindings
// by reference after this function was declared.
// A memory-reading tool's result is part of the
// turn's provenance — identity only, never the item body. `ctx.recordContextSource`
// is the same recorder the prompt builder's entries were seeded into (see
// prepare-run.js), so both halves share one dedupe list and one 20-entry cap.
// Test fixtures that drive this phase with a minimal ctx simply have no
// recorder and record nothing.
function noteToolSources(ctx, { type, tool, ids = [], label = null }) {
  if (typeof ctx.recordContextSource !== 'function') return;
  for (const id of ids) {
    if (id == null || id === '') continue;
    ctx.recordContextSource(type, id, label, `tool:${tool}`);
  }
}

async function executeChatToolPhase(ctx, name, input, executionContext = {}) {
    const normalizedCall = ctx.normalizeToolCall({ name, input });
    name = normalizedCall.name;
    input = normalizedCall.input;

    if (name === 'start_coding' && ctx.memdaCodingMode && !ctx.codingActionRequested) {
      return {
        ok: false,
        error: 'start_coding blocked: conversational/read-only follow-up. Answer the current request directly; do not start a new coding task.',
      };
    }

    const gatewayReview = ctx.reviewExternalActionGateway({
      toolName: name,
      input,
      userMessage: ctx.routingMessage || ctx.message,
      availableTools: ctx.chatTools.map((tool) => tool.name),
    });
    if (!gatewayReview.admitted) {
      return gatewayReview.result;
    }

    // Eval hook: allow test harness to intercept tool calls with mock results
    if (typeof ctx.opts.toolInterceptor === 'function') {
      const intercepted = await ctx.opts.toolInterceptor(name, input, executionContext);
      if (intercepted !== undefined) return intercepted;
    }

    if (ctx.effectiveCwd && input && typeof input === 'object') {
      if (name === 'run_shell' && !input.cwd) {
        input = { ...input, cwd: ctx.effectiveCwd };
      } else if (name === 'search_files') {
        input = { ...input, directory: input.directory || ctx.effectiveCwd, projectRoot: input.projectRoot || ctx.effectiveCwd };
      } else if (name === 'glob') {
        input = { ...input, directory: input.directory || ctx.effectiveCwd, projectRoot: input.projectRoot || ctx.effectiveCwd };
      } else if (name === 'grep_files') {
        input = { ...input, directory: input.directory || ctx.effectiveCwd, projectRoot: input.projectRoot || ctx.effectiveCwd };
      } else if ((name === 'read_file' || name === 'write_file' || name === 'edit_file') && !input.projectRoot) {
        input = { ...input, projectRoot: ctx.effectiveCwd };
      } else if (name === 'start_static_server') {
        input = { ...input, directory: input.directory || ctx.effectiveCwd, projectRoot: input.projectRoot || ctx.effectiveCwd };
      } else if (name === 'list_directory') {
        input = { ...input, directory: input.directory || ctx.effectiveCwd, projectRoot: input.projectRoot || ctx.effectiveCwd };
      }
    }

    const externalActionReview = ctx.reviewExternalAction({
      toolName: name,
      input,
      userMessage: ctx.routingMessage || ctx.message,
      approvals: ctx.opts.externalActionApprovals,
    });
    if (!externalActionReview.admitted) {
      // A draft request (`stage_preview`) keeps the existing blocked result —
      // there is no policy question and nothing to record. Anything else is a real
      // dispatch request, so it goes through the one door.
      if (externalActionReview.result.decision === 'stage_preview') {
        return externalActionReview.result;
      }
      const outcome = await dispatchExternalAction(externalActionReview.envelope, {
        origin: 'chat:' + ctx.sessionId,
        senders: ctx.opts.externalActionSenders,
      });
      return toolResultForExternalActionOutcome(outcome, externalActionReview.envelope, externalActionReview.result);
    }
    if (externalActionReview.envelope && ctx.isExternalActionTool(name)) {
      // A current-turn approval is the owner's explicit "yes" for this exact
      // payload — the same durable, policy-checked path a card click takes.
      const outcome = await approveEnvelope(externalActionReview.envelope, {
        origin: 'chat:' + ctx.sessionId,
        senders: ctx.opts.externalActionSenders,
      });
      return toolResultForExternalActionOutcome(outcome, externalActionReview.envelope, null);
    }

    // The default path is gated in StreamProcessor by PermissionService — the one
    // permission authority. The unified-permissions kill switch that used
    // to keep a second, fail-closed decision here is deleted; with the flag
    // gone (no env flags) that branch was unreachable, so it is gone too
    // rather than left as dead plumbing. `ASSISTANT_SAFE_ALLOW_TOOLS` /
    // `checkPermission` are still threaded through ctx for the callers that keep
    // using the CTM-local resolver directly (tools/permission-checker.js).

    if (name === 'think') {
      // Internal reasoning tool — just acknowledge it. The reasoning is in the tool call itself
      // which becomes part of the conversation context for Claude's next response.
      console.log('[chat] Think tool used:', (input.reasoning || '').slice(0, 200));
      return { acknowledged: true };
    }
    if (name === 'list_skills' || name === 'load_skill' || name === 'read_skill_file') {
      const { createCodingSkillRunner } = require('../../coding/capability-broker');
      const runner = createCodingSkillRunner({
        projectRoot: ctx.effectiveCwd || ctx.opts.cwd || process.cwd(),
        brain: {
          listSkills: (options) => ctx.readBrain('listSkillsMeta', [options]),
          getSkillByName: (skillName) => ctx.readBrain('getSkillByName', [skillName]),
        },
      });
      if (name === 'list_skills') {
        const query = String(input.query || '').toLowerCase().trim();
        const limit = Math.max(1, Math.min(100, Number(input.limit) || 40));
        let skills = await runner.listSkills();
        if (query) {
          skills = skills.filter((skill) => (
            String(skill.name || '').toLowerCase().includes(query)
            || String(skill.description || '').toLowerCase().includes(query)
          ));
        }
        return { skills: skills.slice(0, limit), count: Math.min(skills.length, limit), total: skills.length };
      }
      if (name === 'load_skill') {
        return runner.loadSkill(input.name, input);
      }
      return runner.readSkillFile(input.name, input.path, input);
    }
    if (name === 'run_skill') {
      // Check bundled/user skills first (script-based), then DB skills (agent-based)
      const { findSkill } = require('../../skills/skill-loader');
      const bundledSkill = findSkill(input.skill_name);
      if (bundledSkill && bundledSkill.execution === 'script') {
        try {
          const { runScriptSkillByName } = require('../../skills/script-skill-runner');
          const fakeTaskId = `chat-${Date.now()}`;
          const result = await runScriptSkillByName(input.skill_name, { id: fakeTaskId, skill: input.skill_name, title: bundledSkill.name }, {
            skill: bundledSkill,
            log: line => console.error(`[skill:${fakeTaskId}] ${line}`),
          });
          return { success: true, output: result.slice(0, 5000) };
        } catch (err) {
          return { error: err.message };
        }
      }
      const skill = bundledSkill || await ctx.readBrain('getSkillByName', [input.skill_name]);
      if (!skill) return { error: `Skill "${input.skill_name}" not found` };
      try {
        const { runSkill } = require('../../skills/skill-executor');
        const result = await runSkill(skill);
        return { success: true, memories_created: result.memoriesCreated, tool_calls: result.toolCalls, duration_ms: result.duration };
      } catch (err) {
        return { error: err.message };
      }
    }
    if (name === 'ctm_context') {
      const query = String(input.query || ctx.routingMessage || ctx.message || '').trim();
      return ctx.ctmOperationalContext.lookupCtmOperationalContext({
        query,
        limit: input.limit || 5,
        force: input.force !== false,
      }, {
        timeoutMs: input.timeout_ms || 6000,
        cooldownMs: input.cooldown_ms || 0,
      });
    }
    if (name === 'ctm_remote_access_status') {
      const status = await ctx.ctmContextClient.getRemoteAccessStatus({}, {
        timeoutMs: input.timeout_ms || 6000,
        cooldownMs: input.cooldown_ms || 0,
      });
      return {
        ok: !status.reason,
        source: status.source || 'ctm-api',
        reason: status.reason || '',
        api_transport: status.api_transport || null,
        remote_access: status.reason ? null : ctx.ctmOperationalContext.summarizeRemoteAccess(status),
      };
    }
    if (name === 'ctm_session_search') {
      const sessions = await ctx.ctmContextClient.searchSessions({
        query: input.query,
        limit: input.limit || 5,
      }, {
        timeoutMs: input.timeout_ms || 6000,
        cooldownMs: input.cooldown_ms || 0,
      });
      // A session search is provenance for the turn.
      noteToolSources(ctx, {
        type: 'session',
        tool: name,
        ids: (Array.isArray(sessions?.sessions) ? sessions.sessions : (Array.isArray(sessions?.results) ? sessions.results : []))
          .map((s) => s && (s.id || s.session_id || s.sessionId))
          .filter(Boolean),
        label: `session search: "${String(input.query || '').slice(0, 80)}"`,
      });
      return sessions;
    }
    if (name === 'search_memories') {
      const sanitizedInput = { ...input, query: ctx.sanitizeQuery(input.query) || input.query };
      const result = await ctx.readApi('chatSearchMemories', sanitizedInput, { heavy: true, timeoutMs: 20_000 });
      if (result.ids?.length) {
        await ctx.writeBrain('touchMemories', [result.ids]).catch((error) => ctx.errorSink.report('chat', 'touch-memories', error, { count: result.ids.length }));
      }
      const { ids, ...projected } = result;
      // The memory ids are dropped from the MODEL payload above but are
      // exactly what the turn's provenance needs. Identity only, capped and
      // de-duplicated by the shared recorder.
      noteToolSources(ctx, {
        type: 'memory',
        tool: name,
        ids,
        label: `memory search: "${String(sanitizedInput.query || '').slice(0, 80)}"`,
      });
      return projected;
    }
    if (name === 'lookup_person') {
      const people = await ctx.readBrain('listPeople', [{}]);
      const person = people.find(p => p.name && p.name.toLowerCase().includes(input.name.toLowerCase()));
      if (!person) return { error: `Person "${input.name}" not found` };
      let persona = null;
      try { persona = await ctx.readBrain('getPersonaForPerson', [person.id]); } catch { /* expected: getPersonaForPerson read — the persona table is absent until persona synthesis has run; the tool result still returns the person with persona:null */ }
      noteToolSources(ctx, { type: 'entity', tool: name, ids: [person.id], label: `person: ${String(person.name || '').slice(0, 80)}` });
      return { ...person, persona };
    }
    if (name === 'remember_fact') {
      const result = await ctx.writeBrain('insertKnowledge', [{ category: input.category, subject: input.subject, predicate: input.predicate, object: input.object, confidence: 0.95, source_memory_ids: '[]' }]);
      // Link to entities (rule-based, no API cost)
      try {
        // Names resolve read-side (cached resolver); the single writer only commits the decisions.
        const plans = (await ctx.readApi('planEntityLinks', { id: result.id, subject: input.subject, object: input.object }, { heavy: true, timeoutMs: 20_000 }))
          .filter((plan) => plan.subject || plan.object);
        if (plans.length) await ctx.writeBrain('commitEntityLinks', [plans]);
      } catch (error) { ctx.errorSink.report('chat', 'link-knowledge-entities', error, { knowledge_id: result.id }); }
      return { stored: true };
    }
    if (name === 'mcp_call') {
      try {
        // Route Slack MCP calls through the authenticated slack-mcp.js client
        const serverLower = (input.server || '').toLowerCase();
        // Block model from sending Slack messages directly — replies are handled by the caller
        if ((serverLower === 'slack' || serverLower.includes('slack')) &&
            input.tool === 'slack_send_message' &&
            (ctx.sessionId.startsWith('slack-reply-') || ctx.sessionId.startsWith('task-'))) {
          return { blocked: true, message: 'Message sending is handled automatically. Just provide your answer as text.' };
        }
        if (serverLower === 'slack' || serverLower.includes('slack')) {
          const result = await ctx.slackMcp.callSlackMcp(input.tool, input.arguments || {});
          if (result && result.content) {
            const texts = result.content.filter(c => c.type === 'text').map(c => c.text);
            return texts.join('\n').slice(0, 10000);
          }
          return result;
        }
        const { callMcpTool } = require('../../skills/mcp-client');
        const result = await callMcpTool(input.server, input.tool, input.arguments || {});
        if (result && result.content) {
          const texts = result.content.filter(c => c.type === 'text').map(c => c.text);
          return texts.join('\n').slice(0, 10000);
        }
        return result;
      } catch (err) {
        const msg = err.message || '';
        if (msg.includes('401') || msg.includes('Unauthorized') || msg.includes('auth')) {
          return {
            error: `Authentication failed for ${input.server}. This MCP server requires OAuth tokens that are managed by Claude Code. Ask the user to authenticate ${input.server} through Claude Code first, then try again.`,
            auth_required: true,
            server: input.server,
          };
        }
        return { error: msg };
      }
    }
    if (name === 'list_mcp_tools') {
      try {
        const { listAllTools } = require('../../skills/mcp-client');
        const tools = await listAllTools();
        return tools.map(t => ({ server: t.server, name: t.name, description: (t.description || '').slice(0, 150) }));
      } catch (err) {
        return { error: err.message };
      }
    }
    if (name === 'pull_slack') {
      try {
        const { pullNewSlackMessages, pullAllSlackMessages } = require('../../skills/slack-pull-live');
        const logs = [];
        const progressCb = (msg) => { logs.push(msg); ctx.onProgress({ type: 'tool_call', tool: 'pull_slack', summary: msg }); };
        const pullFn = input.mode === 'full' ? pullAllSlackMessages : pullNewSlackMessages;
        const result = await pullFn({ onProgress: progressCb });
        return { ...result, logs };
      } catch (err) {
        return { error: err.message };
      }
    }
    if (name === 'slack_connect') {
      try {
        console.log('[chat] Starting Slack OAuth flow...');
        ctx.onProgress({ type: 'tool_call', tool: 'slack_connect', summary: 'Opening browser for Slack login...' });
        const token = await ctx.slackMcp.authenticate();
        return { connected: true, message: 'Slack connected! I can now search and read your Slack messages.' };
      } catch (err) {
        return { error: 'Slack auth failed: ' + err.message + '. Please try again.' };
      }
    }
    // Block direct slack_send_message in Slack reply sessions — replies are sent by the caller
    if (name === 'slack_send_message' &&
        (ctx.sessionId.startsWith('slack-reply-') || ctx.sessionId.startsWith('task-'))) {
      return { blocked: true, message: 'Message sending is handled automatically. Just provide your answer as text.' };
    }
    if (name === 'imessage_search') {
      const { searchIMessages } = require('../../lib/imessage-read');
      return searchIMessages(input);
    }
    if (name === 'imessage_read_chat') {
      const { readIMessageChat } = require('../../lib/imessage-read');
      return readIMessageChat(input);
    }
    if (name === 'slack_search' || name === 'slack_read_channel' || name === 'slack_send_message') {
      // Auto-auth: if not authenticated, trigger OAuth flow automatically —
      // but ONLY in an interactive context. `interactiveChatPermissions`
      // (derived from opts.headless + channel above) is the seam chat.js
      // already uses to tell interactive CTM sessions apart from headless
      // runs; a headless run has no human to complete the browser consent,
      // so opening one here would just stall.
      if (!(await ctx.slackMcp.isAuthenticated())) {
        if (!ctx.interactiveChatPermissions) {
          const classification = ctx.classifyAuthInteractiveError('slack_connect', { authRequired: true });
          return { error: classification.instructiveMessage };
        }
        try {
          console.log('[chat] Slack not authenticated — triggering auto-auth...');
          ctx.onProgress({ type: 'tool_call', tool: 'slack_connect', summary: 'Slack not connected — opening browser for login...' });
          await ctx.slackMcp.authenticate();
          ctx.onProgress({ type: 'tool_done', tool: 'slack_connect', summary: 'Slack connected!' });
        } catch (authErr) {
          return { error: 'Slack not connected. Auth failed: ' + authErr.message };
        }
      }
      try {
        let toolName, toolArgs;
        if (name === 'slack_search') {
          toolName = 'slack_search_public_and_private';
          toolArgs = { query: input.query };
        } else if (name === 'slack_read_channel') {
          toolName = 'slack_read_channel';
          toolArgs = { channel_name: input.channel_name, limit: input.limit || 20 };
        } else {
          toolName = 'slack_send_message';
          toolArgs = { channel_name: input.channel_name, message: input.message };
        }
        if (name === 'slack_send_message') {
          const { sendSlackMessageWithVerification } = require('../../lib/slack-delivery-verification');
          return sendSlackMessageWithVerification(toolArgs, {
            callSlackMcp: ctx.slackMcp.callSlackMcp.bind(ctx.slackMcp),
          });
        }
        const result = await ctx.slackMcp.callSlackMcp(toolName, toolArgs);
        const texts = (result?.content || []).filter(c => c.type === 'text').map(c => c.text);
        const combined = texts.join('\n').slice(0, 10000);
        return name === 'slack_search' ? { results: combined } : { messages: combined };
      } catch (err) {
        // Auth failures surface as-is; the token is never deleted here.
        return { error: err.message };
      }
    }
    if (name === 'create_job') {
      // `tasks` is gone (migration 97) — scheduled work is
      // a job row, written through the SAME owner-write op POST /api/memda/jobs
      // uses (`createJob`, already in BRAIN_CALL_WHITELIST).
      const spec = { name: input.name, action_kind: 'prompt', prompt: input.prompt, source: 'user' };
      const schedule = typeof input.schedule === 'string' ? input.schedule.trim() : '';
      if (schedule) {
        // The trigger grammar is the route's: a schedule string is an interval or a
        // calendar expression, and an unparseable one gets the store's own refusal.
        const { normalizeSkillSchedule } = require('../../skills/skill-schedule');
        const parsed = normalizeSkillSchedule({ schedule });
        if (parsed.kind === 'invalid') {
          return { created: false, error: `invalid_job: trigger_spec is not a valid schedule: ${parsed.reason}` };
        }
        spec.trigger_kind = parsed.kind === 'calendar' ? 'calendar' : 'interval';
        spec.trigger_spec = schedule;
      } else {
        spec.trigger_kind = 'once';
        spec.trigger_spec = input.due_at ? String(input.due_at) : new Date().toISOString();
      }
      try {
        const job = await ctx.writeBrain('createJob', [spec]);
        return {
          created: true,
          id: job.id,
          name: job.name,
          enabled: !!job.enabled,
          trigger: `${job.trigger_kind}:${job.trigger_spec}`,
          next_run_at: job.next_run_at_ms == null ? null : new Date(job.next_run_at_ms).toISOString(),
        };
      } catch (error) {
        // A refused spec (bad due_at, empty name) is the store's own invalid_job.
        return { created: false, error: `${(error && error.code) || 'invalid_job'}: ${(error && error.message) || String(error)}` };
      }
    }
    if (name === 'start_coding') {
      // No intent-classifier pre-screen: if the model chose to start a coding task, run
      // it. A read-only/conversational request is now cheap inside the coding agent
      // (it answers directly with no edits), so there is nothing to guard against here.
      // Inline execution with progress streaming — the only mode.
      // The legacy `stream: false` background-task branch is
      // gone with the `tasks` table (migration 97); scheduled coding work goes through
      // create_job instead.
      // Inline execution: run coding task and stream progress
      const orchestrator = ctx.getCodingOrchestrator();
      const progressLog = [];

      const codingProgress = (evt) => {
        progressLog.push(ctx.formatCodingProgress(evt));
      };

      try {
        const cwd = input.cwd || await ctx.getCodingDefaultCwd();
        const codingBrain = {
          insertAgentRunnerEvaluation: (value) => ctx.writeBrain('insertAgentRunnerEvaluation', [value]),
          insertModelEvaluation: (value) => ctx.writeBrain('insertModelEvaluation', [value]),
          insertShadowResult: (value) => ctx.writeBrain('insertShadowResult', [value]),
        };
        const planData = await orchestrator.plan(input.request, cwd, {
          brain: codingBrain,
          onProgress: codingProgress,
          delivery: input.delivery || 'commit',
        });

        const executeResult = await orchestrator.execute(planData, {
          cwd,
          onProgress: codingProgress,
        });

        const report = await orchestrator.complete(input.request, planData, executeResult, {
          cwd,
          brain: codingBrain,
          onProgress: codingProgress,
        });

        return {
          success: report.success,
          branch: report.branch,
          commit: report.commit,
          concerns: report.concerns,
          summary: report.summary,
          progress: progressLog.join('\n'),
        };
      } catch (err) {
        // Classify provider/LLM failures so a coding task that couldn't reach the model
        // reports a clear message ("AI provider network error: …could not reach the
        // provider endpoint…") instead of a raw "fetch failed".
        let friendly = (err && err.message) || 'Coding task failed';
        try {
          const { decorateProviderError } = require('../../llm/provider-error');
          const pe = decorateProviderError(err, { model: (input && input.model) || undefined }).providerError;
          if (pe && pe.userMessage) friendly = pe.userMessage;
        } catch { /* expected: decorateProviderError classification of a coding-task failure — throws on non-Error shapes; the raw err.message is still returned as the tool's error */ }
        return {
          success: false,
          error: friendly,
          progress: progressLog.join('\n'),
        };
      }
    }
    if (name === 'list_jobs') {
      // The jobs-store read the Jobs view itself uses.
      const jobs = await ctx.readBrain('listJobs', [{ includeDisabled: true }]);
      const rows = (jobs || []).filter((j) => input.enabled == null || !!j.enabled === !!input.enabled);
      return {
        count: rows.length,
        jobs: rows.slice(0, 20).map((j) => ({
          id: j.id,
          name: j.name,
          enabled: !!j.enabled,
          trigger: `${j.trigger_kind}:${j.trigger_spec}`,
          next_run_at: j.next_run_at_ms == null ? null : new Date(j.next_run_at_ms).toISOString(),
          last_status: j.last_run ? j.last_run.status : null,
        })),
      };
    }
    if (name === 'read_project_file') {
      try {
        const filePath = ctx.resolveProjectPath(
          ctx.path.resolve(input.project_path, input.file_path),
          input.project_path
        );
        const content = await ctx.fsp.readFile(filePath, 'utf8');
        const lines = content.split('\n');
        const start = Math.max(1, input.start_line || 1);
        const end = Math.min(lines.length, input.end_line || lines.length);
        const numbered = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`);
        return { file: input.file_path, lines: numbered.join('\n'), totalLines: lines.length, range: `${start}-${end}` };
      } catch (err) {
        return { error: err.code === 'ENOENT' ? `File not found: ${input.file_path}` : err.message };
      }
    }
    if (name === 'search_project') {
      try {
        const args = ['-rn', '-m', '50'];
        if (input.file_glob) args.push('--include=' + input.file_glob);
        args.push('--', input.query, input.project_path);
        const { stdout } = await ctx.execFileAsync('grep', args, { encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 10000 });
        const result = stdout.trim();
        const lines = result.split('\n').slice(0, 50);
        const prefix = input.project_path.endsWith('/') ? input.project_path : input.project_path + '/';
        const cleaned = lines.map(l => l.startsWith(prefix) ? l.slice(prefix.length) : l);
        return { matches: cleaned.length, results: cleaned.join('\n') };
      } catch (err) {
        if (err.status === 1) return { matches: 0, results: 'No matches found' };
        return { error: err.message?.slice(0, 200) || 'Search failed' };
      }
    }
    // Try local tools (shell, files, macOS automation, calendar, etc.)
    try {
      const localResult = await ctx.executeLocalTool(name, input, executionContext);
      if (localResult !== null) return localResult;
    } catch (err) {
      return { error: err.message };
    }
    return { error: 'Unknown tool' };
  }

module.exports = { executeChatToolPhase };
