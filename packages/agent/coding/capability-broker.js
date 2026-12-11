'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const { spawn } = require('node:child_process');
const { buildAgentShellEnv } = require('./agent-shell-env');
// Hygiene: tagDispatch validates dispatch_source against
// dispatch/source-registry.js instead of writing an unchecked string literal.
const { tagDispatch } = require('../dispatch/source-registry');
// The per-run scoped MCP servers (the chrome door) live in their own module so this
// file stays at its ratchet baseline; `withScopedServers` composes them onto the base client.
const { listNamedServerTools, withScopedServers } = require('./scoped-mcp-client');

const DEFAULT_CACHE_TTL_MS = 30000;
const DEFAULT_BLOCKED_SKILLS = new Set(['coding-agent']);
const MAX_SKILL_OUTPUT_BYTES = 100 * 1024;
const MAX_SKILL_INSTRUCTION_BYTES = 60 * 1024;
// mcp-client.js refuses a test's spawn of the live memda stdio proxy; never swallow it (a would-be hang must fail).
const isTestLiveSpawnRefusal = (err) => err?.code === 'MCP_TEST_LIVE_SPAWN_REFUSED';

function createCodingMcpClient({
  mcpModule = null,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  namedServers = ['memda'],
  includeAllServers = false,
  logger = console,
} = {}) {
  const moduleRef = mcpModule || require('../skills/mcp-client');
  let cachedTools = null;
  let cachedAt = 0;

  async function listTools() {
    const now = Date.now();
    if (cachedTools && now - cachedAt < cacheTtlMs) return cachedTools.slice();
    try {
      let raw = [];
      if (includeAllServers && typeof moduleRef.listAllTools === 'function') {
        raw = await moduleRef.listAllTools();
      } else if (typeof moduleRef.getConnection === 'function') {
        raw = await listNamedServerTools(moduleRef, namedServers);
      } else if (typeof moduleRef.listAllTools === 'function') {
        raw = await moduleRef.listAllTools();
      }
      cachedTools = Array.isArray(raw) ? raw : [];
      cachedAt = now;
      return cachedTools.slice();
    } catch (err) {
      if (isTestLiveSpawnRefusal(err)) throw err;
      if (logger?.warn) logger.warn(`[coding-capabilities] MCP tool discovery failed: ${err.message}`);
      cachedTools = [];
      cachedAt = now;
      return [];
    }
  }

  async function callTool(server, tool, args) {
    let serverName = server;
    let toolName = tool;
    let toolArgs = args;

    // Support the lightweight callTool(tool, args) shape used by older context
    // builders by resolving unique tool names back to their server.
    if (typeof tool === 'object' && args === undefined) {
      toolArgs = tool;
      toolName = server;
      serverName = '';
    }

    if (!serverName) {
      const tools = await listTools();
      const matches = tools.filter((item) => item.name === toolName);
      if (matches.length === 1) serverName = matches[0].server || '';
    }

    if (!serverName) throw new Error(`MCP server is required for tool "${toolName}"`);
    if (!toolName) throw new Error('MCP tool name is required');
    if (typeof moduleRef.callMcpTool !== 'function') {
      throw new Error('MCP module does not expose callMcpTool');
    }
    return moduleRef.callMcpTool(serverName, toolName, toolArgs || {});
  }

  return { listTools, callTool };
}

function createCodingSkillRunner({
  projectRoot = process.cwd(),
  brain = null,
  blockedSkills = DEFAULT_BLOCKED_SKILLS,
  skillLoader = null,
  scriptSkillRunner = null,
  skillExecutor = null,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
} = {}) {
  const loader = skillLoader || require('../skills/skill-loader');
  const scriptRunner = scriptSkillRunner || require('../skills/script-skill-runner');
  const executor = skillExecutor || require('../skills/skill-executor');
  const blocked = blockedSkills instanceof Set ? blockedSkills : new Set(blockedSkills || []);
  let cachedSkills = null;
  let cachedAt = 0;

  async function missingSkillError(name) {
    const available = (await listSkills()).map((skill) => skill.name).filter(Boolean).slice(0, 20);
    return new Error(`Skill "${name}" not found; no skill by that name.${available.length ? ` Available: ${available.join(', ')}` : ''}`);
  }

  async function listSkills() {
    const now = Date.now();
    if (cachedSkills && now - cachedAt < cacheTtlMs) return cachedSkills.map(publicSkillDefinition);
    const byName = new Map();
    for (const skill of loadFilesystemSkills(loader, projectRoot)) {
      if (!blocked.has(skill.name)) byName.set(skill.name, skill);
    }
    if (brain && typeof brain.listSkills === 'function') {
      for (const skill of await brain.listSkills({ enabled: 1 }) || []) {
        if (!skill?.name || blocked.has(skill.name)) continue;
        const filesystemSkill = byName.get(skill.name);
        byName.set(skill.name, filesystemSkill
          ? {
            ...skill,
            ...filesystemSkill,
            source: filesystemSkill.source || skill.import_source_tool || skill.source || '',
            ownership: authoritativeOwnership(filesystemSkill)
              || authoritativeOwnership(skill)
              || ownershipForSource(filesystemSkill.source || skill.import_source_tool || skill.source),
            last_run_at: skill.last_run_at
              || skill.last_run
              || filesystemSkill.last_run_at
              || filesystemSkill.last_run
              || null,
            last_success_at: skill.last_success_at || filesystemSkill.last_success_at || null,
            archived_at: skill.archived_at || filesystemSkill.archived_at || null,
          }
          : {
            ...skill,
            source: skill.import_source_tool || skill.source || 'brain',
            ownership: authoritativeOwnership(skill)
              || ownershipForSource(skill.import_source_tool || skill.source),
            last_run_at: skill.last_run_at || skill.last_run || null,
          });
      }
    }
    cachedSkills = [...byName.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
    cachedAt = now;
    return cachedSkills.map(publicSkillDefinition);
  }

  async function run(name, args = {}, ctx = {}) {
    if (!name) throw new Error('Skill name is required');
    if (blocked.has(name)) throw new Error(`Skill "${name}" is blocked from recursive coding-agent execution`);

    const skill = await findSkill(loader, projectRoot, brain, name);
    if (!skill) throw await missingSkillError(name);

    if (skill.source === 'project' && skill._command) {
      // Only the definition the human approved runs: the grant carries its hash (tools/project-skill-approval.js).
      require('../tools/project-skill-approval').assertProjectSkillGrant(skill, ctx.executionGrant);
      const result = await runProjectSkillCommand(skill, args, { projectRoot, ctx });
      cachedSkills = null;
      return result;
    }

    if (skill.execution === 'script') {
      const output = await scriptRunner.runScriptSkill(skill, {
        id: ctx.sessionId || `coding-${Date.now()}`,
        skill: name,
        title: name,
        skill_config: args || {},
      }, {
        cwd: projectRoot,
        log: () => {},
      });
      cachedSkills = null;
      return { success: true, skill: name, output: truncate(output) };
    }

    if (typeof executor.runSkill !== 'function') {
      throw new Error('Skill executor does not expose runSkill');
    }
    const result = await executor.runSkill(skill, {
      dispatch_source: tagDispatch('coding-agent'),
      decision_reason: 'tool_call',
      arguments: args || {},
    });
    cachedSkills = null;
    return { success: true, skill: name, result };
  }

  async function execute(call = {}, ctx = {}) {
    return run(call.name, call.arguments || {}, ctx);
  }

  async function loadSkill(name, args = {}) {
    if (!name) throw new Error('Skill name is required');
    const skill = await findSkill(loader, projectRoot, brain, name);
    if (!skill) throw await missingSkillError(name);
    return {
      success: true,
      skill: await publicSkillInstruction(skill, args),
    };
  }

  async function readSkillFile(name, filePath, args = {}) {
    if (!name) throw new Error('Skill name is required');
    const skill = await findSkill(loader, projectRoot, brain, name);
    if (!skill) throw await missingSkillError(name);
    const skillDir = path.resolve(skill.dir || path.dirname(skill.filePath || skill.path || projectRoot));
    const requested = String(filePath || args.path || args.file || '').trim();
    if (!requested) throw new Error('path is required');
    const abs = path.resolve(skillDir, requested);
    const rel = path.relative(skillDir, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Skill file path escapes skill directory: ${requested}`);
    }
    const requestedMax = Number(args.max_bytes || args.maxBytes || MAX_SKILL_INSTRUCTION_BYTES);
    const maxBytes = Math.max(1024, Math.min(
      Number.isFinite(requestedMax) ? requestedMax : MAX_SKILL_INSTRUCTION_BYTES,
      MAX_SKILL_INSTRUCTION_BYTES
    ));
    const content = await fsp.readFile(abs, 'utf8');
    return {
      success: true,
      skill: name,
      path: rel,
      content: truncate(content, maxBytes),
      truncated: content.length > maxBytes,
    };
  }

  return {
    listSkills,
    getSkills: listSkills,
    loadSkill,
    readSkillFile,
    run,
    execute,
  };
}

function createCodingCapabilities({
  cwd = process.cwd(),
  brain = null,
  mcpClient,
  skillRunner,
  mcpNamedServers = ['memda'],
  mcpIncludeAllServers = false,
  enableMcpTools = true,
  enableSkillTools = true,
  mcpModule = null,
  extraServers = {},
  connectionScope = '',
  logger = console,
} = {}) {
  const baseClient = mcpClient !== undefined
    ? mcpClient
    : (enableMcpTools ? createCodingMcpClient({ mcpModule, logger, namedServers: normalizeNamedServers(mcpNamedServers), includeAllServers: mcpIncludeAllServers }) : null);
  // Compose this run's scoped door servers onto the base client. With no extras the
  // base client is returned untouched, so the tool list and every call are unchanged.
  const client = baseClient ? withScopedServers(baseClient, { mcpModule, extraServers, connectionScope, logger }) : null;
  return {
    mcpClient: client,
    skillRunner: skillRunner !== undefined
      ? skillRunner
      : (enableSkillTools ? createCodingSkillRunner({ projectRoot: cwd, brain }) : null),
    // The run boundary calls this to tear down this run's per-scope door connections.
    close: (client && typeof client.close === 'function') ? client.close.bind(client) : async () => {},
  };
}

function normalizeNamedServers(value) {
  const input = Array.isArray(value) ? value : [value];
  const seen = new Set();
  const out = [];
  for (const item of ['memda', ...input]) {
    const name = String(item || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function loadFilesystemSkills(loader, projectRoot) {
  const byName = new Map();
  for (const skill of safeArray(loader.loadAllSkills?.(projectRoot))) {
    if (skill?.name) byName.set(skill.name, skill);
  }
  for (const skill of safeArray(loader.loadProjectSkills?.(projectRoot))) {
    if (skill?.name) byName.set(skill.name, skill);
  }
  return [...byName.values()];
}

async function findSkill(loader, projectRoot, brain, name) {
  const filesystem = loadFilesystemSkills(loader, projectRoot).find((skill) => skill.name === name);
  if (filesystem) return filesystem;
  if (brain && typeof brain.getSkillByName === 'function') {
    const dbSkill = await brain.getSkillByName(name);
    if (dbSkill) return { ...dbSkill, source: 'brain' };
  }
  return null;
}

function publicSkillDefinition(skill = {}) {
  return {
    name: skill.name,
    description: skill.description || skill.instructions?.slice?.(0, 160) || '',
    input_schema: skillInputSchema(skill),
    ownership: skill.archived_at
      ? 'archived'
      : authoritativeOwnership(skill) || ownershipForSource(skill.source),
    source: skill.source || skill.import_source_tool || '',
    last_run_at: skill.last_run_at || skill.last_run || null,
    last_success_at: skill.last_success_at || null,
    archived_at: skill.archived_at || null,
    tags: Array.isArray(skill.tags) ? skill.tags : [],
  };
}

function authoritativeOwnership(skill = {}) {
  if (skill.ownership === 'owned' || skill.ownership === 'borrowed') return skill.ownership;
  if (skill._ownership?.owned === true) return 'owned';
  if (skill._ownership?.owned === false) return 'borrowed';
  return '';
}

function ownershipForSource(source) {
  return ['workspace', 'user', 'bundled', 'registry', 'project'].includes(String(source || ''))
    ? 'owned'
    : 'borrowed';
}

async function publicSkillInstruction(skill = {}, args = {}) {
  const requestedMax = Number(args.max_bytes || args.maxBytes || MAX_SKILL_INSTRUCTION_BYTES);
  const maxBytes = Math.max(1024, Math.min(
    Number.isFinite(requestedMax) ? requestedMax : MAX_SKILL_INSTRUCTION_BYTES,
    MAX_SKILL_INSTRUCTION_BYTES
  ));
  const instructions = skill.instructions || skill.prompt_template || '';
  return {
    name: skill.name,
    description: skill.description || '',
    source: skill.source || '',
    execution: skill.execution || '',
    path: skill.filePath || skill.path || '',
    tags: Array.isArray(skill.tags) ? skill.tags : [],
    allowed_tools: Array.isArray(skill.allowed_tools) ? skill.allowed_tools : [],
    invocation: skill.invocation || null,
    references: await listSkillReferenceFiles(skill),
    instructions: truncate(instructions, maxBytes),
    truncated: String(instructions || '').length > maxBytes,
  };
}

async function listSkillReferenceFiles(skill = {}) {
  const dir = path.resolve(skill.dir || path.dirname(skill.filePath || skill.path || ''));
  if (!dir) return [];
  const refsDir = path.join(dir, 'references');
  try {
    if (!(await fsp.stat(refsDir)).isDirectory()) return [];
    return (await fsp.readdir(refsDir))
      .filter((name) => /\.(?:md|markdown|txt)$/i.test(name))
      .sort()
      .map((name) => `references/${name}`);
  } catch {
    return [];
  }
}

function skillInputSchema(skill = {}) {
  if (skill.input_schema) return skill.input_schema;
  if (skill.parameters) return skill.parameters;
  if (skill.tool_definitions) {
    try {
      const parsed = typeof skill.tool_definitions === 'string'
        ? JSON.parse(skill.tool_definitions)
        : skill.tool_definitions;
      if (parsed?.input_schema) return parsed.input_schema;
    } catch {
      /* expected: JSON.parse throws on a skill whose tool_definitions string is not JSON;
         a malformed definition must not make the skill unusable, so we fall through to the
         config-derived schema below and the caller sees {type:'object',properties:{...}}. */
    }
  }
  const properties = {};
  for (const [key, value] of Object.entries(skill.config || {})) {
    properties[key] = configValueSchema(value);
  }
  return { type: 'object', properties };
}

function configValueSchema(value) {
  if (value?.type) return { type: value.type, description: value.description || '' };
  const defaultValue = value && typeof value === 'object' ? value.default : value;
  if (typeof defaultValue === 'boolean') return { type: 'boolean' };
  if (typeof defaultValue === 'number') return { type: 'number' };
  return { type: 'string' };
}

function runProjectSkillCommand(skill, args = {}, { projectRoot }) {
  const cwd = path.resolve(skill._cwd || projectRoot);
  assertInsideProject(projectRoot, cwd, skill.name);
  const timeoutMs = Math.max(1000, Number(skill._timeout || 300) * 1000);
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-lc', skill._command], {
      cwd,
      env: buildAgentShellEnv({
        ...(skill._env || {}),
        MEMDA_PROJECT_SKILL_NAME: skill.name,
        MEMDA_PROJECT_SKILL_ARGS: JSON.stringify(args || {}),
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* expected: child.kill() throws ESRCH when the skill process exited between the
           timer firing and this call; the timeout rejection below is the caller-visible
           outcome either way, so there is nothing left to kill or report. */
      }
      reject(new Error(`Project skill "${skill.name}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout = appendLimited(stdout, chunk); });
    child.stderr.on('data', (chunk) => { stderr = appendLimited(stderr, chunk); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const output = truncate(stdout.trim());
      const error = truncate(stderr.trim());
      if (code !== 0) {
        reject(new Error(`Project skill "${skill.name}" exited ${code}: ${error || output}`));
        return;
      }
      resolve({ success: true, skill: skill.name, output, stderr: error });
    });
  });
}

function assertInsideProject(projectRoot, cwd, skillName) {
  const root = path.resolve(projectRoot || process.cwd());
  const rel = path.relative(root, cwd);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Project skill "${skillName}" cwd escapes project root`);
  }
}

function appendLimited(current, chunk) {
  if (current.length >= MAX_SKILL_OUTPUT_BYTES) return current;
  return (current + String(chunk)).slice(0, MAX_SKILL_OUTPUT_BYTES);
}

function truncate(value, maxBytes = MAX_SKILL_OUTPUT_BYTES) {
  const text = String(value || '');
  return text.length > maxBytes
    ? `${text.slice(0, maxBytes)}...[truncated]`
    : text;
}

function safeArray(value) {
  return Array.isArray(value) ? value : [];
}

module.exports = {
  createCodingMcpClient,
  createCodingSkillRunner,
  createCodingCapabilities,
  publicSkillInstruction,
  DEFAULT_BLOCKED_SKILLS,
};
