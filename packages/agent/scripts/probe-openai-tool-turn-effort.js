#!/usr/bin/env node
'use strict';

// One-shot evidence probe for the
// OpenAI tool-turn `reasoning_effort` matrix. Sends four exact request
// bodies to a real Portkey-routed model_providers row via the OpenAI SDK,
// bypassing packages/agent/llm/openai.js entirely so the probe controls the exact
// body on the wire. Read-only against the DB copy; never writes to it.
//
// Usage:
//   node packages/agent/scripts/probe-openai-tool-turn-effort.js \
//     --db <path-to-brain-db-copy> --row <provider_row_id> --model <model_id> \
//     [--out <log path>]
// (prefix with your notarized node bin dir on PATH if node itself needs it)
//
// Never run against a real/live brain DB or a real network call from an
// automated context — this script is meant to be run by hand by the person
// investigating the OpenAI tool+reasoning_effort rejection, against a throwaway
// copy of the brain DB.

const path = require('node:path');
const fs = require('node:fs');

const MEMDA_ROOT = path.resolve(__dirname, '..');

const USAGE = `Usage: node probe-openai-tool-turn-effort.js --db <path> --row <id> --model <model_id> [--out <path>] [--slug <slug>] [--base-url <url>]

Sends a 3x1 matrix (tool + no/none/medium reasoning_effort) plus one control
cell (no tools + medium reasoning_effort) to the OpenAI-compatible endpoint
built from a model_providers row, and prints one result line per cell.

Options:
  --db        Path to a (copy of the) brain SQLite DB. Opened read-only.
  --row       model_providers.id to probe.
  --model     Model id to send on the wire (e.g. gpt-5.4).
  --out       Log file to append results to (default:
              ${path.join(MEMDA_ROOT, 'tests', '.deflake', 'portkey-followups.log')})
  --slug      Portkey integration slug. When the row is a bare gateway
              credential row (no x-portkey-provider header stored yet), sets
              customHeaders['x-portkey-provider'] = '@<slug>' on top of
              portkeyRequestHeaders(row) — only if that header is absent.
  --base-url  Overrides row.base_url for the SDK baseURL. Passed through
              normalizePortkeyBaseUrl() when that export exists.
  --help      Print this message and exit 0.
`;

function parseArgs(argv) {
  const out = { db: null, row: null, model: null, out: null, slug: null, baseUrl: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      out.help = true;
    } else if (arg === '--db') {
      out.db = argv[++i];
    } else if (arg === '--row') {
      out.row = argv[++i];
    } else if (arg === '--model') {
      out.model = argv[++i];
    } else if (arg === '--out') {
      out.out = argv[++i];
    } else if (arg === '--slug') {
      out.slug = argv[++i];
    } else if (arg === '--base-url') {
      out.baseUrl = argv[++i];
    }
  }
  return out;
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 2;
  return false;
}

// Mirrors packages/agent/chat.js _providerConfigFromRegistryRow's Portkey path
// (chat.js:975-1010): apiKey from the row's own stored key, baseUrl from the
// row, customHeaders from portkeyRequestHeaders(row). Does not invent fields.
//
// Two probe-only overrides (not part of the mirrored runtime path): when the
// live DB only has a bare gateway credential row (no portkey-int-* row yet,
// so no stored x-portkey-provider header), --slug lets the probe address a
// specific integration by adding that header on top of
// portkeyRequestHeaders(row) — but only if the row did not already carry
// one; and --base-url lets the probe override row.base_url outright.
function providerConfigFromRow(row, portkeyRequestHeaders, { slug, baseUrl, normalizePortkeyBaseUrl } = {}) {
  const config = {};
  if (row.api_key_encrypted) config.apiKey = row.api_key_encrypted;
  if (row.base_url) config.baseUrl = row.base_url;
  if (baseUrl) {
    config.baseUrl = typeof normalizePortkeyBaseUrl === 'function' ? normalizePortkeyBaseUrl(baseUrl) : baseUrl;
  }
  const customHeaders = { ...portkeyRequestHeaders(row) };
  if (slug && !customHeaders['x-portkey-provider']) {
    customHeaders['x-portkey-provider'] = `@${slug}`;
  }
  if (Object.keys(customHeaders).length > 0) config.customHeaders = customHeaders;
  return config;
}

// Mirrors packages/agent/llm/openai.js:28-46's client construction.
function buildClient(OpenAI, config) {
  const { apiKey, baseUrl, customHeaders } = config;
  return new OpenAI({
    apiKey,
    ...(baseUrl ? { baseURL: baseUrl } : {}),
    ...(customHeaders && typeof customHeaders === 'object' && Object.keys(customHeaders).length > 0
      ? { defaultHeaders: customHeaders }
      : {}),
  });
}

const NOOP_TOOL = {
  type: 'function',
  function: {
    name: 'noop',
    description: 'no-op',
    parameters: { type: 'object', properties: {} },
  },
};

const MESSAGES = [{ role: 'user', content: 'Reply with exactly the word ok' }];

function buildCells(model) {
  const base = {
    model,
    messages: MESSAGES,
    max_completion_tokens: 16,
  };
  return [
    {
      name: 'tool_no_effort',
      params: { ...base, tools: [NOOP_TOOL] },
    },
    {
      name: 'tool_effort_none',
      params: { ...base, tools: [NOOP_TOOL], reasoning_effort: 'none' },
    },
    {
      name: 'tool_effort_medium',
      params: { ...base, tools: [NOOP_TOOL], reasoning_effort: 'medium' },
    },
    {
      name: 'control_no_tool_effort_medium',
      params: { ...base, reasoning_effort: 'medium' },
    },
  ];
}

function truncate(value, length) {
  const str = value == null ? '' : String(value);
  return str.length > length ? str.slice(0, length) : str;
}

function firstTextFromResponse(data) {
  const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
  const content = choice && choice.message ? choice.message.content : '';
  return typeof content === 'string' ? content : '';
}

function formatResultLine(cellName, result) {
  const status = result.status == null ? 'ok' : String(result.status);
  const finish = result.finishReason || '';
  const text = truncate(result.text || '', 40);
  const errType = result.errType || '';
  const errParam = result.errParam || '';
  const errCode = result.errCode || '';
  const msg = truncate(result.message || '', 200);
  let line = `cell=${cellName} status=${status} finish=${finish} text=${text} err_type=${errType} err_param=${errParam} err_code=${errCode} msg=${msg}`;
  if (result.status == null) {
    const provider = result.portkeyProvider || '';
    const hasTraceId = Boolean(result.hasPortkeyTraceId);
    line += ` x-portkey-provider=${provider} x-portkey-trace-id-present=${hasTraceId}`;
  }
  return line;
}

async function runCell(client, params) {
  let responseHeaders = null;
  try {
    const { data, response } = await client.chat.completions.create(params).withResponse();
    responseHeaders = response && typeof response.headers === 'object' ? response.headers : null;
    const choice = Array.isArray(data.choices) ? data.choices[0] : null;
    return {
      status: null,
      finishReason: choice ? choice.finish_reason : '',
      text: firstTextFromResponse(data),
      portkeyProvider: headerValue(responseHeaders, 'x-portkey-provider'),
      hasPortkeyTraceId: Boolean(headerValue(responseHeaders, 'x-portkey-trace-id')),
    };
  } catch (err) {
    const body = err && err.error ? err.error : err;
    return {
      status: err && err.status != null ? err.status : (err && err.code) || 'error',
      finishReason: '',
      text: '',
      errType: (body && body.type) || (err && err.type) || '',
      errParam: (body && body.param) || (err && err.param) || '',
      errCode: (err && err.code) || '',
      message: (err && err.message) || String(err),
    };
  }
}

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  return headers[name] || '';
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (!args.db || !args.row || !args.model) {
    process.stderr.write(USAGE);
    fail('Missing required argument(s): --db, --row, and --model are all required.');
    return 2;
  }
  if (!fs.existsSync(args.db)) {
    fail(`--db path does not exist: ${args.db}`);
    return 2;
  }

  const Database = require(path.join(MEMDA_ROOT, '..', '..', 'node_modules', 'better-sqlite3'));
  const portkeyModule = require(path.join(MEMDA_ROOT, 'llm', 'portkey.js'));
  const { portkeyRequestHeaders, normalizePortkeyBaseUrl } = portkeyModule;

  let db;
  try {
    db = new Database(args.db, { readonly: true });
  } catch (err) {
    fail(`Failed to open --db read-only: ${err.message}`);
    return 2;
  }

  let row;
  try {
    row = db.prepare('SELECT * FROM model_providers WHERE id = ?').get(args.row);
  } catch (err) {
    fail(`Query against model_providers failed: ${err.message}`);
    return 2;
  } finally {
    db.close();
  }

  if (!row) {
    fail(`No model_providers row found for --row ${args.row}`);
    return 2;
  }

  const config = providerConfigFromRow(row, portkeyRequestHeaders, {
    slug: args.slug,
    baseUrl: args.baseUrl,
    normalizePortkeyBaseUrl,
  });
  const OpenAI = require(path.join(MEMDA_ROOT, '..', '..', 'node_modules', 'openai'));
  const client = buildClient(OpenAI, config);

  const cells = buildCells(args.model);
  const outPath = args.out || path.join(MEMDA_ROOT, 'tests', '.deflake', 'portkey-followups.log');
  const effectiveBaseUrl = config.baseUrl || '';
  const effectiveSlug = (config.customHeaders && config.customHeaders['x-portkey-provider']) || '';
  const logLines = [
    `## probe ${args.model} via ${args.row}`,
    `timestamp=${new Date().toISOString()} base_url=${effectiveBaseUrl} slug=${effectiveSlug}`,
  ];
  process.stdout.write(`${logLines[0]}\n${logLines[1]}\n`);

  for (const cell of cells) {
    const result = await runCell(client, cell.params);
    const line = formatResultLine(cell.name, result);
    process.stdout.write(`${line}\n`);
    logLines.push(line);
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.appendFileSync(outPath, `${logLines.join('\n')}\n`);

  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`Unexpected probe failure: ${err && err.stack ? err.stack : err}\n`);
      process.exitCode = 2;
    });
}

module.exports = { parseArgs, buildCells, providerConfigFromRow, formatResultLine };
