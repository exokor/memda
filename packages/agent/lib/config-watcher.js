'use strict';
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { readStamped, statStampSync, createStampPoller } = require('./applied-file-stamp');

const CONFIG_PATH = path.join(__dirname, '..', 'memda-config.json');
const DEFAULT_POLL_MS = 5000;

class ConfigWatcher extends EventEmitter {
  constructor({ configPath = CONFIG_PATH, pollMs = DEFAULT_POLL_MS } = {}) {
    super();
    this._configPath = configPath;
    this._pollMs = pollMs;
    this._watcher = null;
    this._debounceTimer = null;
    this._reattachTimer = null;
    this._lastConfig = null;
    // The poll baseline is the stamp of the bytes this watcher
    // APPLIED — never libuv fs_poll's silent first stat, which would swallow a
    // write landing between the read in start() and the first poll.
    this._appliedStamp = 'missing';
    this._poller = null;
    this._started = false;
  }

  start() {
    // First start reads (and stamps) the config. A later start() — what
    // _reattach() calls after an atomic rename — must compare-and-emit
    // instead: the bytes may have changed while fs.watch was down, and the
    // old code adopted them silently.
    if (this._started) this._onFileChange();
    else { this._lastConfig = this._readConfig(); this._started = true; }

    // The poll is registered ONCE per watcher, not on every _reattach()
    // (which re-enters start()). fs.watch can silently stop delivering
    // events, so this stat poll backstops it.
    if (!this._poller) {
      this._poller = createStampPoller({
        filePath: this._configPath,
        intervalMs: this._pollMs,
        appliedStamp: () => this._appliedStamp,
        onDrift: () => this._scheduleChange(),
      });
    }

    try {
      // Watch for changes with fs.watch (debounced 500ms)
      this._watcher = fs.watch(this._configPath, () => this._scheduleChange());

      // Handle watcher errors (file deleted, renamed)
      this._watcher.on('error', () => this._reattach());
    } catch {
      // Config file may not exist yet — retry later
      this._reattachTimer = setTimeout(() => {
        this._reattachTimer = null;
        this._reattach();
      }, 5000);
    }
  }

  stop() {
    if (this._watcher) { this._watcher.close(); this._watcher = null; }
    if (this._debounceTimer) { clearTimeout(this._debounceTimer); this._debounceTimer = null; }
    if (this._reattachTimer) { clearTimeout(this._reattachTimer); this._reattachTimer = null; }
    if (this._poller) { this._poller.stop(); this._poller = null; }
  }

  _scheduleChange() {
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    this._debounceTimer = setTimeout(() => this._onFileChange(), 500);
  }

  // Every read records the stamp of what it read — including a read whose JSON
  // is invalid. The next poll then compares against the bytes
  // on disk and sees no drift, so a bad config is never re-read in a loop.
  _readConfig() {
    let read;
    try {
      read = readStamped(this._configPath);
    } catch (e) {
      // Unreadable but stat-able (EACCES, EISDIR, ...): record the path's own
      // stamp so the poll does not report the same unreadable file forever.
      this._appliedStamp = statStampSync(this._configPath);
      console.error('[config-watcher] Failed to read config:', e.message);
      return null;
    }
    this._appliedStamp = read.stamp;
    if (read.missing) return null;
    try {
      return JSON.parse(read.raw);
    } catch (e) {
      console.error('[config-watcher] Failed to read config:', e.message);
      return null;
    }
  }

  _onFileChange() {
    const newConfig = this._readConfig();
    if (!newConfig) return; // Invalid JSON — keep previous

    const old = this._lastConfig;
    this._lastConfig = newConfig;

    // Emit change events for hot-reloadable sections
    // Intervals
    if (JSON.stringify(old?.intervals) !== JSON.stringify(newConfig.intervals)) {
      this.emit('intervals', newConfig.intervals);
    }
    // Adapters
    if (JSON.stringify(old?.adapters) !== JSON.stringify(newConfig.adapters)) {
      this.emit('adapters', newConfig.adapters);
    }
    // Coding config
    if (JSON.stringify(old?.coding) !== JSON.stringify(newConfig.coding)) {
      this.emit('coding', newConfig.coding);
    }

    this.emit('change', newConfig);
    console.log('[config-watcher] Config reloaded');
  }

  _reattach() {
    // File may have been replaced (atomic write). Try to re-attach after delay.
    if (this._watcher) { this._watcher.close(); this._watcher = null; }
    this._reattachTimer = setTimeout(() => {
      this._reattachTimer = null;
      try {
        if (fs.existsSync(this._configPath)) {
          this.start();
        }
      } catch {}
    }, 1000);
  }

  getConfig() { return this._lastConfig; }
}

module.exports = { ConfigWatcher };
