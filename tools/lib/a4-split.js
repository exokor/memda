'use strict';

// A4 split-section generator (docs/contributing/split-files.md). Pure function of
//   V        -- the virtual (pre-split) text of an entry file, see tools/lib/a4-virtual.js
//   sections -- [{ id, file, from, to }] contiguous V line ranges moved into section files
// producing the entry text, every section file text and a hazard report. `rebuild` always
// regenerates EVERYTHING from (V, sections), so merges and later edits are resolved by
// regeneration, never by hand-merging generated code.
//
// Rewrites (all reversible by a4-virtual, proven per run by a round-trip):
//   section side-effect statement S        -> srv.$step(() => { S });
//   section non-static declaration          -> let a; srv.$step(() => { (a = INIT); }, 'const');
//   any write to a shared let/var (any file) -> srv.$set('x', V) / compound / logical / ++
//   after each entry declaration that provides a binding to a section: srv.$link(); // @a4-link
// Refusals (exit non-zero, fix the original first): writes to shared const/function/class,
// destructuring or for-in/of writes to a shared let, postfix ++/-- used as a value, top-level
// `return`/`this`/`arguments`/module/exports inside a section, statements that would hide a
// module-level var inside a step, non-canonical spacing at a rewrite site, ranges that cut a
// statement, the namespace identifier already in use.

const fs = require('node:fs');
const path = require('node:path');
const { buildScopes, collectReferences, parse, patternNames, childKeys } = require('./a4-scope');
const V = require('./a4-virtual');
const M = require('./a4-members');

const NS = V.NS;
const STATIC_CTORS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet', 'Array', 'Object']);
const STATIC_CALLS = new Set(['Object.freeze', 'Symbol', 'Object.create']);
const PURE_GLOBALS = new Set(['undefined', 'NaN', 'Infinity']);
const KIND_CODE = { function: 'f', var: 'v', let: 'l', const: 'c', class: 'c', 'function-annexb': 'v', param: 'v' };
// closure mode (browser IIFE entries, tools/lib/a4-browser.js): CommonJS wrapper names and the
// closure's own outer bindings cannot be used by moved code
const CLOSURE_REFUSED_GLOBALS = ['require', '__dirname', '__filename', 'module', 'exports', 'arguments'];
const CLOSURE_ENV = "typeof module === 'object' && module && module.exports";

class SplitError extends Error {
  constructor(problems) {
    super(`split-section refused:\n  ${problems.map(p => p.message || p).join('\n  ')}`);
    this.problems = problems;
  }
}

function lineOf(offsets, off) {
  let lo = 0; let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= off) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

function isStaticExpr(node, programScope) {
  if (!node) return true;
  const unshadowed = (name) => !programScope.names.has(name);
  switch (node.type) {
    case 'Literal': return true;
    case 'TemplateLiteral': return node.expressions.length === 0;
    case 'Identifier': return PURE_GLOBALS.has(node.name) && unshadowed(node.name);
    case 'ArrowFunctionExpression':
    case 'FunctionExpression': return true;
    case 'ArrayExpression': return node.elements.every(e => e === null || (e.type !== 'SpreadElement' && isStaticExpr(e, programScope)));
    case 'ObjectExpression':
      return node.properties.every(p => p.type === 'Property' && (!p.computed || p.key.type === 'Literal')
        && isStaticExpr(p.value, programScope));
    case 'UnaryExpression': return node.operator !== 'delete' && node.operator !== 'typeof' && isStaticExpr(node.argument, programScope);
    case 'BinaryExpression':
    case 'LogicalExpression': return isStaticExpr(node.left, programScope) && isStaticExpr(node.right, programScope);
    case 'ConditionalExpression': return [node.test, node.consequent, node.alternate].every(n => isStaticExpr(n, programScope));
    case 'NewExpression':
      return node.callee.type === 'Identifier' && STATIC_CTORS.has(node.callee.name) && unshadowed(node.callee.name)
        && node.arguments.every(a => a.type !== 'SpreadElement' && isStaticExpr(a, programScope));
    case 'CallExpression': {
      const c = node.callee;
      const name = c.type === 'Identifier' ? c.name
        : (c.type === 'MemberExpression' && !c.computed && c.object.type === 'Identifier') ? `${c.object.name}.${c.property.name}` : null;
      return !!name && STATIC_CALLS.has(name) && unshadowed(name.split('.')[0])
        && node.arguments.every(a => a.type !== 'SpreadElement' && isStaticExpr(a, programScope));
    }
    default: return false;
  }
}

function isStaticStatement(stmt, programScope) {
  if (stmt.type === 'FunctionDeclaration' || stmt.type === 'EmptyStatement') return true;
  if (stmt.type === 'VariableDeclaration') return stmt.declarations.every(d => isStaticExpr(d.init, programScope));
  if (stmt.type === 'ClassDeclaration') {
    if (stmt.superClass) return false;
    return stmt.body.body.every(m => m.type !== 'StaticBlock'
      && !(m.type === 'PropertyDefinition' && m.static && !isStaticExpr(m.value, programScope))
      && !(m.computed && !isStaticExpr(m.key, programScope)));
  }
  return false;
}

// Walk a statement looking for nodes executed in the statement's own (top-level) context:
// `return`, `this`, `arguments`, `new.target`, `import.meta` -- not inside nested non-arrow functions.
function topLevelContextHazards(stmt) {
  const found = [];
  (function visit(node, inFn, inAnyFn) {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression') { inFn = true; inAnyFn = true; }
    if (node.type === 'ArrowFunctionExpression') inAnyFn = true;
    if (!inAnyFn && node.type === 'ReturnStatement') found.push({ kind: 'top-level-return', node });
    if (!inFn && node.type === 'ThisExpression') found.push({ kind: 'top-level-this', node });
    if (!inFn && node.type === 'Identifier' && node.name === 'arguments') found.push({ kind: 'top-level-arguments', node });
    if (!inFn && node.type === 'MetaProperty') found.push({ kind: `top-level-${node.meta.name}.${node.property.name}`, node });
    if (node.type === 'ClassBody') return; // class bodies have their own `this`
    for (const k of childKeys(node)) {
      const c = node[k];
      if (Array.isArray(c)) { for (const x of c) visit(x, inFn, inAnyFn); } else if (c && typeof c.type === 'string') visit(c, inFn, inAnyFn);
    }
  })(stmt, false, false);
  return found;
}

function walkNodes(nodes, fn) {
  const visit = (node) => {
    if (!node || typeof node.type !== 'string') return;
    fn(node);
    for (const k of childKeys(node)) {
      const c = node[k];
      if (Array.isArray(c)) { for (const x of c) visit(x); } else if (c && typeof c.type === 'string') visit(c);
    }
  };
  for (const n of nodes) visit(n);
}

function wrapList(items, indent, width = 110) {
  const lines = [];
  let cur = '';
  for (const it of items) {
    if (cur && cur.length + it.length + 1 > width) { lines.push(cur); cur = ''; }
    cur = cur ? `${cur} ${it}` : it;
  }
  if (cur) lines.push(cur);
  return lines.map(l => indent + l);
}

function mirrorsLines(names, ownerArg) {
  if (!names.length) return [];
  const decl = wrapList(names.map((n, i) => `${n}${i === names.length - 1 ? ';' : ','}`), '', 110);
  decl[0] = `let ${decl[0]}`;
  for (let i = 1; i < decl.length; i += 1) decl[i] = `  ${decl[i]}`;
  const setters = wrapList(names.map(n => `${n}: (v) => { ${n} = v; },`), '  ');
  return [...decl, `${NS}.$mirrors({`, ...setters, `}${ownerArg});`];
}

function provideLines(entries, ownerArg) {
  if (!entries.length) return [];
  const parts = entries.map(e => (e.code === 'l' || e.code === 'v')
    ? `get ${e.name}() { return ${e.name}; }, set ${e.name}(v) { ${e.name} = v; },`
    : `get ${e.name}() { return ${e.name}; },`);
  return [`${NS}.$provide({`, ...wrapList(parts, '  '), `}, '${entries.map(e => e.code).join('')}'${ownerArg});`];
}

// Node resolves a relative require against the requiring module's REAL path, so compute the
// specifier between real directories (os.tmpdir() is a symlink on macOS).
function realDir(p) {
  let dir = p;
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(dir), ...rest); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      rest.unshift(path.basename(dir));
      const up = path.dirname(dir);
      if (up === dir) return p;
      dir = up;
    }
  }
}

// A target in another workspace package (packages/<pkg>/...) is required by its package name
// (@memda/<pkg>/...), never by a path that climbs out of the package (tools/rewrite-cross-package-requires.js).
function workspaceSpec(fromFile, toFile) {
  const pkgRootOf = (f) => {
    for (let dir = realDir(path.dirname(f)); ; dir = path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
      if (path.dirname(dir) === dir) return null;
    }
  };
  const fromRoot = pkgRootOf(fromFile); const toRoot = pkgRootOf(toFile);
  const isWorkspacePkg = (r) => r && path.basename(path.dirname(r)) === 'packages';
  if (!isWorkspacePkg(fromRoot) || !isWorkspacePkg(toRoot) || fromRoot === toRoot) return null; // tools/ etc. keep relative paths
  let name;
  try { name = JSON.parse(fs.readFileSync(path.join(toRoot, 'package.json'), 'utf8')).name; } catch (_) { return null; }
  if (typeof name !== 'string' || !name.startsWith('@memda/')) return null;
  const sub = path.relative(toRoot, path.join(realDir(path.dirname(toFile)), path.basename(toFile))).split(path.sep).join('/');
  return `${name}/${sub.replace(/\.js$/, '')}`;
}

function relRequire(fromFile, toFile) {
  const ws = workspaceSpec(fromFile, toFile);
  if (ws) return ws;
  let rel = path.relative(realDir(path.dirname(fromFile)), path.join(realDir(path.dirname(toFile)), path.basename(toFile))).split(path.sep).join('/');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel.replace(/\.js$/, '');
}

// closure mode: section path relative to the entry's directory, './'-prefixed, with .js
function closureSpec(entryAbs, file) {
  return `${relRequire(entryAbs, file)}.js`;
}

// Copy a require declaration statement into a file in another directory: relative specifiers
// are re-resolved from the new location; everything else is verbatim.
function rebaseRequires(vText, st, entryAbs, toFile) {
  const edits = [];
  walkNodes([st], (node) => {
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require'
      && node.arguments[0] && node.arguments[0].type === 'Literal' && String(node.arguments[0].value).startsWith('.')) {
      const lit = node.arguments[0];
      const target = path.resolve(path.dirname(entryAbs), lit.value);
      let rel = path.relative(path.dirname(toFile), target).split(path.sep).join('/');
      if (!rel.startsWith('.')) rel = `./${rel}`;
      const q = vText[lit.start];
      edits.push({ start: lit.start, end: lit.end, text: `${q}${rel}${q}` });
    }
  });
  let outText = '';
  let cursor = st.start;
  for (const e of edits.sort((x, y) => x.start - y.start)) { outText += vText.slice(cursor, e.start) + e.text; cursor = e.end; }
  return outText + vText.slice(cursor, st.end);
}

// ------------------------------------------------------------------------------------------

function analyze({ vText, entryAbs, sections, moduleLinkAbs, closure = null }) {
  const problems = [];
  const info = [];
  const ast = parse(closure ? closure.pseudoText : vText);
  const scopes = buildScopes(ast);
  const { programScope } = scopes;
  if (closure) {
    for (const id of closure.params) programScope.declare(id.name, { kind: 'param', node: id, declNode: closure.fnNode, top: -1 });
  }
  const offsets = V.lineOffsets(vText);
  const lineStart = (n) => offsets[n - 1];
  const lineEnd = (n) => (n < offsets.length ? offsets[n] - 1 : vText.length);
  const top = ast.body;
  const ownerOfTop = new Array(top.length).fill('.');
  const secById = new Map();
  const sorted = [...sections].sort((a, b) => a.from - b.from);
  for (let i = 0; i < sorted.length; i += 1) {
    const s = sorted[i];
    if (!/^[A-Za-z0-9_./-]+$/.test(s.id)) problems.push(`section id "${s.id}" must match [A-Za-z0-9_./-]+`);
    if (secById.has(s.id)) problems.push(`duplicate section id ${s.id}`);
    if (s.from < 1 || s.to > offsets.length || s.from > s.to) problems.push(`section ${s.id}: bad range ${s.from}-${s.to}`);
    if (i > 0 && sorted[i - 1].to >= s.from) problems.push(`sections ${sorted[i - 1].id} and ${s.id} overlap`);
    secById.set(s.id, { ...s, start: lineStart(s.from), end: lineEnd(s.to), stmts: [] });
  }
  if (problems.length) throw new SplitError(problems);
  const memberSecs = [...secById.values()].filter(s => M.isMemberMode(s.mode));
  for (let i = 0; i < top.length; i += 1) {
    const st = top[i];
    for (const s of secById.values()) {
      if (M.isMemberMode(s.mode)) continue; // inside one statement by design (tools/lib/a4-members.js)
      const inside = st.start >= s.start && st.end <= s.end;
      const cuts = (st.start < s.start && st.end > s.start) || (st.start < s.end && st.end > s.end);
      if (cuts) problems.push(`section ${s.id} (V ${s.from}-${s.to}) cuts the statement at V lines ${lineOf(offsets, st.start)}-${lineOf(offsets, st.end)}`);
      if (inside) { ownerOfTop[i] = s.id; s.stmts.push(i); }
    }
  }
  for (const s of secById.values()) {
    // the range may only contain whole statements + comments/blank lines; a line it owns must
    // not also hold residue code (checked above through statement containment)
    if (!s.stmts.length && !M.isMemberMode(s.mode)) problems.push(`section ${s.id} contains no statements`);
  }
  for (const s of memberSecs) {
    const r = M.locateMembers({ s, top, vText, lineOf: (off) => lineOf(offsets, off), others: memberSecs.filter(o => o !== s) });
    problems.push(...r.problems);
    if (!r.info) continue;
    s.members = r.info;
    if (ownerOfTop[r.info.top] !== '.') problems.push(`section ${s.id}: its container ${r.info.name} is itself inside section ${ownerOfTop[r.info.top]} -- member sections split constructs kept in the entry`);
  }
  if (programScope.names.has(NS)) problems.push(`the namespace identifier \`${NS}\` is already a module-level binding`);

  // bindings
  const bindings = new Map(); // name -> { kind, code, owner, top, declNode, offset }
  for (const [name, b] of programScope.names) {
    const owner = b.top >= 0 ? ownerOfTop[b.top] : '.';
    bindings.set(name, { name, kind: b.kind, code: KIND_CODE[b.kind] || 'c', owner, top: b.top, declNode: b.declNode, offset: b.node.start });
  }

  // references
  const imports = new Map([['.', new Set()]]);
  for (const id of secById.keys()) imports.set(id, new Set());
  const writes = []; // { name, ref, owner, parent, grand, enclosingFn }
  const globalsBySection = new Map();
  const earlyRefs = [];
  const topIndex = new Map(top.map((s, i) => [s, i]));
  collectReferences(ast, scopes, (r) => {
    const stmt = r.stack[1];
    const ti = topIndex.get(stmt);
    let owner = ti === undefined ? '.' : ownerOfTop[ti];
    if (memberSecs.length && owner === '.') {
      const ms = memberSecs.find(m => r.id.start >= m.start && r.id.end <= m.end);
      if (ms) owner = ms.id;
    }
    const name = r.id.name;
    if (r.scope === null) {
      if (closure && owner !== '.' && (closure.outerNames.has(name) || CLOSURE_REFUSED_GLOBALS.includes(name))) {
        problems.push(`section ${owner} V line ${r.id.loc.start.line}: uses \`${name}\`, ${closure.outerNames.has(name) ? 'a binding declared outside the closure' : 'a CommonJS/closure wrapper binding'} -- keep that code in the entry`);
        return;
      }
      if (owner !== '.' && ['require', '__dirname', '__filename', 'module', 'exports', 'arguments', NS].includes(name)) {
        if (!globalsBySection.has(owner)) globalsBySection.set(owner, new Set());
        globalsBySection.get(owner).add(name);
      } else if (name === NS) {
        problems.push(`\`${NS}\` is already used as a global at V line ${r.id.loc.start.line}`);
      }
      return;
    }
    if (r.scope !== programScope) return;
    const b = bindings.get(name);
    if (b.owner !== owner) {
      imports.get(owner).add(name);
      if (owner === '.' && b.code === 'f' && !r.stack.slice(1).some(n => /Function/.test(n.type))) {
        earlyRefs.push({ name, ti, section: b.owner, line: r.id.loc.start.line });
      }
    }
    if (r.write) {
      let enclosingFn = null;
      if (stmt && stmt.type === 'FunctionDeclaration') enclosingFn = stmt.id.name;
      else if (stmt && stmt.type === 'VariableDeclaration') {
        const d = r.stack[2];
        if (d && d.type === 'VariableDeclarator' && d.id.type === 'Identifier' && d.init && /Function/.test(d.init.type)) enclosingFn = d.id.name;
      }
      writes.push({
        name, write: r.write, owner, node: r.assignment || r.update || r.id, line: r.id.loc.start.line,
        parent: r.stack[r.stack.length - 2], grand: r.stack[r.stack.length - 3], enclosingFn,
      });
    }
  });

  // Import edges (importer -> name owner). An edge touching a link section is a LINK edge (mirror,
  // provider, $set); an edge between the entry and a plain section is a PLAIN edge (ordinary
  // require/module.exports). Link <-> plain edges are refused.
  const modeOf = (owner) => (owner === '.' ? '.' : (secById.get(owner).mode === 'plain' ? 'plain' : 'link'));
  const provides = new Map([['.', []]]); // LINK providers only
  for (const id of secById.keys()) provides.set(id, []);
  const plainProvides = new Map(); // plain section id -> [binding]
  const shared = new Set(); // names on link edges
  const providedSeen = new Set();
  for (const [importer, set] of imports) {
    for (const n of set) {
      const b = bindings.get(n);
      const kinds = [modeOf(importer), modeOf(b.owner)];
      if (kinds.includes('link') && kinds.includes('plain')) {
        problems.push(`${importer === '.' ? path.basename(entryAbs) : importer} uses \`${n}\` of ${b.owner === '.' ? path.basename(entryAbs) : b.owner} across a link/plain section boundary -- use one mode for both`);
        continue;
      }
      if (kinds.includes('plain')) {
        if (modeOf(b.owner) === 'plain') {
          if (!plainProvides.has(b.owner)) plainProvides.set(b.owner, []);
          if (!plainProvides.get(b.owner).includes(b)) plainProvides.get(b.owner).push(b);
        }
        continue;
      }
      shared.add(n);
      if (!providedSeen.has(n)) { providedSeen.add(n); provides.get(b.owner).push(b); }
    }
  }
  for (const list of provides.values()) list.sort((a, b) => a.offset - b.offset);
  for (const list of plainProvides.values()) list.sort((a, b) => a.offset - b.offset);

  // write sites
  const forward = []; // { start, end, inner, render, order, file: owner }
  const rewrittenFns = new Map(); // fn/top label -> count
  for (const w of writes) {
    if (!shared.has(w.name)) continue;
    const b = bindings.get(w.name);
    const where = `V line ${w.line} (${w.owner === '.' ? path.basename(entryAbs) : w.owner})`;
    if (b.code === 'f' || b.code === 'c') { problems.push(`${where}: write to shared ${b.kind} \`${w.name}\``); continue; }
    if (b.kind === 'function-annexb') { problems.push(`${where}: shared block-level function \`${w.name}\` (Annex B)`); continue; }
    if (w.write === 'destructure' || w.write === 'forinof') {
      problems.push(`${where}: ${w.write === 'destructure' ? 'destructuring assignment' : 'for-in/of target'} writes shared \`${w.name}\` -- rewrite it as plain assignments first`);
      continue;
    }
    const n = w.node;
    if (w.write === 'update') {
      const prefix = n.prefix;
      const valueUnused = w.parent && (w.parent.type === 'ExpressionStatement'
        || (w.parent.type === 'ForStatement' && w.parent.update === n));
      if (!prefix && !valueUnused) { problems.push(`${where}: postfix \`${w.name}${n.operator}\` used as a value`); continue; }
      const op = prefix ? `${n.operator}x` : n.operator;
      const delta = n.operator === '++' ? 1 : -1;
      if (vText.slice(n.start, n.end) !== (prefix ? `${n.operator}${w.name}` : `${w.name}${n.operator}`)) {
        problems.push(`${where}: non-canonical update expression (whitespace inside \`${vText.slice(n.start, n.end)}\`)`);
        continue;
      }
      forward.push({ start: n.start, end: n.end, inner: null, order: 2, owner: w.owner, render: () => `${NS}.$set('${w.name}', ${NS}.$inc(${w.name}, ${delta}), '${op}')` });
    } else {
      const op = n.operator;
      const gap = ` ${op} `;
      if (vText.slice(n.left.end, n.left.end + gap.length) !== gap) {
        problems.push(`${where}: non-canonical spacing around \`${op}\` (write \`${vText.slice(n.start, Math.min(n.end, n.start + 40))}\` as \`${w.name}${gap}...\`)`);
        continue;
      }
      const inner = [n.left.end + gap.length, n.end];
      let render;
      if (op === '=') render = (t) => `${NS}.$set('${w.name}', ${t})`;
      else if (op === '||=' || op === '&&=' || op === '??=') render = (t) => `${w.name} ${op.slice(0, 2)} ${NS}.$set('${w.name}', ${t}, '${op}')`;
      else render = (t) => `${NS}.$set('${w.name}', ${w.name} ${op.slice(0, -1)} (${t}), '${op}')`;
      forward.push({ start: n.start, end: n.end, inner, order: 2, owner: w.owner, render });
    }
    const label = w.enclosingFn || `<top-level statement at V line ${w.line}>`;
    rewrittenFns.set(label, (rewrittenFns.get(label) || 0) + 1);
  }

  // section statements: define, non-static decls, side-effect steps
  const stepStats = new Map();
  const isRequireInit = (init) => {
    let n = init;
    while (n && n.type === 'MemberExpression') n = n.object;
    return n && n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'require'
      && n.arguments.length === 1 && n.arguments[0].type === 'Literal';
  };
  const isRequireDecl = (st) => st.type === 'VariableDeclaration' && st.declarations.every(d => d.init && isRequireInit(d.init));
  for (const s of secById.values()) {
    if (s.mode !== 'plain') continue;
    const g = globalsBySection.get(s.id) || new Set();
    for (const bad of ['module', 'exports', 'arguments', '__dirname', '__filename', NS]) {
      if (g.has(bad)) problems.push(`plain section ${s.id}: uses \`${bad}\` -- its meaning changes in the new file; use --mode link`);
    }
    const stats = { define: 0, r1: 0, r2: 0, staticDecls: 0, copiedRequires: 0 };
    for (const i of s.stmts) {
      const st = top[i];
      const where = `plain section ${s.id} V line ${lineOf(offsets, st.start)}`;
      if (st.type === 'FunctionDeclaration') { stats.define += 1; continue; }
      if (isStaticStatement(st, programScope)) { stats.staticDecls += 1; continue; }
      if (isRequireDecl(st) && st.declarations.every(d => { let n = d.init; while (n.type === 'MemberExpression') n = n.object; return !String(n.arguments[0].value).startsWith('.'); })) {
        stats.staticDecls += 1;
        continue;
      }
      problems.push(`${where}: only functions, static declarations and non-relative require declarations can move in plain mode (found ${st.type}); use --mode link`);
    }
    walkNodes(s.stmts.map(i => top[i]), (node) => {
      if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require'
        && !(node.arguments[0] && node.arguments[0].type === 'Literal' && !String(node.arguments[0].value).startsWith('.'))) {
        problems.push(`plain section ${s.id} V line ${node.loc.start.line}: relative or computed require() inside the moved code resolves differently from the new file; use --mode link`);
      }
    });
    s.copyRequires = [];
    for (const n of imports.get(s.id)) {
      const b = bindings.get(n);
      if (b.owner !== '.') continue; // cross-section: reported above or plain<->plain (refused below)
      const st = top[b.top];
      if (!st || !isRequireDecl(st)) {
        problems.push(`plain section ${s.id} imports \`${n}\`, declared at V line ${st ? lineOf(offsets, st.start) : '?'} by a non-require statement -- move it too, or use --mode link`);
        continue;
      }
      if (!s.copyRequires.includes(b.top)) s.copyRequires.push(b.top);
    }
    for (const n of imports.get(s.id)) {
      const b = bindings.get(n);
      if (b.owner !== '.' && modeOf(b.owner) === 'plain') problems.push(`plain section ${s.id} imports \`${n}\` from plain section ${b.owner}; not supported -- merge the ranges`);
    }
    s.copyRequires.sort((x, y) => x - y);
    stats.copiedRequires = s.copyRequires.length;
    for (const b of plainProvides.get(s.id) || []) {
      if (b.code === 'l' || b.code === 'v') problems.push(`plain section ${s.id}: mutable \`${b.name}\` (${b.kind}) is read outside it; a require() snapshot would go stale -- use --mode link`);
    }
    if (!(plainProvides.get(s.id) || []).length) problems.push(`plain section ${s.id}: nothing in it is used by the entry -- delete dead code instead of moving it`);
    for (const e of earlyRefs) {
      if (e.section === s.id && top[e.ti].end <= s.start) problems.push(`plain section ${s.id}: V line ${e.line} uses \`${e.name}\` before the section's position at load time (a hoisted function would become a TDZ const)`);
    }
    stepStats.set(s.id, stats);
  }
  for (const s of secById.values()) {
    if (s.mode === 'plain') continue;
    const g = globalsBySection.get(s.id) || new Set();
    for (const bad of ['module', 'exports', 'arguments', NS]) {
      if (g.has(bad)) problems.push(`section ${s.id}: uses \`${bad}\` at module level (CommonJS wrapper binding) -- keep that code in the entry`);
    }
    s.shadows = closure ? [] : ['require', '__dirname', '__filename'].filter(n => g.has(n));
    const stats = { define: 0, r1: 0, r2: 0, staticDecls: 0 };
    if (s.members) { stepStats.set(s.id, stats); continue; }
    for (const i of s.stmts) {
      const st = top[i];
      const where = `section ${s.id} V line ${lineOf(offsets, st.start)}`;
      // static and non-static alike: the moved code runs inside the section factory / a step closure, not the entry's module wrapper
      for (const h of topLevelContextHazards(st)) problems.push(`${where}: ${h.kind} inside a section statement (it would run inside the section factory or a step closure, not the entry's module scope)`);
      if (isStaticStatement(st, programScope)) {
        if (st.type === 'FunctionDeclaration') stats.define += 1; else stats.staticDecls += 1;
        continue;
      }
      if (st.type === 'VariableDeclaration' || st.type === 'ClassDeclaration') {
        if (st.type === 'ClassDeclaration') {
          const nm = st.id.name;
          forward.push({ start: st.start, end: st.end, inner: [st.start, st.end], order: 1, owner: s.id, render: (t) => `let ${nm}; ${NS}.$step(() => { (${nm} = ${t}); }, 'class');` });
        } else {
          const first = st.declarations[0];
          const last = st.declarations[st.declarations.length - 1];
          if (vText.slice(st.start, first.start) !== `${st.kind} ` || vText.slice(last.end, st.end) !== ';') {
            problems.push(`${where}: non-canonical declaration (expected \`${st.kind} <decls>;\` with one space and a semicolon)`);
            continue;
          }
          const names = st.declarations.flatMap(d => patternNames(d.id).map(id => id.name));
          const hoist = st.kind === 'var' ? 'var' : 'let';
          forward.push({ start: st.start, end: st.end, inner: [first.start, last.end], order: 1, owner: s.id, render: (t) => `${hoist} ${names.join(', ')}; ${NS}.$step(() => { (${t}); }, '${st.kind}');` });
        }
        stats.r2 += 1;
        continue;
      }
      for (const b of bindings.values()) {
        if (b.top === i) problems.push(`${where}: statement declares module-level \`${b.name}\` (nested var / block function) -- it would become step-local`);
      }
      forward.push({ start: st.start, end: st.end, inner: [st.start, st.end], order: 1, owner: s.id, render: (t) => `${V.STEP_PREFIX}${t}${V.STEP_SUFFIX}` });
      stats.r1 += 1;
    }
    stepStats.set(s.id, stats);
  }

  // first line boundary at/after `line` that is not inside a top-level statement
  function safeLineAfter(line) {
    let ln = line;
    for (;;) {
      const at = ln < offsets.length ? lineStart(ln + 1) : vText.length;
      const inside = top.find(st => st.start < at && st.end > at);
      if (!inside) return ln;
      ln = lineOf(offsets, inside.end);
    }
  }

  // entry link points: after each residue declaration that provides a TDZ binding to a section,
  // postponed past "quiet" statements (functions, static or require-only declarations -- they
  // cannot run section code) and dropped when the next thing is a section ($run links first) or
  // the end of the file (the final $assertLinked links).
  const isQuiet = (st) => isStaticStatement(st, programScope)
    || (st.type === 'VariableDeclaration' && st.declarations.every(d => !d.init || isStaticExpr(d.init, programScope) || isRequireInit(d.init)));
  const linkAfterLines = new Set();
  const needLinkAfter = new Set();
  for (const b of provides.get('.')) {
    if (b.code !== 'f' && b.top >= 0) needLinkAfter.add(b.top);
  }
  for (const ti of [...needLinkAfter].sort((x, y) => x - y)) {
    let j = ti + 1;
    while (j < top.length && ownerOfTop[j] === '.' && isQuiet(top[j])) j += 1;
    if (j >= top.length || ownerOfTop[j] !== '.') continue;
    const st = top[j - 1];
    const endLine = lineOf(offsets, st.end);
    const restOfLine = vText.slice(st.end, lineEnd(endLine)).trim();
    if (restOfLine && !restOfLine.startsWith('//')) info.push(`V line ${endLine}: code follows a provided declaration on the same line; the link runs after that code`);
    linkAfterLines.add(safeLineAfter(endLine));
  }

  // early calls: residue statements BEFORE a section that reference its functions synchronously
  const early = earlyRefs
    .filter(e => modeOf(e.section) === 'link' && top[e.ti].end <= secById.get(e.section).start)
    .map(e => ({ section: e.section, fn: e.name, line: e.line }));

  // prologue: directives + leading bare require(...) expression statements
  let prologueEnd = 0; // V line after which the link block goes
  let strict = false;
  for (const st of top) {
    const isDirective = st.type === 'ExpressionStatement' && st.directive;
    if (isDirective && st.directive === 'use strict') strict = true;
    const src = vText.slice(st.start, st.end);
    const bareRequire = st.type === 'ExpressionStatement' && /^require\(/.test(src);
    if (!isDirective && !bareRequire) break;
    if (ownerOfTop[topIndex.get(st)] !== '.') break;
    prologueEnd = safeLineAfter(lineOf(offsets, st.end));
  }
  if (vText.startsWith('#!') && prologueEnd === 0) prologueEnd = 1;
  if (closure) {
    strict = strict || closure.outerStrict;
    prologueEnd = Math.max(prologueEnd, closure.headEndLine);
  }

  if (problems.length) throw new SplitError(problems);
  return {
    vText, offsets, lineStart, lineEnd, ast, top, secById, imports, provides, plainProvides, forward: V.sortSites(forward), bindings,
    rewrittenFns, stepStats, linkAfterLines, early, prologueEnd, strict, info, entryAbs, moduleLinkAbs, closure,
  };
}

function generate(a) {
  const { vText, offsets, lineStart, lineEnd, secById, imports, provides, forward, entryAbs, moduleLinkAbs } = a;
  const out = new Map();
  const sectionsSorted = [...secById.values()].sort((x, y) => x.from - y.from);

  const linkSections = sectionsSorted.filter(s => s.mode !== 'plain');
  const plainSections = sectionsSorted.filter(s => s.mode === 'plain');

  // plain sections: an ordinary CommonJS module
  for (const s of plainSections) {
    const body = vText.slice(s.start, s.end);
    const rel = path.relative(path.dirname(s.file), entryAbs).split(path.sep).join('/');
    const names = (a.plainProvides.get(s.id) || []).map(b => b.name);
    const lines = [
      `${V.SECTION_HEADER}${s.id} mode=plain -- moved verbatim from ${rel} (V lines ${s.from}-${s.to}) by tools/split-section.js.`,
      '// An ordinary module: edit freely; if you change what the entry imports from it, run',
      '// `node tools/split-section.js rebuild <entry>` (docs/contributing/split-files.md).',
    ];
    if (a.strict) lines.push("'use strict';");
    for (const ti of s.copyRequires) lines.push(rebaseRequires(vText, a.top[ti], entryAbs, s.file));
    lines.push(V.PRELUDE_END);
    lines.push(body);
    lines.push(V.EPILOGUE_BEGIN);
    lines.push('module.exports = {', ...wrapList(names.map(n => `${n},`), '  '), '};');
    out.set(s.file, `${lines.join('\n')}\n`);
  }

  // link section files
  for (const s of linkSections) {
    const sites = forward.filter(f => f.start >= s.start && f.end <= s.end);
    const body = V.renderSpan(vText, sites, s.start, s.end);
    const rel = path.relative(path.dirname(s.file), entryAbs).split(path.sep).join('/');
    const wrap = s.members ? M.memberWrap(s.members) : null;
    const lines = [
      `${V.SECTION_HEADER}${s.id}${wrap ? ` mode=${s.mode} (${s.members.count} members of ${s.members.kind} ${s.members.name})` : ''} -- moved verbatim from ${rel} (V lines ${s.from}-${s.to}) by tools/split-section.js. Edit the body`,
      '// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).',
      a.closure
        ? `(${CLOSURE_ENV} ? (f) => { module.exports = f; } : (f) => globalThis.CTMModuleLink.register('${a.closure.entryKey}', '${closureSpec(entryAbs, s.file)}', f))(function a4Section(${NS}) { // @a4-prelude-begin`
        : `module.exports = function a4Section(${NS}) { // @a4-prelude-begin`,
    ];
    if (a.strict) lines.push("'use strict';");
    for (const sh of s.shadows) lines.push(`const ${sh} = ${NS}.$${sh === 'require' ? 'require' : sh === '__dirname' ? 'dirname' : 'filename'};`);
    lines.push(...mirrorsLines([...imports.get(s.id)].sort(), ''));
    if (wrap) lines.push(wrap.head);
    lines.push(V.PRELUDE_END);
    lines.push(body);
    lines.push(V.EPILOGUE_BEGIN);
    if (wrap) lines.push(...wrap.tail);
    lines.push(...provideLines(provides.get(s.id), ''));
    lines.push(a.closure ? '}); // @a4-epilogue-end' : '}; // @a4-epilogue-end');
    out.set(s.file, `${lines.join('\n')}\n`);
  }

  // entry
  const edits = [];
  for (const s of linkSections) edits.push({ start: lineStart(s.from), end: lineEnd(s.to), text: s.members ? M.markerLine(s.members, s.id) : `${NS}.$run('${s.id}');` });
  for (const s of plainSections) {
    const names = (a.plainProvides.get(s.id) || []).map(b => b.name);
    const spec = relRequire(entryAbs, s.file);
    edits.push({ start: lineStart(s.from), end: lineEnd(s.to), text: [
      `const { // @a4-plain-begin ${s.id}`, ...wrapList(names.map(n => `${n},`), '  '), `} = require('${spec}'); // @a4-plain-end`,
    ].join('\n') });
  }
  const residueSites = forward.filter(f => f.owner === '.');
  const entryMirrors = [...imports.get('.')].filter(n => a.bindings.get(n).owner !== '.' && (secById.get(a.bindings.get(n).owner).mode || 'link') === 'link').sort();
  const block = [
    `${V.LINK_BEGIN} -- generated by tools/split-section.js; never edit by hand: run \`node tools/split-section.js rebuild <entry>\``,
    a.closure
      ? `const ${NS} = (${CLOSURE_ENV} ? require('${relRequire(entryAbs, moduleLinkAbs)}.js') : globalThis.CTMModuleLink).create('${a.closure.entryKey}', ${CLOSURE_ENV} ? require : null);`
      : `const ${NS} = require('${relRequire(entryAbs, moduleLinkAbs)}').create(__filename);`,
    ...mirrorsLines(entryMirrors, ", '.'"),
    ...provideLines(provides.get('.'), ", '.'"),
    ...linkSections.map(s => (a.closure
      ? `${NS}.$define('${s.id}', ${NS}.$section('${closureSpec(entryAbs, s.file)}'));`
      : `${NS}.$define('${s.id}', require('${relRequire(entryAbs, s.file)}'));`)),
    `${NS}.$link();`,
    V.LINK_END,
  ];
  const insertAt = a.prologueEnd < offsets.length ? lineStart(a.prologueEnd + 1) : vText.length;
  if (linkSections.length) edits.push({ start: insertAt, end: insertAt, text: `${block.join('\n')}\n`, zero: true });
  const finalLine = `${NS}.$link(); ${NS}.$assertLinked();${V.LINK_LINE_SUFFIX}`;
  if (a.closure && linkSections.length) edits.push({ start: a.closure.finalAt, end: a.closure.finalAt, text: `${finalLine}\n`, zero: true });
  for (const ln of linkSections.length ? a.linkAfterLines : []) {
    if (ln >= offsets.length) continue; // last line: the final link covers it
    const at = lineStart(ln + 1);
    if ([...secById.values()].some(s => at > s.start && at <= s.end)) continue;
    edits.push({ start: at, end: at, text: `${NS}.$link();${V.LINK_LINE_SUFFIX}\n`, zero: true });
  }
  edits.sort((x, y) => x.start - y.start || (y.zero ? 1 : 0) - (x.zero ? 1 : 0));
  // render residue between edits with the write sites applied
  const pieces = [];
  let cursor = 0;
  const renderResidue = (from, to) => V.renderSpan(vText, residueSites.filter(f => f.start >= from && f.end <= to), from, to);
  for (const e of edits) {
    pieces.push(renderResidue(cursor, e.start));
    pieces.push(e.text);
    cursor = e.end;
  }
  pieces.push(renderResidue(cursor, vText.length));
  let entryText = pieces.join('');
  if (linkSections.length && !a.closure) {
    entryText = entryText.endsWith('\n') ? `${entryText}${finalLine}\n` : `${entryText}\n${finalLine}`;
  }
  out.set(entryAbs, entryText);
  return out;
}

// Round-trip proof: the generated files must compose back to exactly V.
function verifyRoundTrip(files, entryAbs, vText) {
  const composed = V.composeVirtual({
    entryText: files.get(entryAbs),
    entryAbs,
    readSection: (f) => {
      if (!files.has(f)) throw new Error(`round-trip: link block references ${f} which was not generated`);
      return files.get(f);
    },
  });
  if (composed.text === vText) return null;
  const a = composed.text.split('\n'); const b = vText.split('\n');
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  return `round-trip mismatch at V line ${i + 1}:\n    expected: ${JSON.stringify(b[i])}\n    composed: ${JSON.stringify(a[i])}`;
}

function report(a, files) {
  const lines = [];
  const name = path.basename(a.entryAbs);
  for (const s of [...a.secById.values()].sort((x, y) => x.from - y.from)) {
    const st = a.stepStats.get(s.id);
    const text = files ? files.get(s.file) : null;
    lines.push(`section ${s.id}: V ${s.from}-${s.to} (${s.to - s.from + 1} lines) -> ${path.relative(process.cwd(), s.file)}${text ? ` [${text.split('\n').length - 1} lines]` : ''}`);
    lines.push(`  statements: ${st.define} functions, ${st.staticDecls} static decls (define phase), ${st.r2} deferred decls, ${st.r1} steps`);
    lines.push(`  mode: ${s.mode || 'link'}${s.mode === 'plain' ? ` (${st.copiedRequires} require statement(s) copied)` : ''}${s.members ? ` (${s.members.count} members of ${s.members.kind} ${s.members.name}; expect ${JSON.stringify(s.members.expect).length > 200 ? `${JSON.stringify(s.members.expect).slice(0, 200)}...` : JSON.stringify(s.members.expect)})` : ''}`);
    lines.push(`  imports (${a.imports.get(s.id).size}): ${[...a.imports.get(s.id)].sort().join(', ') || '-'}`);
    const prov = s.mode === 'plain' ? (a.plainProvides.get(s.id) || []) : a.provides.get(s.id);
    lines.push(`  provides (${prov.length}): ${prov.map(b => `${b.name}:${b.code}`).join(', ') || '-'}`);
    if (text && text.split('\n').length - 1 > 1500) lines.push('  WARNING: section file exceeds 1,500 lines -- cut the range smaller');
  }
  const entryLinkImports = [...a.imports.get('.')].filter(n => a.bindings.get(n).owner !== '.' && (a.secById.get(a.bindings.get(n).owner).mode || 'link') === 'link').sort();
  lines.push(`${name} link mirrors (${entryLinkImports.length}): ${entryLinkImports.join(', ') || '-'}`);
  lines.push(`${name} provides (${a.provides.get('.').length}): ${a.provides.get('.').map(b => `${b.name}:${b.code}`).join(', ') || '-'}`);
  lines.push(`link points after entry declarations: ${a.linkAfterLines.size}`);
  if (a.rewrittenFns.size) {
    lines.push(`writes to shared lets -- functions whose PHYSICAL text changed (virtual text is unchanged):`);
    for (const [fn, n] of a.rewrittenFns) lines.push(`  ${fn}: ${n}`);
  } else lines.push('writes to shared lets: none');
  if (a.early.length) {
    lines.push('load-order notes (residue statements before a section reference its functions; fine unless they call them synchronously and the function reads deferred section state):');
    for (const e of a.early) lines.push(`  V line ${e.line} -> ${e.section}.${e.fn}`);
  }
  for (const i of a.info) lines.push(`note: ${i}`);
  return lines.join('\n');
}

module.exports = { analyze, generate, verifyRoundTrip, report, SplitError, isStaticExpr, isStaticStatement };
