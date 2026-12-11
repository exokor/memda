(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.SessionSearchGrammar = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Session Overview / sidebar search query grammar.
  // Parses the free-text query typed into a search box into:
  //   - core: the plain-term + quoted-phrase portion meant for the search engine (operators
  //     stripped out)
  //   - phrases: quoted-phrase substrings, used as an exact-substring post-filter on top of
  //     whatever the engine returns (see lib/standup-search-adapter.js) since the shared FTS
  //     query builder (fuzzy-utils.expandQueryFuzzy) ANDs single-word tokens rather than
  //     matching true phrase adjacency — quoting a phrase narrows results to ones containing
  //     that literal run of text, it does not change engine ranking internals.
  //   - filters: recognized `key:value` field operators (provider/branch/project/lane/status/is)
  //   - prefixTerm: the last token, when eligible for last-token prefix widening (>=3 chars,
  //     not quoted, not an operator) — currently unused by the adapter
  //     but computed here so a later opt-in engine change has it ready.
  // Pure, DOM-free, dependency-free — shared verbatim by the Overview client, the sidebar
  // (light-touch: only routed through parseSearchQuery so operators don't break it), and the
  // server adapter via the lib/session-search-grammar.js CJS shim (same pattern as
  // lib/standup-stale-followup.js / public/js/standup-stale-followup.js).

  var KNOWN_OPERATORS = ['provider', 'branch', 'project', 'lane', 'status', 'source', 'is'];
  var OPERATOR_SET = {};
  for (var i = 0; i < KNOWN_OPERATORS.length; i++) OPERATOR_SET[KNOWN_OPERATORS[i]] = true;

  // Matches, in priority order: `key:"quoted value"`, a standalone `"quoted phrase"`, or a
  // bare whitespace-delimited token. Scanning left-to-right with exec() below preserves the
  // original token order, which prefixTerm needs (the LAST token overall, not the last plain
  // term, decides prefix eligibility).
  var TOKEN_RE = /([a-zA-Z][a-zA-Z0-9_-]*):"([^"]*)"|"([^"]*)"|(\S+)/g;

  function parseSearchQuery(raw) {
    var q = String(raw == null ? '' : raw);
    var coreParts = [];
    var phrases = [];
    var filters = {};
    var lastToken = null; // { kind: 'plain'|'phrase'|'operator', text }

    TOKEN_RE.lastIndex = 0;
    var m;
    while ((m = TOKEN_RE.exec(q)) !== null) {
      if (m[1] !== undefined && m[2] !== undefined) {
        // key:"quoted value"
        var opKey = m[1].toLowerCase();
        var opVal = m[2].trim();
        if (OPERATOR_SET[opKey] && opVal) {
          filters[opKey] = opVal.toLowerCase();
          lastToken = { kind: 'operator', text: m[0] };
          continue;
        }
        // Unknown operator name with a quoted value — do not swallow it; keep the whole
        // token as a literal plain term (matches the "unknown word: tokens are plain terms,
        // don't swallow URLs" requirement).
        coreParts.push(m[0]);
        lastToken = { kind: 'plain', text: m[0] };
        continue;
      }
      if (m[3] !== undefined) {
        // standalone "quoted phrase" (may be empty)
        var phrase = m[3].trim();
        if (phrase) {
          phrases.push(phrase);
          coreParts.push('"' + phrase + '"');
          lastToken = { kind: 'phrase', text: phrase };
        }
        continue;
      }
      // bare token — check for key:value (first colon only; require a known operator NAME
      // before the colon, otherwise the whole token — including the colon — is a plain term.
      // This is what keeps "http://example.com" and "foo:bar" from being misparsed as
      // operators: "http"/"foo" aren't in KNOWN_OPERATORS.)
      var bare = m[4];
      var colonIdx = bare.indexOf(':');
      if (colonIdx > 0) {
        var key = bare.slice(0, colonIdx).toLowerCase();
        var value = bare.slice(colonIdx + 1);
        if (OPERATOR_SET[key] && value) {
          filters[key] = value.toLowerCase();
          lastToken = { kind: 'operator', text: bare };
          continue;
        }
      }
      coreParts.push(bare);
      lastToken = { kind: 'plain', text: bare };
    }

    var prefixTerm = '';
    if (lastToken && lastToken.kind === 'plain') {
      var candidate = lastToken.text.replace(/[^a-z0-9_-]/gi, '');
      if (candidate.length >= 3) prefixTerm = candidate;
    }

    return {
      core: coreParts.join(' ').trim(),
      phrases: phrases,
      filters: filters,
      prefixTerm: prefixTerm,
    };
  }

  return {
    KNOWN_OPERATORS: KNOWN_OPERATORS,
    parseSearchQuery: parseSearchQuery,
    // Single source for the two constants both deep-search surfaces (Overview, sidebar)
    // tune independently today — kept here so a future change to either stays in lockstep
    // instead of drifting between two hardcoded literals.
    DEBOUNCE_MS: 300,
    MIN_CHARS: 2,
  };
});
