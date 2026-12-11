#!/usr/bin/env node
'use strict';

const fs = require('fs');
const { analyzeShadow } = require('../lib/lifecycle-r2-analysis');

const inputPath = process.argv[2];
if (!inputPath) {
  console.error('Usage: lifecycle-shadow-report.js <lifecycle-diagnostics.json>');
  process.exit(2);
}
const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
process.stdout.write(`${JSON.stringify(analyzeShadow(input), null, 2)}\n`);
