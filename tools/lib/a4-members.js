'use strict';

// A4 member sections (docs/contributing/split-files.md): move a contiguous run of MEMBERS of one
// top-level construct out of a large CommonJS file -- the methods of a class (`--mode class`) or
// the entries of an object / array literal initializing a top-level declaration (`--mode object`)
// -- into a section file, verbatim. Member sections are link sections (tools/lib/a4-split.js): the
// moved code reads module-level names through mirrors, shared lets are written through srv.$set.
//
//   section: module.exports = function a4Section(srv) { <prelude: mirrors>
//              srv.$members(() => class a4$Members {      |  srv.$members(() => ({   |  ... => [
//            // @a4-prelude-end
//            <the moved lines, verbatim>
//            // @a4-epilogue-begin
//              }, <expect>);                              |  }), <expect>);          |  ], <expect>);
//            }; // @a4-epilogue-end
//   entry:   the moved lines become ONE line
//              class:   `  static { srv.$attach(this, '<id>'); } // @a4-members <id>`
//              literal: `  ...srv.$members('<id>'), // @a4-members <id>`
//
// Semantics. Class: $attach copies every moved member's property descriptor (methods stay
// writable/non-enumerable/configurable, accessors stay accessors, static members go on the
// constructor) and re-appends the members that followed the run, so own-key order is the
// original order; the methods are created by a class body, so they stay strict, non-constructible
// and keep their `toString()` text. Literal: the thunk runs at the marker -- the original position
// inside the literal -- so entries are evaluated in the original order; a spread of the section's
// result defines the same data properties in the same order. Every section carries the generated
// key list (`expect`) that module-link checks at load.
//
// Refusals (they would change behavior): class -- the constructor, class fields (instance or
// static), static blocks, computed / private (#x) / integer-like keys, `super`, a member also
// defined outside the run, a static field or static block BEFORE or AFTER the run, a computed method AFTER
// the run; literal -- spreads, getters/setters, computed / integer-like / `__proto__` keys, a key
// also present outside the run, `super`, `this` outside a function, holes; both -- a range that
// does not hold whole members (separators included), the container not being a top-level class
// declaration / declarator initializer kept in the entry.

const acorn = require('acorn');
const { childKeys } = require('./a4-scope');

const NS = 'srv';
const CLASS_NAME = 'a4$Members';
const INTEGER_KEY = /^(?:0|[1-9]\d*)$/;

function keyName(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal') return String(node.value);
  return null;
}

function walk(node, fn, inFn = false) {
  if (!node || typeof node.type !== 'string') return;
  const fnNode = node.type === 'FunctionExpression' || node.type === 'FunctionDeclaration';
  fn(node, inFn);
  for (const k of childKeys(node)) {
    const c = node[k];
    if (Array.isArray(c)) { for (const x of c) walk(x, fn, inFn || fnNode); } else if (c && typeof c.type === 'string') walk(c, fn, inFn || fnNode);
  }
}

// Tokens (not comments/whitespace) in a source slice; null when the slice does not tokenize.
function tokensOf(text) {
  try {
    return [...acorn.tokenizer(text, { ecmaVersion: 'latest' })].map(t => text.slice(t.start, t.end));
  } catch (error) {
    void error; return null; /* expected: a slice that cuts a token/comment is reported by the caller */
  }
}

// s = { id, mode, start, end, from, to }. Returns { problems, info } where info describes the
// container and the moved members (used by a4-split analyze/generate).
function locateMembers({ s, top, vText, lineOf, others = [] }) {
  const problems = [];
  const where = (off) => `section ${s.id} V line ${lineOf(off)}`;
  const ti = top.findIndex(st => st.start < s.start && st.end > s.end);
  const st = ti >= 0 ? top[ti] : null;
  let container = null; let items = null; let kind = null; let open = null; let close = null;
  if (st && s.mode === 'class' && st.type === 'ClassDeclaration') {
    container = st; items = st.body.body; kind = 'class'; open = st.body.start; close = st.body.end - 1;
  } else if (st && s.mode === 'object' && st.type === 'VariableDeclaration') {
    const d = st.declarations.find(x => x.init && x.init.start < s.start && x.init.end > s.end);
    if (d && (d.init.type === 'ObjectExpression' || d.init.type === 'ArrayExpression')) {
      container = d; kind = d.init.type === 'ObjectExpression' ? 'object' : 'array';
      items = kind === 'object' ? d.init.properties : d.init.elements;
      open = d.init.start; close = d.init.end - 1;
    }
  }
  if (!container) {
    problems.push(`section ${s.id} (V ${s.from}-${s.to}): --mode ${s.mode} needs a range strictly inside ONE top-level ${s.mode === 'class' ? 'class declaration' : '`const|let|var X = { ... }` (or `[ ... ]`) declaration'}`);
    return { problems };
  }
  const name = kind === 'class' ? container.id.name : (container.id.name || '<pattern>');
  if (kind === 'array' && items.some(e => e === null)) problems.push(`section ${s.id}: array literal ${name} has holes (elisions); not supported`);
  const present = items.filter(Boolean);
  const moved = present.filter(m => m.start >= s.start && m.end <= s.end);
  for (const m of present) {
    if ((m.start < s.start && m.end > s.start) || (m.start < s.end && m.end > s.end)) problems.push(`${where(m.start)}: the range cuts the member at V lines ${lineOf(m.start)}-${lineOf(m.end)}`);
  }
  if (!moved.length) { problems.push(`section ${s.id}: no whole member of ${name} inside V ${s.from}-${s.to}`); return { problems }; }
  if (s.start <= open || s.end > close) problems.push(`section ${s.id}: the range must lie inside the braces of ${name}`);
  const first = moved[0]; const last = moved[moved.length - 1];
  const lead = tokensOf(vText.slice(s.start, first.start));
  if (!lead || lead.length) problems.push(`${where(s.start)}: the range starts before a member boundary (${lead ? `\`${lead.join(' ')}\`` : 'cut token'} before the first member)`);
  const trail = tokensOf(vText.slice(last.end, s.end));
  const sep = kind === 'class' ? ';' : ',';
  if (!trail || trail.some(t => t !== sep) || (kind !== 'class' && trail.length > 1)) {
    problems.push(`${where(last.end)}: the range ends inside a member boundary (${trail ? `\`${trail.join(' ')}\`` : 'cut token'} after the last member)`);
  }
  const lastIdx = items.indexOf(last);
  if (kind !== 'class' && lastIdx < items.length - 1 && trail && trail.length !== 1) {
    problems.push(`${where(last.end)}: the \`,\` after the last moved entry must be inside the range (end the range after it)`);
  }
  if (vText.slice(s.start, s.end).includes('@a4-')) problems.push(`section ${s.id}: contains an @a4- marker`);
  for (const m of moved) {
    walk(m, (n, inFn) => {
      if (n.type === 'Super') problems.push(`${where(n.start)}: \`super\` in a moved member (its home object would change) -- keep that member in the entry`);
      if (n.type === 'PrivateIdentifier') problems.push(`${where(n.start)}: #private name \`#${n.name}\` in a moved member (only valid inside the class body) -- keep that member in the entry`);
      if (n.type === 'Identifier' && n.name === CLASS_NAME) problems.push(`${where(n.start)}: uses \`${CLASS_NAME}\`, the generated class name`);
      if (kind !== 'class' && n.type === 'ThisExpression' && !inFn) problems.push(`${where(n.start)}: \`this\` outside a function in a moved entry (it would be the section factory's) -- keep it in the entry`);
    });
  }
  const indent = /^[ \t]*/.exec(vText.slice(vText.lastIndexOf('\n', first.start - 1) + 1, first.start))[0];
  const info = { kind, name, top: ti, indent, moved, expect: null };
  if (kind === 'class') classChecks({ s, items, moved, where, problems, info, others });
  else literalChecks({ s, kind, items, moved, where, problems, info });
  return { problems, info };
}

function classChecks({ items, moved, where, problems, info, others }) {
  const slot = (m) => `${m.static ? 'static ' : ''}${keyName(m.key)}`;
  for (const m of moved) {
    if (m.type === 'PropertyDefinition') { problems.push(`${where(m.start)}: class field \`${keyName(m.key) || '[computed]'}\` (fields are initialized per instance / with the class) -- keep fields in the entry`); continue; }
    if (m.type === 'StaticBlock') { problems.push(`${where(m.start)}: static block -- keep it in the entry`); continue; }
    if (m.type !== 'MethodDefinition') { problems.push(`${where(m.start)}: unsupported class element ${m.type}`); continue; }
    if (m.kind === 'constructor') { problems.push(`${where(m.start)}: the constructor stays in the entry`); continue; }
    if (m.computed) { problems.push(`${where(m.start)}: computed method key -- keep it in the entry`); continue; }
    if (m.key.type === 'PrivateIdentifier') { problems.push(`${where(m.start)}: #private method -- keep it in the entry`); continue; }
    const k = keyName(m.key);
    if (INTEGER_KEY.test(k)) problems.push(`${where(m.start)}: integer-like method key \`${k}\` (own-key order would change)`);
    if (m.static && ['name', 'length', 'prototype'].includes(k)) problems.push(`${where(m.start)}: static \`${k}\` shadows a built-in constructor property`);
  }
  const movedSet = new Set(moved);
  const inside = new Set(moved.filter(m => m.type === 'MethodDefinition' && !m.computed).map(slot));
  const firstIdx = items.indexOf(moved[0]);
  const lastIdx = items.indexOf(moved[moved.length - 1]);
  const seen = new Set();
  const after = { proto: [], static: [] };
  items.forEach((m, i) => {
    if (movedSet.has(m)) return;
    if (i < firstIdx && m.static && (m.type === 'PropertyDefinition' || m.type === 'StaticBlock')) problems.push(`${where(m.start)}: static ${m.type === 'StaticBlock' ? 'block' : 'field'} before the moved run (it would run before the moved members are attached) -- start the range before it or keep the run after the class's statics`);
    if (i > lastIdx && (m.type === 'StaticBlock' || (m.type === 'PropertyDefinition' && m.static && m.value && m.value.type !== 'Literal'))) problems.push(`${where(m.start)}: static ${m.type === 'StaticBlock' ? 'block' : 'field'} after the moved run (it runs during the class definition, before the entry links the class name and later bindings, so a call into a moved method can hit an unlinked mirror) -- keep the run after the class's statics or move the statics too`);
    if (m.type !== 'MethodDefinition' || m.kind === 'constructor') return;
    if (m.computed || m.key.type === 'PrivateIdentifier') {
      if (i > lastIdx && m.computed) problems.push(`${where(m.start)}: computed method after the moved run (own-key order cannot be restored) -- end the range after it`);
      return;
    }
    const sl = slot(m);
    if (inside.has(sl)) problems.push(`${where(m.start)}: \`${sl}\` is defined both inside and outside the moved run -- move both or neither`);
    if (seen.has(sl)) return;
    seen.add(sl);
    // members another member section of this class moves are attached by its own (later)
    // static block, which re-appends what follows IT: list only members the entry keeps
    const elsewhere = others.some(o => m.start >= o.start && m.end <= o.end);
    if (i > lastIdx && !elsewhere) (m.static ? after.static : after.proto).push(keyName(m.key));
  });
  const proto = []; const statics = [];
  for (const m of moved) {
    if (m.type !== 'MethodDefinition' || m.computed || m.kind === 'constructor') continue;
    const list = m.static ? statics : proto;
    const k = keyName(m.key);
    if (!list.includes(k)) list.push(k);
  }
  info.expect = { proto, static: statics, after };
  info.count = moved.length;
}

function literalChecks({ kind, items, moved, where, problems, info }) {
  if (kind === 'array') {
    for (const e of moved) if (e.type === 'SpreadElement') problems.push(`${where(e.start)}: spread element in the moved run -- keep it in the entry`);
    info.expect = { length: moved.length };
    info.count = moved.length;
    return;
  }
  const movedSet = new Set(moved);
  const keys = [];
  for (const p of moved) {
    if (p.type === 'SpreadElement') { problems.push(`${where(p.start)}: spread \`...\` in the moved run -- keep spreads in the entry`); continue; }
    if (p.kind === 'get' || p.kind === 'set') { problems.push(`${where(p.start)}: ${p.kind}ter \`${keyName(p.key)}\` (a spread would invoke it) -- keep accessors in the entry`); continue; }
    if (p.computed) { problems.push(`${where(p.start)}: computed key -- keep it in the entry`); continue; }
    const k = keyName(p.key);
    if (k === '__proto__') { problems.push(`${where(p.start)}: \`__proto__\` key -- keep it in the entry`); continue; }
    if (INTEGER_KEY.test(k)) { problems.push(`${where(p.start)}: integer-like key \`${k}\` (own-key order differs from source order)`); continue; }
    if (!keys.includes(k)) keys.push(k);
  }
  const outside = new Set();
  for (const p of items) {
    if (movedSet.has(p) || p.type !== 'Property' || p.computed) continue;
    outside.add(keyName(p.key));
  }
  for (const p of moved) {
    if (p.type === 'Property' && !p.computed && outside.has(keyName(p.key))) problems.push(`${where(p.start)}: duplicate key \`${keyName(p.key)}\` (also defined outside the moved run) -- move both or neither`);
  }
  info.expect = { keys };
  info.count = moved.length;
}

function wrapNames(names, indent) {
  const lines = [];
  let cur = '';
  for (const n of names.map(x => `'${x.replace(/[\\']/g, '\\$&')}',`)) {
    if (cur && cur.length + n.length + 1 > 108) { lines.push(cur); cur = ''; }
    cur = cur ? `${cur} ${n}` : n;
  }
  if (cur) lines.push(cur);
  return lines.map(l => indent + l);
}

function listLiteral(names, indent) {
  const inline = `[${names.map(n => `'${n.replace(/[\\']/g, '\\$&')}'`).join(', ')}]`;
  if (inline.length <= 90) return inline;
  return ['[', ...wrapNames(names, `${indent}  `), `${indent}]`].join('\n');
}

// Lines of a member section around its verbatim body: [head lines before PRELUDE_END, tail lines
// after EPILOGUE_BEGIN].
function memberWrap(info) {
  const e = info.expect;
  if (info.kind === 'class') {
    return {
      head: `${NS}.$members(() => class ${CLASS_NAME} {`,
      tail: [`}, {`, `  proto: ${listLiteral(e.proto, '  ')},`, `  static: ${listLiteral(e.static, '  ')},`,
        `  after: { proto: ${listLiteral(e.after.proto, '  ')}, static: ${listLiteral(e.after.static, '  ')} },`, '});'],
    };
  }
  if (info.kind === 'array') return { head: `${NS}.$members(() => [`, tail: [`], { length: ${e.length} });`] };
  return { head: `${NS}.$members(() => ({`, tail: [`}), {`, `  keys: ${listLiteral(e.keys, '  ')},`, '});'] };
}

function markerLine(info, id) {
  return info.kind === 'class'
    ? `${info.indent}static { ${NS}.$attach(this, '${id}'); } // @a4-members ${id}`
    : `${info.indent}...${NS}.$members('${id}'), // @a4-members ${id}`;
}

module.exports = { locateMembers, memberWrap, markerLine, CLASS_NAME, isMemberMode: (m) => m === 'class' || m === 'object' };
