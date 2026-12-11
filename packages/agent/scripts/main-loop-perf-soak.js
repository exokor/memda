#!/usr/bin/env node
'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { parseDuration, runPerformanceSoak } = require('../lib/performance-soak');

const args = process.argv.slice(2);
const value = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
};
const has = (name) => args.includes(name);

async function main() {
  const baseUrl = value('--base-url');
  if (!baseUrl) throw new Error('--base-url is required');
  const duration = value('--duration') || (has('--memory') ? '8h' : has('--smoke') ? '10s' : '60m');
  const report = await runPerformanceSoak({
    baseUrl,
    durationMs: parseDuration(duration, 60 * 60 * 1000),
    requestTimeoutMs: parseDuration(value('--request-timeout') || '2s', 2000),
    walPath: value('--wal-path') || null,
    allowPrimaryReadOnly: has('--allow-primary-read-only'),
  });
  const output = `${JSON.stringify(report, null, 2)}\n`;
  const outputPath = value('--output');
  if (outputPath) {
    await fsp.mkdir(path.dirname(path.resolve(outputPath)), { recursive: true });
    await fsp.writeFile(path.resolve(outputPath), output, 'utf8');
  }
  process.stdout.write(output);
  if (has('--enforce') && !report.passed) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
