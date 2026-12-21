'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../bin/lib.js');
const CLI = require('../bin/te.js');
const Store = require('../bin/store.js');
const Stop = require('../bin/stop.js');
const { createWorkspace, payload, parseOutput, fs, path } = require('./helpers.js');

function withRoot(t, workspace) {
  const previous = process.env.TE_ZCODE_ROOT;
  process.env.TE_ZCODE_ROOT = workspace.root;
  t.after(() => {
    if (previous === undefined) delete process.env.TE_ZCODE_ROOT;
    else process.env.TE_ZCODE_ROOT = previous;
  });
}

test('installer preserves foreign hooks and global settings', () => {
  const own = CLI.hookDecls();
  const foreign = { type: 'process', command: process.execPath, args: ['/tmp/trace.js'] };
  const current = {
    enabled: false,
    timeoutMs: 1234,
    events: {
      PostToolUse: [{ matcher: 'Bash', hooks: [foreign, ...own.events.PostToolUse[0].hooks] }],
      CustomEvent: [{ hooks: [{ type: 'process', command: 'foreign-command' }] }]
    }
  };
  const merged = CLI.mergeHooks(current);
  assert.equal(merged.enabled, false);
  assert.equal(merged.timeoutMs, 1234);
  assert.equal(merged.events.PostToolUse[0].hooks.some(hook => hook.args[0] === '/tmp/trace.js'), true);
  assert.deepEqual(merged.events.CustomEvent, current.events.CustomEvent);
  const removed = CLI.removeTeHooks(merged);
  assert.equal(removed.events.PostToolUse[0].hooks.length, 1);
  assert.equal(removed.events.PostToolUse[0].hooks[0].args[0], '/tmp/trace.js');
  assert.equal(CLI.isTeHook(foreign), false);

  const foreignEmpty = { enabled: false, events: { Empty: [], Group: [{ matcher: 'X', hooks: [] }] } };
  assert.deepEqual(CLI.removeTeHooks(foreignEmpty), foreignEmpty);
});

test('real install-user and uninstall-user preserve foreign config', t => {
  const workspace = createWorkspace(t);
  const configPath = path.join(workspace.home, '.zcode', 'cli', 'config.json');
  const foreign = { type: 'process', command: process.execPath, args: ['/tmp/trace.js'] };
  const original = {
    enabled: false,
    timeoutMs: 1234,
    hooks: {
      enabled: false,
      timeoutMs: 4321,
      events: {
        PostToolUse: [{ matcher: 'Bash', hooks: [foreign] }],
        Empty: [],
        Custom: [{ hooks: [] }]
      }
    }
  };
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(original, null, 2));

  const installed = workspace.run('te.js', ['install-user']);
  assert.equal(installed.status, 0, installed.stderr);
  const withTe = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(withTe.enabled, false);
  assert.equal(withTe.timeoutMs, 1234);
  assert.equal(withTe.hooks.enabled, false);
  assert.equal(withTe.hooks.timeoutMs, 4321);
  assert.equal(withTe.hooks.events.PostToolUse[0].hooks.some(hook => hook.args[0] === '/tmp/trace.js'), true);
  assert.equal(CLI.containsTeHooks(withTe.hooks), true);
  assert.deepEqual(withTe.hooks.events.Empty, []);
  assert.deepEqual(withTe.hooks.events.Custom, [{ hooks: [] }]);

  const uninstalled = workspace.run('te.js', ['uninstall-user']);
  assert.equal(uninstalled.status, 0, uninstalled.stderr);
  const restored = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.deepEqual(restored, original);
  assert.equal(fs.existsSync(configPath + '.bak'), true);
});

test('empty installer config is rejected without being replaced', t => {
  const workspace = createWorkspace(t);
  const config = path.join(workspace.home, '.zcode', 'cli', 'config.json');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, '');
  const result = workspace.run('te.js', ['install-user']);
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(config, 'utf8'), '');
});

test('broken installer JSON is not overwritten', t => {
  const workspace = createWorkspace(t);
  const config = path.join(workspace.home, '.zcode', 'cli', 'config.json');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, '{broken');
  const result = workspace.run('te.js', ['install-user']);
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(config, 'utf8'), '{broken');
});

test('loop guard emits once at threshold and resets after another error', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, traceEnabled: false, loopThreshold: 3 });
  const input = payload(workspace, {
    tool_name: 'Read',
    error: 'synthetic failure'
  });
  const outputs = [];
  for (let index = 0; index < 4; index++) {
    outputs.push(workspace.runHook('loop-guard.js', input));
  }
  assert.equal(parseOutput(outputs[0]), null);
  assert.equal(parseOutput(outputs[1]), null);
  assert.ok(parseOutput(outputs[2]));
  assert.equal(parseOutput(outputs[3]), null);

  workspace.runHook('loop-guard.js', { ...input, error: 'different failure' });
  const afterReset = workspace.runHook('loop-guard.js', input);
  assert.equal(parseOutput(afterReset), null);
});

test('pretool denies first whole read and permits second attempt', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'data.json');
  fs.writeFileSync(file, JSON.stringify({ value: 'x'.repeat(100) }));
  const input = payload(workspace, {
    tool_name: 'Read',
    tool_input: { file_path: file }
  });
  const first = workspace.runHook('pretool.js', input);
  const firstOutput = parseOutput(first);
  assert.equal(firstOutput.hookSpecificOutput.permissionDecision, 'deny');
  const second = workspace.runHook('pretool.js', input);
  assert.equal(parseOutput(second), null);
});

test('store is opt-in and journal rows are project/session scoped', t => {
  const workspace = createWorkspace(t);
  withRoot(t, workspace);
  assert.equal(Store.open(workspace.cwd), null);
  assert.equal(fs.existsSync(Store.dbPathFor(workspace.cwd)), false);

  workspace.writeConfig({ enabled: false, storeEnabled: true, traceEnabled: false });
  assert.equal(Store.open(workspace.cwd), null);
  assert.equal(fs.existsSync(Store.dbPathFor(workspace.cwd)), false);

  workspace.writeConfig({ enabled: true, storeEnabled: true, traceEnabled: false });
  if (!Store.available()) {
    assert.equal(Store.open(workspace.cwd), null);
    assert.equal(fs.existsSync(Store.dbPathFor(workspace.cwd)), false);
    return;
  }
  assert.equal(Store.journal(workspace.cwd, 'synthetic-a', { kind: 'prompt', body: 'первый запрос' }), true);
  assert.equal(Store.journal(workspace.cwd, 'synthetic-b', { kind: 'prompt', body: 'второй запрос' }), true);
  assert.equal(Store.journalRow(workspace.cwd, 1, 'synthetic-a').body, 'первый запрос');
  assert.equal(Store.journalRow(workspace.cwd, 1, 'synthetic-b'), null);
  assert.equal(Store.journalRow(workspace.cwd, 1, ''), null);

  const indexed = Store.indexSource(workspace.cwd, 'synthetic-a', {
    kind: 'content', label: 'synthetic', text: 'проверка миграции базы и повторного поиска'
  });
  assert.equal(indexed.ok, true);
  const found = Store.search(workspace.cwd, 'synthetic-a', { query: 'миграции', scope: 'session', limit: 5 });
  assert.equal(found.ok, true);
  assert.ok(found.hits.length >= 1);
  assert.equal(Store.search(workspace.cwd, 'synthetic-b', { query: 'миграции', scope: 'session', limit: 5 }).hits.length, 0);
  Store.close();
});

test('prompt log requires both opt-ins and ignores meta prompts', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, promptLogEnabled: true, storeEnabled: false });
  let result = workspace.runHook('prompt-log.js', { cwd: workspace.cwd, session_id: 'synthetic', prompt: 'синтетический запрос пользователя' });
  assert.equal(result.status, 0);
  assert.equal(fs.readdirSync(workspace.root).some(name => name.endsWith('.db')), false);

  workspace.writeConfig({ enabled: true, promptLogEnabled: true, storeEnabled: true });
  result = workspace.runHook('prompt-log.js', { cwd: workspace.cwd, session_id: 'synthetic', prompt: 'compact' });
  assert.equal(result.status, 0);
  const dbFiles = fs.readdirSync(workspace.root).filter(name => name.endsWith('.db'));
  assert.equal(dbFiles.length, 0);

  result = workspace.runHook('prompt-log.js', { cwd: workspace.cwd, session_id: 'synthetic', prompt: 'синтетический запрос пользователя' });
  assert.equal(result.status, 0);
  const capable = Store.available();
  assert.equal(fs.readdirSync(workspace.root).some(name => name.endsWith('.db')), capable);
});

test('pruning is opt-in and preserves damaged source lines in archive', t => {
  const workspace = createWorkspace(t);
  withRoot(t, workspace);
  workspace.writeConfig({ enabled: true, traceEnabled: false, pruneSessionsFiles: false });
  L.ensureDirs();
  const trace = L.sessionTraceFile(workspace.cwd, 'synthetic-old');
  fs.writeFileSync(trace, '{"ts":"2026-01-01T00:00:00Z","ev":"guard","tool":"Read"}\nnot-json\n');
  const old = (Date.now() - 10000) / 1000;
  fs.utimesSync(trace, old, old);

  const cfg = { ...L.DEFAULTS, enabled: true, pruneSessionsFiles: false, maxSessionsFiles: 0, sessionGraceMs: 0 };
  assert.equal(Stop.archiveAndPrune(cfg).skipped, true);
  assert.equal(fs.existsSync(trace), true);

  const disabled = Stop.archiveAndPrune({ ...cfg, enabled: false, pruneSessionsFiles: true });
  assert.equal(disabled.skipped, true);
  assert.equal(fs.existsSync(trace), true);

  cfg.pruneSessionsFiles = true;
  const result = Stop.archiveAndPrune(cfg);
  assert.equal(result.pruned, 1);
  assert.equal(result.archived, 2);
  assert.equal(fs.existsSync(trace), false);
  const archive = fs.readFileSync(path.join(workspace.root, 'events-archive.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(archive.length, 2);
  assert.ok(archive.every(record => typeof record.archive_id === 'string' && record.archive_id.length === 64));
  assert.ok(archive.some(record => record.ev === 'damaged-source-line'));

  // Тот же источник повторно: stable archive_id не должен создать дубли.
  fs.writeFileSync(trace, '{"ts":"2026-01-01T00:00:00Z","ev":"guard","tool":"Read"}\nnot-json\n');
  fs.utimesSync(trace, old, old);
  const repeated = Stop.archiveAndPrune(cfg);
  assert.equal(repeated.pruned, 1);
  assert.equal(repeated.archived, 0);
  const archiveAfterRepeat = fs.readFileSync(path.join(workspace.root, 'events-archive.jsonl'), 'utf8').trim().split('\n');
  assert.equal(archiveAfterRepeat.length, 2);
});

test('consolidate filters old events by timestamp even in a fresh file', t => {
  const workspace = createWorkspace(t);
  withRoot(t, workspace);
  workspace.writeConfig({ enabled: true, traceEnabled: true, minSessionsForFact: 2, consolidateDays: 14 });
  L.ensureDirs();
  const fresh = new Date().toISOString();
  const old = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
  const error = 'could not resolve host synthetic.invalid';
  const errorClass = L.errClass(error);
  const errorHash = L.errHash(error);
  const makeRecord = timestamp => JSON.stringify({
    ts: timestamp, ev: 'failure', tool: 'Bash', err: error, errClass: errorClass, errHash: errorHash, cwd: workspace.cwd
  });
  for (const sid of ['synthetic-a', 'synthetic-b']) {
    fs.writeFileSync(L.sessionTraceFile(workspace.cwd, sid), makeRecord(old) + '\n' + makeRecord(fresh) + '\n');
  }
  const result = workspace.run('te.js', ['consolidate', '--days', '14', '--dir', workspace.cwd]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /2 сессиях/);

  for (const sid of ['synthetic-a', 'synthetic-b']) {
    fs.writeFileSync(L.sessionTraceFile(workspace.cwd, sid), makeRecord(old) + '\n');
  }
  const onlyOld = workspace.run('te.js', ['consolidate', '--days', '14', '--dir', workspace.cwd]);
  assert.equal(onlyOld.status, 0, onlyOld.stderr);
  assert.doesNotMatch(onlyOld.stdout, /Предложения фактов/);
  assert.match(onlyOld.stdout, /не найдено/);
});

test('трасса выдаёт подсказку о чтении кусками один раз, а проверка сбрасывает счётчики guard', t => {
  const workspace = createWorkspace(t);
  withRoot(t, workspace);
  workspace.writeConfig({ enabled: true, traceEnabled: true, storeEnabled: false });
  const readInput = payload(workspace, {
    tool_name: 'Read',
    tool_input: { file_path: 'notes.md', offset: 1, limit: 20 },
    tool_response: { output: 'ok' }
  });
  const outputs = [];
  for (let index = 0; index < 9; index++) outputs.push(workspace.runHook('trace.js', readInput));
  assert.equal(parseOutput(outputs[7]).additionalContext.includes('прочитан 8 раз'), true);
  assert.equal(parseOutput(outputs[8]), null);

  const stateFile = L.loopStateFile(workspace.cwd, 'synthetic-session');
  const before = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(before.reads['notes.md'].calls, 9);
  assert.equal(before.reads['notes.md'].hinted, true);

  const verifyInput = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: ['npm', 'test'].join(' ') },
    tool_response: { output: 'ok' }
  });
  workspace.runHook('trace.js', verifyInput);
  const after = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(after.verifCount, 1);
  assert.equal(after.verifSeq, 1);
});

test('compact SessionStart includes state only when store is enabled', t => {
  const workspace = createWorkspace(t);
  withRoot(t, workspace);
  workspace.writeConfig({ enabled: true, storeEnabled: true, traceEnabled: false, maxContextChars: 10000 });
  if (!Store.available()) return;
  assert.equal(Store.journal(workspace.cwd, 'synthetic-session', {
    kind: 'prompt', body: 'синтетический запрос для compact'
  }), true);
  const block = Store.stateBlock(workspace.cwd, 'synthetic-session');
  assert.ok(block);
  assert.ok(Buffer.byteLength(block) <= Store.STATE_BUDGET);
  Store.close();

  const result = workspace.runHook('session-start.js', {
    cwd: workspace.cwd,
    session_id: 'synthetic-session',
    source: 'compact'
  });
  const output = parseOutput(result);
  assert.ok(output);
  assert.match(output.additionalContext, /te_state/);
  assert.match(output.additionalContext, /синтетический запрос для compact/);

  const ordinary = workspace.runHook('session-start.js', {
    cwd: workspace.cwd,
    session_id: 'synthetic-session',
    source: 'startup'
  });
  assert.equal(parseOutput(ordinary), null);
});

test('facts add, duplicate prevention and confirmation use isolated files', t => {
  const workspace = createWorkspace(t);
  const args = ['facts-add', 'синтетический факт', '--draft', '--dir', workspace.cwd];
  const added = workspace.run('te.js', args);
  assert.equal(added.status, 0, added.stderr);
  const duplicate = workspace.run('te.js', args);
  assert.equal(duplicate.status, 0, duplicate.stderr);
  assert.match(duplicate.stdout, /уже есть/);
  const confirmed = workspace.run('te.js', ['facts-confirm', '1', '--dir', workspace.cwd]);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  const facts = workspace.run('te.js', ['facts', '--dir', workspace.cwd]);
  assert.equal(facts.status, 0, facts.stderr);
  assert.match(facts.stdout, /- \[x\] синтетический факт/);
  assert.doesNotMatch(facts.stdout, /- \[ \] синтетический факт/);
});

test('trace records failed tool as failed when tracing is enabled', t => {
  const workspace = createWorkspace(t);
  withRoot(t, workspace);
  workspace.writeConfig({ enabled: true, traceEnabled: true, storeEnabled: false });
  const result = workspace.runHook('trace.js', payload(workspace, {
    tool_name: 'Read',
    tool_input: { file_path: 'notes.md' },
    tool_response: { isError: true, output: 'synthetic error' }
  }));
  assert.equal(result.status, 0);
  const trace = L.sessionTraceFile(workspace.cwd, 'synthetic-session');
  const records = fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
  const toolRecord = records.find(record => record.ev === 'tool');
  assert.equal(toolRecord.ok, false);
});
