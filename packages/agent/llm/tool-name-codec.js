'use strict';

const crypto = require('node:crypto');

const ANTHROPIC_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const ALIAS_PREFIX = 'memda_';
const ALIAS_DIGEST_LENGTH = 16;
const ALIAS_STEM_LENGTH = 128 - ALIAS_PREFIX.length - 1 - ALIAS_DIGEST_LENGTH;

function invariantError({ code, response = false, path = '' }) {
  const error = new Error(response
    ? 'Anthropic returned an undeclared tool name. No tool was executed.'
    : 'Memda refused to send an invalid Anthropic tool catalog.');
  error.code = 'MEMDA_PROVIDER_TOOL_NAME_INVARIANT';
  error.status = 400;
  error.providerError = {
    type: 'request_invariant',
    provider: 'anthropic',
    responseInvariant: response,
    providerCalled: response,
    toolExecutionAllowed: false,
    compactionAllowed: false,
    retryAllowed: false,
    userMessage: response
      ? 'Anthropic returned an undeclared tool call. No tool was executed.'
      : 'Memda stopped before sending an invalid Anthropic tool catalog.',
    requestValidation: {
      channel: 'request_invariant',
      provider: 'anthropic',
      code,
      path,
      providerCalled: response,
      toolExecutionAllowed: false,
      compactionAllowed: false,
      retryAllowed: false,
    },
  };
  return error;
}

function requireToolName(name, path) {
  if (typeof name !== 'string' || name.length === 0) {
    throw invariantError({ code: 'ANTHROPIC_TOOL_NAME_REQUIRED', path });
  }
  return name;
}

function aliasFor(name) {
  const digest = crypto.createHash('sha256').update(name, 'utf8').digest('hex').slice(0, ALIAS_DIGEST_LENGTH);
  const stem = name
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, ALIAS_STEM_LENGTH) || 'tool';
  return `${ALIAS_PREFIX}${stem}_${digest}`;
}

function collectNames(tools, messages) {
  const advertised = new Set();
  const orderedNames = [];
  const seen = new Set();

  for (let index = 0; index < tools.length; index += 1) {
    const name = requireToolName(tools[index]?.name, `tools[${index}].name`);
    if (advertised.has(name)) {
      throw invariantError({ code: 'ANTHROPIC_TOOL_NAME_DUPLICATE', path: `tools[${index}].name` });
    }
    advertised.add(name);
    if (!seen.has(name)) {
      orderedNames.push(name);
      seen.add(name);
    }
  }

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const content = messages[messageIndex]?.content;
    if (!Array.isArray(content)) continue;
    for (let blockIndex = 0; blockIndex < content.length; blockIndex += 1) {
      const block = content[blockIndex];
      if (block?.type !== 'tool_use') continue;
      const name = requireToolName(block.name, `messages[${messageIndex}].content[${blockIndex}].name`);
      if (!seen.has(name)) {
        orderedNames.push(name);
        seen.add(name);
      }
    }
  }

  return { advertised, orderedNames };
}

function createAnthropicToolNameCodec({ tools = [], messages = [] } = {}) {
  if (!Array.isArray(tools) || !Array.isArray(messages)) {
    throw invariantError({ code: 'ANTHROPIC_TOOL_NAME_INPUT_ARRAY_REQUIRED' });
  }
  const { advertised, orderedNames } = collectNames(tools, messages);
  const internalToWire = new Map();
  const wireToInternal = new Map();

  for (const name of orderedNames) {
    if (!ANTHROPIC_TOOL_NAME_PATTERN.test(name)) continue;
    internalToWire.set(name, name);
    wireToInternal.set(name, name);
  }
  for (const name of orderedNames) {
    if (ANTHROPIC_TOOL_NAME_PATTERN.test(name)) continue;
    const wireName = aliasFor(name);
    if (!ANTHROPIC_TOOL_NAME_PATTERN.test(wireName)) {
      throw invariantError({ code: 'ANTHROPIC_TOOL_ALIAS_INVALID' });
    }
    const existing = wireToInternal.get(wireName);
    if (existing && existing !== name) {
      throw invariantError({ code: 'ANTHROPIC_TOOL_NAME_COLLISION' });
    }
    internalToWire.set(name, wireName);
    wireToInternal.set(wireName, name);
  }

  function encodeName(name, path) {
    requireToolName(name, path);
    const wireName = internalToWire.get(name);
    if (!wireName) throw invariantError({ code: 'ANTHROPIC_TOOL_NAME_NOT_REGISTERED', path });
    return wireName;
  }

  function encodeTools(inputTools = []) {
    if (!Array.isArray(inputTools)) {
      throw invariantError({ code: 'ANTHROPIC_TOOL_NAME_INPUT_ARRAY_REQUIRED', path: 'tools' });
    }
    return inputTools.map((definition, index) => ({
      ...definition,
      name: encodeName(definition?.name, `tools[${index}].name`),
    }));
  }

  function encodeMessages(inputMessages = []) {
    if (!Array.isArray(inputMessages)) {
      throw invariantError({ code: 'ANTHROPIC_TOOL_NAME_INPUT_ARRAY_REQUIRED', path: 'messages' });
    }
    return inputMessages.map((message, messageIndex) => {
      if (!message || !Array.isArray(message.content)) return message && { ...message };
      return {
        ...message,
        content: message.content.map((block, blockIndex) => (
          block?.type === 'tool_use'
            ? {
              ...block,
              name: encodeName(block.name, `messages[${messageIndex}].content[${blockIndex}].name`),
            }
            : block && typeof block === 'object' ? { ...block } : block
        )),
      };
    });
  }

  function decodeResponseName(wireName) {
    if (typeof wireName !== 'string' || wireName.length === 0) {
      throw invariantError({ code: 'ANTHROPIC_RESPONSE_TOOL_NAME_REQUIRED', response: true });
    }
    const internalName = wireToInternal.get(wireName);
    if (!internalName || !advertised.has(internalName)) {
      throw invariantError({ code: 'ANTHROPIC_RESPONSE_TOOL_NAME_UNDECLARED', response: true });
    }
    return internalName;
  }

  function decodeResponseContent(content = []) {
    if (!Array.isArray(content)) {
      throw invariantError({ code: 'ANTHROPIC_RESPONSE_CONTENT_ARRAY_REQUIRED', response: true });
    }
    return content.map((block) => (
      block?.type === 'tool_use'
        ? { ...block, name: decodeResponseName(block.name) }
        : block && typeof block === 'object' ? { ...block } : block
    ));
  }

  const aliases = Object.freeze(orderedNames
    .filter((name) => internalToWire.get(name) !== name)
    .map((internalName) => Object.freeze({
      internalName,
      wireName: internalToWire.get(internalName),
      advertised: advertised.has(internalName),
    }))
    .sort((left, right) => (
      left.internalName < right.internalName ? -1 : left.internalName > right.internalName ? 1 : 0
    )));

  return Object.freeze({
    encodeTools,
    encodeMessages,
    decodeResponseContent,
    decodeResponseName,
    aliases,
  });
}

/**
 * Post-condition on the FINAL request payload: every tool name about to be
 * serialized satisfies the provider's documented pattern.
 *
 * By construction createAnthropicToolNameCodec cannot emit a non-conformant
 * wire name — it either passes a conformant name through or replaces it with an
 * alias it validates. A rejection by the gateway would therefore mean either
 * that something between the codec and the socket reintroduces a bad name, or
 * that the gateway's validator disagrees with ours about the same string.
 *
 * Asserting here makes that binary and falsifiable: a non-conformant name trips
 * locally, naming the offending tool with zero provider calls billed, while a
 * conformant payload provably left Memda clean and moves the defect to the
 * gateway's own transformation.
 *
 * @param {Array} tools  the exact array being serialized (post-alias, post-strip)
 * @returns {Array} the same array
 */
function assertWireToolNames(tools, { path = 'tools' } = {}) {
  if (!Array.isArray(tools)) return tools;
  for (let index = 0; index < tools.length; index += 1) {
    const name = tools[index]?.name;
    if (typeof name === 'string' && ANTHROPIC_TOOL_NAME_PATTERN.test(name)) continue;
    const error = invariantError({
      code: 'ANTHROPIC_WIRE_TOOL_NAME_INVALID',
      path: `${path}[${index}].name`,
    });
    // Carry the same annotation fields the ordinal resolver sets, so every
    // consumer reads the offender's identity from one place.
    error.providerToolOrdinal = index;
    error.providerToolCount = tools.length;
    error.providerToolName = typeof name === 'string' ? name : null;
    error.providerToolNameLength = typeof name === 'string' ? name.length : null;
    error.providerToolDetail = `tools[${index}].name=${JSON.stringify(name)} violates ${ANTHROPIC_TOOL_NAME_PATTERN} before send`;
    throw error;
  }
  return tools;
}

// Providers report a rejected tool by ORDINAL and never by name: the error names
// the offending entry positionally (for example a `tools.<n>.name` path) rather
// than by the tool's name. Resolving that ordinal against the tool array we
// actually sent is what turns it back into a name. Matches `tools.<n>` and
// `tools[<n>]` — gateways spell it both ways, and the leading path segment may
// be absent from a wrapped message.
const PROVIDER_TOOL_ORDINAL_RE = /\btools(?:\.(\d+)|\[(\d+)\])/;

/**
 * Attach the identity of the tool a provider rejected by ordinal.
 *
 * Mutates and returns `error` (matching markCompatibilityRepairAttempted's
 * convention in anthropic.js) so callers can annotate in a catch without
 * changing what they rethrow. A frozen/non-extensible error is returned
 * untouched rather than throwing a second error over the first.
 *
 * @param {Error} error       - the provider failure, already carrying its message
 * @param {Array} wireTools   - the tools array AS SENT (post-alias), so the
 *                              ordinal indexes the same list the provider read
 * @returns {Error} the same error
 */
function annotateProviderToolOrdinal(error, wireTools) {
  if (!error || typeof error !== 'object' || !Object.isExtensible(error)) return error;
  if (!Array.isArray(wireTools) || wireTools.length === 0) return error;
  // First annotation wins: the streaming path can pass through more than one
  // catch, and the innermost has the params that were actually on the wire.
  if (error.providerToolOrdinal !== undefined) return error;

  const text = `${error.message || ''} ${error?.error?.message || ''}`;
  const match = PROVIDER_TOOL_ORDINAL_RE.exec(text);
  if (!match) return error;

  const ordinal = Number(match[1] ?? match[2]);
  if (!Number.isInteger(ordinal)) return error;

  error.providerToolOrdinal = ordinal;
  error.providerToolCount = wireTools.length;
  if (ordinal < 0 || ordinal >= wireTools.length) {
    // Worth recording: an out-of-range ordinal means the provider counted a
    // different catalog than the one we built, which is a different bug from a
    // malformed name and must not be reported as one.
    error.providerToolName = null;
    error.providerToolNameLength = null;
    error.providerToolDetail = `tools[${ordinal}] is out of range for the ${wireTools.length} tool(s) sent`;
    return error;
  }

  const name = wireTools[ordinal]?.name;
  error.providerToolName = typeof name === 'string' ? name : null;
  error.providerToolNameLength = typeof name === 'string' ? name.length : null;
  error.providerToolDetail = typeof name === 'string'
    ? `tools[${ordinal}].name=${JSON.stringify(name)} (${name.length} chars, of ${wireTools.length} tools sent)`
    : `tools[${ordinal}].name is ${name === undefined ? 'missing' : typeof name} (of ${wireTools.length} tools sent)`;
  return error;
}

module.exports = {
  ANTHROPIC_TOOL_NAME_PATTERN,
  PROVIDER_TOOL_ORDINAL_RE,
  annotateProviderToolOrdinal,
  assertWireToolNames,
  createAnthropicToolNameCodec,
};
