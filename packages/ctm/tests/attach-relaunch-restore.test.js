'use strict';

// Attach relaunch parity. The two HTTP attach sites live in server.js outside createProviderSession, so
// these are SOURCE pins over server.js’s text plus a behavioural check of the two pure helpers they
// compose. No server process, no PTY, no DB.
//

//   - the attach auto-restart relaunch is a RESTORE (`_isRestore: true`) that carries the attached
//          session's original created-at, mirroring lib/session-create/response.js:1180-1181, so that
//          provider-process replays the stored pin + effort for it.
//   - the initial attach spawn (`attachSpawnArgs`) replays the stored lead effort AFTER the pin,
//          with its own read failure mode (`lead-effort-read-failed`).
//   - server.js still has exactly ONE `applyLaunchModelPin(` call, and the persisted
//          `args: ['--resume', session_id],` literals keep their count.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S6: moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S6: moved apiAttachSession */;

// The literal whose count must not move: 4 occurrences -- the initial
// attach pin call (inline argv), the attached `session.args`, its startup task, and the auto-restart
// payload. The pinned/effort argv is never persisted, so this change must not add or remove one.
const RESUME_SESSION_ID_LITERAL = "args: ['--resume', session_id],";
const MEASURED_RESUME_LITERAL_COUNT = 4;

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

// Text strictly between two needles. Throws when either is missing or out of order, so a refactor
// that deletes the anchor fails loudly instead of vacuously matching the empty string.
function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.notEqual(start, -1, `missing anchor: ${startNeedle}`);
  const end = source.indexOf(endNeedle, start + startNeedle.length);
  assert.notEqual(end, -1, `missing anchor after ${startNeedle}: ${endNeedle}`);
  return source.slice(start, end);
}

describe('attach relaunch parity', () => {
  describe('the attach auto-restart is a restore and carries the original created-at', () => {
    // server.js:38545 logs `... auto-restarting (attempt N/3)...`; the relaunch is the
    // handleCreatePrepared call just above `Restarted attached session`.
    const restartBlock = sliceBetween(serverSrc, 'auto-restarting (attempt', 'Restarted attached session');

    it('relaunches through handleCreatePrepared with _isRestore: true', () => {
      assert.match(restartBlock, /handleCreatePrepared\(null, \{/,
        'the auto-restart must relaunch through the same prepared-create seam');
      assert.match(restartBlock, /^\s*_isRestore: true,$/m,
        'provider-process replays the pin + effort only on a restore (provider-process.js:813, :826)');
    });

    it('carries the attached session\'s original created-at, not the relaunch time', () => {
      assert.match(restartBlock, /^\s*_ctmOriginalCreatedAt: session\._ctmOriginalCreatedAt \|\| session\.createdAt,$/m,
        'the relaunch must keep the attached session identity, mirroring response.js:1180-1181');
    });

    it('keeps the persisted argv literal and the auto-restart counter in the same message', () => {
      // `args` on this message is the DURABLE argv (it is what the startup task would get on a
      // non-restore path) -- the replay rides launchArgs inside provider-process, never here.
      assert.match(restartBlock, /^\s*args: \['--resume', session_id\],$/m);
      assert.match(restartBlock, /_autoRestartCount: restartCount \+ 1,/);
    });
  });

  describe('the initial attach spawn replays the stored effort after the pin', () => {
    const spawnBlock = sliceBetween(serverSrc, 'const attachSpawnArgs = (() => {', '})();');

    it('reads the stored effort after applying the pin', () => {
      const pinAt = spawnBlock.indexOf('applyLaunchModelPin(');
      const effortReadAt = spawnBlock.indexOf('getSessionLeadEffort');
      const effortApplyAt = spawnBlock.indexOf('applyLaunchEffortOverride(');
      assert.notEqual(pinAt, -1, 'the attach spawn still replays the pin');
      assert.notEqual(effortReadAt, -1, 'the attach spawn must read the stored effort');
      assert.notEqual(effortApplyAt, -1, 'the attach spawn must apply the stored effort');
      assert.ok(effortReadAt > pinAt, 'the effort read comes after the pin');
      assert.ok(effortApplyAt > pinAt, 'the effort is applied after the pin');
      assert.match(spawnBlock, /applyLaunchEffortOverride\(args, 'claude', effort\)\.args/);
    });

    it('only applies a string effort, and records its OWN read failure', () => {
      assert.match(spawnBlock, /const effort = dbModule\.getSessionLeadEffort\?\.\(tabId\)\?\.effort;/);
      assert.match(spawnBlock, /if \(typeof effort === 'string'\)/,
        'a malformed/absent row is not an effort');
      // The effort read has its own try/catch: an unreadable effort never blocks the attach and never
      // masquerades as a pin failure.
      assert.match(spawnBlock, /try \{[\s\S]*getSessionLeadEffort[\s\S]*\} catch \(error\) \{[\s\S]*recordSessionDiagnostic\(tabId, 'lead-effort-read-failed'/);
      assert.ok(!/lead-effort-read-failed/.test(spawnBlock.slice(0, spawnBlock.indexOf('getSessionLeadEffort'))),
        'lead-effort-read-failed is recorded by the effort block only');
      assert.match(spawnBlock, /^\s*return args;$/m, 'the composed argv is what the spawn is handed');
    });
  });

  describe('the caller set and the durable literals stay closed', () => {
    it('server.js has exactly one applyLaunchModelPin( call', () => {
      assert.equal(countOccurrences(serverSrc, 'applyLaunchModelPin('), 1,
        'only the initial attach spawn replays the pin by hand; every other relaunch replays it inside provider-process');
    });

    it('keeps the persisted args: [--resume, session_id], literal count unchanged 4', () => {
      assert.equal(countOccurrences(serverSrc, RESUME_SESSION_ID_LITERAL), MEASURED_RESUME_LITERAL_COUNT,
        'the pinned/effort argv is never persisted: session.args, its startup task and the auto-restart stay plain');
    });

    it('imports applyLaunchEffortOverride next to the pin helper from the same module', () => {
      assert.match(serverSrc, /const \{ applyLaunchModelPin, applyLaunchEffortOverride \} = require\('\.\/lib\/launch-model-override'\);/);
    });
  });
});

// The two pure helpers the attach spawn composes. The pin's argv is the
// effort's input, and neither mutates its input array (both are argv-only, per lib/launch-model-override.js).
describe('attach spawn argv composition (behaviour)', () => {
  const { applyLaunchModelPin, applyLaunchEffortOverride } = require('../lib/launch-model-override');

  it('pin then effort yields --resume X --model opus --effort high without mutating the inputs', () => {
    const base = ['--resume', 'X'];
    const pinned = applyLaunchModelPin({ agentType: 'claude', args: base, pin: { model: 'opus' } });
    assert.equal(pinned.applied, true);
    assert.deepEqual(pinned.args, ['--resume', 'X', '--model', 'opus']);

    const composed = applyLaunchEffortOverride(pinned.args, 'claude', 'high');
    assert.equal(composed.applied, true);
    assert.deepEqual(composed.args, ['--resume', 'X', '--model', 'opus', '--effort', 'high']);

    assert.deepEqual(base, ['--resume', 'X'], 'the caller argv is never mutated');
    assert.deepEqual(pinned.args, ['--resume', 'X', '--model', 'opus'], 'the pinned argv is never mutated');
  });

  it('no stored pin and no stored effort leave the attach argv untouched', () => {
    const base = ['--resume', 'X'];
    const pinned = applyLaunchModelPin({ agentType: 'claude', args: base, pin: null });
    assert.equal(pinned.applied, false);
    assert.equal(pinned.args, base, 'no pin returns the input array itself');
    const unpinned = applyLaunchEffortOverride(pinned.args, 'claude', undefined);
    assert.equal(unpinned.applied, false);
    assert.equal(unpinned.args, base);
    assert.deepEqual(unpinned.args, ['--resume', 'X']);
  });
});
