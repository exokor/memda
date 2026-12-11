'use strict';

// The receive side of a cross-machine program/session-ask text — ONE append-only note when
// text that crossed a machine boundary names the OTHER build family's MCP tools.
//
// A pool can hold machines of TWO build families: this build (its tool prefix is
// `packages/shared/product-identity.js` PRODUCT_TOOL_PREFIX, which the export renames) and the open-source
// export, whose own brand renames the tools (so they are spelled with the export's prefix there).
// Program and session-ask texts cross machines VERBATIM — a lane brief (`program.join`), a delivery
// (`program.deliver`), a notice (`program.notice`), a release (`program.release`), an ask question
// (`ask.deliver`), an ask answer (`ask.settle`) — each one RENDERED by the sending machine, and each
// one naming MCP tools in the SENDER's spelling. An agent on the receiving machine therefore reads a
// tool name that does not exist there.
//
// The decision is NOT to rewrite anything: ONE line is APPENDED, and not one byte of
// the sender's text changes. This module is that line and the two things around it:
//
//   detectOtherFamilyTools(text) -> the OTHER family's registered tool names the text spells (for tests)
//   appendFamilyNote(text)       -> `text`, plus the note when it names at least one of them
//
// WHAT COUNTS AS A MATCH. A WHOLE token equal to a REGISTERED tool name — `packages/installer/lib/brand.js`
// LEGACY.mcpToolNames, the `export: keep-begin` block the export holds verbatim — in the OTHER
// family's spelling, including the qualified form `mcp__<server>__<tool>` (and the client-normalized
// server part, `mcp__<server>__<tool>` with every character outside `[A-Za-z0-9_]` as `_`). The other
// family's spelling of a name comes from `packages/shared/brand-family.js#familySpellings` — the ONE place that
// knows both families — and the own prefix from `packages/shared/product-identity.js` PRODUCT_TOOL_PREFIX,
// whose literal the export rewrites, so OWN is right in BOTH builds.
//
// NEVER A MATCH: a name that is not registered (`memda_provider`, `memda_port`, `memda_url` — the
// look-alikes `packages/installer/lib/migrate/maps.js` already lists), a suffix-extended name (`<tool>_v2`
// names a tool this build does not serve), and a match inside a URL or filesystem path run. Detection
// deliberately looks INSIDE inline code and fenced blocks: the lane brief spells the very tool names
// this feature exists for inside backticks (`lib/program/lane-create.js:715-722`), so a fence/inline
// skip would miss the text the note is for.
//
// With no brand table reachable (a hand-copied module, a minimal fixture world, a payload fragment) or
// with ONE family only, both functions return their input unchanged: "no other family" is the safe
// base, i.e. exactly today's behaviour.

const { familySpellings } = require('@memda/shared/brand-family');
const { PRODUCT_TOOL_PREFIX } = require('@memda/shared/product-identity');

/** The note's leading sentence — its presence is what makes the note "once only" (a relay of a relay
 *  crosses this machine twice, and the second pass must add nothing). */
const NOTE_LEAD = 'Note added by this machine: the sender runs a different build family.';

/** How many matched tools the note names before it summarises the rest as ", and N more". */
const NOTE_MAX_NAMED = 3;

/** The brand table, or null when this layout carries none (the same probe packages/shared/brand-family.js makes:
 *  tools has `packages/shared/` and `packages/installer/` side by side, the export has `packages/shared/` and
 *  `packages/installer/` side by side, so one relative path serves both). */
function loadBrandTable() {
  try {
    return require('create-memda/lib/brand.js');
  } catch (error) {
    // HANDLE: no brand table in this layout -> one family -> nothing to map, the safe base.
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return null;
  }
}

/** A name character (`maps.js` NAME_CHAR): a tool name never ends mid-identifier. */
const NAME_CHAR = /[A-Za-z0-9_-]/;

function isNameChar(character) {
  return typeof character === 'string' && character.length === 1 && NAME_CHAR.test(character);
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Every character outside `[A-Za-z0-9_]` as `_` — the server form a client normalizes to. */
function normalizeServer(name) {
  return String(name).replace(/[^A-Za-z0-9_]/g, '_');
}

/** The letters/digits of a brand spelling, lower-cased — "which family is this spelling made of". */
function brandKey(name) {
  return String(name).replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

/**
 * The token registry: `other token -> own token`, or null when there is no second family here.
 *
 * OWN/OTHER are decided PER NAME, never assumed from the brand table's spelling: the table's keep
 * block holds the tools spelling of every name verbatim in BOTH builds, so in the export `name` is the
 * OTHER family's spelling and in tools it is the own one. OWN is the variant carrying this build's own
 * prefix (`packages/shared/product-identity.js` PRODUCT_TOOL_PREFIX, which the export renames), falling back to
 * the family helper's first variant (CURRENT first) for a name whose brand spelling is not at its
 * start (`ask_memda`).
 */
function buildRegistry() {
  const ownPrefix = String(PRODUCT_TOOL_PREFIX || '');
  if (!ownPrefix) return null;
  const table = loadBrandTable();
  const legacy = table && table.LEGACY && typeof table.LEGACY === 'object' ? table.LEGACY : null;
  const names = legacy && Array.isArray(legacy.mcpToolNames) ? legacy.mcpToolNames : [];
  const server = legacy && typeof legacy.mcpServerName === 'string' ? legacy.mcpServerName : '';
  if (!names.length) return null; // no registered names -> no token can match

  // The server part of the qualified form, split by family: the own family's spelling(s) and the
  // other family's (plus each one's normalized twin, the form a client writes).
  const ownBrandKey = brandKey(ownPrefix);
  const ownServers = [];
  const otherServers = [];
  for (const spelling of server ? familySpellings(server) : []) {
    const target = brandKey(spelling) === ownBrandKey ? ownServers : otherServers;
    if (!target.includes(spelling)) target.push(spelling);
    const normalized = normalizeServer(spelling);
    if (!target.includes(normalized)) target.push(normalized);
  }

  const ownByOther = new Map();
  for (const name of names) {
    const variants = familySpellings(name);
    if (variants.length < 2) continue; // the same spelling in both families: never a cross-family token
    const own = variants.find((variant) => variant.startsWith(ownPrefix)) || variants[0];
    const other = variants.find((variant) => variant !== own);
    if (!other) continue;
    if (!ownByOther.has(other)) ownByOther.set(other, own);
    for (const otherServer of otherServers) {
      const ownServer = ownServers.find((candidate) => normalizeServer(candidate) === normalizeServer(otherServer))
        || ownServers[0] || '';
      if (!ownServer) continue;
      const qualified = `mcp__${otherServer}__${other}`;
      if (!ownByOther.has(qualified)) ownByOther.set(qualified, `mcp__${ownServer}__${own}`);
    }
  }
  if (!ownByOther.size) return null;
  // Longest first, so a shorter token never shadows a longer one at the same position.
  const tokens = [...ownByOther.keys()].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_-])(${tokens.map(escapeRegExp).join('|')})(?![A-Za-z0-9_-])`,
    'g',
  );
  return { ownByOther, pattern };
}

let cached;
let cachedSet = false;

/** The registry, resolved once per process (the brand table cannot change under a running process). */
function registry() {
  if (!cachedSet) {
    cached = buildRegistry();
    cachedSet = true;
  }
  return cached;
}

/** A match inside a whitespace-delimited run that is a URL or a path is not a tool reference
 *  (`maps.js#isUrlOrPathRun`, same rule). */
function isUrlOrPathRun(text, start, end) {
  let a = start;
  while (a > 0 && !/\s/.test(text[a - 1])) a -= 1;
  let b = end;
  while (b < text.length && !/\s/.test(text[b])) b += 1;
  const run = text.slice(a, b);
  return run.includes('://') || run.startsWith('/') || run.startsWith('~/');
}

/**
 * The OTHER family's registered tool tokens `text` spells, in document order, de-duplicated. [] for a
 * non-string, an empty string, a one-family build, or a text that names none of them.
 */
function detectOtherFamilyTools(text) {
  if (typeof text !== 'string' || !text) return [];
  const found = registry();
  if (!found) return [];
  const matches = [];
  const seen = new Set();
  found.pattern.lastIndex = 0;
  let match;
  while ((match = found.pattern.exec(text)) !== null) {
    if (seen.has(match[1])) continue;
    // A suffix-extended name (`<tool>_v2`) never matches: the lookarounds above already exclude it,
    // because `_` is a name character. A URL or path run is refused outright.
    if (isUrlOrPathRun(text, match.index, match.index + match[0].length)) continue;
    seen.add(match[1]);
    matches.push(match[1]);
  }
  return matches;
}

/** The note for one text's matched tools: up to `NOTE_MAX_NAMED` pairs, then ", and N more". */
function renderNote(matches) {
  const found = registry();
  const named = matches.slice(0, NOTE_MAX_NAMED).map((other) => {
    const own = found && found.ownByOther.get(other);
    return own ? `${other} is ${own}` : other;
  });
  const rest = matches.length - named.length;
  const list = `${named.join('; ')}${rest > 0 ? `, and ${rest} more` : ''}`;
  return `${NOTE_LEAD} A tool it calls ${list} here.`;
}

/**
 * `text` with the family note appended, or `text` byte-identical when nothing matched or the note is
 * already there. Never throws, never rewrites: the appended note is the ONLY difference, and a match
 * with no note to add (a one-family build) leaves the string exactly as it was.
 *
 * @param {string} text
 * @returns {string} the same string, or `text` + one separator newline + the note
 */
function appendFamilyNote(text) {
  if (typeof text !== 'string' || !text) return text;
  if (text.includes(NOTE_LEAD)) return text; // once only: a relay of a relay adds nothing
  const matches = detectOtherFamilyTools(text);
  if (!matches.length) return text;
  const separator = text.endsWith('\n') ? '' : '\n';
  return `${text}${separator}${renderNote(matches)}`;
}

module.exports = {
  appendFamilyNote,
  detectOtherFamilyTools,
  NOTE_LEAD,
};
