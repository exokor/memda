'use strict';

// The `memda_writing_rule` handler — state, list and remove ONE rule about how the owner writes.
//
// WHY THIS IS ITS OWN MODULE. memory/writing-pack.js is at its 1500-line file-size cap, so the
// handler lives here exactly as earlier work moved `memda_writing_check` into memory/writing-check-run.js.
// The two modules are NOT a require cycle: writing-pack.js requires this one (lazily, in its dispatch
// switch) and nothing here requires ./writing-pack back — the proof it needs is the SAME strict source
// resolver (brain/agent-memory-evidence), not a second copy of the pack's helpers.
//
// THE CALLER'S IDENTITY IS NEVER AN ARGUMENT. The session id comes from the proxy-injected
// `parent_agent_session_id` / the transport context through lib/agent-memory-tools#callerSessionId —
// the same seam memory/writing-check-run.js and lib/agent-memory-tools.js use. `args.session_id` is
// ignored: an explicit alternate session is a claim, not an identity.
//
// A RULE IS PROOF-SHAPED, NOT PARSED. `set` looks for the owner's own words in THAT session's
// retained HUMAN user prompts; the note is built from the prompt's own bytes (body = the containing
// paragraph, summary = the quoted text exactly as it appears) and handed to the store
// (brain/agent-memory-writing.js#writeStated), whose door re-proves custody, binds the reference to
// this caller's session and runs the word-for-word fidelity check. Nothing is stored on the tool's
// say-so. When the words are not (yet) in a retained prompt the request is kept as a PENDING item in
// the brain's host-local key-value store — the prompt store that proves a rule does not replicate
// either — and promoted later by `promotePending` once the prompt is retained.
//
// THE PENDING LIST IS WRITTEN THROUGH THE SAME WRITE OWNER AS THE RULES. A `writing` note
// rides `brainWrite('commitAgentMemory', …)`; the kv entry therefore rides `brainWrite('setKv', …)`
// (`writePending`), the pattern `memory/writing-pairs.js:920` and `memory/writing-rules.js:141` use
// for their own kv documents. It matters here: this handler runs inside the MCP server process, whose
// brain handle is read-only on the standalone path (`bin/memda-mcp-stdio/parts/01-daemon-breaker.js:520`
// opens it with `initReadonlyDb`), so a direct `brain.setKv` would be written to nothing while
// `brainWrite` routes the write to whichever process owns the brain — the MCP server itself already
// writes that way (`packages/agent/mcp-server/parts/02-build-degraded.js:583`). Reads stay local
// (`brain.getKv`), exactly as those two modules do.
//
// A PENDING ITEM CANNOT BLOCK THE TOOL FOR GOOD. Ingestion is a separate daemon job, so a
// just-stated rule normally answers `pending_proof` and is promoted by a later call; but an item that
// can NEVER be proved — the agent paraphrased — must not sit at the head of a full list forever, and a
// full list must not refuse a new rule. So: `promotePending` DROPS an item whose session has since
// retained a human prompt NEWER than the item (`hasNewerPrompt`: the projection names a prompt's own
// time in `created_at_ms`, and the subscriber ingests a session's rows in order, oldest first), and
// `addPending` EVICTS the oldest item — reporting it as `evicted` — instead of refusing the 51st.

const brain = require('../brain');
const { hashSourceContent } = require('../brain/agent-memory-evidence');
const {
  createWritingNotes, normaliseStatement, sha12, writingRulesEnabled, normalizeAvoid, SURFACES,
} = require('../brain/agent-memory-writing');
const { callerSessionId } = require('../lib/agent-memory-tools');
const { projectOwnerAnswerText, ownerTextIncludes } = require('@memda/shared/owner-answer-text');
const { brainWrite } = require('../loops/brain-write');
const errorSink = require('../lib/error-sink');
// The SESSION-scoped owner-prompt lookup and the proof boundary are the ONE
// definition in `memory/owner-rows.js`; this module no longer restates the projection query.
const {
  ownerEvidenceResolver, normalizeEvidenceRef, provedOwnerSource, findSessionProjectionEvidence,
} = require('./owner-rows');

// The three actions and the owner's own word bounds (8..200 characters — the same 8 that
// EVIDENCE_MIN_CHARS and the summary cap MAX_SUMMARY both carry). The surfaces are NOT restated here:
// this module imports the ONE list from the brain module, which is `lib/exemplar-text.js`'s
// `PAIR_SURFACES`, so the vocabulary has exactly one definition.
const ACTIONS = Object.freeze(['set', 'list', 'remove']);
const SURFACE_ALL = 'all';
const MIN_TEXT_CHARS = 8;
const MAX_TEXT_CHARS = 200;

// The host-local pending store. ONE key holds the whole bounded list, so a promotion pass
// reads and writes it once; a full store evicts its oldest item and reports the id, so it
// never refuses a new rule and nothing is ever dropped silently.
const PENDING_KEY = 'writing-rules:pending';
const LAST_RUN_KEY = 'writing-rules:last_run';
const MAX_PENDING_ITEMS = 50;
const PENDING_ID_PREFIX = 'pending:';

// The store's "never silently resurrect" refusals (brain/agent-memory.js#_suppressionReason): a write
// the owner's own removal refuses for good is not retried forever — the pending item is dropped.
const FORGONE_REASONS = Object.freeze(['resurrection_not_supported', 'suppressed_source']);

function openDb() {
  try {
    return brain.ensureDb();
  } catch {
    // REPORT: no brain on this host -> the tool answers `brain_unavailable` rather than throwing.
    return null;
  }
}

function notesFacade() {
  return createWritingNotes({ brain, commit: (options) => brainWrite('commitAgentMemory', options) });
}

// The trusted write context. `allow_global` is true because a writing rule IS a global/owner row by
// construction, `repository_id` is null because a global rule has no repository reach to
// compare, and `writer` is left unset — only a `summarized` rule (the job, a later package) carries
// one. Every value here is derived from the proxy context, never from an argument.
function writeContext(sessionId) {
  return {
    session_id: sessionId,
    repository_id: null,
    memory_repository_id: null,
    allow_global: true,
    native_memory: null,
  };
}

function resolveSurface(value) {
  if (value === undefined || value === null || value === '') return SURFACE_ALL;
  const surface = String(value).trim().toLowerCase();
  if (surface === SURFACE_ALL) return SURFACE_ALL;
  return SURFACES.includes(surface) ? surface : null;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The whitespace-normalised text as a literal-matcher: the owner's words may have been re-wrapped by
// the client, so any whitespace run in the prompt matches the single space the rule carries.
function textPattern(normalised) {
  return new RegExp(normalised.split(' ').map(escapeRegExp).join('\\s+'));
}

// A paragraph break as the shared contract defines it: a BLANK LINE (two newlines with only
// horizontal whitespace between/after them), never a single newline — a wrapped line is still inside
// its paragraph.
const PARAGRAPH_BREAK_SOURCE = '\\n[\\t \\r]*\\n[\\t \\r]*';

// The paragraph of `section` that contains [start,end): everything after the last blank line before
// the match and before the first blank line at or after it, outer-trimmed — byte for byte what the
// shared contract calls a complete paragraph, so the store's fidelity check accepts it. A match that
// itself spans a blank line keeps the whole span (a break inside [start,end) belongs to no paragraph
// edge).
function paragraphAround(section, start, end) {
  const breaks = new RegExp(PARAGRAPH_BREAK_SOURCE, 'g');
  let paraStart = 0;
  let paraEnd = section.length;
  let brk = breaks.exec(section);
  while (brk !== null) {
    if (brk.index + brk[0].length <= start) paraStart = brk.index + brk[0].length;
    else if (brk.index >= end) { paraEnd = brk.index; break; }
    brk = breaks.exec(section);
  }
  return section.slice(paraStart, paraEnd).trim();
}

// The first paragraph of any projected section that carries the owner's words: `summary` is the text
// EXACTLY as it appears (the match), `body` the whole containing paragraph.
function locateQuotedParagraph(sections, pattern) {
  for (const section of sections) {
    const match = pattern.exec(section);
    if (!match) continue;
    const body = paragraphAround(section, match.index, match.index + match[0].length);
    if (body && body.includes(match[0])) return { summary: match[0], body };
  }
  return null;
}

// The caller's own retained HUMAN prompt that carries `text`, proved by the strict resolver (visible
// user_prompt, stored provenance `human`, validated retained owner custody). Discovery runs through
// the ONE shared lookup (`memory/owner-rows.js#findSessionProjectionEvidence`, which probes this
// session's own projection rows and hands each candidate to the resolver); the resolver is still what
// decides whether the row is the OWNER's — a label alone never proves. Returns
// `{ ref, revision, summary, body }` or null.
function findProvedPrompt(text, sessionId, db) {
  return proveQuote({ quote: text, session: sessionId, db });
}

/**
 * Prove `quote` as the owner's own words and LOCATE them, through the shared lookup
 * and the strict resolver — the one discovery path, never a second copy of the projection query.
 *
 * Two discovery roots, tried in order, so both callers are served by one function: the row's own
 * STORED reference (`ref`, normalized by `owner-rows` into the bare id or legacy CTM session its
 * resolver contract expects — the migration pass's case) and, failing that, a SESSION-scoped retained
 * prompt (the tool's case). Returns `{ ref, revision, summary, body }` or null.
 */
function proveQuote({ quote, ref = null, session = null, db = null } = {}) {
  const normalised = normaliseStatement(quote);
  if (normalised.length < MIN_TEXT_CHARS) return null;
  const handle = db || openDb();
  if (!handle) return null;
  const resolver = ownerEvidenceResolver(handle);
  if (!resolver) return null;

  const stored = normalizeEvidenceRef(ref);
  let proved = stored.ref ? provedOwnerSource(resolver, stored.ref, normalised) : null;
  if (!proved) {
    const scope = stored.session || String(session || '').trim();
    if (scope) proved = findSessionProjectionEvidence(normalised, scope, handle, resolver);
  }
  if (!proved) return null;

  // Re-resolve the PROVED reference to its bytes: `summary` must be the text exactly as it appears
  // and `body` the whole containing paragraph, which is what the store's fidelity check compares.
  let source = null;
  try {
    source = resolver.resolveSource(proved.ref);
  } catch {
    // REPORT: a resolver failure is "not proved" — a rule is never stored on a failed resolution.
    return null;
  }
  if (!source) return null;
  const located = locateQuotedParagraph(projectOwnerAnswerText(source.content).sections, textPattern(normalised));
  if (!located || !ownerTextIncludes(source.content, located.body)) return null;
  return { ref: proved.ref, revision: hashSourceContent(source.content), ...located };
}

/**
 * The ONE way a STATED rule is written. `memda_writing_rule`'s
 * `set`, `promotePending` and `memda_writing_record {kind:'rule'}` all call it, so the same words
 * always produce the SAME note — the note's own derived key makes the second write a replay, never a
 * second row. The store's door re-proves custody and runs the word-for-word fidelity check.
 */
async function writeStatedNote({ summary, body, surface, ref, revision, sessionId, notes = null, avoid = null }) {
  const facade = notes || notesFacade();
  return facade.writeStated({
    summary,
    body,
    surface,
    avoid,
    evidence: [{ source_id: ref, revision, role: 'user', quote: body }],
    context: writeContext(sessionId),
  });
}

// Has this session RETAINED a human prompt newer than `atMs`? `created_at_ms` is the prompt's
// own time as CTM recorded it (`memory/conversation-projection-v2.js:29` declares the column, and the
// row keeps CTM's value — `conversation-projection-v2.js:284` inserts `created_at_ms` from the feed
// item). The subscriber ingests a session in CTM's own order — the feed resumes from `event_cursor`
// (`memory/conversation-subscriber.js:137-141`) and the bootstrap walk advances by `after_key`
// (`:177-181`), both monotonic — so if a NEWER prompt is already here, the prompt that was current when
// the item was made has been ingested too. Together with "the words are found in none of this session's
// prompts" (already proved by `findProvedPrompt` returning null) that makes the item unprovable.
function hasNewerPrompt(sessionId, atMs, db) {
  try {
    const row = db.prepare(
      'SELECT 1 FROM conversation_projection_v2'
      + " WHERE session_id = ? AND kind = 'user_prompt' AND visible = 1 AND provenance = 'human'"
      + ' AND created_at_ms > ? LIMIT 1',
    ).get(sessionId, atMs);
    return Boolean(row);
  } catch {
    // expected: a brain without the projection table proves nothing newer, so nothing is dropped
    return false;
  }
}

// ── the pending store ─────────────────────────────────────────────────────────────────────
function pendingId(surface, text) {
  return `${PENDING_ID_PREFIX}${sha12(`${surface}${text}`)}`;
}

function readPending(db) {
  let raw = null;
  try {
    raw = brain.getKv(PENDING_KEY);
  } catch {
    // expected: a read-only/broken kv read yields no pending items rather than throwing
    return [];
  }
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item === 'object') : [];
  } catch {
    // expected: a malformed pending blob is ignored (never echoed, never trusted as items)
    return [];
  }
}

// The ONE write owner (see the header). `brainWrite` calls the local handle when this process
// holds the brain read-write and routes the same call to the brain's owner process when it does not, so
// the pending list survives a read-only MCP-server handle. The read stays local (`brain.getKv`).
async function writePending(list) {
  try {
    await brainWrite('setKv', PENDING_KEY, JSON.stringify(list));
    return true;
  } catch (error) {
    // REPORT: the host-local pending store could not be written; the caller answers `brain_unavailable`
    errorSink.report('writing-rule', 'pending-store-write', error);
    return false;
  }
}

/**
 * Enqueue one pending request. A repeat of the same surface+text returns the SAME id. A full
 * list never refuses the new rule — the OLDEST item (insertion order, which is `at` order) is evicted
 * and its id comes back as `evicted`, so nothing is lost silently and the tool cannot be disabled.
 */
async function addPending({ surface, text, sessionId, avoid = null, db }) {
  const list = readPending(db);
  const id = pendingId(surface, text);
  if (list.some((item) => item.id === id)) return { ok: true, id, applies_to: surface };
  let evicted = null;
  if (list.length >= MAX_PENDING_ITEMS) {
    const oldest = list.shift();
    evicted = typeof oldest.id === 'string' ? oldest.id : null;
  }
  list.push({
    id, text, applies_to: surface, session_id: sessionId, avoid: avoid || null, at: new Date().toISOString(),
  });
  if (!(await writePending(list))) return { ok: false, code: 'brain_unavailable' };
  const result = { ok: true, id, applies_to: surface };
  if (evicted) result.evicted = evicted;
  return result;
}

function readLastRun() {
  let raw = null;
  try {
    raw = brain.getKv(LAST_RUN_KEY);
  } catch {
    // expected: a read-only/broken kv read leaves last_run null
    return null;
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    // expected: the job may write a plain stamp; it is returned as the stored string
    return raw;
  }
}

// ── the actions ──────────────────────────────────────────────────────────────────────────────────
async function setRule(args, context, db) {
  const text = normaliseStatement(args.text);
  if (text.length < MIN_TEXT_CHARS || text.length > MAX_TEXT_CHARS) return { ok: false, code: 'text_required' };
  const surface = resolveSurface(args.applies_to);
  if (surface === null) return { ok: false, code: 'invalid_applies_to' };
  // The phrases the owner never uses. Bounded here (one validator), kept only when the owner
  // actually wrote them (the store filters against the note's body), and carried through both the
  // pending store and the write so a promoted request keeps them.
  const avoid = normalizeAvoid(args.avoid);
  if (!avoid.ok) return { ok: false, code: 'invalid_avoid', detail: avoid.detail };
  const sessionId = callerSessionId(args, context);
  if (!sessionId) return { ok: false, code: 'caller_unresolved' };

  const found = findProvedPrompt(text, sessionId, db);
  if (!found) {
    const pending = await addPending({ surface, text, sessionId, avoid: avoid.value, db });
    if (!pending.ok) return pending;
    // The calling agent is told the rule is NOT stored yet, and why. `evicted` is
    // carried through when a full list had to make room.
    const result = {
      ok: true, id: pending.id, status: 'pending_proof', detail: 'not_in_retained_prompts', applies_to: surface,
    };
    if (pending.evicted) result.evicted = pending.evicted;
    return result;
  }
  const result = await writeStatedNote({ ...found, surface, sessionId, avoid: avoid.value });
  if (!result || result.ok !== true) return { ok: false, code: (result && result.reason) || 'brain_unavailable' };
  return {
    ok: true, id: result.id, status: 'live', applies_to: surface,
    ...(Number.isFinite(result.avoid_dropped) ? { avoid_dropped: result.avoid_dropped } : {}),
  };
}

/**
 * The stated-rule door of `memda_writing_record {kind:'rule'}`. It calls
 * the SAME builder `setRule` calls, over the SAME proof boundary, so the same words stated through
 * either door produce one note — never two rows and never a second way of writing a rule.
 *
 * The session is the record call's OWN `session_id` argument (that door has no proxy identity); a
 * rule whose words are not in that session's retained prompts is refused rather than stored, exactly
 * as the tool's `set` refuses it. The note store's write door is asynchronous, so this door's rule
 * branch is asynchronous too (the two older kinds, an accepted final and a revoke, are not).
 */
async function recordStatedRule({ text, surface = SURFACE_ALL, sessionId = '', avoid = null } = {}) {
  const normalised = normaliseStatement(text);
  if (normalised.length < MIN_TEXT_CHARS || normalised.length > MAX_TEXT_CHARS) return { ok: false, code: 'text_required' };
  const resolved = resolveSurface(surface);
  if (resolved === null) return { ok: false, code: 'invalid_applies_to' };
  // This door carries the owner's `avoid` phrases exactly like `memda_writing_rule {action:'set'}`.
  const bounded = normalizeAvoid(avoid);
  if (!bounded.ok) return { ok: false, code: 'invalid_avoid', detail: bounded.detail };
  const session = String(sessionId || '').trim();
  if (!session) return { ok: false, code: 'caller_unresolved' };
  const handle = openDb();
  if (!handle) return { ok: false, code: 'brain_unavailable' };
  const found = findProvedPrompt(normalised, session, handle);
  if (!found) return { ok: false, code: 'evidence_not_owner' };
  const result = await writeStatedNote({ ...found, surface: resolved, sessionId: session, avoid: bounded.value });
  if (!result || result.ok !== true) return { ok: false, code: (result && result.reason) || 'brain_unavailable' };
  return {
    ok: true,
    id: result.id,
    note_id: result.id,
    status: 'live',
    applies_to: resolved,
    ...(Number.isFinite(result.avoid_dropped) ? { avoid_dropped: result.avoid_dropped } : {}),
    ...(result.reused ? { duplicate: true } : {}),
  };
}

// `basis` as the TOOL reports it — the flat four-number view of the job's stored object
// (`{ kind, rows, from, to, computed_at }`), not the whole note-internal basis (`measures`/`support`/
// `merged_from` belong to the job, and the pack's own renderer, not to this list).
function basisView(basis) {
  if (!basis || typeof basis !== 'object') return null;
  const population = basis.population && typeof basis.population === 'object' ? basis.population : {};
  return {
    kind: typeof basis.kind === 'string' ? basis.kind : null,
    rows: Number.isFinite(population.rows) ? population.rows : null,
    from: typeof population.from === 'string' ? population.from : null,
    to: typeof population.to === 'string' ? population.to : null,
    computed_at: typeof basis.computed_at === 'string' ? basis.computed_at : null,
  };
}

// One stored rule -> the tool's list shape. `status` is the row's own status, mapped onto the three
// names the tool promises; a `summarized` row keeps its `how_to_apply`/`basis`.
function ruleView(note) {
  return {
    id: note.id,
    origin: note.origin,
    applies_to: note.surface || SURFACE_ALL,
    summary: note.summary,
    avoid: Array.isArray(note.avoid) ? note.avoid : [],
    how_to_apply: note.how_to_apply,
    basis: basisView(note.basis),
    status: note.status === 'active' ? 'live' : (note.status === 'disputed' ? 'not_shown' : note.status),
    revision: note.revision,
    updated_at: note.updated_at ?? null,
  };
}

function pendingView(item) {
  return {
    id: item.id,
    origin: 'stated',
    applies_to: item.applies_to || SURFACE_ALL,
    summary: typeof item.text === 'string' ? item.text : '',
    avoid: Array.isArray(item.avoid) ? item.avoid : [],
    how_to_apply: null,
    basis: null,
    status: 'pending_proof',
    revision: null,
    updated_at: typeof item.at === 'string' ? item.at : null,
  };
}

function surfaceMatches(value, filter) {
  if (filter === SURFACE_ALL) return true;
  return value === filter || value === SURFACE_ALL;
}

function listRules(args, db) {
  const filter = resolveSurface(args.applies_to);
  if (filter === null) return { ok: false, code: 'invalid_applies_to' };
  const listed = notesFacade().listWritingNotes({ surface: filter === SURFACE_ALL ? null : filter });
  const rules = (listed.notes || []).map(ruleView)
    .filter((rule) => surfaceMatches(rule.applies_to, filter));
  for (const item of readPending(db)) {
    if (!surfaceMatches(item.applies_to || SURFACE_ALL, filter)) continue;
    rules.push(pendingView(item));
  }
  return { ok: true, rules, last_run: readLastRun() };
}

async function removeRule(args, db) {
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (!id) return { ok: false, code: 'id_required' };
  if (id.startsWith(PENDING_ID_PREFIX)) {
    const list = readPending(db);
    const kept = list.filter((item) => item.id !== id);
    if (kept.length === list.length) return { ok: false, code: 'not_found' };
    if (!(await writePending(kept))) return { ok: false, code: 'brain_unavailable' };
    return { ok: true, id };
  }
  const result = await notesFacade().forgetWritingNote(id);
  if (result && result.ok === true) return { ok: true, id };
  return { ok: false, code: (result && result.reason) || 'not_found' };
}

/**
 * Retry every pending item against the session that stated it. A write that succeeds is
 * removed and counted (`promoted`); a write the store refuses FOR GOOD — the owner's own removal, the
 * store's suppression reason — is removed and counted (`dropped`), so it is never retried forever. So
 * is an item that has become UNPROVABLE: the session has since retained a human prompt
 * newer than the item, so the prompt that was current when the item was made is in — and the words
 * are in none of them. Anything else stays pending. The whole list is written back once, only when it
 * changed.
 *
 * @param {{db?: object|null}} [options]
 * @returns {Promise<{ok:boolean, code?:string, promoted:number, still_pending:number, dropped:number}>}
 */
async function promotePending({ db = null } = {}) {
  const handle = db || openDb();
  if (!handle) return { ok: false, code: 'brain_unavailable', promoted: 0, still_pending: 0, dropped: 0 };
  const list = readPending(handle);
  if (!list.length) return { ok: true, promoted: 0, still_pending: 0, dropped: 0 };
  const kept = [];
  let promoted = 0;
  let dropped = 0;
  for (const item of list) {
    const surface = resolveSurface(item.applies_to) || SURFACE_ALL;
    const sessionId = typeof item.session_id === 'string' ? item.session_id.trim() : '';
    const text = normaliseStatement(item.text);
    const found = sessionId && text ? findProvedPrompt(text, sessionId, handle) : null;
    if (!found) {
      // Only a usable request can become unprovable — a malformed item is kept, never guessed at.
      const atMs = Date.parse(typeof item.at === 'string' ? item.at : '');
      if (sessionId && text.length >= MIN_TEXT_CHARS && Number.isFinite(atMs) && hasNewerPrompt(sessionId, atMs, handle)) {
        dropped += 1;
        continue;
      }
      kept.push(item);
      continue;
    }
    const result = await writeStatedNote({ ...found, surface, sessionId, avoid: item.avoid || null }).catch((error) => {
      // HANDLE: a THROWING write is a failure to promote THIS one item, never a failure of the pass —
      // the item is kept (so the loop's `kept` still holds every unprocessed request, and the rewrite
      // below can never drop one) and the reason is reported.
      errorSink.report('writing-rule', 'promote-item', error);
      return null;
    });
    if (result && result.ok === true) {
      promoted += 1;
      continue;
    }
    if (result && FORGONE_REASONS.includes(result.reason)) {
      dropped += 1;
      continue;
    }
    kept.push(item);
  }
  if (promoted || dropped) await writePending(kept);
  return { ok: true, promoted, still_pending: kept.length, dropped };
}

/**
 * The `memda_writing_rule` tool. `args.action` picks the branch; the flag,
 * `invalid_action` and the brain check run for every call, and the pending pass runs first so a
 * rule whose prompt was retained since the last call is live by the time the caller reads the list.
 */
async function execute(args = {}, context = {}) {
  if (!writingRulesEnabled()) return { ok: false, code: 'writing_rules_off' };
  const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
  if (!ACTIONS.includes(action)) return { ok: false, code: 'invalid_action' };
  const db = openDb();
  if (!db) return { ok: false, code: 'brain_unavailable' };
  try {
    await promotePending({ db });
  } catch (error) {
    // REPORT: a promotion pass is opportunistic maintenance — it never fails the caller's own
    // action, and it is never silent. A throw here is not expected (every item-level failure is
    // handled inside the pass), so it goes to the one error sink the host logs.
    errorSink.report('writing-rule', 'promote-pending', error);
  }
  if (action === 'list') return listRules(args, db);
  if (action === 'remove') return removeRule(args, db);
  return setRule(args, context, db);
}

module.exports = {
  execute,
  promotePending,
  // The tool's `{action:'remove'}` path, exported so `memda_writing_record {kind:'revoke'}`
  // (memory/writing-pack.js#revokeVoice) retires a rule-note through the SAME code, one removal path.
  removeRule,
  // The TWO shared pieces of the stated-rule door — the proof/locate helper and the one
  // writer. `memda_writing_record {kind:'rule'}` (memory/writing-pack.js) and the daily job's
  // migration pass both call them, so a rule is written one way wherever it is stated.
  recordStatedRule,
  writeStatedNote,
  proveQuote,
  // Exported for the daily job (a later package) and for the focused tests: the pure helpers this
  // module owns, so nothing has to reach into a private copy of them.
  findProvedPrompt,
  // The surface check itself: the ONE gate a stated rule's `applies_to` passes.
  // Exported so the focused unit test can prove it accepts exactly SURFACES + `all` and nothing else.
  resolveSurface,
  PENDING_KEY,
  LAST_RUN_KEY,
  MAX_PENDING_ITEMS,
};
