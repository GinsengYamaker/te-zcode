'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../bin/lib.js');
const CLI = require('../bin/te.js');
const Stop = require('../bin/stop.js');
const Store = require('../bin/store.js');
const { createWorkspace, fs, path, isolatedStatePath } = require('./helpers.js');

test('review repro: Windows UNC and drive-rooted paths have distinct identities', () => {
  const unc = String.raw`\\server\share\project`;
  const rooted = String.raw`\server\share\project`;
  assert.notEqual(unc, rooted);
  assert.notEqual(path.resolve(unc), path.resolve(rooted));
  assert.notEqual(L.canonicalProject(unc), L.canonicalProject(rooted));
  assert.notEqual(L.slugFor(unc), L.slugFor(rooted));
  assert.notEqual(L.factsFileFor(unc), L.factsFileFor(rooted));
  assert.notEqual(L.sessionTraceFile(unc, 'same-session'), L.sessionTraceFile(rooted, 'same-session'));
});

test('review repro: UNC project identity performs no filesystem calls', t => {
  if (process.platform !== 'win32') {
    t.skip('UNC filesystem behavior requires Windows');
    return;
  }
  const originalLstat = fs.lstatSync;
  const originalRealpath = fs.realpathSync.native;
  const calls = [];
  fs.lstatSync = (...args) => { calls.push(['lstatSync', ...args]); throw new Error('unexpected filesystem call'); };
  fs.realpathSync.native = (...args) => { calls.push(['realpathSync.native', ...args]); throw new Error('unexpected filesystem call'); };
  t.after(() => {
    fs.lstatSync = originalLstat;
    fs.realpathSync.native = originalRealpath;
  });
  const unc = String.raw`\\server\share\project`;
  assert.equal(L.canonicalProject(unc), L.canonicalProject(path.resolve(unc)));
  assert.deepEqual(calls, []);
});

test('review repro: every leading-slash form is rejected as ambiguous', t => {
  if (process.platform !== 'win32') {
    t.skip('Leading-slash ambiguity requires Windows');
    return;
  }
  const drive = path.parse(process.cwd()).root.slice(0, 1).toLowerCase();
  const rejected = [
    '/' + drive,
    '/' + drive + '/',
    '/' + drive + '/Users',
    '/' + drive + '/Users/',
    '/' + drive + '/..',
    '/' + drive + '/./Users',
    '/' + drive + '/Users/../Windows',
    '///' + drive,
    '///' + drive + '/',
    '///' + drive + '/..',
    '////' + drive + '/../Users',
    '//' + drive + '/..',
    '/' + drive + '//Users',
    '/' + drive + '/Users//Windows',
    '//server/share/project',
    '/tmp',
    '/usr/bin',
    '/c/..\\c',
    '/c/.\\Users',
    '/c/Users\\..\\Windows',
    '/c/Users\\',
    '/c/Users//Windows'
  ];
  for (const input of rejected) {
    assert.throws(() => L.canonicalProject(input), /leading-slash форма неоднозначна/, input);
  }

  const nativeRooted = '/' + drive + '/Users';
  const nativeTarget = path.resolve(nativeRooted);
  const otherProject = drive.toUpperCase() + ':\\Users';
  assert.notEqual(nativeTarget, path.resolve(otherProject));
  assert.throws(() => L.canonicalProject(nativeRooted), /leading-slash форма неоднозначна/);
  assert.equal(L.canonicalProject(otherProject), L.canonicalProject(path.resolve(otherProject)));

  const unc = String.raw`\\server\share\project`;
  assert.equal(L.canonicalProject(unc), L.canonicalProject(path.resolve(unc)));
});

test('review repro: Windows and relative dot segments use native path resolution', t => {
  if (process.platform !== 'win32') {
    t.skip('Windows path semantics require Windows');
    return;
  }
  const windowsInput = String.raw`C:\work\..\project`;
  const windowsExpected = String.raw`C:\project`;
  assert.equal(L.canonicalProject(windowsInput), L.canonicalProject(windowsExpected));

  const relativeInput = String.raw`work\..\project`;
  assert.equal(L.canonicalProject(relativeInput), L.canonicalProject(path.resolve(relativeInput)));
});

test('review repro: native Windows paths are not trimmed into another identity', t => {
  if (process.platform !== 'win32') {
    t.skip('Extended-length Windows paths require Windows');
    return;
  }
  const b = String.fromCharCode(92);
  const withSpace = b + b + '?' + b + 'C:' + b + 'synthetic' + b + 'project ';
  const withoutSpace = b + b + '?' + b + 'C:' + b + 'synthetic' + b + 'project';
  assert.notEqual(path.resolve(withSpace), path.resolve(withoutSpace));
  assert.notEqual(L.canonicalProject(withSpace), L.canonicalProject(withoutSpace));
  assert.notEqual(L.slugFor(withSpace), L.slugFor(withoutSpace));
  assert.notEqual(L.factsFileFor(withSpace), L.factsFileFor(withoutSpace));
  assert.notEqual(
    L.sessionTraceFile(withSpace, 'shared-session'),
    L.sessionTraceFile(withoutSpace, 'shared-session')
  );
  assert.throws(() => L.canonicalProject(''), /project path is required/);
});

test('review repro: filesystem root never canonicalizes to an empty identity', () => {
  const root = path.parse(process.cwd()).root;
  assert.ok(L.canonicalProject(root).length > 0);
  assert.equal(L.validProjectSlug(L.slugFor(root)), true);
});

test('review repro: underscore-prefixed projects satisfy every generated-name contract', () => {
  const cwd = path.join(path.parse(process.cwd()).root, '_project');
  const slug = L.slugFor(cwd);
  assert.equal(L.validProjectSlug(slug), true);
  assert.equal(L.isSessionTraceName(path.basename(L.sessionTraceFile(cwd, 'synthetic'))), true);
  assert.equal(L.isLoopStateName(path.basename(L.loopStateFile(cwd, 'synthetic'))), true);
});

test('review repro: install and uninstall restore a pre-existing empty event', () => {
  const before = { events: { PostToolUse: [] } };
  const merged = CLI.mergeHooks(before);
  assert.ok(merged.events.PostToolUse.length > 0);
  const restored = CLI.removeTeHooks(merged);
  assert.equal(Object.hasOwn(restored.events, 'PostToolUse'), true);
  assert.deepEqual(restored.events.PostToolUse, []);

  const reinstalled = CLI.mergeHooks(restored);
  const restoredAgain = CLI.removeTeHooks(reinstalled);
  assert.deepEqual(restoredAgain, before);

  const newlyCreated = CLI.removeTeHooks(CLI.mergeHooks({ events: {} }));
  assert.equal(Object.hasOwn(newlyCreated.events, 'PostToolUse'), false);

  const legacy = CLI.hookDecls();
  const legacyEmpty = CLI.removeTeHooks(legacy);
  for (const [event, groups] of Object.entries(legacy.events)) {
    if (groups.length === 1 && groups[0].hooks.length === 1) {
      assert.equal(Object.hasOwn(legacyEmpty.events, event), true, event);
      assert.deepEqual(legacyEmpty.events[event], []);
    }
  }
});

test('review repro: fresh and repeated installs preserve defaults ownership', () => {
  const fresh = {};
  const installed = CLI.mergeHooks(fresh);
  assert.equal(installed.enabled, true);
  assert.equal(installed.timeoutMs, 20000);
  assert.ok(CLI.findDefaultsMarker(installed.events).includes('enabled,timeoutMs'));

  const reinstalled = CLI.mergeHooks(installed);
  assert.ok(CLI.findDefaultsMarker(reinstalled.events).includes('enabled,timeoutMs'));
  assert.deepEqual(CLI.removeTeHooks(reinstalled), { events: {} });

  const userChanged = { ...reinstalled, enabled: false, timeoutMs: 9000 };
  const afterUserChange = CLI.removeTeHooks(userChanged);
  assert.equal(afterUserChange.enabled, false);
  assert.equal(afterUserChange.timeoutMs, 9000);
});

test('review repro: real fresh reinstall and uninstall restore absent hooks container', t => {
  const workspace = createWorkspace(t);
  const configPath = path.join(workspace.home, '.zcode', 'cli', 'config.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, '{}\n');

  for (let index = 0; index < 2; index++) {
    const installed = workspace.run('te.js', ['install-user']);
    assert.equal(installed.status, 0, installed.stderr);
  }
  const uninstalled = workspace.run('te.js', ['uninstall-user']);
  assert.equal(uninstalled.status, 0, uninstalled.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), {});
});

test('review repro: archive without trailing newline is not corrupted and source is retained on invalid archive', t => {
  const workspace = createWorkspace(t);
  const previous = process.env.TE_ZCODE_ROOT;
  process.env.TE_ZCODE_ROOT = workspace.root;
  t.after(() => {
    if (previous === undefined) delete process.env.TE_ZCODE_ROOT;
    else process.env.TE_ZCODE_ROOT = previous;
  });
  L.ensureDirs();
  const archive = path.join(workspace.root, 'events-archive.jsonl');
  fs.writeFileSync(archive, '{"ev":"old","archive_id":"old"}');
  const trace = L.sessionTraceFile(workspace.cwd, 'synthetic');
  fs.writeFileSync(trace, '{"ev":"tool","body":"synthetic"}\n');
  const old = (Date.now() - 10000) / 1000;
  fs.utimesSync(trace, old, old);
  const result = Stop.archiveAndPrune({
    ...L.DEFAULTS,
    enabled: true,
    pruneSessionsFiles: true,
    maxSessionsFiles: 0,
    sessionGraceMs: 0
  });
  assert.equal(result.pruned, 0);
  assert.equal(fs.existsSync(trace), true);
  assert.equal(fs.readFileSync(archive, 'utf8'), '{"ev":"old","archive_id":"old"}');
});

test('review repro: syntactically valid archive without trailing newline is also rejected safely', t => {
  const workspace = createWorkspace(t);
  const previous = process.env.TE_ZCODE_ROOT;
  process.env.TE_ZCODE_ROOT = workspace.root;
  t.after(() => {
    if (previous === undefined) delete process.env.TE_ZCODE_ROOT;
    else process.env.TE_ZCODE_ROOT = previous;
  });
  L.ensureDirs();
  const archive = path.join(workspace.root, 'events-archive.jsonl');
  fs.writeFileSync(archive, '{"ev":"old","archive_id":"old"}\n{"ev":"last","archive_id":"last"}');
  const trace = L.sessionTraceFile(workspace.cwd, 'synthetic');
  fs.writeFileSync(trace, '{"ev":"tool","body":"synthetic"}\n');
  const old = (Date.now() - 10000) / 1000;
  fs.utimesSync(trace, old, old);
  const result = Stop.archiveAndPrune({
    ...L.DEFAULTS,
    enabled: true,
    pruneSessionsFiles: true,
    maxSessionsFiles: 0,
    sessionGraceMs: 0
  });
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'invalid-archive');
  assert.equal(result.pruned, 0);
  assert.equal(fs.existsSync(trace), true);
  assert.equal(fs.readFileSync(archive, 'utf8'), '{"ev":"old","archive_id":"old"}\n{"ev":"last","archive_id":"last"}');
});

test('review repro: store rejects empty session IDs and isolates turn by project', t => {
  const workspace = createWorkspace(t);
  const previous = process.env.TE_ZCODE_ROOT;
  process.env.TE_ZCODE_ROOT = workspace.root;
  t.after(() => {
    Store.close();
    if (previous === undefined) delete process.env.TE_ZCODE_ROOT;
    else process.env.TE_ZCODE_ROOT = previous;
  });
  workspace.writeConfig({ enabled: true, storeEnabled: true });
  assert.equal(Store.journal(workspace.cwd, '', { kind: 'prompt', body: 'не должно сохраниться' }), false);
  assert.deepEqual(Store.indexSource(workspace.cwd, '', { kind: 'content', label: 'empty', text: 'text' }), {
    ok: false, reason: 'session-required'
  });
  assert.deepEqual(Store.search(workspace.cwd, '', { query: 'text', scope: 'session' }), {
    ok: false, reason: 'session-required', hits: []
  });
  assert.equal(Store.stateBlock(workspace.cwd, ''), null);
  assert.equal(Store.journalRow(workspace.cwd, 1, ''), null);
  assert.equal(fs.existsSync(Store.dbPathFor(workspace.cwd)), false, 'invalid session operations must not create a database');

  if (!Store.available()) return;
  const otherProject = path.join(workspace.temporary, 'other-project');
  fs.mkdirSync(otherProject, { recursive: true });
  assert.equal(Store.journal(workspace.cwd, 'shared-session', { kind: 'prompt', body: 'первый проект' }), true);
  assert.equal(Store.journal(otherProject, 'shared-session', { kind: 'prompt', body: 'второй проект' }), true);
  assert.equal(Store.currentTurn(Store.open(workspace.cwd), 'shared-session', L.slugFor(workspace.cwd)), 1);
  assert.equal(Store.currentTurn(Store.open(otherProject), 'shared-session', L.slugFor(otherProject)), 1);
  assert.equal(Store.stateBlock(workspace.cwd, 'shared-session').includes('первый проект'), true);
  assert.equal(Store.stateBlock(workspace.cwd, 'shared-session').includes('второй проект'), false);
});

test('review repro: existing hooks fields survive when events is absent', () => {
  const before = { enabled: false, timeoutMs: 1234, customSetting: 'keep' };
  const installed = CLI.mergeHooks(before);
  assert.equal(installed.enabled, false);
  assert.equal(installed.timeoutMs, 1234);
  assert.equal(installed.customSetting, 'keep');
  const restored = CLI.removeTeHooks(installed);
  assert.equal(restored.enabled, false);
  assert.equal(restored.timeoutMs, 1234);
  assert.equal(restored.customSetting, 'keep');
});

test('review repro: uninstall preserves user-modified global hook settings', t => {
  const workspace = createWorkspace(t);
  const configPath = path.join(workspace.home, '.zcode', 'cli', 'config.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, '{}\n');
  const installed = workspace.run('te.js', ['install-user']);
  assert.equal(installed.status, 0, installed.stderr);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  config.hooks.enabled = false;
  config.hooks.timeoutMs = 9000;
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  const uninstalled = workspace.run('te.js', ['uninstall-user']);
  assert.equal(uninstalled.status, 0, uninstalled.stderr);
  const restored = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(restored.hooks.enabled, false);
  assert.equal(restored.hooks.timeoutMs, 9000);
  assert.equal(CLI.containsTeHooks(restored.hooks), false);
});

test('review repro: ZCODE_SESSION_ID fallback works without --sid', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, storeEnabled: true, promptLogEnabled: true });
  if (!Store.available()) {
    t.skip('node:sqlite/FTS5 unavailable; capability degradation covered elsewhere');
    return;
  }
  const file = path.join(workspace.cwd, 'notes.txt');
  fs.writeFileSync(file, 'синтетический текст для env session');
  const env = { ZCODE_SESSION_ID: 'env-session' };
  const indexed = workspace.run('te.js', ['index', file], { env });
  assert.equal(indexed.status, 0, indexed.stderr);
  const searched = workspace.run('te.js', ['search', 'синтетический'], { env });
  assert.equal(searched.status, 0, searched.stderr);
  assert.match(searched.stdout, /notes\.txt/);
  const journaled = workspace.run('te.js', ['journal'], { env });
  assert.equal(journaled.status, 0, journaled.stderr);
  const prompted = workspace.runHook('prompt-log.js', {
    cwd: workspace.cwd,
    prompt: 'синтетический запрос для env session'
  }, { env });
  assert.equal(prompted.status, 0, prompted.stderr);
  const state = workspace.run('te.js', ['state'], { env });
  assert.equal(state.status, 0, state.stderr);
  assert.match(state.stdout, /te_state/);
});

test('review repro: loop-clear is project-scoped and mass deletion requires explicit --all', t => {
  const workspace = createWorkspace(t);
  const previous = process.env.TE_ZCODE_ROOT;
  process.env.TE_ZCODE_ROOT = workspace.root;
  t.after(() => {
    if (previous === undefined) delete process.env.TE_ZCODE_ROOT;
    else process.env.TE_ZCODE_ROOT = previous;
  });
  L.ensureDirs();
  const otherProject = path.join(workspace.temporary, 'other-project');
  const sid = 'shared-session';
  const currentState = L.loopStateFile(workspace.cwd, sid);
  const otherSameSidState = L.loopStateFile(otherProject, sid);
  const otherSessionState = L.loopStateFile(otherProject, 'other-session');
  for (const file of [currentState, otherSameSidState, otherSessionState]) fs.writeFileSync(file, '{}');

  assert.throws(() => CLI.cmdLoopClear(''), /непустой session-id|--all/);
  assert.throws(() => CLI.cmdLoopClear(undefined), /непустой session-id|--all/);
  const emptyCli = workspace.run('te.js', ['loop-clear', '']);
  assert.notEqual(emptyCli.status, 0);
  const omittedCli = workspace.run('te.js', ['loop-clear']);
  assert.notEqual(omittedCli.status, 0);
  for (const file of [currentState, otherSameSidState, otherSessionState]) {
    assert.equal(fs.existsSync(file), true, 'empty/omitted SID must not delete ' + file);
  }

  const one = workspace.run('te.js', ['loop-clear', sid]);
  assert.equal(one.status, 0, one.stderr);
  assert.equal(fs.existsSync(currentState), false);
  assert.equal(fs.existsSync(otherSameSidState), true, 'same SID in another project must survive');
  assert.equal(fs.existsSync(otherSessionState), true);

  CLI.cmdLoopClear(sid, { cwd: otherProject });
  assert.equal(fs.existsSync(otherSameSidState), false);
  assert.equal(fs.existsSync(otherSessionState), true, 'different SID must survive');

  fs.writeFileSync(currentState, '{}');
  fs.writeFileSync(otherSameSidState, '{}');
  const all = workspace.run('te.js', ['loop-clear', '--all']);
  assert.equal(all.status, 0, all.stderr);
  for (const file of [currentState, otherSameSidState, otherSessionState]) {
    assert.equal(fs.existsSync(file), false, '--all should explicitly remove ' + file);
  }
});

test('review repro: loop-clear removes owned pretool state and backups only', t => {
  const workspace = createWorkspace(t);
  const previous = process.env.TE_ZCODE_ROOT;
  process.env.TE_ZCODE_ROOT = workspace.root;
  t.after(() => {
    if (previous === undefined) delete process.env.TE_ZCODE_ROOT;
    else process.env.TE_ZCODE_ROOT = previous;
  });
  L.ensureDirs();
  const ordinary = L.loopStateFile(workspace.cwd, 'synthetic-clean');
  const pretool = isolatedStatePath(workspace.root, 'loop-pretool-' + 'a'.repeat(64) + '-' + 'b'.repeat(64) + '.json');
  const foreign = isolatedStatePath(workspace.root, 'foreign.json');
  for (const file of [ordinary, ordinary + '.bak', pretool, pretool + '.bak', foreign]) fs.writeFileSync(file, '{}');
  CLI.cmdLoopClear(undefined, { all: true });
  for (const file of [ordinary, ordinary + '.bak', pretool, pretool + '.bak']) {
    assert.equal(fs.existsSync(file), false, file);
  }
  assert.equal(fs.existsSync(foreign), true);
});

test('review repro: exactly 20-character prompt is indexed when both opt-ins are enabled', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, storeEnabled: true, promptLogEnabled: true });
  if (!Store.available()) {
    t.skip('node:sqlite/FTS5 unavailable; capability degradation covered elsewhere');
    return;
  }
  const prompt = 'а'.repeat(20);
  assert.equal(prompt.length, 20);
  const result = workspace.runHook('prompt-log.js', {
    cwd: workspace.cwd,
    session_id: 'synthetic-20',
    prompt
  });
  assert.equal(result.status, 0, result.stderr);
  const previous = process.env.TE_ZCODE_ROOT;
  process.env.TE_ZCODE_ROOT = workspace.root;
  t.after(() => {
    Store.close();
    if (previous === undefined) delete process.env.TE_ZCODE_ROOT;
    else process.env.TE_ZCODE_ROOT = previous;
  });
  const found = Store.search(workspace.cwd, 'synthetic-20', { query: prompt, scope: 'session' });
  assert.equal(found.ok, true);
  assert.ok(found.hits.length >= 1);
});

test('review repro: index parses --sid separately and rejects a missing session ID', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, storeEnabled: true });
  const file = path.join(workspace.cwd, 'notes.txt');
  fs.writeFileSync(file, 'синтетический текст для проверки session id');
  const missing = workspace.run('te.js', ['index', file], {
    env: { ZCODE_SESSION_ID: '' }
  });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /SESSION_ID|--sid/);

  const wrongTarget = workspace.run('te.js', ['index', '--sid', 'session-a', file], {
    env: { ZCODE_SESSION_ID: '' }
  });
  if (wrongTarget.status === 0) {
    const searched = workspace.run('te.js', ['search', 'синтетический', '--sid', 'session-a'], {
      env: { ZCODE_SESSION_ID: '' }
    });
    assert.equal(searched.status, 0, searched.stderr);
    assert.match(searched.stdout, /notes\.txt/);
  } else {
    assert.match(wrongTarget.stderr, /node:sqlite|FTS5/);
  }
});

test('review repro: argument errors are reported before storage availability', t => {
  // На Node без node:sqlite (22.5.0) ошибка вызова не должна маскироваться
  // сообщением про отсутствие FTS5: пользователь получает настоящую причину.
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, storeEnabled: true });
  const missingSid = workspace.run('te.js', ['index', 'notes.txt'], { env: { ZCODE_SESSION_ID: '' } });
  assert.notEqual(missingSid.status, 0);
  assert.match(missingSid.stderr, /SESSION_ID|--sid/);

  const noQuery = workspace.run('te.js', ['search'], { env: { ZCODE_SESSION_ID: 'synthetic' } });
  assert.notEqual(noQuery.status, 0);
  assert.match(noQuery.stderr, /Использование: te search/);

  const badState = workspace.run('te.js', ['state', 'extra'], { env: { ZCODE_SESSION_ID: 'synthetic' } });
  assert.notEqual(badState.status, 0);
  assert.match(badState.stderr, /Использование: te state/);

  const missingJournal = workspace.run('te.js', ['journal', '1', '2'], { env: { ZCODE_SESSION_ID: 'synthetic' } });
  assert.notEqual(missingJournal.status, 0);
  assert.match(missingJournal.stderr, /Использование: te journal/);
});

test('review repro: macOS system aliases do not create a second identity', t => {
  // /var, /tmp и /etc — симлинки на /private/... . Один каталог не должен
  // получать две identity, но похожие имена (/various, /Users/me/tmp) не задеваются.
  const cases = [
    ['/var/folders/x/p', '/private/var/folders/x/p'],
    ['/tmp/te-test', '/private/tmp/te-test'],
    ['/etc/hosts.d', '/private/etc/hosts.d'],
    ['/var', '/private/var'],
    ['/private/var/folders/x/p', '/private/var/folders/x/p'],
    ['/various/x', '/various/x'],
    ['/Users/me/tmp', '/Users/me/tmp']
  ];
  for (const [input, expected] of cases) {
    assert.equal(L.expandMacSystemAliases(input), expected, input);
  }
});

test('review repro: short and long forms of one directory share identity', t => {
  // Один каталог, записанный коротким (GINSEN~1) и длинным именем, — это один
  // проект; настоящая пользовательская ссылка остаётся отдельной identity.
  const workspace = createWorkspace(t);
  const shortForm = workspace.cwd;
  const longForm = fs.realpathSync.native(shortForm);
  assert.equal(L.canonicalProject(shortForm), L.canonicalProject(longForm));
  assert.equal(L.slugFor(shortForm), L.slugFor(longForm));
  assert.equal(L.loopStateFile(shortForm, 'synthetic'), L.loopStateFile(longForm, 'synthetic'));

  const real = path.join(workspace.temporary, 'real-project');
  fs.mkdirSync(real, { recursive: true });
  const link = path.join(workspace.temporary, 'linked-project');
  try { fs.symlinkSync(real, link, 'junction'); } catch (e) { t.skip('symlink недоступен'); return; }
  assert.notEqual(L.canonicalProject(real), L.canonicalProject(link));
});
