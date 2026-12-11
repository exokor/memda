'use strict';

// packages/shared/platform/fs-path.js.
//
// Vectors are spelled out here with their exact expected values.

const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const fsPath = require('../../packages/shared/platform/fs-path.js');

test('pathFlavor folds every platform onto one of two flavors', () => {
  assert.equal(fsPath.pathFlavor('win32'), 'win32');
  assert.equal(fsPath.pathFlavor('linux'), 'posix');
  assert.equal(fsPath.pathFlavor('darwin'), 'posix');
  assert.equal(fsPath.pathFlavor(undefined), 'posix');
});

test('normalizeForCompare folds case and both separators on win32, and keeps case on posix', () => {
  assert.equal(fsPath.normalizeForCompare('C:\\Users\\Me\\', 'win32'), 'c:\\users\\me');
  assert.equal(fsPath.normalizeForCompare('c:/users/me', 'win32'), 'c:\\users\\me');
  assert.equal(fsPath.normalizeForCompare('/Users/example-Me/', 'posix'), '/Users/example-Me');
  assert.equal(fsPath.normalizeForCompare('/Users/example-Me/', 'linux'), '/Users/example-Me');
});

test('samePath compares within one flavor only', () => {
  assert.equal(fsPath.samePath('C:\\Users\\Me', 'c:/users/me/', 'win32'), true);
  assert.equal(fsPath.samePath('/Users/example-Me', '/users/example-me', 'posix'), false);
  assert.equal(fsPath.samePath('/Users/example-Me', '/Users/example-Me/', 'linux'), true);
});

test('isUnder on win32 folds case and accepts both separators', () => {
  assert.equal(fsPath.isUnder('C:\\Users\\Me\\x', 'c:/users/me', 'win32'), true);
  assert.equal(fsPath.isUnder('C:\\Users\\Mex', 'C:\\Users\\Me', 'win32'), false);
  assert.equal(fsPath.isUnder('C:\\Users\\Me', 'C:\\Users\\Me', 'win32'), true);
  assert.equal(fsPath.isUnder('/Users/example-me/x', '/Users/example-me', 'linux'), true);
  assert.equal(fsPath.isUnder('/Users/example-mex', '/Users/example-me', 'linux'), false);
});

test('splitSegments keeps the win32 drive letter as the first segment', () => {
  assert.deepEqual(fsPath.splitSegments('C:\\Users\\Me', 'win32'), ['C:', 'Users', 'Me']);
  assert.deepEqual(fsPath.splitSegments('C:/Users/example-me/', 'win32'), ['C:', 'Users', 'example-me']);
  assert.deepEqual(fsPath.splitSegments('/Users/example-Me', 'linux'), ['Users', 'example-Me']);
  assert.deepEqual(fsPath.splitSegments('C:\\Users\\Me', 'linux'), ['C:\\Users\\Me']);
});

test('baseName returns the last segment on both flavors', () => {
  assert.equal(fsPath.baseName('C:\\Users\\Me\\app.js', 'win32'), 'app.js');
  assert.equal(fsPath.baseName('C:\\Users\\Me\\', 'win32'), 'Me');
  assert.equal(fsPath.baseName('/Users/example-me/app.js', 'linux'), 'app.js');
});

test('shortenHome uses the server-supplied home when given and the known prefixes otherwise', () => {
  assert.equal(fsPath.shortenHome('C:\\Users\\me\\ws\\app', 'win32', 'C:\\Users\\me'), '~\\ws\\app');
  assert.equal(fsPath.shortenHome('C:\\Users\\me', 'win32', 'C:\\Users\\me'), '~');
  assert.equal(fsPath.shortenHome('D:\\other\\x', 'win32', 'C:\\Users\\me'), 'D:\\other\\x');
  assert.equal(fsPath.shortenHome('C:\\Users\\me\\ws\\app', 'win32'), '~\\ws\\app');
  assert.equal(fsPath.shortenHome('/home/me/ws/app', 'linux'), '~/ws/app');
  assert.equal(fsPath.shortenHome('/srv/data', 'linux'), '/srv/data');
  assert.equal(fsPath.shortenHome('/Users/example-me/ws', 'posix', '/Users/example-me'), '~/ws');
});

test('quoteArg is the sh rule on posix and the PowerShell rule on win32', () => {
  assert.equal(fsPath.quoteArg("it's", 'posix'), "'it'\\''s'");
  assert.equal(fsPath.quoteArg("it's", 'win32'), "'it''s'");
  assert.equal(fsPath.quoteArg('plain', 'linux'), "'plain'");
});

test('toFileUrlPath maps a win32 path to a /C:/ URL path and leaves posix alone', () => {
  assert.equal(fsPath.toFileUrlPath('C:\\a b\\c', 'win32'), '/C:/a%20b/c');
  assert.equal(fsPath.toFileUrlPath('/Users/example-me/a b', 'linux'), '/Users/example-me/a b');
});

test('uncertainPathReasons names the six win32 forms and stays empty for a plain path', () => {
  const reasons = (value) => fsPath.uncertainPathReasons(value, 'win32');
  assert.deepEqual(reasons('C:\\a\\b.txt:s'), ['ads']);
  assert.deepEqual(reasons('C:\\a\\b.'), ['trailing-dot-space']);
  assert.deepEqual(reasons('C:\\a\\b '), ['trailing-dot-space']);
  assert.deepEqual(reasons('C:\\PROGRA~1\\x'), ['short-name']);
  assert.deepEqual(reasons('C:\\a\\NUL.txt'), ['device-name']);
  assert.deepEqual(reasons('C:\\a\\COM10'), []);
  assert.deepEqual(reasons('\\\\?\\C:\\a'), ['namespace-prefix']);
  assert.deepEqual(reasons('\\\\.\\C:\\a'), ['namespace-prefix']);
  assert.deepEqual(reasons('\\\\srv\\share\\a'), ['unc']);
  assert.deepEqual(reasons('C:\\Users\\Me\\.ssh\\id'), []);
  assert.deepEqual(fsPath.uncertainPathReasons('/Users/example-me/.ssh/id', 'linux'), []);
});

test('msysToWindows maps a Git Bash drive path and refuses anything else', () => {
  assert.equal(fsPath.msysToWindows('/c/Users/me'), 'C:\\Users\\me');
  assert.equal(fsPath.msysToWindows('/c'), 'C:\\');
  assert.equal(fsPath.msysToWindows('/tmp/x'), null);
  assert.equal(fsPath.msysToWindows('/usr/bin'), null);
  assert.equal(fsPath.msysToWindows('relative/x'), null);
});

test('homeDir and homeEnv read and rebuild the home directory', () => {
  assert.equal(fsPath.homeDir(), os.homedir());
  assert.deepEqual(fsPath.homeEnv('C:\\Users\\me'), { HOME: 'C:\\Users\\me', USERPROFILE: 'C:\\Users\\me' });
});

test('tmpRoot is os.tmpdir() on posix and a directory under the private root on win32', () => {
  assert.equal(fsPath.tmpRoot({ platform: 'linux' }), os.tmpdir());
  assert.equal(fsPath.tmpRoot({ platform: 'win32', dataDir: 'C:\\Users\\me\\.memda' }), path.win32.join('C:\\Users\\me\\.memda', 'tmp'));
});
