#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { buildWsSchema, renderWsSchemaMarkdown } = require('../packages/shared/protocol/ws-schema');

const root = path.resolve(__dirname, '..', 'packages', 'ctm');
const table = JSON.parse(fs.readFileSync(path.join(root, 'protocol', 'message-table.json'), 'utf8'));
const schema = buildWsSchema(table);
fs.writeFileSync(path.join(root, 'protocol', 'ws-schema.json'), `${JSON.stringify(schema, null, 2)}\n`);
fs.writeFileSync(path.join(root, 'protocol', 'ws-schema.md'), renderWsSchemaMarkdown(schema));
process.stdout.write(`[generate-ws-schema] wrote ${Object.keys(schema.messages).length} registered messages\n`);
