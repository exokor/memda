'use strict';

/*
 * The BOUNDED TAIL READ + PROJECTION pipeline, moved verbatim out of
 * size-frozen lib/transcript-store.js.
 *
 * WHY IT MOVED. `parseTranscriptTail` is the one place that reads a byte window of a provider rollout
 * and turns it into ingest-shaped messages, and it is also the read the strict PROOF mode
 * (`strictOriginWindow`) rides on. Both concerns belong together and neither belongs in the ingest
 * lane's own file, so the pipeline lives here and the old `parseTranscriptTail` entry stays a thin
 * wrapper that binds the ACTUAL dependencies.
 *
 * EVERYTHING IMPLICIT IS INJECTED. This module resolves no path root of its own, opens no database,
 * initializes no store, reads no settings and holds no module-level state: the caller passes the stat
 * reader, the metrics factory, the provider normalizer, the bounded line reader, the codex deduper
 * factory, the subagent-path classifier, the entry projector and the message binder. That is what
 * makes the pipeline testable without a host, and it is why "no implicit current host DB init" is a
 * structural property rather than a promise.
 *
 * SEMANTICS ARE UNCHANGED, byte for byte: the same default result shape, the same metric accounting,
 * the same deadline/seed/cancel forwarding, the same tolerance for an unparseable line, and (in
 * strict proof mode only) the same fixed-code refusals produced by provider-line-projector.js plus the
 * `proofWindowComplete: true` marker.
 *
 * PINNED PROOF BYTES. The STRICT proof read does not read "the file at this path":
 * it opens ONE logical descriptor through the existing transcript-source API, fstats THAT descriptor,
 * reads every byte of the bounded window from the same descriptor, and closes it in `finally`. The
 * descriptor's own stat rides back on the strict result as `proofSourceStat`, so the caller recomputes
 * the source identity from the file the bytes actually came from instead of from a pathname stat taken
 * earlier. A path stat before an open cannot say which file supplied the bytes.
 */

/**
 * The ingest-side artifact collector. The ingest lane drops every tool row (state.omitToolRows),
 * so the row's artifact reference would be lost; this turns each dropped row into refs AS IT GOES, in
 * file order, and keeps nothing else. It is the PURE extractor applied to the row the parser already
 * built — no second read, no second parse, no tool row retained.
 *
 * `callMutations` carries "was the call this result answers a mutation?" across records: a tool_call is
 * reported before its tool_result in file order, so the map is populated by the time the result arrives.
 * `seenKeys` implements the first-appearance rule ('created' is downgraded once the key has been seen).
 */
function createArtifactCollector() {
  const { refsFromToolRow } = require('../session-artifacts/extract');
  const refs = [];
  const callMutations = new Map();
  const seenKeys = new Set();
  const push = (ref, rowOrdinal, atMs) => {
    let action = ref.action;
    if (action === 'created' && seenKeys.has(ref.key)) action = 'referenced';
    if (action !== 'created') seenKeys.add(ref.key);
    refs.push({ ...ref, action, rowOrdinal, atMs });
  };
  const onToolRow = (row) => {
    const meta = (row && row.metadata) || {};
    const callId = String(meta.callId || '');
    const parsed = Date.parse(String((row && row.timestamp) || ''));
    const atMs = Number.isFinite(parsed) ? parsed : 0;
    if (String(meta.kind || '').toLowerCase() === 'tool_result') {
      for (const ref of refsFromToolRow(row, { mutating: callMutations.get(callId) === true })) push(ref, row.rowOrdinal, atMs);
      return;
    }
    const extracted = refsFromToolRow(row);
    if (callId) callMutations.set(callId, extracted.some((ref) => ref.action === 'edited'));
    for (const ref of extracted) push(ref, row.rowOrdinal, atMs);
  };
  return { refs, onToolRow };
}

/**
 * Read ONE bounded proof window through ONE descriptor and hand back that descriptor's actual identity.
 *
 * The fd is owned HERE and closed exactly once (success, cancel and parse/read error alike). The bytes
 * come from the already-open descriptor via the injected reader, so a rename or replacement of the PATH
 * after the open cannot change what is read; the ordinary reader (`readCompleteLines` with no injected
 * reader) is untouched, and no provider file is ever opened outside the transcript-source API.
 *
 * @returns {{read:object, proofSourceStat:object}}
 */
function readPinnedProofLines(deps, filePath, options) {
  // Production binds `deps.transcriptSource`; a test may bind `deps.createTranscriptFileOps` to wrap the
  // SAME real factory with an ordered callback (the deterministic race seam).
  const createOps = typeof deps.createTranscriptFileOps === 'function'
    ? deps.createTranscriptFileOps
    : deps.transcriptSource.createTranscriptFileOps;
  const ops = createOps({ db: options.db });
  const fd = ops.openSync(filePath);
  try {
    const proofSourceStat = ops.fstatSync(fd);
    const reader = {
      size: Number(proofSourceStat && proofSourceStat.size),
      readSync: (buffer, offset, length, position) => ops.readSync(fd, buffer, offset, length, position),
    };
    const read = deps.readCompleteLines(filePath, { ...options, reader });
    return { read, proofSourceStat };
  } finally {
    ops.closeSync(fd);
  }
}

/**
 * @param {object} options  the ordinary parse options (filePath, provider, fromOffset, maxBytes, ...)
 * @param {object} deps     the ACTUAL dependencies; see the header
 * @returns {{messages:Array, metrics:object, read:object, proofWindowComplete?:boolean, proofSourceStat?:object}}
 */
function parseTranscriptTail(options = {}, deps = {}) {
  const path = deps.path;
  const transcriptSource = deps.transcriptSource;
  const createImportMetrics = deps.createImportMetrics;
  const normalizeProvider = deps.normalizeProvider;
  const readCompleteLines = deps.readCompleteLines;
  const createCodexUserDeduper = deps.createCodexUserDeduper;
  const isSubagentTranscriptPath = deps.isSubagentTranscriptPath;
  const messagesFromEntry = deps.messagesFromEntry;
  const boundParsedMessage = deps.boundParsedMessage;
  const projectProviderLines = deps.projectProviderLines;

  const importStartedAt = Date.now();
  const filePath = path.resolve(String(options.filePath || ''));
  const metrics = options.metrics && typeof options.metrics === 'object'
    ? options.metrics : createImportMetrics();
  const statStartedAt = Date.now();
  const stat = transcriptSource.statTranscriptOrThrowSync(filePath, { db: options.db });
  metrics.statMs += Math.max(0, Date.now() - statStartedAt);
  const provider = normalizeProvider(options.provider, filePath);
  const fromOffset = Math.max(0, Number(options.fromOffset || 0));
  const fromPartialLine = String(options.fromPartialLine || '');
  const base = {
    fromOffset,
    fromPartialLine,
    fileSize: Number(stat.size || 0),
    provider,
  };
  if (stat.size <= fromOffset && !fromPartialLine) {
    return {
      ...base, messages: [], metrics,
      ...(options.collectArtifactRefs === true ? { artifactRefs: [] } : {}),
      read: { nextOffset: fromOffset, partialLine: fromPartialLine, bytesRead: 0 },
    };
  }
  const maxBytes = Math.min(
    Math.max(0, stat.size - fromOffset),
    Math.max(1, Number(options.maxBytes || (stat.size - fromOffset)))
  );
  const readStartedAt = Date.now();
  const readOptions = {
    startOffset: fromOffset,
    maxBytes,
    partialLine: fromPartialLine,
    trimLeadingPartial: !!options.trimLeadingPartial,
    shouldCancel: options.shouldCancel,
    deadline: Math.max(0, Number(options.deadline) || 0),
  };
  // The proof window is read through a pinned descriptor; every other read keeps the ordinary reader.
  const pinned = options.strictOriginWindow === true
    ? readPinnedProofLines(deps, filePath, { ...readOptions, db: options.db })
    : null;
  const read = pinned ? pinned.read : readCompleteLines(filePath, readOptions);
  metrics.readMs += Math.max(0, Date.now() - readStartedAt);
  const artifactCollector = options.collectArtifactRefs === true ? createArtifactCollector() : null;
  const state = {
    codexUserDeduper: createCodexUserDeduper(),
    sourceFile: filePath,
    sourceKind: isSubagentTranscriptPath(filePath) ? 'subagent' : '',
    omitToolRows: true,
    ...(artifactCollector ? { onToolRow: artifactCollector.onToolRow } : {}),
    // OPTIONAL proof-only mode. A strict read (the source-completeness
    // reread) refuses a window it cannot show was seen whole; ordinary ingest leaves this false
    // and is byte-for-byte unchanged.
    strictOriginWindow: options.strictOriginWindow === true,
  };
  const parseStartedAt = Date.now();
  const projected = projectProviderLines(read.lines, {
    provider, state, filePath, messagesFromEntry, boundMessage: boundParsedMessage,
    deadline: options.deadline, shouldCancel: options.shouldCancel,
    seedBytes: options.seedBytes,
    strictOriginWindow: options.strictOriginWindow === true,
  });
  metrics.parseMs += Math.max(0, Date.now() - parseStartedAt);
  metrics.sourceBytesRead += Number(read.bytesRead || 0);
  metrics.fsReadCalls += Number(read.fsReadCalls || 0);
  metrics.recordsParsed += projected.recordsParsed;
  metrics.totalMs = Math.max(0, Date.now() - importStartedAt);
  return {
    ...base,
    messages: projected.messages,
    // The refs the dropped tool rows named, in file order. Present only when collection was
    // asked for, so an ordinary parse result keeps its exact shape.
    ...(artifactCollector ? { artifactRefs: artifactCollector.refs } : {}),
    // A strict proof read that returned at all saw every line in its window whole (a malformed record
    // or a dropped user witness throws in the projector instead). This is the read's own statement
    // about its own span, never a claim about anything outside it -- and it is added ONLY in strict
    // mode so an ordinary parse result keeps its exact shape.
    ...(options.strictOriginWindow === true
      ? { proofWindowComplete: true, proofSourceStat: pinned ? pinned.proofSourceStat : null }
      : {}),
    // The agent-name signal rides with the parsed window so both the inline ingest
    // and the read-pool → preParsed apply path (workers/read-pool-worker.js parseTranscriptDelta)
    // carry it without a second read.
    agentTitleSignals: state.agentTitleSignals || null,
    metrics,
    read: { nextOffset: read.nextOffset, partialLine: read.partialLine || '', bytesRead: read.bytesRead },
  };
}

/**
 * Bind the ACTUAL dependencies once and hand back the ordinary one-argument entry, so a caller that
 * always passes the same production dependencies does not rebuild the object on every read.
 */
function createTailParser(deps) {
  return (options = {}) => parseTranscriptTail(options, deps);
}

// `createArtifactCollector` is exported so the legacy (pre-v2) ingest lane can harvest from the same
// tool-row drop sites through the same rule, instead of a second, drifting copy of it.
module.exports = { parseTranscriptTail, createTailParser, readPinnedProofLines, createArtifactCollector };
