'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PACKAGE_ROOT, BIN_ROOT, createWorkspace, parseOutput } = require('./helpers.js');

test('package contains only expected public source files', () => {
  const expected = [
    'lib.js', 'loop-guard.js', 'pretool.js', 'pretool-paths.js', 'pretool-shell.candidate.js',
    'prompt-log.js', 'session-start.js', 'stop.js', 'store.js', 'te.js', 'trace.js'
  ];
  const actual = fs.readdirSync(BIN_ROOT).filter(name => name.endsWith('.js')).sort();
  assert.deepEqual(actual, expected.sort());
  assert.equal(fs.existsSync(path.join(PACKAGE_ROOT, 'package.json')), true);
});

test('default hook invocation creates no runtime data', t => {
  const workspace = createWorkspace(t);
  const result = workspace.runHook('trace.js', {
    cwd: workspace.cwd,
    session_id: 'synthetic-session',
    tool_name: 'Read',
    tool_input: { file_path: 'notes.md' },
    tool_response: { output: 'ok' }
  });
  assert.equal(result.status, 0);
  assert.equal(parseOutput(result), null);
  assert.equal(fs.existsSync(path.join(workspace.root, 'sessions')), false);
  assert.equal(fs.existsSync(path.join(workspace.root, 'state')), false);
});

test('example config is valid JSON and keeps sensitive options off', () => {
  const config = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'config.example.json'), 'utf8'));
  for (const key of ['enabled', 'traceEnabled', 'debug', 'storeEnabled', 'promptLogEnabled', 'enforce', 'pruneSessionsFiles']) {
    assert.equal(config[key], false, key);
  }
  assert.equal(config.maxSessionsFiles, 100);
});
