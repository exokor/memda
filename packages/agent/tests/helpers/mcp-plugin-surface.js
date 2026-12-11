'use strict';

// The served MCP surface = the CORE contract plus any tool an installed plugin opted into MCP
// (packages/shared/plugin-host tools.register({ mcp: { expose: true, annotation } })).
// In-tree plugins under plugins/ load automatically in this repo, but the OSS export has
// no plugins/, so contract tests pin the core surface exactly and only require every extra served
// tool to be a plugin MCP tool carrying its plugin-declared annotation.

const assert = require('node:assert/strict');
const pluginHost = require('@memda/shared/plugin-host');

function isPluginMcpTool(name) {
  const entry = pluginHost.getTool(name);
  return Boolean(entry && entry.mcp && entry.mcp.expose === true);
}

// Asserts the plugin side (no unexplained extra tool) and returns both halves.
function partitionServedTools(tools) {
  const core = [];
  const plugin = [];
  for (const tool of tools) (isPluginMcpTool(tool.name) ? plugin : core).push(tool);
  for (const tool of plugin) {
    assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', `${tool.name}.annotations.readOnlyHint`);
    assert.equal(tool.annotations.destructiveHint, false, `${tool.name} is plugin-declared non-destructive`);
    if (tool.annotations.readOnlyHint === false) {
      assert.equal(tool.annotations.idempotentHint, true, `${tool.name} is a plugin idempotent-write tool`);
    }
    assert.match(tool.annotations.title, /\S/, `${tool.name}.annotations.title`);
  }
  return { core, plugin };
}

module.exports = { isPluginMcpTool, partitionServedTools };
