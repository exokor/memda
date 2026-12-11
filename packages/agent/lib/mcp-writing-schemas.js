'use strict';

// Job-aware context + owner voice:
// the three memda_writing_* tool definitions and their output schemas. Kept out of mcp-contract.js,
// which is size-frozen; mcp-contract.js spreads WRITING_TOOLS into BASE_MCP_TOOLS.
//
// A later change moved the `memda_claim_state` tool definition and its output
// schema in here from the (now deleted) lib/mcp-claim-schemas.js, so this module is the ONE pure home
// of the memory-rule tool families: how the owner writes (`memda_writing_*`) and what the owner wants
// followed (`memda_claim_state`). Both families are declared shape-only, so a first-party consumer can
// require the vocabulary without the tool registry (the handlers live in memory/writing-pack.js and
// memory/claim-state-tool.js).

const ANY_OBJECT_SCHEMA = { type: 'object', additionalProperties: true }; // same shape as mcp-contract.js's

// The closed owner-genre vocabulary a `genre` argument is normalized onto.
const GENRE_DESCRIPTION = 'Owner-prose genre: evaluation, memo, celebration, thanks, announcement, '
  + 'feedback, reply, intro, request, other. Free text (e.g. "promotion case") is normalized onto '
  + 'this vocabulary.';

// There is no constant anchor cap any more. The venue's only job is to select the
// privacy forbid list; how many facts the owner's own prose carries is learned from their sent rows.
const VENUE_DESCRIPTION = 'public selects the stricter privacy forbid list (calibration, compensation, '
  + 'health); the fact-density bar is learned from the owner\'s own sent messages, not fixed here';

// The owner-voice pack
// result. Named fields for the parts a caller reasons about; the exemplar/rule rows stay open
// objects so this schema never becomes a second, drifting copy of the memories row shape.
const VOICE_PACK_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    exemplars: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          source: { type: 'string', enum: ['accepted_final', 'sent', 'seed'] },
          genre: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          surface: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          when: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          text: { type: 'string' },
        },
      },
    },
    rules: { type: 'array', items: ANY_OBJECT_SCHEMA },
    band: { anyOf: [ANY_OBJECT_SCHEMA, { type: 'null' }] },
    fact_budget: ANY_OBJECT_SCHEMA,
    coverage: ANY_OBJECT_SCHEMA,
    // The request's own reading,
    // the user's own neutral→original pairs, and the drafting instruction that goes with them.
    register: {
      type: 'string',
      enum: ['message', 'document'],
      description: 'message for every surface except doc/card_doc, which is the document register',
    },
    genre_resolved: {
      type: 'string',
      description: 'The requested genre after normalization onto the closed owner-genre vocabulary',
    },
    pairs: {
      type: 'array',
      description: "The owner's own neutral→original pairs for this register (style-diverse, train split only); present only while the pair store is on",
      items: {
        type: 'object',
        properties: {
          neutral: { type: 'string' },
          original: { type: 'string' },
          origin: { type: 'string', description: 'synthetic | edit | correction' },
        },
        required: ['neutral', 'original', 'origin'],
      },
    },
    instruction: {
      type: 'string',
      description: 'Draft the content neutrally, then rewrite it by applying the neutral→original transformation the pairs show; keep every fact (a first draft; a revision changes only what the owner\'s feedback asks for)',
    },
    // The whole-message layer. Present only for a long-form request whose
    // serve record allows it, so both stay optional and a non-long-form pack omits them.
    message_pairs: {
      type: 'array',
      description: "The owner's whole-message pairs (a content brief and how they wrote the whole message) for this surface; present only for a long-form request whose serve verdict allows it",
      items: {
        type: 'object',
        properties: {
          neutral: { type: 'string' },
          original: { type: 'string' },
        },
        required: ['neutral', 'original'],
        additionalProperties: true,
      },
    },
    structure: {
      type: 'object',
      description: "The measured structure profile of the owner's own messages for this surface; present only for a long-form request whose serve verdict allows it",
      additionalProperties: true,
    },
  },
  required: ['exemplars', 'rules', 'band', 'fact_budget', 'coverage'],
  additionalProperties: true,
};

const VOICE_CHECK_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    metrics: ANY_OBJECT_SCHEMA,
    violations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          code: { type: 'string' },
          span: { type: 'string' },
          detail: { type: 'string' },
        },
        required: ['code', 'span', 'detail'],
        additionalProperties: true,
      },
    },
    notes: { type: 'array', items: ANY_OBJECT_SCHEMA },
    // The live writing rules for the surface the check ran for, as the
    // same rendered lines the pack renders (`writing-pack.js#renderedWritingRules`), stated first —
    // and the rule surface they were selected for. Both are present only while `MEMDA_WRITING_RULES`
    // is on; a surface no rule can govern gives an empty list and a null surface (never a default).
    rules: { type: 'array', items: { type: 'string' } },
    rule_surface: { anyOf: [{ type: 'string', enum: ['chat', 'email', 'text', 'document'] }, { type: 'null' }] },
    band: { anyOf: [ANY_OBJECT_SCHEMA, { type: 'null' }] },
    coverage: ANY_OBJECT_SCHEMA,
    // Present only when the check failed (or the
    // register score fired), and only when the pair store could answer. `index` addresses the
    // paragraph in the draft as `paragraphsOf` splits it.
    rewrite: {
      anyOf: [{
        type: 'object',
        properties: {
          instruction: { type: 'string' },
          paragraphs: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                index: { type: 'number' },
                text: { type: 'string' },
                pairs: { type: 'array', items: ANY_OBJECT_SCHEMA },
              },
              required: ['index', 'text', 'pairs'],
              additionalProperties: true,
            },
          },
        },
        required: ['instruction', 'paragraphs'],
        additionalProperties: true,
      }, { type: 'null' }],
    },
    // The deterministic revision diff plus the two judge passes.
    // Present ONLY when the caller passed `previous_draft`; a first-draft check carries no such key.
    // Both statuses are `'off'` when `MEMDA_REVISION_CHECK=0` and otherwise report
    // which pass ran (`ran` / `no_feedback` / `no_changes`) or why it did not (`judge_timeout` /
    // `judge_unavailable`). `feedback_verified` is null when the owner-turn pool was unavailable.
    // `scope_status` accepts `'no_changes'` for the normalised-identical
    // draft: nothing changed, so neither pass runs -- the same "nothing to do" value the claim pass
    // already uses, rather than a scope enum gap left as a false `ran`.
    revision: {
      type: 'object',
      properties: {
        units_before: { type: 'number' },
        units_after: { type: 'number' },
        kept: { type: 'number' },
        edited: { type: 'number' },
        removed: { type: 'number' },
        added: { type: 'number' },
        moved: { type: 'number' },
        changes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['edited', 'removed', 'added', 'moved'] },
              before: { anyOf: [{ type: 'number' }, { type: 'null' }] },
              after: { anyOf: [{ type: 'number' }, { type: 'null' }] },
            },
            required: ['op', 'before', 'after'],
            additionalProperties: true,
          },
        },
        scope_status: {
          type: 'string',
          enum: ['ran', 'judge_timeout', 'judge_unavailable', 'no_feedback', 'no_changes', 'off'],
        },
        claims_status: {
          type: 'string',
          enum: ['ran', 'judge_timeout', 'judge_unavailable', 'no_changes', 'off'],
        },
        feedback_verified: { anyOf: [{ type: 'boolean' }, { type: 'null' }] },
        targets: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              unit: { type: 'number' },
              intent: { type: 'string' },
              quote: { type: 'string' },
            },
            required: ['unit', 'intent', 'quote'],
            additionalProperties: true,
          },
        },
        global: { type: 'array', items: { type: 'string' } },
        adds: { type: 'number' },
        findings: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              code: { type: 'string', enum: ['revision_out_of_scope', 'claim_unsupported'] },
              severity: { type: 'string', enum: ['blocking', 'advisory'] },
              unit_before: { anyOf: [{ type: 'number' }, { type: 'null' }] },
              unit_after: { anyOf: [{ type: 'number' }, { type: 'null' }] },
              previous_text: { type: 'string' },
              claim: { type: 'string' },
              nearest_quote: { type: 'string' },
              quote_verified: { type: 'boolean' },
              disputed: { type: 'boolean' },
            },
            required: [
              'code', 'severity', 'unit_before', 'unit_after', 'previous_text', 'claim',
              'nearest_quote', 'quote_verified', 'disputed',
            ],
            additionalProperties: true,
          },
        },
        notice: { type: 'string' },
      },
      required: [
        'units_before', 'units_after', 'kept', 'edited', 'removed', 'added', 'moved', 'changes',
        'scope_status', 'claims_status', 'feedback_verified', 'targets', 'global', 'adds',
        'findings', 'notice',
      ],
      additionalProperties: true,
    },
    // The source comparison. `evidence_notice` is the FIRST key of the result when it
    // is present, so a client that hands the model only `structuredContent` still shows it.
    evidence_notice: { type: 'string' },
    evidence: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['ran', 'no_sources', 'skipped', 'off', 'corpus_unavailable', 'judge_unavailable', 'judge_timeout'],
        },
        // Which branch produced a non-`ran` status -- a closed prefix (`no_caller_session`,
        // `fetch_threw:<code>`, `corpus_not_ok:<reason>`, `malformed`) and '' for every other status.
        reason: { type: 'string' },
        // false iff a blocking finding is not disputed.
        ok: { type: 'boolean' },
        findings: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              code: {
                type: 'string',
                enum: [
                  'contradicted_by_source', 'contradiction_unverified', 'absence_contradicted',
                  'absence_unsupported', 'quantity_not_in_sources',
                ],
              },
              severity: { type: 'string', enum: ['blocking', 'advisory'] },
              claim: { type: 'string' },
              quote: { type: 'string' },
              quote_verified: { type: 'boolean' },
              source: { type: 'string', description: 'Passage id plus its tool label; empty when no passage holds the quote' },
              disputed: { type: 'boolean' },
            },
            required: ['code', 'severity', 'claim', 'quote', 'quote_verified', 'source', 'disputed'],
            additionalProperties: true,
          },
        },
        unused_source_facts: {
          type: 'array',
          items: {
            type: 'object',
            properties: { quote: { type: 'string' }, source: { type: 'string' } },
            required: ['quote', 'source'],
            additionalProperties: true,
          },
        },
        sources: {
          type: 'object',
          properties: {
            passages: { type: 'number' },
            chars: { type: 'number' },
            authored_excluded: { type: 'number' },
            files: { type: 'number' },
            bytes: { type: 'number' },
          },
          required: ['passages', 'chars', 'authored_excluded', 'files', 'bytes'],
          additionalProperties: true,
        },
        // lib/linked-coverage.js buildCoverage: { anchor, shape: 'composite', fetched, complete, gaps }.
        coverage: ANY_OBJECT_SCHEMA,
      },
      required: ['status', 'ok', 'findings', 'unused_source_facts', 'sources', 'coverage'],
      additionalProperties: true,
    },
  },
  required: ['ok', 'metrics', 'violations', 'notes', 'band', 'coverage'],
  additionalProperties: true,
};

const VOICE_RECORD_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    duplicate: { type: 'boolean' },
    code: { type: 'string' },
    detail: { type: 'string' },
  },
  required: ['ok'],
  additionalProperties: true,
};

// The writing-rule tool's
// result. One open object carries all three actions (a stored rule, a pending request, a removal and
// a typed refusal), so this is deliberately not a strict `anyOf`: `ok` is the only required key and
// the branch-specific fields ride beside it exactly as the handler returns them.
const WRITING_RULE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    status: { type: 'string', enum: ['live', 'not_shown', 'pending_proof'] },
    applies_to: { type: 'string', enum: ['chat', 'email', 'text', 'document', 'all'] },
    code: { type: 'string' },
    rules: { type: 'array', items: { type: 'object', additionalProperties: true } },
    // Why a `set` is not stored YET — the text is in none of the calling session's retained
    // human prompts, so the request waits as a pending item and a later call promotes it.
    detail: { type: 'string', enum: ['not_in_retained_prompts'] },
    // The pending item a full list had to give up to accept this one (its `pending:` id),
    // so an eviction is reported, never silent.
    evicted: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    // The daily job's own stamp, returned exactly as the brain's key-value store holds it (an object
    // or a plain string), or null when the job has not run.
    last_run: { anyOf: [ANY_OBJECT_SCHEMA, { type: 'string' }, { type: 'null' }] },
  },
  required: ['ok'],
  additionalProperties: true,
};

// The routing-rule tool's result, shaped exactly
// like WRITING_RULE_OUTPUT_SCHEMA — `ok` is the only required key and the branch-specific fields
// (a stored rule, the list, a removal, a typed refusal) ride beside it as the handler returns them.
const ROUTING_RULE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    key: { type: 'string' },
    status: { type: 'string', enum: ['live', 'not_shown', 'retracted'] },
    code: { type: 'string' },
    duplicate: { type: 'boolean' },
    rule: { anyOf: [ANY_OBJECT_SCHEMA, { type: 'null' }] },
    rules: { type: 'array', items: { type: 'object', additionalProperties: true } },
  },
  required: ['ok'],
  additionalProperties: true,
};

const WRITING_TOOLS = [
  {
    // The owner-voice pack.
    // Exemplars are the owner's own words (never an assistant's), rules carry the owner's correction
    // as their evidence, and the pack always states its fact budget.
    name: 'memda_writing_pack',
    description: "Return the owner's voice pack for writing as them: the owner's own neutral→original pairs for the request's register (with the drafting instruction that goes with them), whole owner-authored exemplars for a genre/surface, the owner's voice rules, the metric band they sit in, and the fact budget for the venue. Use before drafting any message the owner will send or post as themselves.",
    inputSchema: {
      type: 'object',
      properties: {
        genre: { type: 'string', description: GENRE_DESCRIPTION },
        surface: { type: 'string', description: 'Where it is sent: slack, slack_thread, slack_dm, imessage, sms, email, card_doc, chat, doc' },
        venue: { type: 'string', enum: ['public', 'private'], description: VENUE_DESCRIPTION },
        recipient: { type: 'string', description: 'Recipient name; their name is kept, other names are replaced with [recipient]' },
        k: { type: 'number', description: 'Number of exemplars (default 5, max 8)' },
        budget: { type: 'number', description: 'Character budget for the exemplar text (default 4000, clamped 1000..8000)' },
        // The whole-message layer's two optional args. Both are optional,
        // so a caller that omits them gets the sentence-layer pack exactly as before.
        length: { type: 'string', enum: ['long'], description: "Set to 'long' to force the whole-message layer for this request, whatever the surface's measured long-form share; the layer still appears only when the message eval has recorded a serve verdict for the surface" },
        content: { type: 'string', description: "the drafter's own content, used only to rank message pairs" },
      },
      required: ['genre', 'surface'],
    },
  },
  {
    // The write door. It refuses unless the owner's own words back the row.
    name: 'memda_writing_record',
    description: "Record owner voice evidence: an accepted final ('accepted_final'), a 'rule' the owner stated about their own voice, or revoke an existing voice row ('revoke'). Refused unless evidence_quote is text the owner actually wrote.",
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['accepted_final', 'rule', 'revoke'], description: 'What to record' },
        text: { type: 'string', description: 'The exemplar text, or the rule text (not required for revoke)' },
        rule_kind: { type: 'string', enum: ['do', 'dont'], description: "For kind='rule': a 'dont' (default) or a 'do'" },
        genre: { type: 'string', description: `Genre the row belongs to. ${GENRE_DESCRIPTION}` },
        surface: { type: 'string', description: 'Surface the exemplar was sent on' },
        venue: { type: 'string', description: 'public or private' },
        recipient: { type: 'string', description: 'Recipient of the recorded message' },
        evidence_quote: { type: 'string', description: "The owner's own words that justify this row (at least 8 characters)" },
        draft_ref: { type: 'string', description: 'Reference to the draft this accepted final came from' },
        model: { type: 'string', description: 'Model that produced the draft' },
        session_id: { type: 'string', description: 'CTM session id, used to check the quote against the user prompts of that session' },
        target_id: { type: 'string', description: "For kind='revoke': the voice row id to revoke" },
        avoid: { type: 'array', items: { type: 'string' }, description: "For kind='rule': phrases the owner never uses (max 10, each 80 characters); memda_writing_check searches for them" },
      },
      required: ['kind'],
    },
  },
  {
    // The deterministic check that
    // runs BEFORE a draft is shown. No LLM: it measures the draft against the owner's own band,
    // their recorded rules and the venue's fact budget.
    name: 'memda_writing_check',
    description: "Check a draft the owner is about to send as themselves against their own voice band, recorded rules and the owner's own fact density. The voice check is deterministic. Unless evidence:false, it also compares the draft with what this session read and reports sentences a source contradicts, claims of absence nothing supports, and numbers found in no source. Run it before showing the draft; when it fails, rewrite the listed paragraphs using their pairs, then check again. When revising after owner feedback, pass previous_draft and feedback.",
    inputSchema: {
      type: 'object',
      properties: {
        draft: { type: 'string', description: 'The draft text to check' },
        // The revision inputs. `previous_draft` is optional; `feedback` is only
        // meaningful with it, so `feedback` without `previous_draft` is an error
        // (`previous_draft_required`). Both are plain strings the caller passes.
        previous_draft: {
          type: 'string',
          maxLength: 20000,
          description: 'The version of this draft the owner last saw. Pass it when revising after owner feedback; the check reports which units changed and whether the feedback asked for each change.',
        },
        feedback: {
          type: 'string',
          maxLength: 4000,
          description: "The owner's own words about previous_draft, verbatim.",
        },
        genre: { type: 'string', description: GENRE_DESCRIPTION },
        surface: { type: 'string', description: 'Where it is sent: slack, slack_thread, slack_dm, imessage, sms, email, card_doc, chat, doc' },
        venue: { type: 'string', enum: ['public', 'private'], description: VENUE_DESCRIPTION },
        // The source comparison. It is ON by default; the only way to skip it is to say so.
        evidence: { type: 'boolean', description: 'Default true. false skips the source comparison for a voice-only iteration; the final check before publishing must not pass false.' },
        disputed: {
          type: 'array',
          maxItems: 8,
          items: {
            type: 'object',
            required: ['claim', 'reason'],
            properties: {
              claim: { type: 'string', maxLength: 600 },
              reason: { type: 'string', minLength: 20, maxLength: 400 },
            },
          },
          description: 'Findings of an earlier check you contest: the claim text exactly as the finding gave it, and why the source does not contradict it.',
        },
      },
      required: ['draft'],
    },
  },
  {
    // The
    // owner's own rule about how they write. The caller's session id is NEVER an argument — the
    // server proves the rule against that session's own retained human prompts.
    name: 'memda_writing_rule',
    description: "State, list or remove a rule about how the owner writes. Use 'set' only when the owner asks you to remember how they write; pass their own words.",
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set', 'list', 'remove'], description: 'What to do: state a rule, list the rules, or remove one' },
        text: { type: 'string', minLength: 8, maxLength: 200, description: "For action='set': the owner's own words (8..200 characters), exactly as they said them" },
        applies_to: { type: 'string', enum: ['chat', 'email', 'text', 'document', 'all'], description: "For action='set': which surface the rule governs (default 'all'); for action='list': show only rules for this surface plus the 'all' rules" },
        id: { type: 'string', description: "For action='remove': the rule id from a previous list" },
        avoid: { type: 'array', items: { type: 'string' }, description: "For action='set': phrases the owner never uses (max 10, each 80 characters); memda_writing_check searches for them, and a phrase the owner's own words do not contain is dropped" },
      },
      required: ['action'],
    },
  },
  {
    // The routing rule about which model fits
    // which lane job. Same three actions and the same proof-shaped `set` as memda_writing_rule — the
    // caller's session id is NEVER an argument; the server proves the words against that session's own
    // retained human prompts.
    name: 'memda_routing_rule',
    description: "State, list or remove a rule about which model fits which lane job (a routing rule). Use 'set' only with the owner's own words; the server refuses text it cannot find in the owner's retained prompts.",
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set', 'list', 'remove'], description: 'What to do: state a rule, list the rules, or remove one' },
        text: { type: 'string', minLength: 8, maxLength: 200, description: "For action='set': the owner's own words (8..200 characters), exactly as they said them" },
        prefer: { type: 'string', enum: ['delegate', 'default'], description: "For action='set': the owner's preference (optional)" },
        model: { type: 'string', description: "For action='set': a registry model id or phrase (optional)" },
        lane_class: { type: 'string', enum: ['design', 'risky', 'owner_facing', 'implementation', 'fanout', 'mechanical'], description: "For action='set': the lane class the rule is about (optional)" },
        need: { type: 'string', enum: ['web_research', 'long_context', 'multi_repo'], description: "For action='set': the declared need the rule is about (optional)" },
        scope: { type: 'string', enum: ['global', 'ticket'], description: "For action='set': whether the rule is global (default) or about one ticket" },
        ticket_id: { type: 'string', description: "For action='set' with scope='ticket': the ticket the rule is about" },
        id: { type: 'string', description: "For action='remove': the rule id from a previous list" },
        status: { type: 'array', items: { type: 'string', enum: ['active', 'disputed', 'retracted'] }, description: "For action='list': which statuses to show (default active + disputed)" },
      },
      required: ['action'],
    },
  },
];

// The claim tool's result. ONE open object carries all five actions (a
// stored claim, a list, a removal, a confirmation and a restore refusal), so this is deliberately not a
// strict `anyOf`: `ok` is the only required key and the branch-specific fields ride beside it exactly as
// the handler returns them — the same choice WRITING_RULE_OUTPUT_SCHEMA makes.
const CLAIM_STATE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    // The stored row's id (the NEW row when a write produced a revision, e.g. `confirm`).
    id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    // The claim's own key: `claimKey({domain, appliesWhen, origin, slot})`, e.g.
    // `<domain>/<facet values…>/stated/<sha12(body)>` (or `…/measured/<name>` for a learned claim).
    key: { type: 'string' },
    domain: { type: 'string' },
    origin: { type: 'string', enum: ['stated', 'measured', 'probed', 'induced'] },
    status: { type: 'string', enum: ['active', 'disputed', 'superseded', 'retracted'] },
    // `true` when this call changed the store and `false` for a replay or a refusal — the same
    // `changed` flag the store's own door returns.
    changed: { type: 'boolean' },
    // The typed refusal (or the store's own reason code, returned unchanged).
    code: { type: 'string' },
    // `confirm`: the stamp the owner's confirmation wrote on the claim.
    confirmed_at: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    // `set`: the ids this call superseded, and `superseded_by` is the new claim in every case.
    superseded: { type: 'array', items: { type: 'string' } },
    // `remove`: for a learned claim, the key recorded in `claim-loop:removed:<domain>`.
    removed_key: { type: 'string' },
    // `list`: one object per claim (id, key, domain, origin, status, applies_when, summary,
    // basis counts, standing state).
    claims: { type: 'array', items: ANY_OBJECT_SCHEMA },
  },
  required: ['ok'],
  additionalProperties: true,
};

const CLAIM_TOOLS = [
  {
    // The owner's own interface to a claim — state one, list them, retract one,
    // confirm one, or bring a disputed one back. A stated claim is proved against the CALLING
    // session's retained owner prompts, exactly as memda_writing_rule proves a stated rule; the
    // caller's session id is never an argument (lib/agent-memory-tools#callerSessionId).
    name: 'memda_claim_state',
    description: "State, list, remove, confirm or restore a claim about how the owner wants things done. Use 'set' only when the owner asks you to remember something they want followed, and pass their own words — the claim is refused unless the owner actually said them.",
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set', 'list', 'remove', 'confirm', 'restore'], description: "What to do: state a claim, list the claims, remove one, confirm one, or bring a disputed one back" },
        // `set`
        domain: { type: 'string', description: "For action='set': the claim domain the statement belongs to (a registered domain name)" },
        applies_when: { type: 'object', additionalProperties: true, description: "For action='set': the situation the claim applies to, as the domain's facets (e.g. {\"surface\":\"chat\"})" },
        text: { type: 'string', description: "For action='set': the owner's own words, exactly as they said them (their real sentence — the door proves it against this session's retained prompts)" },
        payload: { type: 'object', additionalProperties: true, description: "For action='set': the domain's own structured content for the claim (optional)" },
        replaces: { type: 'string', description: "For action='set': the key of an existing stated claim this one replaces (optional)" },
        // `list`
        status: { type: 'string', description: "For action='list': show only claims with this status (active, disputed, superseded, retracted)" },
        // `remove` / `confirm` / `restore`
        key: { type: 'string', description: "For action='remove' | 'confirm' | 'restore': the claim's key" },
      },
      required: ['action'],
    },
  },
];

module.exports = {
  VOICE_PACK_OUTPUT_SCHEMA,
  VOICE_RECORD_OUTPUT_SCHEMA,
  VOICE_CHECK_OUTPUT_SCHEMA,
  WRITING_RULE_OUTPUT_SCHEMA,
  ROUTING_RULE_OUTPUT_SCHEMA,
  WRITING_TOOLS,
  CLAIM_STATE_OUTPUT_SCHEMA,
  CLAIM_TOOLS,
};
