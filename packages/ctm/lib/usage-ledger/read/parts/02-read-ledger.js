'use strict';
const fs = require('node:fs');
const S = require('../state');
const ptableColumns = require('./01-table-columns');
const ROLLUP_LIMIT = 5000;
const PROMPT_LIMIT = 2000;
const ALIASES_PER_PROMPT_LIMIT = 32;
const PROMPT_OVERVIEW_TEXT_CHARS = 2048;
const PROMPT_TEXT_BATCH = 200;
const ALIAS_ROWS_LIMIT = 8000;
const AGENTS_LIMIT = 1000;
const COVERAGE_FILES_LIMIT = 2000;
const CALLS_DEFAULT_LIMIT = 100;
const CALLS_MAX_LIMIT = 500;
// The parser version the live ingest lane stamps (lib/usage-ledger/ingest.js PARSER_VERSION).
// Declared ONCE, here, where the freshness comparison reads it: the composed logical source
// (tools/logical-source.js: state + parts + init) is a single script, so a second top-level
// declaration in read/init/01.js is a redeclaration error there. init/01.js re-exports this one.
// A checkpoint stamped with any other version was written by an older READING of the record, so its
// source is stale until the re-read lands. tests/usage-ledger-read.test.js pins the two constants
// equal, so a parser bump cannot drift silently out of this comparison.
// v8: the dsh provider's usage files are a new reading.
const CURRENT_PARSER_VERSION = 8;



// A reported row's model_usage_json is written by the ingester; a torn or absent value reads
// as "no per-model breakdown" rather than failing the whole page.
function parseModelUsage(value) {
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {}; // expected: a legacy or torn model_usage_json; the page shows no per-model split
  }
}

// Which optional ledger facts this file can answer. A ledger written before the v3 migration
// (or a hand-built legacy fixture) reports the missing fact as UNAVAILABLE metadata -- the read
// model never throws "no such column" for a column the writer had not learned yet.
function availabilityOf(ledgerDb) {
  const calls = ptableColumns.tableColumns(ledgerDb, 'usage_calls');
  const prompts = ptableColumns.tableColumns(ledgerDb, 'usage_prompts');
  const aliases = ptableColumns.tableColumns(ledgerDb, 'usage_prompt_aliases');
  return {
    files: ptableColumns.tableColumns(ledgerDb, 'usage_files').has('session_id'),
    rollup: ptableColumns.tableColumns(ledgerDb, 'usage_rollup').has('session_id'),
    prompts: prompts.has('prompt_id'),
    agents: ptableColumns.tableColumns(ledgerDb, 'usage_agents').has('agent_id'),
    reported: ptableColumns.tableColumns(ledgerDb, 'usage_session_reported').has('session_id'),
    calls: calls.has('call_key'),
    call_identity: ptableColumns.hasAll(calls, S.CALL_IDENTITY_COLUMNS),
    prompt_metadata: ptableColumns.hasAll(prompts, S.PROMPT_METADATA_COLUMNS),
    source_event_digest: prompts.has('source_event_digest'),
    prompt_content_fingerprint: prompts.has('content_fingerprint'),
    // v5: the native local turn of a prompt, beside its event-derived identity. A ledger
    // written before the column reads it as an explicit UNAVAILABLE fact, never a throw.
    prompt_native_turn_id: prompts.has('native_turn_id'),
    // Whether a prompt row still carries its SOURCE file. A prompt written before the
    // column existed reads as an explicit `source_less` fact on the page; the raw file id itself is
    // internal plumbing and never crosses this boundary.
    prompt_source_file: prompts.has('source_file_id'),
    prompt_aliases: ptableColumns.hasAll(aliases, ['prompt_id', 'provider_message_digest']),
    revision: ptableColumns.tableColumns(ledgerDb, 'usage_ledger_meta').has('value'),
  };
}

/**
 * Expected-vs-discovered source coverage of one resolved scope.
 *
 * A path is `current` only when every piece of evidence agrees: the file was read to its last
 * observed byte, the reading is the current parser version, and no newer expected size/mtime is
 * known. Compaction of a Claude pair is accounted for (see expected_compact_bak_size), and an
 * unparseable timestamp is UNKNOWN, never stale and never current.
 *
 * `counters` are the EXACT aggregate figures for the whole scope (one SQL aggregate). `files` is a
 * bounded DETAIL page, so a session with a huge file count reports truthful totals and an explicit
 * `sources_truncated` instead of an unbounded list.
 */
function buildCoverage({ scope, files, counters, filesTruncated, parserVersion }) {
  const expected = new Map();
  const addExpected = (row, role) => {
    const path = row && row.source_path ? String(row.source_path) : '';
    if (!path || expected.has(path)) return;
    expected.set(path, {
      provider: row.provider == null ? null : String(row.provider),
      session_id: row.session_id == null ? null : String(row.session_id),
      role,
      expected_size: row.expected_size ?? null,
      expected_modified_at: row.expected_modified_at ?? null,
      expected_compact_bak_size: row.expected_compact_bak_size ?? null,
    });
  };
  for (const row of scope?.provider_sessions || []) addExpected(row, row?.role || 'self');
  for (const row of scope?.native_sources || []) addExpected(row, 'native');

  const observed = new Map();
  for (const file of files) {
    const path = file.source_path == null ? '' : String(file.source_path);
    if (!path || observed.has(path)) continue;
    observed.set(path, file);
  }

  const paths = [...new Set([...expected.keys(), ...observed.keys()])].sort();
  const entries = paths.map((path) => {
    const exp = expected.get(path) || null;
    const file = observed.get(path) || null;
    const entry = {
      path,
      provider: (file && file.provider) || exp?.provider || null,
      session_id: file && file.session_id != null ? String(file.session_id) : (exp?.session_id ?? null),
      agent_id: file && file.agent_id != null ? String(file.agent_id) : '',
      role: exp ? exp.role : null,
      expected: exp !== null,
      observed: file !== null,
      status: null, // Source coverage classification pending evidence; not a session status verdict.
      reason: null,
      expected_size: exp ? exp.expected_size : null,
      observed_size: file ? Number(file.size_seen) || 0 : null,
      expected_modified_at: exp ? exp.expected_modified_at : null,
      expected_modified_ms: exp ? ptableColumns.parseTimestampMs(exp.expected_modified_at) : null,
      observed_modified_ms: file ? Number(file.mtime_ms) || 0 : null,
      read_offset: file ? Number(file.read_offset) || 0 : null,
      parser_version: file && file.parser_version != null ? Number(file.parser_version) : null,
      source_status: file && file.status != null ? String(file.status) : null,
      observed_at: file && file.updated_at != null ? Number(file.updated_at) : null,
    };
    if (!file) {
      // Expected (or previously known) but absent from usage_files: the writer has never seen it.
      entry.status = 'missing';
      entry.reason = 'not_in_ledger';
      return entry;
    }
    if (entry.source_status === 'error') {
      entry.status = 'error';
      entry.reason = 'file_error';
      return entry;
    }
    if (entry.source_status === 'pending') {
      entry.status = 'stale';
      entry.reason = 'pending';
      return entry;
    }
    if (entry.parser_version !== parserVersion) {
      entry.status = 'stale';
      entry.reason = 'parser_version_mismatch';
      return entry;
    }
    if (entry.read_offset < entry.observed_size) {
      entry.status = 'stale';
      entry.reason = 'read_offset_behind';
      return entry;
    }
    const bak = exp && Number(exp.expected_compact_bak_size) > 0 ? Number(exp.expected_compact_bak_size) : 0;
    if (exp && exp.expected_size != null && exp.expected_size > entry.observed_size + bak) {
      entry.status = 'stale';
      entry.reason = 'size_behind';
      return entry;
    }
    if (exp && entry.expected_modified_ms != null && entry.observed_modified_ms > 0
      && entry.expected_modified_ms > entry.observed_modified_ms) {
      entry.status = 'stale';
      entry.reason = 'modified_after';
      return entry;
    }
    if (entry.observed_modified_ms === 0 && (!exp || entry.expected_modified_ms == null)) {
      // Nothing here carries a timestamp, so "current" cannot be established either way.
      entry.status = 'unknown';
      entry.reason = 'no_known_timestamp';
      return entry;
    }
    entry.status = 'current';
    return entry;
  });

  const missing = entries.filter((row) => row.status === 'missing');
  const stale = entries.filter((row) => row.status === 'stale');
  const unknown = entries.filter((row) => row.status === 'unknown');
  const errors = entries.filter((row) => row.status === 'error');
  // The observation time comes from the same exact aggregate as the counters, not from the
  // (possibly capped) detail page.
  const observedAtMs = Number(counters.last_observed_ms) || 0;
  // `complete` describes the SOURCE coverage of this scope, and only that. An empty scope is
  // never complete (0/0 proves nothing), and neither is one whose sources are missing, stale,
  // unknown, unreadable or only partially listed (a truncated detail page cannot be complete).
  const complete = expected.size > 0 && errors.length === 0 && missing.length === 0
    && stale.length === 0 && unknown.length === 0 && filesTruncated !== true
    && scope?.scope_truncated !== true && !(scope?.missing_mappings?.length > 0);

  return {
    // Retained counters (same meaning as before): the files this scope's sessions touched. These
    // come from ONE aggregate over the whole scope, so they stay exact even when the detail page
    // below is capped -- and `files_shown`/`sources_truncated` say when that happened.
    files_total: counters.files_total,
    files_current: counters.files_current,
    files_error: counters.files_error,
    bytes_total: counters.bytes_total,
    bytes_read: counters.bytes_read,
    skipped_lines: counters.skipped_lines,
    files_shown: files.length,
    sources_truncated: filesTruncated === true,
    // Expected-vs-discovered source coverage, as two views of ONE path union: `expected_sources`
    // is what the core db says this scope should have, `discovered_sources` is what the ledger
    // actually consumed (a path is in BOTH once it is ingested). `missing_sources`,
    // `stale_sources` and `unknown_sources` are exclusive classifications of that union, and no
    // list repeats a path.
    expected_source_count: expected.size,
    missing_source_count: missing.length,
    stale_source_count: stale.length,
    unknown_source_count: unknown.length,
    discovered_source_count: observed.size,
    expected_sources: entries.filter((row) => row.expected),
    discovered_sources: entries.filter((row) => row.observed),
    missing_sources: missing,
    stale_sources: stale,
    unknown_sources: unknown,
    last_observed_at: observedAtMs > 0 ? new Date(observedAtMs).toISOString() : null,
    complete,
    scope_truncated: scope?.scope_truncated === true,
    truncation_reasons: [...(scope?.truncation_reasons || [])],
    // What this coverage does NOT prove, named so no consumer can over-read it.
    unverified: [...S.UNVERIFIED_CLAIMS],
  };
}

// The session's own ledger totals: ONE aggregate over EVERY scoped call, never capped by the
// 5,000-row display rollup. Unknown sums stay null (unknown is not zero).
function readTotals(ledgerDb, params) {
  const row = ledgerDb.prepare(`
    SELECT count(*) AS calls,
           sum(input) AS input,
           sum(output) AS output,
           sum(CASE WHEN output_final = 0 THEN 1 ELSE 0 END) AS output_lower_bound,
           sum(cache_read) AS cache_read,
           sum(cache_write_5m) AS cache_write_5m,
           sum(cache_write_1h) AS cache_write_1h,
           sum(reasoning) AS reasoning,
           sum(cost_micros) AS cost_micros,
           sum(CASE WHEN cost_micros IS NULL THEN 1 ELSE 0 END) AS unpriced_calls,
           min(ts) AS first_ts,
           max(ts) AS last_ts
      FROM usage_calls
     WHERE session_id IN (SELECT value FROM json_each(@ids))`).get(params);
  return {
    calls: Number(row?.calls) || 0,
    input: Number(row?.input) || 0,
    output: Number(row?.output) || 0,
    // Calls whose stored output is not final: their output is a LOWER BOUND, not a total.
    output_lower_bound: Number(row?.output_lower_bound) || 0,
    cache_read: Number(row?.cache_read) || 0,
    cache_write_5m: Number(row?.cache_write_5m) || 0,
    cache_write_1h: Number(row?.cache_write_1h) || 0,
    reasoning: Number(row?.reasoning) || 0,
    cost_micros: ptableColumns.numberOrNull(row?.cost_micros),
    unpriced_calls: Number(row?.unpriced_calls) || 0,
    first_ts: row?.first_ts == null ? null : Number(row.first_ts),
    last_ts: row?.last_ts == null ? null : Number(row.last_ts),
    by: 'calls',
  };
}

/**
 * The bounded read model of one resolved scope.
 *
 * Every read below runs inside ONE transaction, so the revision, the totals and the display
 * rows all describe the same committed state.
 *
 * @param {object} ledgerDb an open READONLY handle on usage.db
 * @param {{provider_sessions?: Array<{session_id: string}>, native_sources?: Array<object>,
 *          scope_truncated?: boolean, truncation_reasons?: string[]}} scope
 * @param {{parserVersion?: number}} [options]
 */
function readLedgerSession(ledgerDb, scope, options = {}) {
  const suppliedParserVersion = Math.trunc(Number(options?.parserVersion));
  const parserVersion = Number.isFinite(suppliedParserVersion) && suppliedParserVersion > 0
    ? suppliedParserVersion
    : CURRENT_PARSER_VERSION;
  const ids = [...new Set((scope?.provider_sessions || []).map((row) => row?.session_id).filter(Boolean))];
  const params = { ids: ptableColumns.jsonIds(ids) };
  const available = availabilityOf(ledgerDb);

  return ptableColumns.readTransaction(ledgerDb, () => {
    // The scope's file COUNTERS come from one exact aggregate; the coverage DETAIL page is capped
    // (one probe row past the cap) so a session with thousands of native files reports truthful
    // totals plus `sources_truncated` instead of an unbounded list. `count(*)` is 0 on an empty
    // scope but every `sum()` is NULL there, so the counters are normalized once: a "no files"
    // scope reports zeros, never nulls.
    const counterRow = available.files
      ? ledgerDb.prepare(`
          SELECT count(*) AS files_total,
                 sum(CASE WHEN status = 'current' THEN 1 ELSE 0 END) AS files_current,
                 sum(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS files_error,
                 sum(COALESCE(size_seen, 0)) AS bytes_total,
                 sum(COALESCE(read_offset, 0)) AS bytes_read,
                 sum(COALESCE(skipped_lines, 0)) AS skipped_lines,
                 max(updated_at) AS last_observed_ms
            FROM usage_files
           WHERE session_id IN (SELECT value FROM json_each(@ids))`).get(params)
      : null;
    const counters = {
      files_total: Number(counterRow?.files_total) || 0,
      files_current: Number(counterRow?.files_current) || 0,
      files_error: Number(counterRow?.files_error) || 0,
      bytes_total: Number(counterRow?.bytes_total) || 0,
      bytes_read: Number(counterRow?.bytes_read) || 0,
      skipped_lines: Number(counterRow?.skipped_lines) || 0,
      last_observed_ms: Number(counterRow?.last_observed_ms) || 0,
    };
    const fileRows = available.files
      ? ledgerDb.prepare(`SELECT ${S.USAGE_FILE_COLUMNS} FROM usage_files
                           WHERE session_id IN (SELECT value FROM json_each(@ids))
                           ORDER BY source_path, agent_id
                           LIMIT ${COVERAGE_FILES_LIMIT + 1}`).all(params)
      : [];
    const filesTruncated = fileRows.length > COVERAGE_FILES_LIMIT;
    const files = filesTruncated ? fileRows.slice(0, COVERAGE_FILES_LIMIT) : fileRows;

    // One row past the cap is the truncation probe: the flag is honest, the payload bounded.
    const rollupRows = available.rollup
      ? ledgerDb.prepare(`SELECT * FROM usage_rollup
                           WHERE session_id IN (SELECT value FROM json_each(@ids))
                           ORDER BY last_ts DESC
                           LIMIT ${ROLLUP_LIMIT + 1}`).all(params)
      : [];
    const rollupTruncated = rollupRows.length > ROLLUP_LIMIT;
    if (rollupTruncated) rollupRows.length = ROLLUP_LIMIT;

    // The prompt row carries its SOURCE identity (digest), its kind (a /clear or /compact
    // boundary is not a human task) and its text. A pre-v3 ledger has no such columns, which reads
    // as explicit unavailable metadata rather than a throw.
    //
    // The TEXT itself is not part of this page: `text` is bounded to at most 64 KiB per prompt,
    // so 2,000 prompts is up to 128 MiB -- far past the op's 8 MiB output bound. Only each
    // prompt's stored SIZE and CHARACTER count are read here (both computed in SQL, nothing
    // materialized); the bounded overview prefix is fetched below and the rest stays available to a
    // detail read.
    const promptColumns = ['session_id', 'prompt_id', 'ts', 'preview', ...(available.prompt_metadata ? ['provider_message_digest', 'kind', 'text_truncated'] : [])];
    if (available.source_event_digest) promptColumns.push('source_event_digest');
    if (available.prompt_content_fingerprint) promptColumns.push('content_fingerprint');
    if (available.prompt_native_turn_id) promptColumns.push('native_turn_id');
    if (available.prompt_source_file) promptColumns.push('source_file_id');
    const promptSizeColumns = available.prompt_metadata
      ? ", CASE WHEN text IS NULL THEN 0 ELSE length(CAST(text AS BLOB)) END AS text_bytes, CASE WHEN text IS NULL THEN 0 ELSE length(text) END AS text_chars"
      : ', 0 AS text_bytes, 0 AS text_chars';
    const promptRows = available.prompts
      ? ledgerDb.prepare(`SELECT ${promptColumns.join(', ')}${promptSizeColumns} FROM usage_prompts
                           WHERE session_id IN (SELECT value FROM json_each(@ids))
                           ORDER BY ts DESC, prompt_id DESC
                           LIMIT ${PROMPT_LIMIT + 1}`).all(params)
      : [];
    const promptsTruncated = promptRows.length > PROMPT_LIMIT;
    if (promptsTruncated) promptRows.length = PROMPT_LIMIT;

    // The bounded OVERVIEW text: a short prefix per prompt, fetched in batches and charged against
    // ONE page budget. Once the budget is spent the remaining prompts keep their metadata and report
    // `text: null` with `text_available`/`detail_available` true and `overview_text_truncated`
    // true -- the full stored text is a detail read, never this page.
    const overviewTextFor = new Map();
    let overviewTextBytes = 0;
    let overviewTextOmitted = 0;
    if (available.prompt_metadata) {
      const pending = promptRows
        .filter((row) => Number(row.text_bytes) > 0)
        .map((row) => [row.session_id, row.prompt_id]);
      const textStmt = ledgerDb.prepare(`
        WITH selected(session_id, prompt_id) AS (
          SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(@keys)
        )
        SELECT p.session_id AS session_id, p.prompt_id AS prompt_id,
               substr(p.text, 1, @chars) AS text
          FROM usage_prompts p
          JOIN selected k ON k.session_id = p.session_id AND k.prompt_id = p.prompt_id`);
      for (let index = 0; index < pending.length; index += PROMPT_TEXT_BATCH) {
        if (overviewTextBytes >= S.PROMPT_OVERVIEW_TEXT_BYTES) {
          // Every prompt from here on is omitted (the ones this batch already dropped were counted
          // above, so this ADDS to that count rather than replacing it).
          overviewTextOmitted += pending.length - index;
          break;
        }
        const batch = pending.slice(index, index + PROMPT_TEXT_BATCH);
        for (const row of textStmt.all({ keys: ptableColumns.jsonIds(batch), chars: PROMPT_OVERVIEW_TEXT_CHARS })) {
          const text = row.text == null ? '' : String(row.text);
          const bytes = Buffer.byteLength(text, 'utf8');
          // Charged PER ROW against the page budget, so the whole page's text is bounded by the
          // budget exactly -- not by the budget plus one batch of overshoot.
          if (overviewTextBytes + bytes > S.PROMPT_OVERVIEW_TEXT_BYTES) {
            overviewTextOmitted += 1;
            continue;
          }
          overviewTextFor.set(`${row.session_id}\u0000${row.prompt_id}`, text);
          overviewTextBytes += bytes;
        }
      }
    }

    // Every exact source UUID alias of the SELECTED prompts: one logical prompt can appear as
    // several source records sharing a preferred prompt id, and a single digest column can only keep
    // one of them. The join is restricted to the page's own (session_id, prompt_id) keys BEFORE the
    // window, and DISTINCT collapses a digest that several source files copied, so a re-delivered
    // UUID neither consumes the per-prompt budget nor truncates the list falsely. The page rows are
    // capped as well, so an old prompt's aliases can never be materialized here.
    const aliasesByPrompt = new Map();
    const aliasesTruncatedFor = new Set();
    let aliasRowsKept = 0;
    let aliasRowsTruncated = false;
    if (available.prompt_aliases) {
      const aliasRows = promptRows.length > 0 ? ledgerDb.prepare(`
        WITH selected(session_id, prompt_id) AS (
          SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(@keys)
        ),
        exact_aliases AS (
          SELECT DISTINCT a.session_id AS session_id, a.prompt_id AS prompt_id,
                          a.provider_message_digest AS provider_message_digest
            FROM usage_prompt_aliases a
            JOIN selected k ON k.session_id = a.session_id AND k.prompt_id = a.prompt_id
        )
        SELECT session_id, prompt_id, provider_message_digest, rn FROM (
          SELECT session_id, prompt_id, provider_message_digest,
                 ROW_NUMBER() OVER (PARTITION BY session_id, prompt_id
                                    ORDER BY provider_message_digest) AS rn
            FROM exact_aliases
        ) WHERE rn <= ${ALIASES_PER_PROMPT_LIMIT + 1}
        ORDER BY session_id, prompt_id, rn
        LIMIT ${ALIAS_ROWS_LIMIT + 1}`).all({
        keys: ptableColumns.jsonIds(promptRows.map((row) => [row.session_id, row.prompt_id])),
      }) : [];
      if (aliasRows.length > ALIAS_ROWS_LIMIT) aliasRowsTruncated = true;
      for (const row of aliasRows.slice(0, ALIAS_ROWS_LIMIT)) {
        const key = `${row.session_id}\u0000${row.prompt_id}`;
        if (Number(row.rn) > ALIASES_PER_PROMPT_LIMIT) {
          // The DISTINCT set itself is longer than the per-prompt bound: real truncation.
          aliasesTruncatedFor.add(key);
          continue;
        }
        const entry = aliasesByPrompt.get(key) || [];
        entry.push(row.provider_message_digest);
        aliasesByPrompt.set(key, entry);
        aliasRowsKept += 1;
      }
    }

    let overviewTextTruncated = overviewTextOmitted > 0;
    const prompts = promptRows.map((row) => {
      const key = `${row.session_id}\u0000${row.prompt_id}`;
      const aliases = aliasesByPrompt.get(key) || [];
      const textBytes = Number(row.text_bytes) || 0;
      const textChars = Number(row.text_chars) || 0;
      const textAvailable = available.prompt_metadata && textBytes > 0;
      const fetched = overviewTextFor.has(key);
      const truncatedOverview = textAvailable
        && (textChars > PROMPT_OVERVIEW_TEXT_CHARS || !fetched);
      if (truncatedOverview) overviewTextTruncated = true;
      return {
        session_id: row.session_id,
        prompt_id: row.prompt_id,
        ts: row.ts,
        preview: row.preview == null ? null : row.preview,
        provider_message_digest: available.prompt_metadata ? (row.provider_message_digest ?? null) : null,
        source_event_digest: available.source_event_digest ? row.source_event_digest ?? null : null,
        content_fingerprint: available.prompt_content_fingerprint ? row.content_fingerprint ?? null : null,
        native_turn_id: available.prompt_native_turn_id ? row.native_turn_id ?? null : null,
        // `true` only when the column EXISTS and the row's value is NULL. Without the column
        // the read cannot prove the prompt is sourceless, so it reports `false` ("cannot prove") and
        // the prompt is never matched by time.
        source_less: available.prompt_source_file ? row.source_file_id == null : false,
        kind: available.prompt_metadata ? (row.kind ?? null) : null,
        text: fetched ? overviewTextFor.get(key) : null,
        text_truncated: available.prompt_metadata ? row.text_truncated === 1 || row.text_truncated === true : null,
        // An overview is not the stored text: these three say exactly what this page carries and
        // that a detail read can still serve the full stored value.
        text_available: textAvailable,
        text_bytes: textAvailable ? textBytes : 0,
        detail_available: textAvailable,
        overview_text_truncated: truncatedOverview,
        aliases,
        aliases_truncated: aliasesTruncatedFor.has(key),
      };
    });

    // spawn_prompt_id: a subagent's calls are attributed to the human prompt that spawned it
    // -- usage_agents.parent_tool_use_id -> usage_spawns.prompt_id. The list is capped (with
    // an exact total) so a session with a huge agent tree cannot push the page over the bound.
    const agentsTotalRow = available.agents
      ? ledgerDb.prepare('SELECT count(*) AS n FROM usage_agents WHERE session_id IN (SELECT value FROM json_each(@ids))').get(params)
      : null;
    const agentRows = available.agents
      ? ledgerDb.prepare(`
          SELECT g.session_id, g.agent_id, g.parent_agent_id, g.parent_tool_use_id, g.agent_type, substr(g.description, 1, 1024) AS description, length(g.description) > 1024 AS description_truncated,
                 s.prompt_id AS spawn_prompt_id
            FROM usage_agents g
            LEFT JOIN usage_spawns s ON s.session_id = g.session_id AND s.tool_use_id = g.parent_tool_use_id
           WHERE g.session_id IN (SELECT value FROM json_each(@ids))
           ORDER BY g.session_id, g.agent_id
           LIMIT ${AGENTS_LIMIT + 1}`).all(params)
      : [];
    const agentsTruncated = agentRows.length > AGENTS_LIMIT;
    const agents = agentsTruncated ? agentRows.slice(0, AGENTS_LIMIT) : agentRows;

    const reported = available.reported
      ? ledgerDb.prepare(`
          SELECT session_id, total_cost_usd, CASE WHEN length(model_usage_json) <= 65536 THEN model_usage_json ELSE NULL END AS model_usage_json, length(model_usage_json) > 65536 AS model_usage_truncated FROM usage_session_reported
           WHERE session_id IN (SELECT value FROM json_each(@ids))
           ORDER BY session_id`).all(params).map((row) => ({
        session_id: row.session_id,
        total_cost_usd: row.total_cost_usd == null ? null : row.total_cost_usd,
        model_usage: parseModelUsage(row.model_usage_json),
        model_usage_truncated: Boolean(row.model_usage_truncated),
      }))
      : [];

    // The most common non-null price version among the scope's calls: ONE GROUP BY, so the page
    // can name the tariff that priced this session without reading the calls themselves.
    const versionRow = available.calls
      ? ledgerDb.prepare(`
          SELECT price_version FROM usage_calls
           WHERE session_id IN (SELECT value FROM json_each(@ids)) AND price_version IS NOT NULL
           GROUP BY price_version
           ORDER BY count(*) DESC, price_version ASC
           LIMIT 1`).get(params)
      : null;

    const totals = available.calls ? readTotals(ledgerDb, params) : null;
    // The ledger's changed-fact counter: a read that sees revision N is reading the state that
    // produced N. Unavailable on a ledger written before usage_ledger_meta existed.
    const revisionRow = available.revision
      ? ledgerDb.prepare("SELECT value FROM usage_ledger_meta WHERE key = 'revision'").get()
      : null;
    const revision = revisionRow ? Number(revisionRow.value) || 0 : null;

    const page = {
      coverage: buildCoverage({ scope, files, counters, filesTruncated, parserVersion }),
      totals,
      revision,
      availability: { ...available },
      rollup: rollupRows,
      rollup_truncated: rollupTruncated,
      prompts,
      prompts_truncated: promptsTruncated,
      // Every bound this page applied is explicit, so a consumer can never read a capped page as
      // the whole truth.
      overview_text_truncated: overviewTextTruncated,
      overview_text_omitted: overviewTextOmitted,
      overview_text_bytes: overviewTextBytes,
      overview_text_bytes_limit: S.PROMPT_OVERVIEW_TEXT_BYTES,
      overview_text_chars_per_prompt: PROMPT_OVERVIEW_TEXT_CHARS,
      aliases_truncated: aliasesTruncatedFor.size > 0 || aliasRowsTruncated,
      alias_rows: aliasRowsKept,
      alias_rows_limit: ALIAS_ROWS_LIMIT,
      agents_total: Number(agentsTotalRow?.n) || 0,
      agents_truncated: agentsTruncated,
      agents_limit: AGENTS_LIMIT,
      agents,
      reported,
      price_version: versionRow?.price_version ?? null,
    };
    // Combined display/provenance budget leaves headroom for the bounded CORE scope and IPC
    // wrapper. Counts/totals remain exact; omitted details are explicitly named for consumers.
    page.payload_omitted = [];
    const withinBudget = () => Buffer.byteLength(JSON.stringify(page), 'utf8') <= 6 * 1024 * 1024;
    for (const field of ['reported', 'agents', 'rollup', 'prompts']) {
      if (withinBudget()) break;
      page.payload_omitted.push(field);
      page[field] = [];
      if (field !== 'reported') page[`${field}_truncated`] = true;
    }
    if (!withinBudget()) {
      for (const field of ['expected_sources', 'discovered_sources', 'missing_sources', 'stale_sources', 'unknown_sources']) {
        page.coverage[`${field}_shown`] = 0;
        page.coverage[field] = [];
        page.payload_omitted.push(`coverage.${field}`);
      }
      page.coverage.sources_truncated = true;
      page.coverage.complete = false;
    }
    return page;
  });
}

/**
 * One keyset page of raw calls, newest first (no duplicates, no gaps).
 *
 * @param {object} ledgerDb an open READONLY handle on usage.db
 * @param {string[]} sessionIds
 * @param {{beforeTs?: number|null, beforeKey?: string|null, limit?: number, fromTs?: number|null,
 *          toTs?: number|null, model?: string|null, leadOnly?: boolean}} [options]
 * @returns {{calls: object[], next: {before_ts: number, before_key: string}|null,
 *            identity_available: boolean}}
 */
function readLedgerCalls(ledgerDb, sessionIds, { beforeTs = null, beforeKey = null, limit = CALLS_DEFAULT_LIMIT, fromTs = null, toTs = null, model = null, leadOnly = false } = {}) {
  for (const value of [fromTs, toTs]) if (value != null && (!Number.isSafeInteger(Number(value)) || Number(value) < 0)) throw new TypeError('invalid call time filter');
  if (model != null && (typeof model !== 'string' || model.length > 160)) throw new TypeError('invalid model filter');
  const requested = Math.trunc(Number(limit));
  const effective = Number.isFinite(requested) && requested > 0
    ? Math.max(1, Math.min(CALLS_MAX_LIMIT, requested))
    : CALLS_DEFAULT_LIMIT;
  const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : [])
    .map((id) => (id == null ? null : String(id)))
    .filter(Boolean))];
  const identityAvailable = ptableColumns.hasAll(ptableColumns.tableColumns(ledgerDb, 'usage_calls'), S.CALL_IDENTITY_COLUMNS);
  if (ids.length === 0) return { calls: [], next: null, identity_available: identityAvailable };

  const ts = beforeTs !== null && Number.isFinite(Number(beforeTs)) ? Math.trunc(Number(beforeTs)) : null;
  const key = beforeKey == null ? null : String(beforeKey);
  // A cursor is only usable when BOTH halves are present: a partial (ts, call_key) bound
  // would silently skip or repeat rows.
  const useCursor = ts !== null && key !== null;
  const columns = `${S.CALL_COLUMNS}${identityAvailable ? `, ${S.CALL_IDENTITY_COLUMNS.join(', ')}` : ''}`;
  const rows = ledgerDb.prepare(`
    SELECT ${columns} FROM usage_calls
     WHERE session_id IN (SELECT value FROM json_each(@ids))
       ${useCursor ? 'AND (ts, call_key) < (@beforeTs, @beforeKey)' : ''}
       AND (@fromTs IS NULL OR ts >= @fromTs) AND (@toTs IS NULL OR ts < @toTs)
       AND (@model IS NULL OR model = @model)
       ${leadOnly === true ? "AND COALESCE(agent_id, '') = ''" : ''}
     ORDER BY ts DESC, call_key DESC
     LIMIT @probe`).all({
    ids: ptableColumns.jsonIds(ids),
    ...(useCursor ? { beforeTs: ts, beforeKey: key } : {}),
    probe: effective + 1,
    fromTs: fromTs == null ? null : Number(fromTs), toTs: toTs == null ? null : Number(toTs), model: model == null ? null : String(model),
  });

  const hasMore = rows.length > effective;
  const page = hasMore ? rows.slice(0, effective) : rows;
  // A ledger predating the v3 migration has no identity columns: the fields are reported as
  // explicitly unavailable (null) rather than omitted, so a consumer cannot read "absent" as
  // "this call had no request id".
  const calls = identityAvailable ? page : page.map((row) => ({
    ...row,
    request_id: null,
    identity_conflict: null,
  }));
  const last = calls[calls.length - 1];
  return {
    calls,
    next: hasMore && last ? { before_ts: last.ts, before_key: last.call_key } : null,
    identity_available: identityAvailable,
  };
}

function scopeFingerprint(scope) {
  const sorted = (rows) => rows.map((row) => JSON.stringify(row)).sort();
  const identity = {
    providers: sorted((scope.provider_sessions || []).map((row) => [row.session_id,row.provider,row.role,row.ctm_session_id])),
    workers: [...(scope.delegated_ctm_sessions || [])].sort(),
    // A worker's generation BOUNDARIES are part of the scope identity too -- a resume that
    // moved them changes which lead turn its calls belong to, even when the membership did not move.
    worker_generations: sorted((scope.workers || []).map((row) => [row.ctm_session_id, row.generation, row.generation_ends_ms])),
    native: sorted((scope.native_sources || []).map((row) => [row.session_id,row.provider,row.ctm_session_id])),
    missing: sorted((scope.missing_mappings || []).map((row) => [row.ctm_session_id,row.provider_session_id,row.role,row.reason])),
    truncated: scope.scope_truncated === true, reasons: [...(scope.truncation_reasons || [])].sort(),
  };
  return require('node:crypto').createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

// The writer queue contract caps the WHOLE snapshot at 2 MiB, not just its text.
// Preserve source provenance when eliding text; a partial membership snapshot never prunes.
function boundTaskSnapshot(snapshot) {
  const cap = 2 * 1024 * 1024;
  snapshot.source_fingerprint = snapshot.fingerprint;
  snapshot.persistence_partial = false;
  snapshot.omitted_turn_count = 0;
  snapshot.text_omitted_count = 0;
  let bytes = Buffer.byteLength(JSON.stringify(snapshot));
  for (const turn of snapshot.turns) {
    if (bytes <= cap) break;
    if (turn.text == null) continue;
    const previous = Buffer.byteLength(JSON.stringify(turn));
    turn.text = null; turn.text_omitted = true; turn.text_truncated = true;
    snapshot.text_omitted_count += 1;
    bytes += Buffer.byteLength(JSON.stringify(turn)) - previous;
  }
  if (snapshot.text_omitted_count > 0) snapshot.text_omitted = true;
  // Recheck exact envelope bytes after count/flag changes. Metadata alone may need a latest
  // suffix, which is explicit partial persistence and cannot erase archived override intent.
  bytes = Buffer.byteLength(JSON.stringify(snapshot));
  if (bytes > cap) {
    snapshot.complete = false; snapshot.truncated = true; snapshot.persistence_partial = true;
    snapshot.persistence_pending = true;
    const rows = snapshot.turns;
    let kept = []; let used = Buffer.byteLength(JSON.stringify({ ...snapshot, turns: [] }));
    for (let index = rows.length - 1; index >= 0; index--) {
      const size = Buffer.byteLength(JSON.stringify(rows[index])) + 1;
      if (used + size + 128 > cap) break;
      kept.push(rows[index]); used += size;
    }
    snapshot.turns = kept.reverse(); snapshot.omitted_turn_count = rows.length - kept.length;
  }
  if (snapshot.text_omitted_count > 0) snapshot.persistence_partial = true;
  return snapshot;
}

/**
 * Has the LEDGER caught up with
 * this session's LEAD source files?
 *
 * WHY IT EXISTS. A ledger reading is authoritative for AMOUNTS, not for RECENCY: `usage_calls.ts` is
 * only as new as the last ingest pass over the session's transcript, and an ingest lag (an adopted PTY
 * absent from the live roots, the rotating known-file sweep, the per-tick read budget) makes a live
 * turn read as idleness (a `/compact` injected at the end of a live turn while newer calls sat unread
 * in the transcript).
 *
 * The "behind" predicate is the INGEST predicate's own shape (lib/usage-ledger/live.js:268-272, whose
 * remainder `read_offset < size_seen` is the same file's lag reading at:289-291): the file's current
 * stat is compared with the watermark the ledger recorded when it last read it. The `usage_files` row
 * IS that watermark, so this is a comparison of one derived view against its source.
 *
 *   * `size_seen`  the file size at the last completed read;
 *   * `read_offset` how far the parser consumed (a file mid-read, or one that errored, leaves these
 *                   apart — `read_offset < size_seen` is an incomplete read);
 *   * `mtime_ms`   the file mtime at that read;
 *   * `status`     `current` only after a completed pass.
 *
 * Any stat error other than ENOENT answers behind=true — an unreadable file is
 * never read as a caught-up one. A MISSING file (ENOENT) is not behind: a deleted transcript cannot be
 * caught up, and its calls can never arrive.
 *
 * @param {object} ledgerDb an open READONLY handle on usage.db
 * @param {string[]} sessionIds the session's LEAD provider-session ids (the op's own `ids`)
 * @returns {{behind: boolean, lag_bytes: number, files: number}} `files` counts the lead `usage_files`
 *          rows examined; `lag_bytes` sums `max(0, stat.size - read_offset)` over them.
 */
function ledgerFreshness(ledgerDb, sessionIds) {
  const ids = Array.isArray(sessionIds) ? sessionIds.filter(Boolean) : [];
  const columns = ptableColumns.tableColumns(ledgerDb, 'usage_files');
  if (ids.length === 0 || !columns.has('source_path')) return { behind: false, lag_bytes: 0, files: 0 };
  // Per-column presence, never one all-or-nothing set: a ledger written before a column existed reads
  // it as NULL (0 / not-current) rather than throwing "no such column".
  const pick = (name) => (columns.has(name) ? name : 'NULL');
  const rows = ledgerDb.prepare(`
    SELECT source_path, ${pick('read_offset')} AS read_offset, ${pick('size_seen')} AS size_seen,
           ${pick('mtime_ms')} AS mtime_ms, ${pick('status')} AS status
      FROM usage_files
     WHERE session_id IN (SELECT value FROM json_each(@ids))
       ${columns.has('agent_id') ? "AND COALESCE(agent_id, '') = ''" : ''}`)
    .all({ ids: ptableColumns.jsonIds(ids) });
  let behind = false;
  let lagBytes = 0;
  for (const row of rows) {
    const sourcePath = row.source_path == null ? '' : String(row.source_path);
    if (!sourcePath) continue;
    let stat = null;
    try {
      stat = fs.statSync(sourcePath);
    } catch (error) {
      // ENOENT: the transcript is gone — it can never be further behind, and no call can arrive.
      if (!error || error.code !== 'ENOENT') behind = true; // Anything else fails closed
      continue;
    }
    const sizeSeen = Number(row.size_seen) || 0;
    const readOffset = Number(row.read_offset) || 0;
    const mtimeMs = Number(row.mtime_ms) || 0;
    const status = row.status == null ? '' : String(row.status);
    if (stat.size > sizeSeen
      || Math.round(stat.mtimeMs) !== mtimeMs
      || readOffset < sizeSeen
      || status !== 'current') behind = true;
    lagBytes += Math.max(0, stat.size - readOffset);
  }
  return { behind, lag_bytes: lagBytes, files: rows.length };
}

/**
 * The transport-free body of the three usage-ledger read-pool operations
 * (`workers/read-pool-worker.js` keeps the case labels and one call each).
 *
 * The caller supplies the handles it already opened:
 *   * `coreDb`  -- the flip-aware routed READONLY core handle (scope, catalog, source hints);
 *   * `ledgerDb`-- the READONLY usage.db sibling handle, or null when the ledger file does not exist
 *                  yet (a normal cold state: `readUsageLedgerSources` reads the CATALOG only and
 *                  works with no ledger at all, while the two ledger operations answer
 *                  `{available: false, reason: 'ledger_missing'}` exactly as before).
 *
 * @param {'readUsageLedgerSession'|'readUsageLedgerCalls'|'readUsageLedgerSources'} op
 * @param {object} payload the pool payload (`ctmSessionId`, `after`, `limit`, cursor halves)
 * @param {{coreDb: object, ledgerDb: object|null}} handles
 */
function runLedgerReadOperation(op, payload = {}, { coreDb, ledgerDb = null, legacyDb = null } = {}) {
  if (op === 'readUsageLedgerSources') {
    return ptableColumns.readSourceCatalog(coreDb, { after: payload.after, limit: payload.limit });
  }
  if (!ledgerDb) return { available: false, reason: 'ledger_missing' };
  if (op === 'readUsageLedgerPrompt') {
    return ptableColumns.readTransaction(coreDb, () => ptableColumns.readTransaction(ledgerDb, () => ({
      available: true,
      ...require('../../detail-read').readPromptDetail(coreDb, ledgerDb, payload.ctmSessionId,
        ptableColumns.resolveScope(coreDb, payload.ctmSessionId), payload),
    })));
  }
  if (op === 'readUsageLedgerSession') {
    return ptableColumns.readTransaction(coreDb, () => ptableColumns.readTransaction(ledgerDb, () => {
    const scope = ptableColumns.resolveScope(coreDb, payload.ctmSessionId);
    const ledger = readLedgerSession(ledgerDb, scope);
    const { readTaskProjection } = require('../../task-read');
    const tasks = readTaskProjection(coreDb, ledgerDb, payload.ctmSessionId, scope, ledger, { grouping: payload.grouping, legacyDb });
    boundTaskSnapshot(tasks.task_snapshot);
    if (tasks.task_snapshot.persistence_partial) tasks.task_projection.persistence_pending = true;
    const result = {
      available: true,
      scope,
      scope_fingerprint: scopeFingerprint(scope),
      ...ledger,
      ...tasks,
      // `source_hints` is INTERNAL IPC (the runtime feeds it to the writer as a bounded work
      // queue) and `last_context` is the core db's newest timestamped self-root token snapshot --
      // an observation, never a sum of processed usage, and null when no root reported one.
      last_context: scope.last_context ?? null,
      source_hints: ptableColumns.sourceHints(scope),
    };
    // Budget the combined IPC object, including INTERNAL snapshot text. Keep Tasks and exact
    // totals even when display/provenance details must be omitted.
    const fits = () => Buffer.byteLength(JSON.stringify(result), 'utf8') <= 7 * 1024 * 1024;
    for (const field of ['reported', 'agents', 'rollup', 'prompts']) {
      if (fits()) break;
      result[field] = [];
      result.payload_omitted.push(field);
      if (field !== 'reported') result[`${field}_truncated`] = true;
    }
    if (!fits()) {
      for (const turn of result.task_snapshot.turns) { turn.text = null; turn.text_truncated = true; turn.text_omitted = true; }
      result.task_snapshot.text_omitted = true;
      result.payload_omitted.push('task_snapshot.text');
    }
    if (!fits()) {
      for (const field of ['expected_sources', 'discovered_sources', 'missing_sources', 'stale_sources', 'unknown_sources']) {
        result.coverage[field] = []; result.coverage[`${field}_shown`] = 0;
        result.payload_omitted.push(`coverage.${field}`);
      }
      result.coverage.sources_truncated = true; result.coverage.complete = false;
    }
    if (!fits()) {
      for (const row of [...result.task_projection.turns, ...result.task_projection.tasks, ...result.task_projection.unlinked]) {
        row.models = []; row.models_omitted = true;
      }
      result.payload_omitted.push('task_projection.models');
    }
    return result;
    }));
  }
  if (op === 'readUsageLedgerCalls') {
    return ptableColumns.readTransaction(coreDb, () => ptableColumns.readTransaction(ledgerDb, () => {
      const scope = ptableColumns.resolveScope(coreDb, payload.ctmSessionId);
      const scopeHash = scopeFingerprint(scope);
      if (payload.expectedScopeFingerprint != null && payload.expectedScopeFingerprint !== scopeHash) throw Object.assign(new Error('scope changed'), { code: 'USAGE_REPORT_CONFLICT', status: 409 });
      const revisionRow = ptableColumns.tableColumns(ledgerDb, 'usage_ledger_meta').has('value')
        ? ledgerDb.prepare("SELECT value FROM usage_ledger_meta WHERE key='revision'").get() : null;
      const revision = revisionRow ? Number(revisionRow.value) || 0 : null;
      if (payload.expectedRevision != null && payload.expectedRevision !== revision) {
        throw Object.assign(new Error('ledger revision changed'), { code: 'USAGE_REPORT_CONFLICT', status: 409 });
      }
      // An OPTIONAL role filter, so a caller asking "how big is the LEAD's
      // context?" reads only the CTM session's OWN provider sessions — a delegated worker's bigger
      // context can no longer be mistaken for the lane's. Absent (cost views, exports): every role,
      // exactly today's ids.
      const roles = Array.isArray(payload.scopeRoles) ? payload.scopeRoles : null;
      const ids = (roles ? scope.provider_sessions.filter((row) => roles.includes(row.role)) : scope.provider_sessions)
        .map((row) => row.session_id);
      const page = { available: true, revision, scope_fingerprint: scopeHash,
        ...readLedgerCalls(ledgerDb, ids, { beforeTs: payload.beforeTs, beforeKey: payload.beforeKey, limit: payload.limit, fromTs: payload.fromTs, toTs: payload.toTs, model: payload.model, leadOnly: payload.leadOnly === true }),
      };
      // An OPTIONAL freshness verdict, added only when the caller asks for it, so every
      // existing caller's page stays byte-identical. `behind` says the ledger has not consumed the
      // session's lead transcript; `lag_bytes` is the unread tail it would still have to parse.
      if (payload.withFreshness === true) page.freshness = ledgerFreshness(ledgerDb, ids);
      return page;
    }));
  }

  const error = new Error(`Unsupported usage-ledger read operation: ${String(op || '')}`);
  error.code = 'CTM_USAGE_LEDGER_UNKNOWN_OP';
  throw error;
}
exports.parseModelUsage = parseModelUsage;
exports.availabilityOf = availabilityOf;
exports.buildCoverage = buildCoverage;
exports.readTotals = readTotals;
exports.readLedgerSession = readLedgerSession;
exports.readLedgerCalls = readLedgerCalls;
exports.scopeFingerprint = scopeFingerprint;
exports.boundTaskSnapshot = boundTaskSnapshot;
exports.runLedgerReadOperation = runLedgerReadOperation;
exports.CURRENT_PARSER_VERSION = CURRENT_PARSER_VERSION;
