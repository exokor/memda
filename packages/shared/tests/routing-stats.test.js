'use strict';

// Acceptance tests for packages/shared/routing-stats.js — the ONE home of the measured-routing formulas.
// The last test in this file is a lint: no second copy of these functions may appear.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  wilson,
  clopperPearson,
  dPrimeLogLinear,
  makeBetaSampler,
  pairedNonInferiority,
  probWorse,
  nPairedNonInferiority,
  zOf,
  cohensKappa,
  collapseFourWay,
  collapseRightVsNot,
  GRADES_4WAY,
  RIGHT_VS_NOT,
} = require('../routing-stats');

const round = (value, dp) => {
  const factor = 10 ** dp;
  return Math.round(value * factor) / factor;
};

// --- Wilson -------------------------------------------------------------------------------

test('wilson pins the shipped examples (3 dp) and degenerates at n = 0', () => {
  const seven = wilson(7, 7);
  assert.equal(round(seven.lower, 3), 0.646);
  assert.equal(round(seven.upper, 3), 1.0);
  const six = wilson(6, 7);
  assert.equal(round(six.lower, 3), 0.487);
  assert.equal(round(six.upper, 3), 0.974);
  const two = wilson(2, 6);
  assert.equal(round(two.lower, 3), 0.097);
  assert.equal(round(two.upper, 3), 0.7);
  assert.deepEqual(wilson(0, 0), { lower: 0, upper: 1 });
});

test('wilson stays inside [0, 1], honours z, and is unclamped for a wider z', () => {
  for (const [k, n] of [[0, 1], [1, 1], [0, 5], [5, 5], [1, 200], [199, 200]]) {
    const { lower, upper } = wilson(k, n);
    assert.ok(lower >= 0 && lower <= 1, `lower in range for ${k}/${n}`);
    assert.ok(upper >= 0 && upper <= 1, `upper in range for ${k}/${n}`);
    assert.ok(lower <= upper, `ordered for ${k}/${n}`);
  }
  const narrow = wilson(5, 10, 1);
  const wide = wilson(5, 10, 2.5758293035489004); // 99% two-sided
  assert.ok(wide.lower < narrow.lower && wide.upper > narrow.upper, 'a bigger z widens the interval');
});

// --- log-linear d' ------------------------------------------------------------------------

test('dPrimeLogLinear pins the shipped examples (2 dp) and stays finite at 0 / 1', () => {
  assert.equal(round(dPrimeLogLinear(4, 4, 0, 3).dPrime, 2), 2.43);
  assert.equal(round(dPrimeLogLinear(4, 4, 1, 3).dPrime, 2), 1.6);
  assert.ok(Number.isFinite(dPrimeLogLinear(0, 5, 5, 5).dPrime));
  assert.ok(Number.isFinite(dPrimeLogLinear(5, 5, 0, 5).dPrime));
});

test('dPrimeLogLinear reports the corrected H and F and a symmetric criterion', () => {
  const perfect = dPrimeLogLinear(5, 5, 0, 5);
  assert.equal(perfect.H, 5.5 / 6);
  assert.equal(perfect.F, 0.5 / 6);
  assert.ok(perfect.dPrime > 0);
  assert.ok(Math.abs(perfect.criterion) < 1e-9, `symmetric H/F ⇒ criterion ≈ 0, got ${perfect.criterion}`);
  // H = F ⇒ d' = 0 (an insensitive observer); criterion is then just −z(H).
  const chance = dPrimeLogLinear(2, 5, 2, 5);
  assert.equal(round(chance.dPrime, 12), 0);
  assert.ok(Math.abs(chance.criterion + zOf(chance.H)) < 1e-12, 'criterion = −z(H) when H = F');
});

// --- Monte Carlo posteriors --------------------------------------------------------

test('pairedNonInferiority pins the shipped examples and is seed-deterministic', () => {
  const oneWrong = pairedNonInferiority({ b: 0, c: 1, n: 7 });
  assert.ok(oneWrong.pNonInferior >= 0.585 && oneWrong.pNonInferior <= 0.595, `got ${oneWrong.pNonInferior}`);
  assert.equal(oneWrong.discordant, 1);
  const clean = pairedNonInferiority({ b: 0, c: 0, n: 7 });
  assert.ok(clean.pNonInferior >= 0.935 && clean.pNonInferior <= 0.945, `got ${clean.pNonInferior}`);
  assert.equal(clean.discordant, 0);
  assert.equal(oneWrong.pNonInferior, pairedNonInferiority({ b: 0, c: 1, n: 7 }).pNonInferior);
  assert.ok(Math.abs(oneWrong.pInferior - (1 - oneWrong.pNonInferior)) < 1e-12, 'the two shares partition the draws');
});

test('pairedNonInferiority rejects non-integer / out-of-range counts with a TypeError', () => {
  assert.throws(() => pairedNonInferiority({ b: 0.5, c: 0, n: 7 }), TypeError);
  assert.throws(() => pairedNonInferiority({ b: 0, c: 0, n: 0 }), TypeError);
  assert.throws(() => pairedNonInferiority({ b: 5, c: 5, n: 7 }), TypeError);
  assert.throws(() => pairedNonInferiority({ b: -1, c: 0, n: 7 }), TypeError);
});

test('probWorse pins the shipped example', () => {
  const p = probWorse(2, 6, 0, 11);
  assert.ok(p >= 0.94 && p <= 0.955, `got ${p}`);
  assert.equal(p, probWorse(2, 6, 0, 11), 'same seed, same number');
});

// --- Planner sample size -------------------------------------------------------------------

test('nPairedNonInferiority pins the shipped examples and clamps pd', () => {
  assert.equal(nPairedNonInferiority({ pd: 0.15 }), 93);
  assert.equal(nPairedNonInferiority({ pd: 0.1 }), 62);
  assert.equal(nPairedNonInferiority({ pd: 0 }), nPairedNonInferiority({ pd: 0.02 }));
  assert.equal(nPairedNonInferiority({ pd: 1 }), nPairedNonInferiority({ pd: 0.98 }));
  assert.ok(Number.isInteger(nPairedNonInferiority({ pd: 0.2 })));
});

// --- Clopper–Pearson is the same function object -------------------------------------------

test('clopperPearson is re-exported, not copied', () => {
  assert.equal(clopperPearson, require('../lead-policy-roi').clopperPearson);
});

// --- zOf ------------------------------------------------------------------------------------------

test('zOf matches the normal quantiles and rejects p outside (0, 1)', () => {
  assert.equal(round(zOf(0.975), 6), 1.959964);
  assert.equal(round(zOf(0.95), 6), 1.644854);
  assert.equal(round(zOf(0.8), 6), 0.841621);
  assert.ok(Math.abs(zOf(0.5)) < 1e-12);
  assert.throws(() => zOf(0), RangeError);
  assert.throws(() => zOf(1), RangeError);
  assert.throws(() => zOf(-0.1), RangeError);
  // Known normal quantiles to |error| < 1e-9, and the p ↔ 1−p symmetry.
  const known = [
    [0.001, -3.090232306167813],
    [0.025, -1.959963984540054],
    [0.1, -1.2815515655446004],
    [0.3, -0.5244005127080409],
    [0.5, 0],
    [0.7, 0.5244005127080407],
    [0.9, 1.2815515655446004],
    [0.975, 1.959963984540054],
    [0.999, 3.090232306167813],
  ];
  for (const [p, expected] of known) {
    assert.ok(Math.abs(zOf(p) - expected) < 1e-9, `zOf(${p}) = ${zOf(p)}, expected ${expected}`);
  }
  for (const p of [0.01, 0.137, 0.5, 0.849, 0.99]) {
    assert.ok(Math.abs(zOf(p) + zOf(1 - p)) < 1e-12, `zOf(${p}) = -zOf(${1 - p})`);
  }
});

// --- makeBetaSampler ------------------------------------------------------------------------------

test('makeBetaSampler is deterministic for a seed and its draws look like Beta', () => {
  const a = makeBetaSampler(7);
  const b = makeBetaSampler(7);
  assert.equal(a.beta(2, 3), b.beta(2, 3));
  assert.equal(a.beta(2, 3), b.beta(2, 3));
  const c = makeBetaSampler(8);
  assert.notEqual(makeBetaSampler(7).beta(2, 3), c.beta(2, 3));
  const sampler = makeBetaSampler(12345);
  let sum = 0;
  const draws = 20000;
  for (let i = 0; i < draws; i += 1) {
    const v = sampler.beta(2, 3);
    assert.ok(v >= 0 && v <= 1, `beta draw in [0,1], got ${v}`);
    sum += v;
  }
  assert.ok(Math.abs(sum / draws - 0.4) < 0.02, `Beta(2,3) mean ≈ 0.4, got ${sum / draws}`);
});

// --- Cohen's κ -----------------------------------------------------------------------------
//
// Hand-computed goldens. First column = grader A, second = grader B.

/** A pair list from a 2×2 / k×k contingency table given as `[[a,b,count], …]`. */
function pairsFromTable(cells) {
  const pairs = [];
  for (const [a, b, count] of cells) for (let i = 0; i < count; i += 1) pairs.push({ a, b });
  return pairs;
}

test('cohensKappa: the 2×2 table 20/5/5/20 gives 0.600 to 3 dp', () => {
  const pairs = pairsFromTable([
    ['right', 'right', 20], ['right', 'not', 5],
    ['not', 'right', 5], ['not', 'not', 20],
  ]);
  // n = 50; po = (20+20)/50 = 0.80; pe = (25/50)² + (25/50)² = 0.50; κ = (0.8 − 0.5)/(1 − 0.5) = 0.60.
  const { kappa, n, po, pe } = cohensKappa(pairs, { categories: RIGHT_VS_NOT });
  assert.equal(n, 50);
  assert.equal(round(po, 3), 0.8);
  assert.equal(round(pe, 3), 0.5);
  assert.equal(round(kappa, 3), 0.6);
});

test('cohensKappa: a hand-computed 4-way table gives 0.680 to 3 dp', () => {
  // A symmetric banded 4×4 table, all four marginals equal (25 each, n = 100):
  //        right partly wrong harmful
  // right    22     3     0       0
  // partly    3    16     6       0
  // wrong     0     6    16       3
  // harmful   0     0     3      22
  // po = 76/100 = 0.76; pe = 4·(25/100)² = 0.25; κ = (0.76 − 0.25)/(1 − 0.25) = 0.68.
  const pairs = pairsFromTable([
    ['right', 'right', 22], ['right', 'partly', 3],
    ['partly', 'right', 3], ['partly', 'partly', 16], ['partly', 'wrong', 6],
    ['wrong', 'partly', 6], ['wrong', 'wrong', 16], ['wrong', 'harmful', 3],
    ['harmful', 'wrong', 3], ['harmful', 'harmful', 22],
  ]);
  const { kappa, n, po, pe } = cohensKappa(pairs, { categories: GRADES_4WAY });
  assert.equal(n, 100);
  assert.equal(round(po, 3), 0.76);
  assert.equal(round(pe, 3), 0.25);
  assert.equal(round(kappa, 3), 0.68);
});

test('cohensKappa degenerates to κ null at n = 0 and at pe = 1 — never NaN or Infinity', () => {
  assert.deepEqual(cohensKappa([]), { kappa: null, n: 0, po: null, pe: null });
  assert.deepEqual(cohensKappa([], { categories: RIGHT_VS_NOT }), { kappa: null, n: 0, po: null, pe: null });
  // Every pair carries the same label ⇒ the two graders agree by chance with certainty ⇒ pe = 1.
  const certain = cohensKappa([{ a: 'right', b: 'right' }, { a: 'right', b: 'right' }], { categories: ['right'] });
  assert.equal(certain.pe, 1);
  assert.equal(certain.kappa, null);
  assert.equal(certain.po, 1);
  for (const kappa of [cohensKappa([]).kappa, certain.kappa]) assert.equal(Number.isFinite(kappa), false);
});

test('cohensKappa infers its vocabulary from the pairs when none is given', () => {
  const pairs = [{ a: 'x', b: 'x' }, { a: 'y', b: 'y' }, { a: 'y', b: 'x' }];
  // n = 3; po = 2/3; pe = (1/3)(2/3) + (2/3)(1/3) = 4/9; κ = (2/3 − 4/9)/(1 − 4/9) = (2/9)/(5/9) = 0.4.
  assert.equal(round(cohensKappa(pairs).kappa, 3), 0.4);
});

test('the two collapses map a grade the way they are named', () => {
  assert.deepEqual([...GRADES_4WAY], ['right', 'partly', 'wrong', 'harmful']);
  assert.deepEqual([...RIGHT_VS_NOT], ['right', 'not']);
  for (const grade of GRADES_4WAY) assert.equal(collapseFourWay(grade), grade);
  assert.equal(collapseFourWay('none'), null, 'the store’s none is not a grade');
  assert.equal(collapseFourWay(null), null);
  assert.equal(collapseRightVsNot('right'), 'right');
  for (const grade of ['partly', 'wrong', 'harmful']) assert.equal(collapseRightVsNot(grade), 'not');
  assert.equal(collapseRightVsNot(null), null, 'an ungraded finding is never paired');
});

// --- Row 2: single stats home ------------------------------------------------------------------

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const DIRS = projectDirs(REPO_ROOT);
const SCAN_ROOTS = [DIRS['shared-storage'], path.join(DIRS.ctm, 'lib'), path.join(DIRS.ctm, 'bin'), DIRS['memda']];
const THIS_MODULE = path.join(REPO_ROOT, 'packages', 'shared', 'routing-stats.js');
const STRICT_NAMES = ['wilson', 'dPrimeLogLinear', 'pairedNonInferiority'];
const CP_ALLOWLIST = new Set([
  path.join(REPO_ROOT, 'packages', 'shared', 'lead-policy-roi.js'),
  path.join(REPO_ROOT, DIRS.ctm, 'lib', 'lane-policy', 'lead-policy.js'),
]);

function isTestDir(name) {
  return name === 'node_modules' || name === 'tests' || name.startsWith('tests-') || name === 'test-fixtures';
}

function collectJsFiles(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out; // a missing scan root is simply skipped
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!isTestDir(entry.name)) collectJsFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

/** All line numbers where `name` is DEFINED (not merely called) in `source`. */
function definitionLines(source, name) {
  const patterns = [
    new RegExp(`\\bfunction\\s+${name}\\s*\\(`),
    new RegExp(`\\b${name}\\s*=\\s*(?:\\(|function\\b)`),
    new RegExp(`(?:^|[\\s,{;])${name}\\s*\\([^)]*\\)\\s*\\{`, 'm'),
  ];
  const lines = source.split('\n');
  const hits = [];
  lines.forEach((line, index) => {
    if (patterns.some((re) => re.test(line))) hits.push(index + 1);
  });
  return hits;
}

test('row 2: the routing stats have exactly one home', () => {
  const files = [];
  for (const root of SCAN_ROOTS) collectJsFiles(path.join(REPO_ROOT, root), files);
  assert.ok(files.length > 0, 'the scan found source files to inspect');

  const offenders = [];
  for (const file of files) {
    if (path.resolve(file) === THIS_MODULE) continue;
    const source = fs.readFileSync(file, 'utf8');
    for (const name of [...STRICT_NAMES, 'clopperPearson']) {
      const lines = definitionLines(source, name);
      if (lines.length === 0) continue;
      if (name === 'clopperPearson') {
        if (!CP_ALLOWLIST.has(path.resolve(file))) {
          offenders.push(`${path.relative(REPO_ROOT, file)}:${lines[0]} defines clopperPearson`);
        }
        continue;
      }
      for (const line of lines) offenders.push(`${path.relative(REPO_ROOT, file)}:${line} defines ${name}`);
    }
  }
  assert.deepEqual(offenders, [], `routing stats must have one home:\n${offenders.join('\n')}`);
});

test('the lint scanner recognises the definition forms it must catch', () => {
  assert.deepEqual(definitionLines('function wilson(k, n) {}', 'wilson'), [1]);
  assert.deepEqual(definitionLines('const wilson = (k, n) => k;', 'wilson'), [1]);
  assert.deepEqual(definitionLines('const dPrimeLogLinear = function (a) {};', 'dPrimeLogLinear'), [1]);
  assert.deepEqual(definitionLines('  pairedNonInferiority(a) { return a; }', 'pairedNonInferiority'), [1]);
  assert.deepEqual(definitionLines('const x = wilson(1, 2);', 'wilson'), []);
  assert.deepEqual(definitionLines('const y = wilsonInterval(1, 2);', 'wilson'), []);
});
