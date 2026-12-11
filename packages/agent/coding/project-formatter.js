'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const CONFIG_PATHS = ['.memda/config.json'];

function insideRoot(candidate, root) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function readJson(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
}

function projectConfig(projectRoot) {
  for (const relative of CONFIG_PATHS) {
    const config = readJson(path.join(projectRoot, relative));
    if (config) return config;
  }
  return {};
}

function findPackageRoot(filePath, projectRoot) {
  const boundary = path.resolve(projectRoot || path.dirname(filePath));
  let current = path.dirname(path.resolve(filePath));
  while (insideRoot(current, boundary)) {
    if (fs.existsSync(path.join(current, 'package.json'))) return current;
    if (current === boundary) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return fs.existsSync(path.join(boundary, 'package.json')) ? boundary : null;
}

function dependencyDeclared(pkg, name) {
  return Boolean(pkg?.devDependencies?.[name] || pkg?.dependencies?.[name]);
}

function configuredFormatter(config, filePath, projectRoot) {
  const extension = path.extname(filePath).toLowerCase();
  const map = config.formatters && typeof config.formatters === 'object' ? config.formatters : {};
  const entry = map[extension] || map[extension.slice(1)] || map['*'];
  if (!entry) return null;
  const command = Array.isArray(entry) ? entry[0] : entry.command;
  const configuredArgs = Array.isArray(entry) ? entry.slice(1) : (Array.isArray(entry.args) ? entry.args : []);
  if (!command) return null;
  const binName = path.basename(command);
  const executable = path.isAbsolute(command)
    ? command
    : (String(command).startsWith('./') ? path.resolve(projectRoot, command) : path.join(projectRoot, 'node_modules', '.bin', binName));
  if (!insideRoot(executable, projectRoot) || !fs.existsSync(executable)) return null;
  return {
    name: `configured:${binName}`,
    command: executable,
    args: configuredArgs.map((arg) => String(arg).replaceAll('{file}', filePath)),
    cwd: projectRoot,
  };
}

function detectProjectFormatter(filePath, { projectRoot } = {}) {
  const root = path.resolve(projectRoot || path.dirname(filePath));
  if (process.env.MEMDA_CODING_AUTO_FORMAT === '0') return { enabled: false, reason: 'environment_opt_out' };
  const config = projectConfig(root);
  if (config.autoFormat === false || config.format?.enabled === false) return { enabled: false, reason: 'project_opt_out' };

  const configured = configuredFormatter(config, path.resolve(filePath), root);
  if (configured) return { enabled: true, ...configured };

  const packageRoot = findPackageRoot(filePath, root);
  if (!packageRoot) return { enabled: false, reason: 'no_project_formatter' };
  const pkg = readJson(path.join(packageRoot, 'package.json')) || {};
  const localBin = (name) => path.join(packageRoot, 'node_modules', '.bin', name);

  // Prefer the project's own Prettier dependency. Never consult PATH or install.
  if (dependencyDeclared(pkg, 'prettier') && fs.existsSync(localBin('prettier'))) {
    return { enabled: true, name: 'prettier', command: localBin('prettier'), args: ['--write', '--ignore-unknown', path.resolve(filePath)], cwd: packageRoot };
  }
  if (dependencyDeclared(pkg, '@biomejs/biome') && fs.existsSync(localBin('biome'))) {
    return { enabled: true, name: 'biome', command: localBin('biome'), args: ['format', '--write', path.resolve(filePath)], cwd: packageRoot };
  }
  return { enabled: false, reason: 'no_project_formatter' };
}

async function formatEditedFile(filePath, { projectRoot, timeoutMs = 10000 } = {}) {
  const resolved = path.resolve(filePath);
  const detected = detectProjectFormatter(resolved, { projectRoot });
  if (!detected.enabled) {
    return { attempted: false, formatted: false, reason: detected.reason, content: fs.readFileSync(resolved, 'utf8') };
  }
  try {
    const result = await execFileAsync(detected.command, detected.args, {
      cwd: detected.cwd,
      timeout: Math.max(100, Number(timeoutMs) || 10000),
      maxBuffer: 2 * 1024 * 1024,
      env: process.env,
    });
    return {
      attempted: true,
      formatted: true,
      formatter: detected.name,
      stdout: String(result.stdout || '').slice(0, 4000),
      stderr: String(result.stderr || '').slice(0, 4000),
      content: fs.readFileSync(resolved, 'utf8'),
    };
  } catch (error) {
    return {
      attempted: true,
      formatted: false,
      formatter: detected.name,
      error: String(error?.stderr || error?.message || 'formatter failed').slice(0, 4000),
      content: fs.readFileSync(resolved, 'utf8'),
    };
  }
}

module.exports = {
  detectProjectFormatter,
  formatEditedFile,
  findPackageRoot,
  projectConfig,
};
