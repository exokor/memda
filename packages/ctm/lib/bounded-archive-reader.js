'use strict';

const fs = require('fs');
const zlib = require('zlib');
const { createArchiveByteBudget } = require('./bounded-archive-budget');

const DEFAULT_CHUNK_BYTES = 64 * 1024;
const DEFAULT_MAX_RECORD_BYTES = 1 * 1024 * 1024;
const DEFAULT_MAX_READ_BYTES = Infinity;

class ArchiveRecordTooLargeError extends Error {
  constructor(row, maxRecordBytes) {
    super(`archive record exceeds ${maxRecordBytes} bytes`);
    this.name = 'ArchiveRecordTooLargeError';
    this.code = 'CTM_ARCHIVE_RECORD_TOO_LARGE';
    this.row = row == null ? null : row;
    this.maxRecordBytes = maxRecordBytes;
  }
}

class ArchiveReadBudgetError extends Error {
  constructor(bytes, maxReadBytes) {
    super(`archive read exceeds ${maxReadBytes} bytes`);
    this.name = 'ArchiveReadBudgetError';
    this.code = 'CTM_ARCHIVE_READ_BUDGET_EXCEEDED';
    this.bytes = bytes;
    this.maxReadBytes = maxReadBytes;
  }
}

function archiveAbortError(signal) {
  if (signal && signal.reason instanceof Error) return signal.reason;
  const error = new Error('archive read aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function assertNotAborted(signal) {
  if (signal && signal.aborted) throw archiveAbortError(signal);
}

function rowNumberFromPrefix(buffer) {
  const match = /^\s*\{\s*"r"\s*:\s*(-?\d+)/.exec(buffer.subarray(0, Math.min(buffer.length, 256)).toString('utf8'));
  return match ? Number(match[1]) : null;
}

async function scanArchiveRows(filePath, options = {}) {
  const chunkBytes = Math.max(1024, Number(options.chunkBytes) || DEFAULT_CHUNK_BYTES);
  const maxRecordBytes = Math.max(1, Number(options.maxRecordBytes) || DEFAULT_MAX_RECORD_BYTES);
  const maxReadBytes = options.maxReadBytes === undefined || options.maxReadBytes === Infinity
    ? DEFAULT_MAX_READ_BYTES
    : Math.max(1, Number(options.maxReadBytes) || 1);
  const signal = options.signal;
  const startByte = Math.max(0, Number(options.startByte) || 0);
  const endByte = options.endByte == null ? null : Math.max(startByte, Number(options.endByte) || 0);
  const budget = options.budget || null;
  // Account for UTF-16 strings, parsed object fields, and the carry/chunk buffers;
  // charging only source bytes would admit a record whose decoded representation is
  // several times larger.
  const reserveBytes = maxRecordBytes * 4 + chunkBytes * 4;
  const reservation = budget ? budget.tryReserve(reserveBytes, { priority: options.priority || 'demand' }) : null;
  if (budget && !reservation) {
    const error = new Error('archive read working budget exhausted');
    error.name = 'ArchiveBudgetExhaustedError';
    error.code = 'CTM_ARCHIVE_BUDGET_EXHAUSTED';
    throw error;
  }

  let input;
  let stream;
  let sourceError = null;
  let rowsSeen = 0;
  let malformedRows = 0;
  let bytesRead = 0;
  let line = Buffer.alloc(0);
  let onAbort = null;
  const onRow = typeof options.onRow === 'function' ? options.onRow : () => {};
  const handleLine = async (record) => {
    if (record.length === 0) return;
    if (record.length > maxRecordBytes) throw new ArchiveRecordTooLargeError(rowNumberFromPrefix(record), maxRecordBytes);
    let row;
    try { row = JSON.parse(record.toString('utf8')); } catch (_error) {
      malformedRows += 1;
      return;
    }
    if (!row || typeof row.r !== 'number' || !Number.isFinite(row.r)) {
      malformedRows += 1;
      return;
    }
    rowsSeen += 1;
    await onRow(row);
  };

  try {
    assertNotAborted(signal);
    const fsModule = options.fsModule || fs;
    input = fsModule.createReadStream(filePath, {
      highWaterMark: chunkBytes,
      ...(startByte > 0 ? { start: startByte } : {}),
      ...(endByte != null ? { end: endByte } : {}),
    });
    input.once('error', (error) => {
      sourceError = error;
      if (stream && !stream.destroyed) stream.destroy(error);
    });
    stream = options.gzip ? input.pipe(zlib.createGunzip()) : input;
    if (signal) {
      onAbort = () => stream.destroy(archiveAbortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
    }
    for await (const chunk of stream) {
      assertNotAborted(signal);
      bytesRead += chunk.length;
      if (bytesRead > maxReadBytes) throw new ArchiveReadBudgetError(bytesRead, maxReadBytes);
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        if (newline === -1) {
          line = line.length === 0 ? Buffer.from(chunk.subarray(start)) : Buffer.concat([line, chunk.subarray(start)]);
          if (line.length > maxRecordBytes) throw new ArchiveRecordTooLargeError(rowNumberFromPrefix(line), maxRecordBytes);
          break;
        }
        const piece = chunk.subarray(start, newline);
        if (line.length + piece.length > maxRecordBytes) {
          const prefix = line.length >= 256
            ? line.subarray(0, 256)
            : Buffer.concat([line, piece.subarray(0, 256 - line.length)]);
          throw new ArchiveRecordTooLargeError(rowNumberFromPrefix(prefix), maxRecordBytes);
        }
        const record = line.length === 0 ? piece : Buffer.concat([line, piece]);
        line = Buffer.alloc(0);
        await handleLine(record);
        start = newline + 1;
      }
    }
    assertNotAborted(signal);
    if (line.length > 0) {
      if (line.length > maxRecordBytes) throw new ArchiveRecordTooLargeError(rowNumberFromPrefix(line), maxRecordBytes);
      await handleLine(line);
    }
    return { rowsSeen, malformedRows, bytesRead };
  } catch (error) {
    if (sourceError) throw sourceError;
    throw error;
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    if (stream && !stream.destroyed) stream.destroy();
    if (input && input !== stream && !input.destroyed) input.destroy();
    if (reservation) budget.release(reservation);
  }
}

function createArchiveReader(options = {}) {
  const budget = options.budget || createArchiveByteBudget(options);
  return {
    scan(filePath, scanOptions = {}) { return scanArchiveRows(filePath, { ...scanOptions, budget }); },
    budget,
  };
}

module.exports = {
  scanArchiveRows,
  createArchiveReader,
  ArchiveRecordTooLargeError,
  ArchiveReadBudgetError,
  DEFAULT_CHUNK_BYTES,
  DEFAULT_MAX_RECORD_BYTES,
  DEFAULT_MAX_READ_BYTES,
};
