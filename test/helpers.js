'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Store = require('../bin/store.js');

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const BIN_ROOT = path.join(PACKAGE_ROOT, 'bin');
const REAL_RUNTIME = path.join(os.homedir(), '.zcode', 'te');

function isWithin(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function assertIsolatedRoot(root) {
  const resolved = path.resolve(root);
  if (isWithin(REAL_RUNTIME, resolved) || isWithin(PACKAGE_ROOT, resolved)) {
    throw new Error('Тестовый runtime должен находиться вне пакета и личного ~/.zcode/te');
  }
}

function createWorkspace(t) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'te-zcode-test-'));
  const home = path.join(temporary, 'home');
  const root = path.join(temporary, 'runtime');
  const cwd = path.join(temporary, 'project');
  for (const directory of [home, root, cwd]) fs.mkdirSync(directory, { recursive: true });
  assertIsolatedRoot(root);
  t.after(() => {
    Store.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  });

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TE_ZCODE_ROOT: root,
    TE_ZCODE_USER_CONFIG: path.join(home, '.zcode', 'cli', 'config.json'),
    ZCODE_PROJECT_DIR: cwd,
    ZCODE_SESSION_ID: '',
    NO_COLOR: '1'
  };

  function writeConfig(value) {
    const serialized = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    fs.writeFileSync(path.join(root, 'config.json'), serialized);
  }

  function run(script, args = [], options = {}) {
    const result = spawnSync(process.execPath, [path.join(BIN_ROOT, script), ...args], {
      cwd: options.cwd || cwd,
      env: { ...env, ...(options.env || {}) },
      input: options.input,
      encoding: 'utf8',
      timeout: options.timeout || 15000,
      maxBuffer: 1024 * 1024,
      windowsHide: true
    });
    if (result.error) throw result.error;
    return result;
  }

  function runHook(script, payload, options = {}) {
    return run(script, [], { ...options, input: JSON.stringify(payload) });
  }

  return { temporary, home, root, cwd, env, writeConfig, run, runHook };
}

function payload(workspace, overrides = {}) {
  return {
    cwd: workspace.cwd,
    session_id: 'synthetic-session',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    tool_response: { output: 'ok' },
    ...overrides
  };
}

function parseOutput(result) {
  const text = String(result.stdout || '').trim();
  if (!text) return null;
  try { return JSON.parse(text); }
  catch (e) {
    for (const line of text.split(/\r?\n/).reverse()) {
      try { return JSON.parse(line); } catch (ignored) { /* следующая строка */ }
    }
    return null;
  }
}

function isolatedStatePath(runtimeRoot, name) {
  if (!/^[a-z0-9.-]+$/i.test(name) || name.includes('..')) throw new Error('Unsafe test state filename');
  const runtime = path.resolve(runtimeRoot);
  const stateRoot = path.resolve(runtime, 'state');
  if (path.relative(runtime, stateRoot) !== 'state') throw new Error('State root escaped runtime');
  const target = path.resolve(stateRoot, name);
  if (path.dirname(target) !== stateRoot || !target.startsWith(stateRoot + path.sep)) {
    throw new Error('State file escaped runtime');
  }
  return target;
}

function retryStateFiles(runtimeRoot) {
  const stateRoot = path.resolve(runtimeRoot, 'state');
  const relative = path.relative(path.resolve(runtimeRoot), stateRoot);
  if (relative !== 'state') throw new Error('Retry state must stay inside the isolated runtime');
  if (!fs.existsSync(stateRoot)) return [];
  return fs.readdirSync(stateRoot)
    .filter(name => /^loop-pretool-[a-f0-9]{64}-[a-f0-9]{64}\.json$/.test(name))
    .map(name => isolatedStatePath(runtimeRoot, name));
}

function walkFiles(root) {
  if (!fs.existsSync(root)) return [];
  const output = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || entry.name === '.git' || entry.name === 'node_modules') continue;
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) output.push(...walkFiles(file));
    else if (entry.isFile()) output.push(file);
  }
  return output;
}

module.exports = {
  PACKAGE_ROOT,
  BIN_ROOT,
  REAL_RUNTIME,
  assertIsolatedRoot,
  createWorkspace,
  payload,
  parseOutput,
  isolatedStatePath,
  retryStateFiles,
  walkFiles,
  fs,
  os,
  path
};
