'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE_LIMITS = Object.freeze({ tokenizer: 64 * 1024 * 1024, config: 2 * 1024 * 1024, template: 1024 * 1024 });
const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

function readSource(sourcePath, maxBytes) {
  const fd = fs.openSync(sourcePath, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) throw new Error('invalid source asset');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function ensureAssetDirectory(dataDir) {
  const root = path.resolve(dataDir);
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('invalid data directory');
  const assets = path.join(root, 'model-tokenizers');
  try {
    const stat = fs.lstatSync(assets);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('invalid asset directory');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fs.mkdirSync(assets, { mode: 0o700 });
  }
  return assets;
}

function verifyExisting(target, digest) {
  let fd;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || sha256(fs.readFileSync(fd)) !== digest) throw new Error('existing asset is corrupt');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function installAsset(directory, bytes) {
  const digest = sha256(bytes);
  const target = path.join(directory, digest);
  if (verifyExisting(target, digest)) return digest;
  const temporary = path.join(directory, `.install-${crypto.randomBytes(12).toString('hex')}`);
  let fd;
  try {
    fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    try {
      fs.linkSync(temporary, target);
    } catch (error) {
      if (error.code !== 'EEXIST' || !verifyExisting(target, digest)) throw error;
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // ENOENT means the temporary link was already removed; every other cleanup failure is significant.
    }
  }
  return digest;
}

function installModelTokenizerAssets({ dataDir, tokenizerPath, configPath, templatePath } = {}) {
  if (![dataDir, tokenizerPath, configPath, templatePath].every((value) => typeof value === 'string' && value.length > 0)) {
    throw new TypeError('data directory and all three local asset paths are required');
  }
  const tokenizerBytes = readSource(tokenizerPath, SOURCE_LIMITS.tokenizer);
  const configBytes = readSource(configPath, SOURCE_LIMITS.config);
  const templateBytes = readSource(templatePath, SOURCE_LIMITS.template);
  const directory = ensureAssetDirectory(dataDir);
  const hashes = {
    tokenizer_sha256: installAsset(directory, tokenizerBytes),
    config_sha256: installAsset(directory, configBytes),
    template_sha256: installAsset(directory, templateBytes),
  };
  return { hashes, directory };
}

function parseArguments(argv) {
  const options = {};
  const mapping = { '--data-dir': 'dataDir', '--tokenizer': 'tokenizerPath', '--config': 'configPath', '--template': 'templatePath' };
  for (let index = 0; index < argv.length; index += 2) {
    const key = mapping[argv[index]];
    if (!key || typeof argv[index + 1] !== 'string' || argv[index + 1].startsWith('--') || Object.hasOwn(options, key)) {
      throw new TypeError('usage: install-model-tokenizer.js --data-dir DIR --tokenizer FILE --config FILE --template FILE');
    }
    options[key] = argv[index + 1];
  }
  return options;
}

if (require.main === module) {
  try {
    const result = installModelTokenizerAssets(parseArguments(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify({ ...result.hashes, directory: result.directory })}\n`);
  } catch {
    process.stderr.write('tokenizer asset installation failed\n');
    process.exitCode = 1;
  }
}

module.exports = { installModelTokenizerAssets, parseArguments };
