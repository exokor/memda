'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

const { parseTemplateFields, substituteTemplate } = require('../public/js/prompt-reuse.js');

describe('parseTemplateFields', () => {
  it('parses plain, default, and choice fields in order', () => {
    assert.deepStrictEqual(
      parseTemplateFields('Review {{file}} on {{branch|main,dev}} as {{role:engineer}}'),
      [
        { name: 'file', default: '', choices: null },
        { name: 'branch', default: 'main', choices: ['main', 'dev'] },
        { name: 'role', default: 'engineer', choices: null },
      ]
    );
  });
  it('dedupes repeated names (first definition wins)', () => {
    assert.deepStrictEqual(
      parseTemplateFields('{{file}} again {{file}}'),
      [{ name: 'file', default: '', choices: null }]
    );
  });
  it('ignores the {{cursor}} marker', () => {
    assert.deepStrictEqual(parseTemplateFields('a {{cursor}} b'), []);
  });
  it('returns [] when there are no fields', () => {
    assert.deepStrictEqual(parseTemplateFields('no fields, just @file and !`ls`'), []);
  });
});

describe('substituteTemplate', () => {
  it('fills provided values', () => {
    assert.strictEqual(substituteTemplate('Hi {{name}}', { name: 'Al' }), 'Hi Al');
  });
  it('falls back to the field default', () => {
    assert.strictEqual(substituteTemplate('Hi {{name:there}}', {}), 'Hi there');
    assert.strictEqual(substituteTemplate('on {{branch|main,dev}}', {}), 'on main');
  });
  it('resolves {date} from ctx.now', () => {
    assert.strictEqual(
      substituteTemplate('date {date}', {}, { now: new Date('2026-06-23T12:00:00Z') }),
      'date 2026-06-23'
    );
  });
  it('resolves {clipboard} from ctx.clipboard', () => {
    assert.strictEqual(substituteTemplate('clip {clipboard}', {}, { clipboard: 'XYZ' }), 'clip XYZ');
  });
  it('leaves agent-native tokens (@file, !`cmd`) untouched', () => {
    assert.strictEqual(substituteTemplate('see @CLAUDE.md and !`git diff`', {}), 'see @CLAUDE.md and !`git diff`');
  });
  it('strips the {{cursor}} marker', () => {
    assert.strictEqual(substituteTemplate('a{{cursor}}b', {}), 'ab');
  });
});
