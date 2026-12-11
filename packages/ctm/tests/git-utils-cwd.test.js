'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { git } = require('../git-utils');

test('git refuses a missing cwd instead of inheriting the CTM process directory', async () => {
  await assert.rejects(
    git('', ['rev-parse', '--show-toplevel']),
    /git cwd is required/
  );
});
