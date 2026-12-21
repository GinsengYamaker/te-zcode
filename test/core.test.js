'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../bin/lib.js');
const Store = require('../bin/store.js');
const SessionStart = require('../bin/session-start.js');
const PromptLog = require('../bin/prompt-log.js');
const Pretool = require('../bin/pretool.js');
const { createWorkspace, fs, path } = require('./helpers.js');

test('safe defaults disable collection and pruning', () => {
  assert.equal(L.DEFAULTS.enabled, false);
  assert.equal(L.DEFAULTS.traceEnabled, false);
  assert.equal(L.DEFAULTS.storeEnabled, false);
  assert.equal(L.DEFAULTS.promptLogEnabled, false);
  assert.equal(L.DEFAULTS.enforce, false);
  assert.equal(L.DEFAULTS.pruneSessionsFiles, false);
});

test('project and session identities do not collapse distinct values', () => {
  const root = path.parse(process.cwd()).root;
  const projectA = path.join(root, 'project-a');
  const projectB = path.join(root, 'project-b');
  assert.notEqual(L.slugFor(projectA), L.slugFor(projectB));
  assert.notEqual(L.safeSessionId('a/b'), L.safeSessionId('a_b'));
  assert.match(L.safeSessionId('synthetic'), /^[a-f0-9]{64}$/);
  assert.notEqual(L.loopStateFile(path.join(root, 'a'), 'same'), L.loopStateFile(path.join(root, 'b'), 'same'));
});

test('generated names pass allowlists and traversal is rejected', () => {
  const root = path.parse(process.cwd()).root;
  const example = path.join(root, 'example');
  const trace = path.basename(L.sessionTraceFile(example, 'synthetic'));
  const state = path.basename(L.loopStateFile(example, 'synthetic'));
  assert.equal(L.isSessionTraceName(trace), true);
  assert.equal(L.isLoopStateName(state), true);
  assert.equal(L.isSessionTraceName('../outside.jsonl'), false);
  assert.equal(L.isLoopStateName('loop-foreign.json'), false);

  const longestBase = path.join(root, 'a'.repeat(30));
  const longestTrace = path.basename(L.sessionTraceFile(longestBase, 'synthetic'));
  const longestState = path.basename(L.loopStateFile(longestBase, 'synthetic'));
  assert.equal(L.isSessionTraceName(longestTrace), true);
  assert.equal(L.isLoopStateName(longestState), true);
});

test('error helpers classify stable failures', () => {
  assert.equal(L.errClass('file has been modified since read'), 'edit-stale-file');
  assert.equal(L.errClass('could not resolve host example.invalid'), 'network:dns');
  assert.equal(L.errHash('Error: /tmp/a/123'), L.errHash('Error: /tmp/b/456'));
  assert.notEqual(L.errHash('Error: first'), L.errHash('Error: second'));
  assert.equal(L.isNoisyProposal('Bash', 'SyntaxError', 'bad syntax').noisy, true);
});

test('store pure helpers preserve content and quote queries', () => {
  const chunks = Store.chunkText('а'.repeat(2000));
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join('').replace(/а/g, '').length, 0);
  assert.equal(Store.ftsQuery('миграции "база"'), '"миграции"* "база"*');
  assert.equal(Store.canonCmd('alpha   beta'), 'alpha beta');
});

test('facts and compact helpers keep their contracts', () => {
  const parsed = SessionStart.parseFacts('## Проверенные факты\n- [x] первая\n## Черновики\n- [ ] вторая');
  assert.deepEqual(parsed.confirmed, ['первая']);
  assert.deepEqual(parsed.drafts, ['вторая']);
  assert.equal(SessionStart.compactRequested({ source: 'compact' }), true);
  assert.equal(SessionStart.compactRequested({ source: 'startup' }), false);
  assert.equal(PromptLog.isMetaPrompt('compact'), true);
  assert.equal(PromptLog.isMetaPrompt('compactify проект'), false);
});

test('malformed config fails closed in an isolated runtime', t => {
  const workspace = createWorkspace(t);
  const previous = process.env.TE_ZCODE_ROOT;
  process.env.TE_ZCODE_ROOT = workspace.root;
  t.after(() => {
    if (previous === undefined) delete process.env.TE_ZCODE_ROOT;
    else process.env.TE_ZCODE_ROOT = previous;
  });
  workspace.writeConfig('{bad json');
  const config = L.loadConfig();
  assert.equal(config.enabled, false);
  assert.equal(config.traceEnabled, false);
  assert.equal(config.configError, true);
});

test('verification and command helpers match hook inputs', () => {
  const command = ['npm', 'test'].join(' ');
  assert.equal(L.isVerification(command), true);
  assert.equal(L.isVerification('echo hello'), false);
  assert.equal(L.commandOf('Bash', { command }), command);
  assert.equal(L.commandOf('Read', { command }), '');
});

test('mutateState does not write when the file lock is unavailable', t => {
  const workspace = createWorkspace(t);
  const file = path.join(workspace.root, 'state.json');
  const lock = L.acquireLock(file);
  assert.ok(lock);
  try {
    assert.throws(() => L.mutateState(file, state => { state.changed = true; }), /file lock unavailable/);
    assert.equal(fs.existsSync(file), false);
  } finally {
    L.releaseLock(lock);
  }
});

test('pretool treats empty binary files as binary when threshold is zero', t => {
  const workspace = createWorkspace(t);
  const file = path.join(workspace.cwd, 'empty.pdf');
  fs.writeFileSync(file, '');
  const result = Pretool.evaluate({
    tool_name: 'Read',
    tool_input: { file_path: file }
  }, { enforceMinBytes: 300, enforceBinaryMinBytes: 0 }, workspace.cwd);
  assert.equal(result.blocked, true);
  assert.equal(result.why, 'binary');
});
