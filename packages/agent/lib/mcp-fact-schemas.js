'use strict';

// The `memda_fact` tool definition and its
// output schema. `packages/agent/mcp-contract.js` is at its size freeze, so the defs live in this pure sibling
// module exactly as the memda_writing_* / memda_claim_state families live in lib/mcp-writing-schemas.js:
// the contract spreads FACT_TOOLS into BASE_MCP_TOOLS and registers FACT_OUTPUT_SCHEMA, and
// mcp-server.js dispatches the tool through memory/fact-tool.js.
//
// SHAPE-ONLY. Nothing here touches a database, a clock, the filesystem or a process flag, so a
// first-party consumer can require it without booting Memda. The tool is GENERIC: it names no subject
// kind and no aspect (the whole vocabulary arrives at run time from the registered resolvers through the
// tool's own `kinds` action), exactly as required of the store.

const ANY_OBJECT_SCHEMA = { type: 'object', additionalProperties: true };

const FACT_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    // The action the caller asked for, echoed back so a mixed-result reader is never in doubt.
    action: { type: 'string' },
    // The typed refusal (or the store's own reason code, returned unchanged).
    code: { type: 'string' },
    // A refusal that points at the open-ended-rule door carries the sentence naming it.
    hint: { type: 'string' },
    // `set` / `resolve`: the fact the call wrote (or replayed).
    id: { type: 'string' },
    revision: { type: 'integer' },
    lifecycle: { type: 'string' },
    changed: { type: 'boolean' },
    noop: { type: 'boolean' },
    fact: ANY_OBJECT_SCHEMA,
    // `list`: one object per stored fact (key, subject, aspect, state, origin, lifecycle, window,
    // guidance, and `observed` when an adapter is registered).
    facts: { type: 'array', items: ANY_OBJECT_SCHEMA },
    // `kinds`: the registered subject kinds, each with its aspects, states and delivery class — DATA
    // read from the registrations, never a hard-coded vocabulary.
    kinds: { type: 'array', items: ANY_OBJECT_SCHEMA },
  },
  required: ['ok'],
  additionalProperties: true,
};

const FACT_TOOLS = [
  {
    // The ONE door to the generic fact store — record, resolve or list how a subject is NOW, or
    // list the registered subject kinds. A stated fact is proved against the CALLING session's retained
    // owner prompts (memory/writing-rule-tool.js#findProvedPrompt), exactly as memda_writing_rule and
    // memda_claim_state prove a stated request; the caller's session id is never an argument
    // (lib/agent-memory-tools#callerSessionId).
    name: 'memda_fact',
    description: 'Record, resolve or list a running fact: how something is NOW, with an end. Examples: a machine or model route down, a branch frozen, a service in maintenance, the owner away, or a policy in force until a date. Use it when the owner tells you, or when you establish it yourself with evidence. An open-ended rule goes to memda_claim_state instead. Never write such state into CLAUDE.md, AGENTS.md or auto memory.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set', 'resolve', 'list', 'kinds'], description: "What to do: record/replay a fact ('set'), invalidate the active fact ('resolve'), list stored facts ('list'), or list the registered subject kinds, aspects and states ('kinds')" },
        // `set` / `resolve`
        subject: {
          type: 'object',
          additionalProperties: true,
          description: 'The subject the fact is about: { kind, name }. The kind is one the `kinds` action lists and the name is resolved by that kind\'s own resolver.',
          properties: {
            kind: { type: 'string', maxLength: 40 },
            name: { type: 'string', maxLength: 120 },
          },
        },
        aspect: { type: 'string', maxLength: 40, description: "The aspect of the subject this fact is about (validated against the kind's registration)" },
        state: { type: 'string', maxLength: 40, description: "The subject's state NOW (validated against the aspect's registered states)" },
        guidance: { type: 'string', maxLength: 200, description: 'A short directive that rides with the fact (e.g. "don\'t wait; try other solutions"); required for a policy in force' },
        expected_until: { type: 'string', format: 'date-time', description: 'When the fact stops being true (RFC 3339); required for a policy in force and for a frozen change window, and never beyond the 14 day cap' },
        origin: { type: 'string', enum: ['stated', 'reported'], description: "How the fact is known: 'stated' when the owner said it (proved against their own words in this session), 'reported' when you established it yourself (evidence required)" },
        owner_words: { type: 'string', maxLength: 2000, description: "For origin='stated': the owner's own words, exactly as they said them — the fact stays pending until those words appear in this session's retained prompts" },
        evidence: {
          type: 'array',
          maxItems: 4,
          description: "For origin='reported': where the fact was established (required then)",
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              kind: { type: 'string', enum: ['session_message', 'tool_result'] },
              ref: { type: 'string', maxLength: 200 },
            },
          },
        },
        reason: { type: 'string', maxLength: 200, description: "For action='resolve': why the fact no longer holds" },
      },
      required: ['action'],
    },
  },
];

module.exports = {
  FACT_OUTPUT_SCHEMA,
  FACT_TOOLS,
};
