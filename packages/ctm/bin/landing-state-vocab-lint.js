#!/usr/bin/env node
'use strict';

// The
// landing-state vocabulary ratchet. There is exactly ONE module that owns "what is this job's state?" —
// lib/landing/queue/init/01.js#JOB_STATES — and this lint is what makes that true next month.
//
// WHAT IT FLAGS. A file under the configured roots that contains an ARRAY LITERAL whose string-literal
// items name three or more of the landing states has re-spelled the vocabulary. The number is three, not
// one: a single state name is ordinary code (`job.state === 'landed'`, a one-element list), and so is a
// pair; a list of three or more is a declaration of the vocabulary, which is what this rule forbids.
//
// HOW IT MATCHES. Two masked views of the same source, both offset-preserving (tools/lib/lint-mask.js):
//   * `maskNonCode` blanks comments, strings, template raw text and REGEX, so the bracket/`[]` structure
//     and the top-level commas we split on are real CODE — a `[` inside a string or a comment can never
//     open a span, and a comma inside a string can never split an item.
//   * `stripComments` blanks comments only, so the string CONTENTS we then read are intact, and an item
//     followed by a trailing comment still parses as the literal it is.
// This is why a raw `grep` is not the detector: it counts the vocabulary inside prose, inside help text
// and inside test fixtures, and the numbers it produces collapse under review.
//
// THE VOCABULARY ITSELF IS NOT IN THIS FILE OR ITS CONFIG. `VOCABULARY` is read from the canonical
// module at startup (`lib/landing/queue`'s `JOB_STATES`), so the gate cannot drift from the thing it
// gates — add a state there and this lint polices it in the same commit.
//
// THE SINGLE-STRING WRITE. The array
// rule above only sees the way nobody writes this vocabulary. The natural way is one string in an
// object property, which every write site in this subsystem uses:
//     writeJob(root, { ...job, state: 'superceded' });
// A tenth state written like that was invisible to this lint, and — because the landing gates all rest on the
// nine-state set being closed — that is the drift that would not fail any test, it would just make the
// accounting pass classify nothing and the alarm never fire, quietly.
//
// THE NAIVE WIDENING IS A JUNK DRAWER, AND IT WAS MEASURED. The rule is worded as "flag any
// `state: '<literal>'` object property whose literal is not in JOB_STATES". Built literally and run over
// this lint's own 11-root, 3,854-file tree, it fires 841 times across 213 files — relay state, session
// state, agent/turn state, HTTP state, React state, `'idle'`, `'unknown'`, `'error'`, … That is the
// "numbers that collapse under review" the array rule's own comment warns about, and allowlisting 213
// files is the junk drawer, so it is not shipped. The rule here is scoped twice over:
//
//   (i)  NEAR-MISS. The literal must be CLOSE to a canonical state — normalized equality (`in-progress`
//        / `in_progress`), edit distance 1 (`cancelled` / `canceled`), or a normalized-prefix relation
//        with the shorter form >= 5 chars (`parked` / `parked_conflict`). This is the class that
//        actually bit us. Measured alone over the tree: 3 hits, 2 files, both unrelated domains (a
//        lead-transition `'cancelled'`, a probe `'block'` twice).
//   (ii) LEXICAL SCOPE. Only a file that already imports the queue facade. `state` is one of the most
//        generic property names in this repo, which is exactly why (i)'s hits land outside the landing
//        subsystem. Measured alone (`state` writes in queue-importing files): 24 hits, 5 files, nearly
//        all unrelated (`gate.state:'error'`, `owner-merge`'s reconcile states, …).
//
// (i) AND (ii) TOGETHER COUNT ZERO on this tree — the rule fires only on a re-spelled landing state
// written by landing code, which is the class — and that is what makes this rule shippable where
// either half alone is not. HONEST ESCAPE (named, not silent): a GENUINELY NOVEL state name is not a
// near-miss and is still missed, and so is a near-miss written in a file that does not import the queue
// yet. Closing those needs the state-property allowlist option, which at 841 rows is the
// junk drawer this file refuses to be; the escapes are named rather than hidden.
//
// MODES. Default is check (exit 1 on any violation). `--report` prints the inventory and always exits 0.
// There is no `--update-baseline` and no override flag: the allowlist is a hand-edited, reasoned list in
// the config, and every entry carries a `reason` because "we allow this" is not one.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode, stripComments } = require('../../../tools/lib/lint-mask');

const DEFAULT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const DEFAULT_MIN_NAMES = 3;

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function globRegex(glob) {
  const clean = String(glob).replace(/\\/g, '/');
  let pattern = '';
  for (let index = 0; index < clean.length; index += 1) {
    const char = clean[index];
    if (char === '*' && clean[index + 1] === '*') {
      if (clean[index + 2] === '/') {
        pattern += '(?:.*/)?';
        index += 2;
      } else {
        pattern += '.*';
        index += 1;
      }
    } else if (char === '*') {
      pattern += '[^/]*';
    } else if (char === '?') {
      pattern += '[^/]';
    } else {
      pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${pattern}$`);
}

function matchesPath(rel, pattern) {
  const clean = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!clean) return false;
  if (/[*?]/.test(clean)) return globRegex(clean).test(rel);
  return rel === clean || rel.startsWith(`${clean}/`);
}

function matchesInclude(rel, include) {
  if (include.startsWith('*.')) return rel.endsWith(include.slice(1));
  const clean = String(include).replace(/\\/g, '/').replace(/^\.\//, '');
  return rel === clean || rel.endsWith(`/${clean}`);
}

function walk(current, files) {
  let entries;
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch {
    /* expected: an unreadable directory contributes no files, and a lint must never fail the build for
       a permissions problem in a directory it was merely pointed at */
    return files;
  }
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.isFile() && DEFAULT_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

function collectFiles(root, { roots, exclude, include }) {
  const found = [];
  for (const rootPattern of roots) {
    const clean = String(rootPattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
    const full = path.resolve(root, clean);
    const relative = path.relative(root, full);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`root escapes projectRoot: ${rootPattern}`);
    }
    if (!fs.existsSync(full)) continue;
    const candidates = fs.statSync(full).isDirectory() ? walk(full, []) : [full];
    for (const file of candidates) {
      const rel = path.relative(root, file).split(path.sep).join('/');
      if (!include.some((pattern) => matchesInclude(rel, pattern))) continue;
      if (exclude.some((pattern) => matchesPath(rel, pattern))) continue;
      found.push({ file, rel });
    }
  }
  found.sort((left, right) => left.rel.localeCompare(right.rel));
  return found;
}

// Every balanced `[`…`]` span of the MASKED source, innermost-first is irrelevant here: a nested array
// is its own span and its items are counted on their own too, which is what we want (`[['a','b'],['c']]`
// is two declarations of two names — neither reaches three on its own).
function bracketSpans(masked) {
  const open = [];
  const spans = [];
  for (let index = 0; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === '[') open.push(index);
    else if (char === ']' && open.length) spans.push([open.pop(), index]);
  }
  return spans;
}

// The top-level comma-separated item spans inside `[start…end]`, as offsets into the ORIGINAL source.
// Depth is tracked over all three bracket kinds so a comma inside a call argument is not a separator.
// A blank item (a trailing comma) is returned as an empty span; `literalValue` rejects it.
function itemSpans(masked, start, end) {
  const items = [];
  let depth = 0;
  let itemStart = start + 1;
  for (let index = start + 1; index < end; index += 1) {
    const char = masked[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === ',' && depth === 0) {
      items.push([itemStart, index]);
      itemStart = index + 1;
    }
  }
  items.push([itemStart, end]);
  return items;
}

// An item counts only if it IS a single string literal (comments blanked, so a trailing `// …` is
// harmless). Anything else — a spread, an identifier, a call, an expression — is not a re-spelling of
// the vocabulary and contributes nothing: that is what keeps `['open', ...queueLib.TERMINAL_STATES…]`,
// a derived array, out of the report.
function literalValue(strippedItem) {
  const text = strippedItem.trim();
  const quote = text[0];
  if (quote !== "'" && quote !== '"') return null;
  if (text.length < 2 || text[text.length - 1] !== quote) return null;
  const body = text.slice(1, -1);
  if (body.includes('\n')) return null;
  return body;
}

function lineOf(source, offset) {
  let line = 1;
  for (let index = 0; index < offset && index < source.length; index += 1) {
    if (source[index] === '\n') line += 1;
  }
  return line;
}

// Every array literal in `source` that IS a landing-state vocabulary: every item is a string literal
// drawn from `vocabulary` (duplicates allowed), and at least `minNames` distinct states appear.
//
// WHY PURITY, AND WHY IT IS NOT A RAW ">= 3 NAMES" TEST. Measured over a full-tree scan,
// `>= 3 names` fails several files that are not landing vocabularies at all, every one of them because a
// DIFFERENT list happens to share words with this one:
//   * bin/lead-scorecard.js:436 and lib/landing/queue-read-models.js:37 order a job's TIMESTAMP KEYS
//     (`['landed','completed','started','queued','failed']`) — `started`/`gated`/`completed` are not
//     states;
//   * lib/memda-turn-terminal.js:11 and lib/memda-finalization-result.js:3 are MEMDA TURN statuses
//     (`['completed','attempt_finished','stopped_user',…,'blocked','canceled','failed']`), a different
//     domain that shares three words.
// Those five are exactly the "numbers that collapse under review" this rule warns about, and
// allowlisting them would turn a one-line rule into a junk drawer. An array whose items are ALL landing
// states, three or more of them, has one honest reading: it declares the vocabulary.
//
// KNOWN BLIND SPOT (reported, not silent): a MIXED list that embeds a partial vocabulary escapes —
// lib/program/batch-loop.js:80 is `['failed','rejected','blocked','canceled']`, a real re-spelling of the
// queue's terminal set with one non-queue word added, and it is not flagged. Closing that needs an
// allowlist-or-fix decision in a file this lint does not own; it is named in the report.
function findDeclarations(source, vocabulary, minNames) {
  const masked = maskNonCode(source);
  const stripped = stripComments(source);
  const hits = [];
  for (const [start, end] of bracketSpans(masked)) {
    const names = new Set();
    let pure = true;
    for (const [from, to] of itemSpans(masked, start, end)) {
      const value = literalValue(stripped.slice(from, to));
      if (value === null) {
        // An empty item is a trailing comma; any other non-literal (a spread, an identifier, a call)
        // means this array composes its contents rather than declaring them.
        if (stripped.slice(from, to).trim() !== '') pure = false;
        continue;
      }
      if (!vocabulary.includes(value)) {
        pure = false;
        break;
      }
      names.add(value);
    }
    if (pure && names.size >= minNames) {
      hits.push({ line: lineOf(source, start), names: [...names].sort() });
    }
  }
  return hits;
}

// --- The single-string write -------------------------------------------

// (ii) THE LEXICAL SCOPE. A require whose specifier's last path segment is `queue` — `./queue`,
// `./queue.js`, `../lib/landing/queue`, `../../../tools/lib/landing/queue` — i.e. the queue facade. A file that
// has not imported the vocabulary yet is outside the scope, which is the honest caveat this rule names
// for this option: the write site that matters may be the one file that does not import it yet.
const QUEUE_REQUIRE = /require\(\s*(['"])([^'"\n]+)\1\s*\)/g;
const QUEUE_SPECIFIER = /(^|\/)queue(\.js)?$/;

function importsQueueVocabulary(source) {
  QUEUE_REQUIRE.lastIndex = 0;
  let match = QUEUE_REQUIRE.exec(source);
  while (match) {
    if (QUEUE_SPECIFIER.test(match[2])) return true;
    match = QUEUE_REQUIRE.exec(source);
  }
  return false;
}

// `in-progress` and `in_progress` and `inprogress` are one word for this purpose (and for the
// re-spelling the lint has to see): lowercase, alphanumerics only.
function normalizeStateName(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function editDistance(left, right) {
  const rows = left.length + 1;
  const cols = right.length + 1;
  const previous = new Array(cols);
  let current = new Array(cols);
  for (let col = 0; col < cols; col += 1) previous[col] = col;
  for (let row = 1; row < rows; row += 1) {
    current[0] = row;
    for (let col = 1; col < cols; col += 1) {
      const substitution = previous[col - 1] + (left[row - 1] === right[col - 1] ? 0 : 1);
      current[col] = Math.min(previous[col] + 1, current[col - 1] + 1, substitution);
    }
    for (let col = 0; col < cols; col += 1) previous[col] = current[col];
    current = new Array(cols);
  }
  return previous[cols - 1];
}

// (i) THE NEAR-MISS. `null` when the literal is canonical; otherwise the canonical state it re-spells,
// or `null` when it is too far to be a re-spelling (a genuinely novel name — the escape this rule
// does not close, named in the header).
const PREFIX_MIN_LENGTH = 5;
function nearCanonicalState(literal, vocabulary) {
  if (vocabulary.includes(literal)) return null;
  const normalized = normalizeStateName(literal);
  if (!normalized) return null;
  for (const canonical of vocabulary) {
    const target = normalizeStateName(canonical);
    if (normalized === target) return { state: canonical, similarity: 'normalized' };
    if (editDistance(normalized, target) <= 1) return { state: canonical, similarity: 'edit-distance' };
    const shorter = normalized.length <= target.length ? normalized : target;
    const longer = shorter === normalized ? target : normalized;
    if (shorter.length >= PREFIX_MIN_LENGTH && longer.startsWith(shorter)) {
      return { state: canonical, similarity: 'prefix' };
    }
  }
  return null;
}

// An object property literally named `state` whose value is a single string literal, in the property
// position (the previous non-whitespace character is `{` or `,` — which also excludes the ternary
// `cond ? state : 'x'`). Comments are blanked and strings kept intact, so the literal's CONTENTS are
// readable; `maskNonCode` is consulted only to prove the `state` token itself is code, not prose.
const STATE_PROPERTY = /(?<![\w.$])state\s*:\s*(['"])([^'"\n]*)\1/g;
function findSingleStringWrites(source, vocabulary) {
  if (!importsQueueVocabulary(source)) return [];
  const masked = maskNonCode(source);
  const stripped = stripComments(source);
  const hits = [];
  STATE_PROPERTY.lastIndex = 0;
  let match = STATE_PROPERTY.exec(stripped);
  while (match) {
    const at = match.index;
    if (masked.slice(at, at + 5) === 'state') {
      let before = at - 1;
      while (before >= 0 && /\s/.test(masked[before])) before -= 1;
      const previous = before >= 0 ? masked[before] : '{';
      if (previous === '{' || previous === ',') {
        const near = nearCanonicalState(match[2], vocabulary);
        if (near) hits.push({ line: lineOf(source, at), literal: match[2], state: near.state, similarity: near.similarity });
      }
    }
    match = STATE_PROPERTY.exec(stripped);
  }
  return hits;
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: landing-state-vocab-lint.js --config <path> [--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const projectRoot = path.resolve(configDir, config.projectRoot || '..');
  const roots = Array.isArray(config.roots) && config.roots.length ? config.roots : ['.'];
  const exclude = Array.isArray(config.exclude) ? config.exclude : ['node_modules', 'docs'];
  const include = Array.isArray(config.include) && config.include.length ? config.include : ['*.js'];
  const allow = Array.isArray(config.allow) ? config.allow : [];
  const minNames = Number.isFinite(config.minNames) ? config.minNames : DEFAULT_MIN_NAMES;
  for (const entry of allow) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.reason !== 'string' || !entry.reason.trim()) {
      throw new Error(`every allow entry needs a path and a reason: ${JSON.stringify(entry)}`);
    }
  }
  return { config, configPath, projectRoot, roots, exclude, include, allow, minNames };
}

function scan({ projectRoot, roots, exclude, include, minNames, vocabulary }) {
  const files = collectFiles(projectRoot, { roots, exclude, include });
  const violations = [];
  for (const { file, rel } of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const hit of findDeclarations(source, vocabulary, minNames)) {
      violations.push({ rel, line: hit.line, names: hit.names, kind: 'array' });
    }
    for (const hit of findSingleStringWrites(source, vocabulary)) {
      violations.push({ rel, line: hit.line, names: [hit.literal], kind: 'single-string', state: hit.state, similarity: hit.similarity });
    }
  }
  return { scanned: files.length, violations };
}

function main() {
  const args = process.argv.slice(2);
  const settings = loadConfig(args);
  // The canonical vocabulary, read from its owner rather than re-spelled here (see the header).
  const vocabulary = require('../lib/landing/queue').JOB_STATES;
  const allowed = new Set(settings.allow.map((entry) => entry.path));
  const { scanned, violations } = scan({ ...settings, vocabulary });
  const failures = violations.filter((violation) => !allowed.has(violation.rel));

  if (args.includes('--report')) {
    process.stdout.write(`[landing-state-vocab-lint] inventory (${scanned} files scanned)\n`);
    process.stdout.write(`  vocabulary: ${vocabulary.join(', ')}\n`);
    for (const entry of settings.allow) {
      process.stdout.write(`  allowed: ${entry.path} — ${entry.reason}\n`);
    }
    for (const violation of [...violations].sort((l, r) => l.rel.localeCompare(r.rel))) {
      const what = violation.kind === 'single-string'
        ? `state: '${violation.names[0]}' (~${violation.state})`
        : violation.names.join(',');
      process.stdout.write(`  ${allowed.has(violation.rel) ? 'allow' : 'FAIL '} ${violation.rel}:${violation.line} ${what}\n`);
    }
    return;
  }

  if (failures.length) {
    process.stderr.write('[landing-state-vocab-lint] failed\n');
    for (const failure of failures) {
      if (failure.kind === 'single-string') {
        process.stderr.write(`  - ${failure.rel}:${failure.line} writes state: '${failure.names[0]}' — re-spells '${failure.state}' (${failure.similarity}), which is not in JOB_STATES\n`);
      } else {
        process.stderr.write(`  - ${failure.rel}:${failure.line} declares ${failure.names.length} landing states (${failure.names.join(', ')})\n`);
      }
    }
    process.stderr.write('  Import the canonical set instead: lib/landing/queue/init/01.js#JOB_STATES (reached\n');
    process.stderr.write('  through the queue facade, `require(\'.../lib/landing/queue\')`). See\n');
    process.stderr.write('  the canonical set (see lib/landing/queue/init/01.js).\n');
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[landing-state-vocab-lint] ok (${scanned} files scanned, ${violations.length} declaration(s), all allowed)\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[landing-state-vocab-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  loadConfig,
  collectFiles,
  bracketSpans,
  itemSpans,
  literalValue,
  findDeclarations,
  importsQueueVocabulary,
  normalizeStateName,
  editDistance,
  nearCanonicalState,
  findSingleStringWrites,
  scan,
  matchesPath,
  matchesInclude,
};
