'use strict';
const { execFile } = require('child_process');
const { promisify } = require('util');
const ChannelBase = require('./channel-base');
const eventBus = require('../events/event-bus');

const { escapeAppleScriptString } = require('../lib/applescript-string');
const { classifyAutomationError } = require('../lib/macos-automation-error');

const execFileAsync = promisify(execFile);

// The one-line remedy + label for a denied AppleEvents ("Automation") grant come from the
// shared permission registry, which lands in the same commit. Required lazily inside the
// function so loading the channel does not pull the registry in until an alert is raised.
function automationMessagesPermission() {
  const perms = require('@memda/shared/macos-permissions');
  return {
    message: perms.guidanceFor('automation_messages'),
    label: perms.getPermission('automation_messages').label,
  };
}

class IMessageChannel extends ChannelBase {
  constructor(opts = {}) {
    super('imessage');
    this.buddyId = opts.buddyId || null; // phone number or email to listen for
    this.pollInterval = opts.pollInterval || 10000; // 10s
    this.lastMessageId = null;
    this._pollTimer = null;
    this._onMessage = opts.onMessage || null; // callback: async (text, sender) => response
    // Injectable seam for tests; defaults to the real promisified execFile.
    this.execFileAsync = opts.execFileAsync || execFileAsync;
    // An Automation denial raises one service alert per channel lifetime when a
    // kvStore + addServiceAlert are injected; otherwise it logs one fixed line.
    this.addServiceAlert = opts.addServiceAlert || null;
    this.kvStore = opts.kvStore || null;
    this._automationAlertRaised = false;
  }

  // Raise at most ONE `automation_denied` service alert per channel instance, then stay
  // quiet. Uses the injected addServiceAlert/kvStore pair (same shape adapters/imessage.js
  // uses); with no kvStore it logs exactly one line and nothing else. Never logs err.message
  // (Osascript stderr echoes the script fragment).
  _reportAutomationDenied() {
    if (this._automationAlertRaised) return;
    this._automationAlertRaised = true;
    if (this.kvStore && typeof this.addServiceAlert === 'function') {
      try {
        const { message, label } = automationMessagesPermission();
        const alert = { service: 'imessage', type: 'automation_denied', message };
        // The label names the switch the owner has to flip; the message already spells the
        // same label out, so it is carried as a separate field rather than prose-prefixed.
        if (label) alert.permission_label = label;
        const result = this.addServiceAlert(this.kvStore, alert);
        if (result && typeof result.catch === 'function') {
          result.catch(() => {
            /* expected: a failed alert write must not surface as an uncaught rejection from
               the message-poll path */
          });
        }
      } catch {
        /* expected: a synchronous alert-store failure must not break message polling */
      }
      return;
    }
    console.log('[imessage] automation_denied (-1743)');
  }

  async start() {
    if (!this.buddyId) {
      console.log('[imessage] No buddyId configured, skipping');
      return;
    }
    this.running = true;
    console.log('[imessage] listening for messages from the configured contact');
    this._poll();
  }

  async stop() {
    this.running = false;
    if (this._pollTimer) clearTimeout(this._pollTimer);
  }

  _poll() {
    if (!this.running) return;
    this._checkMessages().catch(err => {
      console.error('[imessage] Poll error:', err.message);
    }).finally(() => {
      if (this.running) {
        this._pollTimer = setTimeout(() => this._poll(), this.pollInterval);
      }
    });
  }

  async _checkMessages() {
    // Use AppleScript to get the latest message from the buddy
    const sanitizedBuddy = escapeAppleScriptString(this.buddyId);
    const script = `
      tell application "Messages"
        set targetBuddy to "${sanitizedBuddy}"
        set latestMsg to ""
        set latestId to ""
        repeat with svc in services
          try
            set b to buddy targetBuddy of svc
            set msgs to messages of chat id (id of (chats whose participants contains b)'s item 1)
            if (count of msgs) > 0 then
              set lastMsg to item 1 of msgs
              set latestMsg to (text of lastMsg) as text
              set latestId to (id of lastMsg) as text
            end if
          end try
        end repeat
        return latestId & "|" & latestMsg
      end tell
    `;

    try {
      const { stdout } = await this.execFileAsync('osascript', ['-e', script], { timeout: 10000 });
      const result = stdout.trim();
      const sepIdx = result.indexOf('|');
      if (sepIdx < 0) return;

      const msgId = result.slice(0, sepIdx);
      const msgText = result.slice(sepIdx + 1);

      if (!msgText || msgId === this.lastMessageId) return;
      this.lastMessageId = msgId;

      console.log(`[imessage] new message id=${msgId} chars=${msgText.length}`);
      eventBus.emitMessage('imessage', msgText, this.buddyId);

      if (this._onMessage) {
        const response = await this._onMessage(msgText, this.buddyId);
        if (response) await this.send(this.buddyId, response);
      }
    } catch (err) {
      // Messages app may not be running or buddy not found — that's ok
      const classified = classifyAutomationError(err);
      if (classified && classified.code === 'automation_denied') {
        this._reportAutomationDenied();
      } else if (!String(err?.message || '').includes('execution error')) {
        // Osascript errors echo the script fragment (buddy handle + message
        // text), so log only the exit/spawn code, never err.message.
        console.error('[imessage] AppleScript error code=', err.code);
      }
    }
  }

  async send(target, message) {
    const sanitizedTarget = escapeAppleScriptString(target);
    const sanitizedMessage = escapeAppleScriptString(message);

    const script = `
      tell application "Messages"
        set targetService to 1st service whose service type = iMessage
        set targetBuddy to buddy "${sanitizedTarget}" of targetService
        send "${sanitizedMessage}" to targetBuddy
      end tell
    `;

    try {
      await this.execFileAsync('osascript', ['-e', script], { timeout: 10000 });
      console.log('[imessage] sent reply');
    } catch (err) {
      // Never log err.message — it echoes the command line / script fragment.
      const classified = classifyAutomationError(err);
      if (classified && classified.code === 'automation_denied') {
        this._reportAutomationDenied();
      } else {
        console.error('[imessage] Send error code=', err.code);
      }
    }
  }
}

module.exports = IMessageChannel;
