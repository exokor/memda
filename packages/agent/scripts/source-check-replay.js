#!/usr/bin/env node
'use strict';

// The
// live-judge replay: run the REAL model through memory/source-check-run.js's `runSourceCheck` over one
// saved corpus and one draft, N times, and print one JSON line per run.
//
// It is NOT part of any test tier: no test requires it, and it is never run by the gate. It exists so a
// human can replay the check over committed fixtures (--dry) or once-honest drafts (the real model)
// and read the numbers.
//
// Privacy: by default it prints COUNTS ONLY - a status, per-code finding counts, a blocking count, a
// quote returned/verified tally, an unused-fact count and a duration. No draft text and no source text
// is printed. `--show` is the explicit opt-out: it prints each finding's claim and quote (draft and
// source text) for a human who asked for it.
//
// Usage:
//   node packages/agent/scripts/source-check-replay.js --corpus <corpus.json> --draft <draft.txt> [options]
//   node packages/agent/scripts/source-check-replay.js --help
//
// Options:
//   --corpus <file>   the saved corpus response (JSON)
//   --draft <file>    the draft to check (text)
//   --runs <n>        how many times to run it (default 1)
//   --dry <file>      use a canned judge reply (JSON: an object or the reply string) instead of the real model
//   --show            also print each finding's claim and quote (the only text output)
//   --help            print this usage and exit 0
//
// Exit code 0 normally; 2 when the arguments are wrong (a missing --corpus/--draft, an unreadable
// file, a bad --runs). The check's own outcome never changes the exit code: a `corpus_unavailable`
// or `judge_unavailable` status is a printed result, not a script failure.

const fs = require('node:fs');
const path = require('node:path');

const USAGE = `Usage: node packages/agent/scripts/source-check-replay.js --corpus <corpus.json> --draft <draft.txt> [options]

Run the real-model source-fidelity check over one saved corpus + draft and print one JSON line
per run. Counts only: no draft or source text is printed unless --show is given. Not part of any
test tier.

Options:
  --corpus <file>   the saved corpus response (JSON)
  --draft <file>    the draft to check (text)
  --runs <n>        how many times to run it (default 1)
  --dry <file>      use a canned judge reply (JSON object or reply string) instead of the real model
  --show            also print each finding's claim and quote (text output)
  --help            print this usage and exit 0
`;

function fail(message) {
  process.stderr.write(`source-check-replay: ${message}\n\n${USAGE}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = { corpus: '', draft: '', runs: 1, dry: '', show: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--show') { options.show = true; continue; }
    if (arg === '--corpus' || arg === '--draft' || arg === '--dry' || arg === '--runs') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) fail(`${arg} needs a value`);
      i += 1;
      if (arg === '--corpus') options.corpus = value;
      else if (arg === '--draft') options.draft = value;
      else if (arg === '--dry') options.dry = value;
      else {
        const runs = Number(value);
        if (!Number.isInteger(runs) || runs < 1) fail(`--runs must be a positive integer (got ${value})`);
        options.runs = runs;
      }
      continue;
    }
    fail(`unknown argument ${arg}`);
  }
  return options;
}

function readText(file, label) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    fail(`could not read ${label} ${file}: ${error.code || error.message}`);
    return '';
  }
}

/** A canned judge reply: an object is re-serialized, a bare string is the reply text itself. */
function readDryReply(file) {
  const raw = readText(file, '--dry reply');
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
  } catch {
    // expected: a file that already holds the raw reply text, not JSON
    return raw;
  }
}

/** The counts-only summary of one run. Never carries draft, claim or source text. */
function summarize(index, evidence, ms) {
  const findings = Array.isArray(evidence.findings) ? evidence.findings : [];
  const byCode = {};
  for (const finding of findings) {
    const code = String(finding.code || 'unknown');
    byCode[code] = (byCode[code] || 0) + 1;
  }
  return {
    run: index,
    status: evidence.status,
    ms,
    findings: byCode,
    blocking: findings.filter((finding) => finding.severity === 'blocking').length,
    quotes: {
      returned: findings.filter((finding) => String(finding.quote || '').length > 0).length,
      verified: findings.filter((finding) => finding.quote_verified === true).length,
    },
    unused: Array.isArray(evidence.unused_source_facts) ? evidence.unused_source_facts.length : 0,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { process.stdout.write(USAGE); return; }
  if (!options.corpus) fail('--corpus is required');
  if (!options.draft) fail('--draft is required');

  const corpus = JSON.parse(readText(options.corpus, '--corpus'));
  const draft = readText(options.draft, '--draft');
  const dryReply = options.dry ? readDryReply(options.dry) : '';

  // Loaded lazily so `--help` never pulls in the brain/model client.
  const { runSourceCheck } = require('../memory/source-check-run');

  const deps = { fetchCorpus: async () => corpus };
  if (options.dry) deps.complete = async () => dryReply;

  for (let run = 1; run <= options.runs; run += 1) {
    const started = Date.now();
    const evidence = await runSourceCheck({ draft, callerSessionId: 'replay', deps });
    const line = summarize(run, evidence, Date.now() - started);
    process.stdout.write(`${JSON.stringify(line)}\n`);
    if (options.show) {
      for (const finding of Array.isArray(evidence.findings) ? evidence.findings : []) {
        process.stdout.write(`${JSON.stringify({
          run,
          code: finding.code,
          severity: finding.severity,
          disputed: finding.disputed === true,
          quote_verified: finding.quote_verified === true,
          claim: finding.claim,
          quote: finding.quote,
        })}\n`);
      }
    }
  }
}

module.exports = { parseArgs, summarize };

if (require.main === module) {
  main().catch((error) => {
    // REPORT: an unexpected failure is a script failure (not a check status), so it is a non-zero exit
    // with the error class only - never a stack that could carry file contents.
    process.stderr.write(`source-check-replay: failed (${error && (error.code || error.name) ? String(error.code || error.name) : 'Error'})\n`);
    process.exit(2);
  });
}
