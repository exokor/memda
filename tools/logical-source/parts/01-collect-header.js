'use strict';
const S = require('../state');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ENTRY_DIGEST_ALGORITHM = 'sha256';
const STATE_HEADER_RE = /^const\s+S\s*=\s*require\((['"])[^'"]*\1\);$/;
const DIRECTIVE_LINE_RE = /^(['"])[^'"]*\1;$/;
const EXPORT_LINE_RE = /^exports\.[A-Za-z_$][\w$]* = [A-Za-z_$][\w$]*;$/;
const DESTRUCTURE_BLOCK_RE = /^\{ const __split_t = ([\s\S]+?); (?=[A-Za-z_$][\w$]* = __split_t\.)((?:[A-Za-z_$][\w$]* = __split_t\.[A-Za-z_$][\w$]*; )+)\}$/;
const HEADER_ENTRY_RE = /^(?:(['"])use strict\1;|const\s+[A-Za-z_$][\w$]*\s*=)/;



// The repo root: walk up from __dirname to the first directory holding `.git` (a DIRECTORY in a
// normal clone, a FILE in a linked worktree) or `.gitattributes`. Throws rather than guessing
// when neither exists all the way to the filesystem root.
function repoRoot() {
  if (S.cachedRepoRoot) return S.cachedRepoRoot;
  let current = path.resolve(S.__dirname);
  for (;;) {
    if (fs.existsSync(path.join(current, '.git')) || fs.existsSync(path.join(current, '.gitattributes'))) {
      S.cachedRepoRoot = current;
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) throw new Error(`logical-source: no repo root (.git or .gitattributes) above ${S.__dirname}`);
    current = parent;
  }
}

function manifestDir(root) {
  return path.join(root, ...S.MANIFEST_DIR_SEGMENTS);
} // root -> { stamp, byEntry }

function loadManifestIndex(root) {
  const dir = manifestDir(root);
  let stamp = null;
  let stat = null;
  try {
    stat = fs.statSync(dir);
  } catch {
    /* expected: a tree with no split manifests has no manifest directory */
  }
  if (stat) stamp = `${stat.mtimeMs}:${stat.size}`;

  const cached = S.manifestIndexCache.get(root);
  if (cached && cached.stamp === stamp) return cached.byEntry;

  const byEntry = new Map();
  // The manifest's own file name, so the positions sidecar is spelled from the manifest the
  // tree actually holds rather than from a second copy of the slug rule.
  const nameByEntry = new Map();
  if (stamp !== null) {
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
    } catch {
      /* expected: an unreadable manifest directory contributes no manifests */
    }
    for (const name of names) {
      let parsed = null;
      try {
        parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      } catch {
        /* expected: an unparsable manifest names no entry */
      }
      if (parsed && typeof parsed.entry === 'string' && Array.isArray(parsed.files)) {
        byEntry.set(parsed.entry, parsed);
        nameByEntry.set(parsed.entry, name);
      }
    }
  }
  S.manifestIndexCache.set(root, { stamp, byEntry, nameByEntry });
  return byEntry;
}

// The manifest file name the tree holds for an entry (`packages/ctm-server.js.json`), or null
// on a tree with no manifest for it.
function manifestNameFor(entryRelPath, { root = repoRoot() } = {}) {
  loadManifestIndex(root);
  const cached = S.manifestIndexCache.get(root);
  return (cached && cached.nameByEntry.get(entryRelPath)) || null;
}

// manifestFor(entryRelPath, { root }) -> the parsed manifest naming that entry, or null.
function manifestFor(entryRelPath, { root = repoRoot() } = {}) {
  return loadManifestIndex(root).get(entryRelPath) || null;
}

// The plan of record for an entry. The slug is `/` -> `-` with the extension dropped
// (tools/split-file.js planCommand's default --out, and tools/check-isolated-commit.js planPathFor);
// planPathFor() below is that path spelled once, exported so the commit checker can stop carrying
// its own copy of the rule.
function planSlug(entryRelPath) {
  return String(entryRelPath).replace(/\//g, '-').replace(/\.[^.]*$/, '');
}

// planPathFor(entryRelPath) -> the REPO-RELATIVE plan path (`lint/split-plans/<slug>.json`), posix.
// Byte-for-byte the path tools/check-isolated-commit.js requires a split commit to stage next to the
// manifest.
function planPathFor(entryRelPath) {
  return path.posix.join(...S.PLAN_DIR_SEGMENTS, `${planSlug(entryRelPath)}.json`);
} // `${root}\0${entry}` -> { stamp, plan }

function planFor(entryRelPath, { root = repoRoot() } = {}) {
  const absolute = path.resolve(root, planPathFor(entryRelPath));
  let stamp = null;
  let stat = null;
  try {
    stat = fs.statSync(absolute);
  } catch {
    /* expected: a tree that was never planned (or a fixture repo) has no plan file */
  }
  if (stat) stamp = `${stat.mtimeMs}:${stat.size}`;

  const key = `${root}\u0000${entryRelPath}`;
  const cached = S.planCache.get(key);
  if (cached && cached.stamp === stamp) return cached.plan;

  let plan = null;
  if (stamp !== null) {
    try {
      plan = JSON.parse(fs.readFileSync(absolute, 'utf8'));
    } catch {
      /* expected: an unparsable plan normalizes nothing rather than throwing at the pin lint */
    }
  }
  S.planCache.set(key, { stamp, plan });
  return plan;
}

// The positions sidecar's repo-relative path, derived from the MANIFEST's own file name so the
// two spellings can never drift apart (`lint/split-manifests/<name>.json` -> `lint/split-positions/<name>.json`;
// e.g. `packages/ctm-server.js.json`). Falls back to the splitter's slug rule on a tree with no
// manifest, which is only ever a tree where writePositions() refuses anyway.
function positionsPathFor(entryRelPath, { root = repoRoot() } = {}) {
  const name = manifestNameFor(entryRelPath, { root })
    || `${String(entryRelPath).replace(/^\.\//, '').replace(/\//g, '-')}.json`;
  return path.posix.join(...S.POSITIONS_DIR_SEGMENTS, name);
} // `${root}\0${entry}` -> { stamp, data }

function positionsFor(entryRelPath, { root = repoRoot() } = {}) {
  const absolute = path.resolve(root, positionsPathFor(entryRelPath, { root }));
  let stamp = null;
  let stat = null;
  try {
    stat = fs.statSync(absolute);
  } catch {
    /* expected: a tree that never wrote positions has no sidecar */
  }
  if (stat) stamp = `${stat.mtimeMs}:${stat.size}`;

  const key = `${root}\u0000${entryRelPath}`;
  const cached = S.positionsCache.get(key);
  if (cached && cached.stamp === stamp) return cached.data;

  let data = null;
  if (stamp !== null) {
    try {
      const parsed = JSON.parse(fs.readFileSync(absolute, 'utf8'));
      if (parsed && parsed.version === 1 && typeof parsed.planSha256 === 'string'
        && parsed.files && typeof parsed.files === 'object') data = parsed;
    } catch {
      /* expected: an unparsable sidecar is ignored (span pairing is still tried first) */
    }
  }
  S.positionsCache.set(key, { stamp, data });
  return data;
} // `${root}\0${entry}` -> { stamp, digest }

function planDigestFor(entryRelPath, { root = repoRoot() } = {}) {
  const absolute = path.resolve(root, planPathFor(entryRelPath));
  let stamp = null;
  let stat = null;
  try {
    stat = fs.statSync(absolute);
  } catch {
    /* expected: a fixture tree has no plan file */
  }
  if (stat) stamp = `${stat.mtimeMs}:${stat.size}`;

  const key = `${root}\u0000${entryRelPath}`;
  const cached = S.planDigestCache.get(key);
  if (cached && cached.stamp === stamp) return cached.digest;

  let digest = null;
  if (stamp !== null) {
    try {
      digest = crypto.createHash(ENTRY_DIGEST_ALGORITHM).update(fs.readFileSync(absolute)).digest('hex');
    } catch {
      /* expected: an unreadable plan is no digest */
    }
  }
  S.planDigestCache.set(key, { stamp, digest });
  return digest;
}

// The sidecar applies to a read only when its planSha256 is the CURRENT plan's: the recorded
// statement positions are the plan's original line numbers, so a plan that moved on invalidates them.
function applicablePositions(entryRelPath, { root }) {
  const sidecar = positionsFor(entryRelPath, { root });
  if (!sidecar) return null;
  const digest = planDigestFor(entryRelPath, { root });
  return digest && sidecar.planSha256 === digest ? sidecar : null;
}
function loadAcorn() {
  if (S.acornModule !== undefined) return S.acornModule;
  try {
    S.acornModule = require('../../../node_modules/acorn');
  } catch (_ctm) {
    try {
      S.acornModule = require('acorn');
    } catch (_root) {
      S.acornModule = null; /* expected: no acorn -> load-order view, reported once by reassemble() */
    }
  }
  return S.acornModule;
}
function restoreDestructures(text, kinds, declared) {
  if (!kinds) return text;
  // A post-split whole-module assignment is not a destructure. Bound each candidate before
  // matching its initializer, so an unsupported block cannot consume a later declaration.
  const masked = S.maskNonCode(text);
  const starts = /\{ const __split_t = /g;
  const restored = [];
  let cursor = 0;
  let match;
  while ((match = starts.exec(masked))) {
    let depth = 1;
    let end = match.index + 1;
    while (end < masked.length && depth > 0) {
      if (masked[end] === '{') depth += 1;
      else if (masked[end] === '}') depth -= 1;
      end += 1;
    }
    if (depth !== 0) break;
    const block = text.slice(match.index, end);
    const rewritten = block.replace(DESTRUCTURE_BLOCK_RE, (whole, init, assignments) => {
      const properties = [];
      // The keyword comes from the plan's kind table, but a MAINTAINED EDIT may add a binding
      // to an existing destructured require (which added failurePrimaryExitCode/receiptRecordedFailRow
      // to the broker require in init/01.js) and the frozen plan names no kind for it. The block is ONE
      // declaration, so the keyword its recorded bindings share applies to every binding in it: a name
      // with no recorded kind joins that keyword instead of leaving the raw `__split_t` assignment the
      // source-shape check rejects. Conflicting recorded kinds still refuse, and a block with NO
      // recorded kind is left exactly as before (the plan never proved it was a declaration).
      //
      // The one thing the tolerance may not do is re-declare: the normalized view is the PRE-split
      // program, ONE module, so a top-level name this read already declared cannot also be a binding of
      // this block (`restoreDeclarationKeywords` keeps `declared` for the same reason -- re-declaring
      // made the view unparseable). A block naming one is an unsupported shape and stays raw, which is
      // what the mixed-neighbour fixture pins (`cfg` is restored at `S.cfg = { ... }` first).
      for (const match of assignments.matchAll(/([A-Za-z_$][\w$]*) = __split_t\./g)) {
        if (declared && declared.has(match[1])) return whole;
      }
      let kind = null;
      for (const match of assignments.matchAll(/([A-Za-z_$][\w$]*) = __split_t\.([A-Za-z_$][\w$]*); /g)) {
        const bindingKind = kinds[match[1]];
        if (bindingKind !== undefined) {
          if (kind === null) kind = bindingKind;
          else if (bindingKind !== kind) return whole;
        }
        properties.push(match[1] === match[2] ? match[1] : `${match[2]}: ${match[1]}`);
      }
      if (kind !== 'const' && kind !== 'let' && kind !== 'var') return whole;
      for (const match of assignments.matchAll(/([A-Za-z_$][\w$]*) = __split_t\./g)) declared.add(match[1]);
      return `${kind} { ${properties.join(', ')} } = ${init};`;
    });
    restored.push(text.slice(cursor, match.index), rewritten);
    cursor = end;
    starts.lastIndex = end;
  }
  return restored.join('') + text.slice(cursor);
}
function collectHeaderPureDeclsParsed(headerLines, context, acorn) {
  const text = headerLines.join('\n');
  let program;
  try {
    program = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true, allowHashBang: true });
  } catch (_unparseable) { /* expected: a header that is not a statement list -> the line test */ return false; }
  for (const node of program.body) {
    if (node.type !== 'VariableDeclaration' || node.kind !== 'const' || node.declarations.length !== 1) continue;
    const id = node.declarations[0].id;
    if (id.type !== 'Identifier' || !context.pure.has(id.name) || context.pureDecls.has(id.name)) continue;
    const lineStart = text.lastIndexOf('\n', node.start - 1) + 1;
    const lineEnd = text.indexOf('\n', node.end);
    context.pureDecls.set(id.name, text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd).split('\n'));
  }
  return true;
}
function collectHeaderPureDecls(headerLines, context) {
  const acorn = loadAcorn();
  if (acorn && collectHeaderPureDeclsParsed(headerLines, context, acorn)) return;
  let current = null;
  for (const line of headerLines) {
    const match = /^const\s+([A-Za-z_$][\w$]*)\s*=/.exec(line);
    if (match && context.pure.has(match[1])) {
      current = [line];
      if (!context.pureDecls.has(match[1])) context.pureDecls.set(match[1], current);
      continue;
    }
    if (HEADER_ENTRY_RE.test(line) || current === null) { current = null; continue; }
    current.push(line);
  }
}

// Undo shorthand expansion only at a complete object property's value boundary. A member at the
// start of a conditional, binary expression or call is an explicit value, not a shorthand.
function restoreShorthandMembers(text, canonicalName) {
  const acorn = loadAcorn();
  if (!acorn) return text;
  let ast;
  try { ast = acorn.parse(text, { ecmaVersion: 'latest', allowHashBang: true }); }
  catch { return text; } // The existing whole-body parser owns malformed-input refusals.
  const edits = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'ObjectExpression') {
      for (const property of node.properties) {
        const value = property.value;
        if (property.type !== 'Property' || property.kind !== 'init' || property.computed
          || property.method || property.shorthand || property.key.type !== 'Identifier'
          || value?.type !== 'MemberExpression' || value.computed || value.optional
          || value.object.type !== 'Identifier' || value.property.type !== 'Identifier') continue;
        if (canonicalName(value.object.name, value.property.name) !== property.key.name) continue;
        if (text.slice(property.key.end, value.start) !== ': '
          || text.slice(value.start, value.end) !== `${value.object.name}.${value.property.name}`) continue;
        edits.push([property.key.end, value.end]);
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  };
  visit(ast);
  for (const [start, end] of edits.sort((a, b) => b[0] - a[0])) text = text.slice(0, start) + text.slice(end);
  return text;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Rule 4 (first, so a re-declared init statement is a declaration again before rule 1 looks at it):
// `S.<name> = ` at COLUMN 0 was `<kind> <name> = ` before the split, for every binding the plan
// records as const/let/var -- but only at the binding's FIRST column-0 occurrence across the whole
// read (`declared` is shared by every file of one readLogicalSource call, in manifest order). The
// second column-0 `S.<name> = ` of a let/var is the original's top-level REASSIGNMENT (server.js
// `let _errorSinkRuntimeRollup = null;` ... `_errorSinkRuntimeRollup = createErrorSinkRuntimeRollup(`,
// re-declaring it makes the view unparseable), and an indented one
// sits inside a function body, where the original was a plain assignment too. Both stay what rule 1
// leaves of them (`<name> = `). Parts hold only declarations, so their bodies never start a line
// with `S.<name> =` at column 0; init files are concatenated in the original's statement order, so
// the first column-0 occurrence is the declaration.
function restoreDeclarationKeywords(text, kinds, declared) {
  if (!kinds) return text;
  const restore = (name) => {
    const kind = kinds[name];
    if (kind !== 'const' && kind !== 'let' && kind !== 'var') return null;
    if (declared.has(name)) return null;
    declared.add(name);
    return kind;
  };
  return text.split('\n').map((line) => {
    // `S.NAME = <init>` on one line, or `S.NAME =` with the initializer wrapped onto the next line --
    // the emitter keeps the original initializer bytes, so both spellings occur.
    const match = /^S\.([A-Za-z_$][\w$]*) =(?= |$)/.exec(line);
    if (match) {
      const kind = restore(match[1]);
      if (kind) line = `${kind} ${match[1]} =${line.slice(match[0].length)}`;
    }
    if (/^(?:S\.|const |let |var |\{ const __split_t)/.test(line)) {
      // A second top-level statement on the same column-0 line (`const a = x; const b = y;` was
      // emitted as `S.a = x; S.b = y;`): the `; S.NAME = ` after a top-level statement is a
      // declaration too. Indented lines are function bodies and never match.
      line = line.replace(/; S\.([A-Za-z_$][\w$]*) =(?= (?!__split_t\.))/g, (whole, name) => {
        const kind = restore(name);
        return kind ? `; ${kind} ${name} =` : whole;
      });
    }
    return line;
  }).join('\n');
}

// Rule 5: the closure-guard seam. A moved function that read `require`, `module`,
// `__dirname` or `__filename` reads the ENTRY's through the state object (`S.__require(...)`,
// `S.__module`, `S.__dirname`, `S.__filename`, bound by the loader's second line), so the
// runtime-closure policy keeps attributing the load to the entry. Pre-split the spelling was the
// bare identifier.
function restoreEntrySeams(text) {
  const bare = (name) => (name === 'require' || name === 'module' ? name : `__${name}`);
  return restoreShorthandMembers(text, (alias, name) => alias === 'S' && /^__(require|module|dirname|filename)$/.test(name)
    ? bare(name.slice(2)) : null)
    .replace(/\bS\.__(require|module|dirname|filename)\b/g, (whole, name) => bare(name));
}

// Rule 2: a call to a function declared in ANOTHER part carries that part's alias, and the
// same rule expands an object-literal shorthand `{ fn }` to `{ fn: <alias>.fn }` (refOp's shorthand
// branch in tools/split-file/rewrite-ops.js). Both spellings are undone. Only the alias/name pairs
// the plan lists -- nothing else is an identifier the splitter invented.
function restorePartAliases(text, parts) {
  const namesByAlias = new Map();
  for (const part of Array.isArray(parts) ? parts : []) {
    if (!part || typeof part.alias !== 'string' || part.alias === '') continue;
    namesByAlias.set(part.alias, new Set(Array.isArray(part.names) ? part.names : []));
  }
  if (namesByAlias.size === 0) return text;
  const known = (alias, name) => { const names = namesByAlias.get(alias); return Boolean(names && names.has(name)); };
  // One pass per shape over the whole text (a per-name loop over every alias/name pair is far more
  // costly than a single pass with a set lookup).
  return restoreShorthandMembers(text, (alias, name) => known(alias, name) ? name : null)
    .replace(/(?<!\bP\.)\b([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\b/g, // a `P.<alias>.<name>` member is not the splitter's spelling
      (whole, alias, name) => (known(alias, name) ? name : whole));
}

// Rule 1: every name the split moved onto the state object is spelled bare in the entry's text and
// `S.<name>` in the emitted ones. The set is exactly what tools/split-file/rewrite-ops.js
// writes as `S.<name>`: plan.state.bound (the non-pure consts and classes) plus plan.state.mutable
// (the let/var bindings, whose statement-start declaration rule 4 restored first). The shorthand
// `{ x }` -> `{ x: S.x }` expansion of the same rule is undone here too.
function restoreStateNames(text, stateNames) {
  const names = new Set(Array.isArray(stateNames) ? stateNames : []);
  if (names.size === 0) return text;
  return restoreShorthandMembers(text, (alias, name) => alias === 'S' && names.has(name) ? name : null)
    .replace(/\bS\.([A-Za-z_$][\w$]*)\b/g, (whole, name) => (names.has(name) ? name : whole));
}

// Rule 3: a relative `require` specifier was rebased to the emitted file's directory.
// Resolve it from that directory to a repo path, then re-express it relative to the ENTRY's
// directory in the entry's own spelling (`./lib/x`, or `../shared/x` when the original left the
// entry's directory -- the splitter refused the latter and left such server.js requires in the emitted
// spelling). A specifier that leaves the repo, or is not
// relative, is left exactly as written.
function rebaseRequiresToEntry(text, fileDir, entryDir) {
  // Only a require in CODE was rebased by the emitter; the same text inside a comment or a string
  // (`// cannot require('./db') directly`) was left alone and must stay alone.
  const masked = S.maskNonCode(text);
  return text.replace(/(?<![\w$])require\((\s*)(['"])([^'"]+)\2(\s*)\)/g, (whole, leading, quote, specifier, trailing, offset) => {
    // Entry-bound S.__require and object methods retain their own resolution base.
    // A mention in a comment or string is never a runtime import.
    const preceding = masked.slice(0, offset).trimEnd();
    if (masked.slice(offset, offset + 7) !== 'require'
      || (preceding.endsWith('.') && !preceding.endsWith('...'))) return whole;
    if (!/^\.\.?\//.test(specifier)) return whole;
    const resolved = path.posix.normalize(path.posix.join(fileDir, specifier));
    if (path.posix.isAbsolute(resolved) || resolved.startsWith('..')) return whole;
    const relative = path.posix.relative(entryDir, resolved);
    if (relative === '') return whole;
    // `../shared/x` from the entry's directory is a legitimate spelling (server.js requires
    // ../shared/* throughout); only a specifier that leaves the REPO was refused above.
    return `require(${leading}${quote}${relative.startsWith('.') ? relative : `./${relative}`}${quote}${trailing})`;
  });
}

// A copied pure template can contain blank lines. A separator belongs to the header only when it
// falls outside a declaration; statement locations keep string/comment contents opaque.
function emittedHeaderEnd(lines, start) {
  let declarations = [];
  const acorn = loadAcorn();
  if (acorn) {
    try {
      declarations = acorn.parse(lines.join('\n'), { ecmaVersion: 'latest', sourceType: 'script',
        allowReturnOutsideFunction: true, allowHashBang: true, locations: true }).body
        .filter(node => node.type === 'VariableDeclaration');
    } catch (_unparseable) { /* expected: malformed emitted text retains the existing reader refusal */ }
  }
  let end = start;
  while (end < lines.length) {
    if (lines[end].trim() !== '') { end += 1; continue; }
    const spanning = declarations.find(node => node.loc.start.line - 1 < end && node.loc.end.line - 1 > end);
    if (!spanning) break;
    end = spanning.loc.end.line;
  }
  return end;
}

// The exact leading frame discarded by the canonical normalized reader. Policy consumers
// must inspect it separately: later copies of pure declarations do not survive reassembly.
// Reuse the same directive/state recognition and multiline-aware boundary as the reader.
function generatedHeaderText(text) {
  const lines = text.split('\n');
  let directives = 0;
  while (directives < lines.length && DIRECTIVE_LINE_RE.test(lines[directives])) directives += 1;
  if (directives === lines.length || !STATE_HEADER_RE.test(lines[directives])) return '';
  return lines.slice(0, emittedHeaderEnd(lines, directives)).join('\n');
}

// One emitted file, its surface rewrites undone in a fixed order: 4, (5), 2, 1, 3
// (so `S.cfg = pAlias.fn(...)` resolves fully: declaration, then the call, then the state reads),
// with the entry seams (rule 5) restored right after the declaration keywords.
function normalizeEmittedFile(text, fileRelPath, context) {
  const lines = text.split('\n');
  // A directive prologue (`'use strict';`) is repeated in every emitted header, and
  // removed from the statements; the first header seen records it so the reassembly can put it back.
  let directives = 0;
  while (directives < lines.length && DIRECTIVE_LINE_RE.test(lines[directives])) directives += 1;
  let header = 0;
  if (directives < lines.length && STATE_HEADER_RE.test(lines[directives])) {
    header = emittedHeaderEnd(lines, directives);
    if (context.directives === null) context.directives = lines.slice(0, directives);
    collectHeaderPureDecls(lines.slice(directives, header), context);
  }
  let end = lines.length;
  while (end > header && (lines[end - 1].trim() === '' || EXPORT_LINE_RE.test(lines[end - 1]))) end -= 1;
  // Init files can end in removed pure declarations: their comments/blank declaration slots survive
  // after the last AST statement. Preserve their original frame for the trailing-drop pairing below.
  const rawEnd = lines.slice(end).some(line => EXPORT_LINE_RE.test(line)) ? end : lines.length;
  let rawSkip = 0;
  while (rawSkip < 2 && header + rawSkip < rawEnd && lines[header + rawSkip] === '') rawSkip += 1;
  if (!context.trailingFrames) context.trailingFrames = new Map();
  context.trailingFrames.set(fileRelPath, {
    bodyLines: Math.max(0, rawEnd - header - rawSkip), blankLines: rawEnd - end,
  });
  // tools/split-file/rewrite-ops.js writes `${header}\n${body}`: one separator blank line, then the
  // body, which is the ORIGINAL bytes from the previous statement's line terminator on -- so a
  // second empty line follows (none for the file's first statement, which starts at byte 0). Both
  // go; a blank line the original had before the first statement's comment stays.
  let skip = 0;
  while (skip < 2 && header + skip < end && lines[header + skip] === '') skip += 1;
  // A range that begins right after a `;` opens with the rest of that line -- the previous
  // statement's trailing comment (` // five seconds of silence`). Inside one file the
  // concatenation re-joins it to the line it came from; at a file start it stands alone, one line
  // the original did not have. The reassembly lifts it back onto the previous statement's line.
  if (header + skip < end && /^\s+\/[/*]/.test(lines[header + skip])) context.leadingFragment.add(fileRelPath);
  let body = lines.slice(header + skip, end).join('\n');
  body = restoreDeclarationKeywords(body, context.kinds, context.declared);
  body = restorePartAliases(body, context.parts);
  body = restoreStateNames(body, context.stateNames);
  body = restoreDestructures(body, context.kinds, context.declared);
  body = rebaseRequiresToEntry(body, path.posix.dirname(fileRelPath), context.entryDir);
  // Rule 5 last: an entry-bound `S.__require(spec)` already carries the ENTRY-relative spec (the loader
  // binds S.__require to the entry's require), so it is restored to the bare keyword only after the
  // part-relative requires above were rebased -- rebasing skips the `.`-prefixed seam (see the guard).
  body = restoreEntrySeams(body);
  return body;
}

// A state name a post-split edit introduced or renamed (env-one-name turned `S.MEMDA_<X>` into
// `S.MEMDA_<X>` in the emitted files; the plan, the frozen record of the split, still names
// MEMDA_<X>). `S` is the split's reserved state identifier -- every emitted part/init file binds it
// exactly once, `const S = require('../state')`, and the planner never emits another binding of it --
// so every `S.<name>` in an emitted file is a state reference, and its name is restored like a planned
// one. The `S.__<seam>` names are the loader's module seams (rule 5), never state. A name with no
// planned kind keeps its plain assignment (rule 1 restores a keyword only from plan.state.kinds).
function postSplitStateNames(entryRelPath, plan, { root }) {
  const manifest = manifestFor(entryRelPath, { root });
  if (!manifest) return [];
  const layout = plan.layout || {};
  const stateFile = typeof layout.dir === 'string' && typeof layout.state === 'string' ? path.posix.join(layout.dir, layout.state) : null;
  const names = new Set();
  for (const relativePath of manifest.files) {
    if (relativePath === entryRelPath || relativePath === stateFile) continue;
    let text;
    try { text = fs.readFileSync(path.resolve(root, relativePath), 'utf8'); } catch { /* expected: a missing emitted file is reported by the read that follows */ continue; }
    for (const match of text.matchAll(/\bS\.([A-Za-z_$][\w$]*)/g)) {
      if (!match[1].startsWith('__')) names.add(match[1]);
    }
  }
  return [...names];
}

// The plan a normalized read needs. Called only after manifestFor(entry) came back non-null, so a
// missing plan here means the split was committed half-written -- a manifest whose plan was never
// staged -- and silently serving the raw view would hide it behind pin failures that look
// like content regressions. Throw instead.
function normalizationContext(entryRelPath, { root }) {
  const plan = planFor(entryRelPath, { root });
  if (!plan) {
    throw new Error(`logical-source: ${entryRelPath} has a split manifest but no plan at `
      + `${planPathFor(entryRelPath)}; a split commit carries both`);
  }
  const layout = plan.layout || {};
  // A respell pass renamed every MEMDA_<X> binding MEMDA_<X> in the emitted parts after the plan's
  // name table was written, so a plan name MEMDA_<X> is emitted as S.MEMDA_<X>: both spellings restore.
  const planNames = [...((plan.state && plan.state.mutable) || []), ...((plan.state && plan.state.bound) || [])];
  const respelled = planNames.filter((name) => name.startsWith('MEMDA_')).map((name) => `MEMDA_${name.slice('MEMDA_'.length)}`);
  const planKinds = (plan.state && plan.state.kinds) || null;
  const kinds = planKinds && respelled.length
    ? { ...planKinds, ...Object.fromEntries(respelled.filter((name) => !(name in planKinds)).map((name) => [name, planKinds[`MEMDA_${name.slice('MEMDA_'.length)}`]])) }
    : planKinds;
  return {
    entryDir: path.posix.dirname(entryRelPath),
    // The two files that are generated end to end: absent from the normalized view.
    generated: new Set([
      entryRelPath,
      typeof layout.dir === 'string' && typeof layout.state === 'string' ? path.posix.join(layout.dir, layout.state) : null,
    ].filter(Boolean)),
    // Exactly the names tools/split-file/rewrite-ops.js writes as `S.<name>`: its `stateNames` set is
    // `plan.state.mutable ∪ plan.state.bound`. `pure` names are emitted verbatim (duplicated into
    // part headers), so they need no rule.
    // Plan names, their MEMDA_->MEMDA_ respellings (with the planned kinds), and every other
    // `S.<name>` a post-split edit introduced -- a superset, so any later rename is restored too.
    stateNames: [...new Set([...planNames, ...respelled, ...postSplitStateNames(entryRelPath, plan, { root })])],
    kinds,
    parts: plan.parts || [],
    // Rule 4's per-read memory: the bound names whose declaration keyword has been restored.
    declared: new Set(),
    // The pure consts (plan.state.pure, in ORIGINAL declaration order -- tools/split-file/plan.js
    // collects them walking the model's statements) and the header copies found while reading.
    pure: new Set((plan.state && plan.state.pure) || []),
    pureOrder: (plan.state && plan.state.pure) || [],
    pureDecls: new Map(),
    directives: null,
    leadingFragment: new Set(),
    // Emitted file -> the plan container holding its statements' original line ranges.
    containers: containersByFile(plan),
    // The positions sidecar, or null. Only consulted when a file's SPAN pairing fails, so an
    // unedited tree reads exactly what it read before the sidecar existed.
    positions: applicablePositions(entryRelPath, { root }),
  };
}

// plan container (a part or an init file) -> its emitted path, by the plan's layout.
function containersByFile(plan) {
  const map = new Map();
  const layout = plan.layout || {};
  if (typeof layout.dir !== 'string') return map;
  for (const part of plan.parts || []) {
    if (typeof layout.parts === 'string' && part && typeof part.id === 'string') {
      map.set(path.posix.join(layout.dir, layout.parts, `${part.id}.js`), { id: part.id, ranges: part.ranges || [] });
    }
  }
  for (const init of plan.init || []) {
    if (typeof layout.init === 'string' && init && typeof init.id === 'string') {
      map.set(path.posix.join(layout.dir, layout.init, `${init.id}.js`), { id: init.id, ranges: init.ranges || [] });
    }
  }
  return map;
}
exports.repoRoot = repoRoot;
exports.manifestDir = manifestDir;
exports.loadManifestIndex = loadManifestIndex;
exports.manifestNameFor = manifestNameFor;
exports.manifestFor = manifestFor;
exports.planSlug = planSlug;
exports.planPathFor = planPathFor;
exports.planFor = planFor;
exports.positionsPathFor = positionsPathFor;
exports.positionsFor = positionsFor;
exports.planDigestFor = planDigestFor;
exports.applicablePositions = applicablePositions;
exports.loadAcorn = loadAcorn;
exports.restoreDestructures = restoreDestructures;
exports.collectHeaderPureDeclsParsed = collectHeaderPureDeclsParsed;
exports.collectHeaderPureDecls = collectHeaderPureDecls;
exports.restoreShorthandMembers = restoreShorthandMembers;
exports.escapeRegExp = escapeRegExp;
exports.restoreDeclarationKeywords = restoreDeclarationKeywords;
exports.restoreEntrySeams = restoreEntrySeams;
exports.restorePartAliases = restorePartAliases;
exports.restoreStateNames = restoreStateNames;
exports.rebaseRequiresToEntry = rebaseRequiresToEntry;
exports.emittedHeaderEnd = emittedHeaderEnd;
exports.generatedHeaderText = generatedHeaderText;
exports.normalizeEmittedFile = normalizeEmittedFile;
exports.postSplitStateNames = postSplitStateNames;
exports.normalizationContext = normalizationContext;
exports.containersByFile = containersByFile;
