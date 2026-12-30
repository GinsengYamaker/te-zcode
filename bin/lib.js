'use strict';
// Общая библиотека TE-ZCode. Хуки не должны ломать сессию при своей ошибке.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const TE_ROOT = path.resolve(process.env.TE_ZCODE_ROOT || path.join(os.homedir(), '.zcode', 'te'));

const DEFAULTS = {
  enabled: false,
  loopThreshold: 3,
  traceEnabled: false,
  maxContextChars: 10000,
  consolidateDays: 14,
  minSessionsForFact: 2,
  maxSessionsFiles: 100,
  sessionGraceMs: 3600000,
  pruneSessionsFiles: false,
  debug: false,
  debugMaxLines: 20000,
  debugKeepFiles: 5,
  enforce: false,
  storeEnabled: false,
  promptLogEnabled: false,
  enforceMinBytes: 300,
  enforceBinaryMinBytes: 0
};

function paths() {
  const root = path.resolve(process.env.TE_ZCODE_ROOT || TE_ROOT);
  return {
    root,
    config: path.join(root, 'config.json'),
    factsDir: path.join(root, 'facts'),
    sessionsDir: path.join(root, 'sessions'),
    stateDir: path.join(root, 'state'),
    logsDir: path.join(root, 'logs')
  };
}

function ensureDirs() {
  const p = paths();
  for (const dir of [p.root, p.factsDir, p.sessionsDir, p.stateDir, p.logsDir]) {
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (e) { /* игнорируем */ }
  }
}

function loadConfig() {
  const cfg = { ...DEFAULTS };
  let raw;
  try { raw = fs.readFileSync(paths().config, 'utf8'); }
  catch (e) {
    // Без явного enabled:true ничего не включаем, включая повреждённый конфиг.
    return { ...DEFAULTS, configError: e && e.code !== 'ENOENT' };
  }
  if (!raw.trim()) return { ...DEFAULTS, configError: true };
  let parsed;
  try {
    parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('config must be an object');
    for (const key of Object.keys(DEFAULTS)) {
      if (parsed[key] !== undefined) cfg[key] = parsed[key];
    }
    for (const key of Object.keys(DEFAULTS)) {
      if (typeof DEFAULTS[key] !== 'number') continue;
      if (typeof cfg[key] !== 'number' || !Number.isSafeInteger(cfg[key]) || cfg[key] < 0) {
        const error = new Error('invalid numeric config: ' + key);
        error.code = 'INVALID_NUMERIC_CONFIG';
        throw error;
      }
    }
  } catch (e) {
    // Коллекция отключается при любом повреждённом config. Но явно запрошенный
    // enforce не должен молча превратиться в PASS из-за invalid numeric value.
    if (e && e.code === 'INVALID_NUMERIC_CONFIG') {
      return {
        ...DEFAULTS,
        configError: true,
        invalidNumericConfig: true,
        enforceRequested: !!parsed && parsed.enforce === true
      };
    }
    return { ...DEFAULTS, enabled: false, traceEnabled: false, storeEnabled: false, promptLogEnabled: false, enforce: false, debug: false, configError: true };
  }
  for (const key of ['enabled', 'traceEnabled', 'pruneSessionsFiles', 'debug', 'enforce', 'storeEnabled', 'promptLogEnabled']) {
    cfg[key] = parsed[key] === true;
  }
  return cfg;
}

function readStdin() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (e) {
    return null;
  }
}

function outputNothing() {
  try { process.stdout.write(''); } catch (e) { /* игнорируем */ }
  process.exit(0);
}
function outputContext(eventName, text) {
  try {
    process.stdout.write(JSON.stringify({ hookEventName: eventName, additionalContext: text }) + '\n');
    process.exit(0);
  } catch (e) { outputNothing(); }
}
function safeExit() { outputNothing(); }

function resolveMsysPath(input) {
  const value = String(input || '');
  if (!value.startsWith('/')) return value;
  // Один и тот же /c/Users может быть MSYS C:\Users и native Windows
  // C:\c\Users. Без внешнего системного resolver нельзя безопасно выбрать
  // identity, поэтому все leading-slash forms отклоняются явно.
  throw new Error('Не удалось безопасно разрешить путь: leading-slash форма неоднозначна между MSYS и native Windows: ' + value);
}
// Native realpath возвращает зарегистрированный регистр имён, но также разрешает
// symlink/junction. Различаем настоящие (user-created) ссылки и системные псевдонимы
// ОС: на macOS /tmp, /var и /etc — симлинки на /private/..., а на Windows
// короткое имя (GINSEN~1) — это тот же каталог, что и длинное. Оба случая обязаны
// давать одну identity. Пользовательскую ссылку по-прежнему не разрешаем:
// разные входы не должны сливаться в один проект.
const MACOS_SYSTEM_ALIAS = { '/tmp': '/private/tmp', '/var': '/private/var', '/etc': '/private/etc' };

function expandMacSystemAliases(resolved) {
  // Псевдонимы macOS находятся только в корне: /var/..., /tmp/..., /etc/...
  for (const [alias, real] of Object.entries(MACOS_SYSTEM_ALIAS)) {
    if (resolved === alias || resolved.startsWith(alias + '/')) {
      return real + resolved.slice(alias.length);
    }
  }
  return resolved;
}

function isShortNameComponent(tag) {
  // Только Windows: 8.3-имя вида GINSEN~1. Такой компонент считаем тем же
  // каталогом, что и его длинная форма.
  return process.platform === 'win32' && /^[A-Za-z0-9!#$%&'()\-@^_`{}~]{1,8}~\d$/.test(tag);
}

function hasSymbolicLinkComponent(resolved) {
  const parsed = path.parse(resolved);
  const parts = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let current = parsed.root;
  for (const part of parts) {
    current = path.join(current, part);
    if (isShortNameComponent(part)) continue;
    try {
      // lstat не следует по ссылке: так видно настоящий symlink.
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch (e) {
      // ENOENT: позволяем лексически продолжить, пока реальный хвост канонизируется.
      if (e && e.code === 'ENOENT') continue;
      // При недоступности не разрешаем native realpath потенциально склеить пути.
      return true;
    }
  }
  return false;
}

function canonicalPath(input) {
  let resolved = path.resolve(String(input ?? ''));
  // Не обращаемся к UNC: lstat/realpath могут инициировать SMB даже в тестах.
  // Лексическая identity сохраняет различие UNC/rooted без сетевого доступа.
  if (process.platform === 'win32' && /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(resolved)) return resolved;
  // macOS: /var, /tmp и /etc — симлинки на /private/... Их подменяем заранее,
  // иначе один каталог получил бы две identity. Пользовательские ссылки не трогаем.
  if (process.platform === 'darwin') resolved = expandMacSystemAliases(resolved);
  if (hasSymbolicLinkComponent(resolved)) return resolved;
  let current = resolved;
  const suffix = [];
  while (true) {
    try {
      const native = fs.realpathSync.native(current);
      return suffix.length ? path.join(native, ...suffix) : native;
    } catch (e) {
      if (e && e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return resolved;
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      // Для несуществующего хвоста канонизируем ближайшего существующего предка,
      // сохраняя регистр неизвестных компонентов вместо опасного lowercase.
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

function canonicalProject(cwd) {
  // Не делаем trim(): extended-length Windows paths могут законно заканчиваться
  // пробелом, и два разных проекта нельзя склеивать в один identity.
  let input = String(cwd ?? '');
  if (!input || (process.platform !== 'win32' && !input.trim())) {
    throw new Error('project path is required');
  }
  if (process.platform === 'win32' && input.startsWith('/')) {
    // Никаких внешних процессов и догадок о MSYS/native принадлежности.
    input = resolveMsysPath(input);
  }
  // На POSIX backslash — обычный символ имени, поэтому заменяем разделители
  // только на Windows. Native case canonicalization не использует drive-wide cache:
  // per-directory case sensitivity может различаться внутри одного диска.
  const canonical = canonicalPath(path.resolve(input));
  let norm = process.platform === 'win32' ? canonical.replace(/\\/g, '/') : canonical;
  const root = path.parse(canonical).root;
  const normalizedRoot = process.platform === 'win32' ? root.replace(/\\/g, '/') : root;
  if (norm !== normalizedRoot) norm = norm.replace(/\/+$/, '');
  if (!norm) norm = normalizedRoot;
  return norm;
}
function slugFor(cwd) {
  const norm = canonicalProject(cwd);
  // Публичная версия не содержит специальных правил для личных каталогов.
  // Полный SHA-256 от ORIGINAL case предотвращает склейку Data/data на
  // case-sensitive filesystems. Readable base приводится к lowercase только
  // для читаемости — уникальность обеспечивает hash.
  const rawBase = norm.split('/').pop().replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 28) || 'project';
  const readableBase = (rawBase.replace(/^[-_]+/, '') || 'project').toLowerCase();
  const base = 'p-' + readableBase;
  const hash = crypto.createHash('sha256').update(norm).digest('hex');
  return base + '-' + hash;
}
function factsFileFor(cwd) { return path.join(paths().factsDir, slugFor(cwd) + '.md'); }
function validProjectSlug(value) {
  return typeof value === 'string' && /^p-[a-z0-9][a-z0-9_-]{0,27}-[a-f0-9]{64}$/i.test(value);
}
function sessionKey(cwd, sessionId) {
  const sid = String(sessionId == null ? '' : sessionId);
  if (!sid) throw new Error('session id is required');
  const project = canonicalProject(cwd);
  return crypto.createHash('sha256').update(project + '\0' + sid).digest('hex');
}
function readFactsBySlug(projectSlug) {
  if (!validProjectSlug(projectSlug)) return '';
  const root = path.resolve(paths().factsDir);
  const filename = projectSlug + '.md';
  const file = regularDirectChild(root, filename);
  if (!file) return '';
  try { return fs.readFileSync(file, 'utf8'); }
  catch (e) { return ''; }
}
function safeSessionId(sessionId) {
  // Сохраняем совместимость API, но не используем lossy-санитизацию для ключей.
  const sid = String(sessionId == null ? '' : sessionId);
  if (!sid) throw new Error('session id is required');
  return crypto.createHash('sha256').update(sid).digest('hex');
}
function sessionTraceFile(cwd, sessionId) {
  return path.join(paths().sessionsDir, slugFor(cwd) + '-' + safeSessionId(sessionId) + '.jsonl');
}
function isSessionTraceName(name) {
  // slugFor = p-base-projectHash; затем добавляется sessionHash.
  return typeof name === 'string' && /^p-[a-z0-9][a-z0-9_-]{0,27}-[a-f0-9]{64}-[a-f0-9]{64}\.jsonl$/i.test(name) && !name.includes('..');
}
function isLoopStateName(name) {
  return typeof name === 'string' && /^(?:loop-p-[a-z0-9][a-z0-9_-]{0,27}-[a-f0-9]{64}-[a-f0-9]{64}|loop-pretool-[a-f0-9]{64}-[a-f0-9]{64})\.json(?:\.bak)?$/i.test(name) && !name.includes('..');
}
function regularDirectChild(root, name) {
  const base = path.resolve(root);
  if (typeof name !== 'string' || !name || name !== path.basename(name) || /[\\/]/.test(name) || name.includes('..')) return '';
  const target = path.resolve(base, name);
  if (path.dirname(target) !== base) return '';
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink()) return '';
    const realRoot = fs.realpathSync(base);
    const realTarget = fs.realpathSync(target);
    if (path.dirname(realTarget) !== realRoot || path.basename(realTarget) !== name) return '';
    return target;
  } catch (e) { return ''; }
}
function loopStateFile(cwd, sessionId) {
  // Проект обязателен: состояние разных проектов с одинаковым session id
  // не должно смешиваться. Оба хеша полные, без усечения и lossy-замены.
  if (sessionId === undefined) throw new Error('project path is required for loop state');
  return path.join(paths().stateDir, 'loop-' + slugFor(cwd) + '-' + safeSessionId(sessionId) + '.json');
}

const lockOwners = new Map();
function acquireLock(file, timeoutMs = 1500) {
  const lock = file + '.lock';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      const token = process.pid + ':' + crypto.randomBytes(12).toString('hex');
      fs.writeSync(fd, token);
      fs.closeSync(fd);
      lockOwners.set(lock, token);
      return lock;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') return '';
      // Возраст файла не доказывает, что процесс, создавший lock, завершён: автоматическое
      // удаление могло бы сорвать активную запись. Старый lock убирается
      // пользователем после проверки процесса, а hook в это время fail-open.
      sleepMs(8);
    }
  }
  return '';
}
function releaseLock(lock) {
  if (!lock) return;
  try {
    const owner = lockOwners.get(lock);
    if (owner && fs.readFileSync(lock, 'utf8') === owner) fs.unlinkSync(lock);
    lockOwners.delete(lock);
  } catch (e) { /* игнорируем */ }
}
function withLock(file, fn) {
  const lock = acquireLock(file);
  if (!lock) throw new Error('file lock unavailable: ' + file);
  try { return fn(); } finally { releaseLock(lock); }
}
function appendJsonlUnlocked(file, obj) {
  try {
    let prefix = '';
    try {
      const stat = fs.statSync(file);
      if (stat.size > 0) {
        const fd = fs.openSync(file, 'r');
        try {
          const last = Buffer.alloc(1);
          fs.readSync(fd, last, 0, 1, stat.size - 1);
          if (last[0] !== 10 && last[0] !== 13) prefix = '\n';
        } finally { fs.closeSync(fd); }
      }
    } catch (e) {
      if (!e || e.code !== 'ENOENT') throw e;
    }
    fs.appendFileSync(file, prefix + JSON.stringify(obj) + '\n', { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch (e) { return false; }
}
function appendJsonl(file, obj) {
  try { return withLock(file, () => appendJsonlUnlocked(file, obj)); }
  catch (e) { return false; }
}

function readState(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e && e.code === 'ENOENT') return {}; throw e; }
  if (!raw.trim()) throw new Error('empty state file: ' + file);
  try { return JSON.parse(raw); }
  catch (e) {
    // Повреждённый основной файл не должен молча превращаться в пустое состояние.
    try { return JSON.parse(fs.readFileSync(file + '.bak', 'utf8')); }
    catch (ignored) { throw e; }
  }
}
function writeState(file, obj) {
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(6).toString('hex');
  try {
    const data = JSON.stringify(obj);
    fs.writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 });
    try { fs.writeFileSync(file + '.bak', data, { encoding: 'utf8', mode: 0o600 }); } catch (e) { /* игнорируем */ }
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (ignored) { /* игнорируем */ }
    return false;
  }
}
function mutateState(file, fn) {
  return withLock(file, () => {
    const state = readState(file);
    const before = JSON.stringify(state);
    const result = fn(state);
    if (JSON.stringify(state) !== before && !writeState(file, state)) {
      throw new Error('state write failed: ' + file);
    }
    return result;
  });
}
function sleepMs(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* короткое ожидание hook */ }
}

function errHash(msg) {
  let s = String(msg == null ? '' : msg).replace(/\\/g, '/').toLowerCase();
  // Формы пути Windows и MSYS нормализуются в один некриптографический токен.
  s = s.replace(/(^|[\s("'])([a-z]:)\//gi, '$1<drive>/');
  s = s.replace(/(^|[\s("'])\/([a-z])\//gi, '$1<drive>/');
  s = s.replace(/\/[\w.\-]+(?:\/[\w.\-]+)+/g, '<path>');
  s = s.replace(/\d+/g, 'N').replace(/\s+/g, ' ').trim();
  // Полный текст нужен: обрезка префикса склеивала разные финальные исключения.
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
}

function errClass(msg) {
  const s = String(msg == null ? '' : msg);
  if (!s) return '';
  const sl = s.toLowerCase();

  const mcp = s.match(/"error"\s*:\s*"([A-Z][A-Z0-9_]{2,})"/);
  if (mcp && /mcp tool returned an error/i.test(s)) return 'mcp:' + mcp[1];
  if (/mcp tool returned an error/i.test(sl) && /timed out|timeout|navigation timed out|exceeded \d+ms/i.test(sl)) return 'mcp-timeout';
  if (/mcp tool returned an error/i.test(sl) && /is not a function|target closed|not found in the page|invalid selector|element is not/i.test(sl)) return 'mcp-tool-bad-call';

  const api = s.match(/(?:module|cannot import name)\s*'([\w.]+)'[^\n]*has no attribute\s*'([\w]+)'/i);
  const apiReverse = s.match(/has no attribute\s*'([\w]+)'[^\n]*module\s*'([\w.]+)'/i);
  if (api || apiReverse) {
    const moduleName = String(api ? api[1] : apiReverse[2]).split('.').pop().slice(0, 25);
    const attribute = String(api ? api[2] : apiReverse[1]).slice(0, 30);
    return 'library-api:' + moduleName + '.' + attribute;
  }

  const missing = sl.match(/no module named '([^']+)'/) || sl.match(/cannot find module '([^']+)'/) || sl.match(/module_not_found[^\n]*?'([^']+)'/);
  if (missing) return 'module-missing:' + missing[1];

  // Системные исключения нормализуем до generic-ветки: иначе подтип съест правило.
  if (/^permissionerror\b/.test(sl) || (/^oserror\b/.test(sl) && /permission denied|access is denied/.test(sl))) return 'permission-denied';
  if (/^filenotfounderror\b/.test(sl)) return 'FileNotFoundError';

  const matches = s.match(/\b([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*(?:Error|Exception))\s*:\s*([^\n]*)/g) || [];
  const last = matches[matches.length - 1];
  if (last) {
    const parsed = last.match(/\b([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*(?:Error|Exception))\s*:\s*([^\n]*)/);
    const name = parsed[1];
    const detail = String(parsed[2] || '').trim();
    const bareName = name.split('.').pop();
    if (/^(sqlite3\.)?OperationalError$|^OSError$|^IOError$|^PermissionError$|^Standard_ConstructionError$/.test(bareName) && detail) {
      const raw = bareName === 'Standard_ConstructionError' ? detail : detail.split(/[:;]/)[0];
      const subtype = raw.toLowerCase().replace(/['"`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (subtype) return name + ':' + subtype;
    }
    return name;
  }

  if (/^the operation was aborted due to timeout$/.test(sl)) return 'mcp-timeout';
  if (/tool execution timed out/.test(sl)) return 'tool-timeout';
  if (/file has been modified since read|file has not been read yet/.test(sl)) return 'edit-stale-file';
  if (/no changes to make|old_string and new_string are (?:exactly )?the same/.test(sl)) return 'edit-noop';
  if (/found \d+ matches of the string to replace|replace_all is false|multiple matches of the (?:string|text)/.test(sl)) return 'edit-ambiguous';
  if (/exceeds (?:the )?maximum allowed (?:size|tokens)/.test(sl)) return 'file-too-large';
  if (/unsupported or binary text encoding/.test(sl)) return 'binary-encoding';
  if (/command not found|not recognized as an internal or external command/.test(sl)) return 'command-not-found';
  if (/syntax error near unexpected token/.test(sl)) return 'shell-syntax-error';
  if (/file does not exist|no such file or directory|cannot find the (?:path|file)|the system cannot find the file/.test(sl)) return 'file-not-found';
  if (/permission denied|access is denied/.test(sl)) return 'permission-denied';
  if (/ssl|schannel|certificate/.test(sl)) return 'network:ssl';
  if (/could not resolve host|name or service not known|getaddrinfo/.test(sl)) return 'network:dns';
  if (/connection refused/.test(sl)) return 'network:refused';
  if (/connection reset/.test(sl)) return 'network:reset';
  if (/timed out|timeout/.test(sl)) return 'network:timeout';
  if (/(?:^|\n)\s*# fail [1-9]|\bnot ok \d|\b[1-9]\d* (?:failing|failures?)\b/.test(sl)) return 'test-failure';
  if (/cannot create a scheduled task inside a session/.test(sl)) return 'cron-nested';
  return '';
}

const SCRIPT_BUG_CLASSES = new Set([
  'syntaxerror', 'typeerror', 'nameerror', 'indentationerror', 'attributeerror',
  'keyerror', 'indexerror', 'valueerror', 'unboundlocalerror', 'zerodivisionerror',
  'unicodeencodeerror', 'unicodedecodeerror', 'assertionerror', 'importerror',
  'parsererror', 'shell-syntax-error'
]);
function isNoisyProposal(tool, cls, err) {
  const e = String(err || '');
  const c = String(cls || '');
  const bare = c.toLowerCase();
  if (SCRIPT_BUG_CLASSES.has(bare)) {
    if (bare === 'attributeerror' && /has no attribute/i.test(e) &&
      /module '[\w.]{3,}'|\b(?:OCP|FreeCAD|Part|PySide|numpy|pandas|torch|cv2|PIL)\b/i.test(e)) {
      return { noisy: false, reason: '' };
    }
    return { noisy: true, reason: 'опечатка/баг в скрипте, не факт о проекте' };
  }
  const stripped = e.replace(/^exit code -?\d+\s*/i, '').trim();
  if (/^exit code -?\d+$/i.test(e.trim())) return { noisy: true, reason: 'только код возврата, нет текста ошибки' };
  if (/^exit code -?\d+/i.test(e.trim())) {
    const signal = /error|exception|traceback|fail|denied|not found|cannot|can't|invalid|missing|fatal|refused|timeout|no such/i.test(stripped);
    const listing = !signal && (/^(---|===|\s*)$/.test(stripped.slice(0, 20)) || stripped.split(/\s+/).filter(Boolean).length > 8);
    if (listing || !stripped) return { noisy: true, reason: 'код возврата + вывод без текста ошибки' };
  }
  if (/^(exit code -?\d+[\s\n]*([-=_.]{2,}[\s\n]*)+)$/i.test(e.trim())) return { noisy: true, reason: 'код возврата + разделители, нет смысла' };
  const tempLike = /(^|[\\/\s'"])(\/tmp\/|%temp%|appdata\/local\/temp\/|appdata\\local\\temp\\|\/var\/folders\/)/i;
  const fileError = /file[- ]not[- ]found|filenotfounderror/i.test(c) || /no such file|file does not exist/i.test(e);
  if (fileError && tempLike.test(e)) return { noisy: true, reason: 'временный путь, не переживёт сессию' };
  if (fileError) {
    const lines = e.split('\n').filter(Boolean);
    const errorLines = lines.filter(l => /no such file|file does not exist|cannot access|cannot find/i.test(l));
    if (errorLines.length && lines.length > 10) return { noisy: true, reason: 'ошибка пути внутри большого листинга' };
  }
  if (/permission-denied/i.test(c) && /appdata|roaming|program files|programdata|\.mozilla|waterfox|google\/chrome|microsoft\/edge/i.test(e)) {
    return { noisy: true, reason: 'запись в чужой профиль приложения, не свойство проекта' };
  }
  if (fileError && /(app|resources)\.asar|programs[\\/][^\\/]*[\\/]resources[\\/]|\/Applications\/[^\/]+\/Contents\//i.test(e)) {
    return { noisy: true, reason: 'внутренности чужого приложения, не проект' };
  }
  return { noisy: false, reason: '' };
}

const TEST_RUN_RE = new RegExp([
  'runtests(\\.py)?', '\\bpytest\\b', 'py\\.test', 'manage\\.py\\s+test',
  'python[\\d.]*\\s+-m\\s+(unittest|pytest|nose)', '\\btox\\b', '\\bnox\\b', '\\btrial\\b',
  'python[\\d.]*\\s+-c\\b', '\\bnpm\\s+(run\\s+)?test\\b', '\\bnpm\\s+t\\b',
  '\\byarn\\s+(run\\s+)?test\\b', '\\bpnpm\\s+(run\\s+)?test\\b', '\\bbun\\s+test\\b',
  '\\bjest\\b', '\\bvitest\\b', '\\bmocha\\b', 'npx\\s+(jest|vitest|mocha|playwright|tsc)\\b',
  'node\\s+--test\\b', '\\bgo\\s+test\\b', '\\bcargo\\s+(test|check|build)\\b',
  '\\bgradlew?\\b', '\\bmvn\\b', '\\bdotnet\\s+(test|build)\\b', '\\bmake\\b', '\\bctest\\b',
  '\\bcmake\\s+--build\\b', '\\btsc\\b', '\\beslint\\b', '\\bruff\\b', '\\bflake8\\b', '\\bmypy\\b'
].join('|'), 'i');
function commandOf(tool, input) {
  const name = String(tool || '').toLowerCase();
  if (!/bash|shell|powershell|cmd|exec|terminal|run_command/.test(name)) return '';
  const data = input || {};
  const command = data.command || data.cmd || data.script || data.commandLine || '';
  return typeof command === 'string' ? command : '';
}
function isVerification(command) { return !!command && TEST_RUN_RE.test(command); }
function readPathOf(tool, input) {
  if (String(tool || '').toLowerCase() !== 'read') return '';
  const data = input || {};
  const value = data.file_path || data.filePath || data.path || '';
  return typeof value === 'string' ? value : '';
}
function readRange(input) {
  const data = input || {};
  const offset = Number(data.offset);
  const limit = Number(data.limit);
  return { offset: Number.isFinite(offset) && offset > 0 ? offset : 1, limit: Number.isFinite(limit) && limit > 0 ? limit : 0 };
}
function overlapLines(intervals) {
  const events = [];
  for (const [start, end] of intervals) { events.push([start, 1], [end, -1]); }
  events.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let depth = 0, duplicate = 0, previous = null;
  for (const [position, delta] of events) {
    if (depth > 1 && previous !== null) duplicate += position - previous;
    depth += delta;
    previous = position;
  }
  return duplicate;
}
function readStats(state, file) {
  const rec = state.reads && state.reads[file];
  if (!rec) return null;
  return { calls: rec.calls || 0, lines: rec.lines || 0, overlap: (rec.intervals || []).length ? overlapLines(rec.intervals) : 0 };
}
function exitCodeOf(response) {
  if (!response || typeof response !== 'object') return null;
  const direct = response.exit_code !== undefined ? response.exit_code : response.exitCode;
  if (direct !== null && direct !== '' && Number.isFinite(Number(direct))) return Number(direct);
  const texts = [response.error, response.output, response.stdout];
  if (Array.isArray(response.content)) response.content.forEach(c => { if (c && typeof c.text === 'string') texts.push(c.text); });
  else texts.push(response.content);
  for (const value of texts) {
    if (typeof value !== 'string') continue;
    const match = value.trim().match(/^exit code\s+(-?\d+)/i) || value.slice(0, 200).match(/\bexit code\s+(-?\d+)/i);
    if (match) return parseInt(match[1], 10);
  }
  return null;
}
function distinctErrorsSince(state) {
  const seen = new Set();
  const seq = state.verifSeq || 0;
  for (const key of Object.keys(state.keys || {})) {
    const rec = state.keys[key];
    if (rec && rec.count > 0 && (rec.verifSeq || 0) === seq) seen.add(key);
  }
  return seen.size;
}
function nowIso() { return new Date().toISOString(); }

function debugLog(cfg, tag, fields) {
  if (!cfg || cfg.debug !== true) return;
  try {
    const p = paths();
    fs.mkdirSync(p.logsDir, { recursive: true, mode: 0o700 });
    const file = path.join(p.logsDir, 'hook.log');
    withLock(file, () => {
      const parts = [nowIso(), new Date().toISOString().slice(0, 10), tag];
      for (const key of Object.keys(fields || {})) {
        const value = fields[key];
        if (value === undefined || value === null || value === '') continue;
        parts.push(key + '=' + String(value).replace(/\s+/g, ' ').slice(0, 300));
      }
      fs.appendFileSync(file, parts.join(' ') + '\n', { encoding: 'utf8', mode: 0o600 });
      const max = Number(cfg.debugMaxLines) || 20000;
      const keep = Number(cfg.debugKeepFiles) || 5;
      const stat = fs.statSync(file);
      if (stat.size > max * 200) {
        try { fs.unlinkSync(file + '.' + keep); } catch (e) { /* игнорируем */ }
        for (let i = keep - 1; i >= 1; i--) {
          try { fs.renameSync(file + '.' + i, file + '.' + (i + 1)); } catch (e) { /* игнорируем */ }
        }
        try { fs.renameSync(file, file + '.1'); } catch (e) { /* игнорируем */ }
      }
    });
  } catch (e) { /* журналирование не должно ломать hook */ }
}
function debugEnabled() { try { return loadConfig().debug === true; } catch (e) { return false; } }

module.exports = {
  TE_ROOT, DEFAULTS, paths, ensureDirs, loadConfig,
  readStdin, outputNothing, outputContext, safeExit,
  slugFor, canonicalProject, resolveMsysPath, sessionKey, safeSessionId, factsFileFor, validProjectSlug, readFactsBySlug,
  expandMacSystemAliases,
  sessionTraceFile, loopStateFile, isSessionTraceName, isLoopStateName, regularDirectChild,
  appendJsonl, appendJsonlUnlocked, acquireLock, releaseLock, withLock,
  readState, writeState, mutateState, errHash, errClass, isNoisyProposal,
  TEST_RUN_RE, commandOf, isVerification, readPathOf, readRange, readStats,
  overlapLines, exitCodeOf, distinctErrorsSince, nowIso, debugLog, debugEnabled
};
