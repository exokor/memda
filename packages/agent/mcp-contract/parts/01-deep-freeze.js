'use strict';
const S = require('../state');



function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
}

function toolTitle(name) {
  return String(name || '')
    .split('_')
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function applyMcpToolMetadata(tools) {
  for (const tool of tools) {
    const annotations = S.toolAnnotationsFor(tool.name);
    tool.annotations = { title: toolTitle(tool.name), ...annotations };
    if (S.TOOL_OUTPUT_SCHEMAS[tool.name]) {
      tool.outputSchema = S.TOOL_OUTPUT_SCHEMAS[tool.name];
    }
    if (!S.COVERAGE_PENDING.includes(tool.name) && S.LINKED_SOURCE_READ_TOOLS.includes(tool.name)) {
      tool.outputSchema = S.withCoverageSchema(tool.outputSchema); // An adopted reader declares `coverage`
    }
  }
}

/**
 * `tools/list` is filtered through `options.hideTools` (a Set of names). A session that is
 * provably not a box session hides every `hub_*` tool — the caller (memory/hub-bridge-client.js via
 * bin/memda-mcp-stdio.js / mcp-server.js) owns that decision; this only refuses to advertise a name it was told to hide.
 */
function _visibleTools(hideTools) {
  if (!hideTools || typeof hideTools.has !== 'function' || hideTools.size === 0) return S.MCP_TOOLS;
  return S.MCP_TOOLS.filter((tool) => !hideTools.has(tool.name));
}

function handleControlMessage(message, options = {}) {
  const protocol = S.handleProtocolMessage(message, options);
  if (protocol.handled) return protocol;
  if (!S.CONTROL_METHOD_SET.has(message.method)) return { handled: false, result: null };

  const protocolVersion = S.selectProtocolVersion(message.params?.protocolVersion);
  const values = {
    'tools/list': { tools: _visibleTools(options.hideTools) },
    'resources/list': { resources: S.MCP_RESOURCES },
    'resources/templates/list': { resourceTemplates: S.MCP_RESOURCE_TEMPLATES },
    'prompts/list': { prompts: S.MCP_PROMPTS },
  };
  return {
    handled: true,
    result: {
      protocolVersion,
      response: S.mcpResponse(message.id, values[message.method]),
    },
  };
}
exports.deepFreeze = deepFreeze;
exports.stableValue = stableValue;
exports.toolTitle = toolTitle;
exports.applyMcpToolMetadata = applyMcpToolMetadata;
exports._visibleTools = _visibleTools;
exports.handleControlMessage = handleControlMessage;
