'use strict';

// The pure
// reader behind `hub_exec`'s ssh refusal.
//
// The incident: an agent ran `hub_exec {command: "ssh <box display name> 'cd ~/src/repo && git …'"}`
// with no `machine` — the command ran ON the hub and died with "Could not resolve hostname", which
// teaches the agent nothing. Every `hub_*` description already says "never ssh to a pool member",
// so the words were there and the agent still did it; a deterministic LOCAL refusal that names the
// call to make instead is the fix.
//
// This module is the whole decision and nothing else: `sshPoolMemberTarget(command, names)` is a
// pure function over the command text and the member names this session knows (the probe status:
// relay members, hub members, the box's hubs). No I/O, no state, never throws — a command it cannot
// parse answers null, which is exactly "run it".
//
// The tokeniser is a deliberately small POSIX-ish word splitter (there is no shell-words helper in
// the repo to reuse): unquoted whitespace separates words, unquoted `;` `&` `|` `(` `)` and a
// newline end the simple command, text inside single or double quotes is ONE word and is never
// re-scanned (so `echo "ssh M"` is not an ssh invocation), and a backslash escapes the next char
// outside single quotes. `&&`/`||` decompose into the single-character separators above.

// ssh single-letter options whose VALUE is the attached rest of the flag (`-p22`) or the NEXT word
// (`-p 22`). Everything else that starts with `-` is a flag with no value, including combined ones
// (`-tt`, `-4q`). Straight from ssh(1)'s own option list.
const SSH_VALUE_FLAGS = new Set(['b', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L', 'l', 'm', 'O', 'o', 'p', 'Q', 'R', 'S', 'W', 'w']);

// A word that only WRAPS the real program (`exec ssh`, `sudo ssh`, `timeout 5 ssh`) — skip it (and,
// for `timeout`, its own duration argument) before deciding whether this command is an ssh.
const PREFIX_WORDS = new Set(['exec', 'command', 'sudo', 'nohup']);

// A leading `VAR=value` assignment is not the command word.
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Unquoted `;`, `&`, `|`, `(`, `)` and a newline end the current simple command. */
function _isSeparator(ch) {
  return ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')' || ch === '\n';
}

/**
 * Split `command` into simple commands, each an array of words. Quotes are folded into the word they
 * belong to (so `a"b c"d` is one word) — the caller only ever looks at whole words.
 */
function _simpleCommands(command) {
  const commands = [];
  let words = [];
  let word = null; // null = no word in progress (an empty quoted string still starts one)
  const endWord = () => { if (word !== null) { words.push(word); word = null; } };
  const endCommand = () => { endWord(); if (words.length) commands.push(words); words = []; };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === '\\') {
      // Escapes the next char (outside single quotes — a single-quoted run is consumed whole below).
      if (word === null) word = '';
      if (i + 1 < command.length) { i += 1; word += command[i]; }
      continue;
    }
    if (ch === "'") {
      if (word === null) word = '';
      const close = command.indexOf("'", i + 1);
      word += close === -1 ? command.slice(i + 1) : command.slice(i + 1, close);
      i = close === -1 ? command.length : close;
      continue;
    }
    if (ch === '"') {
      if (word === null) word = '';
      i += 1;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === '\\' && i + 1 < command.length) { word += command[i + 1]; i += 2; continue; }
        word += command[i];
        i += 1;
      }
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') { endWord(); continue; }
    if (_isSeparator(ch)) { endCommand(); continue; }
    if (word === null) word = '';
    word += ch;
  }
  endCommand();
  return commands;
}

/** The word index of the program: past `VAR=value`, `exec`/`command`/`sudo`/`nohup`, `timeout <n>`. */
function _programIndex(words) {
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    if (ASSIGNMENT.test(word)) { i += 1; continue; }
    if (PREFIX_WORDS.has(word)) { i += 1; continue; }
    if (word === 'timeout') { i += 2; continue; }
    break;
  }
  return i;
}

/** The destination host of an ssh invocation, or null. `-o X`/`-p 22`/`-p22` are skipped. */
function _sshDestination(words, programIndex) {
  const program = words[programIndex];
  if (typeof program !== 'string') return null; // a trailing `timeout`/`sudo` runs nothing
  if (!(program === 'ssh' || program.endsWith('/ssh'))) return null;
  for (let i = programIndex + 1; i < words.length; i += 1) {
    const word = words[i];
    if (word.length > 1 && word[0] === '-') {
      // A value-taking flag consumes the next word only when its value is not attached (`-o X` vs
      // `-oX`); every other flag is self-contained.
      const flag = word.slice(1);
      if (SSH_VALUE_FLAGS.has(flag[0]) && flag.length === 1) i += 1;
      continue;
    }
    return word;
  }
  return null;
}

/** `ssh://user@host:2222`, `user@host`, `host:2222` -> `host`. */
function _normaliseDestination(destination) {
  let host = String(destination).trim();
  if (host.toLowerCase().startsWith('ssh://')) host = host.slice('ssh://'.length);
  const at = host.lastIndexOf('@');
  if (at !== -1) host = host.slice(at + 1);
  const port = /^(.*):(\d+)$/.exec(host);
  if (port) host = port[1];
  return host;
}

/**
 * The pool-member name this command ssh's to, or null. `names` are the entries this session's probe
 * reported (display names and instance ids); the comparison is case-insensitive and the matching
 * ENTRY is returned, so the caller can quote the spelling the member is known by. Never throws.
 */
function sshPoolMemberTarget(command, names) {
  if (typeof command !== 'string' || !command) return null;
  const candidates = (Array.isArray(names) ? names : [])
    .map((name) => (typeof name === 'string' ? name.trim() : ''))
    .filter(Boolean);
  if (candidates.length === 0) return null;

  for (const words of _simpleCommands(command)) {
    const destination = _sshDestination(words, _programIndex(words));
    if (!destination) continue;
    const host = _normaliseDestination(destination);
    if (!host) continue;
    const lower = host.toLowerCase();
    for (const name of candidates) {
      if (name.toLowerCase() === lower) return name;
    }
  }
  return null;
}

module.exports = { sshPoolMemberTarget };
