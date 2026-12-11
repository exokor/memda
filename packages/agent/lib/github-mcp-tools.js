'use strict';

// The DECLARATIONS of the three read-only GitHub tools, for BOTH
// surfaces, plus the two thin adapters that reach the one behaviour module.
//
// WHY THEY LIVE HERE. mcp-contract.js and mcp-server.js are frozen files (packages/agent/lint/file-size-freeze.json)
// and tools/local-tools.js has no line headroom either, so each of them keeps ONE thin row per family
// and every declaration/line of behaviour lives in its own module — the same seam lib/agent-memory-tools.js
// and lib/landing-mcp-tools.js give their families.
//
// DEPENDENCIES ARE INJECTED, DELIBERATELY. This file is under packages/agent/lib, whose dependency-ladder
// layer may not reach into the rest of memda (lint/dependency-rules.json), so it requires NOTHING
// from memda: the composition roots hand it `{ githubTools, ctmContextClient }` — the behaviour
// factory (github/tools.js) and the CTM client whose getGithubSessionBinding() resolves the caller's
// session binding. There is no second credential path here: the factory is the only way to GitHub,
// and the caller identity is the transport's (never a model-supplied authorization).
//
// The three names, on both surfaces:
//   MCP   memda_github_accounts / memda_github_read / memda_github_search
//   chat  github_accounts       / github_read       / github_search
//
// Every schema is CLOSED (`additionalProperties: false`) and every input is bounded and typed. The
// only identity field the schemas expose is the INTERNAL, proxy-injected `parent_agent_session_id`;
// there is deliberately no host, root, credential, URL, command, method, body or login field, so a
// caller cannot smuggle an alternate endpoint or authorization through the tool surface.

// Mirrored from github/native.js (which re-validates, and owns every endpoint byte). Declared as
// literals here because lib/ may not require the rest of memda.
const RESOURCE_KINDS = Object.freeze(['repo', 'file', 'issue', 'pull_request', 'checks']);
const SEARCH_KINDS = Object.freeze(['repositories', 'issues', 'pull_requests', 'code']);

const TOOL_NAMES = Object.freeze(['memda_github_accounts', 'memda_github_read', 'memda_github_search']);
const LOCAL_TOOL_NAMES = Object.freeze(['github_accounts', 'github_read', 'github_search']);

const GITHUB_ONLY = 'GitHub.com only. Read-only. A failure tells you what happened; reconnecting an account is an explicit owner action in Settings — this never starts a login, never switches accounts and never copies a credential.';

// The one identity field that rides the tool surface: the stdio proxy injects the caller's own
// CODEX_THREAD_ID || CTM_SESSION_ID here and OVERWRITES/STRIPS anything a model supplied
// (llm/worker-mcp-routing.js GITHUB_CALLER_TOOLS). Bounded and control-character-free.
const PROXY_IDENTITY = Object.freeze({
  type: 'string',
  maxLength: 160,
  pattern: '^[^\\u0000-\\u001f\\u007f]*$',
  description: 'Internal: the trusted proxy injects the caller identity. Never set it yourself.',
});

const ACCOUNT_ID = Object.freeze({
  type: 'string',
  maxLength: 36,
  // A canonical, lower-case UUID — what the account store mints. The runtime validator enforces the
  // same shape, so a non-UUID selector is refused before it can name anything.
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
  description: 'Optional: choose one ALREADY-CONNECTED GitHub account on this machine (the opaque id memda_github_accounts reports). Omit to use the account this session is bound to. This is a selection among existing connections, never an authorization.',
});

const LIMIT = Object.freeze({
  type: 'integer',
  minimum: 1,
  maximum: 100,
  default: 20,
  description: 'Maximum items to request (default 20, clamped 1..100).',
});

const SPEC_SCHEMAS = Object.freeze({
  github_accounts: {
    type: 'object',
    properties: { parent_agent_session_id: PROXY_IDENTITY },
    additionalProperties: false,
  },
  github_read: {
    type: 'object',
    properties: {
      account_id: ACCOUNT_ID,
      resource: {
        type: 'string',
        enum: [...RESOURCE_KINDS],
        description: 'repo: repository metadata. file: a blob/contents entry (requires path, optional ref). issue / pull_request: one issue or PR (requires number). checks: the check runs of a commit ref (requires ref).',
      },
      owner: { type: 'string', maxLength: 100, description: 'GitHub owner (user or organization), github.com.' },
      repo: { type: 'string', maxLength: 100, description: 'Repository name, github.com.' },
      number: { type: 'integer', minimum: 1, description: 'Issue or pull-request number (resource=issue|pull_request only).' },
      path: { type: 'string', maxLength: 4096, description: 'Repository-relative file path (resource=file only). An absolute path or a ".." segment is refused.' },
      ref: { type: 'string', maxLength: 255, description: 'Git ref (branch, tag or sha). Optional for resource=file, required for resource=checks.' },
      limit: LIMIT,
      parent_agent_session_id: PROXY_IDENTITY,
    },
    required: ['resource', 'owner', 'repo'],
    additionalProperties: false,
  },
  github_search: {
    type: 'object',
    properties: {
      account_id: ACCOUNT_ID,
      kind: { type: 'string', enum: [...SEARCH_KINDS], description: 'repositories, issues, pull_requests or code.' },
      query: { type: 'string', maxLength: 4096, description: 'GitHub search query. Scope qualifiers (org:, repo:, user:) are passed through to GitHub.' },
      limit: LIMIT,
      parent_agent_session_id: PROXY_IDENTITY,
    },
    required: ['kind', 'query'],
    additionalProperties: false,
  },
});

const SPEC_DESCRIPTIONS = Object.freeze({
  github_accounts: `List the GitHub accounts connected on this machine: their public login, enablement and last OBSERVED API state, plus which account this session selects. Metadata only — it does not call the GitHub API and a connected account is not a claim that the API is reachable. ${GITHUB_ONLY}`,
  github_read: `Read ONE GitHub.com resource (repository, file, issue, pull request or commit check runs) with the connected account this session is bound to. ${GITHUB_ONLY}`,
  github_search: `Search GitHub.com repositories, issues, pull requests or code with the connected account this session is bound to. ${GITHUB_ONLY}`,
});

function _copy(value) {
  return JSON.parse(JSON.stringify(value));
}

// The MCP surface: { name: 'memda_github_*', description, inputSchema }.
const TOOLS = Object.freeze(Object.entries(SPEC_SCHEMAS).map(([key, schema]) => Object.freeze({
  name: `memda_${key}`,
  description: SPEC_DESCRIPTIONS[key],
  inputSchema: _copy(schema),
})));

// The chat surface: the SAME behaviour and the SAME bounded inputs under the local names
// (local-tools.js uses the Claude-API `input_schema` spelling).
//
// DIFFERENT BOUNDARY, DELIBERATELY. The chat lane has NO stdio proxy, so there is no injected
// identity field to declare: `parent_agent_session_id` is stripped from the local schema (a model
// cannot name its own caller identity here), and executeLocal additionally strips any identity key a
// caller may still send. The identity on this lane is ONLY the assistant's trusted ctx.
const LOCAL_TOOLS = Object.freeze(Object.entries(SPEC_SCHEMAS).map(([key, schema]) => Object.freeze({
  name: key,
  description: SPEC_DESCRIPTIONS[key],
  input_schema: _localSchema(schema),
})));

function _localSchema(schema) {
  const copy = _copy(schema);
  delete copy.properties.parent_agent_session_id;
  return copy;
}

// accounts is a LOCAL/closed-world metadata read; read and search reach the live GitHub API, so
// they are the read-only open-world shape (exactly like the three Slack readers). All four hints are
// explicit on all three tools — there is no read-only fallback anywhere.
const ANNOTATIONS = Object.freeze({
  memda_github_accounts: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  memda_github_read: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  memda_github_search: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
});

// The envelope this family reports: { ok:true, ownerMachineId, machineId, accountId, login, source,
// revision, ...operation facts, checkedAt } or { ok:false, error:{ code, message }, failure_class? }.
// Nothing here declares a raw environment, a filesystem path, a token or raw child output — and an
// extra key (a coverage notice, a future capability line) is admitted rather than rejected.
const OUTPUT_SCHEMAS = Object.freeze({
  memda_github_accounts: {
    type: 'object',
    additionalProperties: true,
    properties: {
      ok: { type: 'boolean' },
      ownerMachineId: { type: ['string', 'null'] },
      machineId: { type: ['string', 'null'] },
      accounts: { type: 'array', items: { type: 'object', additionalProperties: true } },
      selected: { type: ['object', 'null'], additionalProperties: true },
      selectionError: { type: ['string', 'null'] },
      checkedAt: { type: ['string', 'null'] },
    },
  },
  memda_github_read: {
    type: 'object',
    additionalProperties: true,
    properties: {
      ok: { type: 'boolean' },
      ownerMachineId: { type: ['string', 'null'] },
      machineId: { type: ['string', 'null'] },
      accountId: { type: ['string', 'null'] },
      login: { type: ['string', 'null'] },
      source: { type: ['string', 'null'] },
      revision: { type: ['integer', 'null'] },
      resource: { type: 'string', enum: [...RESOURCE_KINDS] },
      owner: { type: 'string' },
      repo: { type: 'string' },
      data: {},
      checkedAt: { type: ['string', 'null'] },
    },
  },
  memda_github_search: {
    type: 'object',
    additionalProperties: true,
    properties: {
      ok: { type: 'boolean' },
      ownerMachineId: { type: ['string', 'null'] },
      machineId: { type: ['string', 'null'] },
      accountId: { type: ['string', 'null'] },
      login: { type: ['string', 'null'] },
      source: { type: ['string', 'null'] },
      revision: { type: ['integer', 'null'] },
      kind: { type: 'string', enum: [...SEARCH_KINDS] },
      data: {},
      checkedAt: { type: ['string', 'null'] },
    },
  },
});

/**
 * The ONE dependency shape both composition roots inject:
 *   githubTools        the behaviour module (github/tools.js) — its createGithubTools() factory
 *   ctmContextClient   the CTM client whose getGithubSessionBinding() resolves the caller binding
 * Nothing else is needed, and neither collaborator is required by this file itself.
 */
function _serviceFor(deps) {
  if (!deps || !deps.githubTools || typeof deps.githubTools.createGithubTools !== 'function') {
    throw new Error('github tools: githubTools dependency is required');
  }
  if (!deps.ctmContextClient || typeof deps.ctmContextClient.getGithubSessionBinding !== 'function') {
    throw new Error('github tools: ctmContextClient.getGithubSessionBinding dependency is required');
  }
  const ctmContextClient = deps.ctmContextClient;
  return deps.githubTools.createGithubTools({
    getProvider: deps.getProvider,
    env: deps.env,
    getGithubSessionBinding: (args, options) => ctmContextClient.getGithubSessionBinding(args, options),
  });
}

// The MCP adapter: mcp-server.js's one dispatch row per family calls this.
async function execute(name, args = {}, context = {}, deps = null) {
  return _serviceFor(deps).execute(name, args || {}, context || {});
}

// The chat adapter: local-tools.js's one dispatch row per family calls this.
//
// This lane has no proxy, so the model's arguments are NOT an identity: every identity-shaped key is
// REMOVED here (a model-supplied `parent_agent_session_id` can never become a caller), and the only
// identity the service sees is the assistant's trusted `context.parentAgentSessionId` /
// `context.ctmSessionId`. `context.sessionId` is a Memda conversation id and is deliberately never
// read as an identity.
const LOCAL_IDENTITY_FIELDS = Object.freeze(['parent_agent_session_id', 'parentAgentSessionId', 'ctmSessionId', 'sessionId', 'session_id']);

async function executeLocal(name, args = {}, context = {}, deps = null) {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
  for (const field of LOCAL_IDENTITY_FIELDS) delete input[field];
  return _serviceFor(deps).execute(name, input, context || {});
}

module.exports = {
  TOOL_NAMES,
  LOCAL_TOOL_NAMES,
  TOOLS,
  LOCAL_TOOLS,
  ANNOTATIONS,
  OUTPUT_SCHEMAS,
  execute,
  executeLocal,
};
