#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { auditReviewHtml } = require('../lib/review-contract-audit');

const root = path.join(__dirname, '..');
const configPath = process.argv[2] || path.join(root, 'lint/review-empty-render.config.json');
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const file = path.resolve(root, config.file);
const violations = auditReviewHtml(fs.readFileSync(file, 'utf8'), config);
const ceiling = Math.max(0, Number(config.maxViolations) || 0);
if (violations.length > ceiling) {
  for (const violation of violations) console.error(`${config.file}:${violation.line}: ${violation.message}`);
  console.error(`review-empty-render-lint: ${violations.length} violation(s), ceiling ${ceiling}`);
  process.exit(1);
}
console.log(`review-empty-render-lint: ok (${violations.length}/${ceiling})`);
