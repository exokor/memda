'use strict';
const S = require('../state');
const textOr = require('./01-text-or');



/**
 * Open (creating if needed) the usage ledger database and return its store.
 *
 * @param {string} dbPath
 * @param {{Database?: (path: string) => object}} [options] `Database` is injectable for tests.
 */
function openUsageLedger(dbPath, { Database = null } = {}) {
  const Driver = Database || require('../../../sqlite-driver').loadSqliteDriver({ source: 'usage-ledger' });
  const db = new Driver(dbPath);

  for (const pragma of S.PRAGMAS) db.pragma(pragma);
  S.applyUsageLedgerSchema(db);

  // --- prepared once -----------------------------------------------------------
  const selectFileStmt = db.prepare('SELECT * FROM usage_files WHERE source_path = ?');
  const agentSourceCountStmt = db.prepare('SELECT count(*) AS n FROM usage_files WHERE session_id = ? AND agent_id = ?');
  const knownFilesStmt = db.prepare('SELECT * FROM usage_files WHERE file_id > ? ORDER BY file_id LIMIT ?');
  // A later slice may carry LESS identity than an earlier one: a Codex rollout's
  // first pass can hit the file before its session_meta line, so session_id
  // arrives NULL and agent_id ''. Never let a sparse pass ERASE identity a fuller
  // pass already recorded -- NULL/'' fill-forward only, one way.
  const upsertFileStmt = db.prepare(`
    INSERT INTO usage_files (source_path, provider, session_id, agent_id, parser_version, updated_at)
    VALUES (@source_path, @provider, @session_id, @agent_id, @parser_version, @updated_at)
    ON CONFLICT(source_path) DO UPDATE SET
      provider = excluded.provider,
      session_id = COALESCE(excluded.session_id, usage_files.session_id),
      agent_id = CASE WHEN excluded.agent_id = '' THEN usage_files.agent_id ELSE excluded.agent_id END,
      updated_at = excluded.updated_at
    RETURNING file_id`);

  const updateCheckpointStmt = db.prepare(`
    UPDATE usage_files SET
      head_sha256 = @head_sha256,
      read_offset = @read_offset,
      size_seen = @size_seen,
      mtime_ms = @mtime_ms,
      parser_version = @parser_version,
      state_json = @state_json,
      skipped_lines = skipped_lines + @skipped_lines_delta,
      status = @status,
      error = @error,
      updated_at = @updated_at
    WHERE source_path = @source_path`);

  const upsertCallStmt = db.prepare(`
    INSERT INTO usage_calls (
      call_key, provider, session_id, agent_id, prompt_id, ts, model, input, output,
      cache_read, cache_write_5m, cache_write_1h, reasoning, output_final, basis,
      cost_micros, price_version, source_file_id, line_offset, request_id, identity_conflict
    ) VALUES (
      @call_key, @provider, @session_id, @agent_id, @prompt_id, @ts, @model, @input, @output,
      @cache_read, @cache_write_5m, @cache_write_1h, @reasoning, @output_final, @basis,
      @cost_micros, @price_version, @source_file_id, @line_offset, @request_id, @identity_conflict
    )
    ON CONFLICT(call_key) DO UPDATE SET
      -- Evidence is FIRST NONEMPTY WINS and is never replaced by an absent value: a later
      -- snapshot that omits the model/requestId must not erase what an earlier one knew.
      request_id = COALESCE(usage_calls.request_id, excluded.request_id),
      model = COALESCE(usage_calls.model, excluded.model),
      prompt_id = COALESCE(usage_calls.prompt_id, excluded.prompt_id),
      -- Same response identity, differing nonempty evidence: record the disagreement. The
      -- row is neither re-labelled to the new value nor admitted as a second response.
      identity_conflict = CASE
        WHEN (usage_calls.request_id IS NOT NULL AND excluded.request_id IS NOT NULL
              AND usage_calls.request_id <> excluded.request_id)
          OR (usage_calls.model IS NOT NULL AND excluded.model IS NOT NULL
              AND usage_calls.model <> excluded.model)
        THEN 1
        ELSE MAX(usage_calls.identity_conflict, excluded.identity_conflict)
      END,
      -- Counts are merged PER COLUMN with MAX: every one of them is a monotone running total
      -- inside one response, so a later snapshot that reports a bigger output but OMITS (or
      -- reports lower) input/cache/reasoning must not replace the counts already known. A
      -- snapshot can therefore never regress any count it does not improve on.
      input = MAX(usage_calls.input, excluded.input),
      output = MAX(usage_calls.output, excluded.output),
      cache_read = MAX(usage_calls.cache_read, excluded.cache_read),
      cache_write_5m = MAX(usage_calls.cache_write_5m, excluded.cache_write_5m),
      cache_write_1h = MAX(usage_calls.cache_write_1h, excluded.cache_write_1h),
      reasoning = MAX(usage_calls.reasoning, excluded.reasoning),
      output_final = MAX(usage_calls.output_final, excluded.output_final),
      -- Provenance columns (not counts) follow the largest-output snapshot: ts/line_offset
      -- point at the line a reader should look at, and the spot where the response's own
      -- totals were last restated.
      ts = CASE WHEN excluded.output >= usage_calls.output THEN excluded.ts ELSE usage_calls.ts END,
      -- A CONFLICTED identity is never priced: the row would otherwise carry one snapshot's
      -- label beside another snapshot's price. Both branches below store NULL cost for it --
      -- while still stamping the attempted price VERSION, so the reprice pass does not retry
      -- it forever. An upsertBatch price callback supersedes both branches below by pricing
      -- the MERGED stored fact (and refuses the same rows).
      cost_micros = CASE
        WHEN usage_calls.identity_conflict = 1
          OR excluded.identity_conflict = 1
          OR (usage_calls.request_id IS NOT NULL AND excluded.request_id IS NOT NULL
              AND usage_calls.request_id <> excluded.request_id)
          OR (usage_calls.model IS NOT NULL AND excluded.model IS NOT NULL
              AND usage_calls.model <> excluded.model) THEN NULL
        WHEN excluded.output >= usage_calls.output THEN excluded.cost_micros
        ELSE usage_calls.cost_micros END,
      price_version = CASE
        WHEN usage_calls.identity_conflict = 1
          OR excluded.identity_conflict = 1
          OR (usage_calls.request_id IS NOT NULL AND excluded.request_id IS NOT NULL
              AND usage_calls.request_id <> excluded.request_id)
          OR (usage_calls.model IS NOT NULL AND excluded.model IS NOT NULL
              AND usage_calls.model <> excluded.model)
          THEN COALESCE(excluded.price_version, usage_calls.price_version)
        WHEN excluded.output >= usage_calls.output THEN excluded.price_version
        ELSE usage_calls.price_version END,
      source_file_id = excluded.source_file_id,
      line_offset = CASE WHEN excluded.output >= usage_calls.output THEN excluded.line_offset ELSE usage_calls.line_offset END
    -- The WHERE is what makes SQLite's row count an HONEST "this fact changed": a byte-identical
    -- replay (the same file read twice) matches nothing and writes no row. Every count is
    -- covered, so a COUNT-ONLY correction (same output, bigger input/cache/reasoning) is a
    -- real change and lands; and the identity terms are TRANSITIONS (only while the flag is
    -- still 0), so re-observing a conflict already recorded is not a change.
    WHERE excluded.output > usage_calls.output
       OR excluded.output_final > usage_calls.output_final
       OR excluded.input > usage_calls.input
       OR excluded.cache_read > usage_calls.cache_read
       OR excluded.cache_write_5m > usage_calls.cache_write_5m
       OR excluded.cache_write_1h > usage_calls.cache_write_1h
       OR excluded.reasoning > usage_calls.reasoning
       OR (usage_calls.model IS NULL AND excluded.model IS NOT NULL)
       OR (usage_calls.request_id IS NULL AND excluded.request_id IS NOT NULL)
       OR (usage_calls.prompt_id IS NULL AND excluded.prompt_id IS NOT NULL)
       OR (usage_calls.request_id IS NOT NULL AND excluded.request_id IS NOT NULL
           AND usage_calls.request_id <> excluded.request_id
           AND usage_calls.identity_conflict = 0)
       OR (usage_calls.model IS NOT NULL AND excluded.model IS NOT NULL
           AND usage_calls.model <> excluded.model
           AND usage_calls.identity_conflict = 0)
       -- A caller may hand over a row the PARSER already merged (a drain window that saw both
       -- snapshots): the flag then arrives on the incoming row, with no value difference left
       -- for the terms above to notice. Recording the transition is the change.
       OR excluded.identity_conflict > usage_calls.identity_conflict`);

  // PURGE-AWARE, and durable: a prompt whose identity is in usage_prompt_purges is born (and
  // re-born, after a source reset deleted and re-created the row) with NULL preview/text. The
  // tombstone is a ROW, not a NULL preview, because a reset deletes the prompt row and a
  // replay re-inserts it -- a state carried on the row itself cannot survive that, and a bare
  // NULL preview cannot be told apart from a pre-v3 row that simply never stored one. A legacy
  // row whose preview IS NULL and that has no tombstone row is still treated conservatively:
  // its text is left alone rather than filled, because nothing here can prove it was not
  // purged by an older writer.
  // Provenance columns are filled forward ONLY where they are still absent -- a row written
  // before this schema has no provenance to lose, and it is never re-pointed at a different
  // source. `kind` is the one column a re-read always restates: it is a pure function of the
  // record the parser read, so a pre-v3 row still carrying the column default is corrected,
  // not re-labelled.
  //
  // The purge guard is by EXACT EVIDENCE, never by text. One predicate, in two bindings (the
  // INSERT binds params, the ON CONFLICT/UPDATE binds `excluded`), with three arms -- every one an
  // equality lookup on an indexed column, and none of them ever comparing prompt TEXT:
  //
  //   (1) IDENTITY: the tombstone names this very (session_id, prompt_id).
  //   (2) EVENT:    the tombstone -- or its v4 child row in `usage_prompt_purge_events` -- carries
  //                 this prompt's source EVENT digest. This is what keeps a redaction redacted when
  //                 a prompt's identity changes shape (Codex prompts moved from the native turn
  //                 id to `codex-prompt:<event digest>`): the replay re-creates the row under the
  //                 NEW prompt id and the tombstone recorded under the OLD one still covers the
  //                 same event. The child-table half was added later.
  //   (3) NATIVE FENCE (fail closed): the tombstone names this prompt's NATIVE turn id
  //                 and its old human EVENT identity is UNRESOLVED (no primary digest AND no child
  //                 proof), so the redaction cannot be narrowed to one human of that native turn.
  //                 Redacting is then the only safe reading of the user's intent: we never guess
  //                 which human of the group was purged, and we never invent event proof. A tombstone
  //                 whose event identity IS known deliberately does NOT reach this arm -- exact
  //                 event matching decides, and other distinct humans of the same native turn keep
  //                 their text.
  const purgeProofInsert = `EXISTS (SELECT 1 FROM usage_prompt_purges p
                         WHERE p.session_id = @session_id
                           AND (p.prompt_id = @prompt_id
                                OR (@source_event_digest IS NOT NULL
                                    AND (p.source_event_digest = @source_event_digest
                                         OR EXISTS (SELECT 1 FROM usage_prompt_purge_events e
                                                     WHERE e.session_id = @session_id
                                                       AND e.source_event_digest = @source_event_digest)))
                                OR (@native_turn_id IS NOT NULL
                                    AND p.prompt_id = @native_turn_id
                                    AND p.source_event_digest IS NULL
                                    AND NOT EXISTS (SELECT 1 FROM usage_prompt_purge_events n
                                                     WHERE n.session_id = @session_id
                                                       AND n.prompt_id = p.prompt_id))))`;
  const purgeProofUpdate = `EXISTS (SELECT 1 FROM usage_prompt_purges p
                         WHERE p.session_id = usage_prompts.session_id
                           AND (p.prompt_id = usage_prompts.prompt_id
                                OR (excluded.source_event_digest IS NOT NULL
                                    AND (p.source_event_digest = excluded.source_event_digest
                                         OR EXISTS (SELECT 1 FROM usage_prompt_purge_events e
                                                     WHERE e.session_id = usage_prompts.session_id
                                                       AND e.source_event_digest = excluded.source_event_digest)))
                                OR (excluded.native_turn_id IS NOT NULL
                                    AND p.prompt_id = excluded.native_turn_id
                                    AND p.source_event_digest IS NULL
                                    AND NOT EXISTS (SELECT 1 FROM usage_prompt_purge_events n
                                                     WHERE n.session_id = usage_prompts.session_id
                                                       AND n.prompt_id = p.prompt_id))))`;

  const upsertPromptStmt = db.prepare(`
    INSERT INTO usage_prompts (
      session_id, prompt_id, ts, preview, provider_message_digest, source_event_digest, content_fingerprint, native_turn_id, kind, text, text_truncated,
      source_file_id, line_offset
    ) VALUES (
      @session_id, @prompt_id, @ts,
      CASE WHEN ${purgeProofInsert} THEN NULL ELSE @preview END,
      @provider_message_digest, @source_event_digest, @content_fingerprint, @native_turn_id, @kind,
      CASE WHEN ${purgeProofInsert} THEN NULL ELSE @text END,
      @text_truncated,
      @source_file_id, @line_offset
    )
    ON CONFLICT(session_id, prompt_id) DO UPDATE SET
      -- The preview is never REFILLED or overwritten here, but a row whose exact event (or whose
      -- unresolved old native correlation) is covered by a purge proof must not keep a readable
      -- preview while its text is being cleared: both columns are guarded, as in the INSERT above.
      preview = CASE
        WHEN ${purgeProofUpdate} THEN NULL
        ELSE usage_prompts.preview
      END,
      text = CASE
        WHEN ${purgeProofUpdate} THEN NULL
        WHEN usage_prompts.preview IS NULL THEN NULL
        ELSE COALESCE(usage_prompts.text, excluded.text)
      END,
      text_truncated = CASE
        WHEN usage_prompts.preview IS NULL OR ${purgeProofUpdate} THEN usage_prompts.text_truncated
        WHEN usage_prompts.text IS NULL THEN excluded.text_truncated
        ELSE usage_prompts.text_truncated
      END,
      provider_message_digest = COALESCE(usage_prompts.provider_message_digest, excluded.provider_message_digest),
      source_event_digest = COALESCE(usage_prompts.source_event_digest, excluded.source_event_digest),
      content_fingerprint = COALESCE(usage_prompts.content_fingerprint, excluded.content_fingerprint),
      native_turn_id = COALESCE(usage_prompts.native_turn_id, excluded.native_turn_id),
      -- an auto-compaction SUMMARY row (the classifier's continuation-summary envelope)
      -- REUSES the promptId of the prompt it continues, so it arrives here as a
      -- second write for a row that already exists. The kind belongs to the row that OWNS the id:
      -- a summary never relabels a real stored kind, and the rule is order-independent (whichever
      -- order the two arrivals take, the non-summary kind wins). Any other incoming kind still
      -- restates the column, including replacing a stored 'compaction'.
      kind = CASE
        WHEN excluded.kind = 'compaction' AND usage_prompts.kind IS NOT NULL AND usage_prompts.kind <> 'compaction'
          THEN usage_prompts.kind
        ELSE excluded.kind
      END,
      source_file_id = COALESCE(usage_prompts.source_file_id, excluded.source_file_id),
      line_offset = COALESCE(usage_prompts.line_offset, excluded.line_offset)
    WHERE (usage_prompts.preview IS NOT NULL AND usage_prompts.text IS NULL AND excluded.text IS NOT NULL)
       OR (usage_prompts.provider_message_digest IS NULL AND excluded.provider_message_digest IS NOT NULL)
       OR (usage_prompts.source_event_digest IS NULL AND excluded.source_event_digest IS NOT NULL)
       OR (usage_prompts.content_fingerprint IS NULL AND excluded.content_fingerprint IS NOT NULL)
       OR (usage_prompts.native_turn_id IS NULL AND excluded.native_turn_id IS NOT NULL)
       OR usage_prompts.source_file_id IS NULL
       OR usage_prompts.line_offset IS NULL
       -- the same rule as the kind CASE above: a reused-id summary is not a kind CHANGE, so it
       -- must not by itself fire the UPDATE (the row keeps the preview/text its own row wrote).
       OR (usage_prompts.kind <> excluded.kind
           AND NOT (excluded.kind = 'compaction' AND usage_prompts.kind IS NOT NULL AND usage_prompts.kind <> 'compaction'))
       -- An IDENTICAL, fully-populated incoming fact must still fire the
       -- redaction. Every term above needs a VALUE DIFFERENCE, and a byte-identical replay has none,
       -- so without this term a row that still carried readable preview/text stayed readable forever.
       -- The guard is what makes the replay idempotent: once both fields are NULL the term is false
       -- and the second replay writes nothing.
       OR ((usage_prompts.preview IS NOT NULL OR usage_prompts.text IS NOT NULL) AND (${purgeProofUpdate}))`);

  // --- prompt purge (privacy path) -----------------------------------------------
  // Every alias row is a distinct source identity; the primary key makes a re-read (or the same
  // alias seen twice in one batch) a no-op, and `line_offset` is only ever filled forward.
  const insertAliasStmt = db.prepare(`
    INSERT INTO usage_prompt_aliases (
      session_id, prompt_id, provider_message_digest, source_file_id, line_offset
    ) VALUES (
      @session_id, @prompt_id, @provider_message_digest, @source_file_id, @line_offset
    )
    ON CONFLICT(session_id, prompt_id, provider_message_digest, source_file_id) DO UPDATE SET
      line_offset = COALESCE(usage_prompt_aliases.line_offset, excluded.line_offset)
    WHERE usage_prompt_aliases.line_offset IS NULL AND excluded.line_offset IS NOT NULL`);

  // INSERT OR IGNORE makes the transition (no tombstone -> tombstone) worth exactly one
  // change, and the text clear is guarded so a repeat purge of an already-purged prompt
  // reports 0. Both ride one transaction with the revision bump, so a reader can never see a
  // purge that has not been counted.
  const insertPurgeTombstoneStmt = db.prepare(`
    INSERT OR IGNORE INTO usage_prompt_purges (session_id, prompt_id, purged_at)
    VALUES (@session_id, @prompt_id, @purged_at)`);
  const fillPurgeEvidenceStmt = db.prepare(`UPDATE usage_prompt_purges SET
    provider_message_digest=COALESCE(provider_message_digest,@provider_message_digest),
    source_event_digest=COALESCE(source_event_digest,@source_event_digest)
    WHERE session_id=@session_id AND prompt_id=@prompt_id
      AND ((provider_message_digest IS NULL AND @provider_message_digest IS NOT NULL)
        OR (source_event_digest IS NULL AND @source_event_digest IS NOT NULL))`);
  const capturePurgeAliasStmt = db.prepare(`INSERT OR IGNORE INTO usage_prompt_purge_aliases(session_id,prompt_id,provider_message_digest)
    SELECT @session_id,@prompt_id,@provider_message_digest WHERE @provider_message_digest IS NOT NULL
      AND EXISTS(SELECT 1 FROM usage_prompt_purges WHERE session_id=@session_id AND prompt_id=@prompt_id)`);
  const capturePurgeEventStmt = db.prepare(`INSERT OR IGNORE INTO usage_prompt_purge_events(session_id,prompt_id,source_event_digest)
    SELECT @session_id,@prompt_id,@source_event_digest WHERE @source_event_digest IS NOT NULL
      AND EXISTS(SELECT 1 FROM usage_prompt_purges WHERE session_id=@session_id AND prompt_id=@prompt_id)`);
  const promptEvidenceStmt = db.prepare('SELECT provider_message_digest,source_event_digest FROM usage_prompts WHERE session_id=? AND prompt_id=?');
  const promptAliasesStmt = db.prepare('SELECT provider_message_digest FROM usage_prompt_aliases WHERE session_id=? AND prompt_id=?');
  const filePurgePromptsStmt = db.prepare(`SELECT p.session_id,p.prompt_id,p.provider_message_digest,p.source_event_digest
    FROM usage_prompts p JOIN usage_prompt_purges d ON d.session_id=p.session_id AND d.prompt_id=p.prompt_id WHERE p.source_file_id=?`);
  const filePurgeAliasesStmt = db.prepare(`SELECT a.session_id,a.prompt_id,a.provider_message_digest FROM usage_prompt_aliases a
    JOIN usage_prompt_purges d ON d.session_id=a.session_id AND d.prompt_id=a.prompt_id WHERE a.source_file_id=?`);
  function capturePurgeEvidence(sessionId, promptId, evidence = {}) {
    const params = { session_id: sessionId, prompt_id: promptId, provider_message_digest: evidence?.provider_message_digest || null,
      source_event_digest: evidence?.source_event_digest || null };
    return fillPurgeEvidenceStmt.run(params).changes + capturePurgeAliasStmt.run(params).changes + capturePurgeEventStmt.run(params).changes;
  }
  const clearPromptTextStmt = db.prepare(`
    UPDATE usage_prompts SET preview = NULL, text = NULL
    WHERE session_id = @session_id AND prompt_id = @prompt_id
      AND (preview IS NOT NULL OR text IS NOT NULL)`);

  // --- proof-gated Codex prompt-identity refinement -------------------------------
  // A call row is keyed by its RESPONSE and its prompt_id is first-nonempty-wins. A copied
  // history block (the parent's rollout) can therefore write a call carrying the PARENT's NATIVE
  // turn id, and the source that OWNS the human event cannot replace it: when it replays, the
  // source-scoped reset deletes only ITS OWN rows, so the other file's row survives with the
  // native correlation. This pass refines exactly that case.
  //
  // It is PROOF-GATED, never a blind overwrite. It applies only when ALL of these hold:
  //   * the incoming call is Codex and carries an EVENT prompt id in the PUBLIC WIRE FORMAT
  //     `codex-prompt:<64 lowercase hex>`;
  //   * the STORED row's prompt id is a different, NON-event id -- i.e. the old native
  //     correlation. An existing event id is never replaced (first event identity wins), and a
  //     row whose identity is already declared CONFLICTED is left alone;
  //   * a prompt fact for (session_id, incoming prompt id) exists in this batch or in
  //     usage_prompts, and its id suffix IS EXACTLY its own source_event_digest (the id and the
  //     digest cannot disagree);
  //   * that fact's native_turn_id IS the stored call's old prompt id -- proving the old native
  //     correlation is being refined to this call's exact per-event source fact;
  //   * provider and session agree (both codex, same session_id).
  // The UPDATE's own WHERE carries the change condition, so a replay that changes nothing writes
  // nothing, while a real refinement refreshes the rollup (which keys on prompt_id) and the
  // ledger revision.
  // The event id is a PUBLIC WIRE IDENTIFIER with an exact contract, not a shape
  // that merely ends in a digest. It is declared locally (no parser import needed -- the writer
  // must not pull the transcript parsers into its load surface) and pinned by a contract test on
  // both sides of the wire: `tests/usage-ledger-store.test.js` asserts this exact pattern, and the
  // parse tests assert the same pattern on the parser's own output.
  const CODEX_EVENT_PROMPT_ID = /^codex-prompt:[0-9a-f]{64}$/;
  const CODEX_EVENT_DIGEST_SHAPE = /^[0-9a-f]{64}$/;
  const selectPromptIdentityStmt = db.prepare(`SELECT session_id, prompt_id, source_event_digest, native_turn_id
    FROM usage_prompts WHERE session_id = ? AND prompt_id = ?`);
  const selectCallPromptIdentityStmt = db.prepare(
    'SELECT call_key, provider, session_id, prompt_id, identity_conflict FROM usage_calls WHERE call_key = ?'
  );
  const updateCallPromptIdentityStmt = db.prepare(`
    UPDATE usage_calls SET prompt_id = @prompt_id
    WHERE call_key = @call_key
      AND prompt_id = @old_prompt_id
      AND prompt_id IS NOT NULL
      AND prompt_id <> @prompt_id
      AND identity_conflict = 0`);
  // The id must BE the contract id OF its own source-event digest -- prefix and digest together,
  // exactly. Anything else (a different prefix, extra characters, a bare digest) is not proof.
  function eventIdMatchesDigest(promptId, sourceEventDigest) {
    const digest = textOr.textOrEmpty(sourceEventDigest);
    if (!CODEX_EVENT_DIGEST_SHAPE.test(digest)) return false;
    return textOr.textOrEmpty(promptId) === `codex-prompt:${digest}`;
  }

  const upsertSpawnStmt = db.prepare(`
    INSERT INTO usage_spawns (session_id, tool_use_id, prompt_id, source_file_id)
    VALUES (@session_id, @tool_use_id, @prompt_id, @source_file_id)
    ON CONFLICT(session_id, tool_use_id) DO UPDATE SET
      prompt_id = COALESCE(usage_spawns.prompt_id, excluded.prompt_id),
      source_file_id = COALESCE(usage_spawns.source_file_id, excluded.source_file_id)
    WHERE (usage_spawns.prompt_id IS NULL AND excluded.prompt_id IS NOT NULL)
       OR usage_spawns.source_file_id IS NULL`);

  // A delegation edge is a FACT of the lead's transcript: the worker session id and generation
  // are read back from the call's result, so the primary key (lead session, call id) is the
  // call's own identity and a re-read replaces the row it wrote. The upsert reports a change only
  // when a column actually differs, so a byte-identical replay leaves the revision alone while a
  // NEW or corrected edge advances it (the read side's attribution depends on these rows).
  const upsertDelegationStmt = db.prepare(`
    INSERT INTO usage_delegations (
      session_id, call_id, prompt_id, worker_ctm_session_id, generation, tool, ts, source_file_id, line_offset
    ) VALUES (
      @session_id, @call_id, @prompt_id, @worker_ctm_session_id, @generation, @tool, @ts, @source_file_id, @line_offset
    )
    ON CONFLICT(session_id, call_id) DO UPDATE SET
      prompt_id = excluded.prompt_id, worker_ctm_session_id = excluded.worker_ctm_session_id,
      generation = excluded.generation, tool = excluded.tool, ts = excluded.ts,
      source_file_id = excluded.source_file_id, line_offset = excluded.line_offset
    WHERE usage_delegations.prompt_id IS NOT excluded.prompt_id
       OR usage_delegations.worker_ctm_session_id IS NOT excluded.worker_ctm_session_id
       OR usage_delegations.generation IS NOT excluded.generation
       OR usage_delegations.tool IS NOT excluded.tool
       OR usage_delegations.ts IS NOT excluded.ts
       OR usage_delegations.source_file_id IS NOT excluded.source_file_id
       OR usage_delegations.line_offset IS NOT excluded.line_offset`);

  // A delegation ATTEMPT is a FACT of the lead's transcript too, but one that
  // survives a lost result: it is written at the CALL, so a transport deadline cannot erase it.
  // Keyed like an edge by (lead session, call id), and the conditional upsert reports a change only
  // when a column actually differs, exactly as the edge upsert does -- a byte-identical replay
  // leaves the revision alone while a new or corrected attempt advances it.
  const upsertAttemptStmt = db.prepare(`
    INSERT INTO usage_delegation_attempts (
      session_id, call_id, prompt_id, tool, arg_key, ts, source_file_id, line_offset
    ) VALUES (
      @session_id, @call_id, @prompt_id, @tool, @arg_key, @ts, @source_file_id, @line_offset
    )
    ON CONFLICT(session_id, call_id) DO UPDATE SET
      prompt_id = excluded.prompt_id, tool = excluded.tool, arg_key = excluded.arg_key,
      ts = excluded.ts, source_file_id = excluded.source_file_id, line_offset = excluded.line_offset
    WHERE usage_delegation_attempts.prompt_id IS NOT excluded.prompt_id
       OR usage_delegation_attempts.tool IS NOT excluded.tool
       OR usage_delegation_attempts.arg_key IS NOT excluded.arg_key
       OR usage_delegation_attempts.ts IS NOT excluded.ts
       OR usage_delegation_attempts.source_file_id IS NOT excluded.source_file_id
       OR usage_delegation_attempts.line_offset IS NOT excluded.line_offset`);

  const upsertAgentStmt = db.prepare(`
    INSERT INTO usage_agents (session_id, agent_id, parent_agent_id, parent_tool_use_id, agent_type, description)
    VALUES (@session_id, @agent_id, @parent_agent_id, @parent_tool_use_id, @agent_type, @description)
    ON CONFLICT(session_id, agent_id) DO UPDATE SET
      parent_agent_id = COALESCE(excluded.parent_agent_id, usage_agents.parent_agent_id),
      parent_tool_use_id = COALESCE(excluded.parent_tool_use_id, usage_agents.parent_tool_use_id),
      agent_type = COALESCE(excluded.agent_type, usage_agents.agent_type),
      description = COALESCE(excluded.description, usage_agents.description)
    WHERE (usage_agents.parent_agent_id IS NULL AND excluded.parent_agent_id IS NOT NULL)
       OR (usage_agents.parent_tool_use_id IS NULL AND excluded.parent_tool_use_id IS NOT NULL)
       OR (usage_agents.agent_type IS NULL AND excluded.agent_type IS NOT NULL)
       OR (usage_agents.description IS NULL AND excluded.description IS NOT NULL)`);

  const refreshAgentStmt = db.prepare(`
    UPDATE usage_agents SET
      parent_tool_use_id = COALESCE(NULLIF(@parent_tool_use_id, ''), parent_tool_use_id),
      agent_type = COALESCE(NULLIF(@agent_type, ''), agent_type),
      description = COALESCE(NULLIF(@description, ''), description)
    WHERE session_id = @session_id AND agent_id = @agent_id
      AND ((NULLIF(@parent_tool_use_id, '') IS NOT NULL AND parent_tool_use_id IS NOT @parent_tool_use_id)
        OR (NULLIF(@agent_type, '') IS NOT NULL AND agent_type IS NOT @agent_type)
        OR (NULLIF(@description, '') IS NOT NULL AND description IS NOT @description))`);

  const upsertReportedStmt = db.prepare(`
    INSERT INTO usage_session_reported (session_id, total_cost_usd, model_usage_json, observed_line_offset, source_file_id)
    VALUES (@session_id, @total_cost_usd, @model_usage_json, @observed_line_offset, @source_file_id)
    ON CONFLICT(session_id) DO UPDATE SET
      total_cost_usd = excluded.total_cost_usd,
      model_usage_json = excluded.model_usage_json,
      observed_line_offset = excluded.observed_line_offset,
      -- The OWNER follows the winning facts: a source that wins the offset takes the row, so a
      -- later reset of that source can replace exactly the row it wrote (a COALESCE here would
      -- leave the row owned by a source whose numbers no longer describe it).
      source_file_id = excluded.source_file_id
    WHERE excluded.observed_line_offset > usage_session_reported.observed_line_offset
       OR (excluded.observed_line_offset = usage_session_reported.observed_line_offset
           AND (usage_session_reported.total_cost_usd IS NOT excluded.total_cost_usd
                OR usage_session_reported.model_usage_json <> excluded.model_usage_json))
       -- A pre-v3 row with no recorded owner is filled by the first writer that reports it.
       OR usage_session_reported.source_file_id IS NULL`);

  // --- ledger meta ---------------------------------------------------------------
  // `revision` advances by EXACTLY ONE per transaction that changed a fact, so a reader (or
  // a test) can tell "nothing happened" from "something happened" without diffing tables.
  // It rides inside the same transaction as the facts it counts.
  const selectMetaStmt = db.prepare('SELECT value FROM usage_ledger_meta WHERE key = ?');
  const bumpMetaStmt = db.prepare(`
    INSERT INTO usage_ledger_meta (key, value) VALUES (@key, '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`);

  // --- rollup: DELETE the touched sessions, re-derive by GROUP BY.
  // Never incremented with +=.
  const deleteRollupStmt = db.prepare(
    'DELETE FROM usage_rollup WHERE session_id IN (SELECT value FROM json_each(@sessions))'
  );
  const insertRollupStmt = db.prepare(`
    INSERT INTO usage_rollup
    SELECT c.session_id, COALESCE(c.prompt_id, s.prompt_id, ''), c.agent_id, COALESCE(c.model, 'unknown'),
           count(*), sum(c.input), sum(c.output), sum(c.output_final = 0), sum(c.cache_read), sum(c.cache_write_5m), sum(c.cache_write_1h), sum(c.reasoning),
           sum(c.cost_micros), sum(c.cost_micros IS NULL), min(c.ts), max(c.ts)
    FROM usage_calls c
    LEFT JOIN usage_agents a ON a.session_id = c.session_id AND a.agent_id = c.agent_id
    LEFT JOIN usage_spawns s ON s.session_id = c.session_id AND s.tool_use_id = a.parent_tool_use_id
    WHERE c.session_id IN (SELECT value FROM json_each(@sessions))
    GROUP BY 1, 2, 3, 4`);

  const listFilesForSessionsStmt = db.prepare(
    'SELECT * FROM usage_files WHERE session_id IN (SELECT value FROM json_each(@sessions))'
  );

  // --- reset -----------------------------------------------------------
  // A re-read from 0 (parser_version or head change) must REPLACE the facts this file
  // wrote under an older reading, not upsert beside them. These run inside
  // upsertBatchTxn, before the new facts, so the swap is atomic.
  //
  // CODEX ONLY. A Claude file's re-read is a SNAPSHOT plus an EOF sweep
  // (see "non-destructive Claude re-read" below): the vendor rewrites a compacted
  // transcript to FEWER rows, so "the new reading did not emit it" is not evidence that
  // the fact is gone. The statements here are still exactly the Codex path.
  //
  // Known limitation: a Codex call key shared by several fork files (a copied parent
  // history) is stored under the FIRST file that wrote it. Resetting that one file
  // deletes the shared row until the file re-reads it -- which happens in the same
  // ingest call that set `reset`, so no fact is lost.
  const selectFileCallSessionsStmt = db.prepare(
    'SELECT DISTINCT session_id FROM usage_calls WHERE source_file_id = ?'
  );
  const deleteFileCallsStmt = db.prepare('DELETE FROM usage_calls WHERE source_file_id = ?');
  const deleteFileAgentStmt = db.prepare(
    'DELETE FROM usage_agents WHERE session_id = @session_id AND agent_id = @agent_id'
  );
  // The derived metadata the file wrote is replaced with it. Rows whose source_file_id is
  // NULL (written before this schema) are left ALONE: nothing here can prove which file
  // produced them, and inventing an owner would delete another source's facts.
  const deleteFilePromptsStmt = db.prepare('DELETE FROM usage_prompts WHERE source_file_id = ?');
  const deleteFileSpawnsStmt = db.prepare('DELETE FROM usage_spawns WHERE source_file_id = ?');
  // Delegation edges are per SOURCE too: a re-read of this file replaces exactly the edges this
  // file wrote, never another source's edges for the same worker.
  const deleteFileDelegationsStmt = db.prepare('DELETE FROM usage_delegations WHERE source_file_id = ?');
  // Attempts are per SOURCE for the same reason, and they are the rows a re-read REPLACES rather
  // than merely re-writes: a file re-read under a new parser version may no longer make a call the
  // old reading recorded, and a stale attempt would then keep resolving an edge that is gone.
  const deleteFileAttemptsStmt = db.prepare('DELETE FROM usage_delegation_attempts WHERE source_file_id = ?');
  const deleteFileReportedStmt = db.prepare('DELETE FROM usage_session_reported WHERE source_file_id = ?');
  // Aliases are per SOURCE: a reset replaces exactly what this file recorded and never another
  // file's alias rows for the same prompt identity.
  const deleteFileAliasesStmt = db.prepare('DELETE FROM usage_prompt_aliases WHERE source_file_id = ?');
  const selectFileSpawnSessionsStmt = db.prepare(
    'SELECT DISTINCT session_id FROM usage_spawns WHERE source_file_id = ?'
  );
  const selectFileCallSessionsForReportedStmt = db.prepare(
    'SELECT DISTINCT session_id FROM usage_session_reported WHERE source_file_id = ?'
  );
  // A redaction a pre-v3 writer left as a bare NULL preview has no tombstone row, and deleting
  // the prompt row would lose it for good. Before the delete, every source-owned NULL-preview
  // identity is turned into a durable tombstone. `purged_at = 0` means "an older writer
  // redacted this prompt and the time is unknown" -- never an invented user event time.
  const preserveLegacyRedactionsStmt = db.prepare(`
    INSERT OR IGNORE INTO usage_prompt_purges (session_id, prompt_id, purged_at)
    SELECT session_id, prompt_id, 0 FROM usage_prompts
     WHERE source_file_id = @source_file_id AND preview IS NULL`);

  // --- non-destructive Claude re-read ---------------------------
  // Claude Code REWRITES a compacted transcript: it drops every row before the last
  // compact boundary and renames a new file over the path. A re-read therefore sees
  // FEWER rows than the reading that wrote the stored facts, and the delete above
  // would destroy usage nothing can re-create (an earlier reset destroyed a run of a lead
  // session's calls and every launch receipt). The rule for a Claude file is instead:
  //
  //   1. RESET (a re-read from 0): SNAPSHOT the fact keys this file had written into
  //      `usage_reread_prior`. Nothing is deleted.
  //   2. EVERY SLICE, after the fact upserts: a fact the slice RE-EMITTED leaves the
  //      snapshot (it is not missing), and every vendor id the slice OBSERVED is
  //      recorded in `usage_reread_seen`.
  //   3. EOF (`final`): a fact still in the snapshot is deleted IFF its vendor id was
  //      OBSERVED (the vendor still has the row and this reading no longer produces the
  //      fact) OR its vendor id is not derivable at all (an older identity form, where
  //      nothing can prove the vendor dropped it). A fact whose source row the vendor
  //      DELETED has no observed id and is KEPT.
  //
  // Both scratch tables are cleared for the file in the same transaction that writes the
  // checkpoint, so no re-read state outlives the pass. Codex files never touch them.
  const clearRereadSeenStmt = db.prepare('DELETE FROM usage_reread_seen WHERE file_id = ?');
  const clearRereadPriorStmt = db.prepare('DELETE FROM usage_reread_prior WHERE file_id = ?');
  const insertRereadPriorStmt = db.prepare(`
    INSERT OR IGNORE INTO usage_reread_prior (file_id, kind, fact_key, vendor_id)
    VALUES (@file_id, @kind, @fact_key, @vendor_id)`);
  const deleteRereadPriorKeysStmt = db.prepare(`
    DELETE FROM usage_reread_prior
     WHERE file_id = @file_id AND kind = @kind
       AND fact_key IN (SELECT value FROM json_each(@keys))`);
  const rereadPriorCountStmt = db.prepare(
    'SELECT count(*) AS n FROM usage_reread_prior WHERE file_id = ?'
  );
  const selectRereadPriorStmt = db.prepare(
    'SELECT kind, fact_key, vendor_id FROM usage_reread_prior WHERE file_id = ?'
  );
  const selectRereadSeenStmt = db.prepare(
    'SELECT kind, vendor_id FROM usage_reread_seen WHERE file_id = ?'
  );
  const insertRereadSeenStmt = db.prepare(`
    INSERT OR IGNORE INTO usage_reread_seen (file_id, kind, vendor_id)
    VALUES (@file_id, @kind, @vendor_id)`);
  // The sessions a doomed CALL attributed: the rollup joins THROUGH the call row, so they
  // must be re-derived after it goes. (A spawn's session rides its own fact key.) Scoped to
  // THIS file, exactly like the delete it feeds: another source file may own the row now.
  const callSessionsByKeysStmt = db.prepare(`
    SELECT DISTINCT session_id FROM usage_calls
     WHERE call_key IN (SELECT value FROM json_each(@keys))
       AND source_file_id = @source_file_id`);
  // The evidence a doomed PROMPT still holds (an alias's digest is part of its own key).
  // Scoped to this file: the evidence belongs to the row the sweep is about to delete, so a
  // prompt another source now owns is neither read for evidence nor tombstoned here.
  const promptEvidenceByKeyStmt = db.prepare(`
    SELECT provider_message_digest, source_event_digest, preview FROM usage_prompts
     WHERE session_id = ? AND prompt_id = ? AND source_file_id = ?`);
  // The whole-file form of preserveLegacyRedactionsStmt, for ONE doomed prompt, scoped
  // to the file that still owns the row for the same reason.
  const preserveLegacyRedactionStmt = db.prepare(`
    INSERT OR IGNORE INTO usage_prompt_purges (session_id, prompt_id, purged_at)
    SELECT session_id, prompt_id, 0 FROM usage_prompts
     WHERE session_id = @session_id AND prompt_id = @prompt_id AND preview IS NULL
       AND source_file_id = @source_file_id`);

  // The six fact kinds a Claude file writes, and the snapshot/delete statements per kind.
  //   * `columns` is the fact's PRIMARY KEY in column order: `fact_key` is the JSON array of
  //     those values, built identically here and in SQL (`json_array(...)` in the snapshot
  //     assignments below), so a key written by one side is always found by the other.
  //   * `vendor` is the id the VENDOR gave the record the fact came from -- the thing the sweep
  //     decides on -- and `seen` is the `usage_reread_seen.kind` that id is recorded under.
  //     `null` means "not derivable" and is swept.
  //   * `sourceScoped` adds `AND source_file_id = @source_file_id` to the DELETE. The primary
  //     key alone is not enough: a fact this file snapshotted may have been REWRITTEN by
  //     another source file before this file's EOF sweep -- the `.jsonl.bak` sibling writes
  //     the same `call_key` and moves its `source_file_id` -- and deleting by key alone would
  //     destroy the OTHER source's fact. `alias` is not source-scoped because its own key
  //     already ends in `source_file_id`, so a key of another source's alias can never match.
  const CLAUDE_CALL_KEY_RE = /^claude:[^:]*:[^:]*:(.+)$/;
  const REREAD_KINDS = [
    {
      kind: 'call',
      table: 'usage_calls',
      columns: ['call_key'],
      seen: 'response',
      sourceScoped: true,
      key: (row) => JSON.stringify([row.call_key]),
      // Identity is `claude:<session>:<agent>:<message.id>`, so the vendor id is everything after
      // the third colon. A key of any other shape carries no derivable id, so it is swept.
      vendor: (row) => {
        const match = CLAUDE_CALL_KEY_RE.exec(textOr.textOrEmpty(row.call_key));
        return match ? match[1] : null;
      },
    },
    {
      kind: 'prompt',
      table: 'usage_prompts',
      columns: ['session_id', 'prompt_id'],
      seen: 'prompt',
      sourceScoped: true,
      key: (row) => JSON.stringify([row.session_id, row.prompt_id]),
      vendor: (row) => textOr.textOrNull(row.prompt_id),
    },
    {
      kind: 'alias',
      table: 'usage_prompt_aliases',
      columns: ['session_id', 'prompt_id', 'provider_message_digest', 'source_file_id'],
      seen: 'prompt',
      // NOT source-scoped: `source_file_id` is part of this fact's own key.
      key: (row, fileId) => JSON.stringify([
        row.session_id,
        row.prompt_id,
        textOr.textOrEmpty(row.provider_message_digest),
        row.source_file_id == null ? fileId : row.source_file_id,
      ]),
      vendor: (row) => textOr.textOrNull(row.prompt_id),
    },
    {
      kind: 'spawn',
      table: 'usage_spawns',
      columns: ['session_id', 'tool_use_id'],
      seen: 'tool_use',
      sourceScoped: true,
      key: (row) => JSON.stringify([row.session_id, row.tool_use_id]),
      vendor: (row) => textOr.textOrNull(row.tool_use_id),
    },
    {
      kind: 'delegation',
      table: 'usage_delegations',
      columns: ['session_id', 'call_id'],
      seen: 'tool_use',
      sourceScoped: true,
      key: (row) => JSON.stringify([row.session_id, row.call_id]),
      vendor: (row) => textOr.textOrNull(row.call_id),
    },
    {
      kind: 'attempt',
      table: 'usage_delegation_attempts',
      columns: ['session_id', 'call_id'],
      seen: 'tool_use',
      sourceScoped: true,
      key: (row) => JSON.stringify([row.session_id, row.call_id]),
      vendor: (row) => textOr.textOrNull(row.call_id),
    },
  ];
  const WHERE_BY_COLUMNS = (columns) => columns.map((column) => `${column} = @${column}`).join(' AND ');
  for (const spec of REREAD_KINDS) {
    spec.selectFileStmt = db.prepare(
      `SELECT ${spec.columns.join(', ')} FROM ${spec.table} WHERE source_file_id = ?`
    );
    // The scope clause is the anti-clobber guard: this file may only delete a fact it still
    // OWNS. Another source may have re-written the row since the snapshot was taken.
    const scope = spec.sourceScoped ? ' AND source_file_id = @source_file_id' : '';
    spec.deleteByKeyStmt = db.prepare(
      `DELETE FROM ${spec.table} WHERE ${WHERE_BY_COLUMNS(spec.columns)}${scope}`
    );
  }
  const REREAD_KIND_BY_NAME = new Map(REREAD_KINDS.map((spec) => [spec.kind, spec]));
  // The bind object for one snapshot key plus the source scope: the primary-key values, back
  // under their column names, and `source_file_id` for a source-scoped kind.
  const rereadKeyParams = (spec, values, fileId) => ({
    ...Object.fromEntries(spec.columns.map((column, index) => [column, values[index]])),
    ...(spec.sourceScoped ? { source_file_id: fileId } : {}),
  });

  // --- reprice pass -----------------------------------------------------
  // Keyset, not OFFSET: every row is read EXACTLY once per pass, so a pass is one scan
  // however many rounds it takes (the caller re-enters with the previous lastKey).
  const selectCallPageStmt = db.prepare(`
    SELECT call_key, provider, session_id, model, ts, input, output,
           cache_read, cache_write_5m, cache_write_1h, reasoning, price_version, identity_conflict
    FROM usage_calls
    WHERE call_key > @afterKey
    ORDER BY call_key
    LIMIT @limit`);
  const updateCallPriceStmt = db.prepare(
    'UPDATE usage_calls SET cost_micros = @cost_micros, price_version = @price_version WHERE call_key = @call_key'
  );
  const stalePriceCountStmt = db.prepare(
    'SELECT count(*) AS n FROM usage_calls WHERE price_version IS NOT ?'
  );
  // The row a `price` callback prices: it is the MERGED fact just written, never the incoming
  // snapshot, so the cost always describes what is actually stored (max output, merged counts,
  // kept model). The UPDATE is a no-op when the price is already that value, which is what
  // keeps a replayed batch from advancing the revision.
  const selectCallForPricingStmt = db.prepare(`
    SELECT call_key, provider, session_id, model, ts, input, output, cache_read,
           cache_write_5m, cache_write_1h, reasoning, identity_conflict, price_version
    FROM usage_calls WHERE call_key = ?`);
  const updateCallPriceFromMergeStmt = db.prepare(`
    UPDATE usage_calls SET cost_micros = @cost_micros, price_version = @price_version
    WHERE call_key = @call_key
      AND (cost_micros IS NOT @cost_micros OR price_version IS NOT @price_version)`);

  // A purge is a fact change and is counted like any other: one transaction, one revision.
  // The RETURN VALUE is 0/1, not a change count: 1 when any durable purge state moved (a new
  // tombstone, or text that was still stored), 0 when the prompt was already purged.
  const purgedTaskScopesStmt = db.prepare(`SELECT DISTINCT ctm_session_id FROM usage_task_turns t
    WHERE t.text IS NOT NULL AND EXISTS (SELECT 1 FROM usage_task_source_refs r
      WHERE r.ctm_session_id=t.ctm_session_id AND r.turn_key=t.turn_key AND r.provider_session_id=@session_id AND r.prompt_id=@prompt_id)`);
  const clearTaskTextStmt = db.prepare(`UPDATE usage_task_turns SET text=NULL,judge_context_fingerprint=NULL,revision=revision+1
    WHERE text IS NOT NULL AND EXISTS (SELECT 1 FROM usage_task_source_refs r
      WHERE r.ctm_session_id=usage_task_turns.ctm_session_id AND r.turn_key=usage_task_turns.turn_key AND r.provider_session_id=@session_id AND r.prompt_id=@prompt_id)`);
  const invalidatePurgedTaskJudgesStmt = db.prepare('UPDATE usage_task_turns SET judge_fingerprint=NULL WHERE ctm_session_id=?');
  const bumpPurgedTaskScopeStmt = db.prepare('UPDATE usage_task_sessions SET projection_revision=projection_revision+1,updated_at=? WHERE ctm_session_id=?');
  const purgePromptTxn = db.transaction((sessionId, promptId) => {
    const tombstoned = insertPurgeTombstoneStmt.run({
      session_id: sessionId,
      prompt_id: promptId,
      purged_at: Date.now(),
    }).changes;
    let evidenceChanges = capturePurgeEvidence(sessionId, promptId, promptEvidenceStmt.get(sessionId, promptId));
    for (const alias of promptAliasesStmt.all(sessionId, promptId)) evidenceChanges += capturePurgeEvidence(sessionId, promptId, alias);
    const cleared = clearPromptTextStmt.run({ session_id: sessionId, prompt_id: promptId }).changes;
    const taskScopes = purgedTaskScopesStmt.all({ session_id: sessionId, prompt_id: promptId });
    const taskCleared = clearTaskTextStmt.run({ session_id: sessionId, prompt_id: promptId }).changes;
    for (const scope of taskScopes) { invalidatePurgedTaskJudgesStmt.run(scope.ctm_session_id); bumpPurgedTaskScopeStmt.run(Date.now(), scope.ctm_session_id); }
    const changed = tombstoned + evidenceChanges + cleared + taskCleared;
    if (changed > 0) bumpMetaStmt.run({ key: 'revision' });
    return changed > 0 ? 1 : 0;
  });

  const selectPromptPurgeStmt = db.prepare(
    'SELECT 1 AS present FROM usage_prompt_purges WHERE session_id = @session_id AND prompt_id = @prompt_id'
  );

  // --- backfill run helpers ----------------------------------------------------
  const activeRunStmt = db.prepare(`
    SELECT * FROM usage_backfill_runs
    WHERE status IN ('queued','running','paused')
    ORDER BY run_id DESC LIMIT 1`);
  const lastRunStmt = db.prepare(`
    SELECT * FROM usage_backfill_runs WHERE parser_version = ? ORDER BY run_id DESC LIMIT 1`);
  const nextQueuedStmt = db.prepare(`
    SELECT ord, source_path, size FROM usage_backfill_queue
    WHERE run_id = @run_id AND done = 0
    ORDER BY ord LIMIT @limit`);
  // `done = 0` makes the row update itself the idempotency guard: .changes is 1
  // only on the first markQueued for this (run_id, ord), so a retry cannot
  // double-count the run's files_done / bytes_done / calls_upserted.
  const markQueuedRowStmt = db.prepare(`
    UPDATE usage_backfill_queue SET done = 1 WHERE run_id = @run_id AND ord = @ord AND done = 0`);
  const markQueuedCountersStmt = db.prepare(`
    UPDATE usage_backfill_runs
    SET files_done = files_done + 1,
        bytes_done = bytes_done + @bytes,
        calls_upserted = calls_upserted + @calls
    WHERE run_id = @run_id`);
  const setRunStatusStmt = db.prepare(`
    UPDATE usage_backfill_runs SET
      status = @status,
      error = @error,
      started_at = CASE WHEN @status = 'running' AND started_at IS NULL THEN @now ELSE started_at END,
      finished_at = CASE WHEN @status IN ('done','failed') THEN @now ELSE finished_at END
    WHERE run_id = @run_id`);

  // --- transactions ------------------------------------------------------------
  function recomputeRollup(sessionIds) {
    const ids = Array.isArray(sessionIds) ? sessionIds.filter((id) => id != null) : [];
    if (ids.length === 0) return;
    const sessions = JSON.stringify(ids);
    const txn = db.transaction(() => {
      deleteRollupStmt.run({ sessions });
      insertRollupStmt.run({ sessions });
    });
    txn();
  }

  const recomputeRollupTxn = (sessionIds) => recomputeRollup(sessionIds);

  // `price` (optional): `(storedCallRow) => {cost_micros, price_version}`.
  // The ingestor passes its pricer here, so a cost is computed from the MERGED stored fact
  // instead of from whichever snapshot happened to arrive last. There is no pricing formula in
  // this module -- the callback IS the one tariff implementation (lib/usage-ledger/pricing.js).
  const upsertBatchTxn = db.transaction((payload) => {
    const {
      file,
      calls = [],
      prompts = [],
      aliases = [],
      spawns = [],
      delegations = [],
      attempts = [],
      agents = [],
      reported = null,
      checkpoint = null,
      recompute = true,
      reset = false,
      price = null,
      // The vendor ids this slice OBSERVED and whether this slice reached EOF. Both are
      // used only for a Claude file (Codex ignores them).
      observed = null,
      final = false,
    } = payload;

    const now = Date.now();
    // Proof material for the identity refinement below MUST be assembled before any call is
    // written: this batch's prompt rows are inserted AFTER its calls, so the incoming facts are
    // the only way a call in the same batch can see the event fact that proves its identity.
    const batchPromptFacts = new Map();
    for (const prompt of prompts) {
      const id = textOr.textOrEmpty(prompt.prompt_id);
      if (!id || !eventIdMatchesDigest(id, prompt.source_event_digest)) continue;
      batchPromptFacts.set(`${textOr.textOrEmpty(prompt.session_id)}\u0000${id}`, {
        session_id: prompt.session_id,
        prompt_id: id,
        source_event_digest: prompt.source_event_digest,
        native_turn_id: textOr.textOrNull(prompt.native_turn_id),
      });
    }
    const promptFactFor = (sessionId, promptId) => {
      const incoming = batchPromptFacts.get(`${textOr.textOrEmpty(sessionId)}\u0000${textOr.textOrEmpty(promptId)}`);
      if (incoming) return incoming;
      return selectPromptIdentityStmt.get(textOr.textOrNull(sessionId), textOr.textOrNull(promptId)) || null;
    };
    // `{changes, session_id}`: a refinement that moved the row must refresh THAT session's rollup
    // (usage_rollup keys on prompt_id) and count as a ledger revision change.
    const refineCallPromptIdentity = (call) => {
      const eventId = textOr.textOrEmpty(call.prompt_id);
      if (textOr.textOrEmpty(call.provider) !== 'codex' || !CODEX_EVENT_PROMPT_ID.test(eventId)) return { changes: 0, session_id: null };
      const stored = selectCallPromptIdentityStmt.get(call.call_key);
      if (!stored || stored.prompt_id == null) return { changes: 0, session_id: null };
      const oldPromptId = String(stored.prompt_id);
      if (oldPromptId === eventId) return { changes: 0, session_id: null };
      // First event identity wins: an id that is ALREADY event-shaped is never re-pointed, and a
      // declared identity conflict is never silently resolved.
      if (CODEX_EVENT_PROMPT_ID.test(oldPromptId)) return { changes: 0, session_id: null };
      if (Number(stored.identity_conflict) === 1) return { changes: 0, session_id: null };
      if (textOr.textOrEmpty(stored.provider) !== 'codex') return { changes: 0, session_id: null };
      if (textOr.textOrEmpty(call.session_id) !== textOr.textOrEmpty(stored.session_id)) return { changes: 0, session_id: null };
      const fact = promptFactFor(stored.session_id, eventId);
      if (!fact) return { changes: 0, session_id: null };
      if (textOr.textOrEmpty(fact.prompt_id) !== eventId) return { changes: 0, session_id: null };
      if (!eventIdMatchesDigest(eventId, fact.source_event_digest)) return { changes: 0, session_id: null };
      // The proof: the old native id the call holds IS this fact's native turn.
      if (!fact.native_turn_id || String(fact.native_turn_id) !== oldPromptId) return { changes: 0, session_id: null };
      const changes = updateCallPromptIdentityStmt.run({
        call_key: call.call_key, prompt_id: eventId, old_prompt_id: oldPromptId,
      }).changes;
      return { changes, session_id: stored.session_id };
    };
    // `reset` (Claude semantics): the caller is re-reading this file
    // from byte 0 (a parser_version or head-fingerprint change discarded its checkpoint), so the
    // facts the file wrote under the OLD reading must be reconciled before the new ones land.
    // For a CODEX file that is the eager source-scoped delete; for a CLAUDE file it is a
    // SNAPSHOT plus an EOF sweep, because the vendor may have removed rows the facts came from.
    // Read the PREVIOUS identity before the fill-forward upsert mutates the row.
    const prevFileRow = reset ? (selectFileStmt.get(file.source_path) || null) : null;
    // The provider decides which reconciliation runs, so it is read from the BATCH (never from
    // the row the upsert is about to write, which the fill-forward keeps either way).
    const isClaude = textOr.textOrEmpty(file.provider) === 'claude';

    const fileRow = upsertFileStmt.get({
      source_path: file.source_path,
      provider: file.provider,
      session_id: textOr.textOrNull(file.session_id),
      agent_id: textOr.textOrEmpty(file.agent_id),
      parser_version: checkpoint && checkpoint.parser_version != null ? checkpoint.parser_version : 0,
      updated_at: now,
    });
    const fileId = fileRow.file_id;

    const sessionSet = new Set();
    let changedFacts = 0;
    if (prevFileRow && isClaude) {
      // A Claude re-read deletes NOTHING up front. Every fact the file had written is
      // recorded as a key in `usage_reread_prior`, and the EOF sweep decides which of them the
      // new reading is allowed to remove. The observations start over with the re-read: ids seen
      // by the attempt this one replaced must not license a delete.
      clearRereadSeenStmt.run(prevFileRow.file_id);
      for (const spec of REREAD_KINDS) {
        for (const row of spec.selectFileStmt.all(prevFileRow.file_id)) {
          insertRereadPriorStmt.run({
            file_id: prevFileRow.file_id,
            kind: spec.kind,
            fact_key: spec.key(row, prevFileRow.file_id),
            vendor_id: spec.vendor(row),
          });
        }
      }
    } else if (prevFileRow) {
      // Every call the file previously wrote is stale: collect the sessions it touched
      // (their rollups must be re-derived) and delete the rows.
      for (const r of selectFileCallSessionsStmt.all(prevFileRow.file_id)) {
        if (r.session_id != null) sessionSet.add(r.session_id);
      }
      changedFacts += deleteFileCallsStmt.run(prevFileRow.file_id).changes;
      // A SPAWN-ONLY source exists: the main file records the Agent tool_use while the
      // subagent file carries the calls. Deleting the spawn changes those calls' rollup
      // attribution, so the spawn's sessions must be collected BEFORE the rows go.
      for (const r of selectFileSpawnSessionsStmt.all(prevFileRow.file_id)) {
        if (r.session_id != null) sessionSet.add(r.session_id);
      }
      // The DERIVED metadata this source owns is replaced with the calls, so a re-read
      // cannot leave an orphan prompt/spawn/reported row from the old reading behind. Only
      // rows this source owns are touched (see the statement comments above).
      changedFacts += preserveLegacyRedactionsStmt.run({ source_file_id: prevFileRow.file_id }).changes;
      for (const prompt of filePurgePromptsStmt.all(prevFileRow.file_id)) changedFacts += capturePurgeEvidence(prompt.session_id, prompt.prompt_id, prompt);
      for (const alias of filePurgeAliasesStmt.all(prevFileRow.file_id)) changedFacts += capturePurgeEvidence(alias.session_id, alias.prompt_id, alias);
      changedFacts += deleteFilePromptsStmt.run(prevFileRow.file_id).changes;
      changedFacts += deleteFileSpawnsStmt.run(prevFileRow.file_id).changes;
      changedFacts += deleteFileDelegationsStmt.run(prevFileRow.file_id).changes;
      changedFacts += deleteFileAttemptsStmt.run(prevFileRow.file_id).changes;
      changedFacts += deleteFileAliasesStmt.run(prevFileRow.file_id).changes;
    }
    if (prevFileRow) {
      // The reported row and a stale agent row are replaced for BOTH providers: neither is a
      // fact the vendor's rows are the only evidence of (a report is a re-derivable summary of
      // calls the ledger keeps, and an agent row is derived metadata).
      for (const r of selectFileCallSessionsForReportedStmt.all(prevFileRow.file_id)) {
        if (r.session_id != null) sessionSet.add(r.session_id);
      }
      changedFacts += deleteFileReportedStmt.run(prevFileRow.file_id).changes;
      // A stale agent row (e.g. a v1 Codex thread id that is no longer the main agent)
      // would show as a phantom subagent; drop it (and re-derive that session's rollup, which
      // joined through the row). `session_id = NULL` matches nothing.
      if (prevFileRow.agent_id) {
        const dropped = deleteFileAgentStmt.run({
          session_id: prevFileRow.session_id,
          agent_id: prevFileRow.agent_id,
        }).changes;
        changedFacts += dropped;
        if (dropped > 0 && prevFileRow.session_id != null) sessionSet.add(prevFileRow.session_id);
      }
    }

    let callsWritten = 0;
    // Every write reports whether it CHANGED anything (`changes` is 0 for a no-op replay),
    // which is what makes both the rollup recompute and the revision counter honest: only a
    // session whose facts actually moved is re-derived, and only a real change bumps the
    // revision.
    for (const call of calls) {
      const written = upsertCallStmt.run(textOr.callParams(call, fileId)).changes;
      callsWritten += written;
      if (written > 0) {
        changedFacts += written;
        if (call.session_id != null) sessionSet.add(call.session_id);
      }
      const refined = refineCallPromptIdentity(call);
      if (refined.changes > 0) {
        changedFacts += refined.changes;
        if (refined.session_id != null) sessionSet.add(refined.session_id);
      }
      if (!price) continue;
      // Price the MERGED stored fact (never the incoming snapshot, which may be a smaller or
      // model-less one). A row whose STORED identity_conflict flag is set is never priced --
      // whatever the incoming snapshot says -- so no later snapshot can restore a price onto an
      // identity the ledger has already declared ambiguous. The attempted version is still
      // stamped, so the reprice pass does not retry it forever.
      const stored = selectCallForPricingStmt.get(call.call_key);
      if (!stored) continue;
      const attempted = price(stored) || {};
      const conflicted = Number(stored.identity_conflict) === 1;
      const priced = conflicted
        ? { cost_micros: null, price_version: attempted.price_version == null ? stored.price_version : attempted.price_version }
        : attempted;
      const repriced = updateCallPriceFromMergeStmt.run({
        call_key: call.call_key,
        cost_micros: priced.cost_micros == null ? null : priced.cost_micros,
        price_version: priced.price_version == null ? null : priced.price_version,
      }).changes;
      changedFacts += repriced;
      if (repriced > 0 && stored.session_id != null) sessionSet.add(stored.session_id);
    }
    for (const prompt of prompts) {
      changedFacts += upsertPromptStmt.run(textOr.promptParams(prompt, fileId)).changes;
      changedFacts += capturePurgeEvidence(prompt.session_id, prompt.prompt_id, prompt);
    }
    for (const alias of aliases) {
      // An alias with no digest is not an identity (a record with no source uuid): skip it
      // rather than invent one from the preferred prompt id.
      if (!textOr.textOrEmpty(alias.provider_message_digest)) continue;
      changedFacts += insertAliasStmt.run(textOr.aliasParams(alias, fileId)).changes;
      changedFacts += capturePurgeEvidence(alias.session_id, alias.prompt_id, alias);
    }
    for (const spawn of spawns) {
      const written = upsertSpawnStmt.run(textOr.spawnParams(spawn, fileId)).changes;
      changedFacts += written;
      // The rollup resolves a subagent call's prompt THROUGH its spawn row, so a spawn that
      // moved means that session's rollup moved with it.
      if (written > 0 && spawn.session_id != null) sessionSet.add(spawn.session_id);
    }
    for (const delegation of delegations) {
      // Counted like every other fact: the conditional upsert reports 0 for an identical replay.
      changedFacts += upsertDelegationStmt.run(textOr.delegationParams(delegation, fileId)).changes;
    }
    for (const attempt of attempts) {
      changedFacts += upsertAttemptStmt.run(textOr.attemptParams(attempt, fileId)).changes;
    }
    for (const agent of agents) {
      const written = upsertAgentStmt.run(textOr.agentParams(agent)).changes;
      changedFacts += written;
      if (written > 0 && agent.session_id != null) sessionSet.add(agent.session_id);
    }
    if (reported) changedFacts += upsertReportedStmt.run(textOr.reportedParams(reported, fileId)).changes;

    // --- Reconcile the snapshot with what this slice saw ------------------
    // EVERY SLICE, after the facts are written. A fact this slice RE-EMITTED is not missing, so
    // it leaves the snapshot; the ids this slice OBSERVED are recorded, and the EOF sweep below
    // deletes a prior fact only when its id is among them. Both halves are gated on a caller that
    // brought `observed` (the ingestor, for a Claude file), so a plain append -- and a Codex file
    // -- compiles no statement at all here.
    if (isClaude && observed) {
      // With no snapshot there is nothing to reconcile against, and nothing to record: a file
      // that never reset is simply being appended to.
      if (rereadPriorCountStmt.get(fileId).n > 0) {
        const emitted = new Map();
        const addKeys = (kind, keys) => {
          if (keys.length === 0) return;
          emitted.set(kind, [...(emitted.get(kind) || []), ...keys]);
        };
        addKeys('call', calls.map((call) => REREAD_KIND_BY_NAME.get('call').key(call)));
        addKeys('prompt', prompts.map((prompt) => REREAD_KIND_BY_NAME.get('prompt').key(prompt)));
        addKeys('alias', aliases
          .filter((alias) => !!textOr.textOrEmpty(alias.provider_message_digest))
          .map((alias) => REREAD_KIND_BY_NAME.get('alias').key(alias, fileId)));
        addKeys('spawn', spawns.map((spawn) => REREAD_KIND_BY_NAME.get('spawn').key(spawn)));
        addKeys('delegation', delegations.map((edge) => REREAD_KIND_BY_NAME.get('delegation').key(edge)));
        addKeys('attempt', attempts.map((attempt) => REREAD_KIND_BY_NAME.get('attempt').key(attempt)));
        for (const [kind, keys] of emitted) {
          deleteRereadPriorKeysStmt.run({ file_id: fileId, kind, keys: JSON.stringify(keys) });
        }
        const seen = [
          ['response', observed.responses],
          ['prompt', observed.prompts],
          ['tool_use', observed.toolUses],
        ];
        for (const [kind, ids] of seen) {
          for (const id of ids || []) {
            if (id == null) continue;
            insertRereadSeenStmt.run({ file_id: fileId, kind, vendor_id: id });
          }
        }
      }
    }

    // --- The EOF sweep ---------------------------------------------------
    // A prior fact that this pass never re-emitted is deleted IFF its vendor id was observed
    // (the vendor still has the row and this reading no longer produces the fact) OR the fact
    // carries no derivable vendor id (an older identity form, exactly the old behaviour). A
    // fact whose source row the vendor DELETED was never observed and is KEPT.
    if (isClaude && final) {
      const priorRows = selectRereadPriorStmt.all(fileId);
      if (priorRows.length > 0) {
        const seen = new Set(selectRereadSeenStmt.all(fileId).map((row) => `${row.kind}\u0000${row.vendor_id}`));
        const doomed = new Map();
        for (const row of priorRows) {
          const spec = REREAD_KIND_BY_NAME.get(row.kind);
          if (!spec) continue;
          if (row.vendor_id != null && !seen.has(`${spec.seen}\u0000${row.vendor_id}`)) continue;
          const values = textOr.parseFactKey(row.fact_key);
          if (!values) continue;
          if (!doomed.has(spec.kind)) doomed.set(spec.kind, []);
          doomed.get(spec.kind).push(values);
        }

        // Calls first, and their sessions collected BEFORE the rows go: the rollup joins through
        // the call row, so deleting one changes the rollup of the session it attributed. Both
        // statements are scoped to THIS file, so a call another source now owns is neither
        // collected nor deleted.
        const callValues = doomed.get('call') || [];
        if (callValues.length > 0) {
          const keys = JSON.stringify(callValues.map((values) => values[0]));
          for (const r of callSessionsByKeysStmt.all({ keys, source_file_id: fileId })) {
            if (r.session_id != null) sessionSet.add(r.session_id);
          }
          for (const values of callValues) {
            changedFacts += REREAD_KIND_BY_NAME.get('call')
              .deleteByKeyStmt.run({ call_key: values[0], source_file_id: fileId }).changes;
          }
        }

        // A prompt that goes takes its redaction evidence with it, exactly as the whole-file
        // reset did: a legacy bare-NULL preview becomes a durable tombstone first (nothing can
        // prove it was not an older writer's redaction), and any existing tombstone keeps the
        // digest that identifies the same event under a new identity. The evidence read is
        // source-scoped, so it runs only for a prompt row this file still owns -- i.e. one the
        // DELETE below will actually remove.
        for (const values of doomed.get('prompt') || []) {
          const [sessionId, promptId] = values;
          const stored = promptEvidenceByKeyStmt.get(sessionId, promptId, fileId);
          if (stored) {
            if (stored.preview == null) {
              changedFacts += preserveLegacyRedactionStmt.run({
                session_id: sessionId, prompt_id: promptId, source_file_id: fileId,
              }).changes;
            }
            changedFacts += capturePurgeEvidence(sessionId, promptId, stored);
          }
          changedFacts += REREAD_KIND_BY_NAME.get('prompt')
            .deleteByKeyStmt.run({ session_id: sessionId, prompt_id: promptId, source_file_id: fileId }).changes;
        }
        for (const values of doomed.get('alias') || []) {
          const [sessionId, promptId, digest] = values;
          changedFacts += capturePurgeEvidence(sessionId, promptId, { provider_message_digest: digest });
          changedFacts += REREAD_KIND_BY_NAME.get('alias')
            .deleteByKeyStmt.run(rereadKeyParams(REREAD_KIND_BY_NAME.get('alias'), values, fileId)).changes;
        }

        // A spawn's session rides its own fact key, so the rollup re-derivation needs no lookup
        // (re-deriving a session that did not move is harmless, unlike skipping one that did).
        for (const values of doomed.get('spawn') || []) {
          if (values[0] != null) sessionSet.add(values[0]);
          changedFacts += REREAD_KIND_BY_NAME.get('spawn')
            .deleteByKeyStmt.run(rereadKeyParams(REREAD_KIND_BY_NAME.get('spawn'), values, fileId)).changes;
        }
        for (const kind of ['delegation', 'attempt']) {
          const spec = REREAD_KIND_BY_NAME.get(kind);
          for (const values of doomed.get(kind) || []) {
            changedFacts += spec.deleteByKeyStmt.run(rereadKeyParams(spec, values, fileId)).changes;
          }
        }
      }
      // The pass is over: no re-read state outlives the transaction that writes its checkpoint.
      clearRereadPriorStmt.run(fileId);
      clearRereadSeenStmt.run(fileId);
    }

    if (checkpoint) updateCheckpointStmt.run(textOr.checkpointParams(file.source_path, checkpoint));

    const sessions = [...sessionSet];
    if (recompute && sessions.length > 0) recomputeRollup(sessions);
    if (changedFacts > 0) bumpMetaStmt.run({ key: 'revision' });

    return { fileId, callsWritten, sessions, changedFacts };
  });

  // ONE transaction per round: read a bounded keyset page, reprice every row whose
  // price_version is not the current one, then re-derive the rollup of every touched
  // session -- so a reader never observes a repriced call beside a stale rollup.
  const repriceBatchTxn = db.transaction(({ afterKey = '', limit = 10000, version, priceFn }) => {
    const rows = selectCallPageStmt.all({ afterKey: String(afterKey || ''), limit: Math.max(1, Math.floor(Number(limit) || 10000)) });
    let updated = 0;
    const touched = new Set();
    for (const row of rows) {
      if (row.price_version === version) continue;
      const priced = priceFn(row) || {};
      // A conflicted identity stays UNPRICED through the reprice pass too -- the pass may not
      // become the back door that re-prices a row the writer refused. The current version is
      // still stamped, so the row is not re-attempted on every pass.
      const conflicted = Number(row.identity_conflict) === 1;
      updateCallPriceStmt.run({
        call_key: row.call_key,
        cost_micros: conflicted || priced.cost_micros == null ? null : priced.cost_micros,
        price_version: textOr.textOrNull(priced.price_version),
      });
      updated += 1;
      if (row.session_id != null) touched.add(row.session_id);
    }
    if (touched.size > 0) recomputeRollup([...touched]);
    // A reprice rewrites cost facts, so it is a changed-fact transaction like any other.
    if (updated > 0) bumpMetaStmt.run({ key: 'revision' });
    const last = rows.length > 0 ? rows[rows.length - 1] : null;
    return {
      lastKey: rows.length < Math.max(1, Math.floor(Number(limit) || 10000)) ? null : (last ? last.call_key : null),
      scanned: rows.length,
      updated,
      sessions: [...touched],
    };
  });

  return {
    db,
    refreshAgentMetadata: db.transaction((sourcePath, agent) => {
      const file = selectFileStmt.get(sourcePath);
      if (!file || file.session_id !== agent.session_id || file.agent_id !== agent.agent_id) return { changed: false };
      if (agentSourceCountStmt.get(agent.session_id, agent.agent_id).n !== 1) return { changed: false, ambiguous: true };
      const params = textOr.agentParams(agent);
      const changed = refreshAgentStmt.run(params).changes + upsertAgentStmt.run(params).changes;
      if (changed) { recomputeRollup([agent.session_id]); bumpMetaStmt.run({ key: 'revision' }); }
      return { changed: changed > 0 };
    }),
    ...require('../../task-store').createTaskStore(db, { bumpLedgerRevision: () => bumpMetaStmt.run({ key: 'revision' }) }),
    upsertBatch: (payload) => upsertBatchTxn(payload),
    recomputeRollup: recomputeRollupTxn,

    getFile: (sourcePath) => selectFileStmt.get(sourcePath) || null,
    listKnownFiles: (after = 0, limit = 100) => knownFilesStmt.all(after, Math.min(100, Math.max(1, limit))),
    listFilesForSessions: (sessionIds) =>
      listFilesForSessionsStmt.all({ sessions: JSON.stringify(Array.isArray(sessionIds) ? sessionIds : []) }),

    ..._backfillRunApi(db),
    activeRun: () => activeRunStmt.get() || null,
    lastRun: (parserVersion) => lastRunStmt.get(parserVersion) || null,
    nextQueued: (runId, limit) => nextQueuedStmt.all({ run_id: runId, limit }),
    markQueued: (runId, ord, { bytes = 0, calls = 0 } = {}) => {
      const txn = db.transaction(() => {
        // Only the transition done 0 -> 1 advances the run counters; a repeat call
        // for the same (run_id, ord) is a no-op.
        const marked = markQueuedRowStmt.run({ run_id: runId, ord }).changes;
        if (marked === 1) {
          markQueuedCountersStmt.run({ run_id: runId, bytes: Number(bytes) || 0, calls: Number(calls) || 0 });
        }
        return marked;
      });
      return txn();
    },
    setRunStatus: (runId, status, { error = null } = {}) =>
      setRunStatusStmt.run({ run_id: runId, status, error: textOr.textOrNull(error), now: Date.now() }).changes,

    // Purge one prompt identity. Durable (the tombstone survives a source reset + replay),
    // atomic with the revision bump, and idempotent: the first purge records the tombstone
    // and clears the text (>= 1 change), every later identical purge is 0.
    purgePromptText: (sessionId, promptId) => purgePromptTxn(sessionId, promptId),
    // True when this prompt identity has a durable purge tombstone.
    isPromptPurged: (sessionId, promptId) =>
      !!selectPromptPurgeStmt.get({ session_id: sessionId, prompt_id: promptId }),

    // The ledger's own key/value facts. `revision` is the changed-fact counter (see the
    // statement comments above); a key that was never written reads as null.
    meta: (key) => {
      const row = selectMetaStmt.get(String(key));
      return row ? row.value : null;
    },
    revision: () => Number(selectMetaStmt.get('revision')?.value || 0) || 0,

    // One pass step: rows whose price_version differs from `version`, in call_key order.
    // `lastKey` is null once a whole pass has been scanned.
    repriceBatch: (spec) => repriceBatchTxn(spec),
    // Rows not yet priced at `version` -- status/tests only.
    stalePriceCount: (version) => stalePriceCountStmt.get(version == null ? null : version).n,

    walCheckpointPassive: () => db.pragma('wal_checkpoint(PASSIVE)'),
    close: () => db.close(),
  };
}

// The backfill-run insert API -- the whole-list `createRun` plus
// the PAGED corpus insert (`createRunShell` / `appendRunPage` / `finishRunInsert`). Factored
// out of openUsageLedger so that function stays within its function-size budget; this factory
// owns the run/queue statements and their transactions, so openUsageLedger prepares none of
// them. lib/usage-ledger/backfill.js walks the corpus in bounded pages and calls the three
// paged methods only: `createRunShell` opens an empty run with the incomplete marker,
// `appendRunPage` appends one page (dense ords at the run's current files_total), and
// `finishRunInsert` clears the marker. The caller issues no SQL of its own.
function _backfillRunApi(db) {
  const insertRunStmt = db.prepare(`
    INSERT INTO usage_backfill_runs (parser_version, reason, status, files_total, bytes_total)
    VALUES (@parser_version, @reason, 'queued', @files_total, @bytes_total)`);
  const insertQueueStmt = db.prepare(`
    INSERT INTO usage_backfill_queue (run_id, ord, source_path, size)
    VALUES (@run_id, @ord, @source_path, @size)`);
  const addRunTotalsStmt = db.prepare(`
    UPDATE usage_backfill_runs SET files_total = files_total + @files, bytes_total = bytes_total + @bytes
    WHERE run_id = @run_id`);
  const runFilesTotalStmt = db.prepare(`
    SELECT files_total FROM usage_backfill_runs WHERE run_id = ?`);
  const clearRunErrorStmt = db.prepare(`
    UPDATE usage_backfill_runs SET error = NULL WHERE run_id = @run_id`);
  const setRunStatusStmt = db.prepare(`
    UPDATE usage_backfill_runs SET
      status = @status,
      error = @error,
      started_at = CASE WHEN @status = 'running' AND started_at IS NULL THEN @now ELSE started_at END,
      finished_at = CASE WHEN @status IN ('done','failed') THEN @now ELSE finished_at END
    WHERE run_id = @run_id`);

  // The whole-list form: one transaction, the queue snapshotted once (used when the caller
  // already holds every path; the paged form below is what the corpus walk uses).
  const createRunTxn = db.transaction(({ parserVersion, reason, files }) => {
    const list = Array.isArray(files) ? files : [];
    let bytesTotal = 0;
    for (const f of list) bytesTotal += Number(f && f.size) || 0;
    const info = insertRunStmt.run({
      parser_version: parserVersion,
      reason,
      files_total: list.length,
      bytes_total: bytesTotal,
    });
    const runId = Number(info.lastInsertRowid);
    list.forEach((f, ord) => {
      insertQueueStmt.run({
        run_id: runId,
        ord,
        source_path: f.path,
        size: Number(f && f.size) || 0,
      });
    });
    return runId;
  });

  const createRunShellTxn = db.transaction(({ parserVersion, reason, error = null }) => {
    const info = insertRunStmt.run({ parser_version: parserVersion, reason, files_total: 0, bytes_total: 0 });
    const runId = Number(info.lastInsertRowid);
    // The marker is the same `scan incomplete:` prefix step() reads to retire a run as failed,
    // so a worker that aborts mid-walk leaves a run the next boot re-scans rather than one
    // that completes as `done` over a truncated corpus.
    if (error != null) setRunStatusStmt.run({ run_id: runId, status: 'queued', error: textOr.textOrNull(error), now: Date.now() });
    return runId;
  });

  // One page: `files` is [{path, size}], appended at the run's current files_total so the
  // ords stay dense and in walk order across pages (nextQueued orders by ord).
  const appendRunPageTxn = db.transaction((runId, files) => {
    const list = Array.isArray(files) ? files : [];
    if (list.length === 0) return 0;
    const row = runFilesTotalStmt.get(runId);
    let ord = Number(row && row.files_total) || 0;
    let bytes = 0;
    for (const f of list) {
      insertQueueStmt.run({ run_id: runId, ord, source_path: f.path, size: Number(f && f.size) || 0 });
      ord += 1;
      bytes += Number(f && f.size) || 0;
    }
    addRunTotalsStmt.run({ run_id: runId, files: list.length, bytes });
    return list.length;
  });

  // The walk is over: clear the incomplete marker so step() may finish the run as `done`.
  // The error column only, so a caller that already advanced the status is not reset.
  const finishRunInsertTxn = db.transaction((runId) => clearRunErrorStmt.run({ run_id: runId }).changes);

  return {
    createRun: (spec) => createRunTxn(spec),
    createRunShell: (spec) => createRunShellTxn(spec),
    appendRunPage: (runId, files) => appendRunPageTxn(runId, files),
    finishRunInsert: (runId) => finishRunInsertTxn(runId),
  };
}
exports.openUsageLedger = openUsageLedger;
