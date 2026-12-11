'use strict';

// Verbatim-moved out of handleMemdaApi
// (api-memda.js) — the routes that serve the Skills surface: list (GET
// /skills), the `enabled` toggle (PUT, kept for the phone app, and PATCH), the
// lifecycle actions (archive/restore/run/trigger), the execution reads
// (list/detail/artifact), the read-only catalog reads (installed, slash-menu,
// search, suggestions, claude-code, templates, single-skill) and registry sync.
// Deleted the routes only the legacy Skills UI used — install,
// import, create-file, `:id/validate`, `:id/config`, `:id/source` (GET+PUT) and
// `:id/export` — so the surface is a SKILL.md folder with an enabled state and
// an execution history, and nothing else.
//
// Deps injected per-call from api-memda.js's module state (same
// pattern as handleListeningApi's { brain, ensureBrainInit }) — no circular
// require back onto api-memda.js. lastSkillOwnershipPlan is read through a
// getter (deps.getLastSkillOwnershipPlan) because this handler mutates it
// (via deps.syncOwnedSkillsForApi) and then re-reads the fresh value within
// the same request — a plain snapshot value would still see the stale plan.
const path = require('path');
const fsp = require('node:fs/promises');
const { jsonResponse, readBody } = require('./api-utils');

// How many executions the view lists per Memda skill.
const EXECUTIONS_PER_SKILL = 20;

/**
 * One execution row, reduced to what the Skills view shows: the id, the
 * start/finish instants, the status and the error class. `skill_executions`
 * stores `created_at` (TEXT) plus `duration_ms`, so the finish instant is
 * derived — the row never carries a separate finished_at.
 */
function executionSummary(row) {
  // `created_at` defaults to SQLite datetime('now'): UTC with no zone suffix,
  // which Date.parse would read as local time.
  const created = String((row && row.created_at) || '');
  const startedAtMs = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(created) ? `${created.replace(' ', 'T')}Z` : created);
  const durationMs = Number(row && row.duration_ms);
  const hasStart = Number.isFinite(startedAtMs);
  const hasDuration = Number.isFinite(durationMs) && durationMs >= 0;
  return {
    id: row && row.id,
    status: (row && row.status) || 'unknown',
    error_class: (row && row.error_class) || null,
    duration_ms: hasDuration ? durationMs : null,
    started_at_ms: hasStart ? startedAtMs : null,
    finished_at_ms: hasStart && hasDuration ? startedAtMs + durationMs : null,
  };
}

/**
 * Claude Code's own skills, READ-ONLY: the folder `~/.claude/skills`
 * holds one directory per skill with a SKILL.md whose frontmatter carries the
 * name and description. Names and descriptions only — never bodies, never a
 * write. `homeDir` is a test seam; production resolves HOME at call time, not at
 * module load, so a test that rewrites HOME between files is not pinned to the
 * real one. The directory itself comes from the allowlisted Claude Code reader
 * — this file never names the `.claude` segment.
 */
async function listClaudeCodeSkills(homeDir) {
  const { claudeSkillsDir } = require('../skills/claude-code-reader');
  const dir = claudeSkillsDir(homeDir);
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (error) {
    // expected: readdir of ~/.claude/skills — ENOENT (Claude Code not installed)
    // or EACCES; either way there are no Claude Code skills to list.
    return [];
  }
  const { parseSkillMd } = require('../skills/skill-loader');
  const skills = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(dir, entry.name, 'SKILL.md');
    let content;
    try {
      content = await fsp.readFile(file, 'utf8');
    } catch (error) {
      // expected: readFile of one SKILL.md — ENOENT when the directory is not a
      // skill folder (or a dangling symlink) and EACCES when it is unreadable;
      // that one entry is skipped and the rest of the folder is still listed.
      continue;
    }
    let meta = null;
    try { meta = parseSkillMd(content); } catch (error) {
      // expected: a malformed frontmatter block in one user-authored SKILL.md;
      // the entry still lists under its directory name with no description.
      meta = null;
    }
    const parsed = meta && meta.meta && typeof meta.meta === 'object' ? meta.meta : {};
    skills.push({
      name: String(parsed.name || entry.name),
      description: String(parsed.description || '').slice(0, 300),
      dir: entry.name,
    });
  }
  skills.sort((a, b) => a.name.localeCompare(b.name));
  return skills;
}

function handleSkillsApi(req, res, url, deps) {
  const {
    apiReadErrorBody,
    apiReadErrorStatus,
    brain,
    ensureBrainInit,
    errorSink,
    execFileAsync,
    _invalidateSkillSnapshot,
    mergeSkillApiMetadata,
    mergeSkillCatalogForApi,
    parseLimit,
    projectedListResponse,
    readBrain,
    respondWithApiRead,
    skillCatalogCounts,
    syncOwnedSkillsForApi,
    tagDispatch,
    writeBrain,
  } = deps;
  const p = url.pathname;
  const m = req.method;
  const params = url.searchParams;

  // GET /api/memda/skills/ownership-report
  if (p === '/api/memda/skills/ownership-report' && m === 'GET') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    (async () => {
      try {
        await syncOwnedSkillsForApi();
        const rows = await readBrain('listSkillsMeta', [{}]);
        const archived = rows
          .filter(skill => skill.archived_at)
          .map(skill => ({
            name: skill.name,
            reason: skill.archive_reason,
            at: skill.archived_at,
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
        jsonResponse(res, {
          archived,
          repair: deps.getLastSkillOwnershipPlan().repair || [],
          shadowed: deps.getLastSkillOwnershipPlan().shadowed || [],
          skipped: deps.getLastSkillOwnershipPlan().skipped || [],
        });
      } catch (error) {
        jsonResponse(res, apiReadErrorBody(error), apiReadErrorStatus(error));
      }
    })();
    return true;
  }

  // GET /api/memda/skills
  if (p === '/api/memda/skills' && m === 'GET') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    (async () => { try {
      const enabled = params.get('enabled');
      const filter = enabled !== null ? { enabled: parseInt(enabled) } : {};

      let filesystemEntries = [];
      try {
        filesystemEntries = (await syncOwnedSkillsForApi()).entries;
      } catch (syncErr) {
        console.warn('[api-memda] Skill sync error:', syncErr.message);
      }

      const dbSkills = await readBrain('listSkillsMeta', [filter]);
      const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const executionStats = await readBrain('listSkillExecutionStats', [{ since }]);
      const allDecisions = await readBrain('listSkillLastDecisions');
      let mcpConfigs = {};
      try {
        mcpConfigs = require('../skills/mcp-client').loadMcpConfigs();
      } catch (configError) {
        console.warn(`[api-memda] Could not load MCP config for skill requirements: ${configError.message}`);
      }
      const truncated = dbSkills.truncated === true || dbSkills[0]?.truncated === true;
      const projectedRemaining = Number(
        dbSkills.projected_remaining ?? dbSkills[0]?.projected_remaining ?? 0,
      );
      const data = mergeSkillCatalogForApi({
        dbSkills,
        entries: filesystemEntries,
        decisions: allDecisions,
        executionStats,
        mcpConfigs,
        enabled: enabled !== null ? parseInt(enabled) : undefined,
      });
      // The view shows the last 20 executions of each Memda skill (with the
      // error class) and which jobs run it. A filesystem-only entry
      // (`filesystem:<source>:<name>`) has no DB row, so it has neither; a job
      // matches a skill by NAME — `jobs.action_ref` is the skill name, not its id.
      const jobs = await readBrain('listJobs', [{ includeDisabled: true }]);
      const jobsBySkillName = new Map();
      for (const job of jobs || []) {
        if (!job || job.action_kind !== 'skill' || !job.action_ref) continue;
        const key = String(job.action_ref);
        const list = jobsBySkillName.get(key) || [];
        list.push({ id: job.id, name: job.name });
        jobsBySkillName.set(key, list);
      }
      for (const skill of data) {
        skill.used_by_jobs = jobsBySkillName.get(String(skill.name)) || [];
        skill.executions = String(skill.id).startsWith('filesystem:')
          ? []
          : (await readBrain('listSkillExecutions', [{
            skill_id: skill.id,
            limit: EXECUTIONS_PER_SKILL,
          }]) || []).map(executionSummary);
      }
      jsonResponse(res, {
        data,
        counts: skillCatalogCounts(data),
        ...(truncated ? { truncated: true, projected_remaining: projectedRemaining } : {}),
      });
    } catch (e) {
      jsonResponse(res, apiReadErrorBody(e), apiReadErrorStatus(e));
    } })();
    return true;
  }

  // POST /api/memda/skills
  if (p === '/api/memda/skills' && m === 'POST') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    readBody(req).then(async body => {
      try {
        if (!body.name) {
          jsonResponse(res, { error: 'name is required' }, 400);
          return;
        }
        const { deriveTriggerType } = require('../skills/skill-ownership');
        const trigger = deriveTriggerType({
          trigger: body.trigger || (body.trigger_type ? { type: body.trigger_type } : {}),
        });
        const result = await writeBrain('insertSkill', [{
          name: body.name,
          description: body.description,
          tool_definitions: body.tool_definitions ? (typeof body.tool_definitions === 'string' ? body.tool_definitions : JSON.stringify(body.tool_definitions)) : undefined,
          trigger_type: trigger.trigger_type,
          trigger_config: body.trigger_config
            ? (typeof body.trigger_config === 'string' ? body.trigger_config : JSON.stringify(body.trigger_config))
            : trigger.trigger_config,
          prompt_template: body.prompt_template,
        }]);
        _invalidateSkillSnapshot();
        jsonResponse(res, { data: { id: result.id } }, 201);
      } catch (e) {
        jsonResponse(res, { error: e.message }, 400);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  // GET /api/memda/skills/suggestions
  if (p === '/api/memda/skills/suggestions' && m === 'GET') {
    try {
      const { suggestSkillsFromClaudeCode, syncSkillReferences, checkImportedSkillUpdates } = require('../skills/claude-code-reader');
      const data = suggestSkillsFromClaudeCode();
      jsonResponse(res, { data });
      // Sync skill references (non-blocking, after response). Calls the
      // sliced/async variant directly — not a setImmediate wrapper around a bare call.
      setImmediate(() => { syncSkillReferences().catch(() => { /* expected: best-effort background sync; per-skill failures already handled in _syncOneSkillReference */ }); });
      setImmediate(() => { checkImportedSkillUpdates().catch((error) => { errorSink.report('api-memda', 'check_imported_skill_updates', error); }); });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    return true;
  }

  // PUT /api/memda/skills/:id
  const skillUpdateMatch = p.match(/^\/api\/memda\/skills\/([^/]+)$/);
  if (skillUpdateMatch && m === 'PUT') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    readBody(req).then(async body => {
      try {
        const updates = {};
        if (body.name !== undefined) updates.name = body.name;
        if (body.description !== undefined) updates.description = body.description;
        if (body.tool_definitions !== undefined) updates.tool_definitions = typeof body.tool_definitions === 'string' ? body.tool_definitions : JSON.stringify(body.tool_definitions);
        if (body.trigger_type !== undefined) updates.trigger_type = body.trigger_type;
        if (body.trigger_config !== undefined) updates.trigger_config = typeof body.trigger_config === 'string' ? body.trigger_config : JSON.stringify(body.trigger_config);
        if (body.prompt_template !== undefined) updates.prompt_template = body.prompt_template;
        if (body.enabled !== undefined) {
          updates.enabled = body.enabled;
          // Re-enabling clears auto-disable state — otherwise the dispatcher
          // would still emit reason='auto_disabled' next tick and the UI
          // would show "skipped: auto_disabled" on a freshly re-enabled skill.
          if (body.enabled) {
            updates.auto_disabled_at = null;
            updates.auto_disabled_reason = null;
          }
        }
        await writeBrain('updateSkill', [skillUpdateMatch[1], updates]);
        _invalidateSkillSnapshot();
        jsonResponse(res, { data: { ok: true } });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 400);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  // PATCH /api/memda/skills/:id — the enabled toggle, and nothing else.
  // A skill is a SKILL.md folder with an enabled state and an execution history
  // Every other field the legacy PUT accepted belonged to an editor the
  // redesign deleted.
  if (skillUpdateMatch && m === 'PATCH') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    readBody(req).then(async body => {
      try {
        if (!body || body.enabled === undefined) {
          return jsonResponse(res, { error: 'enabled is required' }, 400);
        }
        const id = decodeURIComponent(skillUpdateMatch[1]);
        const skill = await readBrain('getSkill', [id]);
        if (!skill) return jsonResponse(res, { error: 'Skill not found' }, 404);
        const enabled = body.enabled ? 1 : 0;
        const updates = { enabled };
        // Re-enabling clears auto-disable state — otherwise the dispatcher would
        // still emit reason='auto_disabled' next tick (same rule as the PUT above).
        if (enabled) {
          updates.auto_disabled_at = null;
          updates.auto_disabled_reason = null;
        }
        await writeBrain('updateSkill', [id, updates]);
        _invalidateSkillSnapshot();
        jsonResponse(res, { data: { ok: true, id, enabled } });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 400);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  // POST /api/memda/skills/:id/archive
  const skillArchiveMatch = p.match(/^\/api\/memda\/skills\/([^/]+)\/archive$/);
  if (skillArchiveMatch && m === 'POST') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    readBody(req).then(async body => {
      try {
        const id = decodeURIComponent(skillArchiveMatch[1]);
        const skill = await readBrain('getSkill', [id]);
        if (!skill) return jsonResponse(res, { error: 'Skill not found' }, 404);
        const archivedAt = new Date().toISOString();
        await writeBrain('updateSkill', [id, {
          enabled: 0,
          archived_at: archivedAt,
          archive_reason: String(body.reason || 'manual_archive').slice(0, 200),
          restore_enabled: Number(skill.enabled || 0) ? 1 : 0,
        }]);
        _invalidateSkillSnapshot();
        jsonResponse(res, { data: { ok: true, id, archived_at: archivedAt } });
      } catch (error) {
        jsonResponse(res, { error: error.message }, 400);
      }
    }).catch(error => jsonResponse(res, { error: error.message }, 400));
    return true;
  }

  // POST /api/memda/skills/:id/restore
  const skillRestoreMatch = p.match(/^\/api\/memda\/skills\/([^/]+)\/restore$/);
  if (skillRestoreMatch && m === 'POST') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    (async () => {
      try {
        const id = decodeURIComponent(skillRestoreMatch[1]);
        const skill = await readBrain('getSkill', [id]);
        if (!skill) return jsonResponse(res, { error: 'Skill not found' }, 404);
        const enabled = skill.restore_enabled === null || skill.restore_enabled === undefined
          ? Number(skill.enabled || 0)
          : Number(skill.restore_enabled);
        await writeBrain('updateSkill', [id, {
          enabled: enabled ? 1 : 0,
          archived_at: null,
          archive_reason: null,
          restore_enabled: null,
        }]);
        _invalidateSkillSnapshot();
        jsonResponse(res, { data: { ok: true, id, enabled: enabled ? 1 : 0 } });
      } catch (error) {
        jsonResponse(res, { error: error.message }, 400);
      }
    })();
    return true;
  }

  // POST /api/memda/skills/:name/trigger — authenticated webhook trigger
  // for skills with trigger_type='webhook'. External unauthenticated webhook
  // ingress is /api/memda/webhook; direct skill execution still requires
  // localhost or the shared Memda bearer token.
  const skillTriggerMatch = p.match(/^\/api\/memda\/skills\/([^/]+)\/trigger$/);
  if (skillTriggerMatch && m === 'POST') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    const skillName = decodeURIComponent(skillTriggerMatch[1]);
    Promise.all([readBrain('getSkillByName', [skillName]), readBody(req)]).then(async ([skill, body]) => {
      try {
        if (!skill) return jsonResponse(res, { error: 'Skill not found: ' + skillName }, 404);
        if (skill.trigger_type !== 'webhook') {
          return jsonResponse(res, { error: `Skill "${skillName}" is not webhook-triggered (trigger_type=${skill.trigger_type})` }, 400);
        }
        const { getTrigger } = require('../skills/trigger-registry');
        const handler = getTrigger('webhook');
        if (!handler || typeof handler.dispatch !== 'function') {
          return jsonResponse(res, { error: 'Webhook trigger handler not registered' }, 500);
        }
        const result = await handler.dispatch(skill, body);
        jsonResponse(res, { data: result });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  // POST /api/memda/skills/:id/run — tries DB skill first, then installed (filesystem) skill
  const skillRunMatch = p.match(/^\/api\/memda\/skills\/([^/]+)\/run$/);
  if (skillRunMatch && m === 'POST') {
    (async () => {
    // Try DB-based skill by ID first
    if (brain && ensureBrainInit()) {
      const dbSkill = await readBrain('getSkill', [skillRunMatch[1]]);
      if (dbSkill) {
        const { runSkill } = require('../skills/skill-executor');
        // Tag dispatch_source so telemetry can distinguish
        // scheduled cron runs from manual UI button runs (tagDispatch validates it).
        runSkill(dbSkill, { decision_reason: 'manual_run', dispatch_source: tagDispatch('manual_api') }).then(result => {
          jsonResponse(res, { data: result });
        }).catch(e => {
          jsonResponse(res, { error: e.message }, 500);
        });
        return;
      }
    }
    // Fall through to installed (filesystem) skill by name
    const requestedSkillId = decodeURIComponent(skillRunMatch[1]);
    const skillName = requestedSkillId.startsWith('filesystem:')
      ? requestedSkillId.split(':').slice(2).join(':')
      : requestedSkillId;
    const { findSkill } = require('../skills/skill-loader');
    const installedSkill = findSkill(skillName);
    if (!installedSkill) return jsonResponse(res, { error: 'Skill not found: ' + skillName }, 404);

    readBody(req).then(async body => {
      const startTime = Date.now();
      try {
        if (installedSkill.execution === 'script') {
          const entryPath = require('path').resolve(installedSkill.dir, installedSkill.entry || 'run.js');
          const scriptArgs = body.args || installedSkill.args || [];
          const env = {
            ...process.env,
            MEMDA_SKILL_CONFIG: JSON.stringify(body.config || installedSkill.config || {}),
            // Same inherited-daemon-role hazard as skills/script-skill-runner.js.
            MEMDA_BRAIN_OPEN: 'readonly',
            MEMDA_SKILL_DIR: installedSkill.dir,
            MEMDA_DATA_DIR: brain ? brain.DATA_DIR : '',
          };
          const { stdout } = await execFileAsync('node', [entryPath, ...scriptArgs], {
            env,
            timeout: 120000,
            encoding: 'utf8',
            maxBuffer: 5 * 1024 * 1024,
          });
          const duration_ms = Date.now() - startTime;
          jsonResponse(res, { data: { result: stdout.trim(), duration_ms } });
        } else {
          const duration_ms = Date.now() - startTime;
          jsonResponse(res, { data: { mode: 'agent', instructions: installedSkill.body, config: installedSkill.config, duration_ms } });
        }
      } catch (e) {
        const duration_ms = Date.now() - startTime;
        jsonResponse(res, { error: e.message, data: { duration_ms } }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, Number(e.statusCode) || 400));
    })().catch(e => jsonResponse(res, { error: e.message }, 500));
    return true;
  }

  // GET /api/memda/skills/:id/executions
  const skillExecMatch = p.match(/^\/api\/memda\/skills\/([^/]+)\/executions$/);
  if (skillExecMatch && m === 'GET') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    try {
      const limit = parseLimit(params, 20);
      return respondWithApiRead(
        res,
        readBrain('listSkillExecutions', [{
          skill_id: skillExecMatch[1],
          limit,
          view: 'meta',
        }]),
        projectedListResponse,
      );
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    return true;
  }

  // GET /api/memda/skills/:id/executions/:eid/artifact — the stored failure
  // body / captured output for one execution (run-artifacts; the
  // storage-minimization split: the row carries only artifact_path). 404 once the
  // artifact has been pruned, exactly like /jobs/:id/runs/:rid/artifact.
  const skillExecArtifactMatch = p.match(/^\/api\/memda\/skills\/([^/]+)\/executions\/([^/]+)\/artifact$/);
  if (skillExecArtifactMatch && m === 'GET') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    const [, skillId, executionId] = [null, decodeURIComponent(skillExecArtifactMatch[1]), decodeURIComponent(skillExecArtifactMatch[2])];
    Promise.resolve(readBrain('getSkillExecution', [executionId])).then(execution => {
      // An execution id is not a capability: it must belong to the skill in the path.
      if (!execution || execution.skill_id !== skillId || !execution.artifact_path) {
        return jsonResponse(res, { error: 'not_found', message: `no artifact for execution ${executionId}` }, 404);
      }
      let text = null;
      try {
        text = require('../lib/run-artifacts').readRunArtifact(execution.artifact_path);
      } catch (error) {
        // readRunArtifact refuses a path outside the artifacts root — a 404 for
        // the caller, and a real finding in the log.
        console.warn(`[skills-api] artifact read refused for ${executionId}: ${error && error.message}`); // REPORT: the response is a 404 either way; the refusal would otherwise be invisible
        return jsonResponse(res, { error: 'not_found', message: `no artifact for execution ${executionId}` }, 404);
      }
      if (text == null) {
        return jsonResponse(res, { error: 'not_found', message: `no artifact for execution ${executionId}` }, 404);
      }
      return jsonResponse(res, { text });
    }).catch(error => jsonResponse(res, apiReadErrorBody(error), apiReadErrorStatus(error)));
    return true;
  }

  // GET /api/memda/skills/:skillId/executions/:executionId — FULL single execution.
  const skillExecDetailMatch = p.match(/^\/api\/memda\/skills\/([^/]+)\/executions\/([^/]+)$/);
  if (skillExecDetailMatch && m === 'GET') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    return respondWithApiRead(
      res,
      Promise.resolve(readBrain('getSkillExecution', [decodeURIComponent(skillExecDetailMatch[2])]))
        .then(execution => {
          if (!execution || execution.skill_id !== decodeURIComponent(skillExecDetailMatch[1])) {
            const error = new Error('Skill execution not found');
            error.code = 'MEMDA_SKILL_EXECUTION_NOT_FOUND';
            throw error;
          }
          return execution;
        }),
      data => ({ data }),
    );
  }

  // --- Installed Skills (filesystem-based) ---

  // GET /api/memda/skills/claude-code — Claude Code's own skills, read-only
  // A fixed one-segment path, so it must be matched before the
  // `/skills/:id` fallbacks below.
  if (p === '/api/memda/skills/claude-code' && m === 'GET') {
    (async () => {
      try {
        jsonResponse(res, { data: await listClaudeCodeSkills() });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    })();
    return true;
  }

  // GET /api/memda/skills/installed
  if (p === '/api/memda/skills/installed' && m === 'GET') {
    try {
      const { loadAllSkills } = require('../skills/skill-loader');
      const data = loadAllSkills().map(s => ({
        name: s.name,
        description: s.description,
        version: s.version,
        execution: s.execution,
        entry: s.entry,
        args: s.args,
        author: s.author,
        trigger: s.trigger,
        config: s.config,
        tags: s.tags,
        permissions: s.permissions,
        source: s.source,
      }));
      jsonResponse(res, { data });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    return true;
  }

  // GET /api/memda/skills/slash-menu — compact skill catalog for slash command UI.
  if (p === '/api/memda/skills/slash-menu' && m === 'GET') {
    try {
      const { loadAllSkills } = require('../skills/skill-loader');
      const q = String(params.get('q') || '').toLowerCase().trim();
      let skills = loadAllSkills().map(s => ({
        name: s.name,
        description: s.description || '',
        invocation: s.invocation || null,
        source: s.source || '',
        tags: s.tags || [],
      })).filter(s => s.invocation || s.name);
      if (q) {
        skills = skills.filter(s => (
          String(s.name || '').toLowerCase().includes(q)
          || String(s.description || '').toLowerCase().includes(q)
          || String(s.invocation || '').toLowerCase().includes(q)
        ));
      }
      jsonResponse(res, { data: skills.slice(0, 100), total: skills.length });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    return true;
  }

  // POST /api/memda/skills/registry/sync — sync remote registry skills into ~/.memda/registry-skills.
  if (p === '/api/memda/skills/registry/sync' && m === 'POST') {
    readBody(req).then(async body => {
      const { fetchSkillRegistry } = require('../skills/skill-registry-fetch');
      const result = await fetchSkillRegistry({ registryUrl: body.registryUrl || body.registry_url || body.url });
      jsonResponse(res, { data: result });
    }).catch(e => jsonResponse(res, { error: e.message }, Number(e.statusCode) || 400));
    return true;
  }

  // GET /api/memda/skills/search?q=...
  if (p === '/api/memda/skills/search' && m === 'GET') {
    try {
      const { searchSkills } = require('../skills/skill-loader');
      const q = params.get('q') || '';
      const data = searchSkills(q).map(s => ({
        name: s.name,
        description: s.description,
        version: s.version,
        execution: s.execution,
        tags: s.tags,
        source: s.source,
      }));
      jsonResponse(res, { data });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    return true;
  }

  // DELETE /api/memda/skills/:id — compatibility alias for reversible
  // archive. Skill rows and source files are never hard-deleted.
  const skillDeleteMatch = p.match(/^\/api\/memda\/skills\/([^/]+)$/);
  if (skillDeleteMatch && m === 'DELETE') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    (async () => {
    try {
      const id = decodeURIComponent(skillDeleteMatch[1]);
      const skill = await readBrain('getSkill', [id]);
      if (!skill) return jsonResponse(res, { error: 'Skill not found' }, 404);
      const archivedAt = new Date().toISOString();
      await writeBrain('updateSkill', [id, {
        enabled: 0,
        archived_at: archivedAt,
        archive_reason: 'legacy_delete_request',
        restore_enabled: Number(skill.enabled || 0) ? 1 : 0,
      }]);
      _invalidateSkillSnapshot();
      jsonResponse(res, { data: { ok: true, archived: skill.name, archived_at: archivedAt } });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 400);
    }
    })();
    return true;
  }

  // GET /api/memda/skills/templates — list available starter templates
  if (p === '/api/memda/skills/templates' && m === 'GET') {
    (async () => {
    try {
      const tplDir = path.join(__dirname, '..', 'skills', '_templates');
      const templates = [];
      let templateFiles = [];
      try { templateFiles = await fsp.readdir(tplDir); } catch { /* expected: readdir of skills/_templates — ENOENT when the bundle ships without templates; the response lists templates:[] */ }
      if (templateFiles.length) {
        for (const file of templateFiles) {
          if (!file.endsWith('.md')) continue;
          const content = await fsp.readFile(path.join(tplDir, file), 'utf8');
          const { parseSkillMd } = require('../skills/skill-loader');
          const parsed = parseSkillMd(content);
          templates.push({
            id: file.replace('.md', ''),
            name: parsed?.meta?.name || file.replace('.md', ''),
            description: parsed?.meta?.description || '',
            execution: parsed?.meta?.execution || 'agent',
            trigger: parsed?.meta?.trigger?.type || 'manual',
            content,
          });
        }
      }
      jsonResponse(res, { data: templates });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    })();
    return true;
  }

  // GET /api/memda/skills/:id — FULL single-item view for body-bearing editors.
  // Keep this after fixed one-segment routes such as /skills/templates.
  const skillGetMatch = p.match(/^\/api\/memda\/skills\/([^/]+)$/);
  if (skillGetMatch && m === 'GET') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    (async () => {
      try {
        const id = decodeURIComponent(skillGetMatch[1]);
        const skill = await readBrain('getSkill', [id]);
        if (!skill) return jsonResponse(res, { error: 'Skill not found' }, 404), true;
        const allDecisions = await readBrain('listSkillLastDecisions');
        return jsonResponse(res, {
          data: mergeSkillApiMetadata(skill, allDecisions[skill.name]),
        }), true;
      } catch (error) {
        return jsonResponse(res, apiReadErrorBody(error), apiReadErrorStatus(error)), true;
      }
    })();
    return true;
  }

  return false;
}

module.exports = {
  handleSkillsApi,
  // Exported for the route test: the Claude Code skills reader is the one
  // piece here with a filesystem seam, and driving it directly keeps the test off
  // the real ~/.claude/skills.
  listClaudeCodeSkills,
  executionSummary,
};
