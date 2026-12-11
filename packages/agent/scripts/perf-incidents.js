#!/usr/bin/env node
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { parseIncidentLogs } = require('../lib/incident-log-parser');
const { strFlag } = require('../lib/env-flags');
const { getDataDir } = require('../lib/ctm-data-dir.js');

async function main(argv = process.argv.slice(2)) {
  const options = {};
  const files = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--generation') options.generation = argv[++index];
    else if (arg === '--role') options.role = argv[++index];
    else if (arg === '--db-identity') options.dbIdentity = argv[++index];
    else files.push(path.resolve(arg));
  }
  if (!files.length) {
    // MEMDA_DATA_DIR first (memda's own override), then the canonical resolver
    // for the HOME-based default.
    const directory = path.join(strFlag('MEMDA_DATA_DIR', '') || getDataDir(), 'perf-incidents');
    const entries = await fs.readdir(directory, { withFileTypes: true });
    files.push(...entries.filter((entry) => entry.isFile() && entry.name.includes('.jsonl')).map((entry) => path.join(directory, entry.name)));
  }
  process.stdout.write(`${JSON.stringify(await parseIncidentLogs(files, options), null, 2)}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { main };
