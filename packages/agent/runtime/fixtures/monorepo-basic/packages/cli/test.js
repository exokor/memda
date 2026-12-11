'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { listCommand, addCommand, validateCommand } = require('./commands');

describe('cli/commands', () => {
  it('list returns table output by default', () => {
    const output = listCommand();
    assert.ok(output.includes('Widget'));
    assert.ok(output.includes('Gadget'));
    assert.ok(output.includes('id'));
  });

  it('list returns JSON when format=json', () => {
    const output = listCommand({ format: 'json' });
    const parsed = JSON.parse(output);
    assert.ok(Array.isArray(parsed));
    assert.ok(parsed.length >= 3);
  });

  it('add creates an item with slug', () => {
    const result = addCommand('Super Gizmo');
    assert.ok(result.item);
    assert.equal(result.item.title, 'Super Gizmo');
    assert.equal(result.item.slug, 'super-gizmo');
    assert.ok(result.item.createdAt);
  });

  it('add rejects empty title', () => {
    const result = addCommand('');
    assert.ok(result.error);
  });

  it('validate identifies valid/invalid emails', () => {
    assert.equal(validateCommand('email', 'a@example.com').valid, true);
    assert.equal(validateCommand('email', 'bad').valid, false);
  });

  it('validate identifies valid/invalid URLs', () => {
    assert.equal(validateCommand('url', 'https://x.com').valid, true);
    assert.equal(validateCommand('url', 'nope').valid, false);
  });
});
