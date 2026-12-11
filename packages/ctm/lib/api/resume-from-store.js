'use strict';

// POST /api/session/resume-from-store.
// Body { ctmSessionId, provider }. Builds the resume context in the read pool (never on the main
// thread), writes a NEW transcript with a random id, records it in session_resume_lineage and
// attaches it to the SAME CTM session as the source. Replaces the deterministic
// lib/history-fork.js route. GET /api/session/resume-rung is the ladder's answer for the card
// and POST /api/session/restore-transcript (the card's restore action).

const crypto = require('node:crypto');
const path = require('node:path');

const { registerApiRoutes } = require('../api-router');
const { dispatchOwnerMutation } = require('../owner-mutation-disposition');
const { buildResumeContextOffThread, resolveResumeRungOffThread } = require('../resume-from-store-client');
const { writeClaudeTranscript, writeCodexRollout, registerCodexThread, uuidV7 } = require('../resume-transcript-writers');
const codexPaths = require('../codex-paths');
const { recordResumeLineage } = require('../resume-lineage');
const { restoreSucceeded, restoreFailureCode, claudeResumeTargetPath } = require('../resume-rung-enrich');

let _deps = null;

function configure(deps = {}) {
  _deps = { ...deps };
}

function _firstText(...values) {
  for (const value of values) {
    const text = String(value || '').trim();
    if (text) return text;
  }
  return '';
}

async function handleResumeFromStore(req, res, deps = _deps) {
  const send = deps.sendJsonResponse;
  let body;
  try {
    body = await deps.readJsonRequestBody(req);
  } catch (error) {
    return send(res, 400, { error: 'invalid_body', message: String(error && error.message || error) });
  }
  const ctmSessionId = String((body && body.ctmSessionId) || '').trim();
  if (!ctmSessionId) return send(res, 400, { error: 'ctmSessionId is required' });
  const recoveryBlock = deps.recoveryAdmission?.(ctmSessionId);
  if (recoveryBlock) return send(res, 409, recoveryBlock);
  const db = deps.db;
  const identity = db.getSessionIdentity(ctmSessionId);
  if (!identity || !identity.ctm) return send(res, 404, { error: 'session_not_found' });
  const ctm = identity.ctm;
  const agent = identity.primaryAgent || {};
  // An explicit body provider wins; otherwise the session's own primary agent decides (a Codex
  // session must never get a Claude preface); only a session with no known agent falls to claude.
  const provider = String((body && body.provider) || agent.provider || ctm.provider || 'claude').trim().toLowerCase();
  if (provider !== 'claude' && provider !== 'codex') return send(res, 400, { error: 'unsupported_provider' });
  const cwd = _firstText(ctm.cwd, ctm.project_path, agent.project_path, body.cwd);
  if (!cwd) return send(res, 409, { error: 'no_cwd', message: 'No working directory is known for this session.' });

  // The rebuild is proven safe, never assumed. Ask the resume
  // ladder -- exactly as the resume-rung route does -- whether the original transcript is still on
  // this machine, and refuse the lossy reconstruction when it is. Only the ladder's refusal to
  // answer (a throw) refuses too; an unrecognized rung is not evidence of an intact transcript.
  try {
    const resolve = deps.resolveResumeRung || resolveResumeRungOffThread;
    const ladder = await resolve({ ..._ladderInput(identity, ctm.id, provider), dbPath: deps.getDbPath(), trashRoot: deps.trashRoot });
    const rung = String((ladder && ladder.rung) || '');
    if ((rung === 'native' && ladder.offerStoreFirst !== true) || rung === 'restore' || rung === 'trash') {
      return send(res, 409, {
        error: 'native_transcript_available',
        rung,
        message: 'The original transcript is still on this machine. Resume the session instead.',
      });
    }
  } catch (error) {
    // HANDLE: the ladder could not answer (read pool down, probes failed). Refuse rather than
    // reconstruct on a guess; the card's "Check again" re-asks.
    console.error('[resume-from-store] rung check failed:', String((error && error.message) || error));
    return send(res, 409, {
      error: 'rung_unknown',
      message: 'CTM could not check whether the original transcript still exists. Try again.',
    });
  }

  try {
    const build = deps.buildResumeContext || buildResumeContextOffThread;
    const plan = await build({ dbPath: deps.getDbPath(), ctmSessionId: ctm.id });
    const messages = Array.isArray(plan && plan.messages) ? plan.messages : [];
    if (!messages.some((m) => m.role === 'user')) {
      return send(res, 409, {
        error: 'no_history',
        message: 'No stored conversation text is available to seed a new session.',
      });
    }

    const model = _firstText(agent.model);
    if (provider === 'codex') {
      const threadId = (deps.randomUUIDv7 || uuidV7)();
      const codexHome = deps.codexHome || codexPaths.codexHome(deps.homeDir);
      const written = await (deps.writeCodexRollout || writeCodexRollout)({ messages }, {
        cwd, cliVersion: _firstText(deps.getCodexCliVersion ? await deps.getCodexCliVersion() : ''), threadId, codexHome,
      });
      await recordResumeLineage(db, {
        agentSessionId: threadId, provider: 'codex', sourceCtmSessionId: ctm.id,
        sourceAgentSessionId: _firstText(identity.primary_agent_session_id),
        seedPath: written.rolloutPath, seedBytes: written.seedBytes, seedSha256: written.seedSha256, coverage: plan.coverage,
      });
      let registered = false;
      let registerError = '';
      try {
        await (deps.registerCodexThread || registerCodexThread)(threadId, { codexHome, baseEnv: deps.codexBaseEnv || {} });
        registered = true;
      } catch (error) {
        // Codex's own read-repair registers the thread on resume; the launch gate is unchanged.
        registerError = String(error && error.message || error);
        console.error('[resume-from-store] codex thread registration failed:', registerError);
      }
      await dispatchOwnerMutation(db, 'upsertAgentSessionIdentity', [threadId, {
        provider: 'codex', jsonlPath: written.rolloutPath, projectPath: cwd, model, ctmSessionId: ctm.id,
        firstMessage: _firstText(agent.first_message, ctm.title).slice(0, 200),
        userMsgCount: messages.filter((m) => m.role === 'user').length,
      }], 'resume-from-store identity');
      const body = { agentSessionId: threadId, path: written.rolloutPath, coverage: plan.coverage, cwd, registered };
      if (!registered) body.registerError = registerError;
      return send(res, 200, body);
    }

    const agentSessionId = (deps.randomUUID || crypto.randomUUID)();
    const written = await (deps.writeClaudeTranscript || writeClaudeTranscript)({ messages }, {
      cwd,
      version: deps.getClaudeVersion ? await deps.getClaudeVersion() : '',
      gitBranch: _firstText(agent.git_branch),
      sessionId: agentSessionId,
      homeDir: deps.homeDir,
      claudeConfigDir: deps.claudeConfigDir,
    });

    // Lineage first: once the importer sees the new file it must already find the seed record.
    await recordResumeLineage(db, {
      agentSessionId,
      provider: 'claude',
      sourceCtmSessionId: ctm.id,
      sourceAgentSessionId: _firstText(identity.primary_agent_session_id),
      seedPath: written.jsonlPath,
      seedBytes: written.seedBytes,
      seedSha256: written.seedSha256,
      coverage: plan.coverage,
    });

    // ctmSessionId is passed explicitly so the new agent session belongs to the SOURCE's
    // CTM session; the upsert stores it verbatim for a new row.
    await dispatchOwnerMutation(db, 'upsertAgentSessionIdentity', [agentSessionId, {
      provider: 'claude',
      jsonlPath: written.jsonlPath,
      projectPath: cwd,
      model,
      ctmSessionId: ctm.id,
      firstMessage: _firstText(agent.first_message, ctm.title).slice(0, 200),
      userMsgCount: messages.filter((m) => m.role === 'user').length,
    }], 'resume-from-store identity');

    return send(res, 200, { agentSessionId, path: written.jsonlPath, coverage: plan.coverage, cwd });
  } catch (error) {
    const code = error && error.code;
    if (code === 'lineage_table_missing') return send(res, 500, { error: 'lineage_table_missing' });
    if (code === 'seed_too_large') return send(res, 413, { error: 'seed_too_large' });
    if (code === 'CTM_READ_POOL_INACTIVE' || code === 'QUEUE_FULL' || code === 'CTM_READ_POOL_REQUEST_EXPIRED') {
      return send(res, 503, { error: 'store_busy', code });
    }
    console.error('[resume-from-store] failed:', error);
    return send(res, 500, { error: 'resume_from_store_failed', message: String(error && error.message || error) });
  }
}

/**
 * FORK the cached
 * conversation of `sourceCtmSessionId` into a NEW local session — "start the same session here".
 *
 * It is the SAME machinery as the route above (read the store off-thread, write the seed with the one
 * provider writer, record lineage), pointed at a new CTM session instead of the source: the brief is
 * explicit that a second transcript rebuilder must not exist, so every step here is a call into a
 * helper `handleResumeFromStore` already uses. What is deliberately NOT here is the resume ladder: the
 * ladder answers "is the ORIGINAL transcript still on THIS machine", and for a session that lives on
 * another machine the only thing this machine has is the cached conversation — which is exactly what
 * the owner asked to continue from.
 *
 * The source session is not touched: no row of it changes, it stays a plain non-member session,
 * and the new session owns the fresh provider id.
 * @param {{sourceCtmSessionId:string, cwd?:string, provider?:string, title?:string, ctmSessionId?:string}} input
 * @param {object} deps `{db, getDbPath, buildResumeContext?, writeClaudeTranscript?, writeCodexRollout?,
 *   registerCodexThread?, recordResumeLineage?, randomUUID?, randomUUIDv7?, homeDir?, codexHome?,
 *   codexBaseEnv?, claudeConfigDir?, getClaudeVersion?, getCodexCliVersion?}` — the route's own deps.
 * @returns {Promise<{ctmSessionId:string, agentSessionId:string, provider:string, cwd:string, coverage:object}>}
 * @throws {Error} with `code` `continue_source_empty` | `continue_cwd_unavailable` | `session_not_found`
 */
async function forkSessionFromStore(input = {}, deps = _deps) {
  const sourceCtmSessionId = String(input.sourceCtmSessionId || input.source_ctm_session_id || '').trim();
  const db = deps.db;
  const identity = sourceCtmSessionId && db ? db.getSessionIdentity(sourceCtmSessionId) : null;
  if (!identity || !identity.ctm) {
    const error = new Error(`No session ${sourceCtmSessionId} to continue from.`);
    error.code = 'session_not_found';
    throw error;
  }
  const ctm = identity.ctm;
  const agent = identity.primaryAgent || {};
  const provider = _firstText(input.provider, agent.provider, ctm.provider, 'claude').toLowerCase();
  // The caller resolved the LOCAL path for the source's directory (the workspace_bindings mapping,
  // or the charter's first repo root that exists here); the source's own cwd is the fallback.
  const cwd = _firstText(input.cwd, ctm.cwd, ctm.project_path, agent.project_path);
  if (!cwd) {
    const error = new Error('No local working directory is known for this session.');
    error.code = 'continue_cwd_unavailable';
    throw error;
  }
  const build = deps.buildResumeContext || buildResumeContextOffThread;
  const plan = await build({ dbPath: deps.getDbPath(), ctmSessionId: ctm.id });
  const messages = Array.isArray(plan && plan.messages) ? plan.messages : [];
  if (!messages.some((m) => m.role === 'user')) {
    const error = new Error('No cached conversation for this session on this machine.');
    error.code = 'continue_source_empty';
    throw error;
  }

  // `||`, not `_firstText(...)`: `_firstText`'s arguments are evaluated eagerly, so the `||` form is what
  // keeps a caller-supplied id from burning a uuid the fork then throws away.
  const ctmSessionId = _firstText(input.ctmSessionId) || (deps.randomUUID || crypto.randomUUID)();
  const title = _firstText(input.title, ctm.title, ctm.project_path);
  const model = _firstText(agent.model);
  const sourceAgentSessionId = _firstText(identity.primary_agent_session_id);
  const record = deps.recordResumeLineage || recordResumeLineage;
  let agentSessionId = '';
  let seedPath = '';

  if (provider === 'codex') {
    agentSessionId = (deps.randomUUIDv7 || uuidV7)();
    const codexHome = deps.codexHome || codexPaths.codexHome(deps.homeDir);
    const written = await (deps.writeCodexRollout || writeCodexRollout)({ messages }, {
      cwd, cliVersion: _firstText(deps.getCodexCliVersion ? await deps.getCodexCliVersion() : ''), threadId: agentSessionId, codexHome,
    });
    seedPath = written.rolloutPath;
    await record(db, {
      agentSessionId, provider: 'codex', sourceCtmSessionId: ctm.id, sourceAgentSessionId,
      seedPath, seedBytes: written.seedBytes, seedSha256: written.seedSha256, coverage: plan.coverage,
    });
    // Codex's own read-repair registers the thread on resume; a failed registration is not fatal here
    // and is REPORTED the same way the route reports it (the seeded rollout is what the fork owns).
    try {
      await (deps.registerCodexThread || registerCodexThread)(agentSessionId, { codexHome, baseEnv: deps.codexBaseEnv || {} });
    } catch (error) {
      console.error('[resume-from-store] fork codex thread registration failed:', String((error && error.message) || error));
    }
  } else {
    agentSessionId = (deps.randomUUID || crypto.randomUUID)();
    const written = await (deps.writeClaudeTranscript || writeClaudeTranscript)({ messages }, {
      cwd,
      version: deps.getClaudeVersion ? await deps.getClaudeVersion() : '',
      gitBranch: _firstText(agent.git_branch),
      sessionId: agentSessionId,
      homeDir: deps.homeDir,
      claudeConfigDir: deps.claudeConfigDir,
    });
    seedPath = written.jsonlPath;
    await record(db, {
      agentSessionId, provider: 'claude', sourceCtmSessionId: ctm.id, sourceAgentSessionId,
      seedPath, seedBytes: written.seedBytes, seedSha256: written.seedSha256, coverage: plan.coverage,
    });
  }

  // The NEW session row, owning the fresh provider id — this is what makes it a FORK rather than another
  // transcript of the source (the route's own caller passes `ctmSessionId: ctm.id` precisely to attach
  // its seed to the SAME session). `continued_from_session_id` is written separately (this store
  // op, lib/storage/program-peer-store.js#programContinuedFromSet) because `upsertSession` does not
  // carry that column.
  await dispatchOwnerMutation(db, 'upsertSession', [ctmSessionId, {
    provider,
    agentSessionId,
    cwd,
    projectPath: cwd,
    title,
    jsonlPath: seedPath,
    model,
    firstMessage: _firstText(agent.first_message, ctm.title).slice(0, 200),
  }], 'resume-from-store fork');

  return { ctmSessionId, agentSessionId, provider, cwd, coverage: plan.coverage };
}

// The provider and the resume TARGET path the ladder asks about, from the session's primary agent row.
// `agent.jsonl_path` may name the `.bak` twin; the ladder (and every restore it drives) is keyed by the
// LIVE `<id>.jsonl`, so the target is normalized here -- the `.bak` stays a read source for history.
function _ladderInput(identity, ctmSessionId, providerHint) {
  const agent = identity.primaryAgent || {};
  const provider = String(providerHint || agent.provider || 'claude').trim().toLowerCase();
  return {
    ctmSessionId,
    agentSessionId: _firstText(identity.primary_agent_session_id, agent.agent_session_id),
    provider,
    jsonlPath: claudeResumeTargetPath(_firstText(agent.jsonl_path)),
  };
}

// GET /api/session/resume-rung?ctmSessionId=...[&provider=...] -> { rung, offerStoreFirst, coverage, detail, origin, storeTurns, checkedAt }
async function handleResumeRung(req, res, deps = _deps) {
  const send = deps.sendJsonResponse;
  const url = new URL(req.url || '/', 'http://localhost');
  const ctmSessionId = String(url.searchParams.get('ctmSessionId') || '').trim();
  if (!ctmSessionId) return send(res, 400, { error: 'ctmSessionId is required' });
  const identity = deps.db.getSessionIdentity(ctmSessionId);
  if (!identity || !identity.ctm) return send(res, 404, { error: 'session_not_found' });
  try {
    const resolve = deps.resolveResumeRung || resolveResumeRungOffThread;
    const input = _ladderInput(identity, identity.ctm.id, url.searchParams.get('provider'));
    const result = await resolve({ ...input, dbPath: deps.getDbPath(), trashRoot: deps.trashRoot });
    // Additive facts the card shows: where the session came from, what the store holds, when this was checked.
    return send(res, 200, {
      ...result,
      origin: typeof deps.resumeOrigin === 'function' ? deps.resumeOrigin(identity.ctm) : 'unknown',
      storeTurns: result?.detail?.storeTurns || { human: 0, total: 0, known: false },
      checkedAt: new Date().toISOString(),
    });
  } catch (error) {
    const code = error && error.code;
    if (code === 'CTM_READ_POOL_INACTIVE' || code === 'QUEUE_FULL' || code === 'CTM_READ_POOL_REQUEST_EXPIRED') {
      return send(res, 503, { error: 'store_busy', code });
    }
    console.error('[resume-rung] failed:', error);
    return send(res, 500, { error: 'resume_rung_failed', message: String(error && error.message || error) });
  }
}

// POST /api/session/restore-transcript restores the archived or trashed copy of a transcript (restoreUnit).
// Two request shapes:
//   { ctmSessionId, provider? }  the session's own transcript path is looked up from its primary agent row.
//   { jsonlPath }                a Memda session log named by path (Memda appenders restore before appending); the path
//                                must resolve to a .jsonl inside the Memda sessions dir, else 400 { error: 'invalid_path' }.
// 200 { restored: true, failed } once the transcript is a plain file again (other members that failed are listed);
// 409 { error } when nothing could be put back.
function _memdaLogPath(rawPath, deps) {
  const dirSetting = typeof deps.memdaSessionsDir === 'function' ? deps.memdaSessionsDir() : deps.memdaSessionsDir;
  if (!dirSetting || typeof dirSetting !== 'string') return '';
  const resolved = path.resolve(rawPath);
  const root = path.resolve(dirSetting);
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (!resolved.endsWith('.jsonl') || !resolved.startsWith(rootWithSep)) return '';
  return resolved;
}

async function _restoreAndAnswer(send, res, deps, request) {
  try {
    const result = await deps.restoreTranscript(request);
    if (restoreSucceeded(result, request.sourcePath)) return send(res, 200, { restored: true, failed: result.failed || [] });
    const code = restoreFailureCode(result, request.sourcePath);
    return send(res, 409, { error: code === 'not_primary' ? 'not_primary' : 'restore_failed', code, failed: (result && result.failed) || [], message: `Could not restore the transcript (${code}).` });
  } catch (error) {
    console.error('[restore-transcript] failed:', error);
    return send(res, 500, { error: 'restore_failed', message: String(error && error.message || error) });
  }
}

async function handleRestoreTranscript(req, res, deps = _deps) {
  const send = deps.sendJsonResponse;
  let body;
  try {
    body = await deps.readJsonRequestBody(req);
  } catch (error) {
    return send(res, 400, { error: 'invalid_body', message: String(error && error.message || error) });
  }
  const ctmSessionId = String((body && body.ctmSessionId) || '').trim();
  const recoveryBlock = deps.recoveryAdmission?.(ctmSessionId);
  if (ctmSessionId && recoveryBlock) return send(res, 409, recoveryBlock);
  if (!ctmSessionId) {
    if (!body || typeof body.jsonlPath !== 'string' || !body.jsonlPath.trim()) return send(res, 400, { error: 'ctmSessionId is required' });
    const sourcePath = _memdaLogPath(body.jsonlPath.trim(), deps);
    if (!sourcePath) return send(res, 400, { error: 'invalid_path' });
    return _restoreAndAnswer(send, res, deps, { provider: 'memda', sourcePath });
  }
  const identity = deps.db.getSessionIdentity(ctmSessionId);
  if (!identity || !identity.ctm) return send(res, 404, { error: 'session_not_found' });
  const input = _ladderInput(identity, identity.ctm.id, body.provider);
  return _restoreAndAnswer(send, res, deps, { ctmSessionId: input.ctmSessionId, provider: input.provider, sourcePath: input.jsonlPath });
}

function register() {
  registerApiRoutes('resume-from-store', [
    { method: 'POST', path: '/api/session/resume-from-store', handler: (req, res) => handleResumeFromStore(req, res) },
    { method: 'GET', path: '/api/session/resume-rung', handler: (req, res) => handleResumeRung(req, res) },
    { method: 'POST', path: '/api/session/restore-transcript', handler: (req, res) => handleRestoreTranscript(req, res) },
  ]);
}

module.exports = {
  configure, register, handleResumeFromStore, handleResumeRung, handleRestoreTranscript,
  // The fork half, reached from lib/program/continue-locally.js through deps
  // (never a require back into lib/program — lib/api/programs.js already requires that module).
  forkSessionFromStore,
};
