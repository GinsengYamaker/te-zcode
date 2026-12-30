#!/usr/bin/env node
'use strict';
// TE-ZCode CLI — управление локальной адаптацией TokenEconomizer для ZCode.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const L = require('./lib.js');
const Pretool = require('./pretool.js');

const args = process.argv.slice(2);
const cmd = args[0] || 'status';
const rest = args.slice(1);

function dirArg(values) {
  let selected = process.cwd();
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (value === '--dir') { selected = values[++i] || selected; continue; }
    if (['--days', '--sid', '--limit'].includes(value)) { i++; continue; }
    if (value.startsWith('--') || /^\d+$/.test(value)) continue;
    selected = value;
  }
  return path.resolve(selected);
}

function readConfigFile(file, allowMissing = true) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (allowMissing && e && e.code === 'ENOENT') return {};
    throw e;
  }
  if (!raw.trim()) throw new Error('Пустой конфиг: ' + file);
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (e) { throw new Error('Некорректный JSON в ' + file + ': ' + e.message); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Конфиг должен быть JSON-объектом: ' + file);
  }
  return parsed;
}

function writeConfigAtomic(file, value) {
  const target = path.resolve(file);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  let mode = 0o600;
  try { mode = fs.statSync(target).mode & 0o777; } catch (e) { /* новый конфиг */ }
  if (fs.existsSync(target)) fs.copyFileSync(target, target + '.bak');
  const tmp = target + '.tmp-' + process.pid + '-' + crypto.randomBytes(12).toString('hex');
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode });
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (ignored) { /* игнорируем */ }
    throw e;
  }
}

function updateConfigAtomic(file, updater) {
  return L.withLock(file, () => {
    const config = readConfigFile(file);
    const next = updater(config);
    writeConfigAtomic(file, next);
    return next;
  });
}

function writeTextAtomic(file, content) {
  const target = path.resolve(file);
  let mode = 0o600;
  try { mode = fs.statSync(target).mode & 0o777; } catch (e) { /* новый файл */ }
  const temporary = target + '.tmp-' + process.pid + '-' + crypto.randomBytes(12).toString('hex');
  try {
    fs.writeFileSync(temporary, content, { encoding: 'utf8', mode });
    fs.renameSync(temporary, target);
  } catch (e) {
    try { fs.unlinkSync(temporary); } catch (ignored) { /* игнорируем */ }
    throw e;
  }
}

function ensureFactsFile(cwd) {
  L.ensureDirs();
  const slug = L.slugFor(cwd);
  if (!L.validProjectSlug(slug)) throw new Error('Некорректный идентификатор проекта');
  const file = L.factsFileFor(cwd);
  L.withLock(file, () => {
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file,
        '# TE-ZCode факты: ' + cwd + '\n\n' +
        '## Проверенные факты\n\n' +
        '## Черновики (предложены автоматически, требуют подтверждения)\n\n' +
        '## Не использовать (мягкий pruning инструментов)\n\n',
        { encoding: 'utf8', mode: 0o600 });
    }
  });
  return file;
}

function splitSections(raw) {
  const lines = raw.split(/\r?\n/);
  const idx = { confirmed: -1, drafts: -1, notuse: -1 };
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (/^##\s*Проверенные/i.test(t)) idx.confirmed = i;
    else if (/^##\s*Черновики/i.test(t)) idx.drafts = i;
    else if (/^##\s*Не\s*использовать/i.test(t)) idx.notuse = i;
  }
  return { lines, idx };
}

function normFact(s) {
  return String(s)
    .replace(/^-\s*\[[ xX]\]\s*/, '')
    .replace(/\(наблюдалось:[^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// Записи об изменении кода TE не являются знаниями о проекте.
const CHANGELOG_RE = /^\s*(?:хуки\s+\d{1,2}\.\d{1,2}|в лог enforce|дыры в путях ищутся|исправлен(?:а|о)\s+(?:регрессия|баг)\s+в\s+(?:хук|pretool|trace|session-start|stop))/i;
function changelogFile() { return path.join(L.paths().root, 'CHANGELOG-hooks.md'); }

function addFactTo(ff, section, text) {
  if (CHANGELOG_RE.test(String(text))) {
    try {
      const cf = changelogFile();
      if (!fs.existsSync(cf)) fs.writeFileSync(cf, '# Журнал правок хуков\n\n', 'utf8');
      const cur = fs.readFileSync(cf, 'utf8');
      if (!cur.includes(String(text).trim())) fs.appendFileSync(cf, '- ' + String(text).trim() + '\n', 'utf8');
    } catch (e) { /* игнорируем */ }
    return false;
  }
  return L.withLock(ff, () => {
    const raw = fs.readFileSync(ff, 'utf8');
    const { lines, idx } = splitSections(raw);
    const at = idx[section];
    if (at < 0) throw new Error('Секция не найдена: ' + section);
    const target = normFact(text);
    if (target && lines.some(l => normFact(l) === target)) return false;
    let insertAt = at + 1;
    while (insertAt < lines.length && lines[insertAt].trim() === '') insertAt++;
    const nextHeader = lines.findIndex((l, i) => i > at && /^##\s/.test(l));
    if (nextHeader !== -1 && insertAt > nextHeader) insertAt = nextHeader;
    lines.splice(insertAt, 0, (section === 'confirmed' ? '- [x] ' : '- [ ] ') + text);
    writeTextAtomic(ff, lines.join('\n'));
    return true;
  });
}

const TE_SCRIPTS = ['session-start.js', 'prompt-log.js', 'pretool.js', 'trace.js', 'loop-guard.js', 'stop.js'];
const HOOK_MARKER = '--te-zcode-hook';
const INSTALL_MARKER = '--te-zcode-install-v2';
const EVENT_EXISTED_MARKER = '--te-zcode-event-existed';
const DEFAULTS_MARKER = '--te-zcode-added-defaults';
const HOOKS_CREATED_MARKER = '--te-zcode-hooks-created';
function scriptName(value) {
  return String(value || '').replace(/\\/g, '/').split('/').pop();
}
function isTeHook(h) {
  if (!h || typeof h !== 'object') return false;
  const values = [];
  if (Array.isArray(h.args)) values.push(...h.args.filter(v => typeof v === 'string'));
  if (typeof h.command === 'string') values.push(h.command);
  const names = values.map(scriptName);
  const script = TE_SCRIPTS.find(name => names.includes(name));
  if (!script) return false;
  const marked = values.includes(HOOK_MARKER);
  if (marked) return true;
  // Для старых записей требуем точный путь текущего пакета, а не чужой basename.
  const own = path.resolve(__dirname, script);
  return values.some(value => {
    try { return path.resolve(value) === own; } catch (e) { return false; }
  });
}
function isTeGroup(g) {
  return !!(g && Array.isArray(g.hooks) && g.hooks.some(isTeHook));
}
function withoutTeHooks(group) {
  if (!group || !Array.isArray(group.hooks)) return group;
  const hooks = group.hooks.filter(h => !isTeHook(h));
  // Чужая пустая группа — не TE-группа и должна остаться нетронутой.
  if (hooks.length === group.hooks.length) return group;
  return hooks.length ? { ...group, hooks } : null;
}
function containsTeHooks(hooks) {
  if (!hooks || typeof hooks !== 'object' || !hooks.events) return false;
  return Object.values(hooks.events).some(groups => Array.isArray(groups) && groups.some(isTeGroup));
}

function hookDecls() {
  // Скрипты ищутся рядом с CLI, поэтому клон работает из любого каталога.
  const bin = __dirname;
  const node = process.execPath;
  const decl = (script, msg) => ({
    type: 'process', command: node, args: [path.join(bin, script), HOOK_MARKER],
    timeoutMs: 15000, statusMessage: msg, onError: 'allow'
  });
  return {
    enabled: true,
    timeoutMs: 20000,
    events: {
      SessionStart: [{ hooks: [decl('session-start.js', 'TE-ZCode: факты проекта')] }],
      UserPromptSubmit: [{ hooks: [decl('prompt-log.js', 'TE-ZCode: журнал запросов')] }],
      PreToolUse: [{ matcher: 'Read|Bash', hooks: [decl('pretool.js', 'TE-ZCode: утилита вместо чтения')] }],
      PostToolUse: [{ hooks: [decl('trace.js', 'TE-ZCode: трассировка')] }],
      PostToolUseFailure: [{ hooks: [decl('loop-guard.js', 'TE-ZCode: loop guard')] }],
      Stop: [{ hooks: [decl('stop.js', 'TE-ZCode: закрытие сессии')] }]
    }
  };
}

function hookArgsFromEvents(events) {
  return Object.values(events && typeof events === 'object' ? events : {})
    .flatMap(groups => Array.isArray(groups) ? groups : [])
    .flatMap(group => group && Array.isArray(group.hooks) ? group.hooks : [])
    .flatMap(hook => Array.isArray(hook.args) ? hook.args : []);
}
function findDefaultsMarker(events) {
  return hookArgsFromEvents(events).find(value => typeof value === 'string' && value.startsWith(DEFAULTS_MARKER + ':')) || '';
}
function defaultsMarkerKeys(marker) {
  return marker ? marker.slice(DEFAULTS_MARKER.length + 1).split(',').filter(value => value === 'enabled' || value === 'timeoutMs') : [];
}
function eventExistedBeforeMerge(hadEvent, existing, kept) {
  if (!hadEvent) return false;
  if (existing.length === 0 || kept.length > 0) return true;
  const values = existing.flatMap(group => (group && Array.isArray(group.hooks) ? group.hooks : [])
    .flatMap(hook => Array.isArray(hook.args) ? hook.args : []));
  if (values.includes(EVENT_EXISTED_MARKER)) return true;
  if (values.includes(INSTALL_MARKER)) return false;
  // Для legacy-записи исходное состояние неизвестно — сохраняем event.
  return true;
}

function mergeHooks(cur) {
  const want = hookDecls();
  const hooksContainerExisted = !!cur && typeof cur === 'object';
  const previousArgs = hooksContainerExisted ? hookArgsFromEvents(cur.events) : [];
  const hooksContainerCreated = previousArgs.includes(HOOKS_CREATED_MARKER) || !hooksContainerExisted;
  const base = cur && typeof cur === 'object'
    ? { ...cur, events: cur.events && typeof cur.events === 'object' ? { ...cur.events } : {} }
    : { events: {} };
  // Не меняем глобальные настройки чужих hooks. Новые defaults помечаем
  // в args первого нового TE hook, чтобы uninstall мог удалить только их.
  const previousDefaultsMarker = findDefaultsMarker(base.events);
  const addedDefaults = defaultsMarkerKeys(previousDefaultsMarker);
  if (base.enabled === undefined) { base.enabled = true; if (!addedDefaults.includes('enabled')) addedDefaults.push('enabled'); }
  if (base.timeoutMs === undefined) { base.timeoutMs = want.timeoutMs; if (!addedDefaults.includes('timeoutMs')) addedDefaults.push('timeoutMs'); }
  for (const [ev, groups] of Object.entries(want.events)) {
    const hadEvent = Object.hasOwn(base.events, ev);
    const existing = Array.isArray(base.events[ev]) ? base.events[ev] : [];
    const kept = existing.map(withoutTeHooks).filter(Boolean);
    const existed = eventExistedBeforeMerge(hadEvent, existing, kept);
    const additions = groups.map((group, groupIndex) => ({
      ...group,
      hooks: group.hooks.map((hook, hookIndex) => ({
        ...hook,
        args: [
          ...hook.args,
          INSTALL_MARKER,
          ...(hooksContainerCreated ? [HOOKS_CREATED_MARKER] : []),
          ...(existed ? [EVENT_EXISTED_MARKER] : []),
          ...(groupIndex === 0 && hookIndex === 0 && addedDefaults.length > 0
            ? [DEFAULTS_MARKER + ':' + addedDefaults.join(',')]
            : [])
        ]
      }))
    }));
    base.events[ev] = kept.concat(additions);
  }
  return base;
}

function removeTeHooks(cur) {
  if (!cur || typeof cur !== 'object' || !cur.events || typeof cur.events !== 'object') return cur;
  const defaultsMarker = findDefaultsMarker(cur.events);
  const addedDefaults = defaultsMarkerKeys(defaultsMarker)
    .filter(key => key === 'enabled' ? cur.enabled === true : cur.timeoutMs === 20000);
  const events = {};
  for (const [ev, groups] of Object.entries(cur.events)) {
    if (!Array.isArray(groups)) { events[ev] = groups; continue; }
    const kept = [];
    let changed = false;
    for (const group of groups) {
      const next = withoutTeHooks(group);
      if (next === null) { changed = true; continue; }
      if (next !== group) changed = true;
      kept.push(next);
    }
    // Неизменённые чужие события сохраняем на уровне JSON, включая пустые
    // массивы и группы. Пустой event сохраняем, если он existed до установки
    // или у legacy-записи нет однозначного маркера нового установщика.
    if (!changed) events[ev] = groups;
    else if (kept.length) events[ev] = kept;
    else {
      const values = groups.flatMap(group => (group && Array.isArray(group.hooks) ? group.hooks : [])
        .flatMap(hook => Array.isArray(hook.args) ? hook.args : []));
      const versionedInstall = values.includes(INSTALL_MARKER);
      if (!versionedInstall || values.includes(EVENT_EXISTED_MARKER)) events[ev] = [];
    }
  }
  const next = { ...cur, events };
  for (const key of addedDefaults) delete next[key];
  return next;
}

function userConfigPath() {
  return process.env.TE_ZCODE_USER_CONFIG
    ? path.resolve(process.env.TE_ZCODE_USER_CONFIG)
    : path.join(os.homedir(), '.zcode', 'cli', 'config.json');
}

function installHooks(dir) {
  const configPath = path.join(path.resolve(dir), '.zcode', 'config.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  updateConfigAtomic(configPath, config => {
    config.hooks = mergeHooks(config.hooks);
    return config;
  });
  console.log('Хуки TE-ZCode зарегистрированы: ' + configPath);
  console.log('Project hooks проходят гейт доверия ZCode; надёжнее использовать install-user.');
}

function installUserHooks() {
  const configPath = userConfigPath();
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  updateConfigAtomic(configPath, config => {
    config.hooks = mergeHooks(config.hooks);
    return config;
  });
  console.log('Хуки TE-ZCode зарегистрированы в user scope: ' + configPath);
  console.log('Перезапусти ZCode, чтобы конфиг перечитался.');
}

function uninstallConfig(configPath) {
  let changed = false;
  L.withLock(configPath, () => {
    const config = readConfigFile(configPath, false);
    const nextHooks = removeTeHooks(config.hooks);
    if (JSON.stringify(nextHooks) === JSON.stringify(config.hooks)) return;
    const args = hookArgsFromEvents(config.hooks && config.hooks.events);
    const createdContainer = args.includes(HOOKS_CREATED_MARKER);
    const hasForeignHooks = nextHooks && nextHooks.events && Object.values(nextHooks.events)
      .some(groups => Array.isArray(groups) && groups.some(group => group && Array.isArray(group.hooks) && group.hooks.length > 0));
    const hasForeignEvents = nextHooks && nextHooks.events && Object.entries(nextHooks.events)
      .some(([event, groups]) => Array.isArray(groups) && groups.length > 0);
    const reservedSettings = nextHooks && Object.entries(nextHooks)
      .some(([key, value]) => key !== 'events' && value !== undefined);
    if (createdContainer && !reservedSettings && !hasForeignHooks && !hasForeignEvents && nextHooks && nextHooks.events && Object.keys(nextHooks.events).length === 0) {
      delete config.hooks;
    } else {
      config.hooks = nextHooks;
    }
    writeConfigAtomic(configPath, config);
    changed = true;
  });
  console.log(changed ? 'Хуки TE-ZCode удалены; чужие hooks сохранены: ' + configPath : 'Хуки TE-ZCode не найдены: ' + configPath);
}
function uninstallUserHooks() { uninstallConfig(userConfigPath()); }
function uninstallHooks(dir) { uninstallConfig(path.join(path.resolve(dir), '.zcode', 'config.json')); }

function cmdStatus(dir) {
  const cfg = L.loadConfig();
  const cwd = path.resolve(dir || process.cwd());
  const p = L.paths();
  console.log('TE-ZCode status');
  console.log('  корень:            ' + p.root);
  console.log('  включён:           ' + (cfg.enabled ? 'да' : 'нет'));
  console.log('  loopThreshold:     ' + cfg.loopThreshold);
  console.log('  traceEnabled:      ' + cfg.traceEnabled);
  console.log('  storeEnabled:      ' + (cfg.storeEnabled === true ? 'да' : 'нет'));
  console.log('  promptLogEnabled:  ' + (cfg.promptLogEnabled === true ? 'да' : 'нет'));
  console.log('  enforce:           ' + (cfg.enforce === true ? 'да' : 'нет'));
  try { console.log('  файлов фактов:     ' + fs.readdirSync(p.factsDir).filter(f => f.endsWith('.md')).length); }
  catch (e) { console.log('  файлов фактов:     0'); }
  try {
    const sess = fs.readdirSync(p.sessionsDir);
    let lines = 0;
    for (const f of sess) {
      try { lines += fs.readFileSync(path.join(p.sessionsDir, f), 'utf8').split('\n').filter(Boolean).length; } catch (e) { /* игнорируем */ }
    }
    console.log('  сессионных логов:  ' + sess.length + ' (' + lines + ' строк)');
  } catch (e) { console.log('  сессионных логов:  0'); }
  let userOk = false;
  try { userOk = containsTeHooks(readConfigFile(userConfigPath()).hooks); } catch (e) { /* игнорируем */ }
  console.log('  хуки TE в user scope: ' + (userOk ? 'ДА — ' + userConfigPath() : 'НЕТ (te install-user)'));
  let found = null;
  let n = cwd;
  for (;;) {
    for (const c of [path.join(n, 'zcode.json'), path.join(n, '.zcode', 'config.json')]) {
      try { if (containsTeHooks(readConfigFile(c).hooks)) found = c; } catch (e) { /* игнорируем */ }
    }
    const parent = path.dirname(n);
    if (parent === n) break;
    n = parent;
  }
  console.log('  хуки TE в проекте:  ' + (found || 'нет'));
}

function cmdFacts(dir) {
  const ff = ensureFactsFile(path.resolve(dir));
  console.log('Файл фактов: ' + ff);
  console.log(fs.readFileSync(ff, 'utf8'));
}

function cmdFactsAdd(text, isDraft, dir) {
  if (!text) throw new Error('Использование: te facts-add "<текст>" [--draft] [dir]');
  const ff = ensureFactsFile(path.resolve(dir));
  const added = addFactTo(ff, isDraft ? 'drafts' : 'confirmed', text);
  if (CHANGELOG_RE.test(String(text))) console.log('Запись о правке кода — ушла в ' + changelogFile() + ' (не в факты)');
  else if (added) console.log((isDraft ? 'Черновик' : 'Проверённый факт') + ' добавлен в ' + ff);
  else console.log('Такой факт уже есть — не добавлен');
}

function cmdFactsConfirm(n, dir) {
  const ff = ensureFactsFile(path.resolve(dir));
  const confirmed = L.withLock(ff, () => {
    const raw = fs.readFileSync(ff, 'utf8');
    const { lines, idx } = splitSections(raw);
    let count = 0;
    let target = -1;
    for (let i = idx.drafts + 1; i < (idx.notuse > idx.drafts ? idx.notuse : lines.length) && i >= 0; i++) {
      if (/^-\s*\[\s*\]\s/.test(lines[i])) {
        count++;
        if (count === n) { target = i; break; }
      }
    }
    if (target < 0) throw new Error('Черновик №' + n + ' не найден');
    const text = lines[target].replace(/^-\s*\[\s*\]\s*/, '');
    lines.splice(target, 1);
    let insertAt = idx.confirmed + 1;
    while (insertAt < lines.length && lines[insertAt].trim() === '') insertAt++;
    const nextHeader = lines.findIndex((l, i) => i > idx.confirmed && /^##\s/.test(l));
    if (nextHeader !== -1 && insertAt > nextHeader) insertAt = nextHeader;
    lines.splice(insertAt, 0, '- [x] ' + text);
    writeTextAtomic(ff, lines.join('\n'));
    return text;
  });
  console.log('Черновик подтверждён: ' + confirmed);
}

const CLASS_LESSONS = {
  'edit-stale-file': 'перед Edit файл должен быть прочитан в этой сессии; если файл менялся (правка/линтер) — перечитать перед записью',
  'edit-noop': 'Edit с одинаковыми old_string и new_string ничего не меняет — сверить текст правки перед вызовом',
  'edit-ambiguous': 'old_string встречается в файле несколько раз — расширить контекст до уникального или выставить replace_all: true',
  'cron-nested': 'CronCreate нельзя вызывать внутри сессии, запущенной по расписанию — просить пользователя открыть новую',
  'file-too-large': 'Read с большим файлом: передавать offset/limit или искать нужное через grep, не читать целиком',
  'binary-encoding': 'Read не берёт PDF/бинарники — извлекать текст через pdftotext, python-docx или конвертер, не читать напрямую',
  'tool-timeout': 'MCP-инструмент упёрся в лимит времени — не повторять тот же вызов, а сузить задачу или разбить на части',
  'mcp-timeout': 'MCP-инструмент (браузер/node_repl) не уложился в таймаут — это лимит вызова, а не сеть: не повторять тот же шаг, а сузить задачу или использовать другой доступный инструмент',
  'mcp-tool-bad-call': 'MCP-инструмент вызван не тем API (is not a function / target closed) — свериться с именами методов в документации, а не повторять вызов',
  'network:ssl': 'SSL/schannel — проблема прокси или сертификата, а не кода: проверить прокси и системное время',
  'network:dns': 'домен не резолвится — проверить DNS/прокси, код менять не нужно',
  'network:refused': 'порт закрыт — сервис не запущен; проверить, поднят ли он',
  'network:reset': 'соединение сбрасывается — повторить; при повторе смотреть прокси',
  'network:timeout': 'таймаут сети — повторить, при повторе проверить прокси/маршрут',
  'permission-denied': 'нет прав на файл — проверять права доступа, не пытаться писать в обход',
  'command-not-found': 'команды нет в PATH — проверить установку или искать бинарь явным путём',
  'test-failure': 'тесты падают — читать конкретный упавший тест, а не перезапускать',
  'file-not-found': 'файла нет по ожидаемому пути — проверить cwd и сгенерирован ли файл раньше',
  'FileNotFoundError': 'файла нет по ожидаемому пути — проверить cwd и сгенерирован ли файл раньше',
  'sqlite3.OperationalError:no such column': 'нет такой колонки — сверить имена колонок со схемой (PRAGMA table_info) перед запросом',
  'sqlite3.OperationalError:unable to open database file': 'не открывается база — проверить путь и что каталог существует',
  'sqlite3.OperationalError:database is locked': 'база заблокирована — закрыть другие соединения (браузер/процесс), не долбить повторами',
  'sqlite3.OperationalError:no such table': 'нет такой таблицы — сверить схему (PRAGMA table_info) перед запросом',
  'mcp': 'MCP-инструмент вернул ошибку — читать код ошибки в ответе, он называет причину'
};

const EXACT_LESSONS = [
  [/has not been read yet/i, 'перед Edit файл должен быть прочитан в этой сессии'],
  [/has been modified since read/i, 'после внешней правки файла — перечитать его перед Edit'],
  [/Cannot create a scheduled task inside a session/i, 'CronCreate нельзя вызывать из сессии по расписанию'],
  [/exceeds maximum allowed/i, 'большой файл читать с offset/limit, не целиком'],
  [/does not support native WebSearch/i, 'WebSearch не поддерживается текущей моделью — использовать доступный альтернативный поиск'],
  [/Maximum number of active sessions/i, 'лимит активных сессий исчерпан — переиспользовать существующую сессию, а не создавать новую'],
  [/no such column/i, 'нет такой колонки — сверить имена колонок со схемой (PRAGMA table_info) перед запросом']
];

function lessonFor(cls, err) {
  const c = String(cls || '');
  if (c.startsWith('mcp:')) return CLASS_LESSONS.mcp;
  if (c.startsWith('library-api:')) {
    const e = String(err || '');
    const target = c.slice('library-api:'.length);
    const suggestion = /did you mean:?\s*'([\w]+)'/i.exec(e);
    return 'в библиотеке нет атрибута ' + target + ' — это знание об API, а не опечатка' +
      (suggestion ? '; правильное имя: ' + suggestion[1] : '; сверяться по dir()/help() или доке модуля');
  }
  if (CLASS_LESSONS[c]) return CLASS_LESSONS[c];
  const e = String(err || '');
  for (const [re, text] of EXACT_LESSONS) if (re.test(e)) return text;
  return '';
}

function cmdConsolidate(opts, dir) {
  const apply = opts.includes('--apply');
  const daysIdx = opts.indexOf('--days');
  const cfg = L.loadConfig();
  const days = daysIdx !== -1 ? parseInt(opts[daysIdx + 1], 10) || cfg.consolidateDays : cfg.consolidateDays;
  const d = path.resolve(dir);
  const slug = L.slugFor(d);
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  const exact = new Map();
  const klass = new Map();

  try {
    for (const f of fs.readdirSync(L.paths().sessionsDir)) {
      if (!f.startsWith(slug + '-') || !L.isSessionTraceName(f)) continue;
      const sid = f.slice(slug.length + 1).replace(/\.jsonl$/, '');
      const sessionsRoot = path.resolve(L.paths().sessionsDir);
      const fp = L.regularDirectChild(sessionsRoot, f);
      if (!fp) continue;
      const st = fs.lstatSync(fp);
      if (st.mtimeMs < cutoff) continue;
      const lines = fs.readFileSync(fp, 'utf8').split('\n').filter(Boolean);
      for (const ln of lines) {
        let rec;
        try { rec = JSON.parse(ln); } catch (e) { continue; }
        // null, массивы и битые строки не должны прерывать весь скан.
        if (!rec || typeof rec !== 'object' || Array.isArray(rec) || rec.ev !== 'failure') continue;
        // Окно относится к событию, а не к дате последней записи в длинный файл.
        // Событие без валидной даты не включаем: иначе старый сбой обходит --days.
        const t = Date.parse(rec.ts || '');
        if (!Number.isFinite(t) || t < cutoff) continue;
        const eh = rec.errHash || L.errHash(rec.err);
        const ek = rec.tool + '|' + eh;
        const ep = exact.get(ek) || { tool: rec.tool, err: rec.err, sessions: new Set() };
        ep.sessions.add(sid);
        exact.set(ek, ep);
        const cls = rec.errClass || L.errClass(rec.err);
        if (!cls) continue;
        const ck = rec.tool + '|' + cls;
        const cp = klass.get(ck) || { tool: rec.tool, cls, err: rec.err, sessions: new Set(), hashes: new Set() };
        cp.sessions.add(sid);
        cp.hashes.add(eh);
        if (String(rec.err).length < String(cp.err).length) cp.err = rec.err;
        klass.set(ck, cp);
      }
    }
  } catch (e) { /* нет логов */ }

  const minN = cfg.minSessionsForFact;
  const proposals = [];
  const suppressed = [];
  const alreadyKnown = [];
  const knownTexts = new Set();
  try {
    const kf = L.factsFileFor(d);
    if (fs.existsSync(kf)) {
      for (const ln of fs.readFileSync(kf, 'utf8').split(/\r?\n/)) {
        if (/^-\s*\[[ xX]\]\s/.test(ln)) knownTexts.add(normFact(ln));
      }
    }
  } catch (e) { /* нет файла — всё новое */ }

  const classCovered = new Set();
  for (const [k, p] of klass) {
    if (p.sessions.size < minN) continue;
    const noise = L.isNoisyProposal(p.tool, p.cls, p.err);
    if (noise.noisy) {
      suppressed.push({ p: { tool: p.tool, err: p.err, sessions: p.sessions }, cls: p.cls, why: noise.reason });
      continue;
    }
    const knownLesson = lessonFor(p.cls, p.err);
    if (knownLesson && knownTexts.has(normFact(knownLesson))) {
      alreadyKnown.push({ tool: p.tool, label: p.cls, sessions: p.sessions });
      classCovered.add(p.tool + '|' + p.cls);
      continue;
    }
    proposals.push({ kind: 'class', tool: p.tool, label: p.cls, err: p.err, sessions: p.sessions, variants: p.hashes.size });
    classCovered.add(p.tool + '|' + p.cls);
  }

  for (const [k, p] of exact) {
    if (p.sessions.size < minN) continue;
    const cls = p.errClass || L.errClass(p.err);
    if (cls && classCovered.has(p.tool + '|' + cls)) continue;
    const noise = L.isNoisyProposal(p.tool, cls, p.err);
    if (noise.noisy) { suppressed.push({ p, cls, why: noise.reason }); continue; }
    const knownLesson = lessonFor(cls, p.err);
    if (knownLesson && knownTexts.has(normFact(knownLesson))) {
      alreadyKnown.push({ tool: p.tool, label: cls || 'без класса', sessions: p.sessions });
      continue;
    }
    proposals.push({ kind: 'exact', tool: p.tool, label: null, err: p.err, sessions: p.sessions });
  }

  const knownNote = () => {
    if (!alreadyKnown.length) return;
    const seenCls = new Set();
    const parts = [];
    for (const a of alreadyKnown) {
      if (seenCls.has(a.label)) continue;
      seenCls.add(a.label);
      parts.push(a.label + ' (' + a.sessions.size + ' сес.)');
    }
    console.log('\nУже в фактах, повторно не предлагаю: ' + parts.join(', '));
  };

  if (!proposals.length) {
    if (suppressed.length) {
      console.log('За ' + days + ' дн. годных предложений нет — отсечено фильтром шума: ' + suppressed.length);
      suppressed.forEach(s => console.log('  ✂ [' + s.p.tool + '] ' + (s.cls || '(no-class)') + ' — ' + s.why + ' | "' + String(s.p.err).slice(0, 70).replace(/\n/g, ' ') + '"'));
      knownNote();
      return;
    }
    console.log('За ' + days + ' дн. повторяющихся сбоев в >= ' + minN + ' сессиях не найдено.');
    knownNote();
    return;
  }

  console.log('Предложения фактов (проект ' + slug + '):');
  proposals.forEach((p, i) => {
    if (p.kind === 'exact') console.log('  ' + (i + 1) + '. [' + p.tool + '] точный повтор в ' + p.sessions.size + ' сессиях: "' + String(p.err).slice(0, 100).replace(/\n/g, ' ') + '"');
    else console.log('  ' + (i + 1) + '. [' + p.tool + '] тип ошибки ' + p.label + ' в ' + p.sessions.size + ' сессиях (' + p.variants + ' вариант(ов)): "' + String(p.err).slice(0, 90).replace(/\n/g, ' ') + '"');
  });

  if (apply) {
    const ff = ensureFactsFile(d);
    let added = 0, skipped = 0;
    for (const p of proposals) {
      const cls = p.kind === 'class' ? p.label : L.errClass(p.err);
      const lesson = lessonFor(cls, p.err);
      const oneLine = s => String(s).replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
      const txt = lesson
        ? lesson + ' (наблюдалось: ' + p.sessions.size + ' сессий)'
        : 'наблюдение, правило не выведено — [' + p.tool + '] ' + (cls || 'без класса') + ' в ' + p.sessions.size + ' сессиях; пример: ' + oneLine(String(p.err).slice(0, 100));
      if (addFactTo(ff, 'drafts', txt)) added++; else skipped++;
    }
    console.log('Черновики: добавлено ' + added + (skipped ? ', уже было ' + skipped : '') + ' → ' + ff);
  } else {
    console.log('Применить: node te.js consolidate --apply');
  }

  if (suppressed.length) {
    console.log('\nОтсечено фильтром шума: ' + suppressed.length);
    suppressed.forEach(s => console.log('  ✂ [' + s.p.tool + '] ' + (s.cls || '(no-class)') + ' — ' + s.why + ' | "' + String(s.p.err).slice(0, 70).replace(/\n/g, ' ') + '"'));
  }
  knownNote();
}

function cmdEvents(args) {
  const p = L.paths();
  const file = path.join(p.root, 'events-archive.jsonl');
  if (!fs.existsSync(file)) {
    console.log('Архив событий пуст: ' + file);
    console.log('Он пополняется автоматически при удалении старых сессий (кап maxSessionsFiles).');
    return;
  }
  const want = String(args[0] || '').toLowerCase();
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(ln => { try { return JSON.parse(ln); } catch (e) { return null; } }).filter(Boolean);
  const filtered = want ? rows.filter(r => String(r.ev || '').toLowerCase().includes(want)) : rows;
  if (!filtered.length) { console.log('Событий ' + (want ? 'вида "' + want + '" ' : '') + 'нет'); return; }
  console.log('Архив событий: ' + filtered.length + ' из ' + rows.length + ' (файл: ' + file + ')');
  const byEv = {};
  filtered.forEach(r => { byEv[r.ev] = (byEv[r.ev] || 0) + 1; });
  console.log('по типам: ' + Object.entries(byEv).map(([k, v]) => k + '=' + v).join(', '));
  console.log('');
  filtered.slice(-25).forEach(r => {
    const verdict = r.verdict ? ' | ' + r.verdict : '';
    console.log('  ' + String(r.ts || '').slice(0, 16) + '  ' + String(r.ev || '').padEnd(11) + String(r.tool || r.file || '').slice(0, 20).padEnd(21) + verdict + (r.err ? ' | ' + String(r.err).slice(0, 50).replace(/[\r\n]+/g, ' ') : ''));
  });
}

function cmdLoopClear(sid, options = {}) {
  const root = path.resolve(L.paths().stateDir);
  const clearAll = options.all === true;
  if (clearAll && sid !== undefined) throw new Error('Использование: te loop-clear --all или te loop-clear <session-id>');
  if (!clearAll && (typeof sid !== 'string' || !sid.trim())) {
    throw new Error('Для loop-clear укажи непустой session-id или явный --all');
  }

  const targets = [];
  if (clearAll) {
    let files = [];
    try { files = fs.readdirSync(root); } catch (e) { /* нет каталога */ }
    for (const file of files) {
      const owned = L.isLoopStateName(file) || Pretool.isPretoolRetryStateName(file) || Pretool.isPretoolRetryStateName(file.replace(/\.bak$/i, ''));
      if (!owned) continue;
      const target = L.regularDirectChild(root, file);
      if (target) targets.push(target);
    }
  } else {
    // Обычная очистка ограничена текущим проектом и точным session id.
    // Совпадение только по hash SID удалило бы state других проектов.
    const cwd = path.resolve(options.cwd || process.cwd());
    const expected = L.loopStateFile(cwd, sid.trim());
    if (path.dirname(expected) !== root) throw new Error('Loop-state находится вне ожидаемого каталога');
    const target = L.regularDirectChild(root, path.basename(expected));
    if (target) targets.push(target);
    const backup = L.regularDirectChild(root, path.basename(expected) + '.bak');
    if (backup) targets.push(backup);
  }

  let count = 0;
  for (const target of targets) {
    const file = path.basename(target);
    try {
      let deleted = false;
      L.withLock(target, () => {
        const current = L.regularDirectChild(root, file);
        if (!current) return;
        fs.unlinkSync(current);
        deleted = true;
      });
      if (deleted) count++;
    } catch (e) { /* уже удалён, занят или недоступен */ }
  }
  console.log('Удалено файлов loop-state: ' + count);
}

function sidArg(explicit) {
  const value = explicit === undefined || explicit === null || String(explicit).trim() === ''
    ? process.env.ZCODE_SESSION_ID
    : explicit;
  return String(value ?? '').trim();
}
function requireSid(explicit) {
  const sid = sidArg(explicit);
  if (!sid) throw new Error('Нет SESSION_ID: задай --sid ID или переменную ZCODE_SESSION_ID');
  return sid;
}
function extractOption(values, name) {
  const remaining = [];
  let value = '';
  let found = false;
  for (let i = 0; i < values.length; i++) {
    if (values[i] !== name) { remaining.push(values[i]); continue; }
    if (found) throw new Error('Параметр ' + name + ' указан повторно');
    const next = values[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error('Для ' + name + ' нужно значение');
    value = next;
    found = true;
    i++;
  }
  return { value, remaining };
}
function storeForCli() {
  const cfg = L.loadConfig();
  if (cfg.enabled !== true || cfg.storeEnabled !== true) {
    console.error('SQLite-хранилище выключено. Нужны enabled:true и storeEnabled:true в локальном config.json.');
    process.exitCode = 1;
    return null;
  }
  const S = require('./store.js');
  if (!S.available()) {
    console.error('node:sqlite недоступен (нужен Node >= 22.5 с FTS5).');
    process.exitCode = 1;
    return null;
  }
  return S;
}

function cmdSearch(values) {
  const parsedSid = extractOption(values, '--sid');
  const parsedLimit = extractOption(parsedSid.remaining, '--limit');
  // Аргументы проверяются до доступности хранилища: иначе на Node без FTS5
  // ошибка вызова выглядит как отсутствие SQLite и настоящая причина теряется.
  const opts = { scope: 'session', limit: 10, query: '' };
  const words = [];
  for (const a of parsedLimit.remaining) {
    if (a === '--session') opts.scope = 'session';
    else if (a === '--project') opts.scope = 'project';
    else words.push(a);
  }
  if (parsedLimit.value) {
    const limit = Number(parsedLimit.value);
    if (!Number.isInteger(limit) || limit < 1) throw new Error('Для --limit нужно положительное целое число');
    opts.limit = limit;
  }
  opts.query = words.join(' ');
  if (!opts.query) throw new Error('Использование: te search "<запрос>" [--session] [--limit N] [--sid ID]');
  const sid = opts.scope === 'session' ? requireSid(parsedSid.value) : sidArg(parsedSid.value);
  const S = storeForCli(); if (!S) return;
  const res = S.search(process.cwd(), sid, opts);
  if (!res.ok) throw new Error('Поиск не выполнен: ' + res.reason);
  if (!res.hits.length) {
    console.log('Ничего не найдено по "' + opts.query + '" (scope ' + opts.scope + ').');
    console.log('Проиндексировать: te index <файл|->');
    return;
  }
  console.log('Найдено ' + res.total + ', показаны ' + res.hits.length + ' (scope ' + opts.scope + '):');
  res.hits.forEach((h, i) => {
    console.log('\n[' + (i + 1) + '] ' + h.label + '  (' + h.kind + ', ' + h.engines + ')');
    console.log('    ' + String(h.snippet || '').replace(/\r/g, '').split('\n').join('\n    '));
  });
}

function cmdIndex(values) {
  const parsedSid = extractOption(values, '--sid');
  const target = parsedSid.remaining.find(a => !a.startsWith('--'));
  if (parsedSid.remaining.filter(a => !a.startsWith('--')).length > 1) {
    throw new Error('Использование: te index <путь|-> [--sid ID]');
  }
  const cwd = process.cwd();
  const sid = requireSid(parsedSid.value);
  // Хранилище проверяется после аргументов: неверный вызов должен сообщать
  // о неверном вызове, а не о недоступном SQLite.
  const S = storeForCli(); if (!S) return;
  if (!target || target === '-') {
    const text = (() => { try { return fs.readFileSync(0, 'utf8'); } catch (e) { return ''; } })();
    if (!text) throw new Error('Использование: te index <путь|->');
    const r = S.indexSource(cwd, sid, { kind: 'content', label: 'stdin-' + Date.now(), text });
    console.log(r.ok ? ('Проиндексировано: ' + r.chunks + ' кусков, ' + r.bytes + ' Б') : ('Не вышло: ' + r.reason));
    return;
  }
  if (/^https?:\/\//i.test(target)) {
    throw new Error('URL не скачивается здесь: получи текст внешней утилитой и подай через stdin: te index -');
  }
  const abs = path.resolve(target);
  const r = S.indexSource(cwd, sid, { kind: 'path', path: abs, label: abs });
  if (!r.ok) throw new Error('Не проиндексировано: ' + r.reason);
  console.log('Проиндексировано: ' + abs);
  console.log('  кусков: ' + r.chunks + ', байт: ' + r.bytes);
  console.log('  поиск:  te search "<запрос>"');
}

function cmdState(values) {
  const parsedSid = extractOption(values, '--sid');
  if (parsedSid.remaining.length) throw new Error('Использование: te state [--sid ID]');
  const s = requireSid(parsedSid.value);
  const S = storeForCli(); if (!S) return;
  const b = S.stateBlock(process.cwd(), s);
  if (!b) { console.log('Состояния нет: в журнале этой сессии пусто (или база не создана).'); return; }
  console.log(b);
  console.log('\n— байт: ' + Buffer.byteLength(b) + ' из ' + S.STATE_BUDGET);
}

function cmdJournal(values) {
  const parsedSid = extractOption(values, '--sid');
  const seq = parseInt(parsedSid.remaining[0], 10);
  if (parsedSid.remaining.length > 1) throw new Error('Использование: te journal [N] --sid ID');
  const sid = requireSid(parsedSid.value);
  const S = storeForCli(); if (!S) return;
  const cwd = process.cwd();
  if (!Number.isFinite(seq)) {
    const db = S.open(cwd);
    if (!db) throw new Error('База не создана');
    let rows = [];
    try { rows = db.prepare('SELECT seq, kind, tool, path, key, ok, turn, body FROM events WHERE session_id = ? AND project = ? ORDER BY seq DESC LIMIT 20').all(sid, L.slugFor(cwd)); } catch (e) { /* игнорируем */ }
    if (!rows.length) { console.log('Журнал пуст.'); return; }
    console.log('Последние события сессии ' + sid + ':');
    for (const r of rows.reverse()) {
      const what = r.kind === 'prompt' ? String(r.body || '').slice(0, 90) : r.kind === 'edit' ? String(r.path || '') : String(r.key || r.tool || '') + (r.ok === 0 ? ' [СБОЙ]' : '');
      console.log('  #' + r.seq + ' ход=' + r.turn + ' ' + r.kind + ': ' + what);
    }
    return;
  }
  const row = S.journalRow(cwd, seq, sid);
  if (!row) throw new Error('Строка #' + seq + ' не найдена в этой сессии');
  console.log('#' + row.seq + '  ' + row.kind + '  сессия ' + row.session_id + '  ход ' + row.turn);
  if (row.tool) console.log('tool: ' + row.tool);
  if (row.path) console.log('path: ' + row.path);
  if (row.key) console.log('key:  ' + row.key);
  if (row.ok !== null) console.log('ok:   ' + (row.ok ? 'да' : 'нет') + (row.exit_code !== null ? ' (exit ' + row.exit_code + ')' : ''));
  if (row.body) console.log('\n' + row.body);
}

function cmdStore() {
  const S = storeForCli(); if (!S) return;
  const st = S.stats(process.cwd());
  if (!st) throw new Error('База не создана');
  const ago = st.last ? Math.round((Date.now() - st.last) / 60000) + ' мин назад' : '—';
  console.log('Хранилище TE (проект ' + L.slugFor(process.cwd()) + ')');
  console.log('  файл:      ' + st.file);
  console.log('  событий:   ' + st.events + ' в ' + st.sessions + ' сессиях');
  const kb = st.bytes < 1024 ? st.bytes + ' Б' : Math.round(st.bytes / 1024) + ' КБ';
  console.log('  источников: ' + st.sources + ' (' + kb + ' текста)');
  console.log('  последняя запись: ' + ago);
  console.log('  подкоманды: index <файл> | search "<запрос>" | state | journal [seq]');
}

function cmdLog(values) {
  const file = path.join(L.paths().logsDir, 'hook.log');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    console.log('Лога пока нет: ' + file);
    console.log('Если хуки уже установлены — значит trace.js ещё ни разу не запускался.');
    return;
  }
  let lines = raw.split(/\r?\n/).filter(Boolean);
  const arg = (values || [])[0];
  let n = 40;
  if (arg) {
    if (/^\d+$/.test(arg)) n = parseInt(arg, 10);
    else {
      const before = lines.length;
      lines = lines.filter(l => l.toLowerCase().includes(String(arg).toLowerCase()));
      console.log('Фильтр "' + arg + '": ' + lines.length + ' из ' + before + ' строк');
    }
  }
  const tail = lines.slice(-n);
  if (!tail.length) { console.log('Совпадений нет.'); return; }
  const stat = { total: lines.length, hint: 0, silent: 0, errors: 0, skip: 0 };
  for (const l of lines) {
    if (l.includes('out=hint')) stat.hint++;
    if (l.includes('out=silent')) stat.silent++;
    if (l.includes(':ERROR')) stat.errors++;
    if (l.includes('trace:skip')) stat.skip++;
  }
  console.log('Файл: ' + file);
  console.log('Всего строк: ' + stat.total + ' | подсказок: ' + stat.hint + ' | тихих: ' + stat.silent + ' | ошибок: ' + stat.errors + ' | пропусков: ' + stat.skip);
  console.log('--- последние ' + tail.length + ' ---');
  for (const l of tail) console.log(l);
}

function setEnabled(enabled) {
  const p = L.paths();
  L.ensureDirs();
  updateConfigAtomic(p.config, cfg => {
    cfg.enabled = enabled;
    return cfg;
  });
  console.log('TE-ZCode ' + (enabled ? 'включён' : 'выключен'));
}

function factsAddArgs(values) {
  const isDraft = values.includes('--draft');
  let dir = process.cwd();
  const words = [];
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (value === '--draft') continue;
    if (value === '--dir') { dir = values[++i] || process.cwd(); continue; }
    if (value.startsWith('--')) continue;
    words.push(value);
  }
  return { text: words.join(' ').trim(), isDraft, dir: path.resolve(dir) };
}

function main() {
  switch (cmd) {
    case 'status': cmdStatus(dirArg(rest)); break;
    case 'install': installHooks(dirArg(rest)); break;
    case 'install-user': installUserHooks(); break;
    case 'uninstall': uninstallHooks(dirArg(rest)); break;
    case 'uninstall-user': uninstallUserHooks(); break;
    case 'facts': cmdFacts(dirArg(rest)); break;
    case 'facts-add': {
      const parsed = factsAddArgs(rest);
      cmdFactsAdd(parsed.text, parsed.isDraft, parsed.dir);
      break;
    }
    case 'facts-confirm': cmdFactsConfirm(parseInt(rest[0], 10), dirArg(rest.slice(1))); break;
    case 'consolidate': cmdConsolidate(rest, dirArg(rest)); break;
    case 'on': setEnabled(true); break;
    case 'off': setEnabled(false); break;
    case 'loop-clear': {
      if (rest.length > 1 || (rest.length === 1 && rest[0] !== '--all' && rest[0].startsWith('--'))) {
        throw new Error('Использование: te loop-clear --all или te loop-clear <session-id>');
      }
      cmdLoopClear(rest[0] === '--all' ? undefined : rest[0], { all: rest[0] === '--all' });
      break;
    }
    case 'events': cmdEvents(rest); break;
    case 'store': cmdStore(); break;
    case 'index': cmdIndex(rest); break;
    case 'search': cmdSearch(rest); break;
    case 'state': cmdState(rest); break;
    case 'journal': cmdJournal(rest); break;
    case 'log': cmdLog(rest); break;
    case 'log-clear': {
      const f = path.join(L.paths().logsDir, 'hook.log');
      try { fs.unlinkSync(f); console.log('Лог удалён: ' + f); }
      catch (e) { console.log('Лога нет: ' + f); }
      break;
    }
    default:
      console.log('Команды: status | install-user | uninstall-user | install | uninstall | facts | facts-add | facts-confirm | consolidate | on | off | loop-clear | events [guard|slice-hint] | log [N|filter] | log-clear');
      console.log('Хранилище (opt-in): store | index <файл|-> | search "<запрос>" [--session|--project] | state | journal [seq]');
  }
}

if (require.main === module) {
  try { main(); }
  catch (e) { console.error('Ошибка: ' + e.message); process.exitCode = 1; }
}

module.exports = {
  addFactTo, cmdConsolidate, cmdEvents, cmdFacts, cmdFactsAdd, cmdFactsConfirm,
  cmdLog, cmdSearch, cmdIndex, cmdState, cmdJournal, cmdStore, cmdStatus,
  hookDecls, mergeHooks, removeTeHooks, containsTeHooks, isTeGroup, isTeHook,
  readConfigFile, writeConfigAtomic, installHooks, installUserHooks,
  uninstallHooks, uninstallUserHooks, userConfigPath, lessonFor, normFact,
  CHANGELOG_RE, changelogFile, main, dirArg, factsAddArgs, cmdLoopClear,
  updateConfigAtomic, TE_SCRIPTS, HOOK_MARKER, INSTALL_MARKER, EVENT_EXISTED_MARKER, DEFAULTS_MARKER, HOOKS_CREATED_MARKER,
  eventExistedBeforeMerge, mergeHooks, hookArgsFromEvents, findDefaultsMarker, defaultsMarkerKeys
};
