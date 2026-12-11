'use strict';

// The committed reader for the compact-burst stage captures. NOT a test -- it never runs in
// the render suite (its filename is not a *.spec.js) and it asserts nothing; it turns one capture
// file into per-arm/per-key numbers. Run it by hand:
//
//   node tests/rendering/analyze-compact-burst-stages.js <capture-file>
//
// Two input shapes are accepted, detected from the bytes:
//   1. an evidence JSON -- `{ ..., runs: { <arm>: [ <run>, ... ] } }`, with per-arm keys
//      (`default`, `hold0`);
//   2. a file of the spec's own `[typing-burst-stages] {...}` lines
//      (tests/rendering/scenarios/typing-under-compact-burst.spec.js), one run per line; the
//      arms are then whatever `variant` each line carries (`active-session`,
//      `background-session`).
// A `<run>` is `{ variant, frameStartAt, frameDoneAt, finalFrameAt, keys: [{ index, latency,
// startedAt, paintedAt, inputSeq, stages }] }` -- the same object in both shapes.
//
// Per arm and key it reports:
//   n                              samples with BOTH browser-keydown and mirror-revision (the
//                                  denominator of `slow`)
//   samples                        samples seen for that key index
//   slow                           samples with browser-keydown -> mirror-revision > 25 ms
//   medianKdToMirrorRevisionMs     median of that delta
//   gapClasses / slowGapClasses    the largest consecutive gap between PRESENT stages, by time
//                                  (emit-offered excluded -- it is first-wins and can sit out of
//                                  order), over all samples / over the slow samples only
//   medianFramePostedToFrameArrivedMs, medianFrameArrivedToMirrorRevisionMs
//                                  the frame-posted->frame-arrived / frame-arrived->mirror-revision split of the key-3 leg (null until a capture
//                                  carries the new stamps)
//   medianHostPtyDataToWorkerReceivedMs, medianHostPtyDataToPtyOutputMs
//                                  the host-receipt legs
//   classBExcluded                 samples for this key excluded because their keydown fell
//                                  inside [frameStartAt, frameDoneAt] -- the in-burst keys: the
//                                  coalescer holds an open synchronized frame BY DESIGN, so their
//                                  delay says nothing about the post-burst latency
// and per arm: the top `mainSpans` names seen on slow samples of the THIRD reported key (what was
// main running meanwhile), the arm's total class-(b) exclusions (`excludedKeys`,
// `classBExcludedTotal`) and the resolved `thirdKeyIndex`.
//
// EXCLUSION, and why the reported key list starts at 1 on a capture: a sample whose keydown
// falls inside [frameStartAt, frameDoneAt] is typed while the burst's own synchronized frame is
// open. The mirror feed is being held by design there, so every leg of that sample is
// uninterpretable -- exclude it. It is excluded from the per-key report entirely (its
// count is reported as `excludedKeys`/`classBExcludedTotal`, never silently dropped): on a typical
// capture that is run index 0 -- the first typed key -- in every run of both arms, which is why the
// rows below are indices 1..7 and why the THIRD row is the one the frame-posted/mirror-revision
// split was written for. A stage the capture does not contain is reported as null ('not measured'),
// never as 0.

const fs = require('node:fs');

const SLOW_MS = 25;
const STAGE_PREFIX = '[typing-burst-stages]';
// The first-wins stamp the method excludes: it can be written before the frame it describes
// ships, so a naive time-ordered walk would score a negative or spurious gap against it.
const GAP_EXCLUDED_STAGES = new Set(['emit-offered']);

function median(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(value * 100) / 100;
}

function stageAt(stages, stage) {
  const at = Number(stages?.[stage]?.at);
  return Number.isFinite(at) ? at : null;
}

function delta(stages, from, to) {
  const a = stageAt(stages, from);
  const b = stageAt(stages, to);
  return a === null || b === null ? null : b - a;
}

// The method: order the PRESENT stages by their own timestamps, drop the excluded
// first-wins ones, and take the single largest consecutive step. Ties keep the earlier pair.
function largestGapClass(stages) {
  const present = Object.entries(stages || {})
    .filter(([stage, record]) => !GAP_EXCLUDED_STAGES.has(stage) && Number.isFinite(Number(record?.at)))
    .map(([stage, record]) => [stage, Number(record.at)])
    .sort((a, b) => a[1] - b[1]);
  let best = null;
  for (let i = 1; i < present.length; i++) {
    const gap = present[i][1] - present[i - 1][1];
    if (gap < 0) continue;
    if (!best || gap > best[0]) best = [gap, `${present[i - 1][0]}->${present[i][0]}`];
  }
  return best;
}

function bump(counts, key, by = 1) {
  counts[key] = (counts[key] || 0) + by;
}

function readRunsFromLines(text, source) {
  const runs = [];
  const skipped = [];
  let lineNumber = 0;
  for (const line of text.split('\n')) {
    lineNumber += 1;
    const at = line.indexOf(STAGE_PREFIX);
    if (at < 0) continue;
    const payload = line.slice(at + STAGE_PREFIX.length).trim();
    if (!payload) continue;
    let parsed = null;
    try {
      parsed = JSON.parse(payload);
    } catch (err) {
      // A truncated or interleaved line is reported, never silently dropped: a capture with a
      // missing run would otherwise read as a clean arm.
      skipped.push(`${source}:${lineNumber} (${err.message})`);
      continue;
    }
    if (parsed && typeof parsed === 'object') runs.push(parsed);
  }
  return { runs, skipped };
}

function loadCapture(inputPath) {
  const text = fs.readFileSync(inputPath, 'utf8').replace(/\r\n/g, '\n');
  let parsedWhole = null;
  try {
    parsedWhole = JSON.parse(text);
  } catch (err) {
    // expected: not an evidence JSON -- fall through to the [typing-burst-stages] line reader.
    parsedWhole = null;
  }
  if (parsedWhole && typeof parsedWhole === 'object' && parsedWhole.runs
      && typeof parsedWhole.runs === 'object') {
    const arms = Object.entries(parsedWhole.runs)
      .map(([name, runs]) => [name, Array.isArray(runs) ? runs : []]);
    return { mode: 'evidence', arms, skippedLines: [] };
  }
  const { runs, skipped } = readRunsFromLines(text, inputPath);
  const grouped = new Map();
  for (const run of runs) {
    const arm = String(run.variant || 'run');
    if (!grouped.has(arm)) grouped.set(arm, []);
    grouped.get(arm).push(run);
  }
  return { mode: 'stage-lines', arms: Array.from(grouped.entries()), skippedLines: skipped };
}

function analyzeArm(name, runs) {
  const perKey = new Map(); // index -> accumulator (post-burst samples only)
  const excludedByIndex = new Map(); // index -> in-burst sample count
  let classBExcludedTotal = 0;
  const mainSpansByKey = new Map(); // index -> Map(name -> count) over that key's SLOW samples
  const mainSpansAll = new Map();

  for (const run of runs) {
    const frameStartAt = Number(run?.frameStartAt);
    const frameDoneAt = Number(run?.frameDoneAt);
    const hasFrameWindow = Number.isFinite(frameStartAt) && Number.isFinite(frameDoneAt);
    const keys = Array.isArray(run?.keys) ? run.keys : [];
    keys.forEach((key, position) => {
      const index = Number.isInteger(key?.index) ? key.index : position;
      const stages = key?.stages && typeof key.stages === 'object' ? key.stages : {};

      // A key typed while the burst's synchronized frame was open is EXCLUDED -- the
      // coalescer is holding that frame by design, so none of its legs are evidence about the
      // post-burst 96 ms. Counted, then skipped.
      const keydownAt = stageAt(stages, 'browser-keydown');
      if (hasFrameWindow && keydownAt !== null && keydownAt >= frameStartAt && keydownAt <= frameDoneAt) {
        excludedByIndex.set(index, (excludedByIndex.get(index) || 0) + 1);
        classBExcludedTotal += 1;
        return;
      }

      if (!perKey.has(index)) {
        perKey.set(index, {
          index, samples: 0, n: 0, slowSamples: 0, kdToMr: [], gapClasses: {}, slowGapClasses: {},
          fpToFa: [], faToMr: [], hpToWr: [], hpToPo: [],
        });
      }
      const acc = perKey.get(index);
      acc.samples += 1;

      const kdToMr = delta(stages, 'browser-keydown', 'mirror-revision');
      const slow = kdToMr !== null && kdToMr > SLOW_MS;
      if (kdToMr !== null) {
        acc.n += 1;
        acc.kdToMr.push(kdToMr);
      }
      const gap = largestGapClass(stages);
      if (gap) {
        bump(acc.gapClasses, gap[1]);
        if (slow) {
          acc.slowSamples += 1;
          bump(acc.slowGapClasses, gap[1]);
        }
      }

      const fpToFa = delta(stages, 'frame-posted', 'frame-arrived');
      if (fpToFa !== null) acc.fpToFa.push(fpToFa);
      const faToMr = delta(stages, 'frame-arrived', 'mirror-revision');
      if (faToMr !== null) acc.faToMr.push(faToMr);
      const hpToWr = delta(stages, 'host-pty-data', 'worker-received');
      if (hpToWr !== null) acc.hpToWr.push(hpToWr);
      const hpToPo = delta(stages, 'host-pty-data', 'pty-output');
      if (hpToPo !== null) acc.hpToPo.push(hpToPo);

      const spans = stages['frame-arrived']?.mainSpans;
      if (Array.isArray(spans)) {
        for (const span of spans) {
          if (!span || typeof span.name !== 'string' || !span.name) continue;
          bump(mainSpansAll, span.name);
          if (slow) {
            if (!mainSpansByKey.has(index)) mainSpansByKey.set(index, new Map());
            bump(mainSpansByKey.get(index), span.name);
          }
        }
      }
    });
  }

  const keys = Array.from(perKey.values()).sort((a, b) => a.index - b.index).map(acc => ({
    index: acc.index,
    key: acc.index + 1,
    samples: acc.samples,
    n: acc.n,
    slow: acc.slowSamples,
    medianKdToMirrorRevisionMs: median(acc.kdToMr),
    gapClasses: acc.gapClasses,
    slowGapClasses: acc.slowGapClasses,
    medianFramePostedToFrameArrivedMs: median(acc.fpToFa),
    medianFrameArrivedToMirrorRevisionMs: median(acc.faToMr),
    medianHostPtyDataToWorkerReceivedMs: median(acc.hpToWr),
    medianHostPtyDataToPtyOutputMs: median(acc.hpToPo),
  }));

  const rank = (counts) => Object.entries(counts || {})
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([span, count]) => ({ name: span, count }));

  // "what was main running meanwhile" is asked of the THIRD reported key -- the first
  // post-burst key on a compact-burst capture (see this file's header), i.e. the one the split was
  // written for. `thirdKeyIndex` is reported so the choice is never implicit.
  const thirdKeyIndex = keys.length >= 3 ? keys[2].index : null;

  return {
    arm: name,
    runs: runs.length,
    keys,
    classBExcludedTotal,
    excludedKeys: Array.from(excludedByIndex, ([index, count]) => ({ index, samples: count }))
      .sort((a, b) => a.index - b.index),
    thirdKeyIndex,
    mainSpansTopNamesForSlowKey3: rank(mainSpansByKey.get(thirdKeyIndex)),
    mainSpansTopNames: rank(mainSpansAll),
  };
}

function renderReport(report) {
  const lines = ['{'];
  lines.push(` "input": ${JSON.stringify(report.input)},`);
  lines.push(` "mode": ${JSON.stringify(report.mode)},`);
  if (report.skippedLines.length) {
    lines.push(` "skippedLines": ${JSON.stringify(report.skippedLines)},`);
  }
  lines.push(' "arms": {');
  report.arms.forEach((arm, armIndex) => {
    lines.push(`  ${JSON.stringify(arm.arm)}: {`);
    lines.push(`   "runs": ${arm.runs},`);
    lines.push(`   "classBExcludedTotal": ${arm.classBExcludedTotal},`);
    lines.push(`   "excludedKeys": ${JSON.stringify(arm.excludedKeys)},`);
    lines.push(`   "thirdKeyIndex": ${JSON.stringify(arm.thirdKeyIndex)},`);
    lines.push(`   "mainSpansTopNamesForSlowKey3": ${JSON.stringify(arm.mainSpansTopNamesForSlowKey3)},`);
    lines.push(`   "mainSpansTopNames": ${JSON.stringify(arm.mainSpansTopNames)},`);
    lines.push('   "keys": {');
    arm.keys.forEach((key, keyIndex) => {
      lines.push(`    ${JSON.stringify(String(key.index))}: ${JSON.stringify(key)}${keyIndex === arm.keys.length - 1 ? '' : ','}`);
    });
    lines.push('   }');
    lines.push(`  }${armIndex === report.arms.length - 1 ? '' : ','}`);
  });
  lines.push(' }');
  lines.push('}');
  return lines.join('\n');
}

function main(argv) {
  const inputPath = argv[0];
  if (!inputPath) {
    process.stderr.write('usage: node tests/rendering/analyze-compact-burst-stages.js <evidence.json | stage-lines.txt>\n');
    return 2;
  }
  const capture = loadCapture(inputPath);
  const report = {
    input: inputPath,
    mode: capture.mode,
    skippedLines: capture.skippedLines,
    arms: capture.arms.map(([name, runs]) => analyzeArm(name, runs)),
  };
  process.stdout.write(`${renderReport(report)}\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { loadCapture, analyzeArm, largestGapClass, median, renderReport, SLOW_MS };
