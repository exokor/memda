'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const mcpRisk = require('../lib/mcp-risk');
// The first-party server id, from the module under test (never a layout literal).
const MEMDA = mcpRisk.FIRST_PARTY_SERVER;

describe('mcp-risk', () => {
  afterEach(() => mcpRisk.clearAnnotations());

  describe('classifyVerb (heuristic)', () => {
    it('classifies read-only verbs as read', () => {
      assert.strictEqual(mcpRisk.classifyVerb('search_graph'), 'read');
      assert.strictEqual(mcpRisk.classifyVerb('get_thread'), 'read');
      assert.strictEqual(mcpRisk.classifyVerb('list_events'), 'read');
      assert.strictEqual(mcpRisk.classifyVerb('browser_snapshot'), 'read');
    });

    it('classifies mutating verbs as write', () => {
      assert.strictEqual(mcpRisk.classifyVerb('create_event'), 'write');
      assert.strictEqual(mcpRisk.classifyVerb('send_message'), 'write');
      assert.strictEqual(mcpRisk.classifyVerb('run_code'), 'write');
      assert.strictEqual(mcpRisk.classifyVerb('delete_file'), 'write');
    });

    it('lets write WIN a tie (mutate match beats read match)', () => {
      // "update" (mutate) + "get" would both be present in some targets — write wins.
      assert.strictEqual(mcpRisk.classifyVerb('get update'), 'write');
    });

    it('returns unknown for an unrecognized verb', () => {
      assert.strictEqual(mcpRisk.classifyVerb('frobnicate'), 'unknown');
    });

    it('does NOT false-positive on alnum-glued substrings', () => {
      assert.strictEqual(mcpRisk.classifyVerb('target'), 'unknown'); // not "get"
      assert.strictEqual(mcpRisk.classifyVerb('drafts'), 'unknown'); // not "draft"
    });
  });

  describe('classifyMcp (authoritative-first)', () => {
    it('annotation readOnlyHint=true overrides a write-looking verb', () => {
      mcpRisk.setServerToolAnnotation('acme', 'send_digest', { readOnlyHint: true });
      assert.strictEqual(
        mcpRisk.classifyMcp({ server: 'acme', tool: 'send_digest', target: 'mcp send_digest' }),
        'read',
      );
    });

    it('annotation destructiveHint=true overrides a read-looking verb', () => {
      mcpRisk.setServerToolAnnotation('acme', 'get_nuke', { destructiveHint: true });
      assert.strictEqual(
        mcpRisk.classifyMcp({ server: 'acme', tool: 'get_nuke', target: 'mcp get_nuke' }),
        'write',
      );
    });

    it('falls back to the heuristic when no annotation is registered', () => {
      assert.strictEqual(mcpRisk.classifyMcp({ server: 'acme', tool: 'search_graph' }), 'read');
      assert.strictEqual(mcpRisk.classifyMcp({ server: 'acme', tool: 'create_event' }), 'write');
    });

    it('isReadOnlyMcp mirrors classifyMcp', () => {
      assert.strictEqual(mcpRisk.isReadOnlyMcp({ server: 'a', tool: 'list_x' }), true);
      assert.strictEqual(mcpRisk.isReadOnlyMcp({ server: 'a', tool: 'delete_x' }), false);
    });
  });

  describe('loadAnnotations', () => {
    it('bulk-replaces the registry from a "server/tool" map', () => {
      const n = mcpRisk.loadAnnotations({
        'acme/send_digest': { readOnlyHint: true },
        'acme/get_nuke': { destructiveHint: true },
      });
      assert.strictEqual(n, 2);
      assert.strictEqual(mcpRisk.classifyMcp({ server: 'acme', tool: 'send_digest', target: 'send_digest' }), 'read');
      assert.strictEqual(mcpRisk.classifyMcp({ server: 'acme', tool: 'get_nuke', target: 'get_nuke' }), 'write');
    });

    it('accepts an array of { server, tool, ...hints }', () => {
      const n = mcpRisk.loadAnnotations([{ server: 'acme', tool: 'send_digest', readOnlyHint: true }]);
      assert.strictEqual(n, 1);
      assert.strictEqual(mcpRisk.getServerToolAnnotation('acme', 'send_digest').readOnlyHint, true);
    });

    it('clears prior entries each load (mirrors the source exactly)', () => {
      mcpRisk.loadAnnotations({ 'acme/x': { readOnlyHint: true } });
      mcpRisk.loadAnnotations({ 'acme/y': { readOnlyHint: true } });
      assert.strictEqual(mcpRisk.getServerToolAnnotation('acme', 'x'), null);
      assert.strictEqual(mcpRisk.annotationCount(), 1);
    });

    it('skips malformed entries and tolerates junk', () => {
      assert.strictEqual(mcpRisk.loadAnnotations(null), 0);
      assert.strictEqual(mcpRisk.loadAnnotations('nope'), 0);
      assert.strictEqual(mcpRisk.loadAnnotations({ bad: { readOnlyHint: true } }), 0); // no "/" → no tool
    });
  });

  describe('parseMcpTarget', () => {
    it('parses the dotted server.tool() call form', () => {
      assert.deepStrictEqual(
        mcpRisk.parseMcpTarget('codebase-memory-mcp.search_graph({"q":"x"})'),
        { server: 'codebase-memory-mcp', tool: 'search_graph' },
      );
    });

    it('parses the mcp__server__tool id form', () => {
      assert.deepStrictEqual(
        mcpRisk.parseMcpTarget('mcp__claude_ai_Gmail__get_thread'),
        { server: 'claude_ai_gmail', tool: 'get_thread' },
      );
    });

    it('parses mcp__server__tool with trailing args', () => {
      assert.deepStrictEqual(
        mcpRisk.parseMcpTarget('mcp__memda__search_memories(query: "x")'),
        { server: MEMDA, tool: 'search_memories' },
      );
    });

    it('returns null for a plain shell command', () => {
      assert.strictEqual(mcpRisk.parseMcpTarget('npm install express'), null);
      assert.strictEqual(mcpRisk.parseMcpTarget(''), null);
    });
  });

  // When the server
  // is exactly `memda`, the approver classifies from Memda's OWN declared annotation
  // table (packages/agent/mcp-tool-annotations.js), not the verb regex. This truth table walks
  // EVERY declared tool and derives the expected class with an INDEPENDENT expression
  // (a second reading of the same policy) so a drift in either side fails here.
  describe('classifyFirstPartyMcp (Memda declared annotations)', () => {
    // The real table, loaded through the approver's own loader (the same require it serves).
    const TOOL_ANNOTATIONS = mcpRisk.firstPartyAnnotations();
    const REVIEWED_BY_LIST = new Set(['memda_landing_submit', 'memda_program_grant_consume']);
    // Independent expectation: destructive beats read-only; reviewed-by-list and
    // open-world writes route to review; every other write is a local write.
    function expectedClass(name) {
      const a = TOOL_ANNOTATIONS[name];
      if (a.destructiveHint === true) return 'first_party_destructive';
      if (a.readOnlyHint === true) return 'first_party_read';
      if (REVIEWED_BY_LIST.has(name) || a.openWorldHint !== false) return 'first_party_reviewed_write';
      return 'first_party_local_write';
    }

    it('classifies every real tool from its declared hints', () => {
      const names = Object.keys(TOOL_ANNOTATIONS);
      assert.ok(names.length > 0, 'the real annotation table must be non-empty');
      const counts = {
        first_party_read: 0, first_party_destructive: 0,
        first_party_reviewed_write: 0, first_party_local_write: 0,
      };
      for (const name of names) {
        const got = mcpRisk.classifyFirstPartyMcp({ server: MEMDA, tool: name });
        const want = expectedClass(name);
        assert.strictEqual(got, want, `${name}: classifyFirstPartyMcp=${got} expected=${want}`);
        counts[got] += 1;
      }
      // Counts asserted independently from the hints.
      const reads = names.filter((n) => TOOL_ANNOTATIONS[n].readOnlyHint === true);
      const destructives = names.filter((n) => TOOL_ANNOTATIONS[n].destructiveHint === true);
      const reviewedList = names.filter((n) => REVIEWED_BY_LIST.has(n));
      const openWorldWrites = names.filter((n) => TOOL_ANNOTATIONS[n].readOnlyHint !== true
        && TOOL_ANNOTATIONS[n].destructiveHint !== true
        && !REVIEWED_BY_LIST.has(n)
        && TOOL_ANNOTATIONS[n].openWorldHint !== false);
      // 51 reads: the pre-GitHub count of 45, the three read-only GitHub tools from main
      // (memda_github_accounts, memda_github_read, memda_github_search), hub_machine_state,
      // and memda_writing_pack + memda_writing_check. Empirically re-measured against the
      // served 86-tool surface (mcp-contract-annotations.test.js pins the same 86).
      // + memda_owner_questions, the read of the open owner questions: 52.
      // + memda_owner_ask_status, the read-only ask-status door,
      // + memda_owner_presence, a read-only presence read,
      // + memda_program_usage_limit, the read-only usage-limit episode read: 55.
      // + memda_mail_search + memda_mail_read (the two read-only open-world Gmail readers): 57.
      assert.strictEqual(counts.first_party_read, 57);
      assert.strictEqual(counts.first_party_destructive, 4); // hub_exec, hub_put_file, hub_mcp_call + memda_landing_owner_merge
      assert.strictEqual(reviewedList.length, 2, 'reviewed-by-list tools');
      assert.strictEqual(openWorldWrites.length, 1, 'the open-world write (ask_memda)');
      assert.strictEqual(counts.first_party_reviewed_write, reviewedList.length + openWorldWrites.length);
      assert.strictEqual(counts.first_party_local_write, 43); // + memda_program_publication_hold (the ported publication-hold door) + memda_program_lane_suggestion (the per-program lane suggestion)  + memda_owner_question_open/_close + memda_program_lane_answer + memda_program_end + memda_program_lane_resume + memda_writing_record + memda_writing_rule + memda_program_lane_approval + memda_program_lane_key + memda_routing_rule + memda_claim_state + memda_fact + memda_program_trial (the EM-only lane-trial door: it writes CTM's own trial tables through the owner mutation, so it is a local write — not read-only, not destructive) + memda_checkpoint_review (the lane lead's checkpoint door: it writes a checkpoint_reviews row plus a review brief inside the lane worktree through the owner mutation, so it is a local write — not read-only, not destructive) + memda_program_lane_hub_access (the EM-only hub-access ask door: it records the lane-hub ask through the owner mutation, so it is a local write — not read-only, not destructive) + memda_program_followup (the EM's follow-up door: it writes the program_followups record through the owner mutation, so it is a local write — not read-only, not destructive)
      assert.strictEqual(counts.first_party_read, reads.length);
      assert.strictEqual(counts.first_party_destructive, destructives.length);
      // The three GitHub read tools merged with main are declared reads and classify
      // as such (they are three of the 48 — no risk class of their own).
      for (const name of ['memda_github_accounts', 'memda_github_read', 'memda_github_search']) {
        assert.strictEqual(TOOL_ANNOTATIONS[name].readOnlyHint, true, `${name} declared read-only`);
        assert.strictEqual(
          mcpRisk.classifyFirstPartyMcp({ server: MEMDA, tool: name }), 'first_party_read', name,
        );
      }
      assert.strictEqual(
        counts.first_party_read + counts.first_party_destructive
          + counts.first_party_reviewed_write + counts.first_party_local_write,
        names.length,
      );
    });

    it('an injected table is used (destructive beats a read-looking name)', () => {
      const table = { memda_session_reply: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } };
      assert.strictEqual(
        mcpRisk.classifyFirstPartyMcp({ server: MEMDA, tool: 'memda_session_reply', annotations: table }),
        'first_party_destructive',
      );
      // And a read-only injection wins over a write verb in the same table.
      const readTable = { some_write_named_tool: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } };
      assert.strictEqual(
        mcpRisk.classifyFirstPartyMcp({ server: MEMDA, tool: 'some_write_named_tool', annotations: readTable }),
        'first_party_read',
      );
    });

    it('server match is lowercased but otherwise exact', () => {
      assert.strictEqual(mcpRisk.classifyFirstPartyMcp({ server: 'MEMDA', tool: 'memda_worker_wait' }), 'first_party_read');
      assert.strictEqual(mcpRisk.classifyFirstPartyMcp({ server: 'Memda', tool: 'memda_worker_wait' }), 'first_party_read');
      assert.strictEqual(mcpRisk.classifyFirstPartyMcp({ server: 'memda ', tool: 'memda_worker_wait' }), null);
      assert.strictEqual(mcpRisk.classifyFirstPartyMcp({ server: 'not-memda', tool: 'memda_worker_wait' }), null);
    });

    it('returns null for a non-Memda server or an unknown tool (falls back to existing code)', () => {
      assert.strictEqual(mcpRisk.classifyFirstPartyMcp({ server: 'other', tool: 'memda_worker_wait' }), null);
      assert.strictEqual(mcpRisk.classifyFirstPartyMcp({ server: MEMDA, tool: 'not_a_declared_tool' }), null);
      assert.strictEqual(mcpRisk.classifyFirstPartyMcp({}), null);
      assert.strictEqual(mcpRisk.classifyFirstPartyMcp(), null);
    });

    it('the wait-split server (memda-wait / memda_wait) is first-party too', () => {
      // The dotted spelling an approval bridge may hand over directly.
      assert.strictEqual(mcpRisk.classifyFirstPartyMcp({ server: 'memda-wait', tool: 'memda_worker_wait' }), 'first_party_read');
      assert.strictEqual(mcpRisk.classifyFirstPartyMcp({ server: 'MEMDA-WAIT', tool: 'memda_worker_wait' }), 'first_party_read');
      // The parsed `mcp__…__…` id spelling (`mcp__memda_wait__memda_worker_wait`).
      assert.deepStrictEqual(mcpRisk.parseMcpTarget('mcp__memda_wait__memda_worker_wait'), { server: 'memda_wait', tool: 'memda_worker_wait' });
      assert.strictEqual(mcpRisk.classifyFirstPartyMcp({ server: 'memda_wait', tool: 'memda_worker_wait' }), 'first_party_read');
      // A neighbouring name is still NOT first party.
      assert.strictEqual(mcpRisk.classifyFirstPartyMcp({ server: 'memda-waits', tool: 'memda_worker_wait' }), null);
      // …and the approval decision follows the same classification.
      assert.strictEqual(
        mcpRisk.reviewMcpCall(
          { toolName: 'mcp__memda_wait__memda_worker_wait', command: 'mcp__memda_wait__memda_worker_wait', warning: '' },
          { tool: 'mcp__memda_wait__memda_worker_wait', cmd: 'mcp__memda_wait__memda_worker_wait' },
        ).decision,
        'approve',
      );
    });
  });

  // The approver's WHOLE MCP decision now lives here as reviewMcpCall (moved out
  // of approval-agent.reviewWithHeuristics, which is at its frozen size budget). These
  // drive it directly — the same cases the (frozen) E2E file used to carry, so that file
  // now only needs the one wiring proof.
  describe('reviewMcpCall (the approver MCP decision)', () => {
    it('read-only Memda tool (Claude shape) auto-approves low with a declared-annotation reason', () => {
      const r = mcpRisk.reviewMcpCall(
        { toolName: 'mcp__memda__memda_worker_wait', command: 'mcp__memda__memda_worker_wait', warning: '' },
        { tool: 'mcp__memda__memda_worker_wait', cmd: 'mcp__memda__memda_worker_wait' },
      );
      assert.deepStrictEqual(r, {
        decision: 'approve', riskLevel: 'low', reasoning: 'Read-only Memda tool (declared annotation)',
        ruleLabel: 'mcp__memda__memda_worker_wait', rulePattern: '',
        ruleDescription: 'Auto-approve Memda tools declared read-only',
      });
    });

    it('local write Memda tool (codex shape) auto-approves low', () => {
      const r = mcpRisk.reviewMcpCall(
        { toolName: 'MCP', mcpServer: MEMDA, mcpTool: 'memda_session_reply', command: `${MEMDA}.memda_session_reply({})`, warning: '' },
        { tool: 'mcp', cmd: 'memda.memda_session_reply({})' },
      );
      assert.deepStrictEqual(r, {
        decision: 'approve', riskLevel: 'low', reasoning: 'Local Memda coordination write (declared annotation)',
        ruleLabel: 'MCP', rulePattern: '', ruleDescription: 'Auto-approve local, non-destructive Memda tools',
      });
    });

    it('reviewed-by-list Memda writes route to review (medium fallback), both shapes', () => {
      const cases = [
        { ctx: { toolName: 'mcp__memda__memda_landing_submit', command: 'mcp__memda__memda_landing_submit', warning: '' }, tool: 'mcp__memda__memda_landing_submit' },
        { ctx: { toolName: 'MCP', mcpServer: MEMDA, mcpTool: 'memda_landing_submit', command: `${MEMDA}.memda_landing_submit({})`, warning: '' }, tool: 'mcp' },
        { ctx: { toolName: 'mcp__memda__memda_program_grant_consume', command: 'mcp__memda__memda_program_grant_consume', warning: '' }, tool: 'mcp__memda__memda_program_grant_consume' },
        { ctx: { toolName: 'MCP', mcpServer: MEMDA, mcpTool: 'memda_program_grant_consume', command: `${MEMDA}.memda_program_grant_consume({})`, warning: '' }, tool: 'mcp' },
      ];
      for (const { ctx, tool } of cases) {
        const r = mcpRisk.reviewMcpCall(ctx, { tool, cmd: ctx.command.toLowerCase() });
        assert.strictEqual(r.decision, 'approve');
        assert.strictEqual(r.riskLevel, 'medium');
        assert.strictEqual(r.fallback, true);
      }
    });

    it('destructive Memda tools force-escalate to the human', () => {
      for (const tool of ['hub_exec', 'hub_put_file', 'hub_mcp_call']) {
        const r = mcpRisk.reviewMcpCall(
          { toolName: `mcp__memda__${tool}`, command: `mcp__memda__${tool}`, warning: '' },
          { tool: `mcp__memda__${tool}` },
        );
        assert.strictEqual(r.decision, 'escalate');
        assert.strictEqual(r.forceEscalate, true);
        assert.strictEqual(r.riskLevel, 'high');
      }
    });

    it('non-Memda servers and plugin tools are byte-identical to the untouched path', () => {
      // Captured from unmodified approval-agent code.
      assert.deepStrictEqual(
        mcpRisk.reviewMcpCall(
          { toolName: 'mcp__other__memda_worker_wait', command: 'mcp__other__memda_worker_wait', warning: '' },
          { tool: 'mcp__other__memda_worker_wait' },
        ),
        { decision: 'approve', reasoning: 'MCP operation — needs review', riskLevel: 'medium', fallback: true,
          ruleLabel: 'mcp__other__memda_worker_wait', rulePattern: '',
          ruleDescription: 'Routed to AI reviewer/verifier for a decision' },
      );
      assert.deepStrictEqual(
        mcpRisk.reviewMcpCall(
          { toolName: 'mcp__memda-x__memda_worker_wait', command: 'mcp__memda-x__memda_worker_wait', warning: '' },
          { tool: 'mcp__memda-x__memda_worker_wait' },
        ),
        { decision: 'approve', reasoning: 'MCP operation — needs review', riskLevel: 'medium', fallback: true,
          ruleLabel: 'mcp__memda-x__memda_worker_wait', rulePattern: '',
          ruleDescription: 'Routed to AI reviewer/verifier for a decision' },
      );
      assert.deepStrictEqual(
        mcpRisk.reviewMcpCall(
          { toolName: 'plugin:playwright:playwright – Navigate to a URL', command: 'plugin:playwright:playwright – Navigate to a URL(url: "http://example.test/login") (MCP)', warning: '' },
          { tool: 'plugin:playwright:playwright – navigate to a url' },
        ),
        { decision: 'approve', reasoning: 'Read-only MCP operation (heuristic)', riskLevel: 'low',
          ruleLabel: 'plugin:playwright:playwright – Navigate to a URL', rulePattern: '',
          ruleDescription: 'Auto-approve read-only MCP operations (navigate, snapshot, read, list, query)' },
      );
    });

    it('a local Memda write (remember) auto-approves low in both provider shapes', () => {
      for (const [ctx, tool] of [
        [{ toolName: 'mcp__memda__remember', command: 'mcp__memda__remember {"id":"x"}', warning: '' }, 'mcp__memda__remember'],
        [{ toolName: 'MCP', mcpServer: MEMDA, mcpTool: 'remember', command: `${MEMDA}.remember({})`, warning: '' }, 'mcp'],
      ]) {
        const r = mcpRisk.reviewMcpCall(ctx, { tool, cmd: ctx.command.toLowerCase() });
        assert.strictEqual(r.decision, 'approve');
        assert.strictEqual(r.riskLevel, 'low');
      }
    });

    it('reviewMcpCall: the server match is lowercased but otherwise exact', () => {
      const upper = mcpRisk.reviewMcpCall(
        { toolName: 'MCP', mcpServer: 'MEMDA', mcpTool: 'memda_worker_wait', command: 'MEMDA.memda_worker_wait({})', warning: '' },
        { tool: 'mcp' },
      );
      assert.strictEqual(upper.riskLevel, 'low');
      const spaced = mcpRisk.reviewMcpCall(
        { toolName: 'MCP', mcpServer: 'memda ', mcpTool: 'memda_worker_wait', command: 'memda .memda_worker_wait({})', warning: '' },
        { tool: 'mcp' },
      );
      assert.strictEqual(spaced.riskLevel, 'medium');
    });
  });
});
