'use strict';
// @test-inputs: ../bin/pty-input-path-lint.js ../lib/split-logical-source.js ../../../tools/lib/lint-mask.js ../server.js ../lib/hosted-input-dispatch.js ../server/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { writeWithDeviceReplyFirewall } = require('../lib/terminal-query-protocol');

// Execute the actual CLI as source DATA in an isolated module world: no child, service or
// repository mutation. The fake fs supplies only the exact named lint inputs.
function runInputPathLint(serverSource, leafSource) {
  const binDir = path.join(__dirname, '..', 'bin');
  const root = path.dirname(binDir);
  // Keys are the lint's own path.relative(ROOT, ...) spelling: ROOT is the package directory.
  const inputs = {
    'workers/session-host-pool-process.js': '', 'workers/session-host-process.js': '',
    'approval-agent.js': '', 'lib/approval-write-executor.js': '',
    'server.js': serverSource, 'lib/hosted-input-dispatch.js': leafSource,
  };
  const errors = [], output = [], processState = { exitCode: 0 };
  const fakeFs = { readFileSync(file) {
    const key = path.relative(root, file);
    assert.equal(Object.hasOwn(inputs, key), true, 'unexpected lint input: ' + key);
    return inputs[key];
  } };
  // The lint reads server.js through lib/split-logical-source; the fixtures are never
  // loaders, so the helper's whole contract here is "hand back the file's own text" -- through the
  // SAME fake fs, or the real helper would read the repository's server.js behind the fixture.
  const fakeSplitSource = { isSplitLoader: () => false, splitSourceFiles: () => [],
    readSplitSource: (file) => fakeFs.readFileSync(file) };
  const source = fs.readFileSync(path.join(binDir, 'pty-input-path-lint.js'), 'utf8');
  vm.runInNewContext(source, { __dirname: binDir, process: processState,
    console: { error: (...parts) => errors.push(parts.join(' ')), log: (...parts) => output.push(parts.join(' ')) },
    require(name) {
      if (name === 'node:fs') return fakeFs;
      if (name === 'node:path') return path;
      if (name === '../../lib/lint-mask') return require('../../../tools/lib/lint-mask');
      // the re-homed lint reaches lint-mask through tools/ too, so the switch keys on that specifier
      if (name === '../../../tools/lib/lint-mask') return require('../../../tools/lib/lint-mask');
      if (name === 'acorn') return require('acorn');
      if (name === '../lib/split-logical-source') return fakeSplitSource;
      // the lint now reads its inputs through tools/lib/a4-virtual; the fixtures are never a4 link
      // entries, so the seam hands back the file's own text through the same fake fs.
      if (name === '../../../tools/lib/a4-virtual') return { readLintSource: (file) => fakeFs.readFileSync(file) };
      assert.fail('unexpected lint dependency: ' + name);
    },
  }, { filename: path.join(binDir, 'pty-input-path-lint.js') });
  return { code: processState.exitCode || 0, errors, output };
}

const validObservedLeaf = 'function observePtyWrite(pty,data,meta) {'
  + ' if (typeof pty.writeObserved === "function") return pty.writeObserved(data,meta);'
  + ' return pty.write(data,meta); }';
const validObservedServer = 'function _writeLifecyclePty(session) {'
  + ' return _observePtyWrite(session.ptyProcess,"synthetic",{}); }'
  + ' function _onHostInputAck() { trace({stage:"pty-written"}); }';

test('A1 input-path lint admits only the actual observation owner and rejects bypasses', () => {
  assert.equal(runInputPathLint(validObservedServer, validObservedLeaf).code, 0);
  for (const source of [
    validObservedServer.replace('_observePtyWrite(session.ptyProcess,"synthetic",{})', 'null'),
    validObservedServer + ' function bypass(session) { _observePtyWrite(session.ptyProcess,"extra",{}); }',
    validObservedServer + ' function bypass(session) { session.ptyProcess.write("extra"); }',
  ]) assert.notEqual(runInputPathLint(source, validObservedLeaf).code, 0);
  for (const leaf of [
    validObservedLeaf.replace('pty.write(data,meta)', 'null'),
    validObservedLeaf.replace('pty.writeObserved(data,meta)', 'null'),
    validObservedLeaf + ' function bypass(pty) { pty.write("extra"); }',
    validObservedLeaf + ' function bypass(pty) { pty.writeObserved("extra"); }',
  ]) {
    const result = runInputPathLint(validObservedServer, leaf);
    assert.notEqual(result.code, 0);
    assert.ok(result.errors.some(line => line.includes('hosted-input-dispatch.js')),
      'the error must attribute the actual observation leaf, not another missing contract');
  }
});

test('A1 input-path lint actually detects a pty-written stamp outside the ACK owner', () => {
  // This source satisfies the OLD raw-write rule, isolating its masked-string false green.
  const legacyWrite = 'function _writeLifecyclePty(session) { session.ptyProcess.write("x"); }';
  const ack = ' function _onHostInputAck() {}';
  for (const key of ['stage', '"stage"', '["stage"]']) {
    const result = runInputPathLint(legacyWrite + ack
      + ' function wrong() { trace({' + key + ':"pty-written"}); }', validObservedLeaf);
    assert.ok(result.errors.some(line => line.includes("'pty-written'")),
      'a real literal stage must not disappear when non-code is masked');
  }
  const allowed = runInputPathLint(validObservedServer
    + ' /* stage:"pty-written" */ const documentation = "pty-written";', validObservedLeaf);
  assert.equal(allowed.code, 0, 'the genuine ACK and inert comment/string are not violations');
});

test('A1 input-path lint fails closed on parse errors instead of silently losing ownership', () => {
  for (const [serverSource, leafSource] of [
    ['function {', validObservedLeaf], [validObservedServer, 'function {'],
  ]) {
    const result = runInputPathLint(serverSource, leafSource);
    assert.notEqual(result.code, 0);
    assert.ok(result.errors.some(line => /parse/i.test(line)));
  }
});

test('composer replies and queued replies cannot reach a PTY, while ordinary input does', () => {
  // pty.write now
  // returns an explicit boolean -- the firewall passes that value straight through
  // instead of hardcoding `true` -- matching a real HostedPtyAdapter.write() posted result.
  const pty = { writes: [], write(data) { this.writes.push(data); return true; } };
  const dropped = [];
  const deliver = (data, exempt = false) => writeWithDeviceReplyFirewall({
    data,
    exempt,
    write: value => pty.write(value),
    onDrop: classification => dropped.push(classification.kind),
  });

  assert.equal(deliver('\x1b]10;rgb:c0c0/caca/f5f5\x1b\\'), false);
  assert.equal(deliver('\x1b[0n'), false);
  assert.equal(deliver('hello'), true);
  assert.equal(deliver('\r'), true);
  assert.equal(deliver('\x1b[A'), true);
  assert.deepEqual(pty.writes, ['hello', '\r', '\x1b[A']);
  assert.deepEqual(dropped, ['osc-color', 'dsr-status']);

  assert.equal(deliver('\x1b[0n', true), true);
  assert.equal(pty.writes.at(-1), '\x1b[0n');
});

test('every deferred server input path drains through the lifecycle firewall', () => {
  // parkSession + its five private helpers moved VERBATIM out of server.js into
  // lib/session-park.js, where they read server.js bindings as `_deps.<name>`; append the module
  // with that seam prefix stripped so the park-abort drain pins still resolve. Every assertion is
  // unchanged.
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-park.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/");
  assert.match(server, /_writeLifecyclePty\(session, data, 'park-abort'\)/);
  assert.match(server, /_writeLifecyclePty\(session, data, 'restore-suppressed-input'\)/);
  // 'restore-queued-input' was written only by _writeQueuedInputsAfterRestoreReplaySuppression, a
  // function nothing ever called (deleted); the live drain in
  // _prepareRestoreReplaySuppressionForInput funnels the same pending inputs under
  // 'restore-suppressed-input', asserted above.
  assert.match(server, /input-dropped-device-reply/);
  const directWrites = server.match(/ptyProcess\.write\(/g) || [];
  assert.equal(directWrites.length, 0, 'raw writes belong to the observation leaf, not another server route');
  const { extractFunctionSource } = require('./helpers/source-slice');
  const funnel = extractFunctionSource(server, '_writeLifecyclePty', { kind: 'function' }).text;
  assert.match(funnel, /_observePtyWrite\(session\.ptyProcess, value, \{ inputSeq \}\)/);
});

test('opaque legacy writers preserve one actual invocation and never manufacture a transport observation', () => {
  const { observePtyWrite } = require('../lib/hosted-input-dispatch');
  for (const returned of [undefined, true, false]) {
    const calls = [];
    const pty = { write(data, meta) { calls.push({ receiver: this, data, meta }); return returned; } };
    const meta = { inputSeq: 9 };
    const observed = observePtyWrite(pty, 'synthetic opaque data', meta);
    assert.deepEqual(observed, { posted: returned !== false, disposition: 'dispatch-uncertain' });
    assert.equal(Object.isFrozen(observed), true);
    assert.deepEqual(calls, [{ receiver: pty, data: 'synthetic opaque data', meta }]);
  }
  for (const malformed of [undefined, null, {}, { posted: true },
    { posted: 1, disposition: 'preflight-refused' }, { posted: false, disposition: 'unknown' }]) {
    let calls = 0;
    const observed = observePtyWrite({ writeObserved() { calls++; return malformed; },
      write() { assert.fail('malformed observation must not cause a second dispatch'); } }, 'synthetic', {});
    assert.deepEqual(observed, { posted: false, disposition: 'dispatch-uncertain' });
    assert.equal(calls, 1);
  }
  assert.throws(() => observePtyWrite({ write: null }, 'invalid opaque writer', {}), TypeError,
    'an invalid writer must not be silently converted into positive preflight knowledge');
});
