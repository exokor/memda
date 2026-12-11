'use strict';

// The getAllSessionsData op declared no
// maxOutputBytes, so it silently inherited the registry's DEFAULT_MAX_OUTPUT_BYTES
// (8 MiB) -- which the op can exceed, leaving the session catalog served stale from cache. This asserts
// the op declares an EXPLICIT, finite bound of at least 24 MiB (the paged-reply cap),
// so a future edit can't silently drop back to the undeclared-default behavior.

const test = require('node:test');
const assert = require('node:assert/strict');

const { READ_POOL_OPS, getReadPoolOp } = require('../lib/read-pool-op-registry');
const {
  REMOTE_COMMAND_METADATA_MAX_BYTES,
  REMOTE_COMMAND_RESULT_MAX_BYTES,
  REMOTE_COMMAND_RECEIPT_WIRE_MAX_BYTES,
} = require('../lib/remote-command-limits');
const READ_POOL_OP_DECLARATIONS_MODULE_PATH = require.resolve('../lib/read-pool-op-registry');

// The op is keyset-paged; one reply carries a 16 MiB
// page plus slack, so the declared floor is the 24 MiB page cap (never the 8 MiB undeclared default).
const MIN_BOUND_BYTES = 24 * 1024 * 1024;

test('getAllSessionsData declares an explicit, finite maxOutputBytes >= 24 MiB', () => {
  const declared = READ_POOL_OPS.getAllSessionsData;
  assert.ok(declared, 'getAllSessionsData must be a declared read-pool op');
  assert.equal(typeof declared.maxOutputBytes, 'number');
  assert.ok(Number.isFinite(declared.maxOutputBytes), 'maxOutputBytes must be a finite number');
  assert.ok(
    declared.maxOutputBytes >= MIN_BOUND_BYTES,
    `maxOutputBytes (${declared.maxOutputBytes}) must be >= 24 MiB (${MIN_BOUND_BYTES})`,
  );
});

test('getRemoteCommandReceipt output cap is derived from the canonical framed receipt budget', () => {
  const declared = READ_POOL_OPS.getRemoteCommandReceipt;
  assert.ok(declared, 'getRemoteCommandReceipt must be a declared read-pool op');
  assert.equal(REMOTE_COMMAND_RECEIPT_WIRE_MAX_BYTES,
    8 * (REMOTE_COMMAND_RESULT_MAX_BYTES + REMOTE_COMMAND_METADATA_MAX_BYTES) + 16 * 1024);
  assert.equal(declared.maxOutputBytes, REMOTE_COMMAND_RECEIPT_WIRE_MAX_BYTES);
  assert.equal(declared.maxInputBytes, 8 * 1024);
  assert.equal(declared.maxRows, 1);
  assert.equal(declared.expectedMs, 50);
});

test('Root proof reads declare only the bounded metadata plus one canonical child receipt', () => {
  const metadata = READ_POOL_OPS.getAcceptedRootJobMetadata;
  const latest = READ_POOL_OPS.getLatestRootJobDeliveryReceipt;
  assert.deepEqual({
    class: metadata.class, expectedMs: metadata.expectedMs, maxRows: metadata.maxRows,
    maxInputBytes: metadata.maxInputBytes, maxOutputBytes: metadata.maxOutputBytes,
  }, {
    class: 'interactive', expectedMs: 50, maxRows: 1,
    maxInputBytes: 8 * 1024, maxOutputBytes: 16 * 1024,
  });
  assert.deepEqual({
    class: latest.class, expectedMs: latest.expectedMs, maxRows: latest.maxRows,
    maxInputBytes: latest.maxInputBytes, maxOutputBytes: latest.maxOutputBytes,
  }, {
    class: 'interactive', expectedMs: 50, maxRows: 2,
    maxInputBytes: 8 * 1024, maxOutputBytes: REMOTE_COMMAND_RECEIPT_WIRE_MAX_BYTES + 16 * 1024,
  });
});

test('Root full-text read resolves only its output budget from expectedTextBytes', () => {
  const operation = 'getAcceptedRootJobText';
  const staticDeclaration = getReadPoolOp(operation);
  assert.ok(staticDeclaration);
  assert.deepEqual({
    class: staticDeclaration.class, expectedMs: staticDeclaration.expectedMs,
    maxRows: staticDeclaration.maxRows, maxInputBytes: staticDeclaration.maxInputBytes,
    maxOutputBytes: staticDeclaration.maxOutputBytes, resumable: staticDeclaration.resumable,
  }, {
    class: 'interactive', expectedMs: 1000, maxRows: 1, maxInputBytes: 8 * 1024,
    maxOutputBytes: 16 * 1024, resumable: false,
  });
  const resolved = getReadPoolOp(operation, { expectedTextBytes: 8 * 1024 * 1024 });
  assert.equal(resolved.maxOutputBytes, 8 * 1024 * 1024 + 16 * 1024);
  assert.equal(Object.isFrozen(resolved), true);
  assert.equal(getReadPoolOp(operation), staticDeclaration, 'metadata-only lookup retains the static declaration');
  assert.equal(getReadPoolOp('getAcceptedRootJobMetadata', { expectedTextBytes: 123 }), READ_POOL_OPS.getAcceptedRootJobMetadata);
  assert.throws(() => getReadPoolOp(operation, {}), { code: 'CTM_ROOT_JOB_TEXT_BUDGET_INVALID' });
  assert.throws(() => getReadPoolOp(operation, { expectedTextBytes: Number.MAX_SAFE_INTEGER }), {
    code: 'CTM_ROOT_JOB_TEXT_BUDGET_INVALID',
  });
});

test('scoped remote-command reads have exactly three finite interactive declarations', () => {
  const expected = {
    hasLegacyRemoteCommandPresence: { expectedMs: 50, maxRows: 1, maxInputBytes: 8 * 1024, maxOutputBytes: 8 * 1024 },
    getRemoteCommandPublicIdentity: { expectedMs: 50, maxRows: 1, maxInputBytes: 8 * 1024, maxOutputBytes: 8 * 1024 },
    listScopedRemoteSubmissions: { expectedMs: 100, maxRows: 200, maxInputBytes: 128 * 1024, maxOutputBytes: 512 * 1024 },
  };
  for (const [name, bounds] of Object.entries(expected)) {
    const declared = READ_POOL_OPS[name];
    assert.ok(declared, `${name} must be declared`);
    assert.equal(declared.class, 'interactive');
    assert.deepEqual({
      expectedMs: declared.expectedMs,
      maxRows: declared.maxRows,
      maxInputBytes: declared.maxInputBytes,
      maxOutputBytes: declared.maxOutputBytes,
    }, bounds);
  }
  assert.equal(Object.keys(READ_POOL_OPS).filter((name) => name.startsWith('remoteCommand')).length, 0,
    'scoped reads do not add a generic remoteCommand operation family');
});

test('getAllSessionsData maxOutputBytes is EXPLICITLY declared in source, not just resolved by the default fallback', () => {
  // The registry's build step (Math.max(1024, Number(declaration.maxOutputBytes) ||
  // DEFAULT_MAX_OUTPUT_BYTES)) makes an undeclared op indistinguishable from a
  // declared-at-exactly-8MiB op once resolved -- so this reads the RAW source text for
  // the declaration itself, guarding against a future edit silently deleting the
  // maxOutputBytes key (which would still "pass" the numeric check above at exactly the
  // 8 MiB default, since 8 MiB happens to be under our >=32MiB assertion it would
  // actually fail that test too, but this makes the intent explicit and independent of
  // the exact default constant's value).
  const fs = require('node:fs');
  const source = fs.readFileSync(READ_POOL_OP_DECLARATIONS_MODULE_PATH, 'utf8');
  const match = source.match(/getAllSessionsData:\s*\{([^}]*)\}/);
  assert.ok(match, 'could not locate the getAllSessionsData declaration in source');
  assert.match(match[1], /maxOutputBytes\s*:/, 'getAllSessionsData declaration must explicitly set maxOutputBytes');
});
