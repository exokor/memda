'use strict';

const COMMANDS = Object.freeze([
  Object.freeze({
    name: '/compact',
    description: 'Summarize older conversation turns and keep the recent working context.',
  }),
  Object.freeze({
    name: '/help',
    description: 'List coding-session commands.',
  }),
]);

function listCodingCommands() {
  return COMMANDS.map((command) => ({ ...command }));
}

function commandReply(text, { sessionId = '', command = '' } = {}) {
  return {
    success: true,
    output: String(text || ''),
    stderr: '',
    sessionId,
    exitCode: 0,
    usage: { input: 0, output: 0 },
    costUsd: 0,
    provider: '',
    model: '',
    runtimeMode: 'coding-command',
    finalAnswerDelivered: true,
    changedFiles: [],
    command,
  };
}

function parseCodingCommand(prompt) {
  const match = String(prompt || '').trim().match(/^\/([^\s]+)(?:\s+(.*))?$/s);
  if (!match) return null;
  return {
    name: `/${match[1].toLowerCase()}`,
    args: String(match[2] || '').trim(),
  };
}

function helpText() {
  return [
    'Coding-session commands:',
    ...COMMANDS.map((command) => `${command.name} — ${command.description}`),
  ].join('\n');
}

async function dispatchCodingCommand({ prompt, request = {}, onEvent = null } = {}) {
  const parsed = parseCodingCommand(prompt);
  if (!parsed) return { handled: false, command: null, result: null };
  const sessionId = String(
    request.runSessionId
    || request.run_session_id
    || request.session_id
    || request.chatSessionId
    || request.chat_session_id
    || request.agentSessionId
    || request.agent_session_id
    || ''
  );

  if (parsed.name === '/help') {
    return {
      handled: true,
      command: parsed.name,
      result: commandReply(helpText(), { sessionId, command: parsed.name }),
    };
  }

  if (parsed.name === '/compact') {
    const { runManualCodingCompaction } = require('../coding-orchestrator');
    const { createManualCompactionTranscript } = require('./transcript-writer');
    const cwd = request.cwd || request.context?.cwd || request.context?.projectPath || process.cwd();
    // HTTP callers (CTM) cannot pass a live transcript object in a JSON body, so
    // request.transcript is always undefined here — which made every CTM-driven
    // /compact fail COMPACTION_DURABILITY_REQUIRED. Build the same durable
    // per-session transcript the plain turn
    // path builds, so the compaction checkpoint lands in the session jsonl the
    // next turn's context rebuild reads.
    const transcript = request.transcript || createManualCompactionTranscript({
      opts: request,
      sid: sessionId,
      cwd,
      modelId: request.model || '',
      modelProvider: request.providerClient?.type || '',
      runtimeMode: { id: 'coding-command' },
    });
    const result = await runManualCodingCompaction({
      messages: request.contextMessages || request.context_messages || [],
      compactionService: request.compactionService,
      llm: request.providerClient || null,
      modelId: request.model || '',
      opts: request,
      sid: sessionId,
      cwd,
      transcript,
      emitProgress: onEvent,
      runtimeMode: { id: 'coding-command' },
      grounding: request.compactionGrounding || '',
    });
    return { handled: true, command: parsed.name, result };
  }

  const suggestion = parsed.name.startsWith('/comp') ? ' Did you mean /compact?' : '';
  return {
    handled: true,
    command: parsed.name,
    result: commandReply(
      `Unknown coding command "${parsed.name}".${suggestion} Use /help to see available commands.`,
      { sessionId, command: parsed.name },
    ),
  };
}

module.exports = {
  COMMANDS,
  listCodingCommands,
  parseCodingCommand,
  dispatchCodingCommand,
};
