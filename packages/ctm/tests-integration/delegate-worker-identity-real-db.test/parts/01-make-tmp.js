'use strict';
const S = require('../state');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const deploymentFacts = require('@memda/shared/coding-model-deployment');

// A codex chat-translate worker's catalog window comes from the
// route's deployment row and an unknown one is refused, so the fixture route carries one.
const TEST_ROUTE_DEPLOYMENT = {
  version: 1, providerId: 'test-route', routeId: 'test-route', wireModelId: 'test-model',
  identityId: 'test-model', factsRevision: 'e'.repeat(64), protocol: 'openai-chat',
  contextTokens: 272000, inputTokens: null, maxOutputTokens: null, limitsSource: 'deployment-override',
  sourceKey: 'fixture-test-route', observedAt: '2026-10-14T00:00:00.000Z',
  inputModalities: ['text'], toolCalling: null, reasoningLevels: ['low', 'medium'],
};



function makeTmpProject() {
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delegate-identity-proj-'));
  const briefPath = path.join(projDir, 'brief.md');
  fs.writeFileSync(briefPath, '# brief\n\n## Files owned\n\n- `src/example.js`\n');
  return { dir: projDir, briefPath };
}

function makeRealDeps(sessions = new Map()) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delegate-identity-data-'));
  return {
    getDataDir: () => dataDir,
    oauthProxyPort: () => 3459,
    findProjectConfig: () => null,
    listProviders: async () => [{ id: 'test-route', enabled: true, base_url: 'http://127.0.0.1:1', routable: true, upstream_apis: ['openai-chat'],
      model_deployments: [TEST_ROUTE_DEPLOYMENT], metadata_revision: deploymentFacts.modelDeploymentsHash([TEST_ROUTE_DEPLOYMENT]) }],
    oauthProxySupervisor: {
      isRunning: () => true,
      start: () => ({ ok: true, running: true }),
      waitForHealth: async () => true,
      pushRoutesNow: async () => {},
      probeRoute: async () => ({ reachable: true }),
      mintWorkerToken: async () => 'ctmw_' + 'a'.repeat(32),
      revokeWorkerToken: async () => {},
      extendWorkerToken: async () => {},
    },
    // The REAL create/persist path: build the exact payload shape
    // lib/session-create/provider-process.js builds from the create msg (sessionData WITHOUT
    // the four identity fields, workerRow as a sibling key), and call the REAL db.js
    // createSessionWithStartupTask. Production dispatches the equivalent call through
    // server.js's _detachOwnerMutation off the create's critical path and exposes it on the
    // live session object as `_startupPersistence` (which delegate-worker.js's identity
    // check awaits) -- doing the write synchronously here and resolving `_startupPersistence`
    // immediately is the deterministic-test equivalent of that same write having settled.
    createSession: async (msg) => {
      S.db.createSessionWithStartupTask({
        sessionId: msg.id,
        label: msg.title,
        cmd: msg.cmd,
        args: msg.args,
        cwd: msg.cwd,
        model_id: msg.model_id,
        workerRow: msg.workerRow || null,
        sessionData: {
          agentSessionId: msg.id,
          provider: 'claude',
          cwd: msg.cwd,
          title: msg.title,
          projectPath: msg.cwd,
        },
      });
      const session = { id: msg.id, agentRole: '', lastActivity: Date.now(), _startupPersistence: Promise.resolve(true) };
      sessions.set(msg.id, session);
      return session;
    },
    getSession: (id) => sessions.get(id) || null,
    dbModule: {
      getAgentSessionByCtmId: (id) => S.db.getAgentSessionByCtmId(id),
      getWorkerSession: (id) => S.db.getWorkerSession(id),
      getDomainDb: (domain) => S.db.getDomainDb(domain),
    },
  };
}
exports.makeTmpProject = makeTmpProject;
exports.makeRealDeps = makeRealDeps;
