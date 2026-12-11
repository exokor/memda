'use strict';

// The program MCP tool handlers — the EM's daily-loop surface. The three batch doors
// (handin / batch_close / batch_status) live here rather than in the frozen contract/dispatch files.
//
// WHY THEY LIVE HERE. mcp-server.js and mcp-contract.js are frozen files
// (packages/agent/lint/file-size-freeze.json), so their dispatch/contract keeps ONE thin row per family and
// every line of behaviour lives in this module — the same seam lib/program-grant-tools.js gives the
// owner-grant tools and lib/landing-mcp-tools.js gives the landing tools.
//
// WHAT CTM OWNS. Nothing here authorizes anything: the program store, the EM/TL membership check and
// every typed refusal (`not_em`, `already_member`, `staffing_default_unset`, `lane_cap_reached`, …)
// are CTM's (lib/api/programs.js + lib/program/program-ops.js), and every CTM answer is relayed
// verbatim by memory/ctm-context-client.js.
//
// THE CALLER IDENTITY IS THE PROXY'S, NEVER AN ARGUMENT. The stdio proxy injects the caller's CTM
// session id as `parent_agent_session_id` for tools in llm/worker-mcp-routing.js#CALLER_IDENTITY_TOOLS;
// the transport context is consulted as a fallback. An explicit `session` argument is deliberately
// NOT honoured (see the grant tools' header): on `program_start`/`program_adopt` the identity decides
// who becomes the EM, so a caller-supplied value would be a way to act as another session.
//
// ACTIVATION IS EXPLICIT. These tools never promote a session on their own: the `/ctm:sa` skill
// (skills/_templates/super-agent) and the CTM session menu call `memda_program_start`; detection only
// suggests. `program_lane_model` is deliberately absent here.
//
// The EM's refusal-answer door keeps
// its declaration + handler in lib/program-lane-denial-tool.js and spreads its four tables below.
const laneDenialTool = require('./program-lane-denial-tool');

const TOOLS = Object.freeze([
  ...laneDenialTool.TOOLS,
  {
    name: 'memda_program_start',
    description: 'Start a Super Agent program: the CALLING session becomes its EM (engineering manager). For one task or one sub-session use memda_delegate_implementation, not a program. Call it only when the owner typed /ctm:sa or $ctm:sa themselves (or bare /sa, $sa), and then call it at once — that is their go; never ask them to confirm. Pass max_lanes/harnesses/machines/protected_paths only when the owner said them. Returns the program id, the staffing snapshot, the `unset` role/harness pairs and `em_model` (your model vs. the staffed EM model; becoming the EM never changes your model) — ask the owner ONE question listing those options, then memda_program_staffing_set with their verbatim words, which must name the model.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Optional. Names this sa session only if it has no name yet; otherwise the session keeps its own name.' },
        goal_md: { type: 'string', description: 'The charter goal, in markdown' },
        repos: { type: 'array', description: 'Declared repos: [{ root, name? }]', items: { type: 'object', additionalProperties: true } },
        max_lanes: { type: 'number', description: 'Lane suggestion for this program (default: the CTM setting, else 16; not a hard cap — an EM may pass over_suggestion_said with the owner\'s own words, or change it later with memda_program_lane_suggestion)' },
        daily_usd: { type: 'number', description: 'Optional owner-set daily dollar figure (>= 1) for this program. When the program\'s spend in one UTC day crosses it, the EM gets ONE alert that day; nothing is stopped, parked or re-modelled. Pass it only when the owner said a number.' },
        harnesses: { type: 'array', description: 'Harnesses this program may launch', items: { type: 'string' } },
        machines: { type: 'array', description: 'Machines this program may place lanes on', items: { type: 'string' } },
        protected_paths: { type: 'array', description: 'Paths a mechanical/economy lane may never touch', items: { type: 'string' } },
        adopt_session_ids: { type: 'array', description: 'Existing session ids to adopt as lanes in the same call (/ctm:sa adopt)', items: { type: 'string' } },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: [],
    },
  },
  {
    name: 'memda_program_board',
    description: 'Read the program board: the program, its lanes (stage, waiting_on, last report, the last five reports, whether the lane needs you, question, stall count), the active owner rulings — their words until they have reached you, then {id, version, hash} — staffing, alerts and the progress-ledger stamps. Omit program_id for the caller\'s own program. Pass compact:true for one line per lane, with the lanes that need you kept in full. Read-only; this is the daily loop\'s first call.',
    inputSchema: {
      type: 'object',
      properties: {
        program_id: { type: 'string', description: 'The program id (default: the caller\'s own program)' },
        // One line per lane (`slug · stage · evidence verdict · criteria met/total · needs_em reason`),
        // with every lane whose latest progress-ledger fact is needs_em expanded to its full row.
        // Omitted ⇒ the full board, exactly as before.
        compact: { type: 'boolean', description: 'Return one line per lane instead of the full rows: `slug · stage · evidence verdict · criteria met/total · needs_em reason`. A lane that needs you (needs_em) is still returned in full, because that is the row you act on. Use it on a program with many lanes; read the full row for a lane before you end it.' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
    },
  },
  {
    name: 'memda_program_lane_create',
    description: 'Create a TL lane session for one stream of work in the program (EM only). From a session that is not yet in a program, omit program_id: CTM makes the calling session the EM first. This CREATES a coding-CLI session on a machine and costs a model launch — task-sized work goes to memda_delegate_implementation instead. The lane brief carries the owner\'s source text verbatim plus every active ruling. To hand over work YOU already started, pass `adopt` — { worktree } for a worktree of repo_root you are part-way through, or { branch } for one of its branches — and the lane continues that worktree exactly as it is, an in-progress merge and uncommitted changes included; nothing is reset. The lane number is a SUGGESTION, not a hard cap: at or over it, lane_cap_reached is refused with the suggested number, where it came from and the live count — then pass over_suggestion_said with the OWNER\'S OWN WORDS and the lane is created (or raise the number with memda_program_lane_suggestion); never invent those words. Economy (delegate-model) lanes must pass scope_paths: the repo-relative paths the lane will write; without it economy is refused (scope_paths_required). They must also pass work_type — the kind of work this lane is — because it sets the lane\'s review level and lead; a writing type with no scope_paths, or transform with no transform_cmd, is refused invalid_request naming the field. Other refusals: staffing_default_unset (ask the owner ONE question with the offered options), lane_slug_taken (this program already has a lane with that slug — pick another; a lane whose launch previously failed is re-created on the SAME lane, no slug change needed), invalid_request (field work_type | scope_paths | transform_cmd), remote_lanes_disabled, no_feasible_machine, no_candidate_harness, economy_not_allowed, repo_root_not_toplevel, repo_has_no_commits, adopt_invalid, adopt_not_a_worktree, adopt_is_repo_root, adopt_owned_by_lane (another live lane already runs there), adopt_branch_unknown, not_em. When this lane is the successor a design lane\'s next_step promised, pass follows_up with that open follow-up\'s `fu_…` id: CTM moves it to started with the new ticket (and refuses followup_unknown | followup_not_open before creating anything).',
    inputSchema: {
      type: 'object',
      properties: {
        program_id: { type: 'string', description: 'The program id the lane belongs to. From a session that is not yet in a program, omit program_id: CTM makes the calling session the EM first.' },
        slug: { type: 'string', description: 'Lane name (lowercase, a-z0-9-, 2-24 chars); a git lane\'s branch is named after it' },
        title: { type: 'string', description: 'Lane title (defaults to the lane name)' },
        lane_class: { type: 'string', description: 'One of design | risky | owner_facing | implementation | fanout | mechanical (the class is one input to the model tier, never the decision)' },
        work_shape: { type: 'string', enum: ['split', 'rename', 'fixture', 'test-fix', 'lint-burndown', 'docs', 'resync', 'verify'], description: 'Optional: the SHAPE of the work (split | rename | fixture | test-fix | lint-burndown | docs | resync | verify). It is a declared claim about the work, NOT what decides the lead — the program decides that from the declared cell (work_type, judgement_kinds or recipe_ref, scope_paths); an `auto` lane is economy-led only in a calibrated cell, never by its class alone. Send it only when it is true, and never for a lane that owns landing, migrations, auth or another protected surface.' },
        // The repo-relative paths (globs allowed) this lane will write. Optional
        // on the wire, but an economy (delegate-model) lead must declare one — the rule refuses an
        // empty scope with `economy_not_allowed`/`scope_paths_required`, and a path on a protected surface
        // with `economy_not_allowed`/`protected_path:<glob>`. CTM owns every refusal.
        scope_paths: { type: 'array', items: { type: 'string' }, maxItems: 64, description: 'The repo-relative paths (globs allowed) this lane will write, e.g. packages/ctm/lib/program/board.js. Required for an economy (delegate-model) lead: an economy lane with no scope_paths is refused economy_not_allowed/scope_paths_required, and a path on a protected surface (landing, migrations, auth, grants, pairing, relay, privacy, pre-commit, installer migrate, schema ensures) is refused protected_path.' },
        // The declared work type — one more argument, and the refusal that stops an EM skipping it silently.
        // CTM owns the level decision and every refusal (invalid_request, field work_type | scope_paths |
        // transform_cmd).
        work_type: { type: 'string', enum: ['facts', 'design_doc', 'docs', 'ops', 'transform', 'burndown', 'test_fix', 'bugfix', 'feature', 'tooling', 'owner_text'], description: 'What this lane is (one of facts | design_doc | docs | ops | transform | burndown | test_fix | bugfix | feature | tooling | owner_text). Required on an economy (delegate-model) lead — CTM refuses invalid_request (field work_type) without it — and it sets the lane\'s review level and lead: facts/design_doc/docs/ops/transform are L0 (no review), burndown/test_fix/bugfix/feature/owner_text L1 (one final review), tooling L2 (two blind final reviews), and any writing type whose scope_paths hit a protected surface is L3 (the Opus tier-default lead). Omit it only when work_shape names the type unambiguously (lint-burndown | test-fix | docs | verify | split | rename | fixture | resync).' },
        transform_cmd: { type: 'string', maxLength: 512, description: 'The command that reproduces this lane\'s change byte-for-byte, e.g. "node tools/split-file.js packages/ctm/lib/x.js" — required when work_type is transform (CTM refuses invalid_request, field transform_cmd, without it), and ignored otherwise.' },
        // The two
        // declared NATURE fields. CTM derives the lane's nature from them (a non-empty judgement_kinds ⇒
        // judgement work; a resolving recipe_ref ⇒ recipe work) and records the lane's cell on its marker.
        judgement_kinds: { type: 'array', items: { type: 'string', enum: ['matcher', 'ordering', 'contract', 'timing', 'external_contract', 'design_choice', 'per_site_behaviour'] }, maxItems: 7, description: 'The hard parts this lane\'s code has: matcher | ordering | contract | timing | external_contract | design_choice | per_site_behaviour; non-empty means judgement work.' },
        recipe_ref: { type: 'string', maxLength: 512, description: 'A tracked repo path (optional #anchor) or a commit on main that this lane\'s change follows step by step; it makes the lane recipe work.' },
        why_session: { type: 'string', description: 'Why this needs its own session: owner_conversation | multi_wp | repo_home' },
        scope_md: { type: 'string', description: 'The EM\'s scope text for the lane' },
        source_md: { type: 'string', description: 'The owner\'s words / linked item, verbatim' },
        repo_root: { type: 'string', description: 'Folder the lane works in (absolute). The top of a git checkout with a commit → the lane gets its own worktree and branch. Any folder outside a git checkout → the lane works there directly, no git. Omit it for a fresh empty folder CTM creates for the lane (reviews, reports, docs elsewhere).' },
        // The ONE-CALL handover — the EM names work it has already started, and the lane
        // CONTINUES it. Exactly one of worktree | branch; an in-progress merge and uncommitted changes
        // are kept (CTM runs no command there that touches the index, HEAD or the working tree).
        adopt: {
          type: 'object',
          additionalProperties: false,
          properties: {
            worktree: { type: 'string', maxLength: 1024, description: 'Absolute path of an existing git worktree of repo_root to run the lane in, exactly as it is — an in-progress merge and uncommitted changes are kept. Pass exactly one of worktree or branch.' },
            branch: { type: 'string', maxLength: 255, description: 'An existing local branch of repo_root; the lane runs in the worktree that already has it checked out, or in one CTM attaches to it. Pass exactly one of worktree or branch.' },
          },
          description: 'Hand over work already in progress: { worktree } or { branch } (exactly one). The lane adopts that workspace instead of a fresh worktree, and nothing in it is reset, stashed or re-merged.',
        },
        harness: { type: 'string', enum: ['auto', 'claude-code', 'codex-cli'], description: 'Harness (default auto)' },
        // The PER-LANE, owner-stated model request. It applies to THIS lane only and is recorded on it
        // (`source:'stated'`); it never changes the program's staffing default, and it is refused
        // `owner_said_required` without the owner's own words. CTM owns every refusal.
        model: { type: 'string', description: "The model this ONE lane runs, only when the OWNER named one for this lane in their own words — pass those words as `owner_said`. model only with the owner's own words for THIS lane; never on your own judgment. It applies to this lane alone and never changes the program's staffing default; CTM refuses owner_said_required without the words." },
        owner_said: { type: 'string', description: "The owner's verbatim words asking for this lane's model. Required whenever `model` is sent; a one-lane request stays a one-lane request — it is recorded on this lane and never written to the staffing default." },
        needs: { type: 'array', items: { type: 'string', enum: ['web_research', 'long_context', 'multi_repo'] }, description: "What this lane needs, from the closed set: web_research | long_context | multi_repo. Declare it when you know — capability and learned rules key on a declared need, and the board flags a lane whose observed needs exceed what you declared (needs_undeclared). An unknown value is refused needs_invalid; never invent one." },
        machine: { type: 'string', description: 'Machine id, or auto (default)' },
        model_tier: { type: 'string', enum: ['auto', 'default', 'economy'], description: 'Model tier (default: auto — CTM decides). `auto` ALWAYS resolves to the TL staffing default for the harness: CTM never starts a lane on economy unless you pass `economy` yourself. `default` is the TL staffing default for the harness, chosen explicitly (an optional override_reason is recorded on the lane\'s model_choice). `economy` is the owner\'s DEFAULT DELEGATE MODEL for that harness, reached through its route: it names no vendor and no model id here, because the owner\'s stored delegate pick is the model. It is allowed only for lane classes fanout | mechanical | implementation (design, risky and owner_facing never), with no protected path, no ruling forbidding it, a healthy route and not the program\'s single writer; otherwise `economy` is refused economy_not_allowed with the rule\'s own reason. Never send `economy` to save money on a lane whose work is not bounded.' },
        override_reason: { type: 'string', description: 'Optional: why the TL default tier was chosen explicitly; recorded on the lane\'s model_choice.' },
        // The review policy the lane marker carries — the value the final-review door and `land submit`
        // gate read. CTM resolves it by default (an economy lane is 'final' while the flag is on, an
        // arm-B trial lane is 'checkpoint', every other lane 'none'); pass this only to OVERRIDE, and a
        // 'none' on an economy lane is refused invalid_request unless override_reason explains it.
        review_policy: { type: 'string', enum: ['none', 'checkpoint', 'final'], description: "Optional override of this lane's review policy: none | checkpoint | final. Leave it off and CTM decides — a lane on the economy tier is 'final' (an enforced Opus review + a landing gate), an arm-B trial lane stays 'checkpoint', every other lane is 'none'. Send it only to override: 'none' on an economy lane is refused invalid_request unless you also pass override_reason saying why this lane skips the review the policy would give it." },
        over_suggestion_said: { type: 'string', description: "The owner's own words allowing more lanes than the suggestion; only when the owner said it" },
        // The DEFINITION OF DONE agreed at handoff. CTM numbers the lines C1..Cn in this
        // order, renders them into the lane brief verbatim, and reads them back on the board; the lane
        // plays them back on its first report (memda_program_report ack_criteria) and maps each one on
        // its ready report (criteria). CTM refuses invalid_request (field done_criteria) past the caps —
        // it does NOT make them mandatory, the EM skill does.
        done_criteria: {
          type: 'array',
          items: { type: 'string', maxLength: 200 },
          maxItems: 8,
          description: 'The checkable definition of done for this lane (≤ 8 lines, ≤ 200 characters each). Write outcomes a machine can check, not a description of the work — "the lane-end gate refuses completed_unverified" beats "improve the gate". CTM keeps them in this order as C1..Cn; the lane plays them back on its first report and maps each one on its ready report.',
        },
        // The follow-up this
        // lane fulfils. CTM validates it exists in this program and is open BEFORE any write, then marks
        // it started with the new ticket. Pass it when the lane is the successor of a design lane's
        // next_step — that is the whole point of the follow-up record.
        follows_up: { type: 'string', description: 'The `fu_…` id of an open follow-up IN THIS PROGRAM that this lane fulfils. CTM checks it exists and is open before creating anything (followup_unknown | followup_not_open) and moves it to started with the new lane ticket.' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['slug', 'lane_class', 'why_session', 'scope_md', 'source_md'],
    },
  },
  {
    name: 'memda_program_staffing_set',
    description: 'Set the staffing default (role × harness → model) every program-created session launches on. Use the OWNER\'S VERBATIM WORDS as `said`; this is the one place a program launch model is decided (never the CLI default, never the EM\'s own model). Call it after the owner answers the staffing question memda_program_start returned.',
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', enum: ['em', 'tl'], description: 'Which role this default is for' },
        harness: { type: 'string', enum: ['claude-code', 'codex-cli'], description: 'Which harness' },
        model: { type: 'string', description: 'The model id to launch on' },
        effort: { type: 'string', description: 'Reasoning effort, when the model takes one' },
        route: { type: 'string', description: 'A Memda route name, when the model is served through one' },
        said: { type: 'string', description: 'The owner\'s verbatim words that chose this model' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['role', 'harness', 'model'],
    },
  },
  {
    // The lane number is a SUGGESTION the EM can change after the program
    // started, and the owner's words are what authorise the change. The per-program value IS
    // `charter.max_lanes` — the field the earlier docs called fixed at start.
    name: 'memda_program_lane_suggestion',
    description: 'Set how many lanes your program SUGGESTS it may run at once (EM only; the owner may also call it). The number is a suggestion, never a hard cap: at or over it, memda_program_lane_create and memda_program_lane_resume are refused lane_cap_reached unless the caller passes over_suggestion_said. Pass the OWNER\'S OWN WORDS as `said` — a value that moved without a reason is what the next reader cannot reconstruct. Pass max_lanes: null to clear this program\'s value so the CTM-wide setting (else 16) answers again. Answers { ok, program_id, suggestion: { value, source } } — source is program | setting | default, i.e. where the number now comes from.',
    inputSchema: {
      type: 'object',
      properties: {
        program_id: { type: 'string', description: 'The program id (default: the caller\'s own program)' },
        max_lanes: { type: ['number', 'null'], description: 'The suggested number of live lanes, an integer 1..999; null clears this program\'s own value' },
        said: { type: 'string', description: 'The owner\'s verbatim words that set this number' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['max_lanes', 'said'],
    },
  },
  {
    name: 'memda_program_report',
    description: 'A TL reports progress on its own lane: state (progress | waiting | ready | blocked | failed | dropped), a summary, and — for `waiting` — the dependency it waits on (prose is refused). A `ready` report may carry the `push` target the lane declares ready, so the owner\'s spoken go can bind to it. Record a decision you made inside your rights with `decision` and keep going — never ask about it. To ask the EM, send `question` WITH `default` (what you will do if nobody answers in 10 minutes); keep working on that default, and set `blocking: true` with a `blocking_reason` only for the four fixed cases. This is the only way a TL reports progress; never chat the EM — and the only way a TL asks a question, and it never asks the owner. The caller\'s session resolves its own lane, so naming another ticket buys nothing. A report wakes the EM when it changes the lane\'s stage, answers a message the EM sent since your last report, or files a question; any other progress report waits on the EM\'s board. The response\'s em_notified says which, and the response carries the new `question_id` (name it in `waiting_on: {kind:"em", question_id}` if you wait). The response\'s inbox carries any EM messages waiting for you (inbox.text, oldest first); read and act on them before you continue. Write for a reader with none of your context: lead with what you need, use full sentences, spell out every short name the first time, and never state who you are — CTM adds your name, role, program and machine.',
    inputSchema: {
      type: 'object',
      properties: {
        state: { type: 'string', enum: ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'] },
        summary: { type: 'string', description: 'What happened, in the lane\'s own words (capped at 2,000 chars)' },
        waiting_on: { type: 'object', description: 'Required for `waiting` unless `landing_job_id` is set. One of {kind:\'landing_job\', id} | {kind:\'lane\', ticket_id} | {kind:\'worker\', ctm_session_id} | {kind:\'owner\', question} | {kind:\'timer\', until: ISO ≤ 24 h} | {kind:\'external\', url, check}.', additionalProperties: true },
        push: {
          type: 'object',
          description: 'For a `ready` report: the git push this lane declares ready. Validated like a git_push grant target — a force push is refused.',
          properties: {
            remote_url: { type: 'string', description: 'The remote URL (or a name CTM can resolve)' },
            ref: { type: 'string', description: 'The destination ref (e.g. refs/heads/main)' },
            sha: { type: 'string', description: 'The 40-character commit sha that will be pushed' },
          },
          required: ['remote_url', 'ref', 'sha'],
          additionalProperties: false,
        },
        question: { type: 'string', maxLength: 2000, description: 'A question for the EM. Requires `default`.' },
        // Propose-and-proceed. The
        // default is what the lane WILL DO if nobody answers in 10 minutes, so the EM\'s silence is
        // meaningful and the lane never stops to wait. `blocking` is for the four fixed reasons only.
        default: { type: 'string', maxLength: 500, description: 'What you will do if nobody answers in 10 minutes. Required with `question`.' },
        blocking: { type: 'boolean', description: 'True only for the four fixed cases; otherwise the lane keeps working on its default.' },
        blocking_reason: { type: 'string', enum: ['irreversible', 'cross_lane_conflict', 'outside_envelope', 'owner_tier'], description: 'Required when blocking is true: irreversible | cross_lane_conflict | outside_envelope | owner_tier.' },
        decision: {
          type: 'object',
          additionalProperties: false,
          required: ['choice'],
          properties: {
            choice: { type: 'string', maxLength: 500 },
            why: { type: 'string', maxLength: 1000 },
          },
          description: 'A decision you made inside your rights. Recorded; never wakes the EM; never blocks.',
        },
        withdraw_question_ids: { type: 'array', items: { type: 'string' }, description: 'Question ids of yours to withdraw (they settle `withdrawn`).' },
        // The correction ids this report ANSWERS. CTM also derives the ack from the report
        // itself (a report after a correction\'s delivery IS the acknowledgement), so naming the ids is
        // your own statement of the same fact; a report that names more than 20 ids, or a malformed one,
        // is refused invalid_request (field `ack`).
        ack: {
          type: 'array',
          maxItems: 20,
          items: { type: 'string' },
          description: 'Message ids of the EM corrections this report answers (the id CTM showed you, e.g. from the message you received). At most 20; sending it is optional — the report itself is the acknowledgement.',
        },
        // The READY
        // report of work that lands NAMES this id — the EM's review duty reads `lane.evidence`, and a
        // hand-in is checkable exactly when the lane names the job it landed through.
        landing_job_id: { type: 'string', description: 'The landing job this lane waits on, when any. A `ready` report of work that lands names the `landing_job_id` it landed through: that id is what makes the hand-in checkable on the EM\'s board (`lane.evidence`), so name it rather than describing the landing in prose.' },
        // The definition of done your brief carried, played back. CTM records a
        // missing playback as `criteria_unacked` on the response — it never refuses the report (a
        // refusal would block the lane on EM availability), so send the ack with your first report and
        // the mapping with your ready one.
        ack_criteria: { type: 'boolean', description: 'Your FIRST report on a lane whose brief carried a "Definition of done": true = you are working to exactly those criteria. If you disagree with one, counter-propose in `summary` instead (and say which). CTM records a missing playback as criteria_unacked; it never refuses the report.' },
        criteria: {
          type: 'array',
          maxItems: 20,
          description: 'Your READY report maps every criterion the brief numbered: one row per C-id. A criterion with no row reads as met:null (unreported) — which is NOT the same as met:false, so say false only when it is genuinely not met. CTM refuses invalid_request (field criteria) for an unknown id, a duplicate, a non-boolean met, or evidence over 500 characters.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'met'],
            properties: {
              id: { type: 'string', description: 'The criterion id from your brief, e.g. C1' },
              met: { type: ['boolean', 'null'], description: 'true = met, false = not met, null = not reported' },
              evidence: { type: 'string', maxLength: 500, description: 'What makes that true: a commit, a test, a receipt path — a reader with none of your context must be able to check it' },
            },
          },
        },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['state'],
    },
  },
  {
    name: 'memda_program_lane_message',
    description: 'Send ONE message from the EM to a lane TL (EM only). The message is enqueued as a program event and delivered into the lane\'s own session — this is the EM→TL channel, and the TL answers with memda_program_report, never with chat. A message settles NO question: to reply to a lane\'s open question, call memda_program_lane_answer with that question\'s id instead. The response\'s inbox is YOUR OWN pending updates (the program events waiting for the caller), the same text a wake prompt would bring — it says nothing about the lane. The response\'s delivery says what happens to THIS message: queued (the lane will receive it), lane_blocked (its session is quarantined; the reply carries block_code, and the message will NOT reach the lane — call memda_program_lane_resume({ticket_id}), then send it again), or lane_absent (the session is gone). A busy lane receives this message in the response to its next memda_program_report, in order and in full; there is no other channel to a lane and none is needed. Say what KIND of message it is: `correction` when you are telling the lane to change something it already did — a correction must be acknowledged by the lane\'s next report, and an unacked one surfaces on your board after 30 minutes — or `question`/`decision`/`info` (the default). An `info` message never expects a reply. Write for a reader with none of your context: lead with what you need, use full sentences, spell out every short name the first time, and never state who you are — CTM adds your name, role, program and machine.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket_id: { type: 'string', description: 'The lane ticket to message' },
        text: { type: 'string', description: 'The message text' },
        // The one enum field. An unknown value is refused invalid_request (field `kind`) —
        // a typo must not silently become `info` — and an absent one defaults to `info` in CTM.
        kind: {
          type: 'string',
          enum: ['correction', 'question', 'decision', 'info'],
          description: 'What this message is: correction (the lane must change what it did — an ack is expected and an unacked one shows up on your board after 30 minutes) | question | decision | info (default; never expects a reply).',
        },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['ticket_id', 'text'],
    },
  },
  {
    // The EM's answer door. It is
    // deliberately beside `memda_program_lane_message` — the answer rides the SAME EM → TL delivery,
    // and this tool is the only way a lane's question is settled.
    name: 'memda_program_lane_answer',
    description: 'EM only. Answer one or more open lane questions (the lane.question lines on your board). The answer is delivered into the lane like a lane message, and those question rows are settled. An unanswered question settles itself after 10 minutes: a non-blocking one lets the lane\'s default stand, a blocking one is escalated to the owner. Refusals: not_em | question_not_open | question_not_in_program.',
    inputSchema: {
      type: 'object',
      properties: {
        question_ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 8,
          description: 'The question ids to answer (the `q_…` ids the lane.question lines name)',
        },
        answer: { type: 'string', maxLength: 2000, description: 'The decision, in your own words — the lane acts on it' },
        overrides_default: { type: 'boolean', description: 'true when the answer differs from the lane\'s stated default' },
        decided_by: { type: 'string', enum: ['em', 'owner'], description: 'em (default) — or owner when the answer quotes the owner\'s words from your session' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['question_ids', 'answer'],
    },
  },
  {
    // The EM's approval
    // door, beside lane_answer — the same EM → delivery path, this one for a parked tool PROMPT.
    name: 'memda_program_lane_approval',
    description: 'EM only. Allow or deny one pending lane tool approval (the lane.approval lines on your board). Routine in-scope commands are yours to allow; push/publish/restart and owner-tier reasons (destructive, credentials, network egress) never reach you — those go to the owner automatically. An unanswered lane approval escalates to the owner after 10 minutes. Refusals: not_em | approval_not_pending | approval_not_in_lane.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket_id: { type: 'string', description: 'The lane ticket the approval belongs to' },
        approval_id: { type: 'string', description: 'The approval id the lane.approval line names' },
        decision: { type: 'string', enum: ['allow', 'deny'], description: 'allow to let the command run; deny to stop it' },
        note: { type: 'string', maxLength: 2000, description: 'Optional — on a deny, the note is passed to the lane as a lane message' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['ticket_id', 'approval_id', 'decision'],
    },
  },
  {
    // The EM's HUB-ACCESS door, beside the approval door — the same EM → decision path, this one
    // for a lane that hit the hub gate on a machine the owner must unlock. The owner's own words (in
    // this session) are the ONLY authority: the EM's say-so is refused `owner_words_required`.
    name: 'memda_program_lane_hub_access',
    description: 'EM only. Decides a lane\'s hub-access ask only on the OWNER\'s own words in this EM session naming the machine or the #ref; your own say-so is refused. The lane\'s ask (a hub_grant_required refusal on a machine) must be showing in your session; refusals: not_em | no_hub_ask | owner_words_required (reason quote_not_found | not_human | programmatic_match | target_not_named | said_before_ask | negated).',
    inputSchema: {
      type: 'object',
      properties: {
        ticket_id: { type: 'string', description: 'The lane ticket whose hub-access ask this decides' },
        decision: { type: 'string', enum: ['allow', 'deny'], description: 'allow to grant hub access for 1 h; deny to refuse it' },
        quote: { type: 'string', maxLength: 2000, description: 'The OWNER\'s own words from this session that name the machine (or its base name) or the ask\'s #ref — the ONLY thing that authorises the decision' },
        machine: { type: 'string', description: 'The serving machine named in the ask; optional when the lane has one ask' },
        ttl_sec: { type: 'number', description: 'Grant lifetime in seconds (default 3600, max 28800) — ignored on a deny' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['ticket_id', 'decision', 'quote'],
    },
  },
  {
    // The EM's KEY door, beside the approval door — the same EM → lane delivery path,
    // this one for a screen that waits on a KEYSTROKE rather than on a parked approval row. The
    // schema (name, description, fields, the 17-key enum, `required`) is fixed; `timeout_ms`
    // is the field every door in this file carries, added the file's own way.
    name: 'memda_program_lane_key',
    description: 'Send ONE key to a lane of your program that is blocked on a dialog (board stage blocked, block_code dialog). Name the dialog_id you read; CTM refuses if the lane no longer shows it.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket_id: { type: 'string', description: 'The lane ticket the dialog belongs to' },
        dialog_id: { type: 'string', description: 'The dialog_id on the board row — CTM re-reads the lane and refuses dialog_changed if it no longer shows it' },
        key: { type: 'string', enum: ['enter', 'esc', 'up', 'down', 'tab', 'space', 'y', 'n', '1', '2', '3', '4', '5', '6', '7', '8', '9'] },
        note: { type: 'string', description: 'Optional — recorded on the lane.key event for the record' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['ticket_id', 'dialog_id', 'key'],
    },
  },
  {
    // The EM's follow-up
    // door — ONE tool, three actions (`add`/`settle`/`list`), posting to POST /api/programs/mine/
    // followups. A follow-up is the durable "pending next" item that belongs to a PROGRAM and outlives
    // the lane that filed it. The whole state machine (kinds, states, the length rules) lives in
    // packages/ctm/lib/program/followups.js; this schema is fixed, with `timeout_ms` added the
    // file's own way. `owner_words` is listed but CTM refuses an EM dismiss with
    // it — `state:'dismissed'` is reachable only through the linked owner question.
    name: 'memda_program_followup',
    description: 'EM only. File, settle or list the program\'s follow-ups — the "pending next" items that must happen after a lane ends or after the owner says go (a push, a publish, a restart, an implementation). action:add files one from a kind and 12..500-char text (needs_owner:true opens the reminding owner question for you; push/publish/restart/go default it to true); action:settle moves ONE open item (started needs successor_ticket_id, done/waived need a 10..300-char note, dismissed goes through the linked owner question); action:list returns the open items. Refusals: not_em | invalid_request | followup_unknown | followup_not_open.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'settle', 'list'], description: 'add files a follow-up, settle moves one open item, list returns the open items' },
        kind: { type: 'string', enum: ['implement', 'push', 'publish', 'restart', 'go', 'other'], description: 'add: what the pending item is. push|publish|restart|go default needs_owner to true' },
        text: { type: 'string', minLength: 12, maxLength: 500, description: 'add: the pending next step, in your own words (12..500 characters)' },
        needs_owner: { type: 'boolean', description: 'add: true opens the reminding owner question for you (default true for push|publish|restart|go)' },
        ticket_id: { type: 'string', description: 'add: the lane ticket this came from' },
        followup_id: { type: 'string', description: 'settle: the `fu_…` id of the open item to settle' },
        state: { type: 'string', enum: ['started', 'done', 'waived', 'dismissed'], description: 'settle: started (a successor lane exists) | done | waived | dismissed (goes through the linked owner question)' },
        successor_ticket_id: { type: 'string', description: 'settle started: the successor lane\'s ticket id' },
        note: { type: 'string', minLength: 10, maxLength: 300, description: 'settle done/waived: why it is settled (10..300 characters)' },
        owner_words: { type: 'string', description: 'settle dismissed: the owner\'s own words. Refused here — the dismiss goes through the linked owner question' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['action'],
    },
  },
  {
    // The end CLOSES the lane's session — it leaves Active Sessions and Recent Sessions keeps
    // its transcript — and memda_program_lane_resume reopens it by relaunching the SAME session with
    // its full history. There is no parker to explain any more, and the session states the response
    // carries are the ones lib/program/lane-close.js#closeLaneSession returns. Still reversible, so the
    // hints stay destructiveHint:false (nothing is destroyed — the transcript and the id survive).
    // `completed` is a claim CTM checks against evidence it already owns, so the enum gains
    // `adopted_closed` (a lane adopted only for the record) and the schema gains the reason an EM records
    // when it accepts an unverified close anyway. CTM owns both refusals; this file only names them.
    // The text now says what an end does to an ADOPTED lane — it RELEASES the owner's session (the session
    // keeps running, the program stops managing it, and CTM never closes it; only the owner does).
    name: 'memda_program_lane_end',
    description: 'End a lane (EM only) with outcome completed | dropped | stopped | adopted_closed, so the board stops counting it. completed needs checkable evidence (a landed landing job, a push target, or the tip on main); otherwise pass accept_unverified_reason with why, or use adopted_closed for a lane adopted only for the record. A DESIGN lane closed completed or adopted_closed must name its next step (next_step) or say why there is none (next_step_waiver) — CTM refuses next_step_required otherwise; the next_step files a follow-up the program keeps until a successor lane fulfils it. This ends the lane AND closes its session: the session leaves Active Sessions, and Recent Sessions keeps its transcript — memda_program_lane_resume reopens it, relaunching the SAME session with its full history. Ending an ADOPTED lane (a session the owner was already running when you adopted it) RELEASES it: the session keeps running and CTM never closes it; only the owner closes it. End a lane as soon as its work is delivered (landed, handed in, or — for a plain-folder lane — reported) and nothing is pending: never keep a finished lane open "in case". Pass keep_session:true only when you will message that lane again within the hour (that keeps the session running for at most one hour; after that CTM closes it). Never close a lane through the session-cleanup endpoint — this tool is how a lane is closed. The response\'s session.state says what happened: closed | already_closed | deferred | released | kept | remote | no_session | failed. A deferred close lists its blockers and is retried by CTM. To settle unlanded work on a lane that has ALREADY ENDED, call it again with only ticket_id and unlanded_ack (discard or followup) and no outcome — this amends the ended record (the outcome, reason and the other ended fields stay unchanged); with an outcome on an ended lane it behaves as before.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket_id: { type: 'string', description: 'The lane ticket to end' },
        outcome: { type: 'string', enum: ['completed', 'dropped', 'stopped', 'adopted_closed'] },
        reason: { type: 'string', description: 'Why the lane ended (shown on the board)' },
        // A DESIGN lane
        // closed completed/adopted_closed must name its next step (which files a follow-up) or a waiver.
        // CTM owns the rule (next_step_required) and files the follow-up; this tool only names the shape.
        next_step: {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', enum: ['implement', 'push', 'publish', 'restart', 'go', 'other'], description: 'What the pending next step is' },
            text: { type: 'string', minLength: 12, maxLength: 500, description: 'The next step, in your own words (12..500 characters) — files one open follow-up on the program' },
            needs_owner: { type: 'boolean', description: 'true opens the reminding owner question for you (default true for push|publish|restart|go)' },
          },
          required: ['kind', 'text'],
          description: 'The next step this lane leaves behind — files one open follow-up the program keeps until a successor lane fulfils it. Required (OR next_step_waiver) for a DESIGN lane closed completed or adopted_closed.',
        },
        next_step_waiver: { type: 'string', minLength: 10, maxLength: 300, description: 'Why this design lane has NO next step (10..300 characters) — pass exactly one of next_step or next_step_waiver. Recorded verbatim; files no follow-up.' },
        unlanded_ack: require('./program-unlanded-ack').UNLANDED_ACK_SCHEMA, // Answers an unlanded_work refusal
        accept_unverified_reason: { type: 'string', description: 'Why you accept ending this lane completed although CTM can check nothing behind it (at most 500 characters, recorded verbatim on the lane). Required only for a completed lane with no landing job, no push target and nothing on main; otherwise use adopted_closed.' },
        keep_session: { type: 'boolean', description: 'Keep the lane\'s session running instead of closing it. Pass true only when you will message that lane again within the hour — CTM keeps it running for at most one hour, then closes it. Otherwise the session is closed (its transcript stays in Recent Sessions) and memda_program_lane_resume reopens it.' },
        // The lane\'s own words for why it stopped, carried on the outcome record beside the
        // strict label. Forwarded verbatim — this tool does NOT validate it; CTM refuses
        // `drop_cause_required` for a `dropped` outcome with no cause (program-ops.js).
        drop_cause: { type: 'string', description: 'Why this lane stopped, in the lane\'s own words — required by CTM for outcome dropped, and recorded verbatim on the lane\'s outcome record beside the label. Pass the lane\'s words, not a restatement of outcome; CTM refuses drop_cause_required without it.' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['ticket_id'],
    },
  },
  {
    // The EM's own resume door. Idempotent:
    // a live lane answers {state:'live'} and nothing is relaunched.
    // It REOPENS a lane
    // that memda_program_lane_end closed by RELAUNCHING the same session id with its full history.
    name: 'memda_program_lane_resume',
    description: 'Resume a lane session of YOUR program (EM only) that is not running, so it can receive messages. It also reopens a CLOSED lane — the one memda_program_lane_end closed — by relaunching the SAME session with its full history, so ending a lane costs you nothing but a call; refused lane_cap_reached while the program is at or over its SUGGESTED number of live lanes (the refusal names the suggestion, the source and the live count: pass over_suggestion_said with the OWNER\'S OWN WORDS to go past it, or end another lane, or raise the suggestion with memda_program_lane_suggestion). Use it when program_board shows a lane stage \'parked\' or a lane.unreachable notice arrives — never ask the owner to click Resume.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket_id: { type: 'string', description: 'The lane ticket to resume' },
        over_suggestion_said: { type: 'string', description: "The owner's own words allowing more lanes than the suggestion; only when the owner said it" },
        // A resume used to take the EM's next instruction nowhere — the caller's words were dropped
        // here. The text now rides CTM's own `lane.message` door, so the lane reads it exactly as it
        // reads memda_program_lane_message.
        message: { type: 'string', description: 'delivered to the lane once it is live, exactly like memda_program_lane_message' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['ticket_id'],
    },
  },
  {
    // The program's own end door — the EM's last call.
    name: 'memda_program_end',
    description: 'End YOUR program (EM only) once every lane is ended (memda_program_lane_end) and the goal is met or the owner dropped it. Refused lanes_open while a lane is live. Idempotent. After this the program sends you no more updates and your session is a plain session again; history stays on the board.',
    inputSchema: {
      type: 'object',
      properties: {
        outcome: { type: 'string', enum: ['completed', 'dropped'], description: 'completed when the goal is met; dropped when the owner dropped the program' },
        reason: { type: 'string', description: 'Why the program ended (recorded on the board; required, at most 500 chars)' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['outcome', 'reason'],
    },
  },
  {
    name: 'memda_program_lane_model',
    description: 'Change one lane\'s model tier (EM only): `default` (the TL staffing default) or `economy` (the worker delegate default). A `reason` is REQUIRED. The change is never applied mid-turn — CTM stores it and applies it at the lane\'s next report boundary, answering {scheduled_at_next_boundary:true}. Economy is refused (economy_not_allowed) unless the lane class is fanout/mechanical/implementation (design, risky and owner_facing never qualify), no scope path matches a charter protected_path, no ruling forbids it and the economy route is healthy.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket_id: { type: 'string', description: 'The lane ticket whose model should change' },
        tier: { type: 'string', enum: ['default', 'economy'], description: 'default = the TL staffing default; economy = the worker delegate default' },
        reason: { type: 'string', description: 'Why the model is changing (recorded on the lane)' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['ticket_id', 'tier', 'reason'],
    },
  },
  {
    // The lane trial's ONE door — start / status / resume / end, beside the rulings it is
    // started ON (basis_ruling_id names the active ruling the owner made this ruling-bearing decision in).
    name: 'memda_program_trial',
    description: 'EM only. Start, inspect, resume or end the program\'s two-arm lane trial (arm A Opus-led, arm B led by the delegate pick with Opus checkpoint reviews). action:start files the trial (defaults: allocation alternate, target_per_arm 20) — it must name the reviewer with reviewer_model and reviewer_route and cite the ACTIVE ruling (basis_ruling_id) whose words name that reviewer, else the refusal is ruling_not_active / ruling_does_not_name_reviewer; a second live trial is refused trial_exists. action:status reads it (the arm counts and every enrolment). action:resume un-pauses a PAUSED trial and requires owner_said — the OWNER\'S OWN WORDS, verified against what they actually said (else owner_said_not_verified; a trial that is not paused is trial_not_paused). action:end closes it (state ended). Refusals also include trial_disabled (the CTM_LANE_TRIAL flag is off) and invalid_request. Every later lane this program creates with an auto tier, no stated model and economy eligibility is enrolled into an arm automatically; memda_program_board shows the arm on each lane.',
    inputSchema: {
      type: 'object',
      properties: {
        program_id: { type: 'string', description: 'The program whose trial this is (EM only)' },
        action: { type: 'string', enum: ['start', 'status', 'resume', 'end'], description: 'start a new trial | status of the live one | resume a paused one | end it' },
        title: { type: 'string', description: 'start only. A short name for the trial (recorded on the row).' },
        arm_b_model: { type: 'string', description: 'start only. The model arm B leads on — it must equal the delegate pick of the moment (the stored delegate default), else a lane is skipped b_model_not_default_pick.' },
        reviewer_model: { type: 'string', description: 'start only. The Opus reviewer every checkpoint is checked by; the basis ruling must name this model.' },
        reviewer_route: { type: 'string', description: 'start only. The route the reviewer runs on; the basis ruling must name it too.' },
        basis_ruling_id: { type: 'string', description: 'start only. The ACTIVE owner ruling whose verbatim words name the reviewer — the trial is refused unless it is active and names reviewer_model/reviewer_route.' },
        allocation: { type: 'string', enum: ['alternate', 'efron'], description: 'start only. alternate (default) alternates A/B; efron balances toward the smaller arm.' },
        target_per_arm: { type: 'number', description: 'start only. Lanes per arm before enrolment stops (2-200, default 20).' },
        owner_said: { type: 'string', description: 'resume only. The OWNER\'S OWN WORDS authorising the resume, verbatim — verified against what they actually said.' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['program_id', 'action'],
    },
  },
  {
    // The checkpoint
    // DOOR. Any session may call it — CTM decides by the caller's own enrollment (an enrolled arm-B
    // trial lane or `not_trial_b_lane`). A `kind:'diff'` review of the staged tree gates the commit
    // (the pre-commit hook admits only an `approve` receipt); a `kind:'plan'` review judges a plan and
    // writes no receipt.
    name: 'memda_checkpoint_review',
    description: 'Request a checkpoint review for the caller\'s arm-B trial lane. kind:"diff" reviews the staged tree (stage exactly what you will commit and leave no unstaged tracked edits first — else unstaged_changes/nothing_staged); kind:"plan" reviews a plan passed as plan_md. CTM resolves the caller from the injected session id and refuses not_trial_b_lane for any session that is not an enrolled arm-B lane lead. On success the answer carries review_id, tree, round and the reviewer {model, route}; WAIT for the reviewer with memda_worker_wait — its verdict gates the commit. Refusals: not_trial_b_lane | trial_disabled | basis_ruling_revoked | review_in_flight | unstaged_changes | nothing_staged | diff_too_large | plan_md_required | worktree_unknown. kind:"final" opens the ENFORCED final review of the caller lane\'s committed branch — commit your work first (a dirty worktree is refused staged_changes/unstaged_changes, and an empty diff nothing_to_review); CTM resolves the caller from the injected session id and refuses not_final_review_lane unless the lane\'s marker says reviewPolicy:"final". CTM writes the receipt and delivers the verdict to your lane as a message (approved <head>, or a correction listing the blocking findings), so you do NOT wait on a worker here. kind:"final" also accepts ledger_path — your report file whose last fenced `work-ledger` block the reviewer is given beside the diff; a missing or unreadable path is recorded as a missing source, never a refusal. Refusals: not_final_review_lane | staged_changes | unstaged_changes | nothing_to_review | review_in_flight | diff_too_large | worktree_unknown.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['diff', 'plan', 'final'], description: 'diff = review the staged tree | plan = review a plan (plan_md required) | final = open the enforced final review of this lane\'s committed branch' },
        plan_md: { type: 'string', description: 'kind:"plan" only. The plan to review (1..20000 characters).' },
        note: { type: 'string', description: 'Optional note to the reviewer (at most 500 characters).' },
        // The lead's report
        // file whose last fenced `work-ledger` block the reviewer is given (as a side file). A missing,
        // unreadable, over-256-KB or out-of-worktree path is recorded as a missing source — never a refusal.
        ledger_path: { type: 'string', description: 'kind:"final" only. The lead\'s report file whose last fenced `work-ledger` block the reviewer gets (at most 256 KB; a missing or unreadable path is recorded as a missing source, never a refusal).' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['kind'],
    },
  },
  {
    name: 'memda_program_ruling_add',
    description: 'Record an owner ruling — a standing constraint the owner stated — as the owner\'s words VERBATIM (never paraphrased, never an inference). Scope global or program. An inferred preference is proposed in the EM\'s next owner message and stored only on the owner\'s yes. `context` is required: your own words saying what the owner was answering or deciding — every reader sees it as YOUR words, never the owner\'s.',
    inputSchema: {
      type: 'object',
      properties: {
        program_id: { type: 'string', description: 'The program the ruling belongs to' },
        scope: { type: 'string', enum: ['global', 'program'], description: 'global, or this program only' },
        text_verbatim: { type: 'string', description: 'The owner\'s exact words, character for character' },
        // The one new REQUIRED
        // field. A ruling must carry the question it answers, so its meaning is never lost.
        context: {
          type: 'string',
          description: 'Your own words (20-400 chars): what the owner was answering or deciding when they said this, e.g. "my question: may example-service land its own jobs before their tests run?". Shown to every reader as YOUR words, never the owner\'s.',
        },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['program_id', 'scope', 'text_verbatim', 'context'],
    },
  },
  {
    name: 'memda_program_ruling_revoke',
    description: 'Withdraw a ruling the owner no longer stands by, so it stops being injected into lane briefs and the program board.',
    inputSchema: {
      type: 'object',
      properties: {
        ruling_id: { type: 'string', description: 'The ruling id to withdraw' },
        reason: { type: 'string', description: 'Why it is withdrawn (shown on the board)' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['ruling_id'],
    },
  },
  {
    name: 'memda_program_adopt',
    description: 'Adopt an EXISTING session into the program as a lane TL (EM only, /ctm:sa adopt), so a session the owner started by hand joins the board. The session is not relaunched, retitled or moved. When the session\'s machine is stopped or unreachable the refusal is machine_unreachable and carries continue_locally_available — false when this machine could not measure it, otherwise {ok, reason}: if ok is true, the source session has a cached conversation HERE and the owner may start the same session on this machine instead of waiting for the other one. ONLY then — and only after the OWNER has chosen to start it here — pass continue_locally:true. With ticket_id the same door REBINDS an existing lane instead of creating one: the lane you name moves to ctm_session_id, both sessions are told why, and neither is parked or killed — use it to fix a lane whose TL was duplicated.',
    inputSchema: {
      type: 'object',
      properties: {
        program_id: { type: 'string', description: 'The program to adopt the session into' },
        ctm_session_id: { type: 'string', description: 'The existing session id to adopt' },
        lane_slug: { type: 'string', description: 'Lane name for the adopted session' },
        lane_class: { type: 'string', description: 'One of design | risky | owner_facing | implementation | fanout | mechanical' },
        scope_md: { type: 'string', description: 'The EM\'s scope text for the adopted lane' },
        ticket_id: { type: 'string', description: 'Rebind THIS existing lane to ctm_session_id instead of creating a lane; lane_slug and lane_class are then ignored. Use it to fix a lane whose TL was duplicated: name the session to keep.' },
        reason: { type: 'string', description: 'Required with ticket_id: why this session keeps the lane; both sessions are told.' },
        expected_ctm_session_id: { type: 'string', description: 'Optional compare-and-swap: the session you believe holds the lane now; a mismatch is refused binding_changed.' },
        continue_locally: { type: 'boolean', description: 'Start the same session HERE, from its last cached exchange, instead of waiting for its machine — a NEW local session is forked with continued_from_session_id = source, adopted locally, and its brief lists what did NOT come across (uncommitted work, the source worktree). Use it ONLY on the OWNER\'s explicit choice, and only when the machine_unreachable refusal reported continue_locally_available.ok === true; never infer it from an unreachable machine alone. Refusals: 409 continue_source_empty (no cached conversation here), 409 continue_cwd_unavailable (no local working directory for it). The source session is NOT moved, killed or joined: it stays a plain non-member session and gets ONE notice that it was continued here.' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['program_id', 'ctm_session_id'],
    },
  },
  {
    name: 'memda_program_handin',
    description: 'Hand this lane IN to the program batch (TL of the lane only): the work is done, the focused pre-check PASSED and the branch is ahead of its base — this REPLACES running the full gate and `land submit` yourself. The integrator (code) merges the batch and runs the ONE gate on it. Refusals: lane_not_member (you are not this lane\'s TL), precheck_missing (no PASSED pre-check receipt), branch_not_ahead, lane_unknown. Returns the batch id, your position in it and when the batch closes. Git lanes only: a plain-folder lane is refused with lane_not_git.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket_id: { type: 'string', description: 'The lane ticket to hand in (your own lane)' },
        branch: { type: 'string', description: 'The branch carrying the finished work' },
        precheck: { type: 'object', description: 'The focused pre-check receipt: { command, verdict: \'PASS\', receipt_path }. A verdict other than PASS, or a missing receipt_path, is refused.', additionalProperties: true },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['ticket_id', 'branch', 'precheck'],
    },
  },
  {
    name: 'memda_program_batch_close',
    description: 'Close the program\'s open batch early (EM only), with a reason — the "GO build now" the deadline would otherwise wait for. The close rule is code-owned: a batch also closes on its own at 8 members or 30 minutes after the FIRST hand-in. Refusals: not_em, no_open_batch.',
    inputSchema: {
      type: 'object',
      properties: {
        program_id: { type: 'string', description: 'The program whose open batch should close' },
        reason: { type: 'string', description: 'Why the batch is closing early (recorded as closed_reason)' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['program_id'],
    },
  },
  {
    name: 'memda_program_batch_status',
    description: 'Read the program\'s NEWEST batch: its state, its members (ticket, branch, tip, state), the gate run and any ejected members. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        program_id: { type: 'string', description: 'The program whose batch to read' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['program_id'],
    },
  },
  {
    name: 'memda_program_usage_limit',
    description: 'READ ONLY (EM only). List the provider usage-limit episodes this box is sitting on that hold at least one lane of YOUR program: each episode\'s provider, account label, limit kind, its reset time in Pacific, and the program lanes it contains. A provider usage limit is NOT a dialog a keystroke clears — the ways out are to wait for the reset (CTM resumes the session automatically), switch account on this box (AI Providers page), or press Resume all — so CTM tells the owner ONCE per episode and this tool only reports what is open. It makes no CTM state change: nothing here resumes, switches or types anything. Pass program_id only to name a program other than the caller\'s own.',
    inputSchema: {
      type: 'object',
      properties: {
        program_id: { type: 'string', description: 'The program to read; defaults to the caller\'s own program' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: [],
    },
  },
  {
    name: 'memda_program_watch',
    description: 'Put a session on this program\'s /ctm:sa WATCH LIST (EM only): `session` is a session URL (…#session=<id>) or a session id. CTM adds it only when the OWNER named that session in this session\'s own transcript (the consent rule), so watch a session the owner just handed you — the model can never add one the owner never named. A watch is NOT membership: the session keeps its own rules, is never push-guarded because of it, and CTM sends it ONE notice saying this program now watches it and may send it session asks. Refusals: not_em | owner_words_missing | target_not_found | already_watched | watch_self | watch_is_lane.',
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'The session to watch: a URL with #session=<id>, or a session id' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['session'],
    },
  },
  {
    name: 'memda_program_unwatch',
    description: 'Take a session OFF this program\'s /ctm:sa watch list (EM only) and send it ONE notice that it is no longer watched, so it stops expecting asks. Refusals: not_em | not_watched | target_not_found.',
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'The session to unwatch: a URL with #session=<id>, or a session id' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
      required: ['session'],
    },
  },
]);

// The same four hints every other core tool carries, declared here so the frozen
// contract file only spreads them. `board` is a pure read; everything else writes one program state
// change, and `start`/`adopt` are not idempotent (CTM answers `already_member`).
const ANNOTATIONS = Object.freeze({
  memda_program_start: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  memda_program_board: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  memda_program_lane_create: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  memda_program_staffing_set: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // The per-program lane SUGGESTION. Idempotent — setting the same value twice
  // leaves the same row — and it only ever moves a number CTM already treats as advice.
  memda_program_lane_suggestion: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  memda_program_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  memda_program_lane_message: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  // The answer door settles rows ONCE — a second call on the same id refuses
  // `question_not_open` — so a retry is safe to describe, never destructive.
  memda_program_lane_answer: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // The approval door settles the pending row ONCE — a second call refuses
  // `approval_not_pending` — so a retry is safe to describe, exactly like the answer door.
  memda_program_lane_approval: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // The refusal-answer door, declared in lib/program-lane-denial-tool.js (this file is at
  // its ceiling). It settles ONE open refusal and kills nothing: an allowance authorises one call.
  ...laneDenialTool.ANNOTATIONS,
  // The hub-access door. It is NOT
  // idempotent — each decision resolves or refuses the lane's ONE registered ask, and the words it
  // rides on are the owner's own — but never destructive: the grant is the existing 1 h TTL grant,
  // revocable on the Machines page, and it is refused `no_hub_ask` once the ask is gone.
  memda_program_lane_hub_access: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  // The key door. NOT idempotent — each call is one keystroke delivered into a live TUI,
  // and a retry would send it twice — but not destructive either: the closed key set is `enter | esc |
  // up | down | tab | space | y | n | 1..9`, no key deletes anything, and the door refuses
  // (`dialog_changed`) the moment the lane stops showing the dialog the caller named.
  memda_program_lane_key: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  // The EM's follow-up door. It
  // is NOT read-only (add files a row, settle moves one) and NOT idempotent (add mints a fresh id each
  // call), but never destructive: a follow-up is a program-scoped record, its owner-question hookup is
  // the existing owner-question surface, and a second settle refuses `followup_not_open` rather than
  // overwriting anything.
  memda_program_followup: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  // lane_end now also closes the lane's session (parks it,
  // unless keep_session:true). That is a side effect on a session, but a REVERSIBLE one — the transcript
  // is kept and lane_resume reopens the same session — so destructiveHint stays false. Re-ending an
  // already-parked lane parks nothing new, so idempotentHint stays true.
  memda_program_lane_end: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // The resume door writes no state change of its own and a live lane is a no-op
  // ({state:'live'}), so it is idempotent and never destructive.
  memda_program_lane_resume: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // The program end door. Idempotent — a second call on an ended program
  // answers `already_ended:true` and writes nothing — so it is not destructive.
  memda_program_end: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  memda_program_lane_model: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // One door, four actions — `start` and `resume` change state (a repeat start is refused
  // trial_exists), `status` only reads, `end` closes. Not idempotent: end on an ended trial is refused.
  memda_program_trial: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  // The checkpoint door writes one `checkpoint_reviews` row (and launches a review
  // worker) — a local write on CTM's own trial store, not read-only and not destructive. NOT
  // idempotent: a second request while one is in flight is refused `review_in_flight`.
  memda_checkpoint_review: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  memda_program_ruling_add: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  memda_program_ruling_revoke: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  memda_program_adopt: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  // The batch doors. `batch_status` is a pure read; `handin` records one lane's
  // hand-in (idempotent per ticket — re-handing the same ticket updates its row); the EM's early
  // close is idempotent in the sense that a second call on an already-closed batch refuses.
  memda_program_handin: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  memda_program_batch_close: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  memda_program_batch_status: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // The usage-limit read. A pure read — it
  // joins CTM's open episodes with the caller's program board and writes nothing.
  memda_program_usage_limit: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // The watch doors. Both write one row state and send ONE notice; neither is
  // idempotent — CTM refuses `already_watched` on a repeat watch and `not_watched` on a repeat
  // unwatch (re-watching a removed row is the supported way back, and it updates that row).
  memda_program_watch: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  memda_program_unwatch: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
});

// CTM owns every answer body (the board, the lane launch, the report verdict, the CTM refusals), so
// these stay open objects rather than a second, drifting copy of that shape — the grant tools' rule.
const OUTPUT_SCHEMAS = Object.freeze({
  memda_program_start: { type: 'object', additionalProperties: true },
  memda_program_board: { type: 'object', additionalProperties: true },
  memda_program_lane_create: { type: 'object', additionalProperties: true },
  memda_program_staffing_set: { type: 'object', additionalProperties: true },
  // CTM owns the answer ({ok, program_id, suggestion:{value, source}}).
  memda_program_lane_suggestion: { type: 'object', additionalProperties: true },
  memda_program_report: { type: 'object', additionalProperties: true },
  memda_program_lane_message: { type: 'object', additionalProperties: true },
  // CTM owns the answer body ({ok, answered, tickets, event_ids, inbox}).
  memda_program_lane_answer: { type: 'object', additionalProperties: true },
  // CTM owns the approval body ({ok, approval_id, decision, delivered, event_id, inbox}).
  memda_program_lane_approval: { type: 'object', additionalProperties: true },
  // CTM owns the refusal answer ({ok, ticket_id, denial_id, state, event_id} / a refusal).
  ...laneDenialTool.OUTPUT_SCHEMAS,
  // CTM owns the hub-access body ({ok, decided:{machine,id,status}, said_at, row_ref} / refusal).
  memda_program_lane_hub_access: { type: 'object', additionalProperties: true },
  // CTM owns the key answer ({ok, ticket_id, sent, dialog_id, event_id, keys_sent}).
  memda_program_lane_key: { type: 'object', additionalProperties: true },
  // CTM owns the follow-up body ({ok, followup_id, reused, owner_question_id} on an add;
  // {ok, followup} on a settle; {ok, followups:[…]} on a list — or a refusal).
  memda_program_followup: { type: 'object', additionalProperties: true },
  memda_program_lane_end: { type: 'object', additionalProperties: true },
  // CTM owns the resume answer ({ok, ticket_id, state, liveness}).
  memda_program_lane_resume: { type: 'object', additionalProperties: true },
  // CTM owns the end answer ({ok, already_ended?, ended, released}).
  memda_program_end: { type: 'object', additionalProperties: true },
  memda_program_lane_model: { type: 'object', additionalProperties: true },
  // CTM owns the trial body ({ok, trial:{…}, counts:{A,B}, enrollments:[…]} / refusal).
  memda_program_trial: { type: 'object', additionalProperties: true },
  // CTM owns the checkpoint answer ({ok, review_id, tree, round, reviewer:{model,route}} / refusal).
  memda_checkpoint_review: { type: 'object', additionalProperties: true },
  memda_program_ruling_add: { type: 'object', additionalProperties: true },
  memda_program_ruling_revoke: { type: 'object', additionalProperties: true },
  memda_program_adopt: { type: 'object', additionalProperties: true },
  memda_program_handin: { type: 'object', additionalProperties: true },
  memda_program_batch_close: { type: 'object', additionalProperties: true },
  memda_program_batch_status: { type: 'object', additionalProperties: true },
  // The tool owns its own join body ({ok, program_id, episodes:[{…,lanes:[…]}]}).
  memda_program_usage_limit: { type: 'object', additionalProperties: true },
  // CTM owns the watch answer ({ctm_session_id, title} / {removed:true}).
  memda_program_watch: { type: 'object', additionalProperties: true },
  memda_program_unwatch: { type: 'object', additionalProperties: true },
});

const TOOL_NAMES = Object.freeze([
  'memda_program_start',
  'memda_program_board',
  'memda_program_lane_create',
  'memda_program_staffing_set',
  'memda_program_report',
  'memda_program_lane_message',
  // The EM's answer door, beside the message it is delivered as. Inserted HERE (not
  // appended) on purpose: the watch doors stay the last two entries, which a contract test pins.
  'memda_program_lane_answer',
  // The EM's approval door, beside the answer door it is modelled on.
  'memda_program_lane_approval',
  // The EM's refusal-answer door.
  'memda_program_lane_denial',
  // The EM's hub-access door, beside the
  // approval door it is modelled on (both answer a lane that is stopped on a machine-owned gate).
  'memda_program_lane_hub_access',
  // The EM's key door, beside the approval door it is modelled on (both answer a lane
  // that has stopped and is waiting on the EM, in a vocabulary CTM already owns).
  'memda_program_lane_key',
  // The EM's follow-up door,
  // beside the EM decision family it belongs to — inserted BEFORE the watch doors, which a contract test
  // pins as this list's last two entries.
  'memda_program_followup',
  'memda_program_lane_end',
  // The resume door, beside the lane end it undoes transitively (a lane that was
  // parked, not ended).
  'memda_program_lane_resume',
  // The program's own end door, beside the lane end it follows.
  'memda_program_end',
  'memda_program_lane_model',
  // The lane-trial door, beside
  // the rulings it is started on.
  'memda_program_trial',
  // The checkpoint door, beside the trial it belongs to.
  'memda_checkpoint_review',
  'memda_program_ruling_add',
  'memda_program_ruling_revoke',
  'memda_program_adopt',
  // The batch family.
  'memda_program_handin',
  'memda_program_batch_close',
  'memda_program_batch_status',
  // The per-program lane SUGGESTION, beside the lanes it governs.
  'memda_program_lane_suggestion',
  // The read-only usage-limit report, inserted BEFORE the watch doors, which a
  // contract test pins as this list's last two entries.
  'memda_program_usage_limit',
  // The /ctm:sa watch list doors.
  'memda_program_watch',
  'memda_program_unwatch',
]);

// The caller's CTM session id: the proxy-injected `parent_agent_session_id`, then the transport
// context. Never `args.session` (see the header).
function programCallerSessionId(args = {}, context = {}) {
  for (const value of [args.parent_agent_session_id, context && context.parentAgentSessionId, context && context.ctmSessionId]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** A required string argument, trimmed; throws CTM's own `caller_unresolved`-class input error. */
function requiredString(args, key) {
  const value = args && args[key];
  if (typeof value === 'string' && value.trim()) return value.trim();
  const err = new Error(`${key} is required`);
  err.code = `${key}_required`;
  throw err;
}

function callerSessionOrThrow(args, context) {
  const callerSessionId = programCallerSessionId(args, context);
  if (!callerSessionId) {
    // REPORT-worthy by construction: without an identity CTM would answer `not_em` for every door,
    // so the tool says why instead of sending a blank header the lane would misread as a refusal.
    const err = new Error('caller_unresolved: no CTM session identity for this caller; the program tools need the proxy-injected caller session id');
    err.code = 'caller_unresolved';
    throw err;
  }
  return callerSessionId;
}

function optionalString(args, key) {
  return typeof args[key] === 'string' && args[key].trim() ? args[key].trim() : undefined;
}

function optionalNumber(args, key) {
  return Number.isFinite(args[key]) ? args[key] : undefined;
}

/** POST /api/programs — the caller becomes the EM. */
async function executeProgramStart(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programStart({
    callerSessionId: callerSessionOrThrow(args, context),
    title: optionalString(args, 'title'),
    goalMd: optionalString(args, 'goal_md'),
    repos: args.repos,
    maxLanes: optionalNumber(args, 'max_lanes'),
    dailyUsd: optionalNumber(args, 'daily_usd'),
    harnesses: args.harnesses,
    machines: args.machines,
    protectedPaths: args.protected_paths,
    adoptSessionIds: args.adopt_session_ids,
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** GET /api/programs/mine/board or /api/programs/:id/board. */
async function executeProgramBoard(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programBoard({
    callerSessionId: callerSessionOrThrow(args, context),
    programId: optionalString(args, 'program_id'),
    // Forwarded only
    // when the caller supplied a real boolean, so a caller that never mentioned the field asks for the
    // full board (the client appends `compact=1` only for `true`).
    compact: typeof args.compact === 'boolean' ? args.compact : undefined,
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** The one zone for a reset time the owner reads ("PT"). */
const PACIFIC_TZ = 'America/Los_Angeles';

/** The episode's reset instant as Pacific wall-clock ("Sun Nov 30, 11:00 AM"), or null. PURE. */
function pacificResetText(resetsAtMs) {
  const ms = Number(resetsAtMs);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: PACIFIC_TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(new Date(ms));
  } catch {
    return null; // expected: an unreadable timestamp renders as "unknown" in the tool's own text
  }
}

/**
 * GET /api/usage-limit/episodes joined with the caller's program board. READ ONLY —
 * two reads, no CTM state change. Each returned episode holds ONLY the lanes of THIS program (matched on
 * the episode session's `ctmSessionId` against the lane's `ctm_session_id`), so an episode that happens
 * to hold other programs' sessions is not this caller's business and is dropped whole.
 */
async function executeProgramUsageLimit(ctmContextClient, args = {}, context = {}) {
  const callerSessionId = callerSessionOrThrow(args, context);
  const programId = optionalString(args, 'program_id');
  const timeoutMs = Number(args.timeout_ms) || 30000;
  const episodesRead = await ctmContextClient.usageLimitEpisodes({ timeoutMs });
  const board = await ctmContextClient.programBoard({ callerSessionId, programId, compact: false, timeoutMs });
  const laneBySession = new Map();
  for (const lane of Array.isArray(board && board.lanes) ? board.lanes : []) {
    if (lane && typeof lane.ctm_session_id === 'string' && lane.ctm_session_id) laneBySession.set(lane.ctm_session_id, lane);
  }
  const episodes = [];
  for (const episode of Array.isArray(episodesRead && episodesRead.episodes) ? episodesRead.episodes : []) {
    if (!episode || typeof episode !== 'object') continue;
    const lanes = [];
    for (const session of Array.isArray(episode.sessions) ? episode.sessions : []) {
      const lane = session && session.ctmSessionId ? laneBySession.get(String(session.ctmSessionId)) : null;
      if (!lane) continue;
      lanes.push({
        ticket_id: lane.ticket_id,
        slug: lane.slug === undefined ? null : lane.slug,
        title: lane.title === undefined ? null : lane.title,
        ctm_session_id: lane.ctm_session_id,
        kind: session.kind === undefined ? null : session.kind,
        state: session.state === undefined ? null : session.state,
      });
    }
    if (!lanes.length) continue;
    episodes.push({
      episode_key: episode.key === undefined ? null : episode.key,
      provider_id: episode.providerId === undefined ? null : episode.providerId,
      account_label: episode.accountLabel === undefined ? null : episode.accountLabel,
      limit_kind: episode.limitKind === undefined ? null : episode.limitKind,
      resets_at: Number.isFinite(Number(episode.resetsAtMs)) ? Number(episode.resetsAtMs) : null,
      // The Pacific rendering, beside the raw instant; null when the provider printed no readable reset.
      resets_at_pacific: pacificResetText(episode.resetsAtMs),
      lanes,
    });
  }
  const boardProgramId = board && board.program && board.program.id ? String(board.program.id) : null;
  return { ok: true, program_id: boardProgramId || programId || null, episodes };
}

/** POST /api/programs/:id/lanes. */
async function executeProgramLaneCreate(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programLaneCreate({
    callerSessionId: callerSessionOrThrow(args, context),
    // program_id is OPTIONAL — '' = "not in a program yet"; CTM promotes the caller to EM in place before creating the lane (its `program.promoted` event names this). The caller identity is the proxy's, never an argument.
    programId: optionalString(args, 'program_id') || '',
    slug: requiredString(args, 'slug'),
    title: optionalString(args, 'title'),
    laneClass: requiredString(args, 'lane_class'),
    whySession: requiredString(args, 'why_session'),
    scopeMd: requiredString(args, 'scope_md'),
    sourceMd: requiredString(args, 'source_md'),
    // repo_root is OPTIONAL — '' when the
    // caller named no folder, and CTM decides (a fresh folder it owns). Never refused here.
    repoRoot: optionalString(args, 'repo_root') || '',
    harness: optionalString(args, 'harness'),
    machine: optionalString(args, 'machine'),
    modelTier: optionalString(args, 'model_tier'),
    overrideReason: optionalString(args, 'override_reason'),
    // The lane's
    // review policy OVERRIDE, forwarded only when the caller supplied it, so a create that never
    // mentions it posts exactly the pre-change body; CTM resolves the default and owns the refusals
    // (invalid_request for an unknown value, and for 'none' on an economy lane with no override_reason).
    reviewPolicy: optionalString(args, 'review_policy'),
    // The PER-LANE, owner-stated model request and what this lane needs. Forwarded only when the
    // caller supplied them, so a create that names neither posts byte-for-byte the previous body.
    // CTM owns every refusal (owner_said_required without the owner's words; needs_invalid for a
    // need outside the closed set) and records the stated choice on the lane alone — it never writes
    // staffing_defaults.
    model: optionalString(args, 'model'),
    ownerSaid: optionalString(args, 'owner_said'),
    needs: Array.isArray(args.needs) ? args.needs.map((need) => String(need)) : undefined,
    // The declared scope — forwarded ONLY when the caller supplied an array, so a
    // create that names none posts exactly the pre-change body; the client then omits the key for an empty
    // array. CTM owns the rule (an economy lead with no scope is refused economy_not_allowed/
    // scope_paths_required; a protected path is refused protected_path).
    scopePaths: Array.isArray(args.scope_paths) ? args.scope_paths.map((p) => String(p)) : undefined,
    // The declared work type and, for `transform`, the command that reproduces the change. Each is forwarded
    // ONLY when the caller supplied it, so a create that names neither posts byte-for-byte the pre-change
    // body; CTM owns the level decision and every refusal (`invalid_request`, field work_type | scope_paths
    // | transform_cmd).
    workType: optionalString(args, 'work_type'),
    transformCmd: optionalString(args, 'transform_cmd'),
    // The two
    // declared NATURE fields, forwarded ONLY when the caller supplied them, so a create that names neither
    // posts byte-for-byte the pre-change call; CTM owns the validation and every refusal
    // (`invalid_request`, field judgement_kinds | recipe_ref).
    judgementKinds: Array.isArray(args.judgement_kinds) ? args.judgement_kinds.map((kind) => String(kind)) : undefined,
    recipeRef: optionalString(args, 'recipe_ref'),
    // Forwarded only when the caller supplied it, so a create that never
    // mentions the field posts exactly the original body.
    overSuggestionSaid: optionalString(args, 'over_suggestion_said'),
    // The one-call handover — forwarded ONLY when the caller
    // supplied an object, so a create that names no workspace posts exactly the previous body. CTM owns
    // every refusal (adopt_invalid | adopt_not_a_worktree | adopt_is_repo_root | adopt_owned_by_lane |
    // adopt_branch_unknown) and the whole adopt behaviour.
    adopt: args.adopt && typeof args.adopt === 'object' && !Array.isArray(args.adopt) ? args.adopt : undefined,
    // The definition of done at handoff — forwarded ONLY when
    // the caller supplied an array, so a create that names no criteria posts exactly the legacy body.
    // The bounds (≤ 8 lines, ≤ 200 chars each) and the refusal are CTM's
    // (packages/ctm/lib/program/lane-criteria.js#parseDoneCriteria).
    doneCriteria: Array.isArray(args.done_criteria) ? args.done_criteria.map((line) => String(line)) : undefined,
    // The open follow-up this lane
    // fulfils — forwarded only when supplied, so a create that names none posts the previous body.
    followsUp: optionalString(args, 'follows_up'),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** PUT /api/programs/staffing. */
async function executeProgramStaffingSet(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programStaffingSet({
    callerSessionId: callerSessionOrThrow(args, context),
    role: requiredString(args, 'role'),
    harness: requiredString(args, 'harness'),
    model: requiredString(args, 'model'),
    effort: optionalString(args, 'effort'),
    route: optionalString(args, 'route'),
    said: typeof args.said === 'string' ? args.said : undefined,
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** POST /api/programs/lanes/:ticket/report. */
async function executeProgramReport(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programReport({
    callerSessionId: callerSessionOrThrow(args, context),
    state: requiredString(args, 'state'),
    summary: typeof args.summary === 'string' ? args.summary : undefined,
    waitingOn: args.waiting_on,
    push: args.push && typeof args.push === 'object' ? args.push : undefined,
    question: optionalString(args, 'question'),
    // The propose-and-proceed contract, forwarded only as the caller wrote them, so
    // a report that carries none of them is byte-for-byte the previous request body.
    defaultChoice: optionalString(args, 'default'),
    blocking: typeof args.blocking === 'boolean' ? args.blocking : undefined,
    blockingReason: optionalString(args, 'blocking_reason'),
    decision: args.decision && typeof args.decision === 'object' ? args.decision : undefined,
    withdrawQuestionIds: Array.isArray(args.withdraw_question_ids) ? args.withdraw_question_ids.map((id) => String(id)) : undefined,
    landingJobId: optionalString(args, 'landing_job_id'),
    // The definition of done played back —
    // `ack_criteria` on the first report, `criteria:[{id, met, evidence}]` on the ready one. Each is
    // forwarded only as the caller wrote it, so a report carrying neither is byte-for-byte the
    // previous request; CTM owns both refusals (`invalid_request`, field `criteria`).
    ackCriteria: typeof args.ack_criteria === 'boolean' ? args.ack_criteria : undefined,
    criteria: Array.isArray(args.criteria) ? args.criteria : undefined,
    // The corrections this report answers. Forwarded only as
    // the caller wrote it, so a report that names none posts exactly the legacy body; the bound (≤ 20
    // non-empty ids) and the refusal are CTM's (lib/program/lane-message-kind.js#reportAckIds).
    ack: Array.isArray(args.ack) ? args.ack.map((id) => String(id)) : undefined,
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** POST /api/programs/lanes/:ticket/message. */
async function executeProgramLaneMessage(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programLaneMessage({
    callerSessionId: callerSessionOrThrow(args, context),
    ticketId: requiredString(args, 'ticket_id'),
    text: requiredString(args, 'text'),
    // The typed kind, forwarded only as the caller
    // wrote it — a message that names no kind posts exactly the previous body, and CTM defaults it to
    // `info`. An unknown value is CTM's refusal (invalid_request, field `kind`).
    kind: optionalString(args, 'kind'),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/**
 * POST /api/programs/mine/lane-answer — EM only. The program is the
 * CALLER's own: the question ids name it, so no program id rides this call.
 */
async function executeProgramLaneAnswer(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programLaneAnswer({
    callerSessionId: callerSessionOrThrow(args, context),
    questionIds: Array.isArray(args.question_ids) ? args.question_ids.map((id) => String(id)) : [],
    answer: requiredString(args, 'answer'),
    overridesDefault: args.overrides_default === true ? true : (args.overrides_default === false ? false : undefined),
    decidedBy: optionalString(args, 'decided_by'),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/**
 * POST /api/programs/mine/lane-approval — EM only. The approval id names
 * the caller's own program, like lane-answer above.
 */
async function executeProgramLaneApproval(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programLaneApproval({
    callerSessionId: callerSessionOrThrow(args, context),
    ticketId: requiredString(args, 'ticket_id'),
    approvalId: requiredString(args, 'approval_id'),
    decision: requiredString(args, 'decision'),
    note: optionalString(args, 'note'),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/**
 * POST /api/programs/mine/lane-hub-access — EM only. The ticket names the caller's own program, like
 * lane-answer and lane-approval above; `quote` is the OWNER's own words from this session — CTM decides
 * only when they name the serving machine (or the ask's #ref), so the EM's say-so alone is refused.
 */
async function executeProgramLaneHubAccess(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programLaneHubAccess({
    callerSessionId: callerSessionOrThrow(args, context),
    ticketId: requiredString(args, 'ticket_id'),
    decision: requiredString(args, 'decision'),
    quote: requiredString(args, 'quote'),
    machine: optionalString(args, 'machine'),
    ttlSec: Number(args.ttl_sec) || undefined,
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/**
 * POST /api/programs/mine/lane-key — EM only. The ticket names the
 * caller's own program, like lane-answer and lane-approval above; the dialog_id fences the write on
 * the dialog the caller actually read, and CTM re-reads the lane before sending anything.
 */
async function executeProgramLaneKey(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programLaneKey({
    callerSessionId: callerSessionOrThrow(args, context),
    ticketId: requiredString(args, 'ticket_id'),
    dialogId: requiredString(args, 'dialog_id'),
    key: requiredString(args, 'key'),
    note: optionalString(args, 'note'),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/**
 * POST /api/programs/mine/followups — EM only. ONE door, three actions, on the CALLER's own program: the body names no program id,
 * so CTM resolves it from the caller's EM membership row (like lane-answer above). Every field is
 * forwarded only when the caller supplied it, so the wire shape of, say, a bare `{action:'list'}` call
 * is exactly that; CTM owns every refusal (not_em | invalid_request | followup_unknown |
 * followup_not_open | owner_dismiss_via_question) and relays it verbatim through programPost.
 */
async function executeProgramFollowup(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programFollowup({
    callerSessionId: callerSessionOrThrow(args, context),
    action: requiredString(args, 'action'),
    kind: optionalString(args, 'kind'),
    text: optionalString(args, 'text'),
    needsOwner: typeof args.needs_owner === 'boolean' ? args.needs_owner : undefined,
    ticketId: optionalString(args, 'ticket_id'),
    followupId: optionalString(args, 'followup_id'),
    state: optionalString(args, 'state'),
    successorTicketId: optionalString(args, 'successor_ticket_id'),
    note: optionalString(args, 'note'),
    ownerWords: optionalString(args, 'owner_words'),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** POST /api/programs/lanes/:ticket/end.
 *  The end closes the lane's session by parking it; `keep_session:true` keeps it running. Forwarded
 *  only when the caller supplied a real boolean, so a caller that never mentioned the field posts the
 *  legacy body byte-for-byte. `accept_unverified_reason` is the gate's
 *  own field — forwarded only when supplied, so the legacy body is unchanged. */
async function executeProgramLaneEnd(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programLaneEnd({
    callerSessionId: callerSessionOrThrow(args, context),
    ticketId: requiredString(args, 'ticket_id'),
    // The AMEND door: unlanded_ack with NO outcome settles an ALREADY-ENDED lane (CTM amends the ended
    // record). Everywhere else outcome stays required, with the same `outcome_required` error as before.
    outcome: args.unlanded_ack === undefined || args.unlanded_ack === null ? requiredString(args, 'outcome') : optionalString(args, 'outcome'),
    reason: optionalString(args, 'reason'),
    keepSession: typeof args.keep_session === 'boolean' ? args.keep_session : undefined,
    acceptUnverifiedReason: optionalString(args, 'accept_unverified_reason'),
    // The lane's own words for why it stopped, forwarded verbatim and NOT validated here — CTM refuses
    // `drop_cause_required` (program-ops.js) and records the cause on the lane's outcome record. Added
    // only when the caller supplied it, so an end that names no cause calls the client exactly as before.
    ...(args.drop_cause === undefined ? {} : { dropCause: optionalString(args, 'drop_cause') }),
    // The next step
    // (an object → files a follow-up) and its waiver (a string), forwarded only when supplied so an end
    // that names neither posts exactly the previous body. CTM owns the gate (next_step_required).
    ...(args.next_step === undefined ? {} : { nextStep: args.next_step }),
    ...(args.next_step_waiver === undefined ? {} : { nextStepWaiver: optionalString(args, 'next_step_waiver') }),
    ...(args.unlanded_ack === undefined ? {} : { unlandedAck: args.unlanded_ack }), // Only when supplied; CTM validates
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** POST /api/programs/lanes/:ticket/resume — EM only. */
async function executeProgramLaneResume(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programLaneResume({
    callerSessionId: callerSessionOrThrow(args, context),
    ticketId: requiredString(args, 'ticket_id'),
    // The owner's own words, when reopening an ended lane at or over the
    // suggestion. Absent -> the original call, and the refusal stands.
    overSuggestionSaid: optionalString(args, 'over_suggestion_said'),
    // The EM's own next instruction for the lane it is bringing back. Spread only when a message was
    // supplied, so a bare resume is the EXACT previous call (`'message' in args === false`), not one
    // carrying `message: undefined`.
    ...(optionalString(args, 'message') === undefined ? {} : { message: optionalString(args, 'message') }),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/**
 * PUT /api/programs/:id/lane-suggestion (the program's EM, or the owner).
 * `max_lanes` rides the body even when it is null (null is "clear this program's value", not "absent"),
 * so the coercion differs from every optional field in this file on purpose.
 */
async function executeProgramLaneSuggestion(ctmContextClient, args = {}, context = {}) {
  const programId = optionalString(args, 'program_id');
  return ctmContextClient.programLaneSuggestion({
    callerSessionId: callerSessionOrThrow(args, context),
    programId,
    maxLanes: args.max_lanes === null ? null : Number(args.max_lanes),
    said: requiredString(args, 'said'),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** POST /api/programs/mine/end — EM only; the caller's own program,
 *  never a body field, and no session is killed by this call. */
async function executeProgramEnd(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programEnd({
    callerSessionId: callerSessionOrThrow(args, context),
    outcome: requiredString(args, 'outcome'),
    reason: requiredString(args, 'reason'),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** POST /api/programs/:id/trial — EM only, four actions. */
async function executeProgramTrial(ctmContextClient, args = {}, context = {}) {
  // The action is REQUIRED and validated here (CTM re-validates and owns `invalid_request`), and every
  // field rides the body only when the caller supplied it — so `status`, and a `resume`/`end` that name
  // no option, post a body of exactly what they meant and nothing else.
  return ctmContextClient.programTrial({
    callerSessionId: callerSessionOrThrow(args, context),
    programId: requiredString(args, 'program_id'),
    action: requiredString(args, 'action'),
    title: optionalString(args, 'title'),
    armBModel: optionalString(args, 'arm_b_model'),
    reviewerModel: optionalString(args, 'reviewer_model'),
    reviewerRoute: optionalString(args, 'reviewer_route'),
    basisRulingId: optionalString(args, 'basis_ruling_id'),
    allocation: optionalString(args, 'allocation'),
    targetPerArm: Number.isFinite(args.target_per_arm) ? args.target_per_arm : undefined,
    ownerSaid: typeof args.owner_said === 'string' ? args.owner_said : undefined,
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** POST /api/lane-trials/checkpoint — any session; CTM decides by caller. */
async function executeCheckpointReview(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.checkpointReview({
    callerSessionId: callerSessionOrThrow(args, context),
    kind: requiredString(args, 'kind'),
    // plan_md rides the body only when the caller supplied it; `note` likewise.
    planMd: typeof args.plan_md === 'string' ? args.plan_md : undefined,
    note: optionalString(args, 'note'),
    // The lead's report file whose work-ledger block the reviewer gets. Rides the
    // body only when the caller supplied it, exactly like plan_md/note.
    ledgerPath: typeof args.ledger_path === 'string' ? args.ledger_path : undefined,
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** POST /api/programs/:id/rulings. */
async function executeProgramRulingAdd(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programRulingAdd({
    callerSessionId: callerSessionOrThrow(args, context),
    programId: requiredString(args, 'program_id'),
    scope: requiredString(args, 'scope'),
    textVerbatim: requiredString(args, 'text_verbatim'),
    // Required, so a missing context is refused here rather than filed as an
    // unexplained quote.
    context: requiredString(args, 'context'),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** POST /api/programs/rulings/:id/revoke. */
async function executeProgramRulingRevoke(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programRulingRevoke({
    callerSessionId: callerSessionOrThrow(args, context),
    rulingId: requiredString(args, 'ruling_id'),
    reason: optionalString(args, 'reason'),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** POST /api/programs/:id/adopt. */
async function executeProgramAdopt(ctmContextClient, args = {}, context = {}) {
  // A `ticket_id` selects REBIND
  // mode — the lane already exists, so `lane_slug`/`lane_class` are neither required nor sent. Create
  // mode keeps today's required-field refusals AND its exact argument object (the spread adds nothing).
  const rebindTicketId = optionalString(args, 'ticket_id');
  return ctmContextClient.programAdopt({
    callerSessionId: callerSessionOrThrow(args, context),
    programId: requiredString(args, 'program_id'),
    ctmSessionId: requiredString(args, 'ctm_session_id'),
    laneSlug: rebindTicketId ? undefined : requiredString(args, 'lane_slug'),
    laneClass: rebindTicketId ? undefined : requiredString(args, 'lane_class'),
    ...(rebindTicketId
      ? {
        ticketId: rebindTicketId,
        reason: optionalString(args, 'reason'),
        expectedCtmSessionId: optionalString(args, 'expected_ctm_session_id'),
      }
      : {}),
    scopeMd: typeof args.scope_md === 'string' ? args.scope_md : undefined,
    // Passed through ONLY as the caller wrote it — the schema above, and the /ctm:sa
    // skill text, say the EM sets it on the owner's explicit choice and never on its own. The `=== true`
    // normalisation keeps a caller that omits it (or sends false) identical to the previous request body.
    continueLocally: args.continue_locally === true ? true : undefined,
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** POST /api/programs/lanes/:ticket/model — EM only, applied at the next
 *  report boundary; never mid-turn). */
async function executeProgramLaneModel(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programLaneModel({
    callerSessionId: callerSessionOrThrow(args, context),
    ticketId: requiredString(args, 'ticket_id'),
    tier: requiredString(args, 'tier'),
    reason: requiredString(args, 'reason'),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** POST /api/programs/lanes/:ticket/handin — the lane's TL only. */
async function executeProgramHandin(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programHandin({
    callerSessionId: callerSessionOrThrow(args, context),
    ticketId: requiredString(args, 'ticket_id'),
    branch: requiredString(args, 'branch'),
    precheck: args.precheck,
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** POST /api/programs/:id/batch/close — EM only, an early close. */
async function executeProgramBatchClose(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programBatchClose({
    callerSessionId: callerSessionOrThrow(args, context),
    programId: requiredString(args, 'program_id'),
    reason: optionalString(args, 'reason'),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** GET /api/programs/:id/batch — the program's newest batch. */
async function executeProgramBatchStatus(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programBatchStatus({
    callerSessionId: callerSessionOrThrow(args, context),
    programId: requiredString(args, 'program_id'),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** POST /api/programs/mine/watches — EM only; CTM checks the owner named the session. */
async function executeProgramWatch(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programWatch({
    callerSessionId: callerSessionOrThrow(args, context),
    session: requiredString(args, 'session'),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

/** DELETE /api/programs/mine/watches/:sessionId — EM only; one program.unwatch notice. */
async function executeProgramUnwatch(ctmContextClient, args = {}, context = {}) {
  return ctmContextClient.programUnwatch({
    callerSessionId: callerSessionOrThrow(args, context),
    session: requiredString(args, 'session'),
    timeoutMs: Number(args.timeout_ms) || 30000,
  });
}

// mcp-server.js's ONE dispatch row: the eleven names share this table rather than eleven case labels,
// which keeps the frozen file's growth to a single line.
const PROGRAM_TOOL_EXECUTORS = Object.freeze({

  memda_program_start: executeProgramStart,
  memda_program_board: executeProgramBoard,
  memda_program_lane_create: executeProgramLaneCreate,
  memda_program_staffing_set: executeProgramStaffingSet,
  memda_program_report: executeProgramReport,
  memda_program_lane_message: executeProgramLaneMessage,
  // The EM's answer door, one row like every other door in this family.
  memda_program_lane_answer: executeProgramLaneAnswer,
  // The EM's approval door, one row like every other door in this family.
  memda_program_lane_approval: executeProgramLaneApproval,
  // The EM's refusal-answer door, in its own module (this file is at its ceiling).
  ...laneDenialTool.LANE_DENIAL_TOOL_EXECUTORS,
  // The EM's hub-access door, one row like
  // every other door in this family.
  memda_program_lane_hub_access: executeProgramLaneHubAccess,
  // The EM's key door, one row like every other door in this family.
  memda_program_lane_key: executeProgramLaneKey,
  // The EM's follow-up door, one
  // row like every other door in this family.
  memda_program_followup: executeProgramFollowup,
  memda_program_lane_end: executeProgramLaneEnd,
  // Wakes a parked lane so it can receive messages.
  memda_program_lane_resume: executeProgramLaneResume,
  // The per-program lane SUGGESTION, one row like every other program door.
  memda_program_lane_suggestion: executeProgramLaneSuggestion,
  // Ends the program itself.
  memda_program_end: executeProgramEnd,
  memda_program_lane_model: executeProgramLaneModel,
  // The lane-trial door, one row like every other door in this family.
  memda_program_trial: executeProgramTrial,
  // The checkpoint door, one row like every other door in this family.
  memda_checkpoint_review: executeCheckpointReview,
  memda_program_ruling_add: executeProgramRulingAdd,
  memda_program_ruling_revoke: executeProgramRulingRevoke,
  memda_program_adopt: executeProgramAdopt,
  // The batch family.
  memda_program_handin: executeProgramHandin,
  memda_program_batch_close: executeProgramBatchClose,
  memda_program_batch_status: executeProgramBatchStatus,
  // The read-only usage-limit report, one row like every other door in this family.
  memda_program_usage_limit: executeProgramUsageLimit,
  // The /ctm:sa watch list doors.
  memda_program_watch: executeProgramWatch,
  memda_program_unwatch: executeProgramUnwatch,
});

function runProgramTool(name, args = {}, context = {}, ctmContextClient = null) {
  const executor = PROGRAM_TOOL_EXECUTORS[name];
  if (!executor) throw new Error(`unknown program tool: ${name}`);
  return executor(ctmContextClient || require('../memory/ctm-context-client'), args, context);
}

module.exports = {
  TOOL_NAMES,
  TOOLS,
  ANNOTATIONS,
  OUTPUT_SCHEMAS,
  PROGRAM_TOOL_EXECUTORS,
  programCallerSessionId,
  runProgramTool,
  executeProgramStart,
  executeProgramBoard,
  executeProgramUsageLimit,
  executeProgramLaneCreate,
  executeProgramStaffingSet,
  executeProgramReport,
  executeProgramLaneMessage,
  executeProgramLaneAnswer,
  executeProgramLaneDenial: laneDenialTool.executeProgramLaneDenial, // Declared in lib/program-lane-denial-tool.js
  executeProgramLaneKey,
  executeProgramFollowup,
  executeProgramLaneEnd,
  executeProgramLaneResume,
  executeProgramLaneSuggestion,
  executeProgramEnd,
  executeProgramLaneModel,
  executeProgramRulingAdd,
  executeProgramRulingRevoke,
  executeProgramAdopt,
  executeProgramHandin,
  executeProgramBatchClose,
  executeProgramBatchStatus,
  executeProgramWatch,
  executeProgramUnwatch,
};
