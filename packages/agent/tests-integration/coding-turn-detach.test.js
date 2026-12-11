'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');

const { ForegroundContract } = require('../lib/foreground-contract');
const previousEmbeddedBrainOverride = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
const { _runCodingTurnDetached } = require('../api-memda');
if (previousEmbeddedBrainOverride == null) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbeddedBrainOverride;

it('runs the coding controller outside the foreground request scope', async () => {
  const contract = new ForegroundContract({ mode: 'throw' });
  const controller = {
    async runTurn() {
      return contract.runSync('sync_io', 'deep-agent-read', () => ({
        ok: true,
        foreground: contract.isForeground(),
      }));
    },
  };

  const result = await contract.runForeground('http.POST./api/memda/coding/turn', () => (
    _runCodingTurnDetached(contract, controller, { message: 'work' }, {})
  ));

  assert.deepEqual(result, { ok: true, foreground: false });
  assert.equal(contract.snapshot().violation_recorded, 0);
});
