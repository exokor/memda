'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const {
  ARTIFACT_CLASSIFICATION_VERSION,
  classifyRunArtifacts,
  extractConcreteRequestedArtifactPaths,
} = require('../coding/artifact-provenance');

const cwd = path.resolve('/workspace/project');

function observation(filePath, intent) {
  return {
    path: filePath,
    intent,
    source: 'edit_tool',
    operation: 'modify',
  };
}

test('extracts only concrete requested artifact paths, including quoted spaces and extensionless paths', () => {
  assert.deepEqual(extractConcreteRequestedArtifactPaths([
    'Create src/report.html and `.memda-tmp/final`.',
    'Also write ".memda-tmp/my report.html"; ignore https://example.com/out.html.',
    'Do not infer a path from the words final report.',
  ].join(' ')), [
    '.memda-tmp/final',
    '.memda-tmp/my report.html',
    'src/report.html',
  ]);
});

for (const operation of ['create', 'modify', 'delete']) {
  test(`classifies filesystem-scan ${operation} files under a registered scratch root as scratch`, () => {
    const result = classifyRunArtifacts({
      cwd,
      observedFiles: ['.memda-tmp/extract.txt'],
      observations: [{
        path: '.memda-tmp/extract.txt',
        intent: 'unknown',
        source: 'filesystem_scan',
        operation,
      }],
      registeredScratchRoots: ['.memda-tmp'],
    });

    assert.deepEqual(result.scratchFiles, ['.memda-tmp/extract.txt']);
    assert.deepEqual(result.unknownFiles, []);
  });
}

test('requested paths are deliverables even under a registered scratch root', () => {
  const result = classifyRunArtifacts({
    cwd,
    observedFiles: ['.memda-tmp/final.html'],
    requestedPaths: ['.memda-tmp/final.html'],
    registeredScratchRoots: ['.memda-tmp'],
  });

  assert.deepEqual(result.deliverableFiles, ['.memda-tmp/final.html']);
  assert.deepEqual(result.scratchFiles, []);
});

test('deliverable observation wins a scratch conflict and records it', () => {
  const result = classifyRunArtifacts({
    cwd,
    observations: [
      observation('src/app.js', 'scratch'),
      observation('src/app.js', 'deliverable'),
    ],
  });

  assert.deepEqual(result.deliverableFiles, ['src/app.js']);
  assert.deepEqual(result.scratchFiles, []);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].path, 'src/app.js');
});

test('keeps scan-only files outside registered scratch roots unknown', () => {
  const result = classifyRunArtifacts({ cwd, observedFiles: ['src/app.js'] });

  assert.deepEqual(result.unknownFiles, ['src/app.js']);
});

test('deduplicates absolute and relative spellings into one workspace-relative path', () => {
  const result = classifyRunArtifacts({
    cwd,
    observedFiles: [
      path.join(cwd, 'src/app.js'),
      './src/app.js',
      'src/feature/../app.js',
    ],
  });

  assert.deepEqual(result.observedFiles, ['src/app.js']);
  assert.deepEqual(result.unknownFiles, ['src/app.js']);
});

test('puts absolute paths outside cwd only in unresolvedFiles', () => {
  const outsidePath = path.resolve('/workspace/elsewhere/output.txt');
  const result = classifyRunArtifacts({ cwd, observedFiles: [outsidePath] });

  assert.deepEqual(result.unresolvedFiles, [outsidePath]);
  assert.deepEqual(result.observedFiles, []);
  assert.deepEqual(result.deliverableFiles, []);
  assert.deepEqual(result.scratchFiles, []);
  assert.deepEqual(result.unknownFiles, []);
});

test('does not infer generic tmp directories are scratch', () => {
  const result = classifyRunArtifacts({ cwd, observedFiles: ['tmp/output.txt'] });

  assert.deepEqual(result.scratchFiles, []);
  assert.deepEqual(result.unknownFiles, ['tmp/output.txt']);
});

test('rejects observations from arbitrary sources as invalid provenance', () => {
  const result = classifyRunArtifacts({
    cwd,
    observations: [{
      path: 'src/arbitrary.js',
      intent: 'scratch',
      source: 'custom_tool',
      operation: 'modify',
    }],
  });

  assert.deepEqual(result.scratchFiles, []);
  assert.deepEqual(result.unknownFiles, ['src/arbitrary.js']);
});

for (const { source, operation, intent } of [
  { source: 'write_tool', operation: 'create', intent: 'deliverable' },
  { source: 'shell', operation: 'modify', intent: 'deliverable' },
  { source: 'tool_managed', operation: 'delete', intent: 'scratch' },
]) {
  test(`accepts ${source} ${operation} as trustworthy change provenance`, () => {
    const filePath = `src/${source}.txt`;
    const result = classifyRunArtifacts({
      cwd,
      observations: [{ path: filePath, intent, source, operation }],
    });

    const expectedFiles = [filePath];
    assert.deepEqual(
      intent === 'deliverable' ? result.deliverableFiles : result.scratchFiles,
      expectedFiles,
    );
    assert.deepEqual(result.unknownFiles, []);
  });
}

for (const [invalidKind, invalidObservation] of [
  ['malformed', {
    path: 'src/contrary-scratch.js',
    intent: 'scratch',
    source: 'edit_tool',
  }],
  ['untrusted', {
    path: 'src/contrary-scratch.js',
    intent: 'scratch',
    source: 'custom_tool',
    operation: 'modify',
  }],
]) {
  for (const invalidPosition of ['first', 'last']) {
    test(`${invalidKind} provenance blocks explicit scratch when it appears ${invalidPosition}`, () => {
      const validScratch = observation('src/contrary-scratch.js', 'scratch');
      const observations = invalidPosition === 'first'
        ? [invalidObservation, validScratch]
        : [validScratch, invalidObservation];
      const result = classifyRunArtifacts({ cwd, observations });

      assert.deepEqual(result.scratchFiles, []);
      assert.deepEqual(result.unknownFiles, ['src/contrary-scratch.js']);
    });
  }
}

for (const operation of ['read', 'stat', 'write']) {
  test(`rejects ${operation} as a change observation operation`, () => {
    const result = classifyRunArtifacts({
      cwd,
      observations: [{
        path: `src/${operation}.js`,
        intent: 'scratch',
        source: 'edit_tool',
        operation,
      }],
    });

    assert.deepEqual(result.scratchFiles, []);
    assert.deepEqual(result.unknownFiles, [`src/${operation}.js`]);
  });
}

for (const intent of ['deliverable', 'scratch']) {
  test(`rejects filesystem_scan ${intent} intent as invalid provenance`, () => {
    const filePath = `.memda-tmp/scan-${intent}.txt`;
    const result = classifyRunArtifacts({
      cwd,
      observedFiles: [filePath],
      observations: [{
        path: filePath,
        intent,
        source: 'filesystem_scan',
        operation: 'create',
      }],
      registeredScratchRoots: ['.memda-tmp'],
    });

    assert.deepEqual(result.deliverableFiles, []);
    assert.deepEqual(result.scratchFiles, []);
    assert.deepEqual(result.unknownFiles, [filePath]);
  });
}

test('does not let a request promote an artifact backed only by invalid provenance', () => {
  const result = classifyRunArtifacts({
    cwd,
    observations: [{
      path: 'dist/untrusted.html',
      intent: 'deliverable',
      source: 'custom_tool',
      operation: 'modify',
    }],
    requestedPaths: ['dist/untrusted.html'],
  });

  assert.deepEqual(result.deliverableFiles, []);
  assert.deepEqual(result.unknownFiles, ['dist/untrusted.html']);
});

test('does not apply registered-root fallback without filesystem_scan evidence', () => {
  const result = classifyRunArtifacts({
    cwd,
    observedFiles: ['.memda-tmp/non-scan.txt'],
    registeredScratchRoots: ['.memda-tmp'],
  });

  assert.deepEqual(result.scratchFiles, []);
  assert.deepEqual(result.unknownFiles, ['.memda-tmp/non-scan.txt']);
});

for (const unsafePath of [
  '../escape.txt',
  path.resolve('/workspace/project-sibling/output.txt'),
  'bad\0path.txt',
]) {
  test(`keeps unsafe path ${JSON.stringify(unsafePath)} unresolved`, () => {
    const result = classifyRunArtifacts({ cwd, observedFiles: [unsafePath] });

    assert.deepEqual(result.observedFiles, []);
    assert.deepEqual(result.deliverableFiles, []);
    assert.deepEqual(result.scratchFiles, []);
    assert.deepEqual(result.unknownFiles, []);
    assert.deepEqual(result.unresolvedFiles, [unsafePath]);
  });
}

test('treats backslash according to the host path semantics', () => {
  const filePath = '..\\escape-backslash.txt';
  const result = classifyRunArtifacts({ cwd, observedFiles: [filePath] });

  if (process.platform === 'win32') {
    assert.deepEqual(result.observedFiles, []);
    assert.deepEqual(result.unresolvedFiles, [filePath]);
  } else {
    assert.deepEqual(result.observedFiles, [filePath]);
    assert.deepEqual(result.unknownFiles, [filePath]);
    assert.deepEqual(result.unresolvedFiles, []);
  }
});

test('does not match scratch-root component prefixes', () => {
  const filePath = '.memda-tmp-other/output.txt';
  const result = classifyRunArtifacts({
    cwd,
    observations: [{
      path: filePath,
      intent: 'unknown',
      source: 'filesystem_scan',
      operation: 'create',
    }],
    registeredScratchRoots: ['.memda-tmp'],
  });

  assert.deepEqual(result.scratchFiles, []);
  assert.deepEqual(result.unknownFiles, [filePath]);
});

test('keeps mixed scratch and unknown explicit intents conservative', () => {
  const result = classifyRunArtifacts({
    cwd,
    observations: [
      observation('src/mixed.js', 'scratch'),
      observation('src/mixed.js', 'unknown'),
    ],
  });

  assert.deepEqual(result.scratchFiles, []);
  assert.deepEqual(result.unknownFiles, ['src/mixed.js']);
});

test('malformed scratch observations cannot downgrade an unknown file', () => {
  const result = classifyRunArtifacts({
    cwd,
    observedFiles: ['src/app.js'],
    observations: [{ path: 'src/app.js', intent: 'scratch', source: 'tool-observation' }],
  });

  assert.deepEqual(result.scratchFiles, []);
  assert.deepEqual(result.unknownFiles, ['src/app.js']);
});

test('malformed provenance blocks scratch-root fallback for a scan-observed file', () => {
  const result = classifyRunArtifacts({
    cwd,
    observedFiles: ['.memda-tmp/bad.txt'],
    observations: [{
      path: '.memda-tmp/bad.txt',
      intent: 'scratch',
      source: 'tool-observation',
    }],
    registeredScratchRoots: ['.memda-tmp'],
  });

  assert.deepEqual(result.scratchFiles, []);
  assert.deepEqual(result.unknownFiles, ['.memda-tmp/bad.txt']);
});

for (const malformedPosition of ['first', 'last']) {
  test(`malformed provenance blocks scan fallback when it appears ${malformedPosition}`, () => {
    const validScan = {
      path: '.memda-tmp/permutation.txt',
      intent: 'unknown',
      source: 'filesystem_scan',
      operation: 'modify',
    };
    const malformed = {
      path: '.memda-tmp/permutation.txt',
      intent: 'unknown',
      source: 'filesystem_scan',
    };
    const observations = malformedPosition === 'first'
      ? [malformed, validScan]
      : [validScan, malformed];

    const result = classifyRunArtifacts({
      cwd,
      observations,
      registeredScratchRoots: ['.memda-tmp'],
    });

    assert.deepEqual(result.scratchFiles, []);
    assert.deepEqual(result.unknownFiles, ['.memda-tmp/permutation.txt']);
  });
}

test('explicit unknown blocks scratch-root fallback when mixed with scratch intent', () => {
  const result = classifyRunArtifacts({
    cwd,
    observedFiles: ['.memda-tmp/mixed.txt'],
    observations: [
      observation('.memda-tmp/mixed.txt', 'scratch'),
      observation('.memda-tmp/mixed.txt', 'unknown'),
    ],
    registeredScratchRoots: ['.memda-tmp'],
  });

  assert.deepEqual(result.scratchFiles, []);
  assert.deepEqual(result.unknownFiles, ['.memda-tmp/mixed.txt']);
});

test('request-only paths do not manufacture observed deliverables', () => {
  const result = classifyRunArtifacts({
    cwd,
    requestedPaths: ['dist/not-created.html'],
  });

  assert.deepEqual(result.observedFiles, []);
  assert.deepEqual(result.deliverableFiles, []);
  assert.deepEqual(result.scratchFiles, []);
  assert.deepEqual(result.unknownFiles, []);
  assert.deepEqual(result.unresolvedFiles, []);
});

test('returns version 1 and stable sorted arrays', () => {
  const result = classifyRunArtifacts({
    cwd,
    observedFiles: ['z-last.txt', '.memda-tmp/z.txt', 'a-first.txt'],
    observations: [
      observation('m-middle.txt', 'deliverable'),
      {
        path: '.memda-tmp/z.txt',
        intent: 'unknown',
        source: 'filesystem_scan',
        operation: 'create',
      },
    ],
    registeredScratchRoots: ['.memda-tmp'],
  });

  assert.equal(ARTIFACT_CLASSIFICATION_VERSION, 1);
  assert.equal(result.version, 1);
  assert.deepEqual(result.observedFiles, [
    '.memda-tmp/z.txt',
    'a-first.txt',
    'm-middle.txt',
    'z-last.txt',
  ]);
  assert.deepEqual(result.deliverableFiles, ['m-middle.txt']);
  assert.deepEqual(result.scratchFiles, ['.memda-tmp/z.txt']);
  assert.deepEqual(result.unknownFiles, ['a-first.txt', 'z-last.txt']);
  assert.deepEqual(result.unresolvedFiles, []);
  assert.deepEqual(result.conflicts, []);
});
