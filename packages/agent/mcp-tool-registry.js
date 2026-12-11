'use strict';

const MESSAGE_ARRAY = { type: 'array', items: { type: 'object', additionalProperties: true } };
// The shared coverage envelope every linked-source read reports. Reused, not
// re-declared, so the tool surface and lib/linked-coverage.js can never drift. It adds
// the `coverage_notice` string to every strict success schema (these six declare
// `additionalProperties: false`, so an undeclared in-result notice would be rejected).
const { COVERAGE_SCHEMA, COVERAGE_NOTICE_SCHEMA } = require('./lib/linked-coverage');
const D7_ERROR_SCHEMA = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: {
        // The search-specific codes join the error union for every Slack read —
        // `needs_scope` (missing_scope, detail names the scope), `org_token_needs_team`
        // (missing_argument / team_access_not_granted on an org token), `search_unavailable`
        // (feature_not_enabled / not_allowed). Existing codes keep their meaning.
        code: { type: 'string', enum: ['token_expired', 'needs_user_token', 'not_connected', 'slack_api', 'needs_scope', 'org_token_needs_team', 'search_unavailable'] },
        detail: { type: 'string' },
      },
      required: ['code', 'detail'],
      additionalProperties: false,
    },
  },
  required: ['error'],
  additionalProperties: false,
};

function slackReadOutput(successSchema) {
  return { oneOf: [successSchema, D7_ERROR_SCHEMA] };
}

const SLACK_READ_TOOLS = Object.freeze([
  {
    name: 'memda_slack_read_permalink',
    description: 'Read a Slack message from a permalink with its thread and the surrounding channel messages; coverage.gaps lists what was not read and the call that reads it.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Slack message permalink' },
        before: { type: 'number', description: 'Messages before the anchor (default 5, max 50)' },
        after: { type: 'number', description: 'Messages after the anchor (default 20, max 100)' },
        before_ts: { type: 'string', description: 'Continuation from coverage.gaps[].next: read before/after this ts instead of the anchor' },
        after_ts: { type: 'string', description: 'Continuation from coverage.gaps[].next: read before/after this ts instead of the anchor' },
      },
      required: ['url'],
    },
    outputSchema: slackReadOutput({
      type: 'object',
      properties: {
        channel: { type: 'string' },
        ts: { type: 'string' },
        messages: MESSAGE_ARRAY,
        threadTs: { type: 'string' },
        before: MESSAGE_ARRAY,
        after: MESSAGE_ARRAY,
        thread: MESSAGE_ARRAY,
        coverage: COVERAGE_SCHEMA,
        coverage_notice: COVERAGE_NOTICE_SCHEMA,
      },
      required: ['channel', 'ts', 'messages', 'coverage'],
      additionalProperties: false,
    }),
  },
  {
    name: 'memda_slack_read_thread',
    description: 'Read a live Slack thread by channel id and root timestamp.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Slack channel id' },
        ts: { type: 'string', description: 'Root message timestamp' },
        limit: { type: 'number', description: 'Maximum messages (default 50)' },
      },
      required: ['channel', 'ts'],
    },
    outputSchema: slackReadOutput({
      type: 'object',
      properties: {
        channel: { type: 'string' },
        ts: { type: 'string' },
        messages: MESSAGE_ARRAY,
        coverage: COVERAGE_SCHEMA,
        coverage_notice: COVERAGE_NOTICE_SCHEMA,
      },
      required: ['channel', 'ts', 'messages', 'coverage'],
      additionalProperties: false,
    }),
  },
  {
    name: 'memda_slack_search',
    description: 'Search Slack messages (relevance-ranked; for a known message use memda_slack_read_permalink). coverage.gaps says when more results exist.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Slack search query' },
        count: { type: 'number', description: 'Maximum matches (default 20)' },
        cursor: { type: 'string', description: 'Continuation from coverage.gaps[].next' },
      },
      required: ['query'],
    },
    outputSchema: slackReadOutput({
      type: 'object',
      properties: {
        query: { type: 'string' },
        messages: MESSAGE_ARRAY,
        coverage: COVERAGE_SCHEMA,
        coverage_notice: COVERAGE_NOTICE_SCHEMA,
      },
      required: ['query', 'messages', 'coverage'],
      additionalProperties: false,
    }),
  },
]);

function slackReadToolsEnabled(env = process.env) {
  return env.MEMDA_MCP_SLACK_READ !== '0';
}

function getSlackReadToolNames(env = process.env) {
  return slackReadToolsEnabled(env) ? SLACK_READ_TOOLS.map((tool) => tool.name) : [];
}

// iMessage read tools.
// These read the brain mirror ONLY -- never lib/imessage/chat-db-reader.js or
// better-sqlite3 directly. Local data only -> openWorldHint: false (unlike the
// Slack tools above, which reach a live remote API). Both sets take their hints
// from mcp-contract.js's TOOL_ANNOTATIONS via `annotationsFor`.
const IMESSAGE_ERROR_SCHEMA = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: {
        code: { type: 'string', enum: ['not_ingested', 'not_available', 'bad_argument'] },
        detail: { type: 'string' },
      },
      required: ['code', 'detail'],
      additionalProperties: false,
    },
  },
  required: ['error'],
  additionalProperties: false,
};

function imessageReadOutput(successSchema) {
  return { oneOf: [successSchema, IMESSAGE_ERROR_SCHEMA] };
}

const IMESSAGE_MESSAGE = {
  type: 'object',
  properties: {
    guid: { type: 'string' },
    chat: { type: 'string' },
    chat_guid: { type: ['string', 'null'] },
    sender: { type: 'string' },
    is_from_me: { type: 'boolean' },
    service: { type: ['string', 'null'] },
    timestamp: { type: 'string' },
    text: { type: 'string' },
    reply_to_guid: { type: ['string', 'null'] },
    edited: { type: 'boolean' },
  },
  required: ['guid', 'chat', 'sender', 'is_from_me', 'timestamp', 'text'],
  additionalProperties: false,
};

const IMESSAGE_MESSAGE_ARRAY = { type: 'array', items: IMESSAGE_MESSAGE };

const IMESSAGE_READ_TOOLS = Object.freeze([
  {
    name: 'memda_imessage_search',
    description: 'Search the Memda brain mirror of ~/Library/Messages iMessage/SMS history (may be up to one ingest tick, ~60s, stale).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search text' },
        chat: { type: 'string', description: 'Chat label, chat_guid, or chat_identifier to restrict the search to' },
        participant: { type: 'string', description: 'Restrict to messages involving this handle' },
        since: { type: 'string', description: 'ISO timestamp lower bound' },
        until: { type: 'string', description: 'ISO timestamp upper bound' },
        limit: { type: 'number', description: 'Maximum messages (default 20, max 100)' },
      },
      required: ['query'],
    },
    outputSchema: imessageReadOutput({
      type: 'object',
      properties: {
        query: { type: 'string' },
        messages: IMESSAGE_MESSAGE_ARRAY,
        coverage: COVERAGE_SCHEMA,
        coverage_notice: COVERAGE_NOTICE_SCHEMA,
      },
      required: ['query', 'messages', 'coverage'],
      additionalProperties: false,
    }),
  },
  {
    name: 'memda_imessage_read_chat',
    description: 'Page through one chat\'s iMessage/SMS history from the Memda brain mirror of ~/Library/Messages (may be up to one ingest tick, ~60s, stale), oldest-first.',
    inputSchema: {
      type: 'object',
      properties: {
        chat: { type: 'string', description: 'Chat label, chat_guid, or chat_identifier' },
        since: { type: 'string', description: 'ISO timestamp lower bound' },
        until: { type: 'string', description: 'ISO timestamp upper bound' },
        limit: { type: 'number', description: 'Maximum messages per page (default 50, max 200)' },
        cursor: { type: 'string', description: 'Opaque pagination cursor from a previous page\'s next_cursor' },
      },
      required: ['chat'],
    },
    outputSchema: imessageReadOutput({
      type: 'object',
      properties: {
        chat: { type: 'string' },
        messages: IMESSAGE_MESSAGE_ARRAY,
        next_cursor: { type: ['string', 'null'] },
        coverage: COVERAGE_SCHEMA,
        coverage_notice: COVERAGE_NOTICE_SCHEMA,
      },
      required: ['chat', 'messages', 'next_cursor', 'coverage'],
      additionalProperties: false,
    }),
  },
  {
    name: 'memda_imessage_list_chats',
    description: 'List iMessage/SMS chats present in the Memda brain mirror of ~/Library/Messages (may be up to one ingest tick, ~60s, stale).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Case-insensitive substring filter on the chat label' },
        limit: { type: 'number', description: 'Maximum chats (default 50, max 200)' },
      },
    },
    outputSchema: imessageReadOutput({
      type: 'object',
      properties: {
        chats: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              chat: { type: 'string' },
              chat_guid: { type: ['string', 'null'] },
              is_group: { type: 'boolean' },
              participants: { type: 'array', items: { type: 'string' } },
              messages: { type: 'number' },
              last_at: { type: 'string' },
            },
            required: ['chat', 'is_group', 'participants', 'messages', 'last_at'],
            additionalProperties: false,
          },
        },
        coverage: COVERAGE_SCHEMA,
        coverage_notice: COVERAGE_NOTICE_SCHEMA,
      },
      required: ['chats', 'coverage'],
      additionalProperties: false,
    }),
  },
]);

function imessageReadToolsEnabled(env = process.env) {
  return env.MEMDA_MCP_IMESSAGE_READ !== '0';
}

function getIMessageReadToolNames(env = process.env) {
  return imessageReadToolsEnabled(env) ? IMESSAGE_READ_TOOLS.map((tool) => tool.name) : [];
}

// The MCP
// Gmail read tools. A Claude Code session reaches Memda ONLY through MCP, so the two names
// memda_live_capabilities advertises (gmail.readTools) are exactly these — callable by that caller.
// They reach a live remote Gmail API over the local Google account, so they are the read-only
// OPEN-WORLD shape (like the Slack readers and github read/search). The schemas live here (inline,
// like the Slack/iMessage readers); the handler is lazily required only inside executeTool
// (mcp-server/parts/02-build-degraded.js), so the contract's import graph does not grow.
const MAIL_MESSAGE = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    threadId: { type: ['string', 'null'] },
    from: { type: 'string' },
    subject: { type: 'string' },
    date: { type: 'string' },
    snippet: { type: 'string' },
  },
  required: ['id', 'from', 'subject', 'date', 'snippet'],
  additionalProperties: false,
};

// A permissive success/refusal union: `{ok:true, ...read}` on the mail path, and the one Gmail
// remedy `{ok:false, code, owner_step, fallback}` when no usable local account exists.
function mailOutput(successProperties, successRequired) {
  return {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      ...successProperties,
      code: { type: 'string' },
      owner_step: { type: 'string' },
      fallback: { type: 'object', additionalProperties: true },
    },
    required: ['ok', ...successRequired],
    additionalProperties: true,
  };
}

const MAIL_READ_TOOLS = Object.freeze([
  {
    name: 'memda_mail_search',
    description: 'Search the owner\'s Gmail over the configured Google account(s). When live Gmail is not available on this machine the result is the ONE owner step to turn it on (plus Memda\'s falling-behind email copy), never a silent empty result. If ok is false, tell the owner owner_step word for word as the one step; do not invent other setup steps or fall back to the gws CLI or hub_exec.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Gmail search query (matches the message body/subject per Gmail)' },
        max_results: { type: 'number', description: 'Maximum messages (default 10, max 25)' },
        account: { type: 'string', description: "Which account: 'personal' (gmail.com/googlemail.com), 'work' (any other domain), or an exact email address. Omit for every configured account." },
      },
      required: ['query'],
      additionalProperties: false,
    },
    outputSchema: mailOutput({
      account_kind: { type: ['string', 'null'] },
      messages: { type: 'array', items: MAIL_MESSAGE },
    }, ['messages']),
  },
  {
    name: 'memda_mail_read',
    description: 'Read one Gmail message by id over the configured Google account(s). When live Gmail is not available on this machine the result is the ONE owner step to turn it on, never a fake message. If ok is false, tell the owner owner_step word for word as the one step; do not invent other setup steps or fall back to the gws CLI or hub_exec.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The message id from memda_mail_search' },
        account: { type: 'string', description: "Which account: 'personal', 'work', or an exact email address. Omit to search every configured account." },
      },
      required: ['id'],
      additionalProperties: false,
    },
    outputSchema: mailOutput({
      account_kind: { type: ['string', 'null'] },
      message: { type: 'object', additionalProperties: true },
    }, ['message']),
  },
]);

function mailReadToolsEnabled(env = process.env) {
  return env.MEMDA_MCP_MAIL_READ !== '0';
}

function getMailReadToolNames(env = process.env) {
  return mailReadToolsEnabled(env) ? MAIL_READ_TOOLS.map((tool) => tool.name) : [];
}

// `pluginTools` are already-annotated registry-shaped tools a plugin exposed over MCP
// A name that collides with a core tool is skipped loudly --
// core tools always win, so a plugin can never shadow one.
function buildMcpToolRegistry({ baseTools = [], env = process.env, annotationsFor, pluginTools = [] } = {}) {
  const tools = [...baseTools];
  if (slackReadToolsEnabled(env)) {
    tools.push(...SLACK_READ_TOOLS.map((tool) => withReadMetadata(tool, annotationsFor)));
  }
  if (imessageReadToolsEnabled(env)) {
    tools.push(...IMESSAGE_READ_TOOLS.map((tool) => withReadMetadata(tool, annotationsFor)));
  }
  // Appended AFTER slack/iMessage so a resolver-less build still throws on the first appended
  // reader in its historical order (mcp-contract-annotations.test.js pins that exact message).
  if (mailReadToolsEnabled(env)) {
    tools.push(...MAIL_READ_TOOLS.map((tool) => withReadMetadata(tool, annotationsFor)));
  }
  const names = new Set(tools.map((tool) => tool.name));
  for (const tool of pluginTools) {
    if (names.has(tool.name)) {
      console.warn('[mcp] plugin tool name collides with core tool:', tool.name);
      continue;
    }
    names.add(tool.name);
    // Copy the registry fields only -- a plugin entry may carry extra bookkeeping (`_annotation`).
    tools.push({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations });
  }
  return deepFreeze(tools);
}

// `annotationsFor(name)` is the contract's TOOL_ANNOTATIONS resolver and
// throws for an unknown name, so a registry tool without an explicit entry fails at load.
function withReadMetadata(tool, annotationsFor) {
  if (typeof annotationsFor !== 'function') {
    throw new Error('mcp_tool_missing_annotation:' + tool.name);
  }
  return {
    ...tool,
    annotations: {
      title: tool.name.split('_').filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(' '),
      ...annotationsFor(tool.name),
    },
  };
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

module.exports = {
  SLACK_READ_TOOLS,
  IMESSAGE_READ_TOOLS,
  MAIL_READ_TOOLS,
  buildMcpToolRegistry,
  getSlackReadToolNames,
  getIMessageReadToolNames,
  getMailReadToolNames,
  slackReadToolsEnabled,
  imessageReadToolsEnabled,
  mailReadToolsEnabled,
};
