'use strict';

// Pack a node-test Model (tools/split-file/analyze-node-test.js) into `<dir>/<base>.NN.test.js` fragments.
//
// Packing is greedy and ordered: a T unit joins the current fragment while
// header + its preamble closure + units <= target; otherwise a new fragment starts. A single unit over
// target that is `describe(<string literal>, () => { … })` with a clean body gets a NESTED cut: its
// body units are packed the same way and each group is re-wrapped in `describe(<same literal>, () => {`,
// carrying the body's own preamble. Any other over-target unit stays whole up to cap, then refuses.
//
// planNodeTest(model, { entry, target, cap, sourceSha256, date }) -> { plan, stats }

const crypto = require('node:crypto');
const { countLines } = require('./rewrite-ops.js');
const { classifyDescribeBody, describeCandidate } = require('./analyze-node-test.js');
const { renderFragment } = require('./emit-node-test.js');

function rangeKey(range) {
  return `${range[0]}:${range[1]}`;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// `<dir>/<base>.NN.test.js`, NN two digits, in the entry's own directory.
function fragmentPath(entry, ordinal) {
  const dir = entry.includes('/') ? entry.slice(0, entry.lastIndexOf('/') + 1) : '';
  const base = entry.slice(dir.length).replace(/\.[^.]*$/, '').replace(/\.(test|spec)$/, '');
  return `${dir}${base}.${String(ordinal).padStart(2, '0')}.test.js`;
}

// The preamble statements a fragment references, transitively and over-approximated (any Identifier that
// matches a declared name counts), in original order.
function closureOf(preamble, refs) {
  const selected = new Set();
  const work = new Set(refs);
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of preamble) {
      if (selected.has(entry.id)) continue;
      // A declaration is selected by a reference to a name it declares; a bare side-effect require is
      // always selected; a property/prototype assignment is selected with the binding it completes.
      if (entry.always === true || entry.names.some((name) => work.has(name))
        || (Array.isArray(entry.attachesTo) && entry.attachesTo.some((name) => work.has(name)))) {
        selected.add(entry.id);
        for (const name of entry.refs) work.add(name);
        changed = true;
      }
    }
  }
  return preamble.filter((entry) => selected.has(entry.id));
}

function planNodeTest(model, options = {}) {
  const source = model.source;
  const target = options.target === undefined ? 1000 : options.target;
  const cap = options.cap === undefined ? 1500 : options.cap;
  const refusals = model.refusals.map((refusal) => ({ ...refusal }));

  const linesOf = (fragment) => countLines(renderFragment(source, model, fragment));

  function makeFragment(units) {
    const refs = new Set();
    for (const unit of units) for (const name of unit.refs) refs.add(name);
    return {
      preamble: closureOf(model.preamble, refs).map((entry) => entry.id),
      units: units.map((unit) => ({ range: unit.range })),
      nested: null,
      _units: units,
    };
  }

  function makeNestedFragment(candidate, wrapper, bodyUnits, bodyPreamble) {
    const topRefs = new Set(wrapper.refs); // the wrapper call itself (describe/test/helpers it names)
    const bodyRefs = new Set();
    for (const unit of bodyUnits) for (const name of unit.refs) bodyRefs.add(name);
    return {
      preamble: closureOf(model.preamble, topRefs).map((entry) => entry.id),
      units: [],
      nested: {
        wrapper: wrapper.range,
        titleLiteral: source.slice(candidate.title.start, candidate.title.end),
        bodyPreamble: closureOf(bodyPreamble, bodyRefs).map((entry) => entry.range),
        units: bodyUnits.map((unit) => ({ range: unit.range })),
      },
      _units: [],
      _bodyUnits: bodyUnits,
    };
  }

  // Greedy, source-ordered packing at the top level.
  const topLevel = [];
  let current = null;
  for (const unit of model.units) {
    if (current) {
      const probe = makeFragment([...current._units, unit]);
      if (linesOf(probe) <= target) { current = probe; continue; }
      topLevel.push(current);
    }
    current = makeFragment([unit]);
  }
  if (current) topLevel.push(current);

  // Second half: a fragment over target holds exactly one unit. A describe with a clean body is cut
  // again; anything else is allowed up to cap and refused above it.
  const fragments = [];
  for (const fragment of topLevel) {
    const lines = linesOf(fragment);
    if (lines <= target) { fragments.push(fragment); continue; }
    const unit = fragment._units[0];
    const candidate = describeCandidate(unit.node);
    if (candidate) {
      const body = classifyDescribeBody(candidate, source, model.fns);
      if (body.refusals.length > 0) {
        // A body that carries a shared fixture or a load effect cannot be cut cleanly.
        for (const refusal of body.refusals) refusals.push(refusal);
        continue;
      }
      if (body.units.length > 0) {
        const groups = [];
        let group = null;
        for (const bodyUnit of body.units) {
          if (group) {
            const probe = makeNestedFragment(candidate, unit, [...group._bodyUnits, bodyUnit], body.preamble);
            if (linesOf(probe) <= target) { group = probe; continue; }
            groups.push(group);
          }
          group = makeNestedFragment(candidate, unit, [bodyUnit], body.preamble);
        }
        if (group) groups.push(group);
        fragments.push(...groups);
        continue;
      }
    }
    if (lines > cap) {
      refusals.push({ code: 'R-5', line: unit.range[0], detail: `over-cap ${lines}` });
      continue;
    }
    fragments.push(fragment);
  }

  refusals.sort((a, b) => a.line - b.line || a.code.localeCompare(b.code) || a.detail.localeCompare(b.detail));

  const plan = {
    version: 1,
    kind: 'node-test',
    entry: options.entry,
    sourceSha256: options.sourceSha256,
    cap,
    target,
    date: options.date || new Date().toISOString().slice(0, 10),
    header: [model.header.fromLine, model.header.toLine],
    preamble: model.preamble.map((entry) => ({ id: entry.id, range: entry.range, names: entry.names })),
    fragments: fragments.map((fragment, index) => ({
      path: fragmentPath(options.entry, index + 1),
      preamble: fragment.preamble,
      units: fragment.units,
      nested: fragment.nested,
    })),
    titles: { count: model.titles.length, sha256: sha256(JSON.stringify([...model.titles].sort())) },
    refusals,
  };

  const stats = {
    fragments: plan.fragments.length,
    maxFragmentLines: fragments.reduce((max, fragment) => Math.max(max, linesOf(fragment)), 0),
    titles: model.titles.length,
  };
  return { plan, stats };
}

module.exports = { planNodeTest, fragmentPath, closureOf, rangeKey };
