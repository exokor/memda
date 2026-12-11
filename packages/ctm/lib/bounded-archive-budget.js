'use strict';

const DEFAULT_ARCHIVE_WORKING_BYTES = 16 * 1024 * 1024;
const DEFAULT_ARCHIVE_MAX_JOBS = 2;
const DEFAULT_ARCHIVE_MAX_QUEUE = 8;

function createArchiveByteBudget(options = {}) {
  const maxBytes = Math.max(1, Number.isFinite(Number(options.maxBytes)) ? Number(options.maxBytes) : DEFAULT_ARCHIVE_WORKING_BYTES);
  const maxJobs = Math.max(1, Math.floor(Number.isFinite(Number(options.maxJobs)) ? Number(options.maxJobs) : DEFAULT_ARCHIVE_MAX_JOBS));
  const maxQueue = Math.max(0, Math.floor(Number.isFinite(Number(options.maxQueue)) ? Number(options.maxQueue) : DEFAULT_ARCHIVE_MAX_QUEUE));
  let reservedBytes = 0;
  let activeJobs = 0;
  let queuedJobs = 0;
  let sequence = 0;
  const reservations = new Set();

  function tryReserve(bytes, metadata = {}) {
    const amount = Math.ceil(Number(bytes));
    if (!Number.isFinite(amount) || amount <= 0 || amount > maxBytes) return null;
    const queued = metadata && metadata.queued === true;
    if (queued) {
      if (queuedJobs >= maxQueue) return null;
      queuedJobs += 1;
    } else if (activeJobs >= maxJobs) {
      return null;
    }
    if (reservedBytes + amount > maxBytes) {
      if (queued) queuedJobs -= 1;
      return null;
    }
    const token = { id: ++sequence, bytes: amount, queued };
    reservations.add(token);
    reservedBytes += amount;
    if (!queued) activeJobs += 1;
    return token;
  }

  function release(token) {
    if (!token || !reservations.delete(token)) return false;
    reservedBytes -= token.bytes;
    if (token.queued) queuedJobs -= 1;
    else activeJobs -= 1;
    return true;
  }

  function snapshot() {
    return { maxBytes, reservedBytes, activeJobs, maxJobs, queuedJobs, maxQueue };
  }

  return { tryReserve, release, snapshot };
}

// Writer backlog accounting is separate from read-job admission: pending and in-flight
// rows remain charged until the append reaches its durability boundary or fails.
const DEFAULT_ARCHIVE_WRITER_BACKLOG_BYTES = 32 * 1024 * 1024;

function createArchiveBacklogBudget(options = {}) {
  const maxBytes = Math.max(1, Number.isFinite(Number(options.maxBytes)) ? Number(options.maxBytes) : DEFAULT_ARCHIVE_WRITER_BACKLOG_BYTES);
  let reservedBytes = 0;
  let sequence = 0;
  const reservations = new Set();
  function tryReserve(bytes) {
    const amount = Math.ceil(Number(bytes));
    if (!Number.isFinite(amount) || amount <= 0 || reservedBytes + amount > maxBytes) return null;
    const token = { id: ++sequence, bytes: amount };
    reservations.add(token);
    reservedBytes += amount;
    return token;
  }
  function release(token) {
    if (!token || !reservations.delete(token)) return false;
    reservedBytes -= token.bytes;
    return true;
  }
  return { tryReserve, release, snapshot: () => ({ maxBytes, reservedBytes, availableBytes: maxBytes - reservedBytes }) };
}

const globalArchiveWriterBacklog = createArchiveBacklogBudget();

module.exports = {
  createArchiveByteBudget,
  createArchiveBacklogBudget,
  globalArchiveWriterBacklog,
  DEFAULT_ARCHIVE_WORKING_BYTES,
  DEFAULT_ARCHIVE_MAX_JOBS,
  DEFAULT_ARCHIVE_MAX_QUEUE,
  DEFAULT_ARCHIVE_WRITER_BACKLOG_BYTES,
};
