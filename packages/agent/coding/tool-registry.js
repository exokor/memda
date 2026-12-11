'use strict';
const { inferSideEffect } = require('./tool-side-effect');

const SKILL_HOT_SET_MAX = 8;
const SKILL_DEFINITION_BYTE_CEILING = 12000;
const SKILL_NAME_MAX_CHARS = 64;
const SKILL_DESCRIPTION_MAX_CHARS = 1024;

// Anthropic's documented constraint on tool names (tools.N.custom.name).
const PROVIDER_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,128}$/;
// Warn-once ledger, keyed by "<name> <source>" — see auditToolNames().
const _warnedToolNames = new Set();

class ToolRegistry {
  constructor({
    builtinTools = [],
    middleware = null,
    localTools = null,
    mcpClient = null,
    skillRunner = null,
    agentCatalog = null,
    taskTool = null,
    oracleTool = null,
    taskRunner = null,
    agentRuntime = null,
    brain = null,
    transcript = null,
    lifecycleHooks = null,
    projectRoot = process.cwd(),
    enableTaskTool = false,
    sessionIndex = null,
    enableSessionTools = false,
    specialHandlers = {},
    unknownToolHandler = null,
  } = {}) {
    this.middleware = middleware || null;
    this.localTools = localTools || null;
    this.mcpClient = mcpClient || null;
    this.skillRunner = skillRunner || null;
    this.taskTool = taskTool || null;
    this.oracleTool = oracleTool || null;
    this.sessionIndex = sessionIndex || (enableSessionTools ? createDefaultSessionIndex() : null);
    this.bridgeToolTargets = new Map();
    if (!this.taskTool && enableTaskTool) {
      const { AgentCatalog } = require('./agent-catalog');
      const { TaskTool } = require('./task-tool');
      this.taskTool = new TaskTool({
        agentCatalog: agentCatalog || new AgentCatalog({ projectRoot }),
        runner: taskRunner,
        agentRuntime,
        brain,
        transcript,
        lifecycleHooks,
      });
    }
    this.specialHandlers = { ...specialHandlers };
    this.unknownToolHandler = typeof unknownToolHandler === 'function' ? unknownToolHandler : null;
    this.tools = new Map();
    for (const tool of builtinTools || []) {
      this.register(tool.name, tool);
    }
  }

  register(name, definition = {}) {
    if (!name) throw new Error('tool name is required');
    const normalized = normalizeDefinition({ name, ...definition });
    this.tools.set(name, normalized);
    return normalized;
  }

  async getDefinitions(ctx = {}) {
    let definitions = (await this._collectDefinitions(ctx)).map(publicDefinition);
    if (this.middleware?.run) {
      definitions = await this.middleware.run('tool.definitions', ctx, definitions);
    }
    const sorted = definitions
      .map((definition) => publicDefinition(normalizeDefinition(definition)))
      .sort(compareToolNames);
    // The coding orchestrator builds its provider tool catalog from THIS
    // accessor, not getToolSpecs() — auditing only the latter left the live
    // path uncovered.
    return auditToolNames(sorted, { accessor: 'getDefinitions' }).list;
  }

  async getToolSpecs(ctx = {}) {
    let specs = (await this._collectDefinitions(ctx)).map(toolSpec);
    if (this.middleware?.run) {
      specs = await this.middleware.run('tool.specs', ctx, specs);
    }
    const sorted = specs
      .map((spec) => toolSpec(normalizeDefinition(spec)))
      .sort(compareToolNames);
    return auditToolNames(sorted, { accessor: 'getToolSpecs' }).list;
  }

  async _collectDefinitions(ctx = {}) {
    const merged = new Map();
    for (const [name, def] of this.tools) {
      const normalized = normalizeDefinition(def);
      if (await shouldExposeDefinition(normalized, ctx)) merged.set(name, normalized);
    }
    if (this.middleware?.getRegisteredTools) {
      for (const [name, def] of Object.entries(this.middleware.getRegisteredTools())) {
        const normalized = normalizeDefinition({ name, ...def });
        if (await shouldExposeDefinition(normalized, ctx)) merged.set(name, normalized);
      }
    }
    for (const bridge of await this._bridgeDefinitions(ctx)) {
      if (!merged.has(bridge.name) && await shouldExposeDefinition(bridge, ctx)) merged.set(bridge.name, bridge);
    }
    return [...merged.values()].sort(compareToolNames);
  }

  async execute(name, args = {}, ctx = {}) {
    if (this.specialHandlers[name]) {
      return this.specialHandlers[name](args, ctx);
    }

    const middlewareTool = this.middleware?.getRegisteredTools?.()[name];
    if (middlewareTool) {
      if (typeof middlewareTool.execute !== 'function') {
        return invalidTool(name, 'Registered tool has no execute function');
      }
      const prepared = await prepareExecution(name, { name, ...middlewareTool }, args, ctx);
      if (prepared.invalid) return prepared;
      return middlewareTool.execute(prepared.args, ctx);
    }

    const registered = this.tools.get(name);
    if (registered?.execute) {
      const prepared = await prepareExecution(name, registered, args, ctx);
      if (prepared.invalid) return prepared;
      return registered.execute(prepared.args, ctx);
    }

    if (name === 'mcp_call' && this.mcpClient?.callTool) {
      const prepared = await prepareExecution(name, genericMcpDefinition(), args, ctx);
      if (prepared.invalid) return prepared;
      return this._callMcpTool(prepared.args.server || '', prepared.args.tool, prepared.args.arguments || {}, ctx);
    }
    const bridgeTarget = this.bridgeToolTargets.get(name);
    if (bridgeTarget?.type === 'mcp' && this.mcpClient?.callTool) {
      const prepared = prepareBridgeArgs(name, args, ctx);
      if (prepared.invalid) return prepared;
      return this._callMcpTool(bridgeTarget.server, bridgeTarget.tool, prepared.args, ctx);
    }
    if (bridgeTarget?.type === 'skill') {
      const prepared = prepareBridgeArgs(name, args, ctx);
      if (prepared.invalid) return prepared;
      return this._runSkill(bridgeTarget.name, prepared.args, ctx);
    }
    if (name === 'load_skill' && this.skillRunner) {
      const prepared = await prepareExecution(name, loadSkillDefinition(), args, ctx);
      if (prepared.invalid) return prepared;
      return this._loadSkill(prepared.args.name, prepared.args, ctx);
    }
    if (name === 'read_skill_file' && this.skillRunner) {
      const prepared = await prepareExecution(name, readSkillFileDefinition(), args, ctx);
      if (prepared.invalid) return prepared;
      return this._readSkillFile(prepared.args.name, prepared.args.path, prepared.args, ctx);
    }
    if (name === 'skill' && this.skillRunner) {
      const prepared = await prepareExecution(name, genericSkillDefinition(), args, ctx);
      if (prepared.invalid) return prepared;
      return this._runSkill(prepared.args.name, prepared.args.arguments || {}, ctx);
    }
    if (name === 'skill_search' && this.skillRunner) {
      const prepared = await prepareExecution(name, skillSearchDefinition(), args, ctx);
      if (prepared.invalid) return prepared;
      return this._searchSkills(prepared.args);
    }
    if (name === 'task' && this.taskTool) {
      const prepared = await prepareExecution(name, this.taskTool.definition(), args, ctx);
      if (prepared.invalid) return prepared;
      return this.taskTool.execute(prepared.args, ctx);
    }
    if (name === 'consult_oracle' && this.oracleTool) {
      const prepared = await prepareExecution(name, this.oracleTool.definition(), args, ctx);
      if (prepared.invalid) return prepared;
      return this.oracleTool.execute(prepared.args, ctx);
    }
    if (name === 'session_search' && this.sessionIndex) {
      const prepared = await prepareExecution(name, sessionSearchDefinition(), args, ctx);
      if (prepared.invalid) return prepared;
      return this.sessionIndex.searchSessions(prepared.args);
    }
    if (name === 'session_load' && this.sessionIndex) {
      const prepared = await prepareExecution(name, sessionLoadDefinition(), args, ctx);
      if (prepared.invalid) return prepared;
      const result = await this.sessionIndex.getSession(prepared.args.sessionId, prepared.args);
      return result || invalidTool(name, `Unknown Memda session: ${prepared.args.sessionId}`);
    }
    if (this.unknownToolHandler) {
      return this.unknownToolHandler(name, args, ctx);
    }

    const local = this.localTools || safeLocalTools();
    if (local?.executeLocalTool) {
      const result = await local.executeLocalTool(name, args, ctx);
      if (result !== null && result !== undefined) return result;
    }
    return invalidTool(name, `Unknown tool: ${name}`);
  }

  async _bridgeDefinitions(ctx = {}) {
    this.bridgeToolTargets.clear();
    const definitions = [];
    if (this.mcpClient) {
      definitions.push(genericMcpDefinition());
      const tools = await this._listMcpTools();
      for (const tool of tools) {
        const publicName = uniqueBridgeName('mcp', tool.server, tool.name, definitions, this.bridgeToolTargets);
        this.bridgeToolTargets.set(publicName, {
          type: 'mcp',
          server: tool.server || '',
          tool: tool.name,
        });
        definitions.push(normalizeDefinition({
          name: publicName,
          description: bridgeDescription('MCP', tool.server, tool.name, tool.description),
          input_schema: tool.input_schema,
          source: 'mcp',
          sideEffect: 'external',
          approval: 'required',
          supportsParallel: false,
        }));
      }
    }
    if (this.skillRunner) {
      const skillDefinitions = [
        loadSkillDefinition(),
        readSkillFileDefinition(),
        genericSkillDefinition(),
        skillSearchDefinition(),
      ];
      const skills = await this._listSkills();
      // Caps the complete skill bridge at SKILL_HOT_SET_MAX + 3.
      // Four generic discovery/execution tools leave seven named aliases.
      const namedSkillLimit = Math.max(0, SKILL_HOT_SET_MAX - 1);
      const hotSkills = selectHotSkills({
        skills,
        promptHints: promptSkillNames(ctx),
        recentRuns: ctx.recentSkillRuns || ctx.skillRecentRuns || {},
        max: namedSkillLimit,
      });
      for (const skill of hotSkills) {
        const publicName = uniqueBridgeName(
          'skill',
          '',
          skill.name,
          [...definitions, ...skillDefinitions],
          this.bridgeToolTargets
        );
        this.bridgeToolTargets.set(publicName, {
          type: 'skill',
          name: skill.name,
        });
        skillDefinitions.push(normalizeDefinition({
          name: publicName,
          description: bridgeDescription('Skill', '', skill.name, skill.description),
          input_schema: skill.input_schema,
          source: 'skill',
          allowed_tools: skill.allowed_tools || skill.permissions || [],
          sideEffect: 'external',
          approval: 'required',
          supportsParallel: false,
        }));
      }
      definitions.push(...boundSkillDefinitions(skillDefinitions));
    }
    if (this.taskTool) {
      definitions.push(normalizeDefinition(this.taskTool.definition()));
    }
    if (this.oracleTool) {
      definitions.push(normalizeDefinition(this.oracleTool.definition()));
    }
    if (this.sessionIndex) {
      definitions.push(sessionSearchDefinition());
      definitions.push(sessionLoadDefinition());
    }
    return definitions;
  }

  async _listMcpTools() {
    const client = this.mcpClient;
    if (!client) return [];
    try {
      if (typeof client.listTools === 'function') {
        return normalizeMcpToolList(await client.listTools());
      }
      if (typeof client.getTools === 'function') {
        return normalizeMcpToolList(await client.getTools());
      }
    } catch {
      /* expected: client.listTools/getTools throw when an MCP server is down, still
         starting, or unauthenticated; the caller gets the empty list below, which means
         the turn is offered the built-in tools without MCP ones rather than failing. */
    }
    return [];
  }

  async _listSkills() {
    const runner = this.skillRunner;
    if (!runner) return [];
    try {
      const raw = typeof runner.listSkills === 'function'
        ? await runner.listSkills()
        : typeof runner.getSkills === 'function'
          ? await runner.getSkills()
          : Array.isArray(runner.skills)
            ? runner.skills
            : [];
      return normalizeSkillList(raw);
    } catch {
      /* expected: runner.listSkills/getSkills throw when the skill source directory is
         missing or a SKILL.md is unparseable; the caller gets the empty list below, so
         skill_search/skill_run report no matches instead of the turn failing. */
    }
    return [];
  }

  async _searchSkills(args = {}) {
    const query = String(args.query || '').trim().toLowerCase();
    const ownership = normalizeOwnershipFilter(args.ownership);
    const limit = Math.max(1, Math.min(25, Number(args.limit) || 10));
    const terms = query.split(/\s+/).filter(Boolean);
    const matches = (await this._listSkills())
      .filter((skill) => !skill.archived)
      .filter((skill) => ownership === 'any' || skillOwnershipLabel(skill) === ownership)
      .map((skill) => ({
        skill,
        score: skillSearchScore(skill, terms),
      }))
      .filter((match) => !terms.length || match.score > 0)
      .sort((a, b) => b.score - a.score || String(a.skill.name).localeCompare(String(b.skill.name)));

    return {
      success: true,
      query,
      ownership,
      total: matches.length,
      skills: matches.slice(0, limit).map(({ skill }) => ({
        name: skill.name,
        description: capText(skill.description, SKILL_DESCRIPTION_MAX_CHARS),
        ownership: skillOwnershipLabel(skill),
        source: skill.source || '',
        domain: skillDomain(skill),
      })),
    };
  }

  _callMcpTool(server, tool, args, ctx) {
    if (!this.mcpClient?.callTool) return invalidTool(tool, 'MCP client has no callTool function');
    const forwardedArgs = tool === 'memda_live_capabilities'
      ? { ...(args || {}), lane: 'coding' }
      : (args || {});
    if (server) return this.mcpClient.callTool(server, tool, forwardedArgs, ctx);
    return this.mcpClient.callTool(tool, forwardedArgs, ctx);
  }

  _runSkill(name, args, ctx) {
    if (!this.skillRunner) return invalidTool(name, 'Skill runner is not configured');
    if (typeof this.skillRunner === 'function') {
      return this.skillRunner({ name, arguments: args || {} }, ctx);
    }
    if (typeof this.skillRunner.run === 'function') {
      return this.skillRunner.run(name, args || {}, ctx);
    }
    if (typeof this.skillRunner.execute === 'function') {
      return this.skillRunner.execute({ name, arguments: args || {} }, ctx);
    }
    return invalidTool(name, 'Skill runner has no execute function');
  }

  async _loadSkill(name, args, ctx) {
    if (!this.skillRunner) return invalidTool(name, 'Skill runner is not configured');
    if (typeof this.skillRunner.loadSkill === 'function') {
      return this.skillRunner.loadSkill(name, args || {}, ctx);
    }
    if (typeof this.skillRunner.getSkill === 'function') {
      const skill = await this.skillRunner.getSkill(name, args || {}, ctx);
      return skill || invalidTool(name, `Skill "${name}" not found`);
    }
    const skills = await this._listSkills();
    const found = skills.find((skill) => skill.name === name);
    if (!found) return invalidTool(name, `Skill "${name}" not found`);
    return { success: true, skill: found };
  }

  async _readSkillFile(name, filePath, args, ctx) {
    if (!this.skillRunner) return invalidTool(name, 'Skill runner is not configured');
    if (typeof this.skillRunner.readSkillFile === 'function') {
      return this.skillRunner.readSkillFile(name, filePath, args || {}, ctx);
    }
    return invalidTool('read_skill_file', 'Skill runner does not expose readSkillFile');
  }
}

function normalizeDefinition(def = {}) {
  const inputSchema = sanitizeInputSchema(def.input_schema || def.parameters);
  const sideEffect = normalizeSideEffect(def.sideEffect || def.side_effect || inferSideEffect(def.name));
  const readOnly = Boolean(def.readOnly ?? def.read_only ?? sideEffect === 'read');
  const approval = normalizeApproval(def.approval || def.approvalPolicy || (readOnly ? 'never' : 'required'));
  const supportsParallel = Boolean(def.supportsParallel ?? def.supports_parallel ?? (readOnly && approval === 'never'));
  const interruptBehavior = normalizeInterruptBehavior(def.interruptBehavior || def.interrupt_behavior || (readOnly ? 'cancel' : 'block'));
  const resultBudgetBytes = Number.isFinite(Number(def.resultBudgetBytes || def.result_budget_bytes))
    ? Number(def.resultBudgetBytes || def.result_budget_bytes)
    : undefined;
  return {
    ...def,
    name: def.name,
    description: def.description || '',
    input_schema: inputSchema,
    readOnly,
    sideEffect,
    approval,
    supportsParallel,
    interruptBehavior,
    outputPolicy: normalizeOutputPolicy(def.outputPolicy || def.output_policy || 'inline'),
    resultBudgetBytes,
    telemetryPolicy: def.telemetryPolicy || def.telemetry_policy || 'safe-summary',
    renderHint: def.renderHint || def.render_hint || (readOnly ? 'collapsed-read' : 'expanded-action'),
    sandboxProfile: def.sandboxProfile || def.sandbox_profile || (sideEffect === 'read' ? 'readonly' : 'workspace'),
    source: String(def.source || def.kind || ''),
  };
}

/**
 * Report tool names that violate the provider's documented naming constraint.
 *
 * NON-MUTATING BY DESIGN. An earlier version of this function repaired the name
 * in place, which was wrong twice over: execute() dispatches on the ORIGINAL
 * name (this.tools is keyed by it), so a renamed spec advertised a tool the
 * registry could not run — trading a visible provider 400 for a silent dispatch
 * failure — and the repair was one-way, with no map back from the name the
 * model would then call. Wire-name compatibility is owned by the bijective
 * alias codec at the provider boundary (llm/tool-name-codec.js), which encodes
 * outbound and decodes the response. This function's only job is to say, in the
 * log, which registration is malformed, so the bug gets fixed at its source.
 *
 * Must run AFTER the sort, so the reported index matches the ordinal the
 * provider quotes in errors like `tools.6.custom.name`.
 *
 * @param {Array<object>} list   already sorted, in the order sent to the provider
 * @param {{ mode?: 'warn'|'throw', accessor?: string }} [opts]   default 'warn'
 * @returns {{ list: Array<object>, violations: Array<{index:number, name:string, source:string}> }}
 */
function auditToolNames(list = [], opts = {}) {
  if (process.env.MEMDA_TOOL_SPEC_VALIDATION === '0') {
    return { list, violations: [] };
  }
  const mode = opts.mode || 'warn';
  const accessor = opts.accessor || 'getToolSpecs';
  const violations = [];
  list.forEach((entry, index) => {
    const name = entry?.name;
    if (typeof name === 'string' && PROVIDER_TOOL_NAME_RE.test(name)) return;
    violations.push({ index, name: String(name), source: entry?.source || '' });
  });
  if (mode === 'throw' && violations.length) {
    const detail = violations
      .map((v) => `index ${v.index}: "${v.name}" (source: ${v.source || 'native'})`)
      .join('; ');
    throw new Error(`Tool spec name validation failed: ${detail}`);
  }
  for (const violation of violations) {
    // Deduped per name+source: both accessors run on every turn, so a
    // persistent bad registration would otherwise spam the log forever.
    const seenKey = `${violation.name} ${violation.source}`;
    if (_warnedToolNames.has(seenKey)) continue;
    _warnedToolNames.add(seenKey);
    console.warn(
      `[tool-registry] tool name violates the provider naming constraint at index ${violation.index} `
      + `of ${accessor}(): "${violation.name}" (source: ${violation.source || 'native'}). `
      + 'It is sent under a provider alias; fix the registration.'
    );
  }
  return { list, violations };
}

function publicDefinition(def = {}) {
  return {
    name: def.name,
    description: def.description || '',
    input_schema: sanitizeInputSchema(def.input_schema || def.parameters),
  };
}

function toolSpec(def = {}) {
  const normalized = normalizeDefinition(def);
  return {
    name: normalized.name,
    description: normalized.description || '',
    input_schema: sanitizeInputSchema(normalized.input_schema || normalized.parameters),
    readOnly: normalized.readOnly,
    sideEffect: normalized.sideEffect,
    approval: normalized.approval,
    supportsParallel: normalized.supportsParallel,
    interruptBehavior: normalized.interruptBehavior,
    outputPolicy: normalized.outputPolicy,
    resultBudgetBytes: normalized.resultBudgetBytes,
    telemetryPolicy: normalized.telemetryPolicy,
    renderHint: normalized.renderHint,
    sandboxProfile: normalized.sandboxProfile,
    source: normalized.source || '',
    toolsets: nameList(normalized.toolsets || normalized.toolset),
  };
}

function invalidTool(name, message) {
  return {
    error: message,
    invalid: true,
    tool: name,
  };
}

function normalizeMcpToolList(raw) {
  const out = [];
  for (const item of flattenToolList(raw)) {
    const name = item.tool || item.name;
    if (!name) continue;
    out.push({
      server: item.server || item.serverName || '',
      name,
      description: item.description || '',
      input_schema: schemaFrom(item),
    });
  }
  return out;
}

function normalizeSkillList(raw) {
  return flattenToolList(raw).map((item) => ({
    name: capText(item.name, SKILL_NAME_MAX_CHARS),
    description: capText(item.description, SKILL_DESCRIPTION_MAX_CHARS),
    input_schema: schemaFrom(item),
    allowed_tools: item.allowed_tools || item.allowedTools || item.permissions || [],
    permissions: item.permissions || [],
    invocation: item.invocation || null,
    ownership: item.ownership || (
      item._ownership?.owned === true
        ? 'owned'
        : item._ownership?.owned === false
          ? 'borrowed'
          : ''
    ),
    source: item.source || item.import_source_tool || '',
    tags: Array.isArray(item.tags) ? item.tags : [],
    domain: item.domain || '',
    archived: Boolean(item.archived_at || item.ownership === 'archived'),
    last_run_at: item.last_run_at || item.lastRunAt || item.last_run || item.lastRun || null,
    last_success_at: item.last_success_at || item.lastSuccessAt || null,
  })).filter((item) => item.name);
}

function selectHotSkills({
  skills = [],
  promptHints = [],
  recentRuns = {},
  max = SKILL_HOT_SET_MAX,
} = {}) {
  const requested = new Set((promptHints || []).map((name) => String(name || '').trim()).filter(Boolean));
  const recentByName = recentRuns instanceof Map ? recentRuns : new Map(Object.entries(recentRuns || {}));
  return [...skills]
    .filter((skill) => skill?.name && !skill.archived && skill.ownership !== 'archived')
    .map((skill) => {
      const explicit = requested.has(skill.name);
      const owned = skillOwnershipLabel(skill) === 'owned';
      const recent = recentByName.get(skill.name)
        || skill.last_run_at
        || skill.last_success_at
        || null;
      const tier = explicit ? 0 : owned && recent ? 1 : owned ? 2 : 3;
      return { skill, tier, recent: recent ? String(recent) : '' };
    })
    .sort((a, b) =>
      a.tier - b.tier
      || (a.tier === 1 ? b.recent.localeCompare(a.recent) : 0)
      || String(a.skill.name).localeCompare(String(b.skill.name))
    )
    .slice(0, Math.max(0, Number(max) || 0))
    .map(({ skill }) => skill);
}

function promptSkillNames(ctx = {}) {
  const names = new Set();
  const capabilities = ctx.promptCapabilities || ctx.prompt_capabilities || {};
  for (const skill of capabilities.skills || []) {
    const name = typeof skill === 'string' ? skill : skill?.name;
    if (name) names.add(String(name));
  }
  for (const name of capabilities.hints?.skills || []) {
    if (name) names.add(String(name));
  }
  for (const name of ctx.promptHints?.skills || ctx.promptSkillHints || []) {
    if (name) names.add(String(name));
  }
  return [...names];
}

function skillOwnershipLabel(skill = {}) {
  if (skill.archived || skill.archived_at || skill.ownership === 'archived') return 'archived';
  if (skill.ownership === 'owned' || skill._ownership?.owned === true) return 'owned';
  if (skill.ownership === 'borrowed' || skill._ownership?.owned === false) return 'borrowed';
  const source = String(skill.source || skill.import_source_tool || '');
  return ['workspace', 'user', 'bundled', 'registry', 'project'].includes(source)
    ? 'owned'
    : 'borrowed';
}

function normalizeOwnershipFilter(value) {
  const text = String(value || 'any').toLowerCase();
  return text === 'owned' || text === 'borrowed' ? text : 'any';
}

function skillDomain(skill = {}) {
  if (skill.domain) return String(skill.domain);
  if (Array.isArray(skill.tags) && skill.tags.length) return skill.tags.join(', ');
  return '';
}

function skillSearchScore(skill, terms) {
  if (!terms.length) return 1;
  const name = String(skill.name || '').toLowerCase();
  const description = String(skill.description || '').toLowerCase();
  const domain = skillDomain(skill).toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (name === term) score += 20;
    else if (name.includes(term)) score += 8;
    if (description.includes(term)) score += 3;
    if (domain.includes(term)) score += 2;
  }
  return score;
}

function capText(value, maxChars) {
  return String(value || '').slice(0, maxChars);
}

function boundSkillDefinitions(definitions) {
  const normalized = definitions.map((definition) => normalizeDefinition(definition));
  if (serializedDefinitionBytes(normalized) <= SKILL_DEFINITION_BYTE_CEILING) return normalized;

  const compacted = normalized.map((definition) => {
    if (!definition.name.startsWith('skill__')) return definition;
    return normalizeDefinition({
      ...definition,
      description: capText(definition.description, 384),
      // Execution accepts the original top-level arguments. A pathological
      // author schema must not make every coding turn exceed the prompt budget.
      input_schema: {
        type: 'object',
        properties: {},
        additionalProperties: true,
      },
    });
  });
  if (serializedDefinitionBytes(compacted) <= SKILL_DEFINITION_BYTE_CEILING) return compacted;

  const terse = compacted.map((definition) => normalizeDefinition({
    ...definition,
    description: capText(definition.description, 192),
  }));
  while (
    terse.length > 4
    && serializedDefinitionBytes(terse) > SKILL_DEFINITION_BYTE_CEILING
  ) {
    const removable = terse.findLastIndex((definition) => definition.name.startsWith('skill__'));
    if (removable < 0) break;
    terse.splice(removable, 1);
  }
  return terse;
}

function serializedDefinitionBytes(definitions) {
  return Buffer.byteLength(JSON.stringify(definitions.map(publicDefinition)));
}

function flattenToolList(raw, inheritedServer = '') {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => flattenToolList(item, inheritedServer));
  }
  if (raw.tools && Array.isArray(raw.tools)) {
    const server = raw.server || raw.serverName || raw.name || inheritedServer;
    return raw.tools.flatMap((tool) => flattenToolList({ ...tool, server: tool.server || server }, server));
  }
  if (raw.result?.tools) return flattenToolList(raw.result.tools, inheritedServer);
  if (raw.servers && typeof raw.servers === 'object') return flattenToolList(raw.servers, inheritedServer);
  if (typeof raw === 'object' && !raw.name && !raw.tool && !raw.inputSchema && !raw.input_schema && !raw.parameters) {
    const rows = [];
    for (const [server, value] of Object.entries(raw)) {
      rows.push(...flattenToolList(value, server));
    }
    return rows;
  }
  return [{ ...raw, server: raw.server || inheritedServer }];
}

function schemaFrom(item = {}) {
  return sanitizeInputSchema(item.input_schema || item.inputSchema || item.parameters);
}

function genericMcpDefinition() {
  return normalizeDefinition({
    name: 'mcp_call',
    description: 'Call an MCP tool by server and tool name.',
    toolsets: ['mcp', 'actions'],
    source: 'mcp',
    sideEffect: 'external',
    approval: 'required',
    supportsParallel: false,
    input_schema: {
      type: 'object',
      properties: {
        server: { type: 'string' },
        tool: { type: 'string' },
        arguments: { type: 'object' },
      },
      required: ['server', 'tool'],
    },
  });
}

function genericSkillDefinition() {
  return normalizeDefinition({
    name: 'skill',
    description: 'Run a Memda skill by name with JSON arguments.',
    toolsets: ['skills', 'actions'],
    source: 'skill',
    sideEffect: 'external',
    approval: 'required',
    supportsParallel: false,
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        arguments: { type: 'object' },
      },
      required: ['name'],
    },
  });
}

function skillSearchDefinition() {
  return normalizeDefinition({
    name: 'skill_search',
    description: 'Search the full skill catalog by name, description, or domain. Returns matching skill names with descriptions; call load_skill to read instructions.',
    toolsets: ['skills', 'context'],
    source: 'skill',
    sideEffect: 'read',
    approval: 'never',
    supportsParallel: true,
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Free-text query over name, description, and domain.' },
        ownership: { type: 'string', enum: ['owned', 'borrowed', 'any'], default: 'any' },
        limit: { type: 'integer', default: 10, maximum: 25 },
      },
      required: ['query'],
    },
  });
}

function loadSkillDefinition() {
  return normalizeDefinition({
    name: 'load_skill',
    description: 'Load a Memda skill\'s instructions and metadata without executing it. Use for instruction-only skills such as workflow, review, or debugging guidance.',
    toolsets: ['skills', 'context'],
    source: 'skill',
    sideEffect: 'read',
    approval: 'never',
    supportsParallel: true,
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        max_bytes: { type: 'number', default: 60000 },
      },
      required: ['name'],
    },
  });
}

function readSkillFileDefinition() {
  return normalizeDefinition({
    name: 'read_skill_file',
    description: 'Read a referenced file from a loaded Memda skill directory. Use for references/*.md only after load_skill shows the file is relevant.',
    toolsets: ['skills', 'context'],
    source: 'skill',
    sideEffect: 'read',
    approval: 'never',
    supportsParallel: true,
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        path: { type: 'string' },
        max_bytes: { type: 'number', default: 60000 },
      },
      required: ['name', 'path'],
    },
  });
}

function sessionSearchDefinition() {
  return normalizeDefinition({
    name: 'session_search',
    description: 'Search Memda coding session JSONL transcripts. Uses Memda-owned session files, not the CTM or brain database.',
    toolsets: ['sessions', 'memory'],
    source: 'session',
    sideEffect: 'read',
    approval: 'never',
    supportsParallel: true,
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        cwd: { type: 'string' },
        limit: { type: 'number', default: 10 },
        cursor: { type: 'string' },
      },
    },
  });
}

function sessionLoadDefinition() {
  return normalizeDefinition({
    name: 'session_load',
    description: 'Load a Memda coding session from its JSONL transcript with messages, tool events, permissions, and workspace status.',
    toolsets: ['sessions', 'memory'],
    source: 'session',
    sideEffect: 'read',
    approval: 'never',
    supportsParallel: true,
    input_schema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        limit: { type: 'number', default: 200 },
      },
      required: ['sessionId'],
    },
  });
}

async function shouldExposeDefinition(def, ctx = {}) {
  if (!matchesToolsets(def, ctx)) return false;
  const availability = await resolveAvailability(def, ctx);
  return availability.available || Boolean(ctx.includeUnavailable);
}

async function prepareExecution(name, definition, args, ctx = {}) {
  const def = normalizeDefinition(definition);
  const availability = await resolveAvailability(def, ctx);
  if (!availability.available) {
    return invalidTool(name, availability.reason || `Tool is unavailable: ${name}`);
  }
  let preparedArgs = args;
  if (typeof def.prepareArgs === 'function') {
    try {
      const transformed = await def.prepareArgs(args, ctx);
      if (transformed?.invalid) return transformed;
      preparedArgs = transformed && Object.prototype.hasOwnProperty.call(transformed, 'args')
        ? transformed.args
        : transformed;
    } catch (error) {
      return invalidTool(name, error?.message || 'Tool argument normalization failed');
    }
  }
  return validateArguments(name, preparedArgs, def.input_schema);
}

function prepareBridgeArgs(name, args) {
  if (args == null) return { args: {} };
  if (typeof args !== 'object' || Array.isArray(args)) {
    return invalidTool(name, 'Tool arguments must be an object');
  }
  return { args };
}

function validateArguments(name, args, schema = {}) {
  if (args == null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    return invalidTool(name, 'Tool arguments must be an object');
  }

  const normalizedSchema = sanitizeInputSchema(schema);
  const prepared = { ...args };
  const properties = normalizedSchema.properties || {};
  for (const [key, property] of Object.entries(properties)) {
    if (prepared[key] === undefined && Object.prototype.hasOwnProperty.call(property, 'default')) {
      prepared[key] = property.default;
    }
  }

  const missing = [];
  for (const key of normalizedSchema.required || []) {
    if (prepared[key] === undefined || prepared[key] === null) missing.push(key);
  }
  if (missing.length) {
    return invalidTool(name, `Missing required argument${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}`);
  }
  return { args: prepared };
}

async function resolveAvailability(def, ctx = {}) {
  if (def.enabled === false) return { available: false, reason: 'Tool is disabled' };
  const checker = def.available || def.availability;
  try {
    if (typeof checker === 'function') {
      const result = await checker(ctx);
      return normalizeAvailability(result);
    }
    if (checker && typeof checker === 'object') {
      return normalizeAvailability(checker);
    }
  } catch (error) {
    return { available: false, reason: error?.message || 'Tool availability check failed' };
  }
  return { available: true, reason: '' };
}

function normalizeAvailability(value) {
  if (value === false) return { available: false, reason: 'Tool is unavailable' };
  if (value === true || value == null) return { available: true, reason: '' };
  if (typeof value === 'object') {
    return {
      available: value.available !== false,
      reason: value.reason || '',
    };
  }
  return { available: Boolean(value), reason: '' };
}

function matchesToolsets(def, ctx = {}) {
  const requested = nameList(ctx.toolsets || ctx.toolset);
  if (!requested.length) return true;
  const toolsets = nameList(def.toolsets || def.toolset);
  if (!toolsets.length) return true;
  return toolsets.some((toolset) => requested.includes(toolset));
}

function nameList(value) {
  if (!value) return [];
  const values = Array.isArray(value) ? value : String(value).split(',');
  return values
    .map((item) => String(item || '').trim().toLowerCase())
    .filter(Boolean);
}

function sanitizeInputSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const cloned = sanitizeSchemaNode(schema);
  if (!cloned.type) cloned.type = cloned.properties ? 'object' : 'object';
  if (cloned.type !== 'object') cloned.type = 'object';
  if (!cloned.properties || typeof cloned.properties !== 'object' || Array.isArray(cloned.properties)) {
    cloned.properties = {};
  }
  cloned.required = Array.isArray(cloned.required)
    ? cloned.required.filter((key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(cloned.properties, key))
    : [];
  return cloned;
}

function normalizeSideEffect(value) {
  const text = String(value || '').trim();
  return ['read', 'write', 'network', 'process', 'external'].includes(text) ? text : 'external';
}

function normalizeApproval(value) {
  const text = String(value || '').trim();
  return ['never', 'suggest', 'required'].includes(text) ? text : 'required';
}

function normalizeInterruptBehavior(value) {
  const text = String(value || '').trim();
  return text === 'cancel' ? 'cancel' : 'block';
}

function normalizeOutputPolicy(value) {
  const text = String(value || '').trim();
  return ['inline', 'artifact', 'synthesize'].includes(text) ? text : 'inline';
}

function compareToolNames(a, b) {
  return String(a?.name || '').localeCompare(String(b?.name || ''));
}

function sanitizeSchemaNode(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return {};
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (typeof value === 'function' || value === undefined) continue;
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      out.properties = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        out.properties[propName] = sanitizeSchemaNode(propSchema);
      }
      continue;
    }
    if (key === 'items') {
      out.items = sanitizeSchemaNode(value);
      continue;
    }
    if ((key === 'oneOf' || key === 'anyOf' || key === 'allOf') && Array.isArray(value)) {
      out[key] = value.map(sanitizeSchemaNode);
      continue;
    }
    try {
      out[key] = JSON.parse(JSON.stringify(value));
    } catch {
      out[key] = String(value);
    }
  }
  return out;
}

function bridgeDescription(kind, server, name, description) {
  const prefix = server ? `${kind} ${server}.${name}` : `${kind} ${name}`;
  return description ? `${prefix}: ${description}` : prefix;
}

function uniqueBridgeName(prefix, server, name, definitions, targets) {
  const base = compactToolName(`${prefix}${server ? `__${server}` : ''}__${name}`);
  const used = new Set([
    ...definitions.map((definition) => definition.name),
    ...targets.keys(),
  ]);
  if (!used.has(base)) return base;
  const hash = shortHash(`${prefix}:${server}:${name}`);
  return compactToolName(`${base}__${hash}`);
}

function compactToolName(value) {
  const cleaned = String(value || '')
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_{3,}/g, '__')
    || 'tool';
  if (cleaned.length <= 64) return cleaned;
  const hash = shortHash(cleaned);
  return `${cleaned.slice(0, 55)}_${hash}`;
}

function shortHash(value) {
  let hash = 5381;
  const text = String(value || '');
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash) ^ text.charCodeAt(i);
  }
  return (hash >>> 0).toString(36).slice(0, 8);
}

function safeLocalTools() {
  try {
    return require('../tools/local-tools');
  } catch {
    return null;
  }
}

function createDefaultSessionIndex() {
  const { CodingSessionIndex } = require('./session-index');
  return new CodingSessionIndex();
}

module.exports = {
  ToolRegistry,
  SKILL_HOT_SET_MAX,
  SKILL_DEFINITION_BYTE_CEILING,
  SKILL_NAME_MAX_CHARS,
  SKILL_DESCRIPTION_MAX_CHARS,
  selectHotSkills,
  skillSearchDefinition, inferSideEffect, // inferSideEffect: class gate
  normalizeDefinition,
  publicDefinition,
  toolSpec,
  auditToolNames,
  PROVIDER_TOOL_NAME_RE,
  invalidTool,
  normalizeMcpToolList,
  normalizeSkillList,
  compactToolName,
  sanitizeInputSchema,
  validateArguments,
  matchesToolsets,
  compareToolNames,
  sessionSearchDefinition,
  sessionLoadDefinition,
  loadSkillDefinition,
};
