'use strict';

// Static knowledge-delete lint.
//
// The brain opens with foreign_keys ON, so a `DELETE FROM knowledge` whose target
// id another row's superseded_by still names throws SQLITE_CONSTRAINT_FOREIGNKEY,
// so the delete crashes instead of leaving a dangling
// pointer. The four shipped deleters null the pointer first --
//   brain/memory-delete.js        UPDATE ... ; DELETE FROM knowledge WHERE id = ?
//   brain/knowledge-retention.js  UPDATE ... ; DELETE FROM knowledge WHERE id IN (...)
//   bin/brain-purge-legacy-ctm.js (SQLite path)  two UPDATEs then the DELETEs
//   bin/brain-purge-legacy-ctm.js (Postgres shadow)  UPDATE then DELETE per batch
//   conversation/prompt-purge.js  UPDATE ... ; DELETE FROM knowledge ...
// and this lint keeps it that way: a new deleter cannot land without its own
// `UPDATE knowledge SET superseded_by = NULL` in the same function body, BEFORE
// the delete. A fifth unpaired delete regresses the purge crash this check fixed.
//
// Method (tools/lib/lint-mask.js, byte offsets preserved in every view):
//   - stripComments(): comments become spaces, string/template text stays, so
//     SQL is matchable and prose in a comment is not.
//   - maskNonCode(): comments, strings, regex and template raw become spaces, so
//     a brace inside a SQL literal can never close a function body early.
//   - The DELETE/UPDATE patterns run over the comment-stripped source; the
//     enclosing-function and brace matching runs over the fully masked source.
// Every index maps back to a real source offset, so a violation is reported as
// file:line in the failure message.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode, stripComments } = require('../../../tools/lib/lint-mask');

const MEMDA_ROOT = path.resolve(__dirname, '..');
// `DELETE FROM knowledge` / `DELETE FROM ${s}.knowledge`; the trailing \b keeps
// knowledge_recall, knowledge_fts, knowledge_edges etc. out of the match.
const DELETE_FROM_KNOWLEDGE = 'DELETE FROM (?:\\$\\{[^}]+\\}\\.)?knowledge\\b';
// The pairing statement, in the same schema-qualified shape as the delete.
const NULLS_SUCCESSOR = 'UPDATE (?:\\$\\{[^}]+\\}\\.)?knowledge SET superseded_by = NULL\\b';

function collectMatches(text, patternSource) {
  const pattern = new RegExp(patternSource, 'gi');
  const hits = [];
  let match;
  while ((match = pattern.exec(text))) hits.push(match.index);
  return hits;
}

function* walkProductFiles(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || /^tests/.test(entry.name)) continue;
      if (entry.name.startsWith('.')) continue;
      yield* walkProductFiles(path.join(dir, entry.name));
    } else if (entry.isFile() && /\.js$/.test(entry.name)) {
      yield path.join(dir, entry.name);
    }
  }
}

// 1-based line number for a byte offset, from precomputed line starts.
function lineAt(starts, index) {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle] <= index) low = middle;
    else high = middle;
  }
  return low + 1;
}

function matchingBrace(masked, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < masked.length; index += 1) {
    if (masked[index] === '{') depth += 1;
    else if (masked[index] === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

// Body span [open+1, close) of the block starting at `open` in the masked source.
function blockSpan(masked, open) {
  const close = matchingBrace(masked, open);
  return close < 0 ? null : [open + 1, close];
}

function skipBalancedParens(masked, index) {
  if (masked[index] !== '(') return index;
  let depth = 0;
  for (; index < masked.length; index += 1) {
    if (masked[index] === '(') depth += 1;
    else if (masked[index] === ')') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

// Function body spans in the masked source: `function` keyword heads (covers
// async/generator/declarations/expressions) and block-bodied arrows. The span
// is the body between the braces, excluding them.
function findFunctionBodySpans(masked) {
  const spans = [];
  const fnHead = /\bfunction\b/g;
  let match;
  while ((match = fnHead.exec(masked))) {
    let index = match.index + match[0].length;
    index += /^\s*[*\s]*\s*/.exec(masked.slice(index))[0].length; // generator star, whitespace
    const word = /^[A-Za-z_$][\w$]*/.exec(masked.slice(index)); // optional name
    if (word) index += word[0].length;
    index += /^\s*/.exec(masked.slice(index))[0].length;
    index = skipBalancedParens(masked, index); // parameter list
    if (index < 0) continue;
    index += /^\s*/.exec(masked.slice(index))[0].length;
    if (masked[index] === '{') {
      const span = blockSpan(masked, index);
      if (span) spans.push(span);
    }
  }
  const arrowHead = /=>\s*\{/g;
  while ((match = arrowHead.exec(masked))) {
    const span = blockSpan(masked, match.index + match[0].length - 1);
    if (span) spans.push(span);
  }
  return spans;
}

// The innermost paren-free brace block containing `offset` -- the fallback scope
// for deletes that live in class methods, object-literal methods or top-level
// blocks rather than a function/arrow body.
function enclosingParenFreeBlock(masked, offset) {
  const stack = [];
  for (let index = 0; index < offset; index += 1) {
    const char = masked[index];
    if (char === '(' || char === '[') stack.push(char);
    else if (char === ')' || char === ']') {
      for (let back = stack.length - 1; back >= 0; back -= 1) {
        const open = stack[back];
        stack.length = back;
        if ((open === '(' && char === ')') || (open === '[' && char === ']')) break;
      }
    } else if (char === '{') {
      if (stack.length === 0) {
        const span = blockSpan(masked, index);
        if (span && span[1] > offset) return span;
      } else {
        stack.push(char);
      }
    } else if (char === '}') {
      for (let back = stack.length - 1; back >= 0; back -= 1) {
        if (stack[back] === '{') {
          stack.length = back;
          break;
        }
      }
    }
  }
  return null;
}

// The scope a delete is judged against: the innermost function body containing
// it, falling back to the innermost paren-free block (method/blocks), and
// finally null for a module-top-level delete.
function enclosingBody(masked, functionSpans, offset) {
  let best = null;
  for (const span of functionSpans) {
    if (span[0] <= offset && offset < span[1] && (!best || span[0] > best[0])) best = span;
  }
  return best || enclosingParenFreeBlock(masked, offset);
}

// Exported checker: scan one source string (a real file or a fixture) and return
// every `DELETE FROM knowledge` with no `UPDATE knowledge SET superseded_by =
// NULL` earlier in the same function body, as [{ file, line }].
function scanSource(source, file) {
  const violations = [];
  const stripped = stripComments(source);
  const masked = maskNonCode(source);
  const deletes = collectMatches(stripped, DELETE_FROM_KNOWLEDGE);
  if (!deletes.length) return violations;
  const nulls = collectMatches(stripped, NULLS_SUCCESSOR);
  const functionSpans = findFunctionBodySpans(masked);
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  for (const del of deletes) {
    const body = enclosingBody(masked, functionSpans, del);
    const paired = body !== null && nulls.some((at) => at >= body[0] && at < del);
    if (!paired) violations.push({ file, line: lineAt(starts, del) });
  }
  return violations;
}

// Exported so the fixture tests drive the exact checker the tree test uses.
function scanMemdaTree() {
  const violations = [];
  for (const file of walkProductFiles(MEMDA_ROOT)) {
    violations.push(...scanSource(fs.readFileSync(file, 'utf8'), path.relative(MEMDA_ROOT, file)));
  }
  return violations;
}

module.exports = { scanSource, scanMemdaTree };

test('the tree has no knowledge delete that fails to null successor pointers first', () => {
  const violations = scanMemdaTree();
  assert.deepEqual(violations, [], 'DELETE FROM knowledge without a preceding '
    + 'UPDATE knowledge SET superseded_by = NULL in the same function body:\n'
    + violations.map((v) => `  ${v.file}:${v.line}`).join('\n'));
});

test('a fixture source with an unpaired delete reports exactly one violation, named file:line', () => {
  const fixture = [
    "'use strict';",
    'function deleteKnowledgeRow(db, id) {',
    "  db.prepare('DELETE FROM knowledge WHERE id = ?').run(id);",
    '}',
    'function safeDeleteKnowledgeRow(db, id) {',
    "  db.prepare('UPDATE knowledge SET superseded_by = NULL WHERE superseded_by = ?').run(id);",
    "  db.prepare('DELETE FROM knowledge WHERE id = ?').run(id);",
    '}',
  ].join('\n');
  const violations = scanSource(fixture, 'fixture.js');
  assert.equal(violations.length, 1, `expected one violation, got ${JSON.stringify(violations)}`);
  assert.deepEqual(violations[0], { file: 'fixture.js', line: 3 });
});

test('a schema-qualified unpaired delete is a violation too', () => {
  const fixture = [
    'function schemaQualifiedDelete(db, s, id) {',
    '  const stmts = [',
    '    { text: `DELETE FROM ${s}.knowledge WHERE id = ANY($1::text[])`, values: [id] },',
    '  ];',
    '  return stmts;',
    '}',
  ].join('\n');
  const violations = scanSource(fixture, 'fixture.js');
  assert.equal(violations.length, 1, `expected one violation, got ${JSON.stringify(violations)}`);
  assert.equal(violations[0].line, 3);
});

test('the paired form passes: the UPDATE sits in the enclosing block, before the delete', () => {
  const fixture = [
    'function purge(ctx) {',
    '  const db = ctx.db;',
    '  try {',
    "    db.exec(\"UPDATE knowledge SET superseded_by = NULL WHERE rowid IN (SELECT rowid FROM kn_plan WHERE repair = 1)\");",
    '    for (const chunk of ctx.chunks) {',
    '      db.prepare(`DELETE FROM knowledge WHERE rowid IN (${chunk.map(() => "?").join(",")})`).run(...chunk);',
    '    }',
    '  } catch (err) { throw err; }',
    '}',
  ].join('\n');
  // The delete lives in a nested for-block while the nulling UPDATE is in the
  // enclosing try-block of the same function -- the real brain-purge shape.
  assert.deepEqual(scanSource(fixture, 'fixture.js'), []);
});

test('a delete named only in a comment never counts, and a brace inside SQL cannot close the body', () => {
  const fixture = [
    '// policy: never DELETE FROM knowledge without nulling superseded_by first',
    'function fine(db, id) {',
    "  db.prepare('UPDATE knowledge SET superseded_by = NULL WHERE superseded_by = ?').run(id);",
    "  db.prepare('DELETE FROM knowledge WHERE object = \\'}\\' AND id = ?').run(id);",
    '}',
  ].join('\n');
  assert.deepEqual(scanSource(fixture, 'fixture.js'), []);
});

test('knowledge_recall and knowledge_fts deletes do not match the knowledge table', () => {
  const fixture = [
    'function pruneRecall(db) {',
    '  db.prepare("DELETE FROM knowledge_recall WHERE id IN (SELECT id FROM knowledge_recall WHERE ts < datetime(\'now\', ?))").run(1);',
    "  db.prepare('DELETE FROM knowledge_fts WHERE id = ?').run(1);",
    "  db.prepare('DELETE FROM knowledge WHERE id = ?').run(1);",
    '}',
  ].join('\n');
  const violations = scanSource(fixture, 'fixture.js');
  assert.equal(violations.length, 1, `only the bare knowledge delete counts, got ${JSON.stringify(violations)}`);
  assert.equal(violations[0].line, 4);
});

test('the checker has teeth on the real prompt-purge.js: remove the nulling UPDATE and it flags the delete', () => {
  const file = path.join(MEMDA_ROOT, 'conversation', 'prompt-purge.js');
  const source = fs.readFileSync(file, 'utf8');
  assert.deepEqual(scanSource(source, 'conversation/prompt-purge.js'), [],
    'the shipped prompt-purge.js must pass as-is');
  const broken = source.replace(
    "db.prepare('UPDATE knowledge SET superseded_by = NULL WHERE superseded_by = ?').run(String(artifact.id));",
    '',
  );
  const violations = scanSource(broken, 'conversation/prompt-purge.js');
  assert.equal(violations.length, 1, `expected the stripped UPDATE to expose the delete, got ${JSON.stringify(violations)}`);
  assert.equal(violations[0].line, source.split('\n').findIndex((l) => l.includes('DELETE FROM knowledge WHERE CAST(id AS TEXT)=?')) + 1);
});
