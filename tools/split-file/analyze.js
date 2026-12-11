'use strict';

// Build a Model of a CommonJS file's top-level statements, bindings and free references. The Model is the
// input of tools/split-file/plan.js and the authority for tools/split-file/emit-cjs.js.
//
// analyze(source, { kind: 'cjs' }) -> { kind, directives, statements, bindings, edges, refusals, notes }
//
// Parser: acorn 8.15.0 + acorn-walk 8.3.4, resolved exactly like tools/move-only-check.js:25-33.

let acorn = null;
let walk = null;
try {
  acorn = require('../../node_modules/acorn');
  walk = require('../../node_modules/acorn-walk');
} catch (_ctm) { /* expected: a checkout without packages/ctm dependencies installed; try the root copy */
  try { acorn = require('acorn'); walk = require('acorn-walk'); } catch (_root) { acorn = null; walk = null; /* expected: reported below */ }
}
if (!acorn || !walk) {
  process.stderr.write('[split-file] FATAL: acorn/acorn-walk is not installed in packages/ctm/node_modules\n');
  process.exit(2);
}

const PARSE_OPTIONS = {
  ecmaVersion: 'latest',
  sourceType: 'script',
  allowHashBang: true,
  allowReturnOutsideFunction: false,
  locations: true,
  ranges: true,
};

// Bare module-scope globals; not top-level bindings, so they are reported on statement.moduleRefs.
const MODULE_GLOBALS = new Set(['__dirname', '__filename', 'module', 'exports', 'require']);

// Top-level declarations acorn cannot produce with sourceType: 'script'; kept so the refusal code is not dead.
const UNSUPPORTED_TOP_LEVEL = new Set([
  'ImportDeclaration', 'ExportNamedDeclaration', 'ExportDefaultDeclaration', 'ExportAllDeclaration', 'ImportExpression',
]);

function lineIndexOf(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) if (source.charCodeAt(i) === 10) starts.push(i + 1);
  return function lineOf(offset) {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  };
}

function patternIdentifiers(pattern, out) {
  if (!pattern) return out;
  switch (pattern.type) {
    case 'Identifier': out.push(pattern); break;
    case 'ObjectPattern':
      for (const property of pattern.properties) {
        if (property.type === 'RestElement') patternIdentifiers(property.argument, out);
        else patternIdentifiers(property.value, out);
      }
      break;
    case 'ArrayPattern':
      for (const element of pattern.elements) if (element) patternIdentifiers(element, out);
      break;
    case 'AssignmentPattern': patternIdentifiers(pattern.left, out); break;
    case 'RestElement': patternIdentifiers(pattern.argument, out); break;
    default: break; // MemberExpression and other non-binding targets bind no name
  }
  return out;
}

function patternNames(pattern) {
  return patternIdentifiers(pattern, []).map((id) => id.name);
}

// Names a single top-level statement declares in the enclosing scope, in source order.
function declaredNames(node) {
  if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
    return node.id ? [node.id.name] : [];
  }
  if (node.type === 'VariableDeclaration') {
    const names = [];
    for (const declarator of node.declarations) names.push(...patternNames(declarator.id));
    return names;
  }
  return [];
}

// The identifier nodes that are the statement's own top-level declaration sites (role 'decl', never shadowed).
function declarationSites(node, out) {
  if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
    if (node.id) out.add(node.id);
  } else if (node.type === 'VariableDeclaration') {
    for (const declarator of node.declarations) for (const id of patternIdentifiers(declarator.id, [])) out.add(id);
  }
  return out;
}

function declarationKind(node) {
  if (node.type === 'FunctionDeclaration') return 'function';
  if (node.type === 'ClassDeclaration') return 'class';
  if (node.type === 'VariableDeclaration') return node.kind;
  return null;
}

// Binding identifiers introduced by one AST node (params, declarator ids, function/class names, catch params).
function bindingSiteIdentifiers(node, out) {
  switch (node.type) {
    case 'FunctionDeclaration':
    case 'FunctionExpression':
      if (node.id) out.push(node.id);
      for (const param of node.params) patternIdentifiers(param, out);
      break;
    case 'ArrowFunctionExpression':
      for (const param of node.params) patternIdentifiers(param, out);
      break;
    case 'VariableDeclarator':
      patternIdentifiers(node.id, out);
      break;
    case 'ClassDeclaration':
    case 'ClassExpression':
      if (node.id) out.push(node.id);
      break;
    case 'CatchClause':
      patternIdentifiers(node.param, out);
      break;
    default:
      break;
  }
  return out;
}

function nearestNonArrowFunction(ancestors) {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const node = ancestors[i];
    if (node.type === 'ArrowFunctionExpression') continue;
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression') return node;
  }
  return null;
}

// True when this identifier is the target of an assignment, an update or a for-of/in left-hand side.
function isWriteTarget(node, ancestors) {
  let current = node;
  for (let i = ancestors.length - 2; i >= 0; i -= 1) {
    const parent = ancestors[i];
    if (parent.type === 'AssignmentExpression' || parent.type === 'ForOfStatement' || parent.type === 'ForInStatement') {
      return parent.left === current;
    }
    if (parent.type === 'AssignmentPattern' && parent.left !== current) return false;
    if (parent.type === 'ArrayPattern' || parent.type === 'ObjectPattern' || parent.type === 'RestElement' || parent.type === 'AssignmentPattern') {
      current = parent;
      continue;
    }
    if (parent.type === 'Property' && parent.value === current) {
      current = parent;
      continue;
    }
    return false;
  }
  return false;
}

const NON_REFERENCE_PARENT_KINDS = new Set(['MethodDefinition', 'PropertyDefinition']);
const LABEL_PARENT_KINDS = new Set(['LabeledStatement', 'BreakStatement', 'ContinueStatement']);

function roleOf(node, ancestors, ownSites) {
  if (ownSites.has(node)) return 'decl';
  const length = ancestors.length;
  const parent = length >= 2 ? ancestors[length - 2] : null;
  if (parent) {
    if (parent.type === 'MemberExpression') {
      if (parent.property === node && !parent.computed) return null; // a.b — b is not a reference
    } else if (parent.type === 'Property') {
      if (parent.key === node && !parent.computed) return parent.shorthand ? 'shorthand' : null;
      if (parent.shorthand && parent.value === node) return 'shorthand';
    } else if (NON_REFERENCE_PARENT_KINDS.has(parent.type)) {
      if (parent.key === node && !parent.computed) return null;
    } else if (LABEL_PARENT_KINDS.has(parent.type)) {
      return null;
    }
  }
  // ObjectPattern's walker visits values directly, without a Property ancestor.
  const target = parent?.type === 'AssignmentPattern' && parent.left === node ? parent : node;
  const pattern = target === parent ? ancestors[length - 3] : parent;
  if (pattern?.type === 'ObjectPattern' && pattern.properties.some(property =>
    property.type === 'Property' && property.shorthand && !property.computed && property.value === target)) {
    return 'shorthand';
  }
  if (isWriteTarget(node, ancestors)) return 'write';
  if (parent) {
    if (parent.type === 'UpdateExpression') return 'update';
    if (parent.type === 'UnaryExpression' && parent.operator === 'typeof') return 'typeof';
    if (parent.type === 'CallExpression' && parent.callee === node) return 'call';
    if (parent.type === 'NewExpression' && parent.callee === node) return 'call';
    if (parent.type === 'TaggedTemplateExpression' && parent.tag === node) return 'call';
  }
  return 'read';
}

// require('./x') with a literal specifier: the moduleRef carries the specifier so the emitter can rebase it.
function literalRequireSpecifier(node, ancestors) {
  const length = ancestors.length;
  const parent = length >= 2 ? ancestors[length - 2] : null;
  if (!parent || parent.type !== 'CallExpression' || parent.callee !== node) return null;
  if (parent.arguments.length !== 1) return null;
  const argument = parent.arguments[0];
  if (argument.type !== 'Literal' || typeof argument.value !== 'string') return null;
  return argument.value;
}

function isPureInitializer(node) {
  if (!node) return false;
  if (node.type === 'Literal') return true;
  if (node.type === 'TemplateLiteral') return node.expressions.length === 0;
  if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require') {
    if (node.arguments.length !== 1) return false;
    const argument = node.arguments[0];
    if (argument.type !== 'Literal' || typeof argument.value !== 'string') return false;
    const specifier = argument.value;
    if (specifier.startsWith('.')) return false; // relative require: stays in init order
    if (specifier.startsWith('/')) return false; // absolute path is not a package either
    return true; // node:… or a bare package name
  }
  return false;
}

function isPureConstStatement(node) {
  if (node.type !== 'VariableDeclaration' || node.kind !== 'const') return false;
  if (node.declarations.length !== 1) return false;
  const declarator = node.declarations[0];
  if (declarator.id.type !== 'Identifier') return false;
  return isPureInitializer(declarator.init);
}

function assignedNames(program) {
  const names = new Set();
  walk.fullAncestor(program, (node) => {
    if (node.type === 'AssignmentExpression') {
      for (const id of patternIdentifiers(node.left, [])) names.add(id.name);
    } else if (node.type === 'UpdateExpression') {
      for (const id of patternIdentifiers(node.argument, [])) names.add(id.name);
    } else if (node.type === 'ForOfStatement' || node.type === 'ForInStatement') {
      if (node.left.type !== 'VariableDeclaration') for (const id of patternIdentifiers(node.left, [])) names.add(id.name);
    }
  });
  return names;
}

// Pass 1: which names are bound inside the statement, and which identifier nodes are its own declaration sites.
function shadowInfo(node, index, topNames) {
  const ownSites = declarationSites(node, new Set());
  const shadow = new Set();
  const notes = [];
  walk.fullAncestor(node, (inner) => {
    const identifiers = bindingSiteIdentifiers(inner, []);
    for (const id of identifiers) {
      if (ownSites.has(id)) continue;
      shadow.add(id.name);
      if (topNames.has(id.name)) shadow.overApproximated = true;
    }
  });
  for (const name of shadow) {
    if (topNames.has(name)) notes.push(`statement ${index}: local declaration of "${name}" hides the top-level binding of the same name (documented over-approximation)`);
  }
  return { ownSites, shadow, notes };
}

// Pass 2: free references, module globals, this/arguments (only meaningful once every top-level name is known).
function refsInfo(node, ownSites, shadow, topNames) {
  const refs = [];
  const moduleRefs = [];
  let usesThis = false;
  let usesArguments = false;
  walk.fullAncestor(node, (inner, _state, ancestors) => {
    if (inner.type === 'ThisExpression') {
      if (nearestNonArrowFunction(ancestors) === node) usesThis = true;
      return;
    }
    if (inner.type !== 'Identifier') return;
    const name = inner.name;
    if (shadow.has(name)) return;
    const role = roleOf(inner, ancestors, ownSites);
    if (role === null) return;
    if (name === 'arguments' && nearestNonArrowFunction(ancestors) === node) usesArguments = true;
    if (MODULE_GLOBALS.has(name)) {
      // `guarded` marks the `typeof <module-global>` test: a browser IIFE that reaches the
      // CommonJS globals only behind such a guard is the dual-mode shape (browser + Node `require`).
      const ref = { name, start: inner.start, end: inner.end, role, guarded: role === 'typeof' };
      const specifier = name === 'require' ? literalRequireSpecifier(inner, ancestors) : null;
      if (specifier !== null) ref.specifier = specifier;
      moduleRefs.push(ref);
      return;
    }
    if (topNames.has(name)) refs.push({ name, start: inner.start, end: inner.end, role });
  });
  return { refs, moduleRefs, usesThis, usesArguments };
}

function statementSkeleton(node, index) {
  return {
    index,
    kind: node.type === 'FunctionDeclaration' ? 'fn' : 'eval',
    start: node.start,
    end: node.end,
    line: 1,
    endLine: 1,
    lines: 1,
    declares: declaredNames(node),
    refs: [],
    moduleRefs: [],
  };
}

// The two browser kinds analyse a REGION of a larger file, but the Model they
// build is the same one the cjs path builds. `source` here is always the text that carries the
// top-level statements (the whole .js file for cjs, the inline <script> body for html-inline, the
// IIFE body for browser-iife); `lineOffset` maps that text's line 1 back onto the line it occupies
// in the enclosing FILE, which is what plan ranges, refusals and splices report.
function analyzeProgram(program, source, options) {
  const kind = options.kind;
  const lineOffset = options.lineOffset || 0;
  const rawLineOf = lineIndexOf(source);
  const lineOf = (offset) => rawLineOf(offset) + lineOffset;

  const body = program.body;
  const refusals = [];
  const statements = [];
  const directives = [];
  const topNames = new Set();
  const firstDeclarationLine = new Map();

  // Pass 1: statement skeletons, top-level names and the syntactic refusals; topNames must be complete
  // before the reference pass can resolve a name to a top-level binding.
  for (let index = 0; index < body.length; index += 1) {
    const node = body[index];
    if (node.type === 'ExpressionStatement' && typeof node.directive === 'string') directives.push(node.directive);
    if (UNSUPPORTED_TOP_LEVEL.has(node.type)) {
      refusals.push({ code: 'unsupported-syntax', line: lineOf(node.start), detail: `top-level ${node.type} is not a CommonJS top-level statement` });
    }
    if (node.type === 'WithStatement') {
      refusals.push({ code: 'with', line: lineOf(node.start), detail: 'top-level with statement cannot be moved between files' });
    }
    if (node.type === 'LabeledStatement') {
      refusals.push({ code: 'labeled-top-level', line: lineOf(node.start), detail: `top-level labelled statement "${node.label.name}" cannot be moved between files` });
    }
    if (node.type === 'ExpressionStatement' && node.expression.type === 'CallExpression'
      && node.expression.callee.type === 'Identifier' && node.expression.callee.name === 'eval') {
      refusals.push({ code: 'eval', line: lineOf(node.start), detail: 'top-level eval call cannot be ordered across files' });
    }

    const statement = statementSkeleton(node, index);
    for (const name of statement.declares) {
      if (firstDeclarationLine.has(name)) {
        refusals.push({
          code: 'duplicate-name',
          line: lineOf(node.start),
          detail: `duplicate top-level name ${name} (first declared at line ${firstDeclarationLine.get(name)})`,
        });
        continue;
      }
      firstDeclarationLine.set(name, lineOf(node.start));
      topNames.add(name);
    }
    statements.push(statement);
  }

  // Pass 2: bindings, shadowed names, free references and the extended byte/line ranges.
  const assigned = assignedNames(program);
  const bindings = new Map();
  const notes = [];
  let cursor = 0;
  for (let index = 0; index < body.length; index += 1) {
    const node = body[index];
    const statement = statements[index];
    const { ownSites, shadow, notes: shadowNotes } = shadowInfo(node, index, topNames);
    const { refs, moduleRefs, usesThis, usesArguments } = refsInfo(node, ownSites, shadow, topNames);
    statement.refs = refs;
    statement.moduleRefs = moduleRefs;
    // Every name the statement binds below its top level (params, inner declarations, catch params): the
    // planner keeps part aliases off these, since a cross-part call rewritten to `<alias>.fn` inside a scope
    // that binds `<alias>` would resolve against the local.
    statement.localNames = [...shadow].sort();
    if (statement.kind === 'fn') {
      statement.name = node.id ? node.id.name : `anonymous${index}`;
      statement.usesThis = usesThis;
      statement.usesArguments = usesArguments;
      if (usesThis) {
        refusals.push({
          code: 'this-in-cross-part-candidate',
          line: lineOf(node.start),
          detail: `function ${statement.name} uses this; it cannot be moved to a part (split it by hand)`,
        });
      }
    }
    if (isPureConstStatement(node)) statement.isPureConst = true;
    // The extended range: a statement starts where the previous statement ended (or 0), so concatenating
    // every statement reproduces the file byte-for-byte; leading comments and blank lines belong to the
    // statement that follows them.
    statement.start = cursor;
    statement.line = lineOf(cursor);
    statement.endLine = lineOf(node.end);
    statement.lines = statement.endLine - statement.line + 1;
    cursor = node.end;
    for (const note of shadowNotes) notes.push(note);

    const declarationKindName = declarationKind(node);
    for (const name of statement.declares) {
      if (bindings.has(name)) continue;
      bindings.set(name, {
        name,
        kind: declarationKindName,
        stmtIndex: index,
        reassigned: (declarationKindName === 'let' || declarationKindName === 'var') && assigned.has(name),
        pure: declarationKindName === 'const' && statement.isPureConst === true,
      });
    }
  }

  const functionNames = new Set();
  for (const binding of bindings.values()) if (binding.kind === 'function') functionNames.add(binding.name);
  const edges = [];
  const seenEdges = new Set();
  for (const statement of statements) {
    const from = statement.kind === 'fn' ? statement.name : `#${statement.index}`;
    for (const ref of statement.refs) {
      if (ref.role === 'decl') continue;
      if (!functionNames.has(ref.name)) continue;
      if (ref.name === from) continue; // self recursion never crosses a cut
      const key = `${from}\u0000${ref.name}`;
      if (seenEdges.has(key)) continue;
      seenEdges.add(key);
      edges.push([from, ref.name]);
    }
  }

  // Refusals are collected per statement and then per this-user, so sort them into one source-ordered list.
  refusals.sort((a, b) => a.line - b.line || a.code.localeCompare(b.code));

  return { kind, directives, statements, bindings, edges, refusals, notes };
}

// --- The two browser kinds --------------------------------------------

const SCRIPT_TAG_PATTERN = '<script\\b([^>]*)>([\\s\\S]*?)<\\/script>';

// Selector: which inline <script> of an HTML document the html-inline kind analyses.
//   largest   -- the biggest inline block (the historical default; a plan with no `block` field)
//   last      -- the last inline block in document order
//   line:<N>  -- the inline block whose opening `<script>` tag starts on 1-based line N
// A tag with a src attribute is a loaded file, never a block to split, so `largest`/`last` skip it and
// `line:<N>` refuses when the tag it names is one.
const BLOCK_SELECTOR_PATTERN = /^(?:largest|last|line:[1-9][0-9]*)$/;

// BR-BLOCK (refusal, exit 3): the html-inline block selector names nothing this document holds.
// `code` is what tools/split-file.js main() keys the refused exit on, so the message stays a report.
function blockRefusal(message) {
  return Object.assign(new Error(`analyze: ${message}`), { code: 'BR-BLOCK' });
}

// Every <script> tag of the document, in document order, with its content byte span and its 1-based
// open-tag line. `loaded` marks a `<script src=...>`, which is never a block to split.
function inlineScriptTags(source) {
  const pattern = new RegExp(SCRIPT_TAG_PATTERN, 'gi');
  const rawLineOf = lineIndexOf(source);
  const tags = [];
  let match = pattern.exec(source);
  while (match !== null) {
    const attrs = match[1] || '';
    const contentStart = match.index + (match[0].length - match[2].length - '</script>'.length);
    const contentEnd = contentStart + match[2].length;
    tags.push({
      attrs, loaded: /\bsrc\s*=/i.test(attrs), tagStart: match.index, contentStart, contentEnd,
      tagEnd: match.index + match[0].length, line: rawLineOf(match.index),
    });
    match = pattern.exec(source);
  }
  return tags;
}

// The inline <script> block the plan names (plan.block), defaulting to the historical `largest`.
function selectInlineScript(source, selector) {
  const spec = selector === undefined || selector === null || selector === '' ? 'largest' : String(selector);
  const tags = inlineScriptTags(source);
  const inline = tags.filter((tag) => !tag.loaded);
  if (spec === 'largest') {
    let best = null;
    for (const block of inline) {
      if (!best || block.contentEnd - block.contentStart > best.contentEnd - best.contentStart) best = block;
    }
    if (!best) throw blockRefusal('no inline <script> block');
    return best;
  }
  if (spec === 'last') {
    if (!inline.length) throw blockRefusal('no inline <script> block');
    return inline[inline.length - 1];
  }
  const wanted = /^line:([1-9][0-9]*)$/.exec(spec); // line 0 is not a line: the pattern below refuses it
  if (wanted) {
    const line = Number(wanted[1]);
    const at = tags.find((tag) => tag.line === line);
    if (!at) throw blockRefusal(`--block ${spec} names no <script> tag; the document has none open on line ${line}`);
    if (at.loaded) throw blockRefusal(`--block ${spec} names a <script src=...> tag on line ${line}, not an inline block`);
    return at;
  }
  throw blockRefusal(`unknown --block selector "${spec}" (expected largest|last|line:<N>)`);
}

// The largest inline <script> of an HTML document -- the block index.html:2975-39550 replaces.
function largestInlineScript(source) {
  return selectInlineScript(source, 'largest');
}

// The opening tag's own source text (`<script ...>`), needed verbatim by emit-browser-iife to find
// the ?v= token and the tag it replaces.
function tagText(source, block) {
  return source.slice(block.tagStart, block.contentStart);
}

// The whole file is one ExpressionStatement whose expression is a call of a FunctionExpression,
// optionally the right-hand side of `window.X = (...)()`, with at most a directive prologue before it.
function detectIife(program) {
  const statements = program.body.filter((node) => !(node.type === 'ExpressionStatement' && typeof node.directive === 'string'));
  if (statements.length !== 1) return null;
  const statement = statements[0];
  if (statement.type !== 'ExpressionStatement') return null;
  const expression = statement.expression;
  if (expression.type !== 'AssignmentExpression' || expression.operator !== '=') return null;
  if (expression.right.type !== 'CallExpression') return null;
  const call = expression.right;
  if (call.arguments.length !== 0 || call.callee.type !== 'FunctionExpression') return null;
  const target = expression.left;
  if (target.type !== 'MemberExpression' || target.computed || target.property.type !== 'Identifier') return null;
  return { callee: call.callee, name: target.property.name, directory: null };
}

function detectVoidIife(program) {
  const statements = program.body.filter((node) => !(node.type === 'ExpressionStatement' && typeof node.directive === 'string'));
  if (statements.length !== 1) return null;
  const statement = statements[0];
  if (statement.type !== 'ExpressionStatement') return null;
  let expression = statement.expression;
  if (expression.type === 'UnaryExpression' && expression.operator === 'void') expression = expression.argument;
  if (expression.type !== 'CallExpression') return null;
  if (expression.arguments.length !== 0 || expression.callee.type !== 'FunctionExpression') return null;
  return { callee: expression.callee, name: null, directory: null };
}

// `public/m/app.js` -> `App`; `memda-session.js` -> `MemdaSession` (used when the file exports no name).
function pascalCaseBasename(file) {
  const base = String(file || 'core').replace(/\.[^.]*$/, '');
  return base.split(/[^A-Za-z0-9]+/).filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join('') || 'Core';
}

function parseOrThrow(source, what, options) {
  try {
    return acorn.parse(source, options || PARSE_OPTIONS);
  } catch (error) {
    throw new Error(`analyze: ${what}: ${error.message}`);
  }
}

// The IIFE body's own `return {…}` is one of its top-level statements (it becomes the last init
// file's `window.<Name> = {…};`), so the body is parsed with allowReturnOutsideFunction.
const BODY_PARSE_OPTIONS = { ...PARSE_OPTIONS, allowReturnOutsideFunction: true };

function htmlInlineModel(source, options) {
  const block = selectInlineScript(source, options && options.block);
  const body = source.slice(block.contentStart, block.contentEnd);
  const contentLine = lineIndexOf(source)(block.contentStart);
  const program = parseOrThrow(body, 'inline <script>');
  const model = analyzeProgram(program, body, { kind: 'html-inline', lineOffset: contentLine - 1 });
  const lineStart = source.lastIndexOf('\n', block.tagStart - 1) + 1;
  const indent = /^[ \t]*$/.test(source.slice(lineStart, block.tagStart)) ? source.slice(lineStart, block.tagStart) : '';
  return { ...model, body, block: { ...block, indent, tag: tagText(source, block) } };
}

// Dual mode: an IIFE that reaches the CommonJS globals (`module`/`exports`/`require`) only behind a
// `typeof` guard is loaded by the browser AND by Node's `require` (public/js/state-sync-client.js). The
// guarded reads are the detection signal: an unguarded read would already throw in the browser, so a
// file carrying one is not a browser script the split may keep framing as one.
const DUAL_MODE_GLOBALS = new Set(['module', 'exports', 'require']);

function isDualMode(model) {
  return (model.statements || []).some((statement) => (statement.moduleRefs || []).some(
    (ref) => ref.guarded === true && DUAL_MODE_GLOBALS.has(ref.name),
  ));
}

function browserIifeModel(source, options) {
  const program = parseOrThrow(source, 'IIFE file');
  const detected = detectIife(program) || detectVoidIife(program);
  if (!detected) throw new Error('analyze: not a single top-level IIFE');
  const block = detected.callee.body;
  if (!block || block.type !== 'BlockStatement') throw new Error('analyze: IIFE callee has no block body');
  const contentStart = block.start + 1;
  const contentEnd = block.end - 1;
  const body = source.slice(contentStart, contentEnd);
  const contentLine = lineIndexOf(source)(contentStart);
  const inner = parseOrThrow(body, 'IIFE body', BODY_PARSE_OPTIONS);
  const model = analyzeProgram(inner, body, { kind: 'browser-iife', lineOffset: contentLine - 1 });
  const name = detected.name || pascalCaseBasename(options && options.entry);
  const strict = (model.directives || []).includes('use strict')
    || program.body.some((node) => node.type === 'ExpressionStatement' && node.directive === 'use strict');
  const outer = program.body.find(node => node.type === 'ExpressionStatement' && !node.directive);
  const target = outer.expression.type === 'AssignmentExpression' ? outer.expression.left : null;
  const returnTarget = target?.type === 'MemberExpression' && target.object.type === 'Identifier' && !target.computed
    ? source.slice(target.start, target.end) : null;
  const envelope = { preamble: source.slice(0, outer.start), opening: source.slice(outer.start, contentStart),
    closing: source.slice(contentEnd, outer.end), trailer: source.slice(outer.end) };
  return { ...model, body, name, strict, dualMode: isDualMode(model), envelope, returnTarget, originalSource: source,
    block: { contentStart, contentEnd } };
}

function analyze(source, options) {
  const kind = options && options.kind !== undefined ? options.kind : 'cjs';
  // A node:test file is analysed by its own classifier, not by the cjs model.
  if (kind === 'node-test') return require('./analyze-node-test.js').analyzeNodeTest(source, options || {});
  if (kind === 'html-inline') return htmlInlineModel(source, options || {});
  if (kind === 'browser-iife') return browserIifeModel(source, options || {});
  if (kind === 'browser-classic') return require('./analyze-browser-classic').analyzeClassic(source, options || {});
  if (kind === 'node-test-shared' && !/require\(\s*['"]node:test['"]\s*\)/.test(source)) {
    throw new Error('analyze: node-test-shared requires a node:test require');
  }
  if (kind !== 'cjs' && kind !== 'node-test-shared') throw new Error(`analyze: unsupported kind ${kind} (this tool implements cjs, html-inline, browser-iife)`);
  const program = parseOrThrow(source, 'source');
  return analyzeProgram(program, source, { kind, lineOffset: 0 });
}

module.exports = {
  analyze, analyzeProgram, largestInlineScript, selectInlineScript, inlineScriptTags, BLOCK_SELECTOR_PATTERN,
  detectIife, analyzeBrowserIife: browserIifeModel, pascalCaseBasename, isDualMode, PARSE_OPTIONS, lineIndexOf,
};
