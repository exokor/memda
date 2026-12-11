'use strict';

// Static definitions of the coding-agent CLIs CTM can version-check and upgrade.
// Leaf module: must not require the cli cache, the planner or the version service.

const AGENT_DEFINITIONS = Object.freeze({
  'claude-code': Object.freeze({
    id: 'claude-code',
    cli: 'claude',
    name: 'Claude Code',
    versionArgs: ['--version'],
    latest: {
      'npm-global': { kind: 'npm', package: '@anthropic-ai/claude-code' },
      'homebrew-cask': { kind: 'brew-cask' },
      'homebrew': { kind: 'brew-formula' },
      'self-update': { kind: 'npm', package: '@anthropic-ai/claude-code' },
    },
    selfUpdate: { args: ['update'], label: 'claude update' },
  }),
  codex: Object.freeze({
    id: 'codex',
    cli: 'codex',
    name: 'Codex',
    versionArgs: ['--version'],
    latest: {
      'npm-global': { kind: 'npm', package: '@openai/codex' },
      'homebrew-cask': { kind: 'brew-cask' },
      'homebrew': { kind: 'brew-formula' },
      'self-update': { kind: 'npm', package: '@openai/codex' },
    },
    selfUpdate: { args: ['update'], label: 'codex update' },
  }),
  'gemini-cli': Object.freeze({
    id: 'gemini-cli',
    cli: 'gemini',
    name: 'Gemini CLI',
    versionArgs: ['--version'],
    latest: {
      'npm-global': { kind: 'npm', package: '@google/gemini-cli' },
      'homebrew-cask': { kind: 'brew-cask' },
      'homebrew': { kind: 'brew-formula' },
    },
  }),
  opencode: Object.freeze({
    id: 'opencode',
    cli: 'opencode',
    name: 'OpenCode',
    versionArgs: ['--version'],
    latest: {
      'npm-global': { kind: 'npm', package: 'opencode-ai' },
      'homebrew-cask': { kind: 'brew-cask' },
      'homebrew': { kind: 'brew-formula' },
      'self-update': { kind: 'npm', package: 'opencode-ai' },
    },
    // --method skips opencode's install-method detection and its interactive "Install anyways?" prompt.
    selfUpdate: { args: ['upgrade', '--method', 'curl'], label: 'opencode upgrade --method curl' },
  }),
  // The DeepSeek Harness (`dsh`, package @deepseek-ai/dsh). No brew channel: homebrew
  // and homebrew-cask have no formula/cask for it (brew's `dsh` is the unrelated "Dancer's shell"),
  // which tests/agent-version-service.test.js records in its noSourceByDesign table.
  //
  // installIdentity is the same rule lib/hermetic-agent-launch-guard.js applies to the dsh entrypoint,
  // and it exists for the same reason: the name `dsh` is NOT unique on this host. Path discovery finds
  // homebrew's "Dancer's shell", so an install counts only when its realpath is inside the
  // @deepseek-ai/dsh package; anything else reports as not installed instead of probing the wrong
  // binary's `--version`. Enforced by lib/agent-version-service.js (_installIdentityHolds).
  dsh: Object.freeze({
    id: 'dsh',
    cli: 'dsh',
    name: 'DeepSeek Harness',
    versionArgs: ['--version'],
    latest: {
      'npm-global': { kind: 'npm', package: '@deepseek-ai/dsh' },
    },
    installIdentity: /(?:^|\/)@deepseek-ai\/dsh\//,
  }),
  cursor: Object.freeze({
    id: 'cursor',
    cli: 'cursor-agent',
    name: 'Cursor',
    versionArgs: ['--version'],
    // Cursor publishes no version API; its install script embeds the current build id in the download URL.
    latest: {
      'self-update': { kind: 'install-script', url: 'https://cursor.com/install', pattern: /lab\/(\d{4}\.\d{2}\.\d{2}-[0-9a-f]+)\// },
    },
    selfUpdate: { args: ['update'], label: 'cursor-agent update' },
  }),
});

const DEFAULT_AGENT_IDS = Object.freeze(Object.keys(AGENT_DEFINITIONS));

function definitionForCli(bin) {
  const name = String(bin || '');
  for (const id of DEFAULT_AGENT_IDS) {
    if (AGENT_DEFINITIONS[id].cli === name) return AGENT_DEFINITIONS[id];
  }
  return null;
}

module.exports = { AGENT_DEFINITIONS, DEFAULT_AGENT_IDS, definitionForCli };
