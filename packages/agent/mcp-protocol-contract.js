'use strict';

const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26']);
const PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
const SERVER_INFO = Object.freeze({ name: 'memda', version: '0.1.0' });
const CAPABILITIES = Object.freeze({
  tools: Object.freeze({}),
  resources: Object.freeze({}),
  prompts: Object.freeze({}),
});

// ONE lead contract, written once here and rendered verbatim into all
// five surfaces -- the MCP `initialize` instructions, the managed `~/.claude/CLAUDE.md` block, the
// managed `~/.codex/AGENTS.md` block, and the two `/delegate` skill templates (which the
// `delegate-worker` VERSION bump ships). The five texts used to contradict each other; the golden
// test `packages/agent/tests/lead-contract.test.js` asserts byte equality with `LEAD_CONTRACT` and a
// deny-list of the removed sentences.
//
// `LEAD_CONTRACT` is plain text, no markdown headers, and N is the MEASURED break-even count from
// `packages/shared/lead-work-constants.json` (quoted from the committed constants file at build
// time, never a literal). One text serves both harnesses, so it renders the larger of the two
// measured counts -- neither harness is told to hand over sooner than its own measurement.
const LEAD_WORK_CONSTANTS = require('@memda/shared/lead-work-constants.json');
const LEAD_BREAK_EVEN_CALLS = Math.max(
  Number(LEAD_WORK_CONSTANTS.breakEvenCalls.claude),
  Number(LEAD_WORK_CONSTANTS.breakEvenCalls.codex),
);

/** The one lead contract (items 1-5, in order). */
const LEAD_CONTRACT = [
  'Lead contract (advice, not enforcement).',
  '1. Default: hand worker-class work -- edits, test runs, read sweeps, other shell sequences -- to a worker with `memda_delegate_implementation`. The lead diagnoses, writes the brief, reviews the diff, and owns the verdict.',
  `2. Small work is allowed: below about ${LEAD_BREAK_EVEN_CALLS} worker-class calls in one prompt, the lead may do it itself and says so in one line; at about ${LEAD_BREAK_EVEN_CALLS} it hands the rest over. An EM/lead may implement, but it is strongly discouraged.`,
  '3. Never poll your own long command (a gate, a tiered suite, a census): hand it to a worker, or run it with a declared deadline and wait on its notification.',
  "4. Never work inside a live worker's owned files.",
  '5. The lead commits (the pre-commit hook runs the fast checks) and lands with `memda_landing_submit`.',
].join('\n');

/** One-paragraph summary of items 1-5 (it must sit inside the first 512 characters). */
const LEAD_CONTRACT_SUMMARY = 'Lead contract: worker-class work (edits, tests, read sweeps, shell sequences) goes to a worker via `memda_delegate_implementation`; below about '
  + `${LEAD_BREAK_EVEN_CALLS} such calls in a prompt you may do small work yourself and say so; never poll your own long command; stay out of a live worker's files; commit and land.`;

// The ONE shared instruction string for the MCP `initialize` result. It lives in this light
// leaf (its only dependency is the committed constants file above) because BOTH control
// transports serve initialize from here -- the daemon via mcp-contract.handleControlMessage and
// the stdio proxy, whose _localControlResponseOne() calls handleProtocolMessage() first
// (packages/agent/bin/memda-mcp-stdio.js) -- and because lib/mcp-integration.js embeds this same
// constant in the managed agent instructions.
//
// The text now OPENS with `LEAD_CONTRACT_SUMMARY`, so the first 512 characters --
// all a Codex lead reads -- are the contract summary, then the full `LEAD_CONTRACT`; the routing
// sentences follow. That is asserted in tests-integration/mcp-contract.test.js. The guidance
// stays ADVICE: it never authorizes actions the user did not ask for, and Memda cannot intercept
// native spawn_agent calls made without it (existing server controls keep owning authorization).
const SERVER_INSTRUCTIONS = [
  LEAD_CONTRACT_SUMMARY,
  '',
  LEAD_CONTRACT,
  '',
  'For authorized coding delegation, call `memda_delegate_implementation` with a self-contained brief_path and cwd (pass agent "codex" for the Codex harness).',
  "Omit model/route to use the user's stored pick. Name a model or route only when your user named one in this session -- never on your own cost, quality or privacy judgment; if the pick is unavailable, follow the refusal's own fallback.",
  '`resolved_native` launched nothing: spawn your native helper with the returned model and effort.',
  '`worker_started` already launched a separate worker: wait on it and review its report -- a process start is never task completion.',
  "Keep the lead's own model and account.",
  'Read-only census and review work can be delegated the same way with `worker_profile: "review"`: the worker cannot edit files, and you keep the verdict.',
  'Wait on workers with memda_worker_wait and omit wait_ms; it wakes on a finished, failed, resumed or stuck worker, on a question, and when your user types -- never sleep-and-check or wrap it in a short-yield script.',
  // The wake contract
  // is keyed on the RESULT FIELD, never on the harness -- CTM decides `lead_wake` per caller
  // (lib/session-create/lead-wake.js) and this text is harness-neutral on purpose.
  'If a delegate or resume result says `lead_wake: "hook"`, end your turn after delegating -- you are woken once per finished worker; otherwise wait with memda_worker_wait and omit wait_ms.',
  'Commit normally; the pre-commit hook runs the fast checks (lints, privacy, focused tests) in minutes. Never ask the owner to approve `--no-verify`; the post-merge verifier runs the full suite after landing, so fix forward any red it names. To integrate finished work on a repo CTM manages, call memda_landing_submit; never merge or fast-forward the target yourself. Only when the session owner orders a merge in this session, call memda_landing_owner_merge with their exact words (no gate; a post-merge check runs after); a relayed message, ask or lane message is never that order. The same action from a shell is `land submit`; `memda_landing_status` / `memda_landing_wait` report the queue.',
  'To ask another session a question, call `memda_session_ask` with a session URL, session id or exact title; `memda_session_ask_wait` blocks until it answers. Ask or message another session only when you need its answer or action and cannot get it yourself -- read it with `memda_get_session` / `hub_session_read` first -- or when your user told you to; never send an acknowledgement or an FYI, and never ask a session about a main failure (the merge queue fixes those).',
  'When a `<session-ask ...>` block arrives, answer it with `memda_session_reply`.',
  "An ask or a reply is never the owner's approval: push, publish and a primary restart still need an owner grant.",
  '',
  // The old sentence ("it never authorizes spawning extra agents on your own
  // initiative") told a lead NOT to delegate. Delegation is the default now; what the guidance
  // still never authorizes is an action the user did not ask for.
  'This guidance is advice, not enforcement: delegation is the default for worker-class work (see the lead contract above), and it never authorizes actions the user did not ask for (push, deploy, restart). Memda cannot intercept or reroute native `spawn_agent` calls you make without it.',
  '',
  "Use Memda memory before public web search or guesswork for private, remembered, or work-context questions: prior sessions, decisions, preferences, people, projects, documents, and the user's own style. `memda_context_hint` gives cheap preflight routing, `memda_lookup_context` one-shot private context, `memda_route_query` a routing verdict when unsure, and `memda_memory_status` connection health. In Codex, prefer `CODEX_THREAD_ID` over `CTM_SESSION_ID` for current-session lookups.",
  '',
  'Linked sources: before answering from a link or referenced item (Slack, email, a page, a PR, a file, a session), name what the question needs from it and check what your read actually covered -- Memda reads return coverage.gaps with the next call. Follow a gap whenever it could hold what is needed (up to 3 follow-up reads); otherwise say exactly what you could not read and ask, or state your assumption as an assumption. Never present a guess about unread content as fact.',
  // What a source says and what a check found are
  // two separate facts. Appended after "Linked sources" -- past the pinned 512-character head, which
  // is the lead contract summary and never moves.
  'Checking a claim: what a source says and what your check found are two separate facts -- report both. A check ends as one of: confirmed by <source>, contradicted by <source>, not found in <where you looked>, or could not check (name the system that would hold it). A source-stated fact you could not confirm stays in, attributed to its source. Never turn "not found in <where>" or a source\'s silence into "no record", "none" or "unsourced". Dropping a source-stated fact from something the owner sends or signs is the owner\'s decision: ask first. memda_writing_check compares a draft with what this session read; act on its evidence findings before publishing.',
  // The GitHub family's standing advice. Appended at the END, so the
  // delegation contract in the first 512 characters is untouched, and it is STATIC text: no
  // account id, login, machine name, roster, credential or device code may ever be baked in here
  // (the per-session facts arrive as runtime context, and this file has no I/O).
  '',
  "GitHub: three read-only tools are registered through this same Memda MCP server -- `memda_github_accounts` (the accounts connected on THIS machine, their independent API/CLI/MCP facts, and which one this session selects), `memda_github_read` (one repository, file, issue, pull request or commit check-runs resource) and `memda_github_search` (repositories, issues, pull requests, code). The chat lane exposes the same three as `github_accounts` / `github_read` / `github_search`, backed by one implementation -- no second credential path exists.",
  "Which account is used: the native git/gh setup on the machine hosting Memda, plus the account the owner bound to this session (session binding, then project, then machine default, then a sole connected account). Passing `account_id` only narrows that choice to another ALREADY-CONNECTED account on the same machine: it is a selection, never an authorization, and an unknown, disabled or foreign-machine reference errors instead of falling back. These tools run on the machine hosting this Memda server and report it as the owner machine; a read never acts on another machine's account.",
  "If session context cannot be resolved -- CTM unreachable, an unreadable answer, an auth refusal, or a caller with no stored binding -- the call fails with a fixed `context_unavailable` or `account_required`. It never silently falls back to a machine, project or sole account. A failure never starts a login: reconnecting is an explicit owner action in Settings, and an inherited environment credential override is reported as such, never adopted as the managed identity. Accounts and bindings apply from the NEXT spawn or resume. Do not change MCP configuration, do not register another GitHub server, and never push on the owner's behalf as part of a read.",
  // One paragraph APPENDED after the routing prefix; the contract summary and the routing
  // sentences stay before it.
  // One clause added, "when the owner tells you how they write, record it with
  // memda_writing_rule". It is a second SENTENCE, not a semicolon continuation, on purpose: the
  // first sentence is pinned verbatim by tests-integration/owner-voice.test.js:1307 (a file
  // does not own), and any insertion before its final period would stop that pin matching.
  // One sentence added, the revision path ("When revising a draft the owner has seen,
  // change only what their feedback asks for, keep every other sentence and the order, and run
  // memda_writing_check with previous_draft and feedback."). It is a separate SENTENCE, not a
  // semicolon continuation, for the same reason as above: the first sentence stays
  // byte-identical so the pin in tests-integration/owner-voice.test.js:1321 keeps matching, and no
  // wording before its final period changes.
  // One sentence
  // added after the revision sentence, on the pack-failure path ("If memda_writing_pack fails,
  // retry it once after its retry hint; if it fails again, tell the owner the draft was written
  // without their voice pack before you show it."). A separate SENTENCE again: the pinned first and
  // revision sentences stay byte-identical, so no wording before their final periods changes.
  'Drafting a message or document the owner sends or signs as themselves: call memda_writing_pack, draft the content neutrally, then rewrite it by applying the neutral→original pairs it returns; run memda_writing_check after drafting and after every rewrite pass; never treat an earlier Drive document as the owner\'s voice unless the pack serves it. When revising a draft the owner has seen, change only what their feedback asks for, keep every other sentence and the order, and run memda_writing_check with previous_draft and feedback. If memda_writing_pack fails, retry it once after its retry hint; if it fails again, tell the owner the draft was written without their voice pack before you show it. When the owner tells you how they write, record it with memda_writing_rule. When the owner tells you which model fits which lane job, record it with memda_routing_rule.',
].join('\n');

// The block a
// lead harness receives ONLY while its `explore` rule cell is 'on' or 'probe' (lib/helper-rules/
// cell-state.js reads it). It is appended to
// SERVER_INSTRUCTIONS, never merged into it, so SERVER_INSTRUCTIONS stays the stable text every
// brain serves and the first 512 characters (the contract summary) never move.
//
// Like the routing guidance above, this is ADVICE: the lead keeps the verdict, a review worker
// cannot edit files, and nothing here authorizes delegation the user did not ask for.
const EXPLORE_GUIDANCE = [
  '## Lead: exploration hand-off',
  '- If the question you are answering will take more than two reads and is not the exact lines you are about to edit,',
  '  hand it off before the third read. Write the brief FIRST, then call',
  '  memda_delegate_implementation({ brief_path, cwd, agent, worker_profile: "review" }) with no model or route.',
  '  If the result is resolved_native, run your own read-only sub-agent with the same brief instead.',
  '  Brief (four fields, nothing else):',
  '    Question: <one sentence>',
  '    Known so far: <facts you already have, with file:line>',
  '    Start from: <paths you already know matter>            (optional)',
  '    Stop when: <the condition that answers the question>',
  '  Expected report (<= 600 words): a table of file:line + a <=5-line quote per row; INFERENCE marks; a "not found" row is valid.',
  // "read it yourself once" invited the lead to redo the worker's reads. A one-off
  // read is allowed only below the contract's N; otherwise resume the worker with what is missing.
  '- Check the report before using it: at least one file:line row and the Stop-when condition addressed. If not, or the',
  '  worker failed, resume the worker with what is missing; a one-off read is allowed only while this prompt is',
  "  still below the lead contract's N worker-class calls. Never hand the same question off twice.",
  "- Trust the report's file:line facts; re-read only the lines you will change.",
].join('\n');

// When the stdio proxy's initialize finds this session is a BOX session, the received
// instructions start with this one block, before SERVER_INSTRUCTIONS. Codex reads only the first ~512
// characters as server-wide guidance, so the block is capped (BOX_CONTEXT_MAX_CHARS) and the
// two names are truncated to 48 characters each; the routing facts come first, the shared guidance
// follows unchanged. The block names
// `hub_put_file` here, which costs 36 characters: the block drops " (hub or box)" and says "calling
// the hub unreachable", and the cap moved 512 -> 560 so the "hub link is down" sentence still fits.
// The tail gains the presence
// pointer ("Where the owner is: memda_owner_presence."), which pushes a block that also carries BOTH
// a reach-gap clause and the hub-down sentence past 560 -- measured 573 -- so the cap moves 560 -> 600
// and that worst case fits with 27 characters to spare. The cap is a delivery budget, not a claim
// about what the host reads: only the tail's last clause rides past the old 512-char window, and the
// clauses are RESERVED (the member list is what yields), so nothing above is ever truncated mid-word.
const BOX_CONTEXT_MAX_CHARS = 600;
const BOX_CONTEXT_NAME_MAX_CHARS = 48;
// One member name in the `machine=`
// list is clipped here, so a box with a very long display name can never spend the whole budget on it.
const BOX_CONTEXT_MEMBER_NAME_MAX_CHARS = 24;

// The box branch's fixed text around the member list and the reach-gap clause. The
// hub-down sentence is added ONLY while the link is known down (the link state is a fact, not a
// guess), and the member list is the part that yields when the fixed prose leaves it no room.
// The sentence no
// longer implies the hub is the only path -- a member is reached directly, and `peer_unreachable`
// (not `hub_unreachable`) is the code that says even that member's own lanes failed.
// The sentence
// is UNCHANGED, deliberately. It already says members go direct when the hub is down -- i.e. the hub is
// not the only path -- while the ORIGIN half of the reach rule ("reached at its own origin: LAN, url or
// relay; the hub is not required") is stated in the fixed head above, which every link state
// carries. Growing it by even the 17 characters of " No hub required." would spend the margin the
// reach-gap clause and a real pool's display names need inside BOX_CONTEXT_MAX_CHARS (see the measured
// budget note in buildBoxContextBlock), and the sentence's exact tail is pinned by two tests.
const BOX_DOWN_SENTENCE = ' Hub down; members still go direct (else peer_unreachable).';
// The MCP `initialize` instructions are sent ONCE per connection, so any machine state they carry is
// connect-time and cannot be live. CTM now delivers a per-prompt `Situation` notice through the hook
// notice array, so the header says plainly that its state is connect-time and
// points the agent at that notice. The clause is RESERVED like the other fixed prose (it is part of the
// `tail` / `hubTail` and the member list is measured against what is left), so the cap trims the member
// list -- never this clause. Appended to BOTH the box block and the hub-kind block, always; it costs the
// same bytes whether the hub is up or down, which is why it rides AFTER the (optional) down sentence.
//
// The first draft's ~102-char clause pushed the
// fixed prose of several blocks (20-char names; 48-char clipped names; a reach-gap clause beside the
// down sentence) past BOX_CONTEXT_MAX_CHARS, so the final `slice` clipped the clause itself.
// The clause needs to SURVIVE, so it is short, and `buildBoxContextBlock` additionally reserves the tail (see
// the head-name clipping there) so the clause is never the part the cap cuts.
const BOX_LIVE_STATE_CLAUSE = ' This is connect-time; live state: the "Situation" notice.';
// The clause naming the members `machine=` can pick, and the clause
// naming a member whose `reach` row has NO origin together with the pool's own literal fix.
const BOX_MEMBERS_CLAUSE_PREFIX = ' Members: ';
const BOX_MEMBERS_CLAUSE_SUFFIX = '.';
const BOX_GAP_CLAUSE_PREFIX = ' No origin for ';
const BOX_GAP_CLAUSE_SUFFIX = ' -- fix: ';
// A member whose reach row carries
// reason `relay_forbidden_by_policy` is NOT a gap needing an enroll fix — the company-laptop policy
// forbids relay software on it; it is reachable on its LAN and, off-LAN, through a LAN member. It gets
// its own clause instead of "No origin for ... -- fix: ...". The token is a PROTOCOL value (the same
// string CTM's `reachReport()` writes into `reach.members[].reason`), never a machine identity — the
// identity set stays owner configuration (CTM_RELAY_FORBIDDEN_INSTANCES).
//
// The exact notice sentence settled on, with the member name quoted and
// clipped exactly like the gap clause's (`'<name>' is reachable only on the LAN by policy (no relay on
// this machine)`), so the two clauses read the same way.
const BOX_POLICY_CLAUSE_SUFFIX = ' is reachable only on the LAN by policy (no relay on this machine)';
const BOX_POLICY_REASON = 'relay_forbidden_by_policy';

/** The ` (+N more)` tail for a list of `count` rows, or '' for one (or none). */
function _boxMoreSuffix(count) {
  return count > 1 ? ` (+${count - 1} more)` : '';
}

/**
 * One clause row's owner-facing name — the CTM's `ownerLabel` first, then the name
 * fields the row spells. Its `instanceId` is deliberately NOT read: the clause names a machine for the
 * owner, and an id belongs in machine-readable fields. This module cannot require the shared
 * policy (`mcp-contract.test` pins the exact set of files the loader may read), so the label arrives
 * on the row (`reachGaps` rows are already labelled by memory/hub-bridge-client.js).
 */
function _boxRowName(row) {
  const source = row && typeof row === 'object' ? row : {};
  return String(source.ownerLabel || source.name || source.displayName || '').trim();
}

/** Normalize clause rows to `{name, fix, policy}`; `policy` is true only for a policy reason row. */
function _boxClauseRows(value) {
  return (Array.isArray(value) ? value : [])
    .map((row) => ({
      name: _boxRowName(row)
        .slice(0, BOX_CONTEXT_MEMBER_NAME_MAX_CHARS),
      fix: String((row && row.fix) || '').trim(),
      // A row with no `reason` (an older CTM) is a plain gap, exactly as before.
      policy: String((row && row.reason) || '') === BOX_POLICY_REASON,
    }))
    .filter((row) => row.name);
}

/**
 * The clause naming members with no
 * origin. A REAL gap is named with the literal `fix` the status carries for it — byte-for-byte as
 * before (the first such member is named and the rest collapse to `(+N more)`, the name clipped to
 * BOX_CONTEXT_MEMBER_NAME_MAX_CHARS, a missing fix still names the member). A POLICY-FORBIDDEN member
 * is NOT a gap: it renders as its own short
 * ` '<name>' is reachable only on the LAN by policy (no relay on this machine)(+N more).` clause, with
 * no `-- fix:` tail, so no agent is told to enroll a machine the policy forbids relay software on. The
 * two sets are independent, so a mixed status renders both. An empty or absent list renders nothing.
 */
function boxReachGapClause(value) {
  const rows = _boxClauseRows(value);
  if (!rows.length) return '';
  const gaps = rows.filter((row) => !row.policy);
  const policy = rows.filter((row) => row.policy);
  let clause = '';
  if (gaps.length) {
    clause += gaps[0].fix
      ? `${BOX_GAP_CLAUSE_PREFIX}'${gaps[0].name}'${BOX_GAP_CLAUSE_SUFFIX}${gaps[0].fix}${_boxMoreSuffix(gaps.length)}.`
      : `${BOX_GAP_CLAUSE_PREFIX}'${gaps[0].name}'${_boxMoreSuffix(gaps.length)}.`;
  }
  if (policy.length) {
    clause += ` '${policy[0].name}'${BOX_POLICY_CLAUSE_SUFFIX}${_boxMoreSuffix(policy.length)}.`;
  }
  return clause;
}

/**
 * One member entry — a legacy string, or the
 * `{name, aliases, coordinator}` shape — normalized to that shape, the name clipped to
 * BOX_CONTEXT_MEMBER_NAME_MAX_CHARS.
 */
function _boxMemberEntry(entry) {
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    return {
      name: String(entry.name == null ? '' : entry.name).trim().slice(0, BOX_CONTEXT_MEMBER_NAME_MAX_CHARS),
      aliases: (Array.isArray(entry.aliases) ? entry.aliases : [])
        .map((alias) => String(alias == null ? '' : alias).trim().slice(0, BOX_CONTEXT_MEMBER_NAME_MAX_CHARS))
        .filter(Boolean),
      coordinator: entry.coordinator === true,
    };
  }
  return {
    name: String(entry == null ? '' : entry).trim().slice(0, BOX_CONTEXT_MEMBER_NAME_MAX_CHARS),
    aliases: [],
    coordinator: false,
  };
}

/**
 * Render one entry as `<name> (coordinator; aka a, b)`, `<name> (aka a, b)`,
 * `<name> (coordinator)` or `<name>`, at a decoration level so the two optional parts can be dropped
 * when the list must shrink (aliases first, the coordinator mark last).
 */
function _boxMemberLabel(entry, { aliases = true, coordinator = true } = {}) {
  if (!entry.name) return '';
  const aka = aliases && entry.aliases.length ? `aka ${entry.aliases.join(', ')}` : '';
  const mark = coordinator && entry.coordinator;
  if (mark && aka) return `${entry.name} (coordinator; ${aka})`;
  if (mark) return `${entry.name} (coordinator)`;
  if (aka) return `${entry.name} (${aka})`;
  return entry.name;
}

/**
 * Greedy join of `labels` into one comma list that still fits `budget` with the ", +N more"
 * tail of whatever remains reserved; `complete` is true when every label is shown. When not even ONE
 * label fits, the list degrades to the bare `+N more`, so the block still tells the agent that members
 * exist rather than reading as "there are none".
 */
function _boxLabelList(labels, budget) {
  if (!labels.length || budget <= 0) return { text: '', complete: false };
  let list = '';
  let accepted = 0;
  for (let index = 0; index < labels.length; index += 1) {
    const candidate = list ? `${list}, ${labels[index]}` : labels[index];
    const remaining = labels.length - index - 1;
    if (candidate.length + (remaining > 0 ? `, +${remaining} more`.length : 0) > budget) break;
    list = candidate;
    accepted = index + 1;
  }
  if (!accepted) {
    const more = `+${labels.length} more`;
    return more.length <= budget ? { text: more, complete: false } : { text: '', complete: false };
  }
  const remaining = labels.length - accepted;
  return remaining > 0 ? { text: `${list}, +${remaining} more`, complete: false } : { text: list, complete: true };
}

/**
 * The `machine=<name>` list. Entries may be legacy strings (rendered
 * exactly as before) or the `{name, aliases, coordinator}` objects. The richest rendering that
 * shows EVERY entry within `budget` wins; when the list must shrink, aliases drop before names and the
 * coordinator mark drops last, so a member's own name survives longest. Only a genuinely empty list (no
 * members / no room for even `+N more`) returns '', and the caller then omits the ` Members: …` clause.
 */
function boxMemberList(value, budget) {
  const entries = (Array.isArray(value) ? value : []).map(_boxMemberEntry).filter((entry) => entry.name);
  if (!entries.length || budget <= 0) return '';
  for (const level of [{}, { aliases: false }, { aliases: false, coordinator: false }]) {
    const { text, complete } = _boxLabelList(entries.map((entry) => _boxMemberLabel(entry, level)), budget);
    if (complete) return text;
  }
  return _boxLabelList(entries.map((entry) => _boxMemberLabel(entry, { aliases: false, coordinator: false })), budget).text;
}

// The clause naming the HUB
// machine's ACTIVE BLOCKING fact. It is built ONLY from the fact's own data -- the subject display,
// the state (upper-cased, exactly like every delivered state) and the window end when there is one --
// so this renderer names no scenario: any kind, aspect or state renders the same sentence shape, which
// is why an unknown fact renders a truthful generic line rather than nothing. The state word arrives as
// DATA (`owner says <STATE>`), never as a literal in this file. Absent, unusable or
// non-blocking input renders '' so the block stays byte-identical to its earlier text.
const BOX_HUB_FACT_PREFIX = " Hub '";
const BOX_HUB_FACT_MID = "': owner says ";
const BOX_HUB_FACT_UNTIL = ' until ';
function boxHubFactClause(fact) {
  if (!fact || typeof fact !== 'object' || Array.isArray(fact)) return '';
  const subject = fact.subject && typeof fact.subject === 'object' ? fact.subject : null;
  // The subject's display name only — its id is a machine-readable field, never prose.
  const display = String((subject && subject.display) || '')
    .trim().slice(0, BOX_CONTEXT_NAME_MAX_CHARS);
  const state = String(fact.state == null ? '' : fact.state).trim().toUpperCase();
  if (!display || !state) return '';
  const until = String(fact.expected_until == null ? '' : fact.expected_until).trim();
  return `${BOX_HUB_FACT_PREFIX}${display}${BOX_HUB_FACT_MID}${state}${until ? `${BOX_HUB_FACT_UNTIL}${until}` : ''}.`;
}

// A session on a HUB (a machine with no hub of its own that dials pool members) gets its own
// block naming the members `machine=` may pick; the hub text itself stays byte-for-byte as before.
// A hub's own block is already honest about reach -- that
// machine dials its members itself -- so only the BOX
// branch changes.
//
// The BOX branch gains the same
// sentence for the members it reaches THROUGH its connected hubs (`relayMembers`) -- the incident this
// fixes is a box agent that was never told `machine=<name>` reaches a sibling, improvised raw ssh, and
// reported the machine unreachable. With no members the clause is omitted and the rest is unchanged.
function buildBoxContextBlock(context = {}) {
  const { boxName = '', hubName = '', hubConnected, kind, selfName = '', members, relayMembers, reachGaps, hubFact } = context || {};
  if (kind === 'hub') {
    const self = String(selfName == null ? '' : selfName).slice(0, BOX_CONTEXT_NAME_MAX_CHARS);
    // The hub block renders each member the same way the box block does — legacy
    // strings byte-for-byte, or `{name, aliases, coordinator}` decorated — with the fixed prose reserved
    // and the member list (which can collapse to `+N more`) the part that yields inside the cap.
    const hubHead = `Machine context: this session runs on '${self}', which reaches these pool members: `;
    const hubTail = '. To run a command, read or list files, or copy a file on one of them, use hub_exec / hub_read_file / '
      + 'hub_list / hub_put_file with machine=<name> (the user grants access on first use). Never ssh to a pool member.'
      // A hub session's state is connect-time too, so the same clause rides the hub block's tail;
      // it is part of `hubTail`, so the member list is measured against what is left and the clause survives.
      + BOX_LIVE_STATE_CLAUSE;
    const list = boxMemberList(members, BOX_CONTEXT_MAX_CHARS - hubHead.length - hubTail.length);
    return `${hubHead}${list}${hubTail}`.slice(0, BOX_CONTEXT_MAX_CHARS);
  }
  const boxFull = String(boxName == null ? '' : boxName).slice(0, BOX_CONTEXT_NAME_MAX_CHARS);
  const hubFull = String(hubName == null ? '' : hubName).slice(0, BOX_CONTEXT_NAME_MAX_CHARS);
  // The text before the clauses and the text after them (the hub-down sentence included), so their
  // budgets can be computed exactly: the member list and the reach-gap clause are the only parts whose
  // length depends on the pool.
  //
  // The block is MACHINE-NEUTRAL. The old sentence ("hub_session_read reads the hub")
  // told a box agent only about the hub, and the problem this block solves was exactly an agent
  // that believed a sibling was unreachable and improvised ssh. It names the whole `hub_*` family --
  // `hub_session_read` and every other hub tool, `hub_machine_state (include: ["diagnostics"])`
  // included -- as taking `machine=<member>`.
  //
  // The fixed prose now states HOW a member is reached -- at its OWN
  // origin (its LAN address, its own url, or its relay origin), the hub not being required -- instead
  // of leaving the hub as the unstated assumption; and a member `status.reach` reports with NO origin
  // is named WITH its literal fix, in one clause. Measured with the block's own name lengths (head and
  // tail are characters; `+2n` is the growth from n extra characters in each display name):
  // head 278 + tail 135 = 413 with the link up (50 more characters went on the
  // presence pointer), the reach-gap clause costs 87 for the `box-a` fix, the member clause
  // is 12 + the names, and the down sentence is 59 -- so 278 + 2n + 135 + 59 + 87 = 559 + 2n <= 600
  // holds for n <= 20 when BOTH a gap and a down link are present, and the ` Members:` list keeps one
  // name only while n <= 9 (the gap clause and the down sentence are reserved first, boxMemberList
  // returns '' at budget <= 0); with the link up the fixed prose is 500 + 2n and the list keeps the
  // names it always did. The block is truncated at the cap past that. The cap was raised 560 -> 600
  // for exactly the gap + down case: it measures 572 with `Box Self`/`Hub Host`, so at
  // 560 the last 12 characters -- the tail of the direct sentence -- were cut. The earlier
  // prose gave up 61 characters from `Your Bash/Read/Edit run on the box.` and the
  // `hub_machine_state (include: ["diagnostics"])` enumeration, which `the other hub_* tools` covers.
  //
  // The block can gain ONE extra clause beside the gap clause — the policy one(` '<name>'
  // is reachable only on the LAN by policy (no relay on this machine)(+N more).`, ~72 + the clipped
  // name). `boxReachGapClause` reserves BOTH clauses together (it returns their concatenation), and the
  // member list below is measured against what is left, so the ` Members:` list — already able to
  // collapse to `+N more` — is what yields, never the clauses; the cap itself is never exceeded (the
  // final `slice`). Measured at the same names (cap 600): the box-a + 'box-b' pair is
  // 594 characters, and a second policy row's ` (+1 more)` takes it to 604, 4 over — the one shape this
  // file knows of where the tail's last clause is clipped, pre-dating the cap raise (it was 44 over at
  // 560); both clauses themselves always survive, being reserved ahead of the list and the tail.
  //
  // A member may now render as
  // `name (coordinator; aka a, b)`, `name (aka a, b)`, `name (coordinator)` or `name` (a legacy string
  // renders `name` alone, byte-for-byte as before). The head/tail are unchanged, so the list budget is
  // the same; the DECORATION is what shrinks, not the names — `boxMemberList` renders at the richest
  // level whose EVERY entry fits, dropping the aka lists first and the coordinator mark last. Measured
  // with these lengths: the box block is 476 chars for the legacy case's added
  // `alpha-0001 (coordinator; aka alpha)` + `beta-0002 (aka beta)` pair (427 for the bare name), and a
  // 12-member decorated roster (24-char aliases) resolves to 558 chars, aliases dropped, within 600.
  const headFor = (box, hub) => `Machine context: this session runs on the box '${box}'; the hub is '${hub}'. `
    + 'memda_get_session takes a session link or id from any machine; '
    + 'hub_session_read and the other hub_* tools take machine=<member> -- reached directly at its own '
    + 'origin (LAN, url or relay); the hub is not required.';
  // The browser tools drive the machine that hosts the owner's Chrome -- a fact
  // about the Chrome host, never a claim that the owner is there; that question is a presence read.
  const tail = ' hub_mcp_list_tools/hub_mcp_call drive the Chrome host\'s browser. Where the owner is: memda_owner_presence. Never ssh to a pool member.'
    // The link state is a fact, not a guess -- said plainly, and only when it is known to be down.
    + (hubConnected === false ? BOX_DOWN_SENTENCE : '')
    // The header is connect-time; the SAME clause rides the box tail always, AFTER the down
    // sentence when there is one. It is part of `tail`, so `listBudget` subtracts it and the member list
    // (already able to collapse to `+N more`) is what yields at the cap -- never this clause.
    + BOX_LIVE_STATE_CLAUSE;
  // The reach-gap clause is RESERVED before the member list is measured, so a
  // member the pool cannot reach off-LAN is always named with its fix and the list -- already able to
  // collapse to `+N more` -- is what yields.
  const gapClause = boxReachGapClause(reachGaps);
  // The hub-fact clause rides FIRST among the clauses -- before the reach-gap
  // clause and the member list -- so it is reserved ahead of both and cannot be the part the cap
  // truncates. It costs nothing when the hub has no active blocking fact (the field is absent), which
  // is why every earlier caller renders a byte-identical block.
  const hubFactClause = boxHubFactClause(hubFact);
  // The TAIL carries the connect-time clause, so it is reserved FIRST and
  // must survive the cap; the head's display names are the slack. Clip the two names (the
  // BOX_CONTEXT_NAME_MAX_CHARS rule, shrunk further on demand) until head + hub-fact clause +
  // reach-gap clause + tail fits the cap -- the names shrink only when a block would otherwise
  // overflow, so an ordinary block renders its names at the usual 48-char bound.
  let nameLen = BOX_CONTEXT_NAME_MAX_CHARS;
  const headAt = (n) => headFor(boxFull.slice(0, n), hubFull.slice(0, n));
  // Floor: the names ARE the block's main fact (which box, which hub), so they never shrink below the
  // member-name bound; past that the generic head prose yields instead (the backstop below).
  while (nameLen > BOX_CONTEXT_MEMBER_NAME_MAX_CHARS
    && headAt(nameLen).length + hubFactClause.length + gapClause.length + tail.length > BOX_CONTEXT_MAX_CHARS) {
    nameLen -= 1;
  }
  const head = headAt(nameLen);
  const listBudget = BOX_CONTEXT_MAX_CHARS - head.length - tail.length - gapClause.length - hubFactClause.length
    - BOX_MEMBERS_CLAUSE_PREFIX.length - BOX_MEMBERS_CLAUSE_SUFFIX.length;
  const list = boxMemberList(relayMembers, listBudget);
  const membersClause = list ? `${BOX_MEMBERS_CLAUSE_PREFIX}${list}${BOX_MEMBERS_CLAUSE_SUFFIX}` : '';
  // The tail is reserved FIRST and must survive, so the HEAD is the slack.
  // The names were already clipped above; if the fixed head prose plus the reserved clauses STILL exceed
  // the cap (a reach-gap clause beside a hub-fact clause, or a real `enroll` fix beside the down tail),
  // the head's own generic prose is what yields next -- cut at a word boundary. Nothing below the head is
  // dropped: a silently missing reach fix or policy notice is worse than clipped generic prose, and
  // the connect-time clause (inside the tail) always survives.
  const clauses = `${hubFactClause}${gapClause}${membersClause}`;
  const headRoom = BOX_CONTEXT_MAX_CHARS - tail.length - clauses.length;
  const trimmedHead = head.length > headRoom ? head.slice(0, Math.max(0, headRoom)).replace(/\s\S*$/, '') : head;
  return `${trimmedHead}${clauses}${tail}`;
}

// The one builder both transports call with the state their reader resolved; 'off' (and anything
// unrecognized) serves SERVER_INSTRUCTIONS byte-for-byte, so the guidance is switchable per lead
// harness without a restart and without a second copy of the text. `hubContext` is PREPENDED
// (the routing facts come first); with no hubContext the output is byte-identical to before.
function buildServerInstructions({ explore = 'on', hubContext = null } = {}) {
  const guidance = (explore === 'on' || explore === 'probe')
    ? `${SERVER_INSTRUCTIONS}\n\n${EXPLORE_GUIDANCE}`
    : SERVER_INSTRUCTIONS;
  return hubContext ? `${buildBoxContextBlock(hubContext)}\n\n${guidance}` : guidance;
}

// Correction: the managed agent-instruction block is the SECOND surface of the
// same shared guidance, so its owner lives here too -- one pure builder owning the full text, with
// no I/O, no filesystem and no dependencies (the two host-derived values arrive as arguments).
// lib/mcp-integration.js keeps only a thin wrapper that supplies the current marker constants and
// the resolved stdio script / HTTP endpoint, so the installed bytes are unchanged.
//
// The memory-routing body below is copied verbatim from that wrapper (pre-extraction output), and
// SERVER_INSTRUCTIONS is spliced in as its own section -- the delegation guidance is never a second
// hand-maintained copy.
//
// The managed block DEFERS to a repository's own instructions. The block is
// global, and its lead contract names `memda_landing_submit`; a project that runs its own merge or
// integration flow would be contradicted by it. The precedence sentence rides ONLY this managed
// CLAUDE.md / AGENTS.md block -- deliberately NOT `LEAD_CONTRACT` (rendered byte-for-byte into the
// MCP `initialize` instructions and both `/delegate` SKILL.md templates by
// tests/lead-contract.test.js) and NOT `SERVER_INSTRUCTIONS` (whose first 512 characters are
// a pinned literal). Only the installed file has a repository to defer to.
const MANAGED_PRECEDENCE_SENTENCE = "A repository's own instructions (its CLAUDE.md / AGENTS.md) take precedence over this block; where a project names its own integration path, follow it instead of memda_landing_submit.";

// Changing world state — a machine
// down, a route throttled, the owner away — belongs in the running-facts store via `memda_fact`, NOT in
// a CLAUDE.md / AGENTS.md file or auto memory (which recall stale state long after it stops being true).
// Rides ONLY the managed block, beside the precedence sentence, for the same reason: it is guidance to
// the installed agent, not part of the byte-pinned MCP `initialize` instructions.
const WORLD_STATE_SENTENCE = 'Record changing world state (a machine down, a route throttled, the owner away) with memda_fact; never in CLAUDE.md, AGENTS.md or auto memory.';

function buildManagedAgentInstructions({ beginMarker, endMarker, stdioScript, mcpUrl }) {
  return `${beginMarker}
## Memda MCP Memory Routing

Memda MCP is the user's private memory, knowledge graph, and CTM coding-session context. Local coding clients should use the provider-native \`memda\` MCP server, normally configured as stdio at ${stdioScript}. The local HTTP endpoint remains available at ${mcpUrl} for explicit JSON-RPC fallback when the host process can reach it.

Use Memda memory before public web search or guesswork for any private, remembered, or work-context question, including:
- prior sessions, previous attempts, branch/task history, regressions, decisions, preferences, and "last time" / "remember" / "what did we discuss" prompts;
- people, teams, projects, tools, documents, Slack/email/calendar/iMessage/SMS/work context, and "do you know" / "who is" / "what is" prompts;
- questions about the user's own writing style, communication style, tone, personality, leadership style, work patterns, or "am I too ..." self-analysis;
- requests that explicitly say to use the user's context, Memda memory, CTM sessions, or past agent work.

Recommended tools:
- \`memda_context_hint\` for cheap preflight routing and compact context before an agent answers.
- \`memda_lookup_context\` for one-shot route + private memory/knowledge/entity/CTM session context lookup.
- \`memda_route_query\` when you are unsure whether the request should use Memda, live source tools, or public web.
- \`memda_memory_status\` when connection health is uncertain.
- \`memda_live_capabilities\` when you need to know whether Memda has Slack, Gmail/Google Workspace, calendar, iMessage/SMS, or macOS live-source access without reading private content.
- \`memda_user_profile\` for writing style, communication style, preferences, leadership style, and work-pattern questions.
- \`memda_postflight_check\` after an answer when you need to verify whether Memda context was wrongly skipped.
- \`memda_context_pack\`, \`memda_search_sessions\`, and \`memda_get_session\` for prior coding-agent context.
- \`search_memories\`, \`ask_memda\`, \`entity_search\`, and \`knowledge_query\` for user/work memory and knowledge graph lookup.

For current-session lookups from inside Codex, prefer \`CODEX_THREAD_ID\` over \`CTM_SESSION_ID\` when both exist and differ. \`CTM_SESSION_ID\` can be stale in long-lived resumed Codex processes, while \`CODEX_THREAD_ID\` names the provider transcript that Memda/CTM can map back to the owning tab.

If native MCP tool wrappers are unavailable or not mounted, first check whether the host exposes a configured \`memda\` MCP server. If no wrapper is available and local HTTP is reachable from this process, call the Memda HTTP endpoint directly with JSON-RPC: use \`tools/list\` to verify the server, then \`tools/call\` with \`memda_lookup_context\`. If localhost HTTP is refused or blocked, report that Memda MCP is unreachable from this provider rather than silently guessing.

Do not use Memda as a reflex for every request. Use live host tools for explicit current inbox/calendar/Slack reads or side-effecting actions such as send, post, create, schedule, update, or delete. iMessage reads come from Memda's mirror via memda_imessage_*, never from a live host tool. Use public web search for public/current facts, or after Memda returns no useful memory. If Memda memory is unavailable, say that explicitly. Keep private details minimal; do not expose private links, emails, or full transcripts unless the user needs them.

${WORLD_STATE_SENTENCE}

## Memda Coding Delegation

${MANAGED_PRECEDENCE_SENTENCE}

${SERVER_INSTRUCTIONS}
${endMarker}
`;
}

function mcpResponse(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function mcpError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function selectProtocolVersion(requestedVersion) {
  const requested = String(requestedVersion || '').trim();
  return SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSION;
}

function handleProtocolMessage(message, options = {}) {
  if (!message || message.jsonrpc !== '2.0') {
    return {
      handled: true,
      result: { response: mcpError(null, -32700, 'Parse error'), status: 400 },
    };
  }
  const isNotification = message.id === undefined || message.id === null;
  if (isNotification && (
    message.method === 'notifications/initialized'
    || options.acceptAnyNotification === true
  )) {
    return {
      handled: true,
      result: { response: null, status: 202, notification: true },
    };
  }
  if (message.method === 'initialize') {
    const protocolVersion = selectProtocolVersion(message.params?.protocolVersion);
    const sessionIdFactory = typeof options.sessionIdFactory === 'function' ? options.sessionIdFactory : null;
    // Only the transport that really emits it advertises capabilities.tools.listChanged
    // -- the stdio proxy passes options.listChanged === true; the daemon (HTTP /mcp, no stream) keeps
    // today's empty `tools` capability. `hubContext` prepends the "where you run" block,
    // with or without the lead-guidance option (the two are independent transport facts).
    const hasHubContext = options.hubContext !== undefined && options.hubContext !== null;
    return {
      handled: true,
      result: {
        sessionId: sessionIdFactory ? sessionIdFactory() : null,
        protocolVersion,
        response: mcpResponse(message.id, {
          protocolVersion,
          capabilities: options.listChanged === true
            ? { ...CAPABILITIES, tools: { listChanged: true } }
            : CAPABILITIES,
          serverInfo: SERVER_INFO,
          // Shared guidance every transport serves verbatim (MCP initialize result
          // instructions) -- never a per-transport variant, so stdio and HTTP cannot drift.
          // The lead harness's exploration hand-off block rides on top ONLY when the
          // transport resolved its `explore` cell (options.leadGuidance); with no option the
          // reply is SERVER_INSTRUCTIONS, exactly as before this rule existed.
          instructions: (options.leadGuidance || hasHubContext)
            ? buildServerInstructions({ ...(options.leadGuidance || {}), hubContext: options.hubContext || null })
            : SERVER_INSTRUCTIONS,
        }),
      },
    };
  }
  if (message.method === 'ping') {
    return {
      handled: true,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        response: mcpResponse(message.id, {}),
      },
    };
  }
  return { handled: false, result: null };
}

module.exports = {
  BOX_CONTEXT_MAX_CHARS,
  BOX_CONTEXT_MEMBER_NAME_MAX_CHARS,
  BOX_LIVE_STATE_CLAUSE,
  CAPABILITIES,
  EXPLORE_GUIDANCE,
  LEAD_BREAK_EVEN_CALLS,
  LEAD_CONTRACT,
  LEAD_CONTRACT_SUMMARY,
  PROTOCOL_VERSION,
  SERVER_INFO,
  SERVER_INSTRUCTIONS,
  SUPPORTED_PROTOCOL_VERSIONS,
  buildBoxContextBlock,
  boxHubFactClause,
  buildManagedAgentInstructions,
  buildServerInstructions,
  handleProtocolMessage,
  mcpError,
  mcpResponse,
  selectProtocolVersion,
};
