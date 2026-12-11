//@provides: MessageOrigin, messageOrigin, isOwnerPrompt, OWNER_QUESTION_MARK, SESSION_HEADER_PATTERNS
// needs: none. (No `//@needs:` line: bin/client-globals-lint.js parses the directive as
// `@needs:\s*(.*)$` with `m`, so an empty list swallows the file's NEXT line as a symbol name —
// "//@needs:" followed by a comment line fails the lint with "@needs '//'". A module with no needs
// simply declares none.)
//
// ONE predicate that says
// where a conversation row came from — the owner, another session, or the harness. Every prompt
// surface and the turn-activity fold asks this and nothing else, so a
// row can never be "the owner's" on one screen and "a session update" on another.
//
// Resolution order, first hit wins:
//   1. `record.automation` (or `record.metadata.automation`) → session / ctm_update. The
//      session-updates read path tags a prompt CTM typed into the PTY with this at read time.
//   2. a `context_note` (the stored shape of every machine row, and of a second user row in a turn):
//      dispatched on the stored `provenance` — see CONTEXT_NOTE_ORIGIN below.
//   3. a prompt row whose text, after trimming leading whitespace, starts with one of
//      SESSION_HEADER_PATTERNS → session, or one of HARNESS_HEADER_PATTERNS → system.
//      These are the ONLY text rules, and they are anchored: they cover
//      the legacy rows ingested earlier, where a CTM delivery was stored as a plain
//      `user_prompt/human` row, with no backfill.
//      Pasted deliveries:
//      the rule reads `PastedContent.soleBody(text) ?? text`, so a row Claude Code stored as ONE
//      paste block is classified by the block's body — CTM types a multi-line delivery into the PTY
//      and Claude Code wraps it, which is why steps 2 and 3 both saw the wrong text before.
//      Codex fragments: the same rule then
//      unwraps a WHOLE Codex contextual fragment, source `ctm_program` — CTM wraps a notice for a
//      CODEX lead whole (`lib/program/events-render.js#wrapCodexContextFragment`) and Codex stores that
//      row back verbatim as a role=user response_item — so a wrapped notice reads exactly as its
//      unwrapped form does. The two literals ARE that exact shape: Codex's own matcher requires the
//      trimmed text to start at the open marker and end at the close marker with nothing outside them
//      (codex-rs/core/src/context/internal_model_context.rs `matches_text`), and they are the
//      SAME two literals as packages/shared/conversation-provenance.js#codexNoticeBody, whose unwrap this
//      mirrors (the "one predicate"). Any OTHER source (`user_goal`, `environment_context`, …) is a
//      runtime-owned fragment, not CTM's own text, and is left exactly as today — fail-open to the
//      owner. The store classifier's own scan bound comes with it (shared#SCAN_BOUND_CHARS 65536, with
//      its SCAN_SLICE_CHARS = 4096 slice): above it the shared unwrap does NOT resolve the fragment —
//      its 4 KB slice can never hold the close marker — so the mirror declines the same way instead of
//      unwrapping a body the server would leave wrapped, and both then read the row as the
//      runtime-owned fragment it looks like, never as a delivery. The unwrap is declared INSIDE
//      `_soleBodyOrText`, its only caller, so the module body stays under its function-size budget.
//   4. a caller-attached `/api/prompt-provenance` label (`record.provenanceLabel` or
//      `record.metadata.provenanceLabel`): `owner-*` → owner, `session`/`automation` → session,
//      `queue(...)` unwraps to the enqueuer's own label. Absent or `unknown` → step 5.
//   5. otherwise → the owner's own prompt.
//
// No other heuristic: nothing here is fuzzy, nothing reads the DOM, the clock, storage or a
// flag, and no row is rewritten — folding is view-only.
//
// The provenance-label helper pair, documented here rather than beside it so the module body stays under its
// own function-size budget: `_provenanceLabel(record)` reads the caller-attached label — the row's
// top-level `provenanceLabel`, else the same key under `metadata`.
// lib/prompt-origin-stamp.js#provenanceLabel is its only producer, and a prompt with no
// `/api/prompt-provenance` row joins to none, so it reads '' and the caller's rule stands.
// `_labelOrigin(label)` then maps it: `owner-*` → owner/prompt, `session` → session/peer,
// `automation` → session/ctm_update, and `queue(<inner>)` unwraps to the enqueuer's own label.
// A label it cannot name (absent, or `unknown`) returns null and step 5's fail-open rule governs — and
// when a label IS present it is authoritative, so a machine-origin prompt no longer reads as the
// owner's own. Changing that fail-open default is out of scope: it drives the owner-prompt UI.
//
// Dual-mode, exactly like its siblings (public/js/core/session-update-runs.js,
// public/js/core/grant-card.js): plain top-level function declarations become browser globals, and the
// tail publishes the four names through `module.exports` for the node tests. Loaded in
// public/index.html and public/m/index.html BEFORE session-update-runs.js.

(function () {
  'use strict';

  /**
   * The owner-question block header. A session-origin note carrying it is asking the owner
   * something, so the fold must not bury it (lib/program/owner-questions.js:425 emits it verbatim).
   */
  const OWNER_QUESTION_MARK = 'Waiting on the owner (';

  /**
   * The headers CTM (or the harness) types into the terminal, in resolution order. The first three
   * are byte-identical to CTM_DELIVERY_HEADER_PATTERNS (public/js/core/session-update-runs.js) and to
   * the `ctm_program_delivery` / `ctm_session_ask` / `ctm_notice` rows of
   * packages/shared/conversation-provenance.js ENVELOPES — tests/message-origin.test.js pins all three sources
   * together. The last two mirror ENVELOPES' `peer_relay` / `agent_message` rows.
   *
   * `[CTM] ` is CTM's own
   * machine-notice prefix. The terminal backstop types `'[CTM] ' + notices.join('\n')` into a lead's
   * PTY (lib/session-create/worker-terminal-backstop.js:244) and Claude Code stores it as a plain
   * `user_prompt/human` paste. This row is the FIFTH mirrored entry — the third CTM-delivery reason
   * (`ctm_notice`) of ENVELOPES (packages/shared/conversation-provenance.js) — and the ingest classifier is
   * what actually keeps the row out of the Owner view: a stored `peer`/`ctm_notice` row is no longer
   * a turn PROMPT (public/js/message-renderer/parts/02-functions.js `_isTurnStartRecord`), so
   * lib/conversation-page-v4.js hands it to the fold as a context note. The text rule here is what
   * classifies the rows ALREADY stored as `human` (a stored row is never re-ledgered) and every
   * contract-2 row shape that carries no provenance. It sits ABOVE the peer rows and inside
   * CTM_UPDATE_PATTERN_COUNT, so it reads `ctm_update`, never `peer`, and the two peer rows keep their
   * own classification; tests/message-origin.test.js pins all three sources together.
   *
   * Anchored at the start after leading whitespace is trimmed, so an owner who mentions
   * "[program x] 1 update" mid-sentence, or starts with "[CTMX]", stays the owner (the paste rule only covers a
   * verbatim paste).
   *
   * `Another Claude session` is one of the literal markers bin/conversation-provenance-lint.js watches
   * for, so this file needs a named exemption in that lint's EXEMPT_REL_PATHS (or a function-scoped
   * allowance) — the mirrored browser copy of the classifier's own rows is intended
   * and dodging the scan by respelling the literal is lint evasion, not a fix.
   */
  const SESSION_HEADER_PATTERNS = Object.freeze([
    /^\[program [^\]\n]{1,80}\] \d+ updates?\b/,
    /^(?:<session-(?:ask|reply) id="|\[session asks?\] \d+ messages?\b)/,
    /^\[CTM\] /,
    /^Another Claude session sent a message/i,
    /^<agent-message\b/i,
  ]);

  /** SESSION_HEADER_PATTERNS[0..2] are CTM's own deliveries: they read as "ctm_update", not "peer". */
  const CTM_UPDATE_PATTERN_COUNT = 3;

  /** SESSION_HEADER_PATTERNS[2] is the `[CTM] …` machine-notice rule — the fold names it "ctm". */
  const CTM_NOTICE_PATTERN_INDEX = 2;

  /**
   * The harness envelopes
   * packages/shared/conversation-provenance.js rates `harness_context` also arrive as a bare `role="user"`
   * row with no stored provenance, so step 3's text rule must recognise them or the row reads as
   * the owner's own prompt.
   *
   * Kept OUT of SESSION_HEADER_PATTERNS on purpose: that table is pinned byte-for-byte to ENVELOPES'
   * ctm_program_delivery/ctm_session_ask + peer_relay/agent_message rows (tests/message-origin.test.js
   * pins it) and reads as `session`. A harness envelope must read as `system`/`harness`/`notices` — the
   * SAME result CONTEXT_NOTE_ORIGIN below gives the stored `harness_context` note — so a prompt row
   * and a stored note carrying the same text never disagree (the "one predicate").
   *
   * Mirrors the `recommended_plugins` rows of packages/shared/conversation-provenance.js ENVELOPES; both the
   * underscored and the run-together spelling occur.
   */
  const HARNESS_HEADER_PATTERNS = Object.freeze([
    /^<recommended_plugins>/i,
    /^<recommendedplugins>/i,
  ]);

  /**
   * Step 2: the stored `provenance` values of lib/conversation-store-v2.js's
   * conversation_text_items_v2 CHECK list, mapped to an origin.
   *   - `human` is a human-stamped row (packages/shared/conversation-provenance.js#userRowKind calls the same
   *     value `user_prompt`); it is offered here for the shape where a second user row of a turn was
   *     serialized as a context note (lib/conversation-page-v4.js:231-233) — the owner's own words,
   *     so `owner`, never folded into the session strip.
   *   - `local_command`, `skill_load`, `compaction`, `interrupted` are the owner's own commands or
   *     their direct effect and stay visible.
   *   - `''` (no provenance) and any value the schema gains later are machine noise we cannot name:
   *     `system` / harness / "notices". tests/message-origin.test.js parses the CHECK list and fails
   *     the day a new provenance is added with no mapping — which is why this is a table, not a chain
   *     of ifs.
   */
  const CONTEXT_NOTE_ORIGIN = Object.freeze({
    human: Object.freeze({ origin: 'owner', kind: 'prompt', sender: '' }),
    peer: Object.freeze({ origin: 'session', kind: 'peer', sender: '' }), // kind/sender refined per text
    task_notification: Object.freeze({ origin: 'system', kind: 'task', sender: 'tasks' }),
    harness_context: Object.freeze({ origin: 'system', kind: 'harness', sender: 'notices' }),
    subagent: Object.freeze({ origin: 'system', kind: 'subagent', sender: 'subagents' }),
    local_command: Object.freeze({ origin: 'owner', kind: 'command', sender: '' }),
    skill_load: Object.freeze({ origin: 'owner', kind: 'skill', sender: '' }),
    compaction: Object.freeze({ origin: 'owner', kind: 'compaction', sender: '' }),
    interrupted: Object.freeze({ origin: 'owner', kind: 'interrupted', sender: '' }),
  });
  const UNKNOWN_CONTEXT_NOTE_ORIGIN = Object.freeze({ origin: 'system', kind: 'harness', sender: 'notices' });

  /** A `task_notification` carrying this is the Stop hook's own feedback, not a background task. */
  const STOP_HOOK_MARK = 'Stop hook feedback';

  /** `<cross-session-message … from-name="X">` — Claude Code's native session-to-session envelope. */
  const CROSS_SESSION_FROM_NAME_RE = /<cross-session-message\b[^>]*\bfrom-name="([^"]*)"/i;
  /** `<agent-message from="X">` — the other native peer envelope. */
  const AGENT_MESSAGE_FROM_RE = /<agent-message\b[^>]*\bfrom="([^"]*)"/i;
  /** `[program <label>] N update(s)` — the program delivery header. */
  const PROGRAM_HEADER_RE = /^\[program ([^\]\n]{1,80})\] \d+ updates?\b/;
  /** The ask/reply rule line: `── n/total · ask from "X" … ──` / `· reply from "X" … ──`. */
  const RULE_LINE_SENDER_RE = /──\s*\d+\/\d+\s*·\s*(?:ask|reply) from\s+(?:"([^"\n]*)"|([^\s(]+))/;

  function _str(value) {
    return value === null || value === undefined ? '' : String(value);
  }

  /** Leading whitespace only: the headers are anchored, the rest of the text is untouched. */
  function _trimmedStart(value) {
    return _str(value).replace(/^\s+/, '');
  }

  /**
   * The ONE paste recogniser,
   * public/js/pasted-content.js — both pages load it BEFORE this file, and the node tests resolve the
   * sibling by require. Resolved at CALL time and defensively: a shell without it classifies on the
   * raw text, never a throw.
   */
  function _pastedContent() {
    if (typeof PastedContent !== 'undefined' && PastedContent && typeof PastedContent.soleBody === 'function') {
      return PastedContent;
    }
    try {
      if (typeof require === 'function') {
        const mod = require('../pasted-content.js');
        if (mod && typeof mod.soleBody === 'function') return mod;
      }
    } catch {
      /* expected: no paste recogniser in this shell — classify on the raw text */
    }
    return null;
  }

  /**
   * The text the delivery headers test. Claude Code stores a multi-line PTY delivery as one
   * paste block, so the row whose whole prompt is that block is classified by the block's BODY —
   * otherwise a `[program x] N updates` / `[session ask] N messages` delivery reads as the owner's
   * prompt (and the sender comes off the wrong envelope). Typed text around the block, or two
   * blocks, means the owner composed something and the raw text is what the rules see.
   */
  function _soleBodyOrText(text) {
    const raw = _str(text);
    const recogniser = _pastedContent();
    let subject = raw;
    if (recogniser) {
      try {
        const body = recogniser.soleBody(raw);
        if (typeof body === 'string') subject = body;
      } catch {
        /* expected: a recogniser fault must never break a render — the raw text stands */
      }
    }
    // A whole CTM Codex fragment is classified by its notice body — the store
    // classifier's own unwrap — so a wrapped notice reads exactly as its unwrapped form does.
    /** Whole-string and pure: the notice body of a whole CTM Codex fragment, else null. Mirrors
     * packages/shared/conversation-provenance.js#codexNoticeBody (the literals, the scan bound and the
     * one-predicate rationale are in the file header under "Codex fragments"). Declared here, not at module
     * level, so this module body stays inside its function-size budget. */
    function codexNoticeBody(t) {
      const open = '<codex_internal_context source="ctm_program">\n';
      const close = '\n</codex_internal_context>';
      if (typeof t !== 'string' || t.length > 65536) return null;
      if (!t.startsWith(open) || !t.endsWith(close)) return null;
      return t.slice(open.length, t.length - close.length);
    }
    const notice = codexNoticeBody(_trimmedStart(subject));
    return notice === null ? subject : _trimmedStart(notice);
  }

  /**
   * The row's kind. `kind` is the contract field on both a v4 TurnRecord entry and a contract-2 row;
   * `type` is the same field name on the records that carry it (the contract calls out
   * `type:'context_note'`), so it is accepted as an alias and the two can never disagree.
   */
  function _rowKind(record) {
    return _str(record.kind) || _str(record.type);
  }

  function _automation(record) {
    if (record.automation && typeof record.automation === 'object') return record.automation;
    const nested = record.metadata && typeof record.metadata === 'object' ? record.metadata.automation : null;
    return nested && typeof nested === 'object' ? nested : null;
  }

  /** Index of the first SESSION_HEADER_PATTERN the (leading-trimmed) text matches, else -1. */
  function _headerIndex(trimmed) {
    for (let i = 0; i < SESSION_HEADER_PATTERNS.length; i += 1) {
      if (SESSION_HEADER_PATTERNS[i].test(trimmed)) return i;
    }
    return -1;
  }

  /**
   * The display name of a peer note: the envelope's own `from-name` / `from`, else the program label,
   * else the delivery's rule line. A CTM ask/reply batch with no rule line has no name in it — the
   * label is then the delivery's own name ("session ask"); any other unnamed peer reads "another
   * session" (the renderer's existing wording). A `[CTM] …` notice is CTM itself, never
   * "another session".
   */
  function _peerSender(trimmed) {
    const named = CROSS_SESSION_FROM_NAME_RE.exec(trimmed);
    if (named) return named[1];
    const from = AGENT_MESSAGE_FROM_RE.exec(trimmed);
    if (from) return from[1];
    const program = PROGRAM_HEADER_RE.exec(trimmed);
    if (program) return `program ${program[1]}`;
    if (SESSION_HEADER_PATTERNS[CTM_NOTICE_PATTERN_INDEX].test(trimmed)) return 'ctm';
    if (SESSION_HEADER_PATTERNS[1].test(trimmed)) {
      const rule = RULE_LINE_SENDER_RE.exec(trimmed);
      if (rule) return rule[1] !== undefined && rule[1] !== '' ? rule[1] : (rule[2] || 'session ask');
      return 'session ask';
    }
    return 'another session';
  }

  /** needsOwner is a property of the TEXT on a session-origin row; nobody else can ask the owner. */
  function _result(origin, kind, sender, text) {
    return {
      origin,
      kind,
      sender,
      needsOwner: origin === 'session' && text.includes(OWNER_QUESTION_MARK),
    };
  }

  function _provenanceLabel(record) {
    const direct = _str(record.provenanceLabel);
    if (direct !== '') return direct;
    const nested = record.metadata && typeof record.metadata === 'object' ? record.metadata.provenanceLabel : '';
    return _str(nested);
  }

  function _labelOrigin(label) {
    const queued = /^queue\((.*)\)$/.exec(_str(label));
    const name = queued ? queued[1] : _str(label);
    if (name.indexOf('owner-') === 0) return { origin: 'owner', kind: 'prompt', sender: '' };
    if (name === 'session') return { origin: 'session', kind: 'peer', sender: '' };
    if (name === 'automation') return { origin: 'session', kind: 'ctm_update', sender: '' };
    return null;
  }

  /** Step 2, dispatched on the stored provenance (CONTEXT_NOTE_ORIGIN above). */
  function _contextNote(provenance, text, subject) {
    // A peer note is either CTM's own delivery (its anchored header) or a real peer message; either
    // way the sender comes off the envelope and the origin is `session`.
    if (provenance === 'peer') {
      const trimmed = _trimmedStart(subject);
      const header = _headerIndex(trimmed);
      const kind = header >= 0 && header < CTM_UPDATE_PATTERN_COUNT ? 'ctm_update' : 'peer';
      return _result('session', kind, _peerSender(trimmed), text);
    }
    // The Stop hook's own feedback block is not a background task.
    if (provenance === 'task_notification' && text.includes(STOP_HOOK_MARK)) {
      return _result('system', 'stop_hook', 'stop hook', text);
    }
    const mapped = Object.prototype.hasOwnProperty.call(CONTEXT_NOTE_ORIGIN, provenance)
      ? CONTEXT_NOTE_ORIGIN[provenance]
      : UNKNOWN_CONTEXT_NOTE_ORIGIN;
    return _result(mapped.origin, mapped.kind, mapped.sender, text);
  }

  /**
   * PURE. Where a conversation row came from.
   * @param {object} record  a v4 entry record or contract-2 row: {kind, provenance, text, automation?, metadata?}
   * @returns {{origin:'owner'|'session'|'system', kind:string, sender:string, needsOwner:boolean}}
   */
  function messageOrigin(record) {
    const rec = record && typeof record === 'object' ? record : {};
    const text = _str(rec.text);

    // 1. CTM typed this prompt into the PTY itself (the read-time automation tag).
    const automation = _automation(rec);
    if (automation) return _result('session', 'ctm_update', _str(automation.sender) || 'program update', text);

    const rowKind = _rowKind(rec);
    const provenance = _str(rec.provenance);

    // What the header rules below see — a row that is exactly one paste block is classified by
    // that block's body, whether the row was stored as a context note or as a bare prompt. `text`
    // itself is untouched: it is what `needsOwner` scans and what the caller renders.
    const subject = _soleBodyOrText(text);

    // 2. A context note — the stored shape of every machine row. A record with no kind at all but a
    // provenance is one of those too (some readers hand the raw row over).
    if (rowKind === 'context_note' || (rowKind === '' && provenance !== '')) {
      return _contextNote(provenance, text, subject);
    }

    // 3. A prompt row carrying one of the CTM / peer-relay headers — the legacy rows stored as a plain prompt,
    // and a phone terminal row recovered from the agent's own screen.
    if (rowKind === 'user_prompt' || (rowKind === '' && _str(rec.role) === 'user')) {
      const trimmed = _trimmedStart(subject);
      // A harness envelope is `system`, exactly like the stored note of the same text.
      if (HARNESS_HEADER_PATTERNS.some((pattern) => pattern.test(trimmed))) {
        const harness = CONTEXT_NOTE_ORIGIN.harness_context;
        return _result(harness.origin, harness.kind, harness.sender, text);
      }
      const header = _headerIndex(trimmed);
      if (header >= 0) {
        const kind = header < CTM_UPDATE_PATTERN_COUNT ? 'ctm_update' : 'peer';
        return _result('session', kind, _peerSender(trimmed), text);
      }
    }

    const labelled = _labelOrigin(_provenanceLabel(rec)); // 4. the caller-attached label; null → step 5
    if (labelled) return _result(labelled.origin, labelled.kind, labelled.sender, text);

    // 5. Everything else is the owner's own prompt.
    return _result('owner', 'prompt', '', text);
  }

  /**
   * PURE. True only for a PROMPT row that the predicate rates `owner` — the predicate every owner-prompt
   * surface asks, so a stored CTM update never shows up as the owner's last prompt.
   * @param {object} record
   * @returns {boolean}
   */
  function isOwnerPrompt(record) {
    const rec = record && typeof record === 'object' ? record : {};
    const rowKind = _rowKind(rec);
    const isPromptRow = rowKind === 'user_prompt' || (rowKind === '' && _str(rec.role) === 'user');
    return isPromptRow && messageOrigin(rec).origin === 'owner';
  }

  // The public names only — helpers stay private to this file.
  const MessageOrigin = Object.freeze({
    messageOrigin, isOwnerPrompt, OWNER_QUESTION_MARK, SESSION_HEADER_PATTERNS,
  });
  if (typeof window !== 'undefined') Object.assign(window, MessageOrigin);
  if (typeof module !== 'undefined' && module.exports) module.exports = MessageOrigin;
})();
