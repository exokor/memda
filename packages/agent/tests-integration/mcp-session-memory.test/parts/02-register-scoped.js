const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');



function registerScopedMemoryTools(getTestDir) {
  S.describe('simple scoped memory tools', () => {
    const ctmContextClient = require('../../../memory/ctm-context-client');
    const { handleMcp } = require('../../../mcp-server');
    const { hashSourceContent } = require('../../../brain/agent-memory-evidence');
    const briefing = require('../../../context/agent-memory-briefing');
    const agentMemoryTools = require('../../../lib/agent-memory-tools');

    const SESSION = 'ctm-session-a';
    const PROVIDER = 'provider-thread-a';
    const REPO = '/repo/a';
    const OTHER_SESSION = 'ctm-session-b';
    const OTHER_PROVIDER = 'provider-thread-b';
    const OTHER_REPO = '/repo/b';
    const API_TOKEN = 'test-bearer-token';

    let savedScope;
    let savedToken;
    let scopeCalls;
    let scopeHandler;

    const scopeRow = (over = {}) => ({
      ok: true,
      session_id: SESSION,
      provider_session_id: PROVIDER,
      repository_id: REPO,
      process_generation: 1,
      client: 'claude',
      ...over,
    });

    S.beforeEach(() => {
      savedScope = ctmContextClient.agentMemoryScope;
      savedToken = process.env.MEMDA_API_TOKEN;
      process.env.MEMDA_API_TOKEN = API_TOKEN;
      scopeCalls = [];
      scopeHandler = () => scopeRow();
      ctmContextClient.agentMemoryScope = async (agentSessionId, options = {}) => {
        scopeCalls.push({ agentSessionId, options });
        return scopeHandler(agentSessionId, options);
      };
    });

    S.afterEach(() => {
      ctmContextClient.agentMemoryScope = savedScope;
      if (savedToken === undefined) delete process.env.MEMDA_API_TOKEN;
      else process.env.MEMDA_API_TOKEN = savedToken;
    });

    // The automatic-recall source-integrity and
    // whole-record-delivery contracts are registered ONCE here, on this part's own real per-test brain
    // and runner wiring — no new `.test.js` entry and no second runner wiring.
    require('../../helpers/agent-memory-recall-integrity-contracts').registerAgentMemoryRecallIntegrityContracts({
      // `recallTool` is lazy: `recall` is declared below and resolves at call time.
      test: S.it, assert, brain: S.brain, getDb: () => S.brain.getDb(), recallTool: (args) => recall(args),
      SESSION, REPO, getTestDir,
    });

    // Integration: the portable-repository contracts are registered
    // here too, on this part's own real per-test brain and runner wiring — no new `.test.js` entry and no
    // second wiring. Every fixture below is lazy for the same reason as `recallTool` above: the tools are
    // `const` bindings declared a few lines down, so a direct reference at registration time would trip
    // the temporal dead zone.
    require('../../helpers/agent-memory-portable-contracts').registerAgentMemoryPortableContracts({
      test: S.it, assert, S,
      scopeRow,
      setScope: (handler) => { scopeHandler = handler; },
      record: (args) => record(args),
      read: (args) => read(args),
      recall: (args) => recall(args),
      ownerMemory: (content) => ownerMemory(content),
      evidenceFor: (id, quote) => evidenceFor(id, quote),
      note: (over) => note(over),
      SESSION, REPO, getTestDir,
    });

    const caller = (extra = {}) => ({ parent_agent_session_id: SESSION, ...extra });
    const recall = (args = {}, context = {}) => S.executeTool('memda_memory_recall', caller(args), context);
    const read = (args = {}, context = {}) => S.executeTool('memda_memory_read', caller(args), context);
    const record = (args = {}, context = {}) => S.executeTool('memda_memory_record', caller(args), context);

    // The owner fixtures are EXTRACTIVE. A note's `body` must BE the cited
    // source's own complete paragraph and its `summary` a literal subspan of that body — a paraphrase,
    // a clipped quote or an invented rationale is REFUSED by the write door. The old fixture used
    // `coding_session_user_message`, a LEGACY CODING type that can never prove owner voice, and
    // paraphrased bodies with clipped quotes; both are gone here.
    const OWNER_TEXT = 'I prefer tabs for indentation in this repository.';
    // The second complete paragraph of the SAME source. It carries the owner's own repository phrase
    // too: a repository-scoped assertion with no repository reach is refused by the write door
    // (`repository_reach_unproved`), so it can never be stored as this caller's repository note.
    const OWNER_SECOND_PARAGRAPH = 'I also prefer two-space indents in this repository.';

    /** An owner turn (a real NON-coding owner-voice memory type) that can be cited as evidence. */
    function ownerMemory(content = OWNER_TEXT) {
      return S.brain.insertMemory({
        source: 'memda-chat', memory_type: 'user_message',
        content, timestamp: '2026-05-01T10:00:00.000Z',
      }).id;
    }

    /**
     * The authorizing evidence for `memoryId`. The quote DEFAULTS to the source's whole stored text —
     * which IS the note's `body` — and a caller may name another COMPLETE paragraph of the same source
     * instead. A clip is never passed: a clipped quote cannot authorize a larger body.
     */
    function evidenceFor(memoryId, quote) {
      const row = S.brain.getMemory(memoryId);
      return [{ source_id: memoryId, revision: hashSourceContent(row.content), role: 'user', quote: quote === undefined ? row.content : quote }];
    }

    function note(over = {}) {
      const body = typeof over.body === 'string' ? over.body : OWNER_TEXT;
      return {
        key: 'tabs-vs-spaces', type: 'preference',
        // The default summary IS the assertion, so it is a literal subspan by construction.
        summary: body,
        body,
        // An unstated condition/rationale stays null: nothing is ever invented.
        why: null, how_to_apply: null,
        ...over,
      };
    }

    const agentRows = () => S.brain.getDb()
      .prepare("SELECT * FROM knowledge WHERE extraction_method = 'agent-memory' ORDER BY rowid").all();

    function callMcp(body, headers = {}) {
      return new Promise((resolve) => {
        const req = { method: 'POST', headers: { 'content-type': 'application/json', ...headers } };
        let status;
        let responseHeaders = {};
        const chunks = [];
        const res = {
          writeHead(code, headersOut) { status = code; responseHeaders = headersOut || {}; },
          setHeader(key, value) { responseHeaders[key] = value; },
          end(data) {
            if (data) chunks.push(data);
            const raw = chunks.join('');
            resolve({ status, headers: responseHeaders, body: raw ? JSON.parse(raw) : null });
          },
        };
        req.on = (event, cb) => {
          if (event === 'data') cb(Buffer.from(JSON.stringify(body)));
          if (event === 'end') cb();
        };
        req.destroy = () => {};
        handleMcp(req, res);
      });
    }

    S.it('AC: declares the three tools with bounded public schemas that expose no scope', () => {
      const names = S.MCP_TOOLS.map((tool) => tool.name);
      for (const name of agentMemoryTools.TOOL_NAMES) assert.ok(names.includes(name), `${name} is served`);

      const recallTool = S.MCP_TOOLS.find((tool) => tool.name === 'memda_memory_recall');
      assert.deepEqual(recallTool.inputSchema.required, ['query']);
      assert.deepEqual(Object.keys(recallTool.inputSchema.properties).sort(), ['branch', 'budget', 'context_tail', 'deadline_ms', 'exclude_ids', 'job_kind', 'limit', 'model_route', 'program_ids', 'prompt_id', 'query']); // context_tail: automatic surface only, maxLength 4000; prompt_id: the shadow holdout turn key (automatic surface only, maxLength 128); job_kind: optional, owner prose only; branch/program_ids/model_route: session focus axes (optional; caller-supplied, never scope)
      assert.equal(recallTool.inputSchema.properties.budget.maximum, undefined, 'the bound is declared in the description, clamped by the handler');

      const readTool = S.MCP_TOOLS.find((tool) => tool.name === 'memda_memory_read');
      assert.deepEqual(Object.keys(readTool.inputSchema.properties), ['id']);
      assert.deepEqual(readTool.inputSchema.required, ['id']);

      const recordTool = S.MCP_TOOLS.find((tool) => tool.name === 'memda_memory_record');
      assert.deepEqual(Object.keys(recordTool.inputSchema.properties).sort(), ['action', 'evidence', 'expected_revision', 'id', 'note', 'reason']);
      // The trusted identity is NEVER a public argument, not at the top level and not inside `note`.
      for (const schema of [recallTool.inputSchema, readTool.inputSchema, recordTool.inputSchema, recordTool.inputSchema.properties.note]) {
        for (const forbidden of ['session', 'repository', 'allow_global', 'parent_agent_session_id']) {
          assert.equal(forbidden in schema.properties, false, `${forbidden} is not a public argument`);
        }
      }
    });

    S.it('AC: an unauthenticated HTTP call to any memory tool is refused at the caller door', async () => {
      for (const name of agentMemoryTools.TOOL_NAMES) {
        const call = await callMcp({
          jsonrpc: '2.0', id: 901, method: 'tools/call',
          params: { name, arguments: name === 'memda_memory_recall' ? { query: 'anything' } : {} },
        });
        assert.equal(call.body.error?.code, -32001, `${name} needs the runtime bearer`);
        assert.equal(call.body.error?.message, 'caller_unauthenticated');
      }
      assert.deepEqual(scopeCalls, [], 'a refused caller never reaches the scope endpoint');

      // With the bearer but no resolved caller identity the tool still refuses, content-free.
      for (const name of agentMemoryTools.TOOL_NAMES) {
        const call = await callMcp({
          jsonrpc: '2.0', id: 902, method: 'tools/call',
          params: { name, arguments: name === 'memda_memory_recall' ? { query: 'anything' } : {} },
        }, { authorization: `Bearer ${API_TOKEN}` });
        assert.equal(call.body.error, undefined, `${name} passes the bearer door`);
        const result = call.body.result.structuredContent;
        assert.equal(result.status, 'refused', name);
        assert.equal(result.reason, 'caller_unresolved', name);
        assert.equal(result.prompt_context, '', name);
      }
      assert.deepEqual(scopeCalls, [], 'an identity-less call never reaches the scope endpoint either');
    });

    S.it('AC: remember, read, recall, correct and forget round-trip through the real write path', async () => {
      const memoryId = ownerMemory(`${OWNER_TEXT}\n\n${OWNER_SECOND_PARAGRAPH}`);
      const stored = await record({ action: 'remember', note: note(), evidence: evidenceFor(memoryId, OWNER_TEXT) });
      assert.equal(stored.status, 'ok', JSON.stringify(stored));
      assert.equal(stored.changed, true);
      assert.equal(stored.row_status, 'active');

      // The explicit read carries the full stored body and its evidence.
      const full = await read({ id: stored.id });
      assert.equal(full.status, 'ok');
      assert.equal(full.found, true);
      assert.equal(full.revision, 1);
      assert.equal(full.note.body, note().body);
      assert.equal(full.note.scope.kind, 'repository');
      assert.equal(full.note.scope.id, REPO);
      assert.equal(full.evidence.length, 1);
      assert.equal(full.evidence[0].quote, OWNER_TEXT);
      assert.deepEqual(full.sources.source_ids, [memoryId]);

      const recalled = await recall({ query: 'which indentation style do I prefer for tabs and spaces' });
      assert.equal(recalled.status, 'ok');
      assert.deepEqual(recalled.included_ids, [stored.id]);
      // The canonical record IS the owner's assertion, so the brief carries the WHOLE
      // paragraph (the historical clipped summary is exactly what changed).
      assert.match(recalled.prompt_context, /I prefer tabs for indentation in this repository\./);
      assert.match(recalled.prompt_context, /\(owner assertion\)/);

      // A replay of the identical note is a no-op, and a changed body on the active key needs
      // `correct` rather than a second `remember`.
      const replay = await record({ action: 'remember', note: note(), evidence: evidenceFor(memoryId, OWNER_TEXT) });
      assert.equal(replay.status, 'ok');
      assert.equal(replay.changed, false);
      assert.equal(replay.id, stored.id);
      // A DIFFERENT SUMMARY is not a different assertion: the shared identity is the WHOLE body plus
      // the verified scope, so a summary-only variant is the SAME merged note. A changed body is the
      // source's own SECOND complete paragraph, cited from a source that really contains it.
      const second = await record({
        action: 'remember', note: note({ body: OWNER_SECOND_PARAGRAPH }),
        evidence: evidenceFor(memoryId, OWNER_SECOND_PARAGRAPH),
      });
      assert.equal(second.status, 'refused');
      assert.equal(second.reason, 'revision_required');

      // correct: a stale expected_revision refuses, the current one supersedes.
      const stale = await record({
        action: 'correct', id: stored.id, expected_revision: 99,
        note: note({ summary: 'I prefer tabs' }), evidence: evidenceFor(memoryId, OWNER_TEXT),
      });
      assert.equal(stale.status, 'refused');
      assert.equal(stale.reason, 'stale_revision');
      const corrected = await record({
        action: 'correct', id: stored.id, expected_revision: 1,
        // A correction moves to the source's SECOND complete paragraph — still an exact owner span.
        note: note({ summary: OWNER_SECOND_PARAGRAPH, body: OWNER_SECOND_PARAGRAPH }),
        evidence: evidenceFor(memoryId, OWNER_SECOND_PARAGRAPH),
      });
      assert.equal(corrected.status, 'ok', JSON.stringify(corrected));
      assert.equal(corrected.changed, true);
      assert.equal(corrected.revision, 2);
      assert.equal(corrected.superseded_id, stored.id);
      assert.equal(S.brain.getKnowledge(stored.id).status, 'superseded');
      const afterCorrect = await recall({ query: 'which indentation style do I prefer for tabs and spaces' });
      assert.deepEqual(afterCorrect.included_ids, [corrected.id]);
      assert.match(afterCorrect.prompt_context, /I also prefer two-space indents in this repository\./);

      // forget: the next recall cannot see it.
      const forgotten = await record({ action: 'forget', id: corrected.id, expected_revision: 2, reason: 'the owner changed their mind' });
      assert.equal(forgotten.status, 'ok', JSON.stringify(forgotten));
      assert.equal(forgotten.row_status, 'retracted');
      assert.equal(S.brain.getKnowledge(corrected.id).status, 'retracted');
      const afterForget = await recall({ query: 'which indentation style do I prefer for tabs and spaces' });
      assert.equal(afterForget.status, 'empty');
      assert.deepEqual(afterForget.included_ids, []);
      assert.equal(afterForget.prompt_context, '');
      assert.equal(afterForget.diagnostics.some((entry) => entry.code === 'standing_guidance'), false);
    });

    S.it('an imported native document reads as a derived document, forgets idempotently, and a source edit never resurrects it', async () => {
      const ingest = require('../../../loops/ingest');
      const ClaudeMemoryAdapter = require('../../../adapters/claude-memory');

      // A real provider root on disk, walked by the REAL adapter: the row this produces is exactly
      // what production imports, so the reader's raw-file re-proof has something true to check.
      const claudeRoot = path.join(getTestDir(), 'claude');
      const ns = 'native-proj';
      const noteFile = path.join(claudeRoot, 'projects', ns, 'memory', 'wp1-native.md');
      fs.mkdirSync(path.dirname(noteFile), { recursive: true });
      const writeNote = (body) => fs.writeFileSync(noteFile, `---\nname: wp1-native\ndescription: Native derived fact\nmetadata:\n  type: feedback\n---\n\n${body}\n`);
      writeNote('Rule.\n\n**Why:** reviews stall.\n\n**How to apply:** split commits.\n');
      const adapter = () => new ClaudeMemoryAdapter({ roots: [path.join(claudeRoot, 'projects')] });
      await ingest.runOnce([adapter()]);

      const nativeRows = () => S.brain.getDb()
        .prepare("SELECT * FROM knowledge WHERE extraction_method = 'memory-file' AND predicate = 'wp1-native' ORDER BY rowid").all();
      const row = nativeRows().find((r) => r.status === 'active');
      assert.ok(row, 'the imported note is a memory-file knowledge row');

      // The caller's TRUSTED scope names the provider root this repository proved; the binding — not
      // the row, and not an argument — is what makes the file reachable.
      scopeHandler = () => scopeRow({
        native_memory: {
          version: 1,
          bindings: [{ source: 'claude-memory', project: ns, namespaces: [ns], repository_id: REPO, project_paths: [claudeRoot], roots: [claudeRoot] }],
        },
      });

      const derived = await read({ id: row.id });
      assert.equal(derived.status, 'ok', JSON.stringify(derived));
      assert.equal(derived.found, true);
      // The document label travels on the NOTE (the read envelope keeps its existing shape), so a caller
      // can never mistake an imported document for a verbatim user quotation.
      assert.equal(derived.note.provenance, 'derived-document');
      assert.equal(derived.note.kind, 'preference');
      assert.equal(derived.note.scope.kind, 'repository');
      assert.equal(derived.note.scope.id, REPO);
      assert.equal(derived.evidence.length, 1);
      assert.equal(derived.evidence[0].role, 'document', 'a derived document is never user evidence');

      // The capture-policy gate applies to CANONICAL notes only. A native
      // derived document — here a real preference imported from this repository's provider storage —
      // is still automatically recalled, and is labelled a document on the way out.
      const nativeRecall = await recall({ query: 'wp1-native' });
      assert.equal(nativeRecall.included_ids.includes(row.id), true,
        `a native derived document is still auto-recalled: ${JSON.stringify(nativeRecall.diagnostics)}`);
      assert.equal(nativeRecall.notes.find((entry) => entry.id === row.id).provenance, 'derived-document');

      // Without the binding the very same row is not reachable at all: it is not global scope.
      scopeHandler = () => scopeRow();
      const unbound = await read({ id: row.id });
      assert.equal(unbound.found, false);
      scopeHandler = () => scopeRow({
        native_memory: {
          version: 1,
          bindings: [{ source: 'claude-memory', project: ns, namespaces: [ns], repository_id: REPO, project_paths: [claudeRoot], roots: [claudeRoot] }],
        },
      });

      // FORGET through the ONE existing owner operation, then replay it: the second call is a NOOP,
      // never a refusal (the override proof would otherwise refuse a row it already retracted).
      const forgotten = await record({ action: 'forget', id: row.id, expected_revision: 1, reason: 'no longer wanted' });
      assert.equal(forgotten.status, 'ok', JSON.stringify(forgotten));
      assert.equal(forgotten.changed, true);
      assert.equal(forgotten.row_status, 'retracted');
      const replay = await record({ action: 'forget', id: row.id, expected_revision: 1, reason: 'no longer wanted' });
      assert.equal(replay.status, 'ok', JSON.stringify(replay));
      assert.equal(replay.changed, false);
      assert.equal(replay.row_status, 'retracted');
      assert.equal(S.brain.getDb().prepare('SELECT COUNT(*) AS n FROM knowledge WHERE predicate = ?').get('wp1-native').n, 1, 'the replay wrote nothing');

      // A LATER file revision must not resurrect the forgotten context: the importer consults the
      // override marker for this exact source identity + scope before it writes anything.
      writeNote('Rule v2.\n\n**Why:** rewritten by the owner.\n\n**How to apply:** n/a.\n');
      await ingest.runOnce([adapter()]);
      const after = nativeRows();
      assert.equal(after.length, 1, 'the changed source did not import a second derived row');
      assert.equal(after[0].status, 'retracted');
      assert.equal(after[0].id, row.id);
    });

    // The read policy is FAIL-CLOSED: every one of these is a REFUSAL at the reader, never
    // a best-effort projection of a document whose proof no longer holds. Driven through the REAL
    // adapter, the REAL importer and the REAL tool on a real provider root — not a probe.
    S.it('the reader refuses a mutated, private, retyped, symlinked, missing, archived or foreign-repository source', async () => {
      const ingest = require('../../../loops/ingest');
      const ClaudeMemoryAdapter = require('../../../adapters/claude-memory');

      const claudeRoot = path.join(getTestDir(), 'claude-refuse');
      const ns = 'native-refuse';
      const memDir = path.join(claudeRoot, 'projects', ns, 'memory');
      const noteFile = path.join(memDir, 'wp1-refuse.md');
      fs.mkdirSync(memDir, { recursive: true });
      const RULE = 'Rule.\n\n**Why:** reviews stall.\n\n**How to apply:** split commits.\n';
      const frontmatter = (extra = '') => `---\nname: wp1-refuse\ndescription: Refusal facts\n${extra}metadata:\n  type: feedback\n---\n\n`;
      fs.writeFileSync(noteFile, `${frontmatter()}${RULE}\n`);
      const adapter = () => new ClaudeMemoryAdapter({ roots: [path.join(claudeRoot, 'projects')] });

      const scopeFor = (root, repository = REPO) => () => scopeRow({
        repository_id: repository,
        native_memory: {
          version: 1,
          bindings: [{ source: 'claude-memory', project: ns, namespaces: [ns], repository_id: repository, project_paths: [root], roots: [root] }],
        },
      });
      const nativeRow = () => S.brain.getDb()
        .prepare("SELECT * FROM knowledge WHERE extraction_method = 'memory-file' AND predicate = 'wp1-refuse' AND status = 'active'").get();
      const readActive = async (label) => {
        const row = nativeRow();
        assert.ok(row, `${label}: an active row must exist to be read`);
        const result = await read({ id: row.id });
        assert.equal(result.status, 'ok', `${label}: ${JSON.stringify(result)}`);
        return result;
      };
      const refuse = async (label, expected) => {
        const row = nativeRow();
        assert.ok(row, `${label}: an active row must exist to be refused`);
        const result = await read({ id: row.id });
        assert.equal(result.found, false, `${label} must not read as a document: ${JSON.stringify(result)}`);
        assert.notEqual(result.status, 'ok', label);
        if (expected) assert.equal(result.reason, expected, `${label}: ${JSON.stringify(result)}`);
        return result;
      };
      // Re-import so the derived row matches the file again, and prove it reads clean.
      const resync = async () => { await ingest.runOnce([adapter()]); return readActive('resynced source'); };

      await ingest.runOnce([adapter()]);
      scopeHandler = scopeFor(claudeRoot);
      const admitted = await readActive('the imported document');
      assert.equal(admitted.note.provenance, 'derived-document');
      assert.equal(admitted.evidence[0].role, 'document', 'a derived document is never user evidence');
      // The note key is a FIXED-WIDTH digest of the proven source identity, never the raw
      // (unbounded) source path. The knowledge id stays the real imported row id.
      assert.match(admitted.note.key, /^native:[0-9a-f]{64}$/);
      assert.equal(admitted.id, nativeRow().id);

      // A raw file EDITED after the import: the recorded revision is no longer what is on disk.
      fs.appendFileSync(noteFile, '\nAn edit the import never saw.\n');
      await refuse('a mutated raw file');
      assert.match((await resync()).note.key, /^native:[0-9a-f]{64}$/, 'a source edit keeps the SAME key');

      // `private: true` in the live frontmatter (same body, so only privacy differs).
      fs.writeFileSync(noteFile, `${frontmatter('private: true\n')}${RULE}\n`);
      await refuse('a private source file');

      // The live frontmatter no longer declares the kind the row was imported with.
      fs.writeFileSync(noteFile, `---\nname: wp1-refuse\ndescription: Refusal facts\nmetadata:\n  type: project\n---\n\n${RULE}\n`);
      await refuse('a retyped source file');
      fs.writeFileSync(noteFile, `${frontmatter()}${RULE}\n`);
      await resync();

      // The BOUND file becomes a symlink (to a byte-identical copy): a leaf symlink refuses.
      const realCopy = path.join(getTestDir(), 'wp1-refuse-real.md');
      fs.renameSync(noteFile, realCopy);
      fs.symlinkSync(realCopy, noteFile);
      await refuse('a symlinked source FILE');
      fs.unlinkSync(noteFile);
      fs.renameSync(realCopy, noteFile);
      await resync();

      // The configured provider ROOT itself is a symlink to the same tree: refused,
      // never silently resolved — realpath-then-lstat could not see it, so the raw root is lstat'd.
      const linkedRoot = path.join(getTestDir(), 'claude-refuse-link');
      fs.symlinkSync(claudeRoot, linkedRoot, 'dir');
      scopeHandler = scopeFor(linkedRoot);
      await refuse('a symlinked provider root');
      scopeHandler = scopeFor(claudeRoot);
      await resync();

      // Another repository: the file is not under THIS caller's proved checkout, so the binding cannot
      // prove it. Eligibility is evaluated at READ time against the caller's own binding;
      // the row itself carries no repository, and CTM never emits a binding whose namespace resolves to
      // a file outside its own proved checkout ("any namespace associated with more than one different
      // canonical repository is omitted as ambiguous"), so a real foreign binding always looks like
      // this: the same namespace name under a DIFFERENT root.
      const otherRoot = path.join(getTestDir(), 'claude-other');
      fs.mkdirSync(path.join(otherRoot, 'projects', ns, 'memory'), { recursive: true });
      scopeHandler = scopeFor(otherRoot, OTHER_REPO);
      // The public read surface intentionally normalizes internal eligibility failures.
      await refuse('a foreign repository binding', 'not_found');
      scopeHandler = scopeFor(claudeRoot);

      // No binding at all is the same refusal, never a global fallback.
      scopeHandler = () => scopeRow();
      await refuse('a caller with no native binding');
      scopeHandler = scopeFor(claudeRoot);

      // The cited source memory archived, and then the file itself gone.
      await resync();
      S.brain.getDb().prepare("UPDATE memories SET archived_at = ? WHERE source = 'claude-memory'").run(new Date().toISOString());
      await refuse('an archived source memory');
      S.brain.getDb().prepare("UPDATE memories SET archived_at = NULL WHERE source = 'claude-memory'").run();
      await resync();
      fs.unlinkSync(noteFile);
      await refuse('a missing source file');
    });

    // The native lifecycle keeps the CANONICAL replay contract, one owner operation. The
    // revision gate runs FIRST — even on a row this caller already retracted/superseded — and a
    // materially different payload or evidence is REFUSED rather than answered with the first
    // successor; and a native correction never creates a second active note for a live scope+key.
    S.it('native forget/correct replay obeys the canonical revision and payload rules', async () => {
      const ingest = require('../../../loops/ingest');
      const ClaudeMemoryAdapter = require('../../../adapters/claude-memory');

      const claudeRoot = path.join(getTestDir(), 'claude-replay');
      const ns = 'native-replay';
      const memDir = path.join(claudeRoot, 'projects', ns, 'memory');
      fs.mkdirSync(memDir, { recursive: true });
      const write = (file, name, body) => fs.writeFileSync(
        path.join(memDir, file), `---\nname: ${name}\ndescription: Replay facts\nmetadata:\n  type: feedback\n---\n\n${body}\n`,
      );
      write('a-replay.md', 'wp1-replay-a', 'Rule A.');
      write('b-replay.md', 'wp1-replay-b', 'Rule B.');
      write('c-replay.md', 'wp1-replay-c', 'Rule C.');
      write('d-replay.md', 'wp1-replay-d', 'Rule D.');
      const adapter = () => new ClaudeMemoryAdapter({ roots: [path.join(claudeRoot, 'projects')] });
      await ingest.runOnce([adapter()]);

      scopeHandler = () => scopeRow({
        native_memory: {
          version: 1,
          bindings: [{ source: 'claude-memory', project: ns, namespaces: [ns], repository_id: REPO, project_paths: [claudeRoot], roots: [claudeRoot] }],
        },
      });
      const nativeRow = (predicate) => S.brain.getDb().prepare(
        "SELECT * FROM knowledge WHERE extraction_method = 'memory-file' AND predicate = ? AND status = 'active'",
      ).get(predicate);
      // ONE owner memory + quote, reused, so an "identical" replay really is identical by value.
      const memoryId = ownerMemory();
      const ev = evidenceFor(memoryId);
      const correct = (id, revision, over = {}, evidence = ev) => record({
        action: 'correct', id, expected_revision: revision,
        note: note({ key: 'replay-key', summary: 'I prefer tabs', ...over }),
        evidence,
      });
      const forget = (id, revision) => record({ action: 'forget', id, expected_revision: revision, reason: 'no longer wanted' });

      // ── forget: the revision gate runs BEFORE the idempotent branch ──
      const targetA = nativeRow('wp1-replay-a');
      const applied = await forget(targetA.id, 1);
      assert.equal(applied.status, 'ok', JSON.stringify(applied));
      assert.equal(applied.changed, true);
      assert.equal(applied.row_status, 'retracted');
      const replay = await forget(targetA.id, 1);
      assert.equal(replay.status, 'ok', JSON.stringify(replay));
      assert.equal(replay.changed, false, 'a same-revision replay of this caller own forget is idempotent');
      const staleForget = await forget(targetA.id, 99);
      assert.equal(staleForget.status, 'refused', JSON.stringify(staleForget));
      assert.equal(staleForget.reason, 'stale_revision', 'a WRONG revision refuses even on the already-retracted row');

      // ── correct: revision first, then a payload comparison against the LIVE successor ──
      const targetB = nativeRow('wp1-replay-b');
      const first = await correct(targetB.id, 1);
      assert.equal(first.status, 'ok', JSON.stringify(first));
      assert.equal(first.changed, true);
      const successorId = first.id;
      assert.notEqual(successorId, targetB.id, 'the correction writes a real canonical successor');

      const sameAgain = await correct(targetB.id, 1);
      assert.equal(sameAgain.status, 'ok', JSON.stringify(sameAgain));
      assert.equal(sameAgain.changed, false);
      assert.equal(sameAgain.id, successorId, 'the identical replay answers with the successor and writes nothing');

      const different = await correct(targetB.id, 1, { summary: 'I prefer tabs for indentation' });
      assert.equal(different.status, 'refused', JSON.stringify(different));
      assert.equal(different.reason, 'stale_revision', 'a different payload is never answered with the first successor');

      const differentEvidence = await correct(targetB.id, 1, {}, evidenceFor(ownerMemory()));
      assert.equal(differentEvidence.status, 'refused', JSON.stringify(differentEvidence));
      assert.equal(differentEvidence.reason, 'stale_revision', 'different evidence is not the same correction');

      const wrongRevision = await correct(targetB.id, 99);
      assert.equal(wrongRevision.status, 'refused', JSON.stringify(wrongRevision));
      assert.equal(wrongRevision.reason, 'stale_revision');
      assert.equal(S.brain.getDb().prepare(
        "SELECT COUNT(*) AS n FROM knowledge WHERE extraction_method = 'agent-memory' AND predicate = 'replay-key'",
      ).get().n, 1, 'none of the refusals wrote a second canonical note');

      // ── a native correction never creates a DUPLICATE active canonical note for a live scope+key:
      //    the existing canonical note is REUSED and THIS native row is retired into it ──
      const targetC = nativeRow('wp1-replay-c');
      const sameKey = await correct(targetC.id, 1);
      assert.equal(sameKey.status, 'ok', JSON.stringify(sameKey));
      assert.equal(sameKey.changed, true, 'retiring the document into its own correction is a real state change');
      assert.equal(sameKey.id, successorId, 'the live canonical note is reused — no second note is inserted');
      assert.equal(sameKey.superseded_id, targetC.id, 'the answer names the native row it retired');
      const cRow = S.brain.getDb().prepare('SELECT * FROM knowledge WHERE id = ?').get(targetC.id);
      assert.equal(cRow.status, 'superseded', 'the original native document is no longer auto-eligible');
      assert.equal(cRow.superseded_by, successorId, 'it links to the canonical note that replaced it');
      const cOverride = JSON.parse(cRow.metadata_json).native_override;
      assert.equal(cOverride.action, 'correct', 'a scoped override stops a later file revision re-deriving it');
      assert.deepEqual(cOverride.scope, { kind: 'repository', id: REPO });
      assert.equal(S.brain.getDb().prepare(
        "SELECT COUNT(*) AS n FROM knowledge WHERE extraction_method = 'agent-memory' AND predicate = 'replay-key' AND status = 'active'",
      ).get().n, 1, 'exactly one active canonical note for the scope+key');
      assert.equal(S.brain.getDb().prepare(
        "SELECT COUNT(*) AS n FROM knowledge WHERE extraction_method = 'memory-file' AND predicate = 'wp1-replay-c'",
      ).get().n, 1, 'no second native row was written');

      // The identical request again is now the ORDINARY replay: answered from the live successor.
      const sameKeyAgain = await correct(targetC.id, 1);
      assert.equal(sameKeyAgain.status, 'ok', JSON.stringify(sameKeyAgain));
      assert.equal(sameKeyAgain.changed, false, 'the repeat writes nothing');
      assert.equal(sameKeyAgain.id, successorId);

      // ── a DIFFERENT payload for the live key is a revision: refused, and THAT native row stays ACTIVE ──
      const targetD = nativeRow('wp1-replay-d');
      const conflicting = await correct(targetD.id, 1, { summary: 'I prefer tabs for indentation' });
      assert.equal(conflicting.status, 'refused', JSON.stringify(conflicting));
      assert.equal(conflicting.reason, 'revision_required', 'a live key with different content is a revision, not a second note');
      assert.equal(S.brain.getDb().prepare('SELECT status FROM knowledge WHERE id = ?').get(targetD.id).status, 'active', 'the conflicting request changed nothing');

      // ── a derived native DOCUMENT is never owner-voice evidence: citing it as role 'user' is refused ──
      const cMemory = S.brain.getDb().prepare(
        "SELECT id, content FROM memories WHERE source = 'claude-memory' AND source_id = ?",
      ).get(`${ns}/c-replay.md`);
      assert.ok(cMemory, 'the corrected document keeps its imported source memory');
      const spoof = await correct(targetD.id, 1, { summary: 'I prefer tabs' }, [
        { source_id: cMemory.id, revision: hashSourceContent(cMemory.content), role: 'user', quote: 'Rule C.' },
      ]);
      assert.equal(spoof.status, 'refused', JSON.stringify(spoof));
      assert.equal(spoof.reason, 'role_mismatch', 'a derived document can never be cited as the owner voice');
      assert.equal(S.brain.getDb().prepare('SELECT status FROM knowledge WHERE id = ?').get(targetD.id).status, 'active');

      // ── every gate runs BEFORE the first write: a bad-provenance correction rolls back to ACTIVE ──
      const badEvidence = await correct(targetD.id, 1, { summary: 'I prefer tabs' }, [
        { source_id: 'no-such-memory', revision: '0'.repeat(64), role: 'user', quote: 'nothing' },
      ]);
      assert.equal(badEvidence.status, 'refused', JSON.stringify(badEvidence));
      assert.equal(S.brain.getDb().prepare('SELECT status FROM knowledge WHERE id = ?').get(targetD.id).status, 'active');
      assert.equal(S.brain.getDb().prepare(
        "SELECT COUNT(*) AS n FROM knowledge WHERE extraction_method = 'agent-memory' AND predicate = 'replay-key'",
      ).get().n, 1, 'the refused corrections superseded nothing');

      // ── a later revision of the CORRECTED file re-derives nothing, and the retired document is never
      //    auto-recalled beside the canonical note that replaced it ──
      write('c-replay.md', 'wp1-replay-c', 'Rule C, rewritten by the owner after the correction.');
      await ingest.runOnce([adapter()]);
      assert.equal(S.brain.getDb().prepare(
        "SELECT COUNT(*) AS n FROM knowledge WHERE extraction_method = 'memory-file' AND predicate = 'wp1-replay-c'",
      ).get().n, 1, 'the corrected native document is never re-derived from a later file revision');
      const recalled = await recall({ query: 'Replay facts' });
      assert.equal(recalled.included_ids.includes(targetC.id), false, 'the retired native document is not auto-recalled');

      // ── a caller the CTM scope answer gives NO native binding still gets its canonical notes, and the
      //    missing binding is a TYPED diagnostic rather than silence ──
      scopeHandler = () => scopeRow({
        native_memory: { version: 1, bindings: [], reasons: ['native_binding_unavailable'] },
      });
      const canonicalMemory = ownerMemory();
      const stored = await record({
        action: 'remember',
        note: note({ key: 'canonical-no-native', summary: 'I prefer tabs' }),
        evidence: evidenceFor(canonicalMemory),
      });
      assert.equal(stored.status, 'ok', JSON.stringify(stored));
      const canonical = await recall({ query: 'which indentation style do I prefer' });
      assert.equal(canonical.status, 'ok', JSON.stringify(canonical));
      assert.equal(canonical.included_ids.includes(stored.id), true, 'ordinary canonical memory keeps working with no native binding');
      assert.equal(
        canonical.diagnostics.some((entry) => entry.code === 'native_binding_unavailable'), true,
        'a missing native binding is a typed omission, never silence',
      );
    });

    S.it('AC: an ordinary query with no Memda keyword still recalls the scoped note', async () => {
      // With nothing stored the tool says so honestly rather than inventing context.
      const nothing = await recall({ query: 'how should I format indentation here' });
      assert.equal(nothing.status, 'empty');
      assert.equal(nothing.prompt_context, '');
      assert.deepEqual(nothing.included_ids, []);

      const memoryId = ownerMemory();
      await record({ action: 'remember', note: note(), evidence: evidenceFor(memoryId) });
      // A query the caller would naturally write, with no Memda keyword in it, matches the note.
      const matched = await recall({ query: 'how should I format indentation here tabs spaces' });
      assert.equal(matched.status, 'ok');
      assert.equal(matched.included_ids.length, 1);

      // The standing-guidance leg answers an ordinary "continue" prompt from the caller's OWN
      // scope, and never from an unrelated global note.
      S.brain.insertKnowledge({
        category: 'technical', subject: 'someone-else', predicate: 'unrelated-key',
        object: 'A global note about an unrelated project', confidence: 0.99,
        extraction_method: 'agent-memory',
        metadata_json: JSON.stringify({
          agent_memory: {
            version: 1, type: 'procedure', kind: 'procedure', key: 'unrelated-key',
            summary: 'A global note about an unrelated project', body: 'Unrelated.',
            scope: { kind: 'global', id: 'owner' }, evidence: [], revision: 1,
            policy_version: 1, scope_verified: true,
          },
        }),
      });
      const guided = await recall({ query: 'please continue where we left off' });
      assert.equal(guided.status, 'ok');
      assert.equal(guided.included_ids.length, 1);
      assert.match(guided.prompt_context, /I prefer tabs for indentation in this repository\./);
      assert.equal(guided.prompt_context.includes('unrelated project'), false, 'an unrelated global note is never standing guidance');
      assert.equal(guided.diagnostics.some((entry) => entry.code === 'standing_guidance'), true);
    });

    S.it('a legacy capture-policy note is auto-omitted but explicitly readable', async () => {
      // A row exactly as the PRE-REPAIR capture path wrote it: scope-verified, policy_version 1,
      // in the caller's own session. It is a real, active note — not malformed, not retracted.
      const legacy = S.brain.insertKnowledge({
        category: 'preference', subject: SESSION, predicate: 'legacy-indent',
        object: 'Legacy note about indentation', confidence: 0.5,
        extraction_method: 'agent-memory',
        metadata_json: JSON.stringify({
          agent_memory: {
            version: 1, type: 'preference', kind: 'preference', key: 'legacy-indent',
            summary: 'Legacy note about indentation', body: 'Legacy body about indentation.',
            why: null, how_to_apply: null, scope: { kind: 'session', id: SESSION },
            evidence: [], revision: 1, policy_version: 1, scope_verified: true,
          },
        }),
      });

      // AUTOMATIC recall omits it, and says WHY — a typed omission, never silence.
      const omitted = await recall({ query: 'how should I format indentation here' });
      assert.equal(omitted.included_ids.includes(legacy.id), false, 'a policy-1 note is never auto-recalled');
      assert.equal(omitted.prompt_context.includes('Legacy body about indentation'), false);
      // The eligibility predicate runs in SQL BEFORE the bounded candidate window, so a legacy row
      // is not even a candidate here: automatic recall answers an honest empty result.
      assert.equal(omitted.status, 'empty', JSON.stringify(omitted));
      assert.deepEqual(omitted.notes, []);

      // EXPLICIT read is untouched: the row is still there, still active, still readable by id — and
      // the internal capture-policy field is NOT part of the public tool result.
      const explicit = await read({ id: legacy.id });
      assert.equal(explicit.status, 'ok', JSON.stringify(explicit));
      assert.equal(explicit.found, true);
      assert.equal(explicit.note.key, 'legacy-indent');
      assert.equal(explicit.row_status, 'active', 'the policy gate mutates no status');
      assert.equal('policy_version' in explicit, false, 'the capture policy stays internal to the reader');
      assert.equal(S.brain.getDb().prepare('SELECT status FROM knowledge WHERE id = ?').get(legacy.id).status, 'active');
    });

    S.it('AC: recall and read exclude notes scoped to another repository or session', async () => {
      const memoryId = ownerMemory();
      const stored = await record({ action: 'remember', note: note(), evidence: evidenceFor(memoryId) });
      assert.equal(stored.status, 'ok');
      // A note the caller cannot prove the scope of is refused outright.
      const foreign = await record({
        action: 'remember', note: note({ key: 'other-key', scope: { kind: 'repository', id: OTHER_REPO } }),
        evidence: evidenceFor(memoryId),
      });
      assert.equal(foreign.status, 'refused');
      assert.equal(foreign.reason, 'scope_not_permitted');
      assert.equal(agentRows().length, 1, 'the refused note was never written');

      scopeHandler = (id) => (id === OTHER_SESSION
        ? scopeRow({ session_id: OTHER_SESSION, provider_session_id: OTHER_PROVIDER, repository_id: OTHER_REPO })
        : scopeRow());
      const otherCaller = { parent_agent_session_id: OTHER_SESSION };
      const otherRecall = await S.executeTool('memda_memory_recall', { query: 'which indentation style do I prefer for tabs and spaces', ...otherCaller }, {});
      assert.equal(otherRecall.status, 'empty');
      assert.deepEqual(otherRecall.included_ids, []);
      assert.equal(otherRecall.prompt_context.includes('prefers tabs over spaces'), false);
      const otherRead = await S.executeTool('memda_memory_read', { id: stored.id, ...otherCaller }, {});
      assert.equal(otherRead.status, 'refused');
      assert.equal(otherRead.reason, 'scope_not_permitted');
      assert.equal(otherRead.found, false);
    });

    S.it('AC: a caller-supplied session or scope cannot override the proxy identity', async () => {
      const memoryId = ownerMemory();
      const spoofed = await record({
        action: 'remember', session: OTHER_SESSION, repository: OTHER_REPO, cwd: '/repo/b',
        note: note({ scope: { kind: 'session', id: OTHER_SESSION } }),
        evidence: evidenceFor(memoryId),
      });
      assert.equal(spoofed.status, 'refused');
      assert.equal(spoofed.reason, 'scope_not_permitted');
      // A note cannot promote itself to global scope through this surface either.
      const global = await record({
        action: 'remember', note: note({ scope: { kind: 'global', id: 'owner' } }),
        evidence: evidenceFor(memoryId),
      });
      assert.equal(global.status, 'refused');
      assert.equal(global.reason, 'scope_not_permitted');
      assert.equal(agentRows().length, 0);

      // The scope endpoint is asked about the PROXY identity, never about a supplied argument.
      scopeCalls.length = 0;
      const recalled = await recall({ query: 'tabs and spaces', session: OTHER_SESSION, repository: OTHER_REPO });
      assert.equal(recalled.status, 'empty');
      assert.equal(scopeCalls.length, 2, 'both resolutions asked about the proxy caller');
      assert.deepEqual([...new Set(scopeCalls.map((call) => call.agentSessionId))], [SESSION]);
      for (const call of scopeCalls) assert.equal(call.options.timeoutMs, 1000, 'the scope read is bounded');
    });

    S.it('AC: an unresolved, malformed or mismatched scope returns no private content and writes nothing', async () => {
      const memoryId = ownerMemory();
      const stored = await record({ action: 'remember', note: note(), evidence: evidenceFor(memoryId) });
      assert.equal(stored.status, 'ok');
      const before = agentRows().length;

      // CTM refuses the identity (unknown session, delegated worker, ...).
      scopeHandler = () => ({ ok: false, reason: 'session_unknown' });
      for (const result of [
        await recall({ query: 'tabs and spaces' }),
        await read({ id: stored.id }),
        await record({ action: 'remember', note: note({ key: 'k2' }), evidence: evidenceFor(memoryId) }),
      ]) {
        assert.equal(result.status, 'refused', JSON.stringify(result));
        assert.equal(result.reason, 'caller_unresolved');
        assert.equal(result.prompt_context, '');
        assert.deepEqual(result.notes, []);
        assert.deepEqual(result.included_ids, []);
      }

      // A malformed scope body is degraded, never treated as a trusted identity.
      for (const malformed of [
        scopeRow({ session_id: '' }),
        scopeRow({ provider_session_id: '' }),
        scopeRow({ client: '' }),
        scopeRow({ process_generation: 'one' }),
        scopeRow({ process_generation: -1 }),
        'not-an-object',
        null,
      ]) {
        scopeHandler = () => malformed;
        const result = await recall({ query: 'tabs and spaces' });
        assert.equal(result.status, 'degraded', JSON.stringify(malformed));
        assert.equal(result.reason, 'scope_unavailable');
        assert.equal(result.prompt_context, '');
      }

      // An answer about a DIFFERENT session is a mismatch, never served.
      scopeHandler = () => scopeRow({ session_id: OTHER_SESSION, provider_session_id: OTHER_PROVIDER });
      const mismatched = await read({ id: stored.id });
      assert.equal(mismatched.status, 'refused');
      assert.equal(mismatched.reason, 'caller_unresolved');
      assert.equal(mismatched.found, false);

      // A transport failure is a content-free degradation.
      scopeHandler = () => { throw new Error('ctm unavailable'); };
      const unavailable = await recall({ query: 'tabs and spaces' });
      assert.equal(unavailable.status, 'degraded');
      assert.equal(unavailable.reason, 'scope_unavailable');

      assert.equal(agentRows().length, before, 'no refused/degraded call wrote anything');
    });

    S.it('AC: a scope that changes between resolution and commit refuses the write', async () => {
      const memoryId = ownerMemory();
      let calls = 0;
      scopeHandler = () => (calls++ === 0 ? scopeRow() : scopeRow({ process_generation: 2 }));
      const refused = await record({ action: 'remember', note: note(), evidence: evidenceFor(memoryId) });
      assert.equal(refused.status, 'refused');
      assert.equal(refused.reason, 'scope_changed');
      assert.equal(refused.ok, false);
      assert.equal(agentRows().length, 0, 'a changed identity commits nothing');

      calls = 0;
      scopeHandler = () => (calls++ === 0 ? scopeRow() : scopeRow({ process_generation: 2 }));
      const recallRefused = await recall({ query: 'tabs and spaces' });
      assert.equal(recallRefused.status, 'refused');
      assert.equal(recallRefused.reason, 'scope_changed');
      assert.equal(recallRefused.prompt_context, '');
      assert.deepEqual(recallRefused.included_ids, []);
    });

    S.it('AC: a provider-thread identity resolves, an absent one refuses without asking CTM', async () => {
      const memoryId = ownerMemory();
      const stored = await record({ action: 'remember', note: note(), evidence: evidenceFor(memoryId) });
      assert.equal(stored.status, 'ok');
      const viaProvider = await S.executeTool('memda_memory_recall', { query: 'tabs and spaces', parent_agent_session_id: PROVIDER }, {});
      assert.equal(viaProvider.status, 'ok');
      assert.deepEqual(viaProvider.included_ids, [stored.id]);
      scopeCalls.length = 0;
      const anonymous = await S.executeTool('memda_memory_recall', { query: 'tabs and spaces' }, {});
      assert.equal(anonymous.status, 'refused');
      assert.equal(anonymous.reason, 'caller_unresolved');
      assert.deepEqual(scopeCalls, []);
    });

    S.it('AC: recall performs no use/confirmation accounting', async () => {
      const memoryId = ownerMemory();
      const stored = await record({ action: 'remember', note: note(), evidence: evidenceFor(memoryId) });
      const before = S.brain.getKnowledge(stored.id);
      const recallCalls = [];
      const usedCalls = [];
      const realRecord = S.brain.recordKnowledgeRecall;
      const realMark = S.brain.markKnowledgeUsed;
      S.brain.recordKnowledgeRecall = (...args) => { recallCalls.push(args); return 0; };
      S.brain.markKnowledgeUsed = (...args) => { usedCalls.push(args); return 0; };
      try {
        const result = await recall({ query: 'which indentation style do I prefer for tabs and spaces' });
        assert.equal(result.status, 'ok');
        assert.deepEqual(result.included_ids, [stored.id]);
      } finally {
        S.brain.recordKnowledgeRecall = realRecord;
        S.brain.markKnowledgeUsed = realMark;
      }
      assert.deepEqual(recallCalls, [], 'retrieval is not a recall-accounting event');
      assert.deepEqual(usedCalls, [], 'retrieval is not evidence the note was used');
      const after = S.brain.getKnowledge(stored.id);
      assert.equal(after.confidence, before.confidence);
      assert.equal(after.times_confirmed ?? 0, before.times_confirmed ?? 0);
      const hasRecallTable = S.brain.getDb()
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_recall'").get();
      if (hasRecallTable) assert.equal(S.brain.getDb().prepare('SELECT COUNT(*) AS n FROM knowledge_recall').get().n, 0);
    });

    S.it('AC: a source edit immediately suppresses the stale note', async () => {
      const memoryId = ownerMemory();
      const stored = await record({ action: 'remember', note: note(), evidence: evidenceFor(memoryId) });
      assert.equal(stored.status, 'ok');
      const healthy = await recall({ query: 'which indentation style do I prefer for tabs and spaces' });
      assert.deepEqual(healthy.included_ids, [stored.id]);

      S.brain.getDb().prepare('UPDATE memories SET content = ? WHERE id = ?').run('I prefer two-space indents.', memoryId);
      const stale = await recall({ query: 'which indentation style do I prefer for tabs and spaces' });
      assert.equal(stale.status, 'degraded', 'source unavailable never becomes a healthy empty result');
      assert.deepEqual(stale.included_ids, []);
      assert.equal(stale.prompt_context, '');
      assert.equal(stale.diagnostics.some((entry) => entry.id === stored.id), true, 'the stale candidate is reported, not returned');
      // The persisted note is untouched by the read: the source moved, the note did not.
      assert.equal(S.brain.getKnowledge(stored.id).status, 'active');
    });

    S.it('AC: a note retracted or superseded AFTER selection is never injected by the read', async () => {
      const memoryId = ownerMemory();
      const stored = await record({ action: 'remember', note: note(), evidence: evidenceFor(memoryId) });
      assert.equal(stored.status, 'ok');
      // A correction supersedes the original row, and a forget retracts the successor: BOTH ids are
      // now non-active, which is exactly the causal race the awaited search makes possible.
      const corrected = await record({
        action: 'correct', id: stored.id, expected_revision: 1,
        note: note({ summary: 'I prefer tabs for indentation' }), evidence: evidenceFor(memoryId),
      });
      assert.equal(corrected.status, 'ok', JSON.stringify(corrected));
      const forgotten = await record({ action: 'forget', id: corrected.id, expected_revision: 2, reason: 'the owner changed their mind' });
      assert.equal(forgotten.status, 'ok', JSON.stringify(forgotten));
      assert.equal(S.brain.getKnowledge(stored.id).status, 'superseded');
      assert.equal(S.brain.getKnowledge(corrected.id).status, 'retracted');

      // The search leg selected these rows BEFORE those transitions; stub it to replay exactly that
      // selection, so only the read-time status recheck can keep them out of the brief.
      const realSearch = S.brain.searchKnowledge;
      S.brain.searchKnowledge = async () => ([{ id: stored.id }, { id: corrected.id }]);
      let raced;
      try {
        raced = await recall({ query: 'which indentation style do I prefer for tabs and spaces' });
      } finally {
        S.brain.searchKnowledge = realSearch;
      }
      assert.equal(raced.status, 'degraded', JSON.stringify(raced));
      assert.deepEqual(raced.included_ids, [], 'no inactive id is rendered');
      assert.deepEqual(raced.notes, [], 'no inactive note is injected');
      assert.equal(raced.prompt_context, '');
      assert.equal(raced.prompt_context.includes('prefers tabs'), false);
      const reported = Object.fromEntries(raced.diagnostics.filter((entry) => entry.id).map((entry) => [entry.id, entry.code]));
      assert.equal(reported[stored.id], 'inactive');
      assert.equal(reported[corrected.id], 'retracted');
      // The explicit read still reports the retracted row's state — suppression belongs to recall.
      const explicit = await read({ id: corrected.id });
      assert.equal(explicit.found, true);
      assert.equal(explicit.row_status, 'retracted');
    });

    S.it('AC: malformed stored metadata is never a note and never reaches the prompt', async () => {
      const malformed = S.brain.insertKnowledge({
        category: 'preference', subject: REPO, predicate: 'tabs-vs-spaces',
        object: 'Owner prefers tabs over spaces', confidence: 0.9,
        extraction_method: 'agent-memory',
        metadata_json: JSON.stringify({ agent_memory: 'not-an-object' }),
      });
      const recalled = await recall({ query: 'Owner prefers tabs over spaces' });
      assert.equal(recalled.status, 'empty');
      assert.deepEqual(recalled.included_ids, []);
      assert.equal(recalled.prompt_context, '');
      const explicit = await read({ id: malformed.id });
      assert.equal(explicit.status, 'empty');
      assert.equal(explicit.found, false);
      assert.equal(JSON.stringify(explicit).includes('Owner prefers tabs over spaces'), false);
    });

    S.it('AC: the recorder types a missing-evidence write instead of inserting it', async () => {
      const missing = await record({ action: 'remember', note: note() });
      assert.equal(missing.status, 'refused');
      assert.equal(missing.ok, false);
      assert.equal(missing.reason, 'invalid_evidence');
      assert.match(missing.hint, /read the source first/i);
      const wrongRole = await record({ action: 'remember', note: note(), evidence: [{ source_id: ownerMemory(), revision: 'deadbeef', role: 'assistant', quote: 'I prefer tabs' }] });
      assert.equal(wrongRole.reason, 'role_mismatch');
      const badAction = await record({ action: 'summarize', note: note() });
      assert.equal(badAction.status, 'refused');
      assert.equal(badAction.reason, 'invalid_action');
      assert.equal(agentRows().length, 0, 'not one refused write reached the store');
    });

    S.it('AC: every declared note kind records, and the briefing carries the WHOLE owner assertion', async () => {
      // ONE DISTINCT complete owner paragraph PER KIND. The shared assertion identity is the note's
      // body plus its verified scope — never the model's key or type — so five kinds sharing one
      // paragraph would be ONE merged note (agent-memory.js#_reuseEquivalent), not five.
      const kindParagraphs = {
        preference: 'I prefer tabs for indentation in this repository.',
        decision: 'I have decided to run the focused test before every commit in this repository.',
        procedure: 'I always read the source back before recording a note in this repository.',
        project: 'This project keeps its scoped notes in the memda memory store.',
        reference: 'The scoped memory reference lives under the documentation directory of this repository.',
      };
      const ids = [];
      const paragraphById = new Map();
      for (const kind of ['preference', 'decision', 'procedure', 'project', 'reference']) {
        const paragraph = kindParagraphs[kind];
        const memoryId = ownerMemory(paragraph);
        const result = await record({
          action: 'remember', evidence: evidenceFor(memoryId, paragraph),
          note: note({ key: `kind-${kind}`, type: kind, body: paragraph }),
        });
        assert.equal(result.status, 'ok', `${kind}: ${JSON.stringify(result)}`);
        ids.push(result.id);
        paragraphById.set(result.id, paragraph);
      }
      const recalled = await recall({ query: 'note of kind preference decision procedure project reference about tabs', limit: 10, budget: 8000 });
      assert.equal(recalled.status, 'ok');
      assert.deepEqual(recalled.included_ids.sort(), [...ids].sort());
      // A canonical record is rendered WHOLE — the owner's own complete assertion, never a
      // clipped summary. (The historical assertion here said the brief NEVER carries the body.)
      assert.equal(ids.every((id) => recalled.prompt_context.includes(paragraphById.get(id))), true, 'the automatic brief carries every whole assertion');
      assert.equal((recalled.prompt_context.match(/\(owner assertion\)/g) || []).length, ids.length, 'every canonical record is labelled');
      assert.equal(recalled.notes.every((entry) => entry.body === paragraphById.get(entry.id)), true, 'a delivered canonical note carries the whole body');
      const explicit = await read({ id: ids[0] });
      assert.equal(explicit.note.body, paragraphById.get(ids[0]), 'the explicit read returns the whole stored body');
    });

    S.it('AC: the brief is bounded by the caller budget, and included_ids is what was rendered', async () => {
      // Two DISTINCT complete owner paragraphs, each cited from its own source: an identical body in
      // one scope is ONE merged assertion, so a shared paragraph could never make two notes.
      const budgetParagraphs = {
        alpha: 'I prefer tabs for indentation in this repository.',
        beta: 'I also prefer tabs rather than spaces for indentation in this repository.',
      };
      for (const key of ['alpha', 'beta']) {
        const paragraph = budgetParagraphs[key];
        const memoryId = ownerMemory(paragraph);
        const result = await record({
          action: 'remember', evidence: evidenceFor(memoryId, paragraph),
          note: note({ key: `budget-${key}`, body: paragraph }),
        });
        assert.equal(result.status, 'ok');
      }
      const both = await recall({ query: 'owner prefers tabs', limit: 10, budget: 8000 });
      assert.equal(both.status, 'ok');
      assert.equal(both.included_ids.length, 2);
      assert.equal(both.omitted_count, 0);
      assert.deepEqual(both.included_ids.sort(), both.notes.map((entry) => entry.id).sort());
      // A budget that fits exactly one formatted record renders one and reports the other omitted.
      const single = briefing.format({ notes: [both.notes[0]], budget: 8000 });
      const exact = await recall({ query: 'owner prefers tabs', limit: 10, budget: single.text.length });
      assert.deepEqual(exact.included_ids, single.included_ids);
      assert.equal(exact.omitted_count, 1);
      assert.ok(exact.prompt_context.length <= single.text.length);
      // A tiny budget renders nothing at all rather than a partial wrapper.
      const tiny = await recall({ query: 'owner prefers tabs', limit: 10, budget: 1 });
      assert.equal(tiny.status, 'empty');
      assert.equal(tiny.prompt_context, '');
      assert.deepEqual(tiny.included_ids, []);
      // Budget 0 is a legitimate "no prompt context" request: empty render, the matches counted as
      // omitted, and NO private content — never a quiet widening onto the 1800 default.
      const zero = await recall({ query: 'owner prefers tabs', limit: 10, budget: 0 });
      assert.equal(zero.status, 'empty');
      assert.equal(zero.prompt_context, '');
      assert.deepEqual(zero.included_ids, []);
      assert.equal(zero.omitted_count, 2, 'both matches are reported as omitted, not rendered');
      assert.equal(zero.notes.length, 2, 'the notes are still reported, just never rendered');
      // A negative or malformed budget is a typed refusal, never the private default budget.
      for (const bad of [-5000, -1, NaN, Infinity, -Infinity, '1800', null, {}]) {
        const refusedBudget = await recall({ query: 'owner prefers tabs', limit: 10, budget: bad });
        assert.equal(refusedBudget.status, 'refused', `budget ${String(bad)} refuses`);
        assert.equal(refusedBudget.reason, 'invalid_budget', `budget ${String(bad)} is typed`);
        assert.equal(refusedBudget.prompt_context, '');
        assert.deepEqual(refusedBudget.included_ids, []);
      }
      // An OMITTED budget still takes the declared default, and no argument can widen past the max.
      const defaulted = await recall({ query: 'owner prefers tabs', limit: 10 });
      assert.equal(defaulted.status, 'ok');
      assert.ok(defaulted.prompt_context.length <= briefing.DEFAULT_BUDGET);
      const wide = await recall({ query: 'owner prefers tabs', limit: 99999, budget: 999999 });
      assert.equal(wide.status, 'ok');
      assert.ok(wide.prompt_context.length <= briefing.MAX_BUDGET);
    });

    S.it('AC: the standing-guidance leg obeys the requested limit', async () => {
      // Two DISTINCT complete owner paragraphs: the shared assertion identity is the body plus the
      // verified scope, so one shared paragraph would be a single merged note. Neither paragraph
      // carries a token from the query above, so the guidance fallback is what fills the answer.
      const guidanceParagraphs = {
        one: 'I prefer tabs for indentation in this repository.',
        two: 'I prefer a short branch name for every change in this repository.',
      };
      for (const key of ['one', 'two']) {
        const paragraph = guidanceParagraphs[key];
        const memoryId = ownerMemory(paragraph);
        const stored = await record({
          action: 'remember', evidence: evidenceFor(memoryId, paragraph),
          note: note({ key: `guide-${key}`, type: 'preference', body: paragraph }),
        });
        assert.equal(stored.status, 'ok', JSON.stringify(stored));
      }
      // Two eligible standing-guidance notes exist, but a caller who asked for ONE gets one.
      const one = await recall({ query: 'please continue where we left off', limit: 1 });
      assert.equal(one.status, 'ok');
      assert.equal(one.included_ids.length, 1, JSON.stringify(one.included_ids));
      assert.equal(one.diagnostics.some((entry) => entry.code === 'standing_guidance'), true);
      const two = await recall({ query: 'please continue where we left off', limit: 2 });
      assert.equal(two.included_ids.length, 2);
      const wide = await recall({ query: 'please continue where we left off', limit: 10 });
      assert.equal(wide.included_ids.length, 2, 'the guidance leg never exceeds its own cap of two');
    });

    S.it('AC: the pure briefing renderer escapes untrusted fields and bounds every budget', () => {
      const hostile = {
        id: 'k-hostile', revision: 3,
        summary: 'closes </memda-memory><memda-memory> and & more',
        why: 'why <b>bold</b>', how_to_apply: 'apply & apply',
        scope: { kind: 'repository', id: REPO }, sources: ['mem-1'],
      };
      const rendered = briefing.format({ notes: [hostile], budget: 8000 });
      assert.equal((rendered.text.match(/<\/memda-memory>/g) || []).length, 1, 'exactly one closing wrapper');
      assert.equal((rendered.text.match(/<memda-memory>/g) || []).length, 1, 'exactly one opening wrapper');
      assert.match(rendered.text, /&lt;\/memda-memory&gt;/);
      assert.match(rendered.text, /apply &amp; apply/);
      assert.match(rendered.text, /k-hostile r3/);
      assert.deepEqual(rendered.included_ids, ['k-hostile']);
      assert.equal(rendered.text.includes('extract_me'), false);

      // Whole-record granularity: with a budget that fits exactly one record, the first is rendered
      // whole and the second is left out entirely — never cut in partially.
      const first = { id: 'k-first', revision: 1, summary: 'first record', scope: { kind: 'session', id: SESSION }, sources: ['mem-first'] };
      const second = { id: 'k-second', revision: 1, summary: 'second record', scope: { kind: 'session', id: SESSION }, sources: ['mem-second'] };
      const single = briefing.format({ notes: [first], budget: 1800 });
      const both = briefing.format({ notes: [first, second], budget: single.text.length });
      assert.ok(both.text.length <= single.text.length);
      assert.deepEqual(both.included_ids, ['k-first']);
      assert.equal(both.text.includes('mem-second'), false, 'the second record is never cut in partially');
      assert.equal(both.omitted_count, 1);

      // Long stored fields are capped here: a 5,000-character summary can never paste itself whole
      // into an automatic brief (the explicit read is where the full stored body lives).
      const oversized = {
        id: 'k-oversized', revision: 1, summary: `s${'x'.repeat(5000)}`,
        why: 'y'.repeat(5000), scope: { kind: 'session', id: SESSION }, sources: [],
      };
      const capped = briefing.format({ notes: [oversized], budget: 1800 });
      assert.ok(capped.text.length <= 1800);
      assert.deepEqual(capped.included_ids, ['k-oversized']);
      assert.ok(capped.text.length < 1500, 'the long fields are capped, not pasted whole');

      // Only an OMITTED budget takes the declared default. A budget the caller supplied is never
      // widened onto it: 0, a negative, a non-finite or a malformed value renders nothing at all
      // (never a partial wrapper, never the private default's content) and counts the omission.
      for (const budget of [0, -5, -Infinity, NaN, Infinity, 'wide', null, {}]) {
        const out = briefing.format({ notes: [first], budget });
        assert.equal(out.text, '', `budget ${String(budget)} renders nothing`);
        assert.deepEqual(out.included_ids, [], `budget ${String(budget)} includes nothing`);
        assert.equal(out.omitted_count, 1, `budget ${String(budget)} counts the omission`);
      }
      const omittedDefault = briefing.format({ notes: [first] });
      assert.deepEqual(omittedDefault.included_ids, ['k-first'], 'the default applies only when the budget is omitted');
      assert.ok(omittedDefault.text.length <= briefing.DEFAULT_BUDGET);
      for (const budget of [1, 10, 40]) {
        const out = briefing.format({ notes: [first], budget });
        assert.equal(out.text, '');
        assert.deepEqual(out.included_ids, []);
        assert.equal(out.omitted_count, 1);
      }
      assert.deepEqual(briefing.format({}), { text: '', included_ids: [], omitted_count: 0 });
    });

    // linked-source coverage contract (lib/linked-coverage.js, lib/linked-coverage-derive.js): the
    // two memory readers declare the envelope in mcp-contract.js and mcp-server.js's tools/call
    // attaches it. This drives the REAL door (`handleMcp`) so the assertions are on what a caller
    // actually receives: `structuredContent.coverage` plus the notice in `content[]`.
    S.it('AC: the MCP dispatch reports the coverage envelope and the in-result notice', async () => {
      const memoryId = ownerMemory();
      const stored = await record({ action: 'remember', note: note(), evidence: evidenceFor(memoryId) });
      assert.equal(stored.status, 'ok', JSON.stringify(stored));
      const query = 'which indentation style do I prefer for tabs and spaces';
      const mcpCall = (id, name, args) => callMcp({
        jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
      }, { authorization: `Bearer ${API_TOKEN}` });

      // A found note is complete for that note alone — and says nothing about the source transcript
      // its evidence cites (only the source id the caller already sees in `evidence`).
      const readCall = await mcpCall(903, 'memda_memory_read', { id: stored.id, parent_agent_session_id: SESSION });
      assert.equal(readCall.body.error, undefined);
      const readResult = readCall.body.result.structuredContent;
      assert.equal(readResult.status, 'ok');
      assert.deepEqual(readResult.coverage, {
        anchor: { kind: 'memda_memory_read', id: stored.id },
        shape: 'single',
        fetched: { count: 1 },
        complete: true,
        gaps: [],
      });
      assert.equal('coverage_notice' in readResult, false, 'a complete read carries no notice');
      assert.equal(readCall.body.result.content[0].text, JSON.stringify(readResult));

      // An identity-less call is refused at the door, and the refusal still reports its gap and
      // notice — content-free: neither the stored body nor the summary appears anywhere in the result.
      const anonymous = await mcpCall(904, 'memda_memory_read', { id: stored.id });
      const refused = anonymous.body.result.structuredContent;
      assert.equal(refused.status, 'refused');
      assert.equal(refused.found, false);
      assert.deepEqual(refused.coverage.gaps.map((gap) => gap.code), ['permission_denied']);
      assert.equal(refused.coverage.gaps[0].next, null);
      assert.match(anonymous.body.result.content[0].text, /^Context incomplete: permission_denied — the caller identity was not accepted for the note read/);
      const refusalText = anonymous.body.result.content.map((item) => item.text || '').join('\n');
      assert.equal(refusalText.includes(note().body), false, 'no stored content in the refusal');
      assert.equal(refusalText.includes(note().summary), false, 'no stored summary in the refusal');

      // A budget too small to render the note is STILL a gap with a supported next call, so an
      // unrendered brief never reads as an exhausted corpus.
      const bounded = await mcpCall(905, 'memda_memory_recall', { query, budget: 0, parent_agent_session_id: SESSION });
      const boundedResult = bounded.body.result.structuredContent;
      assert.equal(boundedResult.status, 'empty', 'nothing was rendered');
      assert.equal(boundedResult.notes.length, 1, 'the note was selected, just not rendered');
      assert.equal(boundedResult.coverage.complete, false);
      assert.deepEqual(boundedResult.coverage.shape, 'ranked');
      assert.deepEqual(boundedResult.coverage.gaps.map((gap) => gap.code), ['more_results']);
      assert.equal(boundedResult.coverage.gaps[0].next.tool, 'memda_memory_recall');
      assert.equal(boundedResult.coverage.gaps[0].next.args.budget, 1800, 'the next budget is the tool default');
      assert.equal(boundedResult.coverage.gaps[0].next.args.query, query);
      assert.match(bounded.body.result.content[0].text, /^Context incomplete: more_results — 1 recalled note\(s\) were not rendered into prompt_context within the 0-character budget/);

      // ...and the recommended next call keeps its promise: the wider budget renders the note and
      // the envelope comes back complete, with no notice.
      const wider = await mcpCall(906, 'memda_memory_recall', { query, budget: 1800, parent_agent_session_id: SESSION });
      const widerResult = wider.body.result.structuredContent;
      assert.equal(widerResult.status, 'ok');
      assert.deepEqual(widerResult.included_ids, [stored.id]);
      assert.equal(widerResult.coverage.complete, true);
      assert.equal(widerResult.prompt_context.includes(OWNER_TEXT), true);
      assert.equal('coverage_notice' in widerResult, false);

      // The bonus: `memda_memory_record` is a writer, so it carries no envelope at all.
      const writeCall = await mcpCall(907, 'memda_memory_record', {
        action: 'remember', note: note({ key: 'writer-check' }), evidence: evidenceFor(memoryId), parent_agent_session_id: SESSION,
      });
      assert.equal(writeCall.body.result.structuredContent.coverage, undefined);
    });

    // Automatic recall validates ONE bounded
    // candidate window instead of the requested quota. Production showed the failure this covers: an
    // invalid-first ranking (stale evidence, foreign scope, truncated imports) consumed the final
    // quota, so a query with real matches below rank 5 came back degraded with ZERO notes.
    //
    // Everything below drives the REAL module (`brain/agent-memory-recall.js`) against a real brain
    // DB, notes written through the REAL MCP write path and candidates read through the REAL storage
    // and evidence validators. The ONLY injected seam is the search that produces the rank order — the
    // exact seam production ranking decides — and the injected function honours the window it is asked
    // for, as the real search's own LIMIT does.
    S.describe('bounded recall validation fill', () => {
      const { recallAgentMemory, MAX_VALIDATION_CANDIDATES, RECALL_POLICY_VERSION, MAX_STANDING_CANDIDATES } =
        require('../../../brain/agent-memory-recall');
      const identity = { session_id: SESSION, repository_id: REPO };
      let seq = 0;

      // A canonical, scope-verified, CURRENT-policy row whose recorded evidence cites a memory row that
      // no longer exists. It is an eligible CANDIDATE and an impossible NOTE: the read path must omit
      // it — the invalid-first shape production showed — and never render its body.
      function staleRow({ scope = { kind: 'session', id: SESSION }, confidence = 0.9, object } = {}) {
        seq += 1;
        const key = `stale-zebra-${seq}`;
        return S.brain.insertKnowledge({
          category: 'preference', subject: SESSION, predicate: key,
          object: object || `Zebratoken stale candidate ${seq}`, confidence,
          extraction_method: 'agent-memory',
          metadata_json: JSON.stringify({
            agent_memory: {
              version: 1, type: 'preference', kind: 'preference', key,
              summary: `Zebratoken stale candidate ${seq}`, body: `Zebratoken stale body ${seq}.`,
              why: null, how_to_apply: null, scope,
              evidence: [{ source_id: 'mem-gone', revision: 'deadbeef', role: 'user', quote: 'gone' }],
              revision: 1, policy_version: 3, scope_verified: true,
            },
          }),
        }).id;
      }

      // A REAL note, written through the MCP tool (owner write path + scope resolution). Each valid
      // note cites its OWN complete owner paragraph: the shared identity is the body plus the
      // verified scope, so a shared paragraph would merge into ONE note, not several candidates.
      async function validRow(index) {
        const paragraph = `I prefer zebra indentation style ${index} in this repository.`;
        const memoryId = ownerMemory(paragraph);
        const stored = await record({
          action: 'remember',
          note: note({ key: `zebra-valid-${index}`, type: 'preference', body: paragraph }),
          evidence: evidenceFor(memoryId, paragraph),
        });
        assert.equal(stored.status, 'ok', JSON.stringify(stored));
        return stored.id;
      }

      // Inject the RANK ORDER production produced. `honourLimit: false` models a backend that ignores
      // the window it was asked for (the "#51 is not read" case).
      async function withSearch(ranked, run, { honourLimit = true } = {}) {
        const real = S.brain.searchKnowledge;
        const calls = [];
        S.brain.searchKnowledge = async (args) => {
          calls.push(args);
          const ids = honourLimit ? ranked.slice(0, args.limit) : ranked;
          return ids.map((id) => ({ id }));
        };
        try {
          return { value: await run(), calls };
        } finally {
          S.brain.searchKnowledge = real;
        }
      }

      S.it('five invalid candidates ahead of five valid ones returns the five valid notes', async () => {
        const invalid = [0, 1, 2, 3, 4].map(() => staleRow());
        const valid = [];
        for (let i = 0; i < 5; i += 1) valid.push(await validRow(i));

        const { value: out, calls } = await withSearch([...invalid, ...valid],
          () => recallAgentMemory({ query: 'zebratoken', limit: 5, identity }));

        assert.equal(out.status, 'ok', JSON.stringify(out.diagnostics));
        assert.deepEqual(out.notes.map((entry) => entry.id), valid, 'the valid matches below the invalid run are reached');
        assert.equal(out.notes.length <= 5, true, 'never more than the requested output');
        // The bounded observation: counts and reason KEYS only.
        assert.deepEqual(out.observation, {
          selected: 5, scanned: 10, omitted: 5, scan_limit: 50, window_exhausted: false,
          omission_counts: { source_not_found: 5 },
        });
        // Exactly ONE scoped lexical search, for the whole validation window, with no vector leg.
        assert.equal(calls.length, 1, 'one search per recall');
        assert.equal(calls[0].limit, MAX_VALIDATION_CANDIDATES);
        assert.equal(calls[0].embedding, false);
        assert.equal(calls[0].memoryScope.session_id, SESSION);
        assert.equal(calls[0].memoryScope.repository_id, REPO);
        // Selection is not delivery and not use: nothing about the answer is written.
        assert.equal(S.brain.getDb().prepare('SELECT COUNT(*) AS n FROM knowledge WHERE status != \'active\'').get().n, 0);
      });

      S.it('the window is bounded — 49 invalid rows and a valid #50 are reached, #51 is never read', async () => {
        const invalid = [];
        for (let i = 0; i < 49; i += 1) invalid.push(staleRow());
        const valid = await validRow(0);
        const unread = staleRow();

        // The backend ignores the requested window entirely: the scan must stop at 50 regardless.
        const { value: out } = await withSearch([...invalid, valid, unread],
          () => recallAgentMemory({ query: 'zebratoken', limit: 1, identity }), { honourLimit: false });

        assert.equal(out.status, 'ok', JSON.stringify(out.diagnostics));
        assert.deepEqual(out.notes.map((entry) => entry.id), [valid], 'the valid candidate at #50 is still reached');
        assert.equal(out.observation.scanned, 50, 'exactly the 50-id window was examined');
        assert.equal(out.observation.selected, 1);
        assert.equal(out.observation.omitted, 49);
        assert.equal(out.observation.window_exhausted, false, 'the window filled; nothing claims exhaustion');
        assert.equal(out.observation.omission_counts.source_not_found, 49);
        assert.equal(out.diagnostics.some((entry) => entry.id === unread), false, '#51 was never read');
      });

      S.it('a duplicated candidate id is read and counted once', async () => {
        const first = await validRow(0);
        const second = await validRow(1);
        const third = await validRow(2);

        const { value: out } = await withSearch([first, first, first, second, third],
          () => recallAgentMemory({ query: 'zebratoken', limit: 3, identity }));

        assert.equal(out.status, 'ok');
        assert.deepEqual(out.notes.map((entry) => entry.id), [first, second, third], 'a repeated id is not returned twice');
        assert.equal(out.observation.scanned, 3, 'three DISTINCT ids were examined');
        assert.equal(out.observation.omitted, 0);
        assert.equal(out.diagnostics.filter((entry) => entry.id === first).length, 0, 'the duplicate produced no omission');
      });

      S.it('an invalid-first standing fallback still fills its <=2 output within <=10 scans', async () => {
        // Three stale preference rows rank ABOVE the two real ones (confidence DESC), and the query
        // itself matches nothing: the fallback must scan past the invalid head.
        const stale = [0, 1, 2].map(() => staleRow({ confidence: 0.99 }));
        const real = [await validRow(0), await validRow(1)];
        assert.equal(stale.length + real.length <= MAX_STANDING_CANDIDATES, true);

        const { value: out } = await withSearch([], () => recallAgentMemory({ query: 'nothing here matches please continue', limit: 2, identity }));

        assert.equal(out.status, 'ok', JSON.stringify(out.diagnostics));
        // Equal confidence, so the query's own documented tie-break applies: rowid DESC.
        const ranked = [real[1], real[0]];
        assert.deepEqual(out.notes.map((entry) => entry.id), ranked, 'the fallback fills from below the invalid head');
        assert.equal(out.diagnostics.some((entry) => entry.code === 'standing_guidance'), true);
        assert.equal(out.observation.scanned, 5, 'the standing scan stayed inside its own <=10 window');
        assert.equal(out.observation.window_exhausted, false);
        // The caller's own limit still bounds the fallback's OUTPUT (the pre-existing <=2 rule).
        const { value: one } = await withSearch([], () => recallAgentMemory({ query: 'nothing here matches please continue', limit: 1, identity }));
        assert.deepEqual(one.notes.map((entry) => entry.id), [ranked[0]]);

        // A fallback window that is CONSUMED without reaching its target says so instead of reading as
        // an exhaustive empty answer. Forget the real notes, then let eleven stale rows be the whole
        // standing corpus: the ten-row window is spent and could hold more below it.
        for (const id of real) {
          const forgotten = await record({ action: 'forget', id, expected_revision: 1, reason: 'exhaustion case' });
          assert.equal(forgotten.status, 'ok', JSON.stringify(forgotten));
        }
        for (let i = 0; i < 8; i += 1) staleRow({ confidence: 0.99 });
        const { value: exhausted } = await withSearch([],
          () => recallAgentMemory({ query: 'nothing here matches please continue', limit: 5, identity }));
        assert.equal(exhausted.status, 'degraded', JSON.stringify(exhausted.diagnostics));
        assert.deepEqual(exhausted.notes, []);
        assert.equal(exhausted.observation.scanned, 10, 'exactly the fallback window was consumed');
        assert.equal(exhausted.observation.window_exhausted, true);
        assert.equal(exhausted.observation.scan_limit, 50, 'the reported bound stays the overall window');
        assert.equal(exhausted.diagnostics.some((entry) => entry.code === 'candidate_window_exhausted'), true);
      });

      S.it('the fallback excludes already-examined ids before its LIMIT, reaching a valid #11', async () => {
        // The production shape: the query leg's invalid head IS the fallback's confidence head. Ten
        // stale rows rank above one real preference and the query leg examined all ten, so a post-LIMIT
        // skip would spend the whole ten-row window on ids it just refused and never reach the valid
        // eleventh — even with 40 validation slots still unspent.
        const shared = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(() => staleRow({ confidence: 0.99 }));
        const real = await validRow(0);

        const { value: out } = await withSearch(shared,
          () => recallAgentMemory({ query: 'nothing here matches please continue', limit: 5, identity }));

        assert.equal(out.status, 'ok', JSON.stringify(out.diagnostics));
        assert.deepEqual(out.notes.map((entry) => entry.id), [real],
          'the ten already-examined ids were excluded IN SQL and the valid #11 was reached');
        assert.equal(out.observation.scanned, 11, 'ten query-leg ids plus exactly one new standing id');
        assert.equal(out.observation.selected, 1);
        assert.equal(out.observation.omitted, 10);
        assert.equal(out.observation.window_exhausted, false);
        assert.equal(out.diagnostics.some((entry) => entry.code === 'standing_guidance'), true);
      });

      S.it('the source work stays bounded under many invalid and cross-scope candidates', async () => {
        const ranked = [];
        for (let i = 0; i < 55; i += 1) ranked.push(staleRow());
        // Foreign-scope rows are eligible CANDIDATES by ranking but refused by the read path.
        for (let i = 0; i < 5; i += 1) ranked.push(staleRow({ scope: { kind: 'session', id: OTHER_SESSION } }));
        assert.equal(ranked.length > MAX_VALIDATION_CANDIDATES, true);

        const { value: out } = await withSearch(ranked, () => recallAgentMemory({ query: 'zebratoken', limit: 5, identity }), { honourLimit: false });

        assert.equal(out.status, 'degraded', JSON.stringify(out.diagnostics));
        assert.deepEqual(out.notes, []);
        assert.equal(out.observation.scanned, MAX_VALIDATION_CANDIDATES, 'never more than the bounded window');
        assert.equal(out.observation.window_exhausted, true);
        assert.equal(out.diagnostics.some((entry) => entry.code === 'candidate_window_exhausted'), true);
        const counted = Object.values(out.observation.omission_counts).reduce((sum, n) => sum + n, 0);
        assert.equal(counted, out.observation.omitted, 'every examined id is accounted for');
        assert.equal(out.observation.omitted, 50);
        // The observation is bounded DATA: no note body, query, id, path or free text anywhere in it.
        const rendered = JSON.stringify(out.observation);
        assert.equal(rendered.includes('zebratoken'), false);
        assert.equal(rendered.includes(SESSION), false);
        assert.equal(rendered.includes(ranked[0]), false);
        assert.deepEqual(Object.keys(out.observation).sort(),
          ['omission_counts', 'omitted', 'scan_limit', 'scanned', 'selected', 'window_exhausted']);
        // A policy version marks THIS read path's policy, beside the unchanged output cap. Raised to 3
        // for the write-door fidelity policy.
        assert.equal(RECALL_POLICY_VERSION, 3);
        assert.equal(typeof recallAgentMemory, 'function');
      });

      S.it('a refused native candidate is COUNTED with its own reason code, never rendered', async () => {
        // A REAL native file, imported by the REAL adapter, which THEN becomes private (the adapter
        // skips a private file at import; the reader refuses one that turned private afterwards, because
        // `private: true` is never owner-quotable). The row is a candidate, so the omission must be
        // typed and counted rather than silent.
        const ingest = require('../../../loops/ingest');
        const ClaudeMemoryAdapter = require('../../../adapters/claude-memory');
        const claudeRoot = path.join(getTestDir(), 'claude');
        const ns = 'priv-proj';
        const memoryDir = path.join(claudeRoot, 'projects', ns, 'memory');
        fs.mkdirSync(memoryDir, { recursive: true });
        const privateFile = path.join(memoryDir, 'zebra-private.md');
        fs.writeFileSync(privateFile,
          '---\nname: zebra-private\ndescription: Zebratoken private doc\nmetadata:\n  type: feedback\n---\n\nZebratoken private body.\n');
        await ingest.runOnce([new ClaudeMemoryAdapter({ roots: [path.join(claudeRoot, 'projects')] })]);
        const row = S.brain.getDb()
          .prepare("SELECT id FROM knowledge WHERE extraction_method = 'memory-file' AND predicate = 'zebra-private'").get();
        assert.ok(row, 'the private file imported as a memory-file row');
        fs.writeFileSync(privateFile,
          '---\nname: zebra-private\ndescription: Zebratoken private doc\nprivate: true\nmetadata:\n  type: feedback\n---\n\nZebratoken private body.\n');
        // The trusted binding is what admits the row as a candidate in the first place.
        const boundIdentity = {
          session_id: SESSION,
          repository_id: REPO,
          native_memory: {
            version: 1,
            bindings: [{ source: 'claude-memory', project: ns, namespaces: [ns], repository_id: REPO, roots: [claudeRoot] }],
          },
        };

        const out = await recallAgentMemory({ query: 'Zebratoken private', limit: 5, identity: boundIdentity });

        assert.equal(out.notes.length, 0, 'a private document is never rendered');
        assert.equal(out.status, 'degraded', JSON.stringify(out.diagnostics));
        assert.equal(out.observation.scanned, 1, 'the candidate was examined exactly once across both legs');
        assert.equal(out.observation.omitted, 1);
        assert.deepEqual(out.observation.omission_counts, { source_private: 1 });
        assert.equal(out.diagnostics.some((entry) => entry.id === row.id && entry.code === 'source_private'), true);
      });
    });
  });
}
exports.registerScopedMemoryTools = registerScopedMemoryTools;
