'use strict';

// @test-inputs: ../public/js/model-search.js ../public/js/ ../public/m/

// The ONE model/route
// search module, unit tier.
//
// The failure this guards: every picker used to filter with a plain lowercase
// substring, so the queries a user actually types — "claude haiku", "haiku 4.5",
// "deepseek flash", "deepseek v4.1", "v41" — matched nothing. Here the module is exercised the way
// the pickers will call it: a fixture of real ids and display names, one fields array per row,
// filterGroups over groups.
//
// The browser file is loaded BOTH ways: require() (the Node path every consumer test uses) and
// vm.runInNewContext over the raw source (the <script src> path, which must publish
// window.CtmModelSearch and nothing else).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const S = require('../public/js/model-search.js');

const MODULE_PATH = path.join(__dirname, '..', 'public', 'js', 'model-search.js');

// The fixture: real display names, real registry ids, real provider/route strings.
const FIXTURE = [
  ['DeepSeek v4.1 Flash', 'deepseek-v4p1-flash', 'Portkey example-route'],
  ['DeepSeek v4 Flash', 'deepseek-v4-flash', 'Direct deepseek'],
  ['Claude Haiku 4.5', 'claude-haiku-4-5-20251001', 'anthropic'],
  ['Claude Opus 5.5', 'claude-opus-5-5', 'anthropic'],
  ['GPT 5.6 Terra', 'gpt-5.6-terra', 'openai'],
];

const NAME_OF = new Map(FIXTURE.map((f) => [f, f[0]]));

function fixtureGroups() {
  return [{ id: 'all', label: 'All models', rows: FIXTURE.slice(), note: 'keep me' }];
}

// Query -> the display names the fixture should yield, in order.
const TARGETS = [
  ['claude haiku', ['Claude Haiku 4.5']],
  ['haiku 4.5', ['Claude Haiku 4.5']],
  ['deepseek flash', ['DeepSeek v4.1 Flash', 'DeepSeek v4 Flash']],
  ['deepseek v4.1', ['DeepSeek v4.1 Flash']],
  ['v41', ['DeepSeek v4.1 Flash']],
  ['ds flash', ['DeepSeek v4.1 Flash', 'DeepSeek v4 Flash']],
  ['opus', ['Claude Opus 5.5']],
  ['flash deepseek', ['DeepSeek v4.1 Flash', 'DeepSeek v4 Flash']],
  ['portkey flash', ['DeepSeek v4.1 Flash']],
  ['gpt terra', ['GPT 5.6 Terra']],
];

function namesFor(query) {
  const groups = S.filterGroups(fixtureGroups(), query, (row) => row);
  return groups.flatMap((g) => g.rows.map((r) => NAME_OF.get(r) || r[0]));
}

test('the file is a classic script: window.CtmModelSearch in a browser realm, module.exports in Node', () => {
  assert.equal(typeof S.fold, 'function');
  assert.equal(typeof S.index, 'function');
  assert.equal(typeof S.match, 'function');
  assert.equal(typeof S.filterGroups, 'function');

  // The <script src> path: no `module` in the sandbox, so only the global is published.
  const sandbox = {};
  vm.runInNewContext(fs.readFileSync(MODULE_PATH, 'utf8'), sandbox, { filename: MODULE_PATH });
  assert.ok(sandbox.CtmModelSearch, 'script publishes window.CtmModelSearch');
  assert.equal(typeof sandbox.CtmModelSearch.filterGroups, 'function');
  assert.equal(sandbox.CtmModelSearch.SCORES.EXACT, 3);
});

test('exports the scoring constants', () => {
  assert.deepEqual(
    { ...S.SCORES },
    { EXACT: 3, VERSION: 3, PREFIX: 2, INITIALS: 1.5, INFIX: 1 },
  );
  assert.equal(S.SECONDARY_WEIGHT, 0.6);
});

test('fold: spellings, dot with the date-run exception, word breaks', () => {
  assert.equal(S.fold('v4p1'), 'v4.1');
  assert.equal(S.fold('V4P1'), 'v4.1');
  assert.equal(S.fold('4-5'), '4.5');
  assert.equal(S.fold('4_5'), '4.5');
  // exception: the second digit starts a 6+ digit run, so that run stays its own token.
  assert.equal(S.fold('gpt-4-20251001'), 'gpt 4 20251001');
  assert.equal(S.fold('4-500000'), '4 500000');
  // Everything outside [a-z0-9.] is one space; collapse; trim.
  assert.equal(S.fold('  DeepSeek_V4P1  Flash  '), 'deepseek v4.1 flash');
  assert.equal(S.fold('claude/opus:5.5'), 'claude opus 5.5');
  assert.equal(S.fold(''), '');
  assert.equal(S.fold('   '), '');
  assert.equal(S.fold(null), '');
});

test('fold keeps the date suffix of a real id and normalizes the version in the same string', () => {
  const folded = S.fold('claude-haiku-4-5-20251001');
  assert.ok(folded.includes('4.5'), folded);
  assert.ok(folded.includes('20251001'), folded);
  assert.equal(folded, 'claude haiku 4.5 20251001');
});

test('the 10 target queries find the expected rows, best first', () => {
  for (const [query, expected] of TARGETS) {
    assert.deepEqual(namesFor(query), expected, `query ${JSON.stringify(query)}`);
  }
});

test('every word must match — "haiku opus" yields no group', () => {
  assert.deepEqual(S.filterGroups(fixtureGroups(), 'haiku opus', (row) => row), []);
  assert.equal(S.match('haiku opus', S.index(FIXTURE[2])), null);
  // …and the positive control: each word alone still matches its own row.
  assert.equal(namesFor('haiku').length, 1);
  assert.equal(namesFor('opus').length, 1);
});

test('index: folded words carry [start, end) offsets into the ORIGINAL fields[0]', () => {
  const idx = S.index(FIXTURE[0]);
  assert.equal(idx.primary.initials, 'dsvf');
  assert.deepEqual(
    idx.primary.words.map((w) => [w.w, w.start, w.end]),
    [['deepseek', 0, 8], ['v4.1', 9, 13], ['flash', 14, 19]],
  );
  // fields[1..] are secondary: folded, and initials-bearing too.
  assert.equal(idx.secondary.length, 2);
  assert.equal(idx.secondary[0].folded, 'deepseek v4.1 flash');
  // Cached by array identity.
  assert.equal(S.index(FIXTURE[0]), idx);
});

test('match: blank query scores 1 with no ranges; a non-match is null; ranges point at fields[0]', () => {
  const idx = S.index(FIXTURE[0]);
  assert.deepEqual(S.match('', idx), { score: 1, ranges: [] });
  assert.deepEqual(S.match('   ', idx), { score: 1, ranges: [] });
  assert.equal(S.match('gemini', idx), null);

  const em = S.match('flash', idx);
  assert.equal(em.score, S.SCORES.EXACT);
  assert.deepEqual(em.ranges, [[14, 19]]);
  // The highlight offsets index the display name the user reads, not the folded string.
  assert.equal('DeepSeek v4.1 Flash'.slice(14, 19), 'Flash');

  // A hit that only landed in a secondary field (the provider here) highlights nothing.
  const secondaryOnly = S.match('portkey', idx);
  assert.equal(secondaryOnly.score, S.SCORES.EXACT * S.SECONDARY_WEIGHT);
  assert.deepEqual(secondaryOnly.ranges, []);

  // INITIALS needs 2+ chars ("d" is not an initials match on its own); INFIX needs 3+.
  assert.equal(S.match('ds', idx).score, S.SCORES.INITIALS);
  assert.equal(S.match('v4', idx).score, S.SCORES.PREFIX);
  assert.equal(S.match('eek', idx).score, S.SCORES.INFIX);
});

test('version spellings: "v4.1" == "4.1" == "v41" == "41" and never a different version', () => {
  const idx = S.index(FIXTURE[0]);
  for (const q of ['v4.1', '4.1', 'v41', '41']) {
    assert.equal(S.match(q, idx).score, S.SCORES.VERSION, q);
  }
  const v4 = S.index(FIXTURE[1]);   // "DeepSeek v4 Flash" / deepseek-v4-flash
  assert.equal(S.match('v4.1', v4), null);
  assert.equal(S.match('41', v4), null);
});

test('filterGroups: group order kept, empty groups dropped, other props preserved', () => {
  const groups = [
    { id: 'g1', label: 'First', rows: [FIXTURE[4]], extra: 1 },
    { id: 'g2', label: 'Second', rows: [FIXTURE[2], FIXTURE[3]] },
    { id: 'g3', label: 'Third', rows: [FIXTURE[0], FIXTURE[1]], extra: 'kept' },
  ];
  const out = S.filterGroups(groups, 'deepseek', (row) => row);
  assert.deepEqual(out.map((g) => g.id), ['g3']);
  assert.equal(out[0].label, 'Third');
  assert.equal(out[0].extra, 'kept');
  assert.notEqual(out[0], groups[2]);
  assert.deepEqual(out[0].rows.map((r) => r[0]), ['DeepSeek v4.1 Flash', 'DeepSeek v4 Flash']);
  // The input group is not mutated and the same row objects come back.
  assert.equal(groups[2].rows.length, 2);
  assert.equal(out[0].rows[0], FIXTURE[0]);

  // Score order beats source order: "v4" is EXACT on the v4 row but only a PREFIX of "v4.1".
  const out2 = S.filterGroups([{ id: 'g', rows: [FIXTURE[0], FIXTURE[1]] }], 'deepseek flash v4', (row) => row);
  assert.deepEqual(out2[0].rows.map((r) => r[0]), ['DeepSeek v4 Flash', 'DeepSeek v4.1 Flash']);
  // …and equal scores keep their source order (ties).
  const tie = S.filterGroups([{ id: 'g', rows: [FIXTURE[0], FIXTURE[1]] }], 'deepseek flash', (row) => row);
  assert.deepEqual(tie[0].rows.map((r) => r[0]), ['DeepSeek v4.1 Flash', 'DeepSeek v4 Flash']);
});

test('filterGroups: a blank query returns the SAME array, and no hits at all yields []', () => {
  const groups = fixtureGroups();
  assert.equal(S.filterGroups(groups, '', (row) => row), groups);
  assert.equal(S.filterGroups(groups, '   ', (row) => row), groups);
  assert.deepEqual(S.filterGroups(groups, 'zzz-nothing', (row) => row), []);
});

test('a 4,600-row walk matches every DeepSeek row and nothing else, stable across a warm index', () => {
  // Cycle the fixture with an index suffix, the way a real catalog repeats makers across routes.
  const ROWS = 4600;
  const rowFields = new Array(ROWS);
  for (let i = 0; i < ROWS; i++) {
    const f = FIXTURE[i % FIXTURE.length];
    rowFields[i] = [f[0] + ' #' + i, f[1] + '-' + i, f[2]];
  }
  const groups = [];
  const GROUPS = 5;
  const perGroup = ROWS / GROUPS;
  for (let g = 0; g < GROUPS; g++) {
    const rows = [];
    for (let i = 0; i < perGroup; i++) rows.push(g * perGroup + i);
    groups.push({ id: 'g' + g, label: 'Group ' + g, rows });
  }
  const fieldsOf = (i) => rowFields[i];

  // This is a speed budget; test-timing-lint forbids asserting on a measured duration, so this test
  // proves the walk is correct and stable instead: every DeepSeek row matches, nothing else does, and
  // a second walk (warm index) agrees.
  const first = S.filterGroups(groups, 'deepseek flash', fieldsOf);
  const second = S.filterGroups(groups, 'deepseek flash', fieldsOf);
  const count = (gs) => gs.reduce((n, g) => n + g.rows.length, 0);
  const expected = rowFields.filter(f => /^DeepSeek/.test(f[0])).length;
  assert.ok(expected > 0);
  assert.equal(count(first), expected);
  assert.deepEqual(second.map(g => g.rows), first.map(g => g.rows));
});

// ---------------------------------------------------------------------------
// The single-widget gate.
//
// One model picker, one model search, per tree. The gate scans the source of every
// .js/.html file under public/js and public/m (a split classic program is read as its
// physical part files — that is the point) and fails on:
//
//   (a) a file defining or calling one of the three capped-helper legacy names
//       (modelsCappedOptionsHtml, modelsBindCappedFilter, modelsIdentitySelectOptionsHtml);
//   (b) a <select> whose ATTRIBUTE text names `model` or `picker` — detected by an
//       attribute scan over acorn string/template literals, never a raw line grep, so a
//       mention inside a comment or a doc string does not turn the gate red;
//   (c) an inline substring search (.indexOf(q|query) / .includes(q|query)) in the files
//       that must delegate to CtmModelSearch instead — js/model-picker.js, m/model-sheet.js
//       and the Memda model-sheet renderer in m/app.js (the functions that read the
//       `modelPicker` state).
//
// The only survivors today are the classic-v3 split cohorts (deliberately
// deferred) and the module that still defines the helpers those parts call; each site has
// its own allow-list row below. The scanner is a pure function so it can be exercised on
// synthetic inputs, and the allow-list is checked for staleness: a fixed site forces its
// row out.
// ---------------------------------------------------------------------------

const acorn = require('acorn');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// The project directory is DERIVED from the tree (tools/lib-repo-layout.js projectDirs):
// every path the scanner
// reports and the allow-list keys on is relative to that directory, so no literal below
// spells the layout.
const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const CTM_DIR = path.join(REPO_ROOT, projectDirs(REPO_ROOT).ctm);
const PUBLIC_ROOTS = [path.join(CTM_DIR, 'public', 'js'), path.join(CTM_DIR, 'public', 'm')];

const CAPPED_HELPERS = new Set([
  'modelsCappedOptionsHtml',
  'modelsBindCappedFilter',
  'modelsIdentitySelectOptionsHtml',
]);

// Rule (c) applies to these files only (project-relative, forward slashes).
const INLINE_SEARCH_FILES = new Set([
  'public/js/model-picker.js',
  'public/m/model-sheet.js',
  'public/m/app.js',
]);
// In app.js the rule is scoped to the functions that render the Memda model sheet.
const APP_JS = 'public/m/app.js';

const SELECT_TAG = /<select\b([^>]*)>/gi;
const SELECT_ATTR_WORDS = /(model|picker)/i;

// One row per surviving legitimate site: [file, reason]. Matching is by file, and the
// staleness check counts rows per file, so a file that loses one of its two sites must
// lose one of its two rows.
const CLASSIC_V3_PART2 = 'classic-v3 split cohort awaiting a maintained-edit recorder';
const SINGLE_WIDGET_ALLOW = [
  // Defines the capped helpers the classic-v3 parts still call (rule a).
  ['public/js/app/models-paged-client.js', CLASSIC_V3_PART2],
  // Rule (a): the routing-arm / delegated-worker option builders.
  ['public/js/app/models-tab/parts/04.js', CLASSIC_V3_PART2],
  // Rule (b): <select data-arm-field="model">.
  ['public/js/app/models-tab/parts/04.js', CLASSIC_V3_PART2],
  // Rule (b): <select data-delegated-worker-route id="models-delegated-worker-route">.
  ['public/js/app/models-tab/parts/05.js', CLASSIC_V3_PART2],
  // Rule (a): the delegated-worker filter bind.
  ['public/js/app/models-tab/parts/06.js', CLASSIC_V3_PART2],
];

function parseScript(source) {
  const opts = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true };
  try {
    return acorn.parse(source, { ...opts, sourceType: 'script' });
  } catch (_script) {
    return acorn.parse(source, { ...opts, sourceType: 'module' }); // expected: a file that only parses as a module
  }
}

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'string') visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) walkAst(child, visit);
    } else if (value && typeof value.type === 'string') {
      walkAst(value, visit);
    }
  }
}

// Every string/template literal in the file, with the line the literal starts on.
function stringLiterals(ast) {
  const out = [];
  walkAst(ast, (node) => {
    if (node.type === 'Literal' && typeof node.value === 'string') {
      out.push({ value: node.value, line: node.loc.start.line });
    } else if (node.type === 'TemplateLiteral') {
      out.push({ value: node.quasis.map((q) => q.value.cooked || '').join(''), line: node.loc.start.line });
    }
  });
  return out;
}

// Rule (b): <select ...> tags inside one text blob. Returns the 1-based lines.
function selectAttributeHits(text, startLine) {
  const lines = [];
  SELECT_TAG.lastIndex = 0;
  let match;
  while ((match = SELECT_TAG.exec(text))) {
    if (!SELECT_ATTR_WORDS.test(match[1])) continue;
    lines.push(startLine + (text.slice(0, match.index).match(/\n/g) || []).length);
  }
  return lines;
}

// Rule (a): the first line where this file defines or calls a capped helper, or null.
function cappedHelperLine(ast, names) {
  let line = null;
  walkAst(ast, (node) => {
    if (line !== null) return;
    if (node.type === 'CallExpression' && node.callee && node.callee.type === 'Identifier' && names.has(node.callee.name)) {
      line = node.loc.start.line;
    } else if (
      node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression' && !node.callee.computed
      && node.callee.property && names.has(node.callee.property.name)
    ) {
      line = node.loc.start.line;
    } else if (node.type === 'FunctionDeclaration' && node.id && names.has(node.id.name)) {
      line = node.loc.start.line;
    } else if (node.type === 'FunctionExpression' && node.id && names.has(node.id.name)) {
      line = node.loc.start.line;
    } else if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier' && names.has(node.id.name)) {
      line = node.loc.start.line;
    } else if (node.type === 'AssignmentExpression' && node.left && node.left.type === 'Identifier' && names.has(node.left.name)) {
      line = node.loc.start.line;
    }
  });
  return line;
}

// Rule (c): the ranges of the functions whose body mentions the `modelPicker` state.
function modelPickerScopes(ast, source) {
  const scopes = [];
  walkAst(ast, (node) => {
    if (node.type !== 'FunctionDeclaration' && node.type !== 'FunctionExpression' && node.type !== 'ArrowFunctionExpression') return;
    if (typeof node.start !== 'number' || typeof node.end !== 'number') return;
    if (source.slice(node.start, node.end).includes('modelPicker')) scopes.push([node.start, node.end]);
  });
  return scopes;
}

// Rule (c): `.indexOf(q|query)` / `.includes(q|query)` call sites, optionally scoped.
function inlineSearchLines(ast, inScope) {
  const lines = [];
  walkAst(ast, (node) => {
    if (node.type !== 'CallExpression' || !node.callee || node.callee.type !== 'MemberExpression' || node.callee.computed) return;
    const name = node.callee.property && node.callee.property.name;
    if (name !== 'indexOf' && name !== 'includes') return;
    const arg = node.arguments && node.arguments[0];
    if (!arg || arg.type !== 'Identifier' || (arg.name !== 'q' && arg.name !== 'query')) return;
    if (inScope && !inScope(node)) return;
    lines.push(node.loc.start.line);
  });
  return lines;
}

// findSingleWidgetViolations(files) -> [{ file, line, rule }]
// `files` is [{ path, source }]; `path` is repo-relative with forward slashes.
function findSingleWidgetViolations(files) {
  const violations = [];
  for (const file of files) {
    const rel = String(file.path).split('\\').join('/');
    const source = String(file.source);

    if (/\.html$/i.test(rel)) {
      // HTML has no JS literals to tokenize: the attribute scan runs over the markup itself.
      for (const line of selectAttributeHits(source, 1)) violations.push({ file: rel, line, rule: 'select-attr' });
      for (const name of CAPPED_HELPERS) {
        const at = source.search(new RegExp('\\b' + name + '\\b'));
        if (at >= 0) {
          violations.push({ file: rel, line: source.slice(0, at).split('\n').length, rule: 'capped-helper' });
          break;
        }
      }
      continue;
    }

    const ast = parseScript(source);

    const capped = cappedHelperLine(ast, CAPPED_HELPERS);
    if (capped !== null) violations.push({ file: rel, line: capped, rule: 'capped-helper' });

    for (const lit of stringLiterals(ast)) {
      for (const line of selectAttributeHits(lit.value, lit.line)) violations.push({ file: rel, line, rule: 'select-attr' });
    }

    if (INLINE_SEARCH_FILES.has(rel)) {
      let inScope = null;
      if (rel === APP_JS) {
        const scopes = modelPickerScopes(ast, source);
        inScope = (node) => scopes.some(([start, end]) => start <= node.start && node.end <= end);
      }
      for (const line of inlineSearchLines(ast, inScope)) violations.push({ file: rel, line, rule: 'inline-search' });
    }
  }
  return violations;
}

function listSourceFiles(root) {
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.(js|html)$/i.test(entry.name)) out.push(full);
  }
  return out;
}

function readPublicTree() {
  const files = [];
  for (const root of PUBLIC_ROOTS) {
    for (const full of listSourceFiles(root)) {
      files.push({ path: path.relative(CTM_DIR, full).split(path.sep).join('/'), source: fs.readFileSync(full, 'utf8') });
    }
  }
  // Deterministic order (readdir order is not part of any contract).
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function countBy(rows, key) {
  const counts = new Map();
  for (const row of rows) counts.set(key(row), (counts.get(key(row)) || 0) + 1);
  return counts;
}

function unallowListed(violations, allowList) {
  const allowed = new Set(allowList.map((row) => row[0]));
  return violations.filter((v) => !allowed.has(v.file));
}

test('scanner: synthetic inputs hit exactly the rule that names them', () => {
  const syntax = (pathName, source) => findSingleWidgetViolations([{ path: pathName, source }]);

  // (a) a capped-helper call
  assert.deepEqual(
    syntax('public/js/app/whatever.js', 'var html = modelsCappedOptionsHtml(list, "");\n'),
    [{ file: 'public/js/app/whatever.js', line: 1, rule: 'capped-helper' }],
  );
  // (a) a definition counts too
  assert.deepEqual(
    syntax('public/m/whatever.js', '\nfunction modelsBindCappedFilter(input, select, getOptions) {}\n'),
    [{ file: 'public/m/whatever.js', line: 2, rule: 'capped-helper' }],
  );
  // (b) a <select ...> literal naming a model
  assert.deepEqual(
    syntax('public/m/whatever.js', 'el.innerHTML = \'<select id="x-model"></select>\';\n'),
    [{ file: 'public/m/whatever.js', line: 1, rule: 'select-attr' }],
  );
  // (c) .indexOf(q) in the shared picker
  assert.deepEqual(
    syntax('public/js/model-picker.js', 'var hit = label.indexOf(q) >= 0;\n'),
    [{ file: 'public/js/model-picker.js', line: 1, rule: 'inline-search' }],
  );

  // An allow-listed path produces no unallow-listed violation.
  const allowed = syntax('public/js/app/models-tab/parts/04.js', 'x.modelsCappedOptionsHtml(a, b);\n');
  assert.equal(allowed.length, 1);
  assert.deepEqual(unallowListed(allowed, SINGLE_WIDGET_ALLOW), []);

  // A <select> naming neither word is clean, and so is an unrelated file with .includes(query).
  assert.deepEqual(syntax('public/m/whatever.js', 'el.innerHTML = \'<select id="x-route"></select>\';\n'), []);
  assert.deepEqual(syntax('public/js/other.js', 'var hit = label.indexOf(query) >= 0;\n'), []);
  // The mention in a comment (rule b) and a non-model <select> stay clean.
  assert.deepEqual(syntax('public/m/whatever.js', '// replaces <select id="x-model">\nvar x = 1;\n'), []);
});

test('allow-list: every row matches at least one surviving site, one row per site', () => {
  const violations = findSingleWidgetViolations(readPublicTree());
  const rows = countBy(SINGLE_WIDGET_ALLOW, (row) => row[0]);
  const sites = countBy(violations, (v) => v.file);

  assert.deepEqual(
    unallowListed(violations, SINGLE_WIDGET_ALLOW),
    [],
    'a <select>/capped-helper/inline-search site outside the allow-list; fix it or add a reviewed row',
  );

  // Staleness: a fixed site (or a new one in an allow-listed file) breaks the count.
  for (const file of new Set([...rows.keys(), ...sites.keys()])) {
    assert.equal(rows.get(file) || 0, sites.get(file) || 0, `allow-list rows vs surviving sites in ${file}`);
  }
  assert.ok(violations.length > 0, 'the allow-list is non-trivial: the deferred sites are still here');
});

test('real tree: public/js and public/m carry the single widget and nothing else', () => {
  const files = readPublicTree();
  const byPath = new Map(files.map((f) => [f.path, f.source]));
  // The rule (c) subjects must still exist, and app.js's scope must still be keyed on the
  // modelPicker state — otherwise the rule would go quietly dead after a rename.
  for (const rel of INLINE_SEARCH_FILES) assert.ok(byPath.has(rel), `rule (c) subject ${rel} is present`);
  const appSource = byPath.get(APP_JS);
  assert.ok(modelPickerScopes(parseScript(appSource), appSource).length > 0, 'the Memda model sheet still reads modelPicker');

  const violations = findSingleWidgetViolations(files);
  const rules = new Set(violations.map((v) => v.rule));
  assert.ok(rules.has('capped-helper'), 'the deferred helpers are still present (allow-listed)');
  assert.ok(rules.has('select-attr'), 'the deferred <select> sites are still present (allow-listed)');
  assert.equal(rules.has('inline-search'), false, 'no picker file falls back to a substring search');
  // Which rule fires where (lines are not pinned: any reviewed edit may shift them).
  assert.deepEqual(
    [...new Set(violations.map((v) => `${v.file} ${v.rule}`))].sort(),
    [
      'public/js/app/models-paged-client.js capped-helper',
      'public/js/app/models-tab/parts/04.js capped-helper',
      'public/js/app/models-tab/parts/04.js select-attr',
      'public/js/app/models-tab/parts/05.js select-attr',
      'public/js/app/models-tab/parts/06.js capped-helper',
    ],
  );
});
