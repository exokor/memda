const S = require('../state');

{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; S.beforeEach = __split_t.beforeEach; S.afterEach = __split_t.afterEach; }






S.brain = require('../../../brain');
{ const __split_t = require('../../../mcp-server'); S.MCP_TOOLS = __split_t.MCP_TOOLS; S.executeTool = __split_t.executeTool; }
{ const __split_t = require('../../../context/mcp-memory-context'); S.renderPromptContext = __split_t.renderPromptContext; S.projectKnowledgeRow = __split_t.projectKnowledgeRow; }

S.testDir = undefined;
S.savedEnv = undefined;