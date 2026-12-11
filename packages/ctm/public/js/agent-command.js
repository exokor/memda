'use strict';
// One command-to-agent rule for server and client.
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CtmAgentCommand = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const AGENT_WORDS = Object.freeze([
    ['cursor-agent', 'cursor'], ['open-code', 'opencode'], ['opencode', 'opencode'],
    ['claude', 'claude'], ['codex', 'codex'], ['gemini', 'gemini'],
    ['memda', 'memda'], ['memda', 'memda'],
  ]);
  const WRAPPERS = Object.freeze(new Set(['env', 'node', 'bun', 'bunx', 'npx', 'deno']));
  const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
  const EXT = /\.(?:cjs|mjs|js|exe|sh|cmd)$/;

  // tokens(cmd): whitespace split; a token that starts with ' or " runs to the matching quote
  // (quotes removed); an unmatched quote takes the rest of the string.
  function tokens(cmd) {
    const out = [];
    const s = String(cmd == null ? '' : cmd);
    const n = s.length;
    let i = 0;
    while (i < n) {
      while (i < n && /\s/.test(s[i])) i += 1;
      if (i >= n) break;
      const quote = s[i];
      if (quote === "'" || quote === '"') {
        i += 1;
        const start = i;
        while (i < n && s[i] !== quote) i += 1;
        out.push(s.slice(start, i));            // unmatched quote: the rest of the string
        if (i < n) i += 1;                       // skip the closing quote
      } else {
        const start = i;
        while (i < n && !/\s/.test(s[i])) i += 1;
        out.push(s.slice(start, i));
      }
    }
    return out;
  }
  function basename(token) { const s = String(token).replace(/\\/g, '/'); return s.slice(s.lastIndexOf('/') + 1); }

  /** @returns {string} '' when no command word */
  function commandWord(cmd) {
    const t = tokens(String(cmd || '').trim());
    let i = 0;
    while (i < t.length && ENV_ASSIGN.test(t[i])) i++;
    while (i < t.length && WRAPPERS.has(basename(t[i]).toLowerCase().replace(EXT, ''))) {
      i++;
      while (i < t.length && (t[i].startsWith('-') || ENV_ASSIGN.test(t[i]))) i++;
    }
    return i < t.length ? basename(t[i]).toLowerCase().replace(EXT, '') : '';
  }

  // One RegExp per alias, compiled ONCE at module load (same pattern text, same order as
  // AGENT_WORDS) instead of `new RegExp(...)` per alias per call. No `g` flag, so `.test` keeps no
  // lastIndex state; matching is unchanged.
  const AGENT_WORD_PATTERNS = Object.freeze(AGENT_WORDS.map(([alias, type]) =>
    [new RegExp(`(?:^|[-_.])${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[-_.])`), type]));

  /** @returns {'cursor'|'opencode'|'claude'|'codex'|'gemini'|'memda'|null} */
  function agentTypeFromCommandWord(cmd) {
    const word = commandWord(cmd);
    if (!word) return null;
    for (const [re, type] of AGENT_WORD_PATTERNS) {
      if (re.test(word)) return type;
    }
    return null;
  }

  /** The one detector (was lib/agent-capabilities.js:258-274). Same return set as before. */
  function detectAgentType(cmd) {
    if (!cmd) return null;
    const s = String(cmd).toLowerCase();
    // Step 1, unchanged: the command word must be exactly `dsh` (a `dsh` on PATH is dsh,
    // 'claude -p dsh', '/x/dshell', 'sshd', 'dsh-tools' are not).
    if (/^(?:\S*\/)?dsh(?:\s|$)/.test(s)) return 'dsh';
    const byWord = agentTypeFromCommandWord(s);                     // Step 2
    if (byWord) return byWord;
    if (s.includes('claude')) return 'claude';                       // Step 3, unchanged chain
    if (s.includes('codex')) return 'codex';
    if (s.includes('gemini')) return 'gemini';
    if (s.includes('opencode') || s.includes('open-code')) return 'opencode';
    if (s.includes('cursor')) return 'cursor';
    // `packages/agent/agent.js` is the agent entry as a repo path (redundant here).
    // The brand word never appears on a command line.
    if (s === 'memda' || s.includes('memda') || s.includes('packages/agent/') || s.includes('packages/agent/agent.js')) return 'memda';
    return null;
  }

  return Object.freeze({ AGENT_WORDS, commandWord, agentTypeFromCommandWord, detectAgentType });
});
