'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { partitionServedTools } = require('../tests/helpers/mcp-plugin-surface');

test('status-class MCP tools and resources never traverse the runtime governor', async (t) => {
  const priorRole = process.env.MEMDA_PROCESS_ROLE;
  const priorCtmApi = process.env.MEMDA_CTM_API;
  const priorCtmDbPath = process.env.CTM_DB_PATH;
  process.env.MEMDA_PROCESS_ROLE = 'memda-daemon';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-governor-control-'));
  process.env.MEMDA_CTM_API = '0';
  process.env.CTM_DB_PATH = path.join(tmpDir, 'absent-ctm.db');
  const brain = require('../brain');
  try { brain.closeDb(); } catch {}
  brain.initDb(path.join(tmpDir, 'brain.db'));

  const runtimePool = require('../lib/runtime-worker-pool');
  const ctmContextClient = require('../memory/ctm-context-client');
  const originalRequest = runtimePool.requestRuntimeWorker;
  const originalBrainStats = brain.getBrainStats;
  const originalCtmHealth = ctmContextClient.getHealth;
  let workerCalls = 0;
  runtimePool.requestRuntimeWorker = async () => {
    workerCalls += 1;
    const error = new Error('governor rejects everything');
    error.code = 'MEMDA_RESOURCE_DEFERRED';
    throw error;
  };
  brain.getBrainStats = () => {
    throw new Error('status must not synchronously query the brain');
  };
  ctmContextClient.getHealth = async () => {
    throw new Error('status must not query CTM');
  };

  t.after(() => {
    runtimePool.requestRuntimeWorker = originalRequest;
    brain.getBrainStats = originalBrainStats;
    ctmContextClient.getHealth = originalCtmHealth;
    try { brain.closeDb(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (priorRole === undefined) delete process.env.MEMDA_PROCESS_ROLE;
    else process.env.MEMDA_PROCESS_ROLE = priorRole;
    if (priorCtmApi === undefined) delete process.env.MEMDA_CTM_API;
    else process.env.MEMDA_CTM_API = priorCtmApi;
    if (priorCtmDbPath === undefined) delete process.env.CTM_DB_PATH;
    else process.env.CTM_DB_PATH = priorCtmDbPath;
  });

  delete require.cache[require.resolve('../mcp-server')];
  const {
    executeTool,
    readMcpResource,
    MCP_TOOLS,
  } = require('../mcp-server');

  // MCP_TOOLS is the CORE surface plus any MCP-exposed plugin tool (the voice plugin in
  // this tree). This is an audit of the CORE status class — a plugin status tool dispatches to
  // local-tools, never the runtime governor, and is classified by its own plugin declaration.
  const { core: CORE_MCP_TOOLS } = partitionServedTools(MCP_TOOLS);
  const statusTools = CORE_MCP_TOOLS
    .map((tool) => tool.name)
    .filter((name) => /status|health/.test(name));
  const declaredControlPlaneTools = [
    'memda_memory_status',
    'memda_ctm_remote_access_status',
    // memda_repair_status was the third status-named tool; it left the MCP
    // surface for System → Maintenance (POST /api/memda/system/maintenance/repair-scan),
    // so it is no longer part of the served status class.
    // A plain CTM HTTP GET
    // poll (packages/agent/memory/ctm-context-client.js's workerStatus()) with no
    // requestRuntimeWorker/brain/governor involvement -- a lead agent calls it repeatedly
    // while a worker runs, so it belongs in the status class by both name and behavior.
    'memda_worker_status',
    // Landing queue: the same shape -- a CTM HTTP GET (ctmContextClient.landingStatus) that a
    // lead polls while its job waits in the queue; no runtime worker, brain or governor.
    'memda_landing_status',
    // Super Agent: a CTM HTTP GET (ctmContextClient.programBatchStatus) the EM/TL poll
    // while a program batch fills and gates; no runtime worker, brain or governor.
    'memda_program_batch_status',
    // Approval reliability: a CTM HTTP GET (ctmContextClient.ownerAskStatus, lib/owner-ask-status-tool.js)
    // an agent reads before it speaks to the owner about an ask; read-only, no runtime worker, brain or governor.
    'memda_owner_ask_status',
  ];
  assert.deepEqual(statusTools, declaredControlPlaneTools);

  const result = await executeTool('memda_memory_status', {});
  assert.equal(result.ok, true);
  assert.ok(result.stats);
  // The old `warm status p95 < 50 ms` bound was a latency SLO over 20 real-clock samples;
  // its measurement now runs as a non-gating bench in tests-slow/slo-bench.test.js
  // ("governor-control-plane"). This test's property — the status path never traverses the
  // governor — is proved structurally: the three throwing seams above (requestRuntimeWorker,
  // brain.getBrainStats, ctmContextClient.getHealth) plus the workerCalls assertion below.
  // Repeat the call to keep the warm path exercised; nothing here reads a clock.
  await executeTool('memda_memory_status', {});

  const resource = await readMcpResource('memda://status/session-memory');
  assert.equal(JSON.parse(resource.text).ok, true);
  assert.equal(workerCalls, 0);
});
