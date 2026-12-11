'use strict';

// The ledger pass's lint/oss-isolation-baseline.json follows the split -- an EXISTING cross-require allowance or
// term allowance of the entry moves onto the emitted files, bijectively, measured by the OSS checker
// itself; a split can never acquire a new allowance. Lives beside ledgers.js so that file stays under the
// repo-wide 1,500-line cap it enforces (like ledgers-raf-site.js for L-4 and ledgers-ownership.js for L-9);
// ledgers.js registers both handlers in its HANDLERS list and re-exports relocateTermAllowance exactly as before.

const path = require('node:path');

// A mechanical split may relocate an existing cross-destination edge; it cannot
// acquire another allowance. Classify the emitted tree with the OSS checker itself.
function applyOssCrossRequireBaseline(context) {
  const rel = 'lint/oss-isolation-baseline.json', parsed = context.readJson(rel);
  const oldCount = parsed?.value?.crossRequire?.[context.entry];
  if (!Number.isSafeInteger(oldCount) || oldCount <= 0) return;
  // The optional private ledger uses its owner's CLI, as the count-baseline
  // handlers do. Public splitter code does not import the private OSS tool.
  const measured = context.run(process.execPath, [
    path.resolve(__dirname, '../export/lib/isolation.js'), '--split-counts',
    context.writeRoot, JSON.stringify(context.files),
  ]);
  let counts;
  try {
    if (measured.status !== 0) throw new Error((measured.stderr || 'classifier failed').trim());
    counts = JSON.parse(measured.stdout);
    if (!counts || Array.isArray(counts) || typeof counts !== 'object'
        || Object.entries(counts).some(([file, count]) => !context.files.includes(file)
          || !Number.isSafeInteger(count) || count <= 0)) throw new Error('invalid classifier counts');
  } catch (error) {
    const message = `L-16 ${rel}: ${error.message}`;
    context.manual.push(message); context.failures.push(message); return;
  }
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  if (total !== oldCount || Object.keys(counts).some(file => file !== context.entry
      && Object.hasOwn(parsed.value.crossRequire, file))) {
    const message = `L-16 ${rel}: ${context.entry} cross-require relocation is not bijective (${oldCount} -> ${total})`;
    context.manual.push(message); context.failures.push(message); return;
  }
  delete parsed.value.crossRequire[context.entry];
  Object.assign(parsed.value.crossRequire, counts);
  context.writeJson(rel, parsed.value, parsed.raw, `L-16 relocate ${oldCount} existing cross-require allowance(s)`);
}

// A mechanical split may move an EXISTING term allowance onto the emitted files; it can never
// acquire another one. Pure, so the unit owner proves every refusal without a child process.
function relocateTermAllowance(allowance, measured, existingTerm, files, entry) {
  const refuse = (reason) => ({ ok: false, reason });
  if (!allowance || typeof allowance !== 'object' || Array.isArray(allowance) || !Object.keys(allowance).length) {
    return refuse('the original term allowance is malformed');
  }
  const terms = Object.keys(allowance);
  if (terms.some(term => !Number.isSafeInteger(allowance[term]) || allowance[term] <= 0)) {
    return refuse('the original term allowance is malformed');
  }
  if (!measured || typeof measured !== 'object' || Array.isArray(measured)) {
    return refuse('the classifier output is malformed');
  }
  const counted = {}, totals = Object.fromEntries(terms.map(term => [term, 0]));
  for (const [file, counts] of Object.entries(measured)) {
    if (!files.includes(file)) return refuse(`the classifier named an unemitted file (${file})`);
    if (!counts || typeof counts !== 'object' || Array.isArray(counts) || !Object.keys(counts).length) {
      return refuse(`the classifier output for ${file} is malformed`);
    }
    if (file !== entry && Object.hasOwn(existingTerm, file)) return refuse(`an unrelated allowance already exists for ${file}`);
    for (const [term, count] of Object.entries(counts)) {
      if (!terms.includes(term)) return refuse(`the classifier granted a new term allowance (${term})`);
      if (!Number.isSafeInteger(count) || count <= 0) return refuse(`the classifier output for ${file} is malformed`);
      totals[term] += count;
    }
    counted[file] = counts;
  }
  for (const term of terms) {
    if (totals[term] !== allowance[term]) return refuse(`${term} relocation is not bijective (${allowance[term]} -> ${totals[term]})`);
  }
  return { ok: true, counted, terms: terms.length };
}

// A mechanical split may relocate an existing term allowance; it cannot acquire another. Classify the
// emitted tree with the OSS checker itself, exactly as the cross-require handler above does.
function applyOssTermBaseline(context) {
  const rel = 'lint/oss-isolation-baseline.json', parsed = context.readJson(rel);
  const term = parsed?.value?.term;
  // Skip ONLY the absence of this entry's own key: a present-but-invalid allowance (null, 0, false, a
  // non-object) must be reported, not silently treated as nothing to move.
  if (!term || typeof term !== 'object' || Array.isArray(term) || !Object.hasOwn(term, context.entry)) return;
  const allowance = term[context.entry];
  const fail = (reason) => {
    const message = `L-17 ${rel}: ${reason}`;
    context.manual.push(message); context.failures.push(message);
  };
  let measured;
  try {
    const run = context.run(process.execPath, [
      path.resolve(__dirname, '../export/lib/isolation.js'), '--split-term-counts',
      context.writeRoot, JSON.stringify(context.files),
    ]);
    if (run.status !== 0) throw new Error((run.stderr || 'classifier failed').trim());
    measured = JSON.parse(run.stdout);
  } catch (error) { fail(error.message); return; }
  const moved = relocateTermAllowance(allowance, measured, parsed.value.term, context.files, context.entry);
  if (!moved.ok) { fail(moved.reason); return; }
  const next = {};
  for (const [file, counts] of Object.entries(parsed.value.term)) if (file !== context.entry) next[file] = counts;
  for (const file of context.files) if (moved.counted[file]) next[file] = moved.counted[file];
  context.writeJson(rel, { ...parsed.value, term: next }, parsed.raw, `L-17 relocate ${moved.terms} existing term allowance(s)`);
}

module.exports = { applyOssCrossRequireBaseline, applyOssTermBaseline, relocateTermAllowance };
