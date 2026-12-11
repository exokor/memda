'use strict';

class MigrationFailedError extends Error {
  constructor(version, cause) {
    const causeMessage = cause && cause.message ? cause.message : String(cause);
    super(`Schema migration to v${version} failed: ${causeMessage}`);
    this.name = 'MigrationFailedError';
    this.code = 'MIGRATION_FAILED';
    this.version = version;
    this.cause = cause;
  }
}

module.exports = { MigrationFailedError };
