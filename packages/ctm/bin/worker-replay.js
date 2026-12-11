#!/usr/bin/env node
'use strict';

// CLI wrapper for lib/worker-replay-lib.js --
// reads a Claude Code transcript, builds one Anthropic Messages request per
// (turn, setting, sample), streams it through a /ctm-dev proxy route, and writes the
// per-turn rows (replay-<label>.jsonl) plus the per-setting summary table
// (replay-<label>.md). See lib/worker-replay-lib.js for the pure parsing/building/
// rendering logic this CLI drives; this file owns only argv->exit-code wiring, file
// IO, and the HTTP legs.
//
// node bin/worker-replay.js --transcript <path.jsonl> --port <dev CTM proxy port>
//   --route <alias> --model <served name> [--settings 'default,medium,low,mintools']
//   [--out <dir>] [--turns 0-21] [--samples N=1] [--effort-via proxy]
//
// Auth: ANTHROPIC_AUTH_TOKEN environment variable only, never argv -- this is the
// same variable the worker itself is launched with (lib/create/resolve-launch-params.js).

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const lib = require('../lib/worker-replay-lib');

async function sendTurn({ url, token, body }) {
  const start = Date.now();
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(`transport error POSTing ${url}: ${err && err.message}`);
  }
  if (!res.ok) {
    // expected: an error response body may be empty or unreadable -- the status
    // code alone is still enough to report a transport failure below.
    const text = await res.text().catch(() => '');
    throw new Error(`transport error: upstream returned ${res.status}${text ? ` ${text}` : ''}`);
  }
  const decoder = new TextDecoder();
  let fullText = '';
  let ttftMs = null;
  for await (const chunk of res.body) {
    if (ttftMs === null) ttftMs = Date.now() - start;
    fullText += decoder.decode(chunk, { stream: true });
  }
  fullText += decoder.decode();
  const wallMs = Date.now() - start;
  return { fullText, ttftMs, wallMs };
}

// Never calls process.exit() itself -- returns {code, error?, ...} so it can be driven
// in-process by tests (no child_process spawn required to exercise every exit path;
// spawning a real subprocess from *.test.js would also misclassify this unit-tier file
// as integration-shaped under tools/classify-test-tier.js's SPAWN_CALL_RE signal). Only
// the require.main===module block below translates the result into a real exit code.
async function main(argv) {
  let opts;
  try {
    opts = lib.parseArgv(argv);
  } catch (err) {
    return { code: 1, error: err.message };
  }

  let transcriptText;
  try {
    transcriptText = fs.readFileSync(opts.transcript, 'utf8');
  } catch (err) {
    return { code: 1, error: `cannot read --transcript "${opts.transcript}": ${err.message}` };
  }

  const allTurns = lib.parseTranscript(transcriptText);
  const turns = lib.filterTurnsByRange(allTurns, opts.turnsRange);
  const mintoolsNames = lib.collectToolUseNames(allTurns);

  // Precompute every (setting, turn) request plan (no network) and run the
  // churn check before sending anything -- a churn is a fatal "this bench is
  // invalid" outcome, not something worth spending live API calls to discover.
  const plans = [];
  for (const setting of opts.settings) {
    for (const turn of turns) {
      const built = lib.buildRequestForTurn(turn, setting, { model: opts.model, mintoolsNames });
      plans.push({ turn, setting, ...built });
    }
  }
  const churn = lib.checkToolChurn(plans.map((p) => ({ setting: p.setting.label, turn: p.turn.n, n_tools: p.nTools })));
  if (churn) {
    return {
      code: 2,
      error: `tool-set churn: setting "${churn.setting}" turn ${churn.turnA} sent ${churn.nToolsA} tools, `
        + `turn ${churn.turnB} sent ${churn.nToolsB} -- the tool set must not change between consecutive turns under one setting`,
    };
  }

  // Same variable the worker itself is launched with -- see the header comment.
  const token = process.env.ANTHROPIC_AUTH_TOKEN || '';
  const url = lib.buildRequestUrl(opts.port, opts.route);
  const rows = [];
  for (const plan of plans) {
    for (let sample = 0; sample < opts.samples; sample += 1) {
      let sent;
      try {
        sent = await sendTurn({ url, token, body: plan.body });
      } catch (err) {
        return { code: 1, error: err.message };
      }
      const events = lib.parseAnthropicSseEvents(sent.fullText);
      const summary = lib.summarizeAnthropicEvents(events);
      rows.push(lib.buildRow({
        turn: plan.turn,
        setting: plan.setting,
        nTools: plan.nTools,
        timing: { ttftMs: sent.ttftMs, wallMs: sent.wallMs },
        summary,
      }));
    }
  }

  const outDir = opts.outDir || path.join(os.tmpdir(), 'worker-replay-out');
  fs.mkdirSync(outDir, { recursive: true });
  const label = opts.route;
  const jsonlPath = path.join(outDir, `replay-${label}.jsonl`);
  const mdPath = path.join(outDir, `replay-${label}.md`);
  fs.writeFileSync(jsonlPath, rows.length ? `${rows.map((r) => JSON.stringify(r)).join('\n')}\n` : '');
  fs.writeFileSync(mdPath, `${lib.renderReplayMarkdown(rows)}\n`);
  return { code: 0, jsonlPath, mdPath, rows: rows.length };
}

if (require.main === module) {
  main(process.argv.slice(2)).then((result) => {
    if (result.error) process.stderr.write(`worker-replay: ${result.error}\n`);
    else process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.code;
  }).catch((err) => {
    process.stderr.write(`worker-replay: ${err && err.stack ? err.stack : err}\n`);
    process.exitCode = 1;
  });
}

module.exports = { main, sendTurn };
