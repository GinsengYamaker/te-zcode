'use strict';
// Необязательная проверка PreToolUse. По умолчанию выключена; shell-команды не выполняются.
// Shell-разбор выполняет pretool-shell.candidate.js; этот модуль проверяет файлы и решения.

const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('./lib.js');
const shellParser = require('./pretool-shell.candidate.js');
const pathUtils = require('./pretool-paths.js');
const crypto = require('crypto');

const ALTS = {
  '.json': 'jq', '.jsonl': 'jq', '.ndjson': 'jq',
  '.yaml': 'yq', '.yml': 'yq', '.html': 'htmlq', '.htm': 'htmlq',
  '.xml': 'rg', '.csv': 'rg', '.sqlite': 'sqlite3', '.db': 'sqlite3',
  '.pdf': 'pdftotext', '.docx': 'pandoc', '.odt': 'pandoc', '.epub': 'pandoc',
  '.log': 'rg'
};
const BINARY = ['.pdf', '.docx', '.odt', '.epub', '.sqlite', '.db'];

const RETRY_TTL_MS = 24 * 3600 * 1000;
const OUTPUT_BUDGET = 100000;

function canonicalIdentity(value) {
  return L.canonicalProject(value);
}

function isPretoolRetryStateName(name) {
  return typeof name === 'string' && /^loop-pretool-[a-f0-9]{64}-[a-f0-9]{64}\.json$/i.test(name);
}

function retryStateFile(sid, projectCwd) {
  const sessionHash = crypto.createHash('sha256').update(String(sid)).digest('hex');
  const projectHash = crypto.createHash('sha256').update(canonicalIdentity(projectCwd)).digest('hex');
  return path.join(L.paths().stateDir, `loop-pretool-${sessionHash}-${projectHash}.json`);
}

function retryKey(tool, command, candidates) {
  const paths = candidates.map(c => canonicalIdentity(c.path)).filter(Boolean).sort();
  const normalizedCommand = String(command || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\\/g, '/')
    .replace(/(^|[\s|;&(])\.\//g, '$1');
  const identity = JSON.stringify({ tool, command: normalizedCommand, paths });
  return crypto.createHash('sha256').update(identity).digest('hex');
}

function sleepMs(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch (e) { const end = Date.now() + ms; while (Date.now() < end) {} }
}

function retryLock(file, timeoutMs = 500) {
  const lock = file + '.lock';
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    let fd = null;
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return lock;
    } catch (e) {
      try { if (fd !== null) fs.closeSync(fd); } catch (e2) {}
      if (e && e.code === 'EEXIST') {
        try {
          const st = fs.statSync(lock);
          if (Date.now() - st.mtimeMs > 30000) { fs.unlinkSync(lock); continue; }
        } catch (e2) {}
        sleepMs(10);
        continue;
      }
      return null;
    }
  }
  return null;
}

function readRetryState(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
  // Повреждённый основной state не заменяется backup для автоматического retry:
  // иначе повреждение может превратить DENY в PASS.
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad state');
  return parsed;
}

function writeRetryState(file, state) {
  const data = JSON.stringify(state);
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(6).toString('hex');
  try {
    fs.writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 });
    try { fs.writeFileSync(file + '.bak', data, { encoding: 'utf8', mode: 0o600 }); } catch (e) {}
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) {}
    throw e;
  }
}

function nextRetryAttempt(file, key) {
  const lock = retryLock(file);
  if (!lock) return null;
  try {
    const state = readRetryState(file);
    // ENOENT — единственный случай нового state. Существующий {}, пустой
    // enforce или повреждённая запись не дают оснований для автоматического retry.
    if (state !== null && (!state.enforce || typeof state.enforce !== 'object' || Array.isArray(state.enforce) || Object.keys(state.enforce).length === 0)) {
      throw new Error('bad retry state');
    }
    const map = new Map(state === null ? [] : Object.entries(state.enforce));
    const now = Date.now();
    for (const [k, rec] of map) {
      // Любая семантически повреждённая запись отключает retry, а не приводится
      // через Number(true)/Number('corrupt') к разрешающему attempt.
      if (!rec || typeof rec !== 'object' || Array.isArray(rec) ||
          !Number.isSafeInteger(rec.n) || rec.n < 1 ||
          typeof rec.ts !== 'number' || !Number.isFinite(rec.ts) || rec.ts < 0) {
        throw new Error('bad retry record');
      }
      if (now - rec.ts > RETRY_TTL_MS) map.delete(k);
    }
    const previous = map.get(key);
    const attempt = (previous ? previous.n : 0) + 1;
    map.set(key, { n: attempt, ts: now });
    const entries = Object.create(null);
    for (const [k, rec] of map) entries[k] = rec;
    const outputState = state === null ? {} : state;
    outputState.enforce = entries;
    writeRetryState(file, outputState);
    return attempt;
  } catch (e) {
    return null;
  } finally {
    try { fs.unlinkSync(lock); } catch (e) {}
  }
}

function msysPath(p, cwd) {
  let s = String(p || '');
  if (process.platform !== 'win32') return s;
  if (/^\/[a-zA-Z](?:\/|$)/.test(s)) {
    const m = s.match(/^\/([a-zA-Z])(?:\/|$)(.*)$/);
    s = m[1].toUpperCase() + ':/' + m[2];
  }
  if (s === '/tmp') return os.tmpdir();
  if (s.startsWith('/tmp/')) return os.tmpdir().replace(/[\\/]+$/, '') + '/' + s.slice(5);
  return s;
}

function expandVars(raw, baseCwd, shell, token, cwd) {
  let s = String(raw || '');
  const base = baseCwd || cwd;
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  if (s === '~') s = home;
  else if (s.startsWith('~/') || s.startsWith('~\\')) s = home + s.slice(1);
  if (shell === 'cmd') {
    s = s.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (f, n) => process.env[n] || f);
    return s;
  }
  if (shell === 'powershell') {
    s = s.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (f, n) => process.env[n] || f);
    s = s.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/gi, (f, n) => process.env[n] || f);
  }
  if (token && Array.isArray(token.parts) && token.parts.length) {
    return token.parts.map(part => part.single ? part.text : expandVars(part.text, base, shell, null, cwd)).join('');
  }
  s = s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (full, braced, bare) => {
      const name = braced || bare;
      if (name === 'PWD') return base;
      return process.env[name] || full;
    });
  return s.replace(/\$\(pwd\)|`pwd`/g, base);
}

function resolveFile(target, baseCwd, shell, cwd) {
  const raw = typeof target === 'string' ? target : target && target.value;
  const singleOnly = typeof target === 'object' && target ? !!target.singleOnly : false;
  const alreadyExpanded = typeof target === 'object' && target && Object.prototype.hasOwnProperty.call(target, 'value');
  const expanded = msysPath(alreadyExpanded ? String(raw || '') : singleOnly ? String(raw || '') : expandVars(raw, baseCwd, shell, typeof target === 'object' ? target : null, cwd), cwd);
  const base = baseCwd || cwd;
  const rejection = pathUtils.pathRejection(expanded, base);
  if (rejection) return { error: rejection };
  const resolved = pathUtils.normalizedAbsolute(expanded, base);
  if (!resolved) return { error: 'invalidPath' };
  let st;
  try { st = fs.statSync(resolved); }
  catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return { error: 'sizeUnknown' };
    return { error: 'statError' };
  }
  if (!st.isFile()) return { error: 'notRegularFile' };
  let canon = resolved;
  try { canon = L.canonicalProject(resolved); } catch (e) { return { error: 'canonicalizationError' }; }
  canon = path.normalize(canon);
  const canonicalRejection = pathUtils.pathRejection(canon, base);
  if (canonicalRejection) return { error: canonicalRejection };
  const safeCanon = pathUtils.normalizedAbsolute(canon, base);
  if (!safeCanon) return { error: 'invalidPath' };
  return { path: safeCanon, size: st.size };
}

function resolveDir(target, baseCwd, shell, cwd) {
  const raw = typeof target === 'string' ? target : target && target.value;
  const singleOnly = typeof target === 'object' && target ? !!target.singleOnly : false;
  const alreadyExpanded = typeof target === 'object' && target && Object.prototype.hasOwnProperty.call(target, 'value');
  const expanded = msysPath(alreadyExpanded ? String(raw || '~') : singleOnly ? String(raw || '~') : expandVars(raw || '~', baseCwd, shell, typeof target === 'object' ? target : null, cwd), cwd);
  const base = baseCwd || cwd;
  const resolved = pathUtils.normalizedAbsolute(expanded, base);
  if (!resolved) return null;
  try { return fs.statSync(resolved).isDirectory() ? path.normalize(resolved) : null; }
  catch (e) { return null; }
}

// Нормализация Windows backslash в forward slash вне кавычек.
// Lexer трактует \ как escape и ломает Windows пути. В кавычках \ сохраняется.
// ВАЖНО: shell-экранирование (\ , \$, \;, \|) НЕ трогаем — это не path separator.
// Конвертируем только backslash МЕЖДУ символами пути (буквы, цифры, ., _, -).
function normalizeCommandPaths(cmd, shell = 'bash') {
  const input = String(cmd || '');
  let result = '';
  let quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && shell === 'bash') {
        const next = input[i + 1] || '';
        if (!['"', '\\', '$', '`', '\n'].includes(next)) {
          result += '/';
          continue;
        }
      }
      result += ch;
      if (ch === quote) {
        if (input[i - 1] !== '\\' || quote === "'") quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      result += ch;
      continue;
    }
    if (ch === '\\') {
      // Внутри double quotes Bash съедает backslash перед обычным символом.
      // Windows-пути нужно нормализовать и там, иначе C:\Users -> C:Users.
      // Shell-escape снаружи по-прежнему сохраняем.
      const prev = input[i - 1] || '';
      const next = input[i + 1] || '';
      // Shell escape: backslash перед пробелом или shell-метасимволом — сохраняем.
      // Это \ , \$, \;, \|, \&, \(, \), \<, \>, \`, \", \', \\
      const isShellEscape = !prev || !next ||
        /[\s;$&|<>()`"'\\]/.test(next) ||
        /[\s;$&|<>()`"'\\]/.test(prev);
      if (isShellEscape) {
        result += ch; // сохраняем escape как есть
      } else {
        result += '/'; // Windows path separator -> forward slash
      }
      continue;
    }
    result += ch;
  }
  return result;
}

function evaluate(input, cfg, cwd) {
  const tool = String(input.tool_name || input.toolName || '').toLowerCase();
  const data = input.tool_input || input.toolInput || {};
  const MIN_BYTES = cfg.enforceMinBytes === undefined ? 300 : Number(cfg.enforceMinBytes);
  const BIN_BYTES = cfg.enforceBinaryMinBytes === undefined ? 0 : Number(cfg.enforceBinaryMinBytes);
  if (!Number.isSafeInteger(MIN_BYTES) || MIN_BYTES < 0 || !Number.isSafeInteger(BIN_BYTES) || BIN_BYTES < 0) {
    return conservativeDeny('invalidNumericConfig');
  }
  let blockedPath = '';
  let altTool = '';
  let why = '';
  let enforceWhy = 'noTarget';
  let retryCommand = '';
  let retryEligible = true;
  const retryCandidates = [];

  function extOf(p) {
    const m = String(p || '').toLowerCase().match(/\.[a-z0-9]+$/);
    return m ? m[0] : '';
  }

  function isToolOutputLog(p) {
    let resolved;
    try { resolved = resolveFile({ value: p, singleOnly: false }, cwd, 'bash', cwd); } catch (e) { return false; }
    if (!resolved || resolved.error) return false;
    const s = String(resolved.path).replace(/\\/g, '/').toLowerCase();
    if (!/-((?:stdout|stderr)\.log)$/.test(s)) return false;
    const tempRoot = String(os.tmpdir()).replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
    const relative = s.startsWith(tempRoot + '/') ? s.slice(tempRoot.length + 1) : s;
    return /(?:^|\/)(?:tmp|temp|t)\/zcode-[a-z0-9-]+\/.*-(?:stdout|stderr)\.log$/.test(relative);
  }

  function readBytesUpperBound(resolved, limit, offset = 1, delimiter = 10) {
    if (!Number.isFinite(limit) || limit <= 0) return resolved.size;
    if (resolved.size <= OUTPUT_BUDGET) return resolved.size;
    const safe = pathUtils.normalizedAbsolute(resolved.path, cwd);
    if (!safe) return resolved.size;
    if (pathUtils.pathRejection(resolved.path, cwd)) return resolved.size;
    const startLine = Math.max(1, Math.floor(Number(offset) || 1));
    const maxLines = Math.max(1, Math.floor(limit));
    const SCAN_CAP = 1024 * 1024;
    let fd;
    try { fd = fs.openSync(safe, 'r'); } catch (e) { return resolved.size; }
    try {
      // Читаем только пока не наберём limit строк или OUTPUT_BUDGET байт.
      // Giant line не обрезается sample: её размер считается в байтах до newline/EOF.
      const chunk = Buffer.alloc(65536);
      let position = 0;
      let scanned = 0;
      let currentLine = 1;
      let currentLineStart = 0;
      let outputStart = -1;
      let outputEnd = 0;
      let selected = 0;
      while (position < resolved.size && scanned < SCAN_CAP) {
        const wanted = Math.min(chunk.length, resolved.size - position, SCAN_CAP - scanned);
        const bytes = fs.readSync(fd, chunk, 0, wanted, position);
        if (bytes <= 0) break;
        for (let index = 0; index < bytes; index++) {
          const absolute = position + index;
          if (currentLine >= startLine) {
            if (outputStart < 0) outputStart = currentLineStart;
            if (absolute - outputStart + 1 >= OUTPUT_BUDGET) return resolved.size;
          }
          if (chunk[index] !== delimiter) continue;
          if (currentLine >= startLine) {
            selected++;
            outputEnd = absolute + 1;
            if (selected >= maxLines) return outputEnd - outputStart;
          }
          currentLine++;
          currentLineStart = absolute + 1;
        }
        position += bytes;
        scanned += bytes;
      }
      if (position >= resolved.size) {
        // Trailing newline не создаёт дополнительную пустую строку.
        if (currentLine >= startLine && currentLineStart < resolved.size) {
          if (outputStart < 0) outputStart = currentLineStart;
          selected++;
          outputEnd = resolved.size;
        }
        return selected > 0 ? outputEnd - outputStart : 0;
      }
      // Не достигли offset/limit в фиксированном budget: на большом файле
      // консервативно считаем вывод большим вместо ложного PASS.
      return resolved.size;
    } catch (e) {
      return resolved.size;
    } finally {
      try { fs.closeSync(fd); } catch (e) {}
    }
  }

  // Tail читается с конца. Возвращаем точный размер выбранных строк, пока не
  // достигнут limit или OUTPUT_BUDGET; при неопределённости возвращаем size файла.
  function tailBytesUpperBound(resolved, limit, delimiter = 10) {
    if (resolved.size <= OUTPUT_BUDGET) return resolved.size;
    const safe = pathUtils.normalizedAbsolute(resolved.path, cwd);
    if (!safe) return resolved.size;
    if (pathUtils.pathRejection(resolved.path, cwd)) return resolved.size;
    const maxLines = Math.max(1, Math.floor(Number(limit) || 1));
    const SCAN_CAP = 1024 * 1024;
    let fd;
    try { fd = fs.openSync(safe, 'r'); } catch (e) { return resolved.size; }
    try {
      const chunk = Buffer.alloc(65536);
      let end = resolved.size;
      let scanned = 0;
      let boundaries = 0;
      let outputStart = -1;
      const trailingNewline = (() => {
        const last = Buffer.alloc(1);
        return fs.readSync(fd, last, 0, 1, resolved.size - 1) === 1 && last[0] === delimiter;
      })();
      // Границы находятся ПЕРЕД последними maxLines строками. Терминатор EOF
      // саму последнюю строку не открывает и в boundaries не входит.
      const requiredBreaks = maxLines;
      while (end > 0 && scanned < SCAN_CAP) {
        const wanted = Math.min(chunk.length, end, SCAN_CAP - scanned);
        const start = end - wanted;
        const bytes = fs.readSync(fd, chunk, 0, wanted, start);
        if (bytes <= 0) break;
        for (let index = bytes - 1; index >= 0; index--) {
          if (chunk[index] !== delimiter) continue;
          if (trailingNewline && start + index === resolved.size - 1) continue;
          boundaries++;
          if (boundaries >= requiredBreaks) {
            outputStart = start + index + 1;
            break;
          }
        }
        if (outputStart >= 0) break;
        end = start;
        scanned += bytes;
      }
      if (outputStart < 0 && end === 0) outputStart = 0;
      if (outputStart < 0) return resolved.size;
      const outputBytes = resolved.size - outputStart;
      return outputBytes >= OUTPUT_BUDGET ? resolved.size : outputBytes;
    } catch (e) {
      return resolved.size;
    } finally {
      try { fs.closeSync(fd); } catch (e) {}
    }
  }

  function byteRangeUpperBound(resolved, candidate) {
    if (resolved.size <= OUTPUT_BUDGET) return resolved.size;
    const limit = Math.max(0, Math.floor(Number(candidate.limit) || 0));
    if (candidate.startLine !== null && candidate.startLine !== undefined && Number.isFinite(Number(candidate.startLine))) {
      // tail -c +N: N — 1-based byte offset, вывод продолжается до EOF.
      const start = Math.max(1, Math.floor(Number(candidate.startLine)));
      const outputBytes = Math.max(0, resolved.size - start + 1);
      return outputBytes >= OUTPUT_BUDGET ? resolved.size : outputBytes;
    }
    if (candidate.limitKind === 'tail-bytes') return Math.min(resolved.size, limit);
    // head -c N выводит не более N байт с начала файла.
    return Math.min(resolved.size, limit);
  }

  function outputBytesUpperBound(resolved, candidate) {
    if (Number(candidate.limit) < 0 || candidate.negative) return resolved.size;
    // Aggregate сохраняется только для явно bounded команд parser’а. Все
    // filtered/unknown/whole на большом входе требуют DENY: filter может
    // вернуть giant строку, field, BLOB или неограниченное число групп.
    if (candidate.mode === 'aggregate') return Math.min(resolved.size, String(resolved.path).length + 128);
    if (candidate.expandsArguments) return resolved.size;
    if (candidate.mode !== 'limited' || !candidate.directRead) return resolved.size;
    if (candidate.limit === null || candidate.limit === undefined) return resolved.size;
    if (['bytes', 'tail-bytes'].includes(candidate.limitKind)) {
      return byteRangeUpperBound(resolved, candidate);
    }
    const limit = Number(candidate.limit);
    if (!Number.isSafeInteger(limit) || limit <= 0) return resolved.size;

    if (candidate.startLine !== null && candidate.startLine !== undefined && Number.isFinite(Number(candidate.startLine))) {
      const start = Math.max(1, Math.floor(Number(candidate.startLine)));
      // Поддерживается только одиночный tail -n +N: вывод от N до EOF.
      return readBytesUpperBound(resolved, Number.MAX_SAFE_INTEGER, start, candidate.delimiter);
    }
    if (candidate.limitKind === 'tail-lines') {
      return tailBytesUpperBound(resolved, limit, candidate.delimiter);
    }
    if (candidate.limitKind === 'matches') {
      // grep -m N может выбрать N самых длинных строк из всего файла.
      return resolved.size;
    }
    if (candidate.limitKind !== 'lines') return resolved.size;
    // Только прямой head/read-подобный limited read начинается с первой строки.
    return readBytesUpperBound(resolved, limit, 1, candidate.delimiter);
  }

  // ---------- случай 1: Read файла данных ----------
  if (tool === 'read') {
    const p = data.file_path || data.filePath || data.path || '';
    retryCommand = JSON.stringify({ file_path: p, limit: data.limit, offset: data.offset });
    if (p) {
      const ext = extOf(p);
      const alt = ALTS[ext];
      if (isToolOutputLog(p)) {
        enforceWhy = 'toolOutputLog';
      } else if (!alt) {
        enforceWhy = 'extNotData:' + (ext || 'none');
      } else {
        const resolved = resolveFile({ value: p, singleOnly: false }, cwd, 'bash', cwd);
        if (resolved.error && resolved.error !== 'sizeUnknown') return conservativeDeny(resolved.error);
        if (resolved.error) {
          enforceWhy = 'sizeUnknown';
        } else if (BINARY.includes(ext)) {
          // enforceBinaryMinBytes: 0 означает «блокировать ВСЕГДА, включая пустые».
          // Положительный порог пропускает файлы размером <= порога.
          if (BIN_BYTES > 0 && resolved.size <= BIN_BYTES) enforceWhy = 'binarySmall(' + resolved.size + 'B)';
          else { blockedPath = resolved.path; altTool = alt; why = 'binary'; retryCandidates.push({ path: resolved.path }); }
        } else {
          const lim = Number(data.limit);
          const wholeish = !Number.isFinite(lim) || lim <= 0 || lim >= 200;
          if (!wholeish) {
            const estimated = readBytesUpperBound(resolved, lim, data.offset);
            if (estimated >= OUTPUT_BUDGET) { blockedPath = resolved.path; altTool = alt; why = 'readWhole'; retryCandidates.push({ path: resolved.path }); }
            else enforceWhy = 'partialRead';
          }
          else if (resolved.size < MIN_BYTES) enforceWhy = 'smallFile(' + resolved.size + 'B)';
          else { blockedPath = resolved.path; altTool = alt; why = 'readWhole'; retryCandidates.push({ path: resolved.path }); }
        }
      }
    } else {
      enforceWhy = 'noPath';
    }
  }

  // ---------- случай 2: Bash выводит файл данных целиком ----------
  if (tool === 'bash' || /shell|powershell|cmd|exec/.test(tool)) {
    const cmd = L.commandOf(tool, data);
    retryCommand = cmd;
    const shell = /powershell|pwsh/i.test(tool) ? 'powershell' : /cmd/i.test(tool) ? 'cmd' : 'bash';
    // Нормализуем Windows backslash в forward slash ПЕРЕД парсингом.
    // Иначе lexer съедает backslash как escape и ломает Windows-пути.
    // В кавычках backslash сохраняется, поэтому нормализуем только вне кавычек.
    const normalizedCmd = normalizeCommandPaths(cmd, shell);
    const analyzed = shellParser.analyze(
      normalizedCmd,
      cwd,
      shell,
      (token, context, shellName) => token.singleOnly ? token.value : expandVars(token.value, context, shellName, token, cwd),
      (target, context, shellName) => resolveDir(target, context, shellName, cwd)
    );
    if (analyzed.reason === 'parseError') return conservativeDeny('parseError');
    let unknown = false;
    let small = null;
    let aggregateBytes = 0;
    let limitedOutputBytes = 0;
    retryEligible = true;
    for (const candidate of analyzed.candidates) {
      const raw = candidate.target.value;
      if (candidate.dynamicPath) return conservativeDeny('dynamicPath');
      if (isToolOutputLog(raw)) continue;
      const resolved = resolveFile(candidate.target, candidate.cwd, shell, cwd);
      if (resolved.error && resolved.error !== 'sizeUnknown') return conservativeDeny(resolved.error);
      if (resolved.error) { unknown = true; retryEligible = false; continue; }
      retryCandidates.push({ path: resolved.path });
      if (candidate.mode === 'aggregate') {
        // wc/grep -c выводят строку на файл; при большом числе файлов даже
        // aggregate может превысить бюджет контекста.
        aggregateBytes += String(resolved.path).length + 128;
      }
      const ext = extOf(resolved.path);
      const threshold = BINARY.includes(ext) ? BIN_BYTES : MIN_BYTES;
      const tooSmall = BINARY.includes(ext)
        ? (BIN_BYTES > 0 && resolved.size <= threshold)
        : resolved.size < threshold;
      if (tooSmall) {
        small = resolved;
        continue;
      }
      if (candidate.mode !== 'whole') {
        limitedOutputBytes += outputBytesUpperBound(resolved, candidate);
        if (limitedOutputBytes < OUTPUT_BUDGET) {
          small = resolved;
          continue;
        }
      }
      small = null;
      if (!blockedPath) {
        blockedPath = resolved.path;
        altTool = ALTS[ext] || 'rg';
        why = ['cat', 'type', 'get-content', 'gc'].includes(candidate.source) ? 'catWhole' : 'dumpWhole';
      }
    }
    if (!blockedPath) {
      if (unknown) return conservativeDeny('sizeUnknown');
      if (aggregateBytes >= OUTPUT_BUDGET || limitedOutputBytes >= OUTPUT_BUDGET) {
        return conservativeDeny('aggregateOutput');
      }
      enforceWhy = small ? `smallFile(${small.size}B)` : (analyzed.reason || 'shellNoMatch');
    }
  }

  if (!blockedPath) return { blocked: false, enforceWhy, retryCommand, retryCandidates };
  const base = String(blockedPath).split(/[\\/]/).filter(Boolean).pop() || blockedPath;
  const shell = /powershell|pwsh/i.test(tool) ? 'powershell' : /cmd/i.test(tool) ? 'cmd' : 'bash';
  const refPath = String(blockedPath).replace(/\\/g, '/');
  const q = shell === 'cmd'
    ? '"' + refPath.replace(/"/g, '""') + '"'
    : "'" + refPath.replace(/'/g, shell === 'powershell' ? "''" : "'\\''") + "'";
  let command;
  if (altTool === 'pdftotext') command = 'pdftotext -layout ' + q + ' -';
  else if (altTool === 'sqlite3') command = 'sqlite3 ' + q + ' ".tables"';
  else if (altTool === 'pandoc') command = 'pandoc ' + q + ' -t markdown';
  else if (altTool === 'htmlq') command = 'htmlq "table tr" -a href < ' + q;
  else if (altTool === 'yq') command = 'yq ".field" ' + q;
  // Универсальная форма: .[:5] падает на объекте (Cannot index object with object),
  // поэтому массив режем напрямую, а объект — через to_entries.
  else if (altTool === 'jq') command = 'jq -c \'if type=="array" then .[:5] else to_entries[:5] | from_entries end\' ' + q;
  else command = 'rg -n "pattern" ' + q;
  const reason = why === 'binary'
    ? '[TE-ZCode] "' + base + '" — бинарный формат. Read вернёт мусор или пустоту. Используй: ' + command + '.'
    : '[TE-ZCode] "' + base + '" выводится целиком. Достань нужные данные через утилиту: ' + command + '.';
  return { blocked: true, blockedPath, altTool, why, enforceWhy, reason, retryCommand, retryCandidates, retryEligible };
}

function conservativeDeny(reason) {
  return {
    blocked: true,
    blockedPath: '',
    altTool: 'rg',
    why: 'conservative',
    enforceWhy: reason,
    reason: '[TE-ZCode] Команду не удалось безопасно проверить (' + reason + '). Уточни команду или прочитай нужный фрагмент через фильтрующую утилиту. Автоматический retry для этой проверки отключён.',
    retryCommand: '',
    retryCandidates: [],
    retryEligible: false
  };
}

function main() {
  const inp = L.readStdin();
  if (!inp || typeof inp !== 'object' || Array.isArray(inp)) L.safeExit();
  const cfg = L.loadConfig();
  if (cfg.invalidNumericConfig && cfg.enforceRequested) {
    emitConservativeDeny('invalidNumericConfig');
    return;
  }
  if (!cfg.enabled || cfg.enforce !== true) L.safeExit();
  L.ensureDirs();

  const rawTool = inp.tool_name ?? inp.toolName ?? '';
  if (typeof rawTool !== 'string') L.safeExit();
  const rawCwd = String(typeof inp.cwd === 'string' && inp.cwd ? inp.cwd : process.env.ZCODE_PROJECT_DIR || process.cwd());
  const cwd = msysPath(rawCwd, rawCwd);
  const sessionValue = typeof inp.session_id === 'string' && inp.session_id
    ? inp.session_id
    : typeof inp.sessionId === 'string' && inp.sessionId
      ? inp.sessionId
      : typeof process.env.ZCODE_SESSION_ID === 'string' ? process.env.ZCODE_SESSION_ID : '';
  const sid = sessionValue.trim();
  const input = inp.tool_input && typeof inp.tool_input === 'object' && !Array.isArray(inp.tool_input)
    ? inp.tool_input
    : (inp.toolInput && typeof inp.toolInput === 'object' && !Array.isArray(inp.toolInput) ? inp.toolInput : {});

  const result = evaluate({ ...inp, tool_input: input, toolInput: input }, cfg, cwd);
  if (!result.blocked) {
    const extra = {};
    if (result.enforceWhy === 'sizeUnknown') {
      const raw = input.command || input.cmd || input.script || input.commandLine || input.file_path || input.filePath || '';
      extra.commandLength = String(raw).length;
      extra.commandHash = crypto.createHash('sha256').update(String(raw)).digest('hex').slice(0, 16);
    }
    L.debugLog(cfg, 'enforce', { sid: sid || 'unknown', tool: rawTool.toLowerCase(), verdict: 'pass', why: result.enforceWhy, ...extra });
    L.safeExit();
  }

  const hasStableSid = !!sid && sid !== 'unknown';
  const retryEnabled = result.retryEligible !== false && hasStableSid;
  let currentRetryKey = '';
  let attempt = null;
  if (retryEnabled) {
    try {
      currentRetryKey = retryKey(rawTool.toLowerCase(), result.retryCommand, result.retryCandidates);
      fs.mkdirSync(L.paths().stateDir, { recursive: true, mode: 0o700 });
      attempt = nextRetryAttempt(retryStateFile(sid, cwd), currentRetryKey);
    } catch (e) { attempt = null; }
  }

  const retryText = retryEnabled && attempt !== null && attempt < 2
    ? ' Если файл действительно нужен целиком — повтори вызов, вторая и последующие попытки пройдут.'
    : '';

  if (attempt !== null && attempt >= 2) {
    L.debugLog(cfg, 'enforce', { sid, tool: rawTool.toLowerCase(), verdict: 'PASS-2nd', path: result.blockedPath, attempt });
    L.safeExit();
  }

  // Трассировка не должна отменять DENY. При пустом SID sessionTraceFile
  // отклоняет запись; без stable SID событийный trace пропускается.
  if (cfg.traceEnabled && hasStableSid) {
    try {
      L.appendJsonl(L.sessionTraceFile(cwd, sid), {
        ts: L.nowIso(), ev: 'enforce-deny', tool: rawTool,
        path: result.blockedPath, why: result.why, cwd
      });
    } catch (e) { /* ошибка журнала не меняет решение enforce */ }
  }
  L.debugLog(cfg, 'enforce', {
    sid: sid || 'unknown', tool: rawTool.toLowerCase(), verdict: 'DENY', path: result.blockedPath, why: result.why,
    state: hasStableSid ? (retryEnabled ? (attempt === null ? 'error' : 'ok') : 'disabled') : 'no-session-id'
  });

  const out = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: result.reason + retryText
    }
  };
  process.stdout.write(JSON.stringify(out) + '\n', () => { process.exitCode = 0; });
}

function emitConservativeDeny(reason) {
  const result = conservativeDeny(reason);
  const out = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: result.reason
    }
  };
  process.stdout.write(JSON.stringify(out) + '\n', () => { process.exitCode = 0; });
}

if (require.main === module) {
  try { main(); }
  catch (e) {
    try { L.debugLog(L.loadConfig(), 'enforce:ERROR', { err: e && e.message ? e.message : String(e) }); } catch (ignored) { /* игнорируем */ }
    // При включённом enforce внутренняя ошибка проверки не должна превращаться
    // в молчаливый PASS. Safe defaults по-прежнему завершаются до этой ветки.
    try {
      const cfg = L.loadConfig();
      if (cfg.enabled && cfg.enforce === true) { emitConservativeDeny('internalError'); return; }
    } catch (ignored) { /* повреждённый config остаётся fail-open по safe defaults */ }
    L.safeExit();
  }
}

module.exports = { main, evaluate, normalizeCommandPaths, isPretoolRetryStateName };
