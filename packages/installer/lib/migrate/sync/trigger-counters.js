'use strict';

// Is a trigger write an ADDITIVE COUNTER?
//
// A non-FTS trigger that fires on a table the run REWRITES is, by design, a whole-table
// CLOSURE (`closure.js` `trigger_rewrite:<name>`): the trigger table and every table it writes travel
// WHOLE, because `WHEN`/`OF` are not parsed and a cross-row effect cannot be reproduced from a partial
// delta. That is conservative and, on a large database, ruinous: `conversation_text_v2_au` is
// `AFTER UPDATE OF text ON conversation_text_items_v2 WHEN old.text IS NOT new.text`, whose body does
// three row-local things -- two FTS5 writes keyed by `new.item_id`/`old.item_id` and
//
//     UPDATE conversation_storage_metrics_v2 SET value=value+1 WHERE metric='fts_update'
//
// -- so the whole ~2M-row table (and its FK children, and its FTS index) moves on every pass.
//
// THE DECOMPOSITION (what this module decides, statement by statement):
//   * an FTS write (a virtual table or one of its shadow tables) is keyed by the fired row's rowid: the
//     apply maintains the index for the CHANGED rows only (`db-delta.js`), never whole;
//   * `UPDATE <t> SET <col> = <col> + <int> [WHERE <pred>]` with no `new.`/`old.` anywhere is an
//     ADDITIVE COUNTER: the full render's total effect is the sum over the rows that fired, so a delta
//     can reproduce it as `T_prev.<col> + (D.<col> - D_old.<col>)` (`db-delta.js`);
//   * ANYTHING ELSE stays what it is today: the whole-table closure (conservative, unchanged).
//
// The parse is STRICT on purpose: one assignment, one bare integer addend, the same column on both
// sides, and no `new.`/`old.` reference in the statement (the SET expression or the WHERE). A statement
// this module cannot read is NOT a counter, so an over-broad match can only cost a closure, never
// correctness. Nothing here reads data: a trigger DDL is schema, and no cell value is ever returned.

// A SQL name token: a bare word, or a `"..."` / `'...'` / `` `...` `` / `[...]` quoted one. The quoted
// forms have no NESTED parentheses and their inner text is not scanned for keywords, so a `;` or a
// keyword inside a literal never splits or classifies a statement.
const IDENT = '(?:[A-Za-z_][A-Za-z0-9_$]*'
  + '|"(?:[^"]|"")*"'
  + "|'(?:[^']|'')*'"
  + '|`[^`]*`'
  + '|\\[[^\\]]*\\])';
// One capturing group, so a caller can read the name at a known index.
const NAME = `(${IDENT})`;
const QUALIFIED = `${NAME}(?:\\s*\\.\\s*${NAME})?`;

// `UPDATE [OR <verb>] <table> SET <col> = <col> + <int literal> [WHERE <pred>]`.
// Groups: 1 table, 2 schema, 3 lhs column, 4 lhs qualifier, 5 rhs column, 6 rhs qualifier, 7 literal.
const RE_ADD_COUNTER = new RegExp(
  `^UPDATE\\s+(?:OR\\s+[A-Za-z_][A-Za-z0-9_]*\\s+)?${QUALIFIED}\\s+SET\\s+`
  + `${QUALIFIED}\\s*=\\s*${QUALIFIED}\\s*\\+\\s*(\\d+)\\s*(?:WHERE\\s+[\\s\\S]+)?$`,
  'i',
);
// `UPDATE [OR <verb>] <table> ...` -- any UPDATE, for the write inventory.
const RE_UPDATE = new RegExp(`^UPDATE\\s+(?:OR\\s+[A-Za-z_][A-Za-z0-9_]*\\s+)?${QUALIFIED}`, 'i');
const RE_INSERT = new RegExp(`^INSERT\\s+(?:OR\\s+[A-Za-z_][A-Za-z0-9_]*\\s+)?INTO\\s+${QUALIFIED}`, 'i');
const RE_DELETE = new RegExp(`^DELETE\\s+FROM\\s+${QUALIFIED}`, 'i');
// Any `new.` / `old.` row reference (the statement-level test for "row-dependent").
const RE_ROW_REF = /\b(?:new|old)\s*\./i;

/** Strip the quotes off one name token (`"x"`, `'x'`, `` `x` ``, `[x]`, or bare `x`). */
function unquote(token) {
  if (token === undefined || token === null) return null;
  const text = String(token).trim();
  if (!text) return null;
  const first = text[0];
  if (first === '"' || first === "'" || first === '`') {
    const inner = text.length >= 2 && text[text.length - 1] === first ? text.slice(1, -1) : text.slice(1);
    return inner.split(first + first).join(first);
  }
  if (first === '[') {
    const inner = text.length >= 2 && text[text.length - 1] === ']' ? text.slice(1, -1) : text.slice(1);
    return inner;
  }
  return text;
}

/** `schema.table` -> `table` (the last part); the qualifier is checked separately where it matters. */
function lastPart(qualifier, name) {
  return unquote(qualifier !== undefined && qualifier !== null ? qualifier : name);
}

/**
 * Split SQL text into statements at top-level `;`. A `;` inside a string/blob literal, a quoted
 * identifier or a comment never splits. The trigger's own `BEGIN`/`END` wrapper is stripped first.
 */
function statements(sql) {
  const text = String(sql || '');
  let body = text;
  const begin = /\bBEGIN\b/i.exec(text);
  if (begin) {
    body = text.slice(begin.index + begin[0].length);
    // The wrapper's closing END is the LAST END in the body (`CASE ... END` inside a statement sits
    // before it, so it never matches a `$`-anchored search unless it IS the last token).
    const end = /\bEND\s*;?\s*$/i.exec(body);
    if (end) body = body.slice(0, end.index);
  }
  const out = [];
  let start = 0;
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < body.length) {
        if (body[i] === quote) {
          if (body[i + 1] === quote) { i += 2; continue; }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '[') {
      const close = body.indexOf(']', i + 1);
      i = close === -1 ? body.length : close + 1;
      continue;
    }
    if (ch === '-' && body[i + 1] === '-') {
      const nl = body.indexOf('\n', i);
      i = nl === -1 ? body.length : nl + 1;
      continue;
    }
    if (ch === '/' && body[i + 1] === '*') {
      const close = body.indexOf('*/', i + 2);
      i = close === -1 ? body.length : close + 2;
      continue;
    }
    if (ch === ';') { out.push(body.slice(start, i)); start = i + 1; i += 1; continue; }
    i += 1;
  }
  out.push(body.slice(start));
  return out.map((s) => s.trim()).filter((s) => s.length > 0);
}

/**
 * Classify ONE statement: `{ kind, table, additive, column }`. `table` is the written table (null for a
 * statement that writes none); `additive` is true only for the strict counter UPDATE form.
 */
function classify(statement) {
  const text = String(statement || '').replace(/^\s+/, '');
  let m = RE_ADD_COUNTER.exec(text);
  if (m) {
    const lhs = lastPart(m[4], m[3]);
    const rhs = lastPart(m[6], m[5]);
    // The same column on both sides AND the same qualifier (or none on either side): `SET t.v = v + 1`
    // is a different statement and is not classified here.
    const lhsQ = m[4] === undefined ? null : unquote(m[4]);
    const rhsQ = m[6] === undefined ? null : unquote(m[6]);
    if (lhs !== null && rhs !== null && lhs === rhs && lhsQ === rhsQ && !RE_ROW_REF.test(text)) {
      return { kind: 'update', table: lastPart(m[2], m[1]), column: lhs, additive: true };
    }
  }
  m = RE_UPDATE.exec(text);
  if (m) return { kind: 'update', table: lastPart(m[2], m[1]), column: null, additive: false };
  m = RE_INSERT.exec(text);
  if (m) return { kind: 'insert', table: lastPart(m[2], m[1]), column: null, additive: false };
  m = RE_DELETE.exec(text);
  if (m) return { kind: 'delete', table: lastPart(m[2], m[1]), column: null, additive: false };
  return { kind: 'other', table: null, column: null, additive: false };
}

/** Every write statement of a trigger DDL, in order. */
function writes(sql) {
  return statements(sql).map(classify).filter((s) => s.table);
}

/**
 * The ADDITIVE-COUNTER writes of one trigger, or null when the trigger is not a pure counter writer.
 *
 * `null` means "keep today's whole-table closure": either the trigger writes nothing but FTS (no
 * non-FTS effect at all), or at least one non-FTS write is not the strict counter form, or a write
 * names a table this database does not carry (a name this module cannot resolve is never guessed at).
 *
 * @param {string} sql the trigger DDL
 * @param {Set<string>} ftsAll every FTS5 virtual table and its shadow tables (their writes are the
 *   index's, maintained per row by the apply, and are not counted here)
 * @param {Set<string>} present every table name this database carries
 * @returns {Array<{table: string, column: string}>|null}
 */
function additiveCounters(sql, ftsAll = new Set(), present = null) {
  const text = String(sql || '');
  // Require the `BEGIN` wrapper a trigger DDL always has: without it the input is not a trigger this
  // module can reason about, and `reducedSql` (which needs the header) would refuse it anyway. Fail
  // closed so the two calls never disagree.
  if (!/\bBEGIN\b/i.test(text)) return null;
  const all = writes(text).filter((s) => !ftsAll.has(s.table));
  if (!all.length) return null;
  if (!all.every((s) => s.additive)) return null;
  if (present && !all.every((s) => present.has(s.table))) return null;
  return all.map((s) => ({ table: s.table, column: s.column }));
}

/**
 * The same trigger, REDUCED to its additive-counter statements: the header (`CREATE TRIGGER ... BEGIN`,
 * the `WHEN` clause included) kept VERBATIM and every FTS write dropped. `db-delta.js` creates this in
 * the delta databases D / D_old AFTER the fill, so the run's own rewrite of the delta fires the counter
 * exactly as the full render's rewrite fires the original.
 *
 * Returns null exactly when `additiveCounters` returns null (the same arguments): the body has no
 * counter statement, or at least one non-FTS write is not the strict counter form, or the DDL has no
 * `BEGIN` wrapper. The caller can therefore use `additiveCounters` to DECIDE and this to REBUILD.
 *
 * @param {string} sql the trigger DDL
 * @param {Set<string>} ftsAll every FTS5 virtual table and its shadow tables
 * @param {Set<string>|null} present every table name this database carries (the same argument
 *   `additiveCounters` was given)
 * @returns {string|null}
 */
function reducedSql(sql, ftsAll = new Set(), present = null) {
  const text = String(sql || '');
  const begin = /\bBEGIN\b/i.exec(text);
  if (!begin) return null;
  // One rule, two shapes: refuse exactly what `additiveCounters` refuses (this also rejects a mixed
  // trigger whose SUBSET happens to be additive, so the two calls can never disagree).
  if (!additiveCounters(text, ftsAll, present)) return null;
  const header = text.slice(0, begin.index + begin[0].length);
  const kept = statements(text)
    .map((statement) => ({ statement, info: classify(statement) }))
    .filter((item) => item.info.table && item.info.additive && !ftsAll.has(item.info.table))
    .map((item) => item.statement);
  if (!kept.length) return null;
  return `${header}\n  ${kept.join(';\n  ')};\nEND`;
}

module.exports = { statements, classify, writes, additiveCounters, reducedSql, unquote };
