'use strict';

// packages/agent/lib/ctm-data-dir.js: the same precedence CTM uses
// (packages/ctm/lib/data-dir.js:17-21), evaluated on an EXPLICIT env object.
//
// process.env is never touched here — every case passes its own env.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { resolveCtmDataDir } = require('../lib/ctm-data-dir');

describe('resolveCtmDataDir mirrors CTM\'s data-dir precedence', () => {
  it('prefers CTM_DATA_DIR over MEMDA_DATA_DIR', () => {
    assert.equal(resolveCtmDataDir({ CTM_DATA_DIR: '/a', MEMDA_DATA_DIR: '/b' }), '/a');
  });

  it('falls back to MEMDA_DATA_DIR when CTM_DATA_DIR is unset', () => {
    assert.equal(resolveCtmDataDir({ MEMDA_DATA_DIR: '/b' }), '/b');
  });

  it('falls back to <HOME>/.memda/data when neither override is set', () => {
    assert.equal(resolveCtmDataDir({ HOME: '/h' }), path.join('/h', '.memda', 'data'));
  });

  it('treats a whitespace-only CTM_DATA_DIR as unset', () => {
    assert.equal(resolveCtmDataDir({ CTM_DATA_DIR: '  ', HOME: '/h' }), path.join('/h', '.memda', 'data'));
  });

  it('treats an empty CTM_DATA_DIR as unset and still honours MEMDA_DATA_DIR', () => {
    assert.equal(resolveCtmDataDir({ CTM_DATA_DIR: '', MEMDA_DATA_DIR: '/b' }), '/b');
  });

  it('resolves a relative override against the cwd', () => {
    assert.equal(resolveCtmDataDir({ CTM_DATA_DIR: 'rel/data' }), path.resolve('rel/data'));
  });

  it('trims surrounding whitespace off the override', () => {
    assert.equal(resolveCtmDataDir({ CTM_DATA_DIR: '  /a  ' }), '/a');
  });
});
