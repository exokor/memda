#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const forbidden = /keyframe-req-dropped[\s\S]{0,240}?reason:\s*['"]throttled['"]/;

if (forbidden.test(server)) {
  console.error('keyframe admission lint failed: throttled keyframe requests must coalesce onto a scheduled grant');
  process.exit(1);
}

console.log('keyframe admission lint passed');
