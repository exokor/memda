'use strict';

// MCP tool-surface hygiene, contract half.
//
// The whole annotation story has exactly one authority: mcp-contract.js's TOOL_ANNOTATIONS
// table, read through `toolAnnotationsFor`. This file pins the three properties the
// redesign requires of it:
//
//   The eight retired tool names are gone from the contract (this file is the contract half;
//        the served-JSON half lives in tests-integration/mcp-server.test.js).
//   Every remaining tool resolves all four annotation hints as real booleans, and the
//        one open-world read-only shape is reserved for the Slack readers.
//   An unannotated tool is a module-load error, never a silent read-only
//        default (`mcp_tool_missing_annotation:<name>`).

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  CONTRACT_HASH,
  MCP_TOOLS,
  TOOL_ANNOTATIONS,
  applyMcpToolMetadata,
} = require('../mcp-contract');
const { buildMcpToolRegistry } = require('../mcp-tool-registry');
const { partitionServedTools } = require('./helpers/mcp-plugin-surface');

const ANNOTATION_HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];

// MCP_TOOLS is the CORE surface plus any MCP-exposed plugin tool. The OSS export has no
// `plugins/`, but this tree loads them, so a served name is a plugin tool iff plugin-host knows it
// and the plugin opted into MCP (`mcp.expose === true`). Those tools carry the annotation their
// plugin declared, not a TOOL_ANNOTATIONS entry; the checks below pin the core surface exactly.
const { core: CORE_MCP_TOOLS, plugin: PLUGIN_MCP_TOOLS } = partitionServedTools(MCP_TOOLS);

// The eight tools the surface redesign removed.
const REMOVED_TOOLS = [
  'list_knowledge',
  'memda_route_workflow',
  'memda_rebuild_ctm_message_index',
  'memda_rebuild_source_index',
  'memda_source_ingest',
  'dedup_scan',
  'export_brain',
  'memda_repair_status',
];

// The core served surface is 109 tools, grown one feature at a time: the four
// memda_landing_* tools, hub_session_read and the hub_read_file / hub_list /
// hub_exec doors, hub_mcp_list_tools / hub_mcp_call, the four
// memda_program_grant_* tools, the ten program doors plus program_lane_model, the
// three scoped memory tools (memda_memory_recall/read/record) and the three batch
// doors (memda_program_handin / memda_program_batch_close /
// memda_program_batch_status), hub_put_file, the four session ask/reply tools and
// the two program watch doors (memda_program_watch / memda_program_unwatch),
// memda_landing_owner_merge, memda_program_end, the three read-only GitHub tools,
// memda_program_lane_resume, hub_machine_state, the writing pack/record/check tools,
// memda_program_lane_answer / _approval / _key, memda_writing_rule,
// memda_routing_rule, memda_claim_state, memda_owner_ask_status,
// memda_owner_presence, memda_fact, memda_program_trial, memda_checkpoint_review,
// memda_program_usage_limit, memda_program_lane_hub_access,
// memda_program_publication_hold, memda_mail_search / memda_mail_read,
// memda_program_followup and memda_program_lane_denial. Each tool's hints are pinned
// by name in tests-integration/mcp-contract.test.js (the owner-grant declaration
// test); memda_code_owner now lives in the plugins/code-owner plugin.
const EXPECTED_TOOL_COUNT = 109; // see the surface-growth note above

// The four landing-queue tools and the hints they must carry.
const LANDING_TOOLS = [
  'memda_landing_status',
  'memda_landing_submit',
  'memda_landing_wait',
  'memda_landing_conflicts',
  'memda_landing_owner_merge',
];

test('the contract serves exactly 100 tools and none of the eight removed names', () => {
  const names = CORE_MCP_TOOLS.map((tool) => tool.name);
  assert.equal(names.length, EXPECTED_TOOL_COUNT, `served tool count: ${names.length}`);
  assert.equal(new Set(names).size, names.length, 'tool names must be unique');
  for (const removed of REMOVED_TOOLS) {
    assert.ok(!names.includes(removed), `${removed} must not be served`);
    assert.ok(!(removed in TOOL_ANNOTATIONS), `${removed} must have no annotation entry`);
  }
  assert.equal(typeof CONTRACT_HASH, 'string');
  // No unexplained extra tool: every non-core served name is a plugin MCP tool whose hints come
  // from its plugin, not from the core TOOL_ANNOTATIONS table.
  for (const tool of PLUGIN_MCP_TOOLS) {
    assert.ok(!(tool.name in TOOL_ANNOTATIONS), `${tool.name} is plugin-annotated, not core-annotated`);
  }
});

test('every served tool carries all four annotation hints as booleans plus a title', () => {
  for (const tool of CORE_MCP_TOOLS) {
    assert.ok(tool.annotations && typeof tool.annotations === 'object', `${tool.name} has annotations`);
    assert.equal(typeof tool.annotations.title, 'string', `${tool.name} title`);
    assert.ok(tool.annotations.title.length > 0, `${tool.name} title is non-empty`);
    for (const hint of ANNOTATION_HINTS) {
      assert.equal(
        typeof tool.annotations[hint], 'boolean',
        `${tool.name}.${hint} must be an explicit boolean (got ${typeof tool.annotations[hint]})`,
      );
    }
    assert.deepEqual(
      Object.keys(tool.annotations).sort(),
      ['title', ...ANNOTATION_HINTS].sort(),
      `${tool.name} carries exactly title + the four hints`,
    );
  }
});

test('TOOL_ANNOTATIONS covers every served tool and nothing else', () => {
  const served = new Set(CORE_MCP_TOOLS.map((tool) => tool.name));
  const annotated = new Set(Object.keys(TOOL_ANNOTATIONS));
  for (const name of served) assert.ok(annotated.has(name), `${name} is missing a TOOL_ANNOTATIONS entry`);
  for (const name of annotated) assert.ok(served.has(name), `${name} is annotated but not served`);
  assert.equal(annotated.size, EXPECTED_TOOL_COUNT);
});

test('the three Slack readers are the open-world read-only shape; iMessage readers are not', () => {
  const openWorldReadOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  const slackReaders = ['memda_slack_read_permalink', 'memda_slack_read_thread', 'memda_slack_search'];
  const imessageReaders = ['memda_imessage_search', 'memda_imessage_read_chat', 'memda_imessage_list_chats'];

  for (const name of slackReaders) {
    assert.deepEqual(TOOL_ANNOTATIONS[name], openWorldReadOnly, `${name} reaches the live Slack API`);
    assert.ok(MCP_TOOLS.some((tool) => tool.name === name), `${name} is served`);
  }
  // The iMessage readers touch only the local brain
  // mirror of ~/Library/Messages, so they are closed-world (unlike the Slack readers).
  for (const name of imessageReaders) {
    assert.equal(TOOL_ANNOTATIONS[name].readOnlyHint, true, `${name} is read-only`);
    assert.equal(TOOL_ANNOTATIONS[name].openWorldHint, false, `${name} is local-only`);
    assert.ok(MCP_TOOLS.some((tool) => tool.name === name), `${name} is served`);
  }
});

test('the read-only closed-world trio is closed-world', () => {
  for (const name of ['memda_context_hint', 'memda_user_profile', 'memda_postflight_check']) {
    assert.deepEqual(
      TOOL_ANNOTATIONS[name],
      { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      `${name} is read-only and closed-world`,
    );
  }
});

test('the four landing tools are served with their annotations and output schemas', () => {
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const submit = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const served = (name) => MCP_TOOLS.find((tool) => tool.name === name);
  for (const name of LANDING_TOOLS) {
    const tool = served(name);
    assert.ok(tool, `${name} is served`);
    assert.ok(name in TOOL_ANNOTATIONS, `${name} is annotated`);
    assert.ok(tool.outputSchema && typeof tool.outputSchema === 'object', `${name} has an output schema`);
  }
  assert.deepEqual(TOOL_ANNOTATIONS.memda_landing_status, readOnly);
  assert.deepEqual(TOOL_ANNOTATIONS.memda_landing_wait, readOnly);
  assert.deepEqual(TOOL_ANNOTATIONS.memda_landing_conflicts, readOnly);
  assert.deepEqual(TOOL_ANNOTATIONS.memda_landing_submit, submit);
  // The wait tool pins its own result shape, so an agent can rely on { job, woke_on }.
  const waitSchema = served('memda_landing_wait').outputSchema;
  assert.deepEqual(waitSchema.properties.woke_on.enum, ['terminal', 'timeout']);
  assert.deepEqual(waitSchema.required, ['job', 'woke_on']);
  // wait requires a jobId; the session id is proxy-injected, never a documented argument.
  assert.deepEqual(served('memda_landing_wait').inputSchema.required, ['jobId']);
  for (const name of LANDING_TOOLS) {
    assert.equal('parent_agent_session_id' in served(name).inputSchema.properties, false, `${name} does not expose the injected session`);
  }
});

test('the three read-only GitHub tools carry their declared hints and bounded schemas', () => {
  // The GitHub tools: accounts is a closed-world local
  // metadata read; read/search reach the live GitHub API, so they are the read-only OPEN-WORLD shape
  // the Slack readers use. All four hints are explicit on all three.
  const readOnlyClosed = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const readOnlyOpenWorld = { ...readOnlyClosed, openWorldHint: true };
  assert.deepEqual(TOOL_ANNOTATIONS.memda_github_accounts, readOnlyClosed);
  assert.deepEqual(TOOL_ANNOTATIONS.memda_github_read, readOnlyOpenWorld);
  assert.deepEqual(TOOL_ANNOTATIONS.memda_github_search, readOnlyOpenWorld);
  for (const name of ['memda_github_accounts', 'memda_github_read', 'memda_github_search']) {
    const tool = MCP_TOOLS.find((entry) => entry.name === name);
    assert.ok(tool, `${name} is served`);
    assert.equal(tool.inputSchema.additionalProperties, false, `${name} has a closed input schema`);
    assert.ok(tool.outputSchema && tool.outputSchema.type === 'object', `${name} has a bounded output schema`);
    assert.ok(tool.inputSchema.properties.parent_agent_session_id, `${name} accepts the proxy-injected identity`);
    for (const forbidden of ['host', 'url', 'command', 'method', 'body', 'token']) {
      assert.equal(forbidden in tool.inputSchema.properties, false, `${name} exposes no ${forbidden}`);
    }
  }
  assert.deepEqual(
    MCP_TOOLS.find((tool) => tool.name === 'memda_github_read').inputSchema.properties.resource.enum,
    ['repo', 'file', 'issue', 'pull_request', 'checks'],
  );
  assert.deepEqual(
    MCP_TOOLS.find((tool) => tool.name === 'memda_github_search').inputSchema.properties.kind.enum,
    ['repositories', 'issues', 'pull_requests', 'code'],
  );
});

test('the three shared-memory tools carry their declared read/write hints', () => {
  // The shared-memory tools: recall and read
  // are closed-world read-only; record writes (readOnly false) but is not destructive (destructive false)
  // — a correct/forget is an additive revision/retraction, never an in-place destroy.
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  for (const name of ['memda_memory_recall', 'memda_memory_read']) {
    assert.deepEqual(TOOL_ANNOTATIONS[name], readOnly, `${name} is a read-only, closed-world reader`);
    assert.ok(MCP_TOOLS.some((tool) => tool.name === name), `${name} is served`);
  }
  assert.deepEqual(TOOL_ANNOTATIONS.memda_memory_record, write, 'memda_memory_record writes without being destructive');
  assert.ok(MCP_TOOLS.some((tool) => tool.name === 'memda_memory_record'), 'memda_memory_record is served');
});

test('applyMcpToolMetadata throws (naming the tool) for a tool with no annotation entry', () => {
  // The regression this pins: the resolver used to fall back to a read-only
  // default (`TOOL_ANNOTATIONS[name] || READ_ONLY_TOOL_ANNOTATION`), so a new tool
  // silently shipped with wrong hints.
  const fake = { name: 'totally_fake_tool', description: 'not in TOOL_ANNOTATIONS', inputSchema: { type: 'object' } };
  assert.throws(
    () => applyMcpToolMetadata([fake]),
    (error) => {
      assert.match(error.message, /^mcp_tool_missing_annotation:totally_fake_tool$/);
      return true;
    },
  );
  assert.equal('annotations' in fake, false, 'a rejected tool is never mutated');
});

test('a registry-provided tool can never silently default its hints', () => {
  // The Slack/iMessage readers are appended by buildMcpToolRegistry, so the annotation check must
  // cover them too. With no resolver at all the build must throw for the first appended tool
  // rather than serving it un-annotated.
  assert.throws(
    () => buildMcpToolRegistry({ baseTools: [], env: { MEMDA_MCP_SLACK_READ: '1' } }),
    (error) => {
      assert.match(error.message, /^mcp_tool_missing_annotation:memda_slack_read_permalink$/);
      return true;
    },
  );

  // With the real contract resolver (the one mcp-contract.js passes), the same call
  // succeeds and every reader gets its four hints.
  const tools = buildMcpToolRegistry({
    baseTools: [],
    env: { MEMDA_MCP_SLACK_READ: '1', MEMDA_MCP_IMESSAGE_READ: '1', MEMDA_MCP_MAIL_READ: '1' },
    annotationsFor: (name) => {
      const annotations = TOOL_ANNOTATIONS[name];
      if (!annotations) throw new Error('mcp_tool_missing_annotation:' + name);
      return annotations;
    },
  });
  assert.equal(tools.length, 8);
  for (const tool of tools) {
    for (const hint of ANNOTATION_HINTS) assert.equal(typeof tool.annotations[hint], 'boolean', `${tool.name}.${hint}`);
  }
});

// The waiting_on vocabulary CTM enforces is the one this schema documents. The six kinds and
// their required fields are mirrored from CTM's own WAITING_ON_SHAPES
// (packages/ctm/lib/program/stage.js — the same table the refusal's `accepted` is built from).
// They are hard-coded HERE rather than required across the project boundary: requiring a CTM file from
// a memda test adds one site to two shrink-only ratchets (tools/layout-literal-lint.js and
// tools/dynamic-require-lint.js) whose baseline/declaration files are isolated-commit sensitive.
const WAITING_ON_DOCUMENTED_SHAPES = Object.freeze({
  landing_job: ['id'],
  lane: ['ticket_id'],
  worker: ['ctm_session_id'],
  owner: ['question'],
  timer: ['until'],
  external: ['url', 'check'],
});

test('memda_program_report documents every waiting_on kind and its required fields', () => {
  const tool = MCP_TOOLS.find((entry) => entry.name === 'memda_program_report');
  assert.ok(tool, 'memda_program_report is served');
  const description = tool.inputSchema.properties.waiting_on.description;
  assert.equal(typeof description, 'string', 'waiting_on carries a description');
  for (const [kind, fields] of Object.entries(WAITING_ON_DOCUMENTED_SHAPES)) {
    // The documented form is `{kind:'<kind>', …}`; matching it (not the bare word) is what makes
    // this fail on a description that merely mentions lanes and landing jobs in prose.
    assert.match(description, new RegExp(`kind:\\s*'${kind}'`), `${kind} is named as a waiting_on kind`);
    for (const field of fields) {
      assert.ok(description.includes(field), `${kind}.${field} is named in the waiting_on description`);
    }
  }
  // The one-field escape hatch: landing_job_id alone is a formable wait.
  assert.match(description, /landing_job_id/, 'the landing_job_id escape hatch is stated');
  assert.match(description, /unless/i, 'and the description says when waiting_on is not required');
});

// The two READ tools say what `delivery {machine, state, reason}` means and that a reason word
// is terminal — the agent-visible half of the delivery verdict CTM already returns per ask row. Pinned
// here (not as a description golden: none exists for these tools) so the one sentence cannot be
// silently dropped, and so the surface stays at the same four tools.
test('the ask READ tools name the delivery verdict, its reason words, and that a reason is terminal', () => {
  const served = (name) => MCP_TOOLS.find((tool) => tool.name === name);
  for (const name of ['memda_session_asks', 'memda_session_ask_wait']) {
    const tool = served(name);
    assert.ok(tool, `${name} is served`);
    // The delivery object and the three reason words, spelled as CTM writes them.
    assert.match(tool.description, /delivery/, `${name} names the delivery verdict`);
    assert.match(tool.description, /machine/, `${name} names the machine field`);
    assert.match(tool.description, /\breason\b/, `${name} names the reason field`);
    for (const word of ['machine_unreachable:<code>', 'no_reply', 'target_gone:<why>']) {
      assert.ok(tool.description.includes(word), `${name} names the reason word ${word}`);
    }
    // The one instruction that keeps an agent from spinning on a terminal verdict.
    assert.match(tool.description, /never retried|do not wait on it or retry it/, `${name} says a reason is terminal`);
    assert.match(tool.description, /re-ask or read the session instead/, `${name} says what to do instead`);
  }
  // The surface is unchanged: four ask tools, one row each.
  const askNames = MCP_TOOLS.map((tool) => tool.name).filter((name) => name.startsWith('memda_session_'));
  assert.deepEqual(askNames.sort(), ['memda_session_ask', 'memda_session_ask_wait', 'memda_session_asks', 'memda_session_reply']);
  assert.equal(CORE_MCP_TOOLS.length, EXPECTED_TOOL_COUNT, 'the core tool count is unchanged');
});

// `mcp-tool-annotations.js` is the
// pure-data home of the table checked above. CTM's approver requires that module directly, so it
// must load with no I/O and no output, be the SAME object/functions mcp-contract.js already served,
// and still describe the served tool surface hint-for-hint. These cases live here (not in their own
// file) to stay within the test-file-count ceiling.
describe('mcp-tool-annotations module', () => {
  const annotations = require('../mcp-tool-annotations');
  const contract = require('../mcp-contract');

  test('mcp-tool-annotations is pure data: only the eight tool-table requires, and a fresh load prints nothing', () => {
    const modulePath = path.join(__dirname, '..', 'mcp-tool-annotations.js');
    // Static half: the module may require only the eight lib/*-tools tables (incl. landing-mcp-tools,
    // github-mcp-tools, owner-question-tools and owner-presence-mcp-tools); those tables declare
    // nothing but frozen literals and require nothing of their own at import (no fs, no registry, no
    // plugin host), so CTM's approver can load it without Memda's runtime.
    const requires = [...fs.readFileSync(modulePath, 'utf8').matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)]
      .map((m) => m[1]).sort();
    assert.deepEqual(requires, [
      './lib/agent-memory-tools',
      './lib/github-mcp-tools',
      './lib/landing-mcp-tools',
      './lib/owner-presence-mcp-tools',
      './lib/owner-question-tools',
      './lib/pool-replicas-mcp-tools',
      './lib/program-grant-tools',
      './lib/program-tools',
      './lib/session-ask-tools',
    ], 'mcp-tool-annotations requires only the eight tool-table modules');
    // Dynamic half: a fresh in-process load writes nothing to stdout/stderr or the console.
    const written = [];
    const saved = { out: process.stdout.write, err: process.stderr.write, log: console.log, warn: console.warn, error: console.error };
    const capture = (chunk) => { written.push(String(chunk)); return true; };
    const resolved = require.resolve('../mcp-tool-annotations');
    const cached = require.cache[resolved];
    delete require.cache[resolved];
    try {
      process.stdout.write = capture; process.stderr.write = capture;
      console.log = capture; console.warn = capture; console.error = capture;
      require('../mcp-tool-annotations');
    } finally {
      process.stdout.write = saved.out; process.stderr.write = saved.err;
      console.log = saved.log; console.warn = saved.warn; console.error = saved.error;
      if (cached) require.cache[resolved] = cached; // keep one module identity for the later cases
    }
    assert.deepEqual(written, [], 'requiring the module must print nothing');
  });

  test('mcp-contract re-exports the same TOOL_ANNOTATIONS object and resolver', () => {
    assert.equal(contract.TOOL_ANNOTATIONS, annotations.TOOL_ANNOTATIONS, 'same TOOL_ANNOTATIONS object identity');
    assert.equal(contract.toolAnnotationsFor, annotations.toolAnnotationsFor, 'same toolAnnotationsFor function identity');
  });

  test('every moved constant is exported from the new module', () => {
    for (const name of [
      'READ_ONLY_TOOL_ANNOTATION',
      'READ_ONLY_OPEN_WORLD_TOOL_ANNOTATION',
      'ADDITIVE_WRITE_TOOL_ANNOTATION',
      'IDEMPOTENT_WRITE_TOOL_ANNOTATION',
      'DESTRUCTIVE_TOOL_ANNOTATION',
    ]) {
      assert.ok(annotations[name], `${name} is exported`);
      assert.deepEqual(Object.keys(annotations[name]).sort(), [...ANNOTATION_HINTS].sort(), `${name} carries the four hints`);
    }
  });

  test('every annotated served tool carries exactly its table hints (ignoring title)', () => {
    let checked = 0;
    for (const tool of contract.MCP_TOOLS) {
      if (!(tool.name in annotations.TOOL_ANNOTATIONS)) continue;
      checked += 1;
      assert.ok(tool.annotations, `${tool.name} has annotations`);
      const { title, ...hints } = tool.annotations;
      assert.equal(typeof title, 'string', `${tool.name} keeps its title`);
      assert.deepEqual(
        hints,
        annotations.TOOL_ANNOTATIONS[tool.name],
        `${tool.name} carries exactly its TOOL_ANNOTATIONS hints`,
      );
    }
    assert.ok(checked > 0, 'at least one served tool was checked');
  });

  test('the three named hints are pinned', () => {
    assert.equal(annotations.TOOL_ANNOTATIONS.memda_worker_wait.readOnlyHint, true, 'memda_worker_wait is read-only');
    assert.deepEqual(
      annotations.TOOL_ANNOTATIONS.memda_session_reply,
      { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      'memda_session_reply is a closed-world write',
    );
    assert.equal(annotations.TOOL_ANNOTATIONS.hub_exec.destructiveHint, true, 'hub_exec is destructive');
  });

  test('toolAnnotationsFor throws (naming the tool) for an unannotated tool', () => {
    assert.throws(
      () => contract.toolAnnotationsFor('totally_fake_tool'),
      (error) => {
        assert.match(error.message, /^mcp_tool_missing_annotation:totally_fake_tool$/);
        return true;
      },
    );
  });
});
