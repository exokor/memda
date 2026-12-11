'use strict';

// Turn an analyze() Model into a deterministic Plan that
// cuts the file into function-only parts plus ordered init files, each ≤ target lines, minimising the number
// of function-reference edges whose endpoints land in different parts.
//
// plan(model, { entry, target = 1000, cap = 1500, layoutDir, sourceSha256 }) -> Plan

const RESERVED_WORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'implements', 'import',
  'in', 'instanceof', 'interface', 'let', 'new', 'null', 'package', 'private', 'protected', 'public',
  'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while',
  'with', 'yield', 'arguments', 'eval',
]);

// The ONE generated state namespace
// every cjs and node-test-shared member dereferences (tools/split-file/rewrite-ops.js:34,50 `stateRef: 'S.'`).
const STATE_NAMESPACE = 'S';

function countAtLeast(sortedAscending, value) {
  let lo = 0;
  let hi = sortedAscending.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedAscending[mid] < value) lo = mid + 1; else hi = mid;
  }
  return sortedAscending.length - lo;
}

// Dynamic programming over cut positions. A cut may fall only between top-level statements.
// cost(i, j) = number of reference edges whose earlier endpoint lies in [i, j) and whose later endpoint lies
// outside it — exactly once per crossing edge, so the sum over slices is the crossing count.
const HEADER_RESERVE = 50;

function sliceStatements(fnLines, edgePairs, statementCount, target, notes) {
  const laterTo = [];
  const earlierFrom = [];
  for (let i = 0; i < statementCount; i += 1) { laterTo.push([]); earlierFrom.push([]); }
  for (const [earlier, later] of edgePairs) {
    laterTo[later].push(earlier);
    earlierFrom[earlier].push(later);
  }
  for (const list of laterTo) list.sort((a, b) => a - b);

  const fnPrefix = new Array(statementCount + 1).fill(0);
  for (let i = 0; i < statementCount; i += 1) fnPrefix[i + 1] = fnPrefix[i] + fnLines[i];

  const best = new Array(statementCount + 1).fill(Infinity);
  const previous = new Array(statementCount + 1).fill(-1);
  best[0] = 0;

  for (let i = 0; i < statementCount; i += 1) {
    if (best[i] === Infinity) continue;
    let active = earlierFrom[i].length; // edges (i, b) leaving the window to the right
    let inbound = laterTo[i].length;    // edges (a, i) entering the first window from the left (all have a < i)
    let j = i + 1;
    for (;;) {
      const lines = fnPrefix[j] - fnPrefix[i];
      if (lines > target && j > i + 1) break;
      if (lines > target) notes.push(`statement ${i} alone holds ${lines} lines, more than the part budget ${target}`);
      const cost = active + inbound;
      if (best[i] + cost < best[j]) { best[j] = best[i] + cost; previous[j] = i; } // strict: ties keep the earlier cut
      if (j >= statementCount) break;
      const leaving = countAtLeast(laterTo[j], i);
      active = active - leaving + earlierFrom[j].length;
      inbound += laterTo[j].length - leaving;
      j += 1;
    }
  }

  const cuts = [];
  let position = statementCount;
  while (position > 0 && previous[position] !== -1) { cuts.unshift(position); position = previous[position]; }
  return cuts;
}

function leadingPrefix(name) {
  const base = name.replace(/^_+/, '');
  let capitals = 0;
  for (let i = 0; i < base.length; i += 1) {
    const code = base.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      capitals += 1;
      if (capitals === 2) return base.slice(0, i);
    }
  }
  return base;
}

function kebabCase(value) {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

function camelCase(value) {
  const parts = value.split('-').filter((part) => part.length > 0);
  if (parts.length === 0) return '';
  return parts[0] + parts.slice(1).map((part) => part[0].toUpperCase() + part.slice(1)).join('');
}

function slugFor(names) {
  const counts = new Map();
  for (const name of names) {
    const prefix = leadingPrefix(name);
    counts.set(prefix, (counts.get(prefix) || 0) + 1);
  }
  let winner = null;
  let winnerCount = 0;
  for (const [prefix, count] of counts) {
    if (count > winnerCount) { winner = prefix; winnerCount = count; } // insertion order: first wins a tie
  }
  const kebab = kebabCase(winner || '');
  return kebab.length > 0 ? kebab : 'part';
}

function uniqueSlug(base, taken) {
  if (!taken.has(base)) { taken.add(base); return base; }
  let suffix = 2;
  for (;;) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) { taken.add(candidate); return candidate; }
    suffix += 1;
  }
}

function lineCountOfRanges(ranges) {
  let total = 0;
  for (const [start, end] of ranges) total += end - start + 1;
  return total;
}

function plan(model, options) {
  if (model.kind === 'browser-iife' && options.version !== 1) return planBrowser(model, options);
  const entry = options.entry;
  const target = options.target === undefined ? 1000 : options.target;
  // Emit adds a per-file header (state require, one alias require per referenced peer part, duplicated pure
  // consts, directives) and an exports footer; the function-line budget reserves room for them so an emitted
  // part stays <= target (measured up to 27 header+footer lines on server.js): 50 lines, or a tenth of
  // a small target so fixture-sized targets keep more than one function per part.
  const fnBudget = Math.max(1, target - Math.min(HEADER_RESERVE, Math.floor(target / 10)));
  const cap = options.cap === undefined ? 1500 : options.cap;
  const layoutDir = options.layoutDir;
  const sourceSha256 = options.sourceSha256;
  const statements = model.statements;
  const notes = [];

  const statementIndexByName = new Map();
  for (const binding of model.bindings.values()) {
    if (binding.kind === 'function') statementIndexByName.set(binding.name, binding.stmtIndex);
  }

  const fnLines = statements.map((statement) => (statement.kind === 'fn' ? statement.lines : 0));
  const edgePairs = [];
  for (const [from, to] of model.edges) {
    const earlier = statementIndexByName.get(from);
    const later = statementIndexByName.get(to);
    if (earlier === undefined || later === undefined) continue; // init-statement edges never cross a part boundary
    if (earlier === later) continue;
    edgePairs.push(earlier < later ? [earlier, later] : [later, earlier]);
  }

  const cuts = sliceStatements(fnLines, edgePairs, statements.length, fnBudget, notes);

  const parts = [];
  const takenSlugs = new Set();
  const bindingNames = new Set(model.bindings.keys());
  // An alias also stays off every LOCALLY bound name: `<alias>.fn` emitted inside a scope that binds
  // `<alias>` resolves against that local (the server.js split's restore loop binds `restoreTask`, the
  // restore-task part's alias, and called `restoreTask._createDeferredRestoreSession` on a task row).
  const localNames = new Set(model.statements.flatMap((statement) => statement.localNames || []));
  const takenAliases = new Set();
  const aliasTaken = (name) => RESERVED_WORDS.has(name) || bindingNames.has(name) || localNames.has(name) || takenAliases.has(name);
  // Admission rule: a statement's own nested `S` wins lexical resolution over the `S.<name>` the emitter writes
  // (ECMA GetIdentifierReference), so the generated member reads the capture instead of the state object. A
  // callback that binds `const S = require(…/server/state)` and reads `S.test.after` therefore throws
  // `Cannot read properties of undefined (reading 'after')`, while the unsplit original passes. `S` is FIXED for
  // these two kinds (html-inline rewrites no identifier; the browser kinds carry their own container), so both
  // refuse conservatively: any nested local `S` refuses, and a noncolliding plan keeps byte-identical output.
  // No rename, no flag — every emitted member and its proof already assume this name.
  if (model.kind === 'cjs' || model.kind === 'node-test-shared') {
    for (const statement of statements) {
      if (!(statement.localNames || []).includes(STATE_NAMESPACE)) continue;
      if (model.refusals.some((refusal) => refusal.code === 'state-namespace-shadowed' && refusal.line === statement.line)) continue;
      model.refusals.push({
        code: 'state-namespace-shadowed',
        line: statement.line,
        detail: `statement ${statement.index} binds a local "${STATE_NAMESPACE}" that would capture the emitted state namespace (split it by hand)`,
      });
    }
  }
  const boundaries = [0].concat(cuts);
  for (let slice = 0; slice < boundaries.length; slice += 1) {
    const from = boundaries[slice];
    const to = slice + 1 < boundaries.length ? boundaries[slice + 1] : statements.length;
    const members = statements.slice(from, to).filter((statement) => statement.kind === 'fn');
    if (members.length === 0) continue; // a slice of evaluated statements only contributes init files
    const names = members.map((statement) => statement.name);
    const slug = uniqueSlug(slugFor(names), takenSlugs);
    const camel = camelCase(slug);
    let alias = aliasTaken(camel) ? `p${camel}` : camel;
    for (let suffix = 2; aliasTaken(alias); suffix += 1) alias = `p${camel}${suffix}`;
    takenAliases.add(alias);
    parts.push({
      id: `${String(parts.length + 1).padStart(2, '0')}-${slug}`,
      alias,
      names,
      ranges: members.map((statement) => [statement.line, statement.endLine]),
    });
  }

  const initGroups = [];
  let currentGroup = [];
  let currentLines = 0;
  for (const statement of statements) {
    if (statement.kind !== 'eval') continue;
    if (currentGroup.length > 0 && currentLines + statement.lines > target) {
      initGroups.push(currentGroup);
      currentGroup = [];
      currentLines = 0;
    }
    currentGroup.push(statement);
    currentLines += statement.lines;
    if (currentLines > target) notes.push(`init statement ${statement.index} alone holds ${statement.lines} lines, more than target ${target}`);
  }
  if (currentGroup.length > 0) initGroups.push(currentGroup);
  const init = initGroups.map((group, index) => ({
    id: String(index + 1).padStart(2, '0'),
    ranges: group.map((statement) => [statement.line, statement.endLine]),
  }));

  const mutable = [];
  const bound = [];
  const pure = [];
  // The DECLARATION kind of every state name, straight from the analyzer Model
  // (no second parse, no guessing). tools/logical-source.js's normalized view uses it to turn an
  // emitted init statement `S.<name> = …` back into the `const`/`let`/`var` declaration the pin
  // was written against. A name declared twice keeps its first declaration (Model.bindings).
  const kinds = {};
  for (const statement of statements) {
    for (const name of statement.declares) {
      const binding = model.bindings.get(name);
      if (!binding || binding.kind === 'function') continue;
      kinds[name] = binding.kind;
      if (binding.kind === 'let' || binding.kind === 'var') mutable.push(name);
      else if (binding.kind === 'const' && binding.pure) pure.push(name);
      else bound.push(name);
    }
  }

  return {
    version: 1,
    entry,
    kind: 'cjs',
    sourceSha256,
    cap,
    target,
    layout: { dir: layoutDir, state: 'state.js', parts: 'parts', init: 'init' },
    parts,
    init,
    state: { mutable, bound, pure, kinds },
    refusals: model.refusals,
    ledgers: { relocate: [], retarget: [], regenerate: [], manual: [] },
    notes,
  };
}

// Browser packing measures the actual generated wrapper at every supported cut. Authored functions
// remain atomic; a source function's own ceiling never becomes a wrapper allowance.
function planBrowser(model, options) {
  const { DEFAULT_LIMIT, measureSource } = require('../function-size-measure');
  const { buildBrowserCode } = require('./browser-provenance');
  const { countLines, splitRefusal } = require('./rewrite-ops');
  const planned = plan(model, { ...options, version: 1 });
  const entry = options.entry;
  planned.version = 2;
  planned.kind = 'browser-iife';
  planned.cap = options.cap === undefined ? 1200 : options.cap;
  if (planned.cap > 1200) throw splitRefusal('BR-FUNCTION', 'browser-v2 physical cap cannot exceed 1200');
  planned.entryRole = model.dualMode ? 'commonjs-loader' : 'browser-identity';
  planned.functionOwnLimit = DEFAULT_LIMIT;
  planned.sourceMode = options.sourceMode || 0o644;
  planned.layout = { dir: options.layoutDir || entry.replace(/\.[^.]*$/, ''), state: 'core.js',
    parts: 'parts', init: 'init', name: options.name || model.name };
  planned.containers = [];
  planned.companions = [];
  const pack = (statements, kind) => {
    const groups = [];
    let current = [];
    const groupFor = (members, index) => ({ id: String(index + 1).padStart(2, '0') + (kind === 'part' ? '-functions' : ''),
      ...(kind === 'part' ? { alias: `browserPart${index + 1}`, names: members.map(s => s.name) } : {}),
      ranges: members.map(s => [s.line, s.endLine]), statementIds: members.map(s => s.index) });
    const fits = members => {
      // Keep all other statements assigned while measuring this candidate, without changing evaluation order.
      const candidate = groupFor(members, groups.length);
      const all = [candidate];
      const rest = model.statements.filter(s => kind === 'part' ? s.kind === 'fn' && !members.includes(s) : s.kind !== 'fn' && !members.includes(s));
      if (rest.length) all.push(groupFor(rest, groups.length + 1));
      const trial = { ...planned, parts: kind === 'part' ? all : planned.parts,
        init: kind === 'init' ? all : [{ id: 'all', ranges: model.statements.filter(s => s.kind !== 'fn').map(s => [s.line, s.endLine]) }] };
      const built = buildBrowserCode({ source: model.originalSource, model, plan: trial });
      const file = `${planned.layout.dir}/${kind === 'part' ? 'parts' : 'init'}/${candidate.id}.js`;
      const text = built.files.get(file);
      const wrapper = measureSource(text)[0];
      return wrapper.own <= DEFAULT_LIMIT && countLines(text) <= Math.min(planned.target, planned.cap);
    };
    for (const statement of statements) {
      if (current.length && !fits([...current, statement])) { groups.push(groupFor(current, groups.length)); current = []; }
      current.push(statement);
      // Target is a packing preference. The hard cap and wrapper limit also apply to atomic statements.
      if (current.length === 1 && !fits(current)) {
        const before = planned.target; planned.target = planned.cap;
        const atomicFits = fits(current); planned.target = before;
        if (!atomicFits) throw splitRefusal('BR-FUNCTION', `statement ${statement.index} exceeds the physical or wrapper budget`);
      }
    }
    if (current.length) groups.push(groupFor(current, groups.length));
    return groups;
  };
  planned.parts = pack(model.statements.filter(s => s.kind === 'fn'), 'part');
  planned.init = pack(model.statements.filter(s => s.kind !== 'fn'), 'init');
  return planned;
}

// The CLI summary (and the acceptance evidence) needs counts the plan file itself does not carry.
function summarize(model, planned) {
  const statementIndexOf = new Map();
  for (const binding of model.bindings.values()) {
    if (binding.kind === 'function') statementIndexOf.set(binding.name, binding.stmtIndex);
  }
  const partOfStatement = new Map();
  planned.parts.forEach((part, index) => {
    for (const name of part.names) {
      const statementIndex = statementIndexOf.get(name);
      if (statementIndex !== undefined) partOfStatement.set(statementIndex, index);
    }
  });
  let crossRefs = 0;
  for (const [from, to] of model.edges) {
    const earlier = statementIndexOf.get(from);
    const later = statementIndexOf.get(to);
    if (earlier === undefined || later === undefined) continue;
    if (partOfStatement.get(earlier) !== partOfStatement.get(later)) crossRefs += 1;
  }
  return {
    parts: planned.parts.length,
    init: planned.init.length,
    crossRefs,
    maxPartLines: planned.parts.reduce((max, part) => Math.max(max, lineCountOfRanges(part.ranges)), 0),
    maxInitLines: planned.init.reduce((max, file) => Math.max(max, lineCountOfRanges(file.ranges)), 0),
  };
}

module.exports = { plan, planBrowser, summarize, leadingPrefix, kebabCase, camelCase, sliceStatements };
