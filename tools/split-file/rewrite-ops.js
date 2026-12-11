'use strict';

// The split's rewrite ops.
//
// Every rewrite is a `{ start, end, text }` splice over byte ranges of the ORIGINAL source. The AST is
// never printed back: a rewritten statement is the original bytes with its op list applied, so every byte
// no rule names stays identical ("never reprint the AST"). `buildRewrites()` is the single producer;
// tools/split-file/emit-cjs.js consumes it and tools/split-file/verify.js re-runs the same producer, which is
// what makes `verify` a proof rather than a second guess.
//
// Statement ranges TILE the file (Model contract): `statement.start` is where the previous statement ended
// (0 for the first), so leading comments and blank lines belong to the statement that follows them. The
// declared rules are applied to the acorn node inside that region, never to the trivia; a file body is the
// concatenation of its statements' tile regions.
//
// Exports: buildRewrites({ source, model, plan })
//   -> { stateRel, entryRequireDir, parts: [{ id, alias, relPath, text }], inits: [{ id, relPath, text }],
//        names: Map<fnName, relPath>, splices: [{ file, name, originalLine }], ops, containers }
// buildRewrites throws a SplitRefusal (error.code set) on a construct the rewrite refuses: 'unsupported-destructuring',
// 'statement-not-in-plan', 'overlapping-ops', 'parse-failed'.

// The kind decides how an emitted file is framed. The statement model, the tiling
// ranges and the splice machinery are identical for all three kinds -- only the header, the footer, the
// reference prefixes and the file names differ, so they live in one table instead of three emitters.
//   cjs          : `const S = require('<dir>/state')` + `exports.fn = fn`
//   html-inline  : no header but a comment, no rewriting at all
//   browser-iife : `(function (C) { const S = C.S, P = C.parts; ... })(window.__XCore)`
const STYLES = {
  cjs: {
    refRewrites: true,
    moduleRefRewrites: true,
    directivesInHeaders: true,
    stateRef: 'S.',
    aliasRef: (alias) => `${alias}.`,
    stateHeader: null, // buildRewrites emits `const S = require(...)` itself
  },
  'html-inline': {
    refRewrites: false,       // no identifier is rewritten
    moduleRefRewrites: false,
    directivesInHeaders: false, // a directive prologue stays with the statements it was written among
    stateRef: '',
    aliasRef: (alias) => `${alias}.`,
    stateHeader: null,
  },
  'browser-iife': {
    refRewrites: true,
    moduleRefRewrites: false, // require/module/exports bytes stay verbatim: the file is a browser script
    directivesInHeaders: true,
    stateRef: 'S.',
    aliasRef: (alias) => `P.${alias}.`, // resolved at call time, never destructured at load
    stateHeader: "const S = C.S, P = C.parts;",
    partsFooter: true,
    globalRef: 'window',
  },
  // Dual mode: the file is loaded by the browser as a classic script AND by Node's `require`. The
  // CommonJS globals are reached through the core object's seam exactly as the cjs kind spells it
  // (`module` -> `S.__module`, `exports`/`module.exports` -> `S.__module.exports`, `require` ->
  // `S.__require`), which is the one rewrite `moduleRefOp` already implements. A relative `require`
  // specifier is deliberately NOT rebased: `S.__require` IS the entry's `require`, so the specifier
  // resolves from the entry's directory, unchanged, on both sides of the split.
  'browser-iife-dual': {
    refRewrites: true,
    moduleRefRewrites: true,
    rebaseRequires: false,
    directivesInHeaders: true,
    stateRef: 'S.',
    aliasRef: (alias) => `P.${alias}.`,
    stateHeader: "const S = C.S, P = C.parts;",
    partsFooter: true,
    globalRef: 'globalThis',
  },
};

// Dual mode: the core object lives on `globalThis` (`globalThis === window` in the browser) so the
// same expression works in the classic-script load and in the Node loader's `require`.
function styleForKind(kind, dualMode) {
  if (kind === 'browser-iife' && dualMode) return STYLES['browser-iife-dual'];
  return STYLES[kind] || STYLES.cjs;
}

function styleOf(kind) {
  return STYLES[kind] || STYLES.cjs;
}

const path = require('node:path');

const PARSE_OPTIONS = { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true };
// Every emitted header cites the rule it serves by name plus the public contributor page that explains
// it. The page ships with the repository, so the header never names a file a reader cannot open, and
// it carries no internal section or decision numbers.
const DESIGN_TITLE = 'file-size cap';
const DESIGN_REFERENCE = 'docs/contributing/split-files.md';
const DESIGN_LINE = `// Design: ${DESIGN_TITLE} (${DESIGN_REFERENCE}).`;
const DESTRUCTURE_TEMP = '__split_t';

let acorn = null;
try {
  acorn = require('../../node_modules/acorn');
} catch (_ctm) { /* expected: a checkout without packages/ctm dependencies; try the root copy */
  try { acorn = require('acorn'); } catch (_root) { acorn = null; /* expected: reported on first use */ }
}

function splitRefusal(code, message, extra = {}) {
  const error = new Error(`${code}: ${message}`);
  error.name = 'SplitRefusal';
  error.code = code;
  for (const [key, value] of Object.entries(extra)) if (error[key] === undefined) error[key] = value;
  return error;
}

// Line-number <-> byte-offset index over the original source (1-based lines, like acorn).
function lineStartsOf(source) {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

// First byte of `line` (1-based); offsets past the end clamp to the source length.
function offsetOfLine(starts, line, sourceLength) {
  if (!Number.isFinite(line) || line <= 1) return 0;
  return line - 1 < starts.length ? starts[line - 1] : sourceLength;
}

// The 1-based line holding `offset`.
function lineOfOffset(starts, offset, sourceLength) {
  const target = Math.max(0, Math.min(offset, Math.max(0, sourceLength - 1)));
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= target) low = mid; else high = mid - 1;
  }
  return low + 1;
}

function countLines(text) {
  if (!text) return 0;
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) if (text.charCodeAt(index) === 10) lines += 1;
  return text.endsWith('\n') ? lines - 1 : lines;
}

// `01-boot-env` -> `bootEnv`. The plan normally carries `alias`; this is the fallback.
function camelAlias(id) {
  const cleaned = String(id ?? 'part').replace(/^\d+-/, '');
  const camel = cleaned.replace(/-+([A-Za-z0-9])/g, (_match, char) => char.toUpperCase());
  return /^[A-Za-z_$]/.test(camel) ? camel : `p${camel}`;
}

function toDotSlash(relative) {
  if (!relative) return '.';
  return relative.startsWith('.') ? relative : `./${relative}`;
}

function requirePath(fromDir, targetPath) {
  const relative = path.posix.relative(fromDir, targetPath).replace(/\.js$/, '');
  return toDotSlash(relative);
}

// A directive as `model.directives` may carry it: quoted source text, or the raw directive value.
function directiveLine(value) {
  const text = String(value);
  if (!/^['"]/.test(text)) return `'${text}';`;
  return text.endsWith(';') ? text : `${text};`;
}

// Splice `ops` (absolute byte offsets, non-overlapping, sorted) into source[start, end).
function renderRange(source, start, end, ops) {
  let out = '';
  let cursor = start;
  for (const op of ops) {
    if (op.start < start || op.end > end || op.start < cursor) continue;
    // Insertions at a shared tile boundary belong to exactly one side. A class prefix belongs to
    // the following statement, its terminator to the preceding statement.
    if (op.start === op.end && ((op.affinity === 'left' && op.start === start)
      || (op.affinity === 'right' && op.start === end))) continue;
    out += source.slice(cursor, op.start) + op.text;
    cursor = op.end;
  }
  return out + source.slice(cursor, end);
}

function parseTopLevel(source, options) {
  if (!acorn) throw splitRefusal('no-acorn', 'acorn is not installed (node_modules/acorn)');
  let ast = null;
  try {
    ast = acorn.parse(source, options || PARSE_OPTIONS);
  } catch (error) {
    throw splitRefusal('parse-failed', error.message);
  }
  const byEnd = new Map();
  for (const node of ast.body) byEnd.set(node.end, node);
  return { ast, byEnd };
}

function isDirectiveNode(node) {
  return node.type === 'ExpressionStatement' && typeof node.directive === 'string';
}

// A require() specifier is the one thing the rewrite rebases while keeping the literal call.
//
// The Model spans the `require` IDENTIFIER and carries the literal's VALUE in `specifier`; the literal
// itself follows the identifier, so it is located by scanning forward from `moduleRef.end`. The raw text
// must equal `specifier` exactly — an escape like `'./x'` would make the two disagree, and re-writing
// it from the decoded value would silently change the bytes, so it is refused instead.
function rebaseRequireOp(source, moduleRef, fromDir, toDir, line) {
  let cursor = moduleRef.end;
  while (cursor < source.length) {
    const char = source[cursor];
    if (char === "'" || char === '"') break;
    if (char === '\n' || char === ')' || char === ';') {
      throw splitRefusal('unsupported-require-specifier', `line ${line}: no literal after require()`, { line });
    }
    cursor += 1;
  }
  const quote = source[cursor];
  if (quote !== "'" && quote !== '"') {
    throw splitRefusal('unsupported-require-specifier', `line ${line}: no literal after require()`, { line });
  }
  const close = source.indexOf(quote, cursor + 1);
  if (close < 0) throw splitRefusal('unsupported-require-specifier', `line ${line}: unterminated literal`, { line });
  const raw = source.slice(cursor + 1, close);
  if (raw !== moduleRef.specifier || raw.includes('\\')) {
    throw splitRefusal('unsupported-require-specifier',
      `line ${line}: literal ${JSON.stringify(raw)} is not the plain ${JSON.stringify(moduleRef.specifier)}`, { line });
  }
  const target = path.posix.normalize(path.posix.join(fromDir, raw));
  return { start: cursor + 1, end: close, text: toDotSlash(path.posix.relative(toDir, target)) };
}

// Module globals: __dirname/__filename/module/exports/require.main|resolve|cache -> the S.* seam.
function moduleRefOp(source, moduleRef) {
  const bare = source.slice(moduleRef.start, moduleRef.end).replace(/\s+/g, '');
  // An object-literal shorthand (`configure({ __dirname })`) must keep its key: `{ __dirname: S.__dirname }`.
  // A bare member in that position is a syntax error (seen on the first real split, server/init/13.js:405).
  const shorthand = moduleRef.role === 'shorthand';
  const swap = (text) => ({ start: moduleRef.start, end: moduleRef.end, text: shorthand ? `${moduleRef.name}: ${text}` : text });
  if (bare === 'module.exports') return swap('S.__module.exports');
  if (bare === 'module') return swap('S.__module');
  if (bare === 'exports') return swap('S.__module.exports');
  if (bare === '__dirname') return swap('S.__dirname');
  if (bare === '__filename') return swap('S.__filename');
  if (bare === 'require') return swap('S.__require');
  if (/^require\.[A-Za-z_$][\w$]*$/.test(bare)) return swap(`S.__${bare}`);
  switch (moduleRef.name) {
    case '__dirname': return swap('S.__dirname');
    case '__filename': return swap('S.__filename');
    case 'module': return swap('S.__module');
    case 'exports': return swap('S.__module.exports');
    case 'require': return swap('S.__require');
    default: return null;
  }
}

// Every emitted JavaScript file must parse. The byte-splicing rewrite cannot produce a syntax error
// without a bug in these rules, and verify byte-compares init files without parsing them, so this is
// the one place that turns such a bug into a refusal instead of a broken tree (seen on the first real split).
let acornForGuard = null;
try {
  acornForGuard = require('../../node_modules/acorn');
} catch (_ctm) { /* expected: a checkout without packages/ctm dependencies; try the root copy */
  try { acornForGuard = require('acorn'); } catch (_root) { acornForGuard = null; /* expected: reported below */ }
}

function parseEmittedSource(text, relPath, { sourceType = 'script', tokens, comments } = {}) {
  if (!acornForGuard) throw splitRefusal('acorn-missing', 'acorn is not installed (packages/ctm/node_modules)');
  try {
    acornForGuard.parse(text, { ecmaVersion: 'latest', sourceType, allowHashBang: true,
      allowReturnOutsideFunction: false, onToken: tokens, onComment: comments });
  } catch (error) {
    const where = error.loc ? error.loc.line + ':' + error.loc.column : '?';
    throw splitRefusal('emitted-unparsable', relPath + ':' + where + ': ' + error.message, { path: relPath });
  }
}

function assertEmittedParses(files, { sourceType = 'script' } = {}) {
  if (!acornForGuard) throw splitRefusal('acorn-missing', 'acorn is not installed (packages/ctm/node_modules)');
  for (const [relPath, text] of files) {
    if (/\.[cm]?js$/.test(relPath)) parseEmittedSource(text, relPath, { sourceType });
  }
}

// Moving pure consts into headers can remove every declaration from a line but leave separator trivia behind.
// Parse BEFORE editing: literal/raw-template and comment bytes are data, not indentation.
function normalizeEmittedWhitespace(text, relPath) {
  const tokens = [], comments = [];
  parseEmittedSource(text, relPath, { tokens, comments });
  const protectedRanges = tokens.filter(token =>
    ['string', 'regexp', 'template', 'invalidTemplate'].includes(token.type.label))
    .concat(comments).sort((left, right) => left.start - right.start);
  let next = 0;
  const cleaned = text.replace(/^[^\S\r\n\u2028\u2029]+(?=\r?$)/gm, (whitespace, offset) => {
    while (next < protectedRanges.length && protectedRanges[next].end <= offset) next += 1;
    return next < protectedRanges.length && protectedRanges[next].start < offset + whitespace.length
      ? whitespace : '';
  });
  const newline = /[\r\n\u2028\u2029]$/.test(text)
    ? (text.endsWith('\r\n') ? '\r\n' : text.slice(-1)) : '';
  // A successfully parsed source cannot end inside a literal or block comment.
  return cleaned.replace(/(?:\r\n|[\n\r\u2028\u2029])+$/, '') + newline;
}

function bindingAssignment(name, member, keyword, stateNames) {
  return stateNames.has(name) ? `S.${name} = ${member};` : `${keyword}${name} = ${member};`;
}

// State destructuring: `const { a, b: c } = e;` -> `{ const __split_t = e; S.a = __split_t.a; S.c = __split_t.b; }`.
// Defaults, rest elements, computed keys and nested patterns are refused, never guessed.
function patternDeclarationText(node, source, localOps, stateNames, line) {
  const init = node.init ? renderRange(source, node.init.start, node.init.end, localOps) : 'undefined';
  const assignments = [];
  if (node.id.type === 'ObjectPattern') {
    for (const property of node.id.properties) {
      if (property.type !== 'Property' || property.computed || property.kind !== 'init' || property.method) {
        throw splitRefusal('unsupported-destructuring', `line ${line}: non-plain object pattern element`, { line });
      }
      const key = property.key.type === 'Identifier' ? property.key.name : null;
      if (key === null) throw splitRefusal('unsupported-destructuring', `line ${line}: non-identifier key`, { line });
      if (property.value.type !== 'Identifier') {
        throw splitRefusal('unsupported-destructuring', `line ${line}: default or nested binding for '${key}'`, { line });
      }
      assignments.push(bindingAssignment(property.value.name, `${DESTRUCTURE_TEMP}.${key}`, 'const ', stateNames));
    }
  } else if (node.id.type === 'ArrayPattern') {
    node.id.elements.forEach((element, index) => {
      if (element === null) return; // a hole simply has no binding
      if (element.type !== 'Identifier') {
        throw splitRefusal('unsupported-destructuring', `line ${line}: default, rest or nested array element at ${index}`, { line });
      }
      assignments.push(bindingAssignment(element.name, `${DESTRUCTURE_TEMP}[${index}]`, 'const ', stateNames));
    });
  } else {
    throw splitRefusal('unsupported-destructuring', `line ${line}: ${node.id.type}`, { line });
  }
  return `{ const ${DESTRUCTURE_TEMP} = ${init}; ${assignments.join(' ')} }`;
}

// State declarations: the declaring statement of a mutable/let/var binding or a non-pure const/class becomes an
// assignment. The rewrite SPLICES bytes and never reprints, so only the declarator head is
// replaced: `const NAME` / `let NAME` / `var NAME` becomes `S.NAME`, and every byte between the name and
// the terminating `;` -- the `=`, the newline and the two-space indent of a wrapped initializer included
// -- is the original text. Prefix rewrites inside an initializer are separate splices, applied by
// renderRange exactly as for any other statement, so a multi-line initializer keeps its line break.
// Returns the ops for the statement; the caller pushes them instead of a whole-statement replacement.
function declarationOps(node, source, localOps, stateNames, line) {
  if (node.type === 'ClassDeclaration') {
    if (!node.id || node.id.type !== 'Identifier') throw splitRefusal('unsupported-destructuring', `line ${line}: anonymous class`, { line });
    // `S.X = ` before the declaration and `;` after it: the class's own bytes stay untouched, and the
    // refs inside its body are rewritten like any other statement's.
    return [
      { start: node.start, end: node.start, text: `S.${node.id.name} = `, affinity: 'right' },
      { start: node.end, end: node.end, text: ';', affinity: 'left' },
      ...localOps,
    ];
  }
  if (node.type !== 'VariableDeclaration') {
    throw splitRefusal('unsupported-declaration', `line ${line}: ${node.type}`, { line });
  }
  const simple = node.declarations.every(
    (declarator) => declarator.id.type === 'Identifier' && stateNames.has(declarator.id.name),
  );
  if (simple) {
    const heads = node.declarations.map((declarator, index) => ({
      // Only the first declarator's head carries the `const`/`let`/`var` keyword.
      start: index === 0 ? node.start : declarator.id.start,
      end: declarator.id.end,
      text: `S.${declarator.id.name}${declarator.init ? '' : ' = undefined'}`,
    }));
    return [...heads, ...localOps];
  }
  // A destructuring declarator, or a statement mixing bound and unbound names, needs the block form
  // or a second statement -- neither of which is a byte splice. declarationText carries it, still
  // reproducing every initializer's original bytes.
  return [{ start: node.start, end: node.end, text: declarationText(node, source, localOps, stateNames, line) }];
}

// The whole-statement spelling for the shapes declarationOps cannot splice (see above). The gap between a
// declarator's name and its initializer is copied from the source, so ` = ` is never regenerated.
function declarationText(node, source, localOps, stateNames, line) {
  // Initializers render before the global sort; state and module refs arrive in separate passes.
  localOps.sort((left, right) => left.start - right.start || left.end - right.end);
  const pieces = [];
  for (const declarator of node.declarations) {
    if (declarator.id.type === 'Identifier') {
      const name = declarator.id.name;
      const init = declarator.init ? renderRange(source, declarator.init.start, declarator.init.end, localOps) : null;
      const gap = declarator.init ? source.slice(declarator.id.end, declarator.init.start) : '';
      if (stateNames.has(name)) {
        pieces.push(init === null ? `S.${name} = undefined;` : `S.${name}${gap}${init};`);
      } else {
        pieces.push(init === null ? `${node.kind} ${name};` : `${node.kind} ${name}${gap}${init};`);
      }
      continue;
    }
    pieces.push(patternDeclarationText(declarator, source, localOps, stateNames, line));
  }
  return pieces.join(' ');
}

// Ref rewrite: state names -> `S.<name>`, a function owned by another container -> `<alias>.<name>`.
function refOp(ref, container, context) {
  const owner = context.owner.get(ref.name);
  let prefix = null;
  let ownerContainer = null;
  if (context.stateNames.has(ref.name)) {
    prefix = context.style.stateRef;
  } else if (owner && owner !== container) {
    ownerContainer = owner;
    prefix = context.style.aliasRef(owner.alias);
  } else if (context.pureNames.has(ref.name) && !owner) {
    context.pureUsed.get(container).add(ref.name);
    return null;
  } else {
    return null;
  }
  if (ownerContainer) context.aliasesUsed.get(container).add(ownerContainer);
  if (ref.role === 'shorthand') return { start: ref.start, end: ref.end, text: `${ref.name}: ${prefix}${ref.name}` };
  return { start: ref.start, end: ref.end, text: `${prefix}${ref.name}` };
}

// Statements and plan ranges are both in file order, so a single forward walk assigns each statement to
// the range that tiles it. Never guess: an unassignable statement is a refusal.
function slotAssigner(slots, cursor) {
  return (statement) => {
    while (cursor.index < slots.length && slots[cursor.index].to < statement.line) cursor.index += 1;
    const slot = slots[cursor.index];
    if (slot && slot.from <= statement.line && statement.endLine <= slot.to) return slot.container;
    const fallback = slots.find((candidate) => candidate.from <= statement.line && statement.endLine <= candidate.to);
    return fallback ? fallback.container : null;
  };
}

function slotsOf(containers) {
  const slots = [];
  for (const container of containers) {
    for (const [from, to] of container.ranges) slots.push({ container, from, to });
  }
  return slots.sort((left, right) => left.from - right.from || left.to - right.to);
}

// An html-inline part is a plain classic script -- nothing is rewritten and nothing is required,
// so its only header is the provenance comment. Exported so the header migration derives the
// bytes it writes from the same template the emitter uses.
function htmlInlineHeaderLines(planPath) {
  return [
    '// Generated by tools/split-file.js apply -- html-inline part: classic scripts share one global environment.',
    DESIGN_LINE,
    `// Regenerate with: node tools/split-file.js apply --plan ${planPath}`,
  ];
}

function buildRewrites({ source, model, plan, planPath = '<plan>' }) {
  if (!source || !model || !plan) throw splitRefusal('bad-input', 'buildRewrites needs { source, model, plan }');
  if (Array.isArray(plan.refusals) && plan.refusals.length) {
    throw splitRefusal('plan-refusals', `plan carries ${plan.refusals.length} refusal(s)`);
  }
  const starts = lineStartsOf(source);
  const sourceLength = source.length;
  const layout = plan.layout || {};
  const dir = layout.dir;
  const partsDirName = layout.parts || 'parts';
  const initDirName = layout.init || 'init';
  const stateName = layout.state || 'state.js';
  const entryDir = path.posix.dirname(plan.entry);
  // Dual mode is a property of the SOURCE (analyze sets `model.dualMode`), not of the plan: the same
  // browser-iife plan framed for a browser-only file must stay byte-identical to the pre-dual emitter.
  const style = styleForKind(plan.kind || 'cjs', model.dualMode === true);
  // The block's parts are `fn-NN-<slug>.js`, its init files `init-NN.js`; the other kinds keep parts/ and init/.
  const partRel = style === STYLES['html-inline']
    ? (id) => `${dir}/fn-${id}.js`
    : (id) => `${dir}/${partsDirName}/${id}.js`;
  const initRel = style === STYLES['html-inline']
    ? (id) => `${dir}/init-${id}.js`
    : (id) => `${dir}/${initDirName}/${id}.js`;
  const stateRel = style === STYLES['html-inline'] ? null : `${dir}/${stateName}`;
  // An IIFE body's own `return {…}` is a top-level statement of the analysed text.
  const { ast, byEnd } = parseTopLevel(source, style === STYLES['browser-iife']
    ? { ...PARSE_OPTIONS, allowReturnOutsideFunction: true }
    : PARSE_OPTIONS);

  const containers = [];
  (plan.parts || []).forEach((part, index) => containers.push({
    kind: 'part', index, id: part.id, alias: part.alias || camelAlias(part.id),
    declaredNames: [...(part.names || [])], ranges: part.ranges || [], statements: [],
  }));
  (plan.init || []).forEach((part, index) => containers.push({
    kind: 'init', index, id: part.id, alias: null, declaredNames: [], ranges: part.ranges || [], statements: [],
  }));
  for (const container of containers) {
    container.relPath = container.kind === 'part' ? partRel(container.id) : initRel(container.id);
    container.dir = path.posix.dirname(container.relPath);
  }

  const astDirectives = ast.body.filter(isDirectiveNode);
  const directives = astDirectives.length
    ? astDirectives.map((node) => source.slice(node.start, node.end))
    : (model.directives || []).map(directiveLine);

  const statements = (model.statements || []).map((statement, index) => ({ ...statement, index: statement.index ?? index }));
  const nodes = new Map();
  for (const statement of statements) {
    const node = byEnd.get(statement.end);
    if (!node) throw splitRefusal('parse-failed', `no top-level node ending at byte ${statement.end} (line ${statement.line})`);
    nodes.set(statement.index, node);
    statement.isDirective = isDirectiveNode(node);
  }

  const partContainers = containers.filter((container) => container.kind === 'part');
  const partOfName = new Map();
  for (const container of partContainers) for (const name of container.declaredNames) partOfName.set(name, container);
  const assignPart = slotAssigner(slotsOf(partContainers), { index: 0 });
  const assignInit = slotAssigner(slotsOf(containers.filter((container) => container.kind === 'init')), { index: 0 });

  const assigned = new Map();
  for (const statement of statements) {
    if (statement.isDirective && style.directivesInHeaders) continue; // directives are emitted in every file's header
    let container = null;
    if (statement.kind === 'fn') container = partOfName.get(statement.name) || assignPart(statement);
    else container = assignInit(statement);
    if (!container) throw splitRefusal('statement-not-in-plan', `line ${statement.line} is in no plan range`, { line: statement.line });
    assigned.set(statement.index, container);
    container.statements.push(statement);
  }
  for (const container of containers) container.statements.sort((a, b) => a.start - b.start);
  for (const container of partContainers) {
    if (!container.declaredNames.length) {
      container.declaredNames = container.statements.filter((statement) => statement.kind === 'fn')
        .map((statement) => statement.name);
    }
  }

  const stateNames = new Set(style.refRewrites ? [...(plan.state?.mutable || []), ...(plan.state?.bound || [])] : []);
  const pureNames = new Set(style.refRewrites ? (plan.state?.pure || []) : []);
  const owner = new Map();
  for (const statement of statements) {
    const container = assigned.get(statement.index);
    if (container && statement.kind === 'fn' && statement.name) owner.set(statement.name, container);
  }

  const context = {
    stateNames, pureNames, owner, style,
    aliasesUsed: new Map(containers.map((container) => [container, new Set()])),
    pureUsed: new Map(containers.map((container) => [container, new Set()])),
    pureDecls: [],
  };

  const ops = [];
  for (const statement of statements) {
    const container = assigned.get(statement.index);
    if (!container) continue; // a directive: emitted in every header instead
    if (!style.refRewrites) continue; // the block's statements are copied verbatim, no op is applied
    const node = nodes.get(statement.index);
    const localOps = [];
    // The IIFE's own `return {…}` becomes the exported object's assignment, in place.
    const isIifeReturn = style === STYLES['browser-iife'] && node.type === 'ReturnStatement' && node.argument;
    if (isIifeReturn) {
      const exportName = (plan.layout && plan.layout.name) || model.name;
      if (!exportName) throw splitRefusal('bad-model', 'browser-iife return rewrite needs a core name (plan.layout.name or the Model)');
      localOps.push({ start: node.start, end: node.argument.start, text: `window.${exportName} = ` });
    }
    const moduleRefKeys = new Set((statement.moduleRefs || []).map((ref) => `${ref.start}:${ref.end}`));
    const isPureConst = statement.kind === 'eval' && (statement.declares || []).length > 0
      && statement.declares.every((name) => pureNames.has(name));
    const declaresState = statement.kind === 'eval'
      && (statement.declares || []).some((name) => stateNames.has(name));

    for (const ref of statement.refs || []) {
      if (ref.role === 'decl' || moduleRefKeys.has(`${ref.start}:${ref.end}`)) continue;
      const op = refOp(ref, container, context);
      if (op) localOps.push(op);
    }
    for (const moduleRef of statement.moduleRefs || []) {
      if (!style.moduleRefRewrites) break; // a browser script's require/module bytes stay verbatim
      if (moduleRef.specifier !== undefined && moduleRef.specifier !== null) {
        if (style.rebaseRequires === false) {
          // Dual mode: `S.__require` is the ENTRY's require, so the literal resolves from the
          // entry's directory exactly as it did before the split -- rebasing it would move it twice.
          const op = moduleRefOp(source, moduleRef);
          if (op) localOps.push(op);
          continue;
        }
        if (!/^\.\.?\//.test(moduleRef.specifier)) continue; // node:/bare specifiers stay exactly as written
        localOps.push(rebaseRequireOp(source, moduleRef, entryDir, container.dir, statement.line));
        continue;
      }
      const op = moduleRefOp(source, moduleRef);
      if (op) localOps.push(op);
    }

    if (isPureConst && !declaresState) {
      // A pure const: the declaration is duplicated into the headers of every referencing file, removed from here.
      const nodeLine = lineOfOffset(starts, node.start, sourceLength);
      const nodeEndLine = lineOfOffset(starts, node.end - 1, sourceLength);
      let from = offsetOfLine(starts, nodeLine, sourceLength);
      let to = offsetOfLine(starts, nodeEndLine + 1, sourceLength);
      if (from < statement.start) from = node.start;
      if (to > statement.end) to = statement.end;
      ops.push({ start: from, end: to, text: '' });
      context.pureDecls.push({ text: source.slice(node.start, node.end), names: [...statement.declares], line: nodeLine });
      continue;
    }
    if (declaresState) {
      ops.push(...declarationOps(node, source, localOps, stateNames, statement.line));
      continue;
    }
    ops.push(...localOps);
  }

  ops.sort((left, right) => left.start - right.start || left.end - right.end);
  for (let index = 1; index < ops.length; index += 1) {
    if (ops[index].start < ops[index - 1].end) {
      throw splitRefusal('overlapping-ops', `byte ${ops[index].start} (< ${ops[index - 1].end})`,
        { offset: ops[index].start, previousEnd: ops[index - 1].end });
    }
  }

  const headerFor = (container) => {
    if (style === STYLES['html-inline']) return htmlInlineHeaderLines(planPath);
    if (style.stateHeader) {
      // The IIFE form -- the state object and the part namespace are the wrapper's arguments.
      const lines = [...(style.directivesInHeaders ? directives : []), style.stateHeader];
      for (const declaration of context.pureDecls) {
        if (declaration.names.some((name) => context.pureUsed.get(container).has(name))) lines.push(declaration.text);
      }
      return lines;
    }
    const lines = [...directives, `const S = require('${requirePath(container.dir, stateRel)}');`];
    for (const aliasContainer of containers.filter((other) => context.aliasesUsed.get(container).has(other))) {
      lines.push(`const ${aliasContainer.alias} = require('${requirePath(container.dir, aliasContainer.relPath)}');`);
    }
    for (const declaration of context.pureDecls) {
      if (declaration.names.some((name) => context.pureUsed.get(container).has(name))) lines.push(declaration.text);
    }
    return lines;
  };

  // A part ends with `exports.<name> = <name>;` per function it declares (cjs), `C.parts.<alias> = { … }`
  // (browser-iife) or nothing at all (html-inline). It never assigns module.exports.
  const declaredFns = (container) => container.statements
    .filter((statement) => statement.kind === 'fn' && statement.name)
    .map((statement) => statement.name);

  const footerFor = (container, names) => {
    if (!names.length) return '';
    if (style === STYLES['html-inline']) return '';
    if (style.partsFooter) return `\nC.parts.${container.alias} = { ${names.join(', ')} };\n`;
    return `\n${names.map((name) => `exports.${name} = ${name};`).join('\n')}\n`;
  };

  const rendered = containers.map((container) => {
    const header = `${headerFor(container).join('\n')}\n`;
    const body = container.statements.map((statement) => renderRange(source, statement.start, statement.end, ops)).join('');
    const names = container.kind === 'part' ? declaredFns(container) : [];
    const footer = footerFor(container, names);
    const text = `${header}${body ? `\n${body}` : ''}${footer}`;
    // What the container holds, so an emitter can tell "this file is one function nothing can cut"
    // (see oversizeRow below) from "the plan packed too much into one file".
    const fns = container.statements
      .filter((statement) => statement.kind === 'fn' && statement.name)
      .map((statement) => ({ name: statement.name, lines: countLines(source.slice(statement.start, statement.end)) }));
    // A class body is indivisible too. Unlike function parts it stays in ordered init so
    // constructor/static initialization keeps its original position. Never excuse a packed block.
    const classes = container.statements.length === 1
      ? container.statements.filter(statement => nodes.get(statement.index)?.type === 'ClassDeclaration')
        .map(statement => ({ name: nodes.get(statement.index).id?.name,
          lines: countLines(source.slice(statement.start, statement.end)) }))
      : [];
    // `budget.body` is the statement text emit reproduced from the original; `budget.lines - body` is what
    // the framing adds (directives, `const S = require(...)`, peer aliases, duplicated pure consts, exports
    // footer). A planner budget on statement lines is therefore not a budget on emitted lines — the
    // breakdown is reported so the difference is visible instead of being a silent overshoot.
    return {
      id: container.id,
      alias: container.alias,
      kind: container.kind,
      relPath: container.relPath,
      text,
      fns,
      classes,
      budget: { lines: countLines(text), body: countLines(body) },
    };
  });

  const names = new Map();
  const splices = [];
  for (const container of partContainers) {
    for (const name of declaredFns(container)) names.set(name, container.relPath);
    for (const statement of container.statements) {
      if (statement.kind !== 'fn' || !statement.name) continue;
      splices.push({ file: container.relPath, name: statement.name, originalLine: statement.line });
    }
  }

  return {
    stateRel,
    entryRequireDir: toDotSlash(path.posix.relative(entryDir, dir)),
    parts: rendered.filter((file) => file.kind === 'part'),
    inits: rendered.filter((file) => file.kind === 'init'),
    names,
    splices,
    ops,
    containers,
    directives,
    // Dual mode is the emitter's business (core object spelling, Node loader, manifest flag); the
    // style object is handed over so the two emitters read one truth instead of re-deriving it.
    style,
    dual: style === STYLES['browser-iife-dual'],
  };
}

// The ONE shape a plan may carry over the cap, and the reason it is not a refusal. A container
// holding exactly one function declaration whose own source span already exceeds the cap has no
// mechanical cut left — every byte of it is that function — so the file is emitted as a frozen oversize
// file and recorded in the manifest's `oversize` list (the html-inline `createTerminal`, 4,183 lines at cap 1,500).
// Returns the manifest row, or null for every other over-cap file, which the caller refuses with
// 'emitted-over-cap'. A container holding two over-long functions is NOT eligible: the planner can still
// move one of them.
function oversizeRow(rewrites, relPath, lines, cap) {
  for (const container of [...(rewrites.parts || []), ...(rewrites.inits || [])]) {
    if (container.relPath !== relPath) continue;
    const declarations = [...(container.fns || []), ...(container.classes || [])];
    if (declarations.length !== 1 || !(declarations[0].lines > cap)) return null;
    return { file: relPath, lines, name: declarations[0].name };
  }
  return null;
}


// Match the canonical declared-input reader's column-zero line grammar.
// Keep portable paths and directory markers relative to the original module.
function rebaseDeclaredInputAnnotations(text, fileRelPath, entryRelPath) {
  const fileDir = path.posix.dirname(fileRelPath), entryDir = path.posix.dirname(entryRelPath);
  if (fileDir === entryDir) return text;
  return text.replace(/^(\/\/[ \t]*@test-inputs:[ \t]*)(.+)$/gm, (whole, head, body) => {
    if (!body.trim()) return whole;
    return head + body.trim().split(/\s+/).map(token => {
      if (path.posix.isAbsolute(token) || /^[A-Za-z]:[\\/]/.test(token)) return token;
      const directory = token.endsWith('/');
      const target = path.posix.normalize(path.posix.join(entryDir, token));
      const relative = path.posix.relative(fileDir, target) || '.';
      return (relative.startsWith('.') ? relative : `./${relative}`) + (directory ? '/' : '');
    }).join(' ');
  });
}

module.exports = {
  rebaseDeclaredInputAnnotations,
  buildRewrites,
  htmlInlineHeaderLines,
  oversizeRow,
  declarationOps,
  declarationText,

  countLines,
  assertEmittedParses,
  normalizeEmittedWhitespace,
  lineStartsOf,
  lineOfOffset,
  offsetOfLine,
  renderRange,
  camelAlias,
  requirePath,
  directiveLine,
  splitRefusal,
  PARSE_OPTIONS,
  DESIGN_TITLE,
  DESIGN_REFERENCE,
  DESIGN_LINE,
  styleOf,
  styleForKind,
  STYLES,
};
