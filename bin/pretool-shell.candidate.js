'use strict';
// Quote-aware разбор команд для PreToolUse. Только анализ строк, без выполнения.
const DATA_RE = /\.(?:jsonl|ndjson|json|ya?ml|html?|xml|csv|sqlite|db|docx|doc|odt|epub|pdf|log)$/i;
const MAX_SUBSTITUTIONS = 32;
// Только pass-through чтение/усечение сохраняет byte bound исходного файла.
// jq/awk/sed и другие преобразования его не сохраняют.
const READ_PASS_THROUGH = new Set(['cat', 'type', 'get-content', 'gc', 'head', 'tail', 'select-object']);
const REDIRECTS = new Set(['<', '>', '>>', '<<', '<<<', '<>', '<&', '>&', '&>', '&>>']);
const FD_REDIRECT_RE = /^\d+(?:>>?|>&)$/;
const SEPARATORS = new Set([';', ';;', '&', '&&', '||', '\n']);

function lexShell(input, shell = 'bash', heredocBody = false) {
  const items = [];
  const substitutions = [];
  const substitutionItems = [];
  const isBash = shell === 'bash';
  const isPowerShell = shell === 'powershell';
  let word = null;
  let quote = null;
  let error = '';
  let currentPipeline = 0;
  function ensure() {
    if (!word) word = { value: '', raw: '', singleOnly: true, started: false, parts: [] };
    word.started = true;
  }
  function add(ch, context, rawCh) {
    ensure();
    word.value += ch;
    word.raw += rawCh === undefined ? ch : rawCh;
    if (context !== 'single') word.singleOnly = false;
    const single = context === 'single';
    if (!word.parts.length || word.parts[word.parts.length - 1].single !== single) {
      word.parts.push({ text: '', single });
    }
    word.parts[word.parts.length - 1].text += ch;
  }
  function flush() {
    if (word && word.started) items.push({ type: 'word', value: word.value, raw: word.raw, singleOnly: word.singleOnly, parts: word.parts });
    word = null;
  }
  function op(value) {
    flush();
    items.push({ type: 'op', value });
    if (SEPARATORS.has(value)) currentPipeline++;
  }
  function balanced(start) {
    let depth = 1;
    let q = null;
    for (let j = start + 2; j < input.length; j++) {
      const ch = input[j];
      if (q) {
        if (ch === '\\') { j++; continue; }
        if (ch === q) q = null;
        continue;
      }
      if (ch === "'" || ch === '"') { q = ch; continue; }
      if (ch === '\\') { j++; continue; }
      if (ch === '`') {
        j++;
        while (j < input.length && input[j] !== '`') { if (input[j] === '\\') j++; j++; }
        continue;
      }
      if (ch === '$' && input[j + 1] === '(') { depth++; j++; continue; }
      if (ch === '(') { depth++; continue; }
      if (ch === ')') {
        depth--;
        if (depth === 0) return { content: input.slice(start + 2, j), end: j + 1, ok: true };
      }
    }
    return { content: input.slice(start + 2), end: input.length, ok: false };
  }
  function backtick(start) {
    let value = '';
    for (let j = start + 1; j < input.length; j++) {
      const ch = input[j];
      if (ch === '\\' && j + 1 < input.length) { value += input[j + 1]; j++; continue; }
      if (ch === '`') return { content: value, end: j + 1, ok: true };
      value += ch;
    }
    return { content: value, end: input.length, ok: false };
  }
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1] || '';
    if (heredocBody) {
      // В unquoted heredoc кавычки и обычные shell-операторы — литералы.
      // Анализируем только командные подстановки, которые shell действительно выполнит.
      if (ch === '\\' && ['\\', '$', '`', '\n'].includes(next)) { i++; continue; }
      if (ch === '$' && next === '(') {
        if (substitutions.length >= MAX_SUBSTITUTIONS) { error = 'tooManySubstitutions'; break; }
        const cap = balanced(i);
        const shorthand = cap.content.match(/^\s*<\s*([^\s]+)\s*$/);
        substitutions.push(shorthand ? 'cat ' + shorthand[1] : cap.content);
        if (!cap.ok) error = 'unclosed substitution';
        i = cap.end - 1;
        continue;
      }
      if (ch === '`') {
        if (substitutions.length >= MAX_SUBSTITUTIONS) { error = 'tooManySubstitutions'; break; }
        const cap = backtick(i);
        substitutions.push(cap.content);
        if (!cap.ok) error = 'unclosed substitution';
        i = cap.end - 1;
        continue;
      }
      continue;
    }
    if (quote === 'single') {
      if (ch === "'" && isPowerShell && next === "'") { add("'", 'single', "''"); i++; continue; }
      if (ch === "'") quote = null;
      else add(ch, 'single');
      continue;
    }
    if (quote === 'double') {
      if (ch === '"') { quote = null; continue; }
      // CMD не выполняет Bash $()/backticks и не использует backslash escaping.
      // В double quotes метасимволы остаются литералами; single quotes ниже
      // для CMD вообще не открывают quote mode.
      if (shell === 'cmd') { add(ch, 'double'); continue; }
      if (isPowerShell && ch === '`') {
        if (next) { add(next, 'double', '`' + next); i++; }
        else add(ch, 'double');
        continue;
      }
      if (ch === '\\' && ['"', '\\', '$', '`'].includes(next)) { add(next, 'double', '\\' + next); i++; continue; }
      if (ch === '$' && next === '(') {
        if (substitutions.length >= MAX_SUBSTITUTIONS) { error = 'tooManySubstitutions'; break; }
        const cap = balanced(i);
        add(input.slice(i, cap.end), 'double');
        substitutionItems.push({ position: items.length, index: substitutions.length, pipeline: currentPipeline });
        const shorthand = cap.content.match(/^\s*<\s*([^\s]+)\s*$/);
        substitutions.push(shorthand ? 'cat ' + shorthand[1] : cap.content);
        if (!cap.ok) error = 'unclosed substitution';
        i = cap.end - 1;
        continue;
      }
      if (isBash && ch === '`') {
        if (substitutions.length >= MAX_SUBSTITUTIONS) { error = 'tooManySubstitutions'; break; }
        const cap = backtick(i);
        add(input.slice(i, cap.end), 'double');
        substitutionItems.push({ position: items.length, index: substitutions.length, pipeline: currentPipeline });
        substitutions.push(cap.content);
        if (!cap.ok) error = 'unclosed substitution';
        i = cap.end - 1;
        continue;
      }
      add(ch, 'double');
      continue;
    }
    if (ch === '"' || (ch === "'" && (isBash || isPowerShell))) {
      ensure();
      word.raw += ch;
      quote = ch === "'" ? 'single' : 'double';
      if (ch === '"') word.singleOnly = false;
      continue;
    }
    if (ch === '\\') {
      if (isBash && next) { add(next, 'none', '\\' + next); i++; }
      else add(ch, 'none');
      continue;
    }
    if (ch === '$' && next === '(') {
      if (substitutions.length >= MAX_SUBSTITUTIONS) { error = 'tooManySubstitutions'; break; }
      const cap = balanced(i);
      add(input.slice(i, cap.end), 'none');
      substitutionItems.push({ position: items.length, index: substitutions.length, pipeline: currentPipeline });
      // Bash $(<file) — shorthand чтения файла, а не пустая командная подстановка.
      const shorthand = cap.content.match(/^\s*<\s*([^\s]+)\s*$/);
      substitutions.push(shorthand ? 'cat ' + shorthand[1] : cap.content);
      if (!cap.ok) error = 'unclosed substitution';
      i = cap.end - 1;
      continue;
    }
    if (isBash && ch === '`') {
      if (substitutions.length >= MAX_SUBSTITUTIONS) { error = 'tooManySubstitutions'; break; }
      const cap = backtick(i);
      add(input.slice(i, cap.end), 'none');
      substitutionItems.push({ position: items.length, index: substitutions.length, pipeline: currentPipeline });
      substitutions.push(cap.content);
      if (!cap.ok) error = 'unclosed substitution';
      i = cap.end - 1;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      if (ch === '\n') op('\n');
      continue;
    }
    if (isBash && ch === '#' && (!word || !word.started)) {
      while (i + 1 < input.length && input[i + 1] !== '\n') i++;
      continue;
    }
    if (ch === '>' && word && /^\d+$/.test(word.raw)) {
      const fd = word.raw;
      word = null;
      if (next === '&') { op(fd + '>&'); i++; }
      else if (next === '>') { op(fd + '>>'); i++; }
      else op(fd + '>');
      continue;
    }
    if (ch === '>' && next === '>') { op('>>'); i++; continue; }
    if (ch === '>' && next === '&') { op('>&'); i++; continue; }
    if (ch === '<' && next === '<') {
      if (input[i + 2] === '<') { op('<<<'); i += 2; }
      else { op('<<'); i++; }
      continue;
    }
    if (ch === '<' && next === '&') { op('<&'); i++; continue; }
    if (ch === '<' && next === '>') { op('<>'); i++; continue; }
    if (ch === '<' && next === '=' && word && /^(?:NR|NF|END|BEGIN)$/i.test(word.value)) { add('<=', 'none'); i++; continue; }
    if (ch === '>' && next === '=' && word && /^(?:NR|NF|END|BEGIN)$/i.test(word.value)) { add('>=', 'none'); i++; continue; }
    if (ch === '>' || ch === '<') { op(ch); continue; }
    if (ch === '|' && next === '|') { op('||'); i++; continue; }
    if (ch === '|' && next === '&') { op('|&'); i++; continue; }
    if (ch === '|') { op('|'); continue; }
    if (ch === '&' && next === '&') { op('&&'); i++; continue; }
    if (ch === '&' && next === '>') {
      if (input[i + 2] === '>') { op('&>>'); i += 2; }
      else { op('&>'); i++; }
      continue;
    }
    if (ch === '&') { op('&'); continue; }
    if (ch === ';' && next === ';') { op(';;'); i++; continue; }
    if (ch === ';' || ch === '(' || ch === ')' || ch === '{' || ch === '}') { op(ch); continue; }
    add(ch, 'none');
  }
  if (quote) error = 'unclosed quote';
  flush();
  return { items, substitutions, substitutionItems, error };
}

function quotedEnd(input, start, shell) {
  const quote = input[start];
  const powerShell = shell === 'powershell';
  for (let i = start + 1; i < input.length; i++) {
    const ch = input[i];
    if (quote === "'" && powerShell && ch === "'" && input[i + 1] === "'") { i++; continue; }
    if (ch === quote) return i + 1;
    if (ch === '\\' && quote === '"' && ['"', '\\', '$', '`', '\n'].includes(input[i + 1])) i++;
  }
  return input.length;
}

function substitutionEnd(input, start) {
  // Пропускаем вложенную подстановку целиком: её heredoc разберёт рекурсивный analyze.
  if (input[start] === '`') {
    for (let i = start + 1; i < input.length; i++) {
      if (input[i] === '\\') { i++; continue; }
      if (input[i] === '`') return i + 1;
    }
    return input.length;
  }
  let depth = 1;
  for (let i = start + 2; i < input.length; i++) {
    const ch = input[i];
    if (ch === "'" || ch === '"') { i = quotedEnd(input, i, 'bash') - 1; continue; }
    if (ch === '`') { i = substitutionEnd(input, i) - 1; continue; }
    if (ch === '\\') { i++; continue; }
    if (ch === '$' && input[i + 1] === '(') { depth++; i++; continue; }
    if (ch === '(') { depth++; continue; }
    if (ch === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return input.length;
}

function heredocDelimiter(input, start) {
  let i = start;
  while (input[i] === ' ' || input[i] === '\t') i++;
  let value = '';
  let quoted = false;
  let started = false;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch) || /[;|&<>()]/.test(ch)) break;
    started = true;
    if (ch === "'" || ch === '"') {
      quoted = true;
      const end = quotedEnd(input, i, 'bash');
      const raw = input.slice(i + 1, Math.max(i + 1, end - 1));
      value += raw.replace(/\\(["\\$`\n])/g, '$1');
      i = end;
      continue;
    }
    if (ch === '\\' && i + 1 < input.length && input[i + 1] !== '\n') {
      quoted = true;
      value += input[i + 1];
      i += 2;
      continue;
    }
    value += ch;
    i++;
  }
  return started ? { value, quoted, end: i } : null;
}

function scanHeredocLine(input, start, shell) {
  let text = '';
  let i = start;
  let wordStarted = false;
  const declarations = [];
  while (i < input.length) {
    const ch = input[i];
    const next = input[i + 1] || '';
    if (ch === '\n') break;
    if (ch === '\r' && next === '\n') break;
    if (ch === "'" || ch === '"') {
      const end = quotedEnd(input, i, shell);
      text += input.slice(i, end);
      i = end;
      wordStarted = true;
      continue;
    }
    if (ch === '`') {
      const end = substitutionEnd(input, i);
      text += input.slice(i, end);
      i = end;
      wordStarted = true;
      continue;
    }
    if (ch === '$' && next === '(') {
      const end = substitutionEnd(input, i);
      text += input.slice(i, end);
      i = end;
      wordStarted = true;
      continue;
    }
    if (ch === '\\') {
      text += ch;
      if (next) { text += next; i += 2; } else i++;
      wordStarted = true;
      continue;
    }
    if (ch === '#' && !wordStarted) {
      const end = input.indexOf('\n', i);
      const stop = end === -1 ? input.length : end;
      text += input.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '<' && next === '<' && input[i + 2] === '<') {
      // Here-string остаётся в команде: lexShell сам найдёт её подстановки.
      text += '<<<';
      i += 3;
      wordStarted = false;
      continue;
    }
    if (ch === '<' && next === '<') {
      const stripTabs = input[i + 2] === '-';
      const delimiter = heredocDelimiter(input, i + (stripTabs ? 3 : 2));
      if (delimiter) {
        // FD prefix — часть redirect, а не аргумент команды.
        const fd = text.match(/(^|[\s;|&()])(\d+)$/);
        if (fd) text = text.slice(0, fd.index) + fd[1];
        declarations.push({ marker: delimiter.value, quoted: delimiter.quoted, stripTabs });
        i = delimiter.end;
        wordStarted = false;
        continue;
      }
    }
    text += ch;
    i++;
    if (/\s/.test(ch) || /[;|&<>()]/.test(ch)) wordStarted = false;
    else wordStarted = true;
  }
  return { text, end: i, declarations };
}

function stripHeredocs(cmd, shell = 'bash') {
  const input = String(cmd || '');
  let command = '';
  let position = 0;
  const bodies = [];
  let unclosed = false;
  while (position < input.length) {
    const scanned = scanHeredocLine(input, position, shell);
    command += scanned.text;
    position = scanned.end;
    if (input[position] === '\r' && input[position + 1] === '\n') {
      command += '\r\n';
      position += 2;
    } else if (input[position] === '\n') {
      command += '\n';
      position++;
    }
    for (const declaration of scanned.declarations) {
      const body = [];
      let closed = false;
      while (position < input.length) {
        const newline = input.indexOf('\n', position);
        const end = newline === -1 ? input.length : newline;
        let line = input.slice(position, end);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        const comparable = declaration.stripTabs ? line.replace(/^\t+/, '') : line;
        position = newline === -1 ? input.length : newline + 1;
        if (comparable === declaration.marker) { closed = true; break; }
        body.push(line);
      }
      if (!declaration.quoted && body.length) bodies.push(body.join('\n'));
      if (!closed) { unclosed = true; break; }
    }
    if (unclosed) break;
  }
  return { command, bodies, unclosed };
}

function parseItems(items, substitutionItems = []) {
  const pipelines = [];
  const substitutionsByPipeline = new Map();
  let commands = [];
  let current = { words: [], redirects: [] };
  let pendingRedirect = null;
  function endCommand() {
    if (current.words.length || current.redirects.length) commands.push(current);
    current = { words: [], redirects: [] };
    pendingRedirect = null;
  }
  function endPipeline(separator) {
    endCommand();
    if (commands.length) pipelines.push({ commands, separator });
    commands = [];
  }
  for (const item of items) {
    if (item.type === 'word') {
      if (pendingRedirect) {
        current.redirects.push({ op: pendingRedirect, token: item });
        pendingRedirect = null;
      } else current.words.push(item);
      continue;
    }
    const value = item.value;
    if (REDIRECTS.has(value) || FD_REDIRECT_RE.test(value)) { pendingRedirect = value; continue; }
    if (value === '|' || value === '|&') { endCommand(); continue; }
    if (SEPARATORS.has(value)) { endPipeline(value); continue; }
    if (value === '(' || value === ')' || value === '{' || value === '}') { endPipeline(';'); continue; }
  }
  endPipeline('end');
  for (const entry of substitutionItems) {
    const index = Number.isInteger(entry.pipeline) ? entry.pipeline : 0;
    if (!substitutionsByPipeline.has(index)) substitutionsByPipeline.set(index, []);
    substitutionsByPipeline.get(index).push(entry);
  }
  return { pipelines, substitutionsByPipeline };
}

function positional(args, arities = {}) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const value = args[i].value;
    if (value === '--') { out.push(...args.slice(i + 1)); break; }
    if (value.startsWith('-') && value !== '-') {
      const lower = value.toLowerCase();
      const key = lower.split('=')[0];
      const short = lower.slice(0, 2);
      if (value.includes('=')) continue;
      if (arities[key]) { i += arities[key]; continue; }
      if (arities[short]) {
        if (value.length === 2) i += arities[short];
        continue;
      }
      continue;
    }
    out.push(args[i]);
  }
  return out;
}
function hasFlag(args, names) {
  const set = new Set(names.map(x => x.toLowerCase()));
  return args.some(a => set.has(a.value.toLowerCase()));
}
function dataTokens(tokens, expand) {
  if (!expand) return tokens;
  return tokens.filter(a => {
    const raw = a.raw || a.value || '';
    // Substitution может вернуть data path. Не отбрасываем его до add(),
    // иначе grep/jq/sed/awk/head получат shellNoMatch вместо conservative DENY.
    if (!a.singleOnly && (raw.includes('$(') || raw.includes('`'))) return true;
    return DATA_RE.test(expand(a));
  });
}

function parseJq(args, expand) {
  const arities = { '--arg': 2, '--argjson': 2, '--slurpfile': 2, '--rawfile': 2, '-f': 1, '--from-file': 1, '-l': 1 };
  const filterFile = hasFlag(args, ['-f', '--from-file']);
  const nullInput = hasFlag(args, ['-n', '--null-input']);
  const auxiliary = [];
  for (let i = 0; i < args.length; i++) {
    const lower = args[i].value.toLowerCase();
    if (['--slurpfile', '--rawfile'].includes(lower) && args[i + 2]) {
      auxiliary.push(args[i + 2]);
      i += 2;
    } else if (['--arg', '--argjson'].includes(lower) && args[i + 2]) {
      // Имя переменной и её value НЕ являются input-файлами.
      i += 2;
    }
  }
  const pos = positional(args, arities);
  if (filterFile) return { files: dataTokens(pos.concat(auxiliary), expand), mode: 'whole', scriptFile: true };
  let filter = '';
  let files = pos;
  if (!filterFile && pos.length) { filter = pos[0].value; files = pos.slice(1); }
  const clean = filter.replace(/["']/g, '').trim();
  const whole = clean === '' || clean === '.' || clean === '.[]';
  const auxiliaryWhole = auxiliary.some(a => DATA_RE.test(a.value)) &&
    (!filter || /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(clean) || whole);
  return {
    files: dataTokens(files.concat(auxiliary), expand),
    mode: auxiliaryWhole ? 'whole' : nullInput && !auxiliary.length ? 'none' : whole ? 'whole' : 'filtered'
  };
}
function parseSqlite(args, expand) {
  // Поддерживаем только простой invocation: sqlite3 [safe options] DB STATEMENT.
  // Неизвестные options и составные statements не должны молча менять классификацию.
  const pos = [];
  let error = '';
  const valueOptions = new Set(['-separator', '-newline', '-nullvalue', '-cmd', '-init', '-header', '-csv', '-column', '-line', '-list', '-html', '-json', '-quote', '-tcl', '-json']);
  const flagOptions = new Set(['-batch', '-bail', '-echo', '-interactive', '-readonly', '-unsafe-testing', '-version']);
  for (let i = 0; i < args.length; i++) {
    const value = args[i].value;
    const lower = value.toLowerCase();
    if (value === '--') { pos.push(...args.slice(i + 1)); break; }
    if (value.startsWith('-') && value !== '-') {
      const key = lower.split('=')[0];
      if (flagOptions.has(key)) continue;
      if (valueOptions.has(key)) {
        // Output/format options не доказывают маленький вывод; консервативно отклоняем.
        error = 'parseError';
        break;
      }
      error = 'parseError';
      break;
    }
    pos.push(args[i]);
  }
  if (error) return { files: [], mode: 'whole', error };
  const db = pos[0];
  const statements = pos.slice(1).map(a => a.value).join(' ').trim();
  // Несколько SQL statements разделяются semicolon; trailing semicolon одиночный допустим.
  const normalized = statements.replace(/;\s*$/, '');
  if (!normalized || normalized.includes(';')) return { files: db ? [db] : [], mode: 'whole', error: 'parseError' };
  const rest = normalized;
  let mode = 'filtered';
  if (/\.(?:dump|schema|fullschema)\b/i.test(rest)) mode = 'whole';
  else if (/^select\s+count\s*\(\s*\*\s*\)\s+from\s+[a-zA-Z_][a-zA-Z0-9_]*\s*$/i.test(rest)) mode = 'aggregate';
  else if (/^select\s+\*/i.test(rest)) mode = 'whole';
  else if (/^\.(?:tables|indexes|table)\b/i.test(rest)) mode = 'filtered';
  return { files: db ? [db] : [], mode, error };
}
function parseAwk(args, expand) {
  const scriptFile = hasFlag(args, ['-f', '--file']);
  const scriptTokens = [];
  const dataArgs = [];
  for (let i = 0; i < args.length; i++) {
    const lower = args[i].value.toLowerCase();
    if (['-f', '--file'].includes(lower) && args[i + 1]) {
      scriptTokens.push(args[i + 1]);
      i++;
      continue;
    }
    if (['-v', '-F', '--assign'].includes(lower) && args[i + 1]) { i++; continue; }
    if (args[i].value.startsWith('-') && args[i].value !== '-') continue;
    dataArgs.push(args[i]);
  }
  const pos = dataArgs;
  const program = scriptFile ? '' : (pos.length ? pos.shift().value : '');
  const compact = program.replace(/\s+/g, '');
  const whole = scriptFile || program.trim() === '1' || ['{print}', '{print;}', '{print$0}', '{print$0;}'].includes(compact);
  const range = compact.match(/^NR<=(\d+)$/i);
  const limit = range ? Number(range[1]) : null;
  // Произвольный awk program может вывести giant field/строку даже при NR==2.
  // Только точный NR<=N получает доказанный line limit; остальное filtered без limit.
  return { files: dataTokens(pos, expand), mode: whole ? 'whole' : 'filtered', limit, limitKind: limit !== null ? 'lines' : null };
}
function parseSed(args, expand) {
  const scripts = [];
  const files = [];
  let quiet = false;
  let inplace = false;
  let scriptFile = false;
  let takeScript = true;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const v = token.value;
    const lower = v.toLowerCase();
    if (lower === '-n' || lower === '--quiet' || lower === '--silent') { quiet = true; continue; }
    if (lower === '-i' || lower.startsWith('--in-place')) { inplace = true; continue; }
    if (lower === '-e' || lower === '--expression') { if (args[i + 1]) { scripts.push(args[++i].value); takeScript = false; } else return { files: [], mode: 'whole', error: 'parseError' }; continue; }
    if (lower.startsWith('-e') && lower.length > 2) { scripts.push(v.slice(2)); takeScript = false; continue; }
    if (lower.startsWith('--expression=')) { scripts.push(v.slice(v.indexOf('=') + 1)); takeScript = false; continue; }
    if (lower === '-f' || lower === '--file') { scriptFile = true; takeScript = false; i++; continue; }
    if (lower.startsWith('--file=')) { scriptFile = true; takeScript = false; continue; }
    if (v.startsWith('-') && v !== '-') continue;
    if (takeScript) { scripts.push(v); takeScript = false; }
    else files.push(token);
  }
  if (inplace) return { files: [], mode: 'none' };
  const clean = scripts.join(';').trim();
  // Без -n sed печатает КАЖДУЮ входную строку независимо от p/s/d команд.
  // Поэтому любой непустой script без quiet на большом файле — whole.
  let mode = quiet ? 'filtered' : 'whole';
  if (scriptFile && !quiet) mode = 'whole';
  let limit = null;
  let limitKind = null;
  if (quiet) {
    const range = clean.match(/^(\d+)(?:,(\$|\d+))?p$/);
    if (range) {
      limit = range[2] === '$' ? null : Number(range[2] || range[1]);
      limitKind = 'lines';
    }
    if (clean === '$p') { limit = 1; limitKind = 'tail-lines'; }
  }
  return { files: dataTokens(files, expand), mode, limit, limitKind, error: '' };
}
function parseGrep(args, expand) {
  const pos = [];
  let pattern = '';
  let havePattern = false;
  let aggregate = false;
  let limited = false;
  let maxCountInline = null;
  let error = '';
  const patternFiles = [];
  // Короткие опции case-sensitive: -c count, -C context. Не приводим их к lower.
  // Context/output-transforming опции не доказывают маленький вывод и отклоняются.
  const valueOptions = new Set(['-e', '--regexp', '-g', '--glob', '-t', '--type', '--iglob', '--ignore-file', '--path-separator', '--colors', '--color']);
  const flagOptions = new Set(['-q', '--quiet', '-s', '--no-messages', '-h', '--no-filename', '-H', '--with-filename', '-o', '--only-matching', '-v', '--invert-match', '-w', '--word-regexp', '-x', '--line-regexp', '-F', '--fixed-strings', '-P', '--perl-regexp', '-i', '--ignore-case', '-z', '--null-data']);
  const aggregateOptions = new Set(['-c', '--count', '-l', '--files-with-matches', '-L', '--files-without-match']);
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const v = token.value;
    const lower = v.toLowerCase();
    if (v === '--') { pos.push(...args.slice(i + 1)); break; }
    if (v === '-e' || lower === '--regexp') { if (args[i + 1]) { pattern = args[++i].value; havePattern = true; } else error = 'parseError'; continue; }
    if (v === '-f' || lower === '--file' || lower.startsWith('--file=')) {
      const fileToken = lower.startsWith('--file=') ? { ...token, value: v.slice(v.indexOf('=') + 1) } : args[i + 1];
      if (!lower.startsWith('--file=')) i++;
      if (!fileToken || !fileToken.value) { error = 'parseError'; continue; }
      patternFiles.push(fileToken);
      havePattern = true;
      continue;
    }
    if (v === '-m' || lower === '--max-count' || lower.startsWith('--max-count=')) {
      limited = true;
      if (lower.startsWith('--max-count=')) maxCountInline = lower.slice(lower.indexOf('=') + 1);
      else if (args[i + 1]) maxCountInline = args[++i].value;
      else error = 'parseError';
      continue;
    }
    if (aggregateOptions.has(v) || [...aggregateOptions].some(option => option.startsWith('--') && lower === option)) { aggregate = true; continue; }
    if (flagOptions.has(v) || [...flagOptions].some(option => option.startsWith('--') && lower === option)) continue;
    if (valueOptions.has(v) || [...valueOptions].some(option => option.startsWith('--') && lower === option)) {
      // Context и прочие value options могут увеличить/изменить вывод.
      // Не игнорируем их: консервативный parseError вместо ложного PASS.
      error = 'parseError';
      continue;
    }
    if (v.startsWith('-') && v !== '-') { error = 'parseError'; continue; }
    if (!havePattern) { pattern = v; havePattern = true; }
    else pos.push(token);
  }
  const matchAll = patternFiles.length === 0 && (!havePattern || pattern === '' || pattern === '.' || pattern === '.*' || pattern === '^');
  let maxCount = null;
  if (limited) {
    if (typeof maxCountInline !== 'string' || !/^\d+$/.test(maxCountInline)) error = 'parseError';
    else {
      maxCount = Number(maxCountInline);
      if (!Number.isSafeInteger(maxCount) || maxCount < 0) error = 'parseError';
    }
  }
  if (error) return { files: [], mode: 'whole', limit: null, limitKind: null, error };
  // Data files фильтруются по DATA_RE. Pattern file — auxiliary filtered input
  // и проверяется отдельно независимо от своего расширения.
  const files = dataTokens(pos, expand);
  const auxiliaryFiles = patternFiles.map(token => ({ token, mode: 'filtered' }));
  return { files, auxiliaryFiles, mode: aggregate ? 'aggregate' : limited ? 'limited' : matchAll ? 'whole' : 'filtered', limit: maxCount, limitKind: maxCount !== null ? 'matches' : null, error };
}
function parseHeadTail(args, tail, expand) {
  const pos = [];
  let limit = 10;
  let whole = false;
  let startLine = null;
  let negative = false;
  let unit = 'lines';
  let delimiter = 10;
  let error = '';
  let numericOptions = 0;
  const numeric = raw => {
    // Не используем parseInt: `1M` не должно молча превращаться в 1.
    // Поддерживаем только целые decimal-значения без suffixes.
    if (!/^[+-]?\d+$/.test(raw)) { error = 'parseError'; return null; }
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) { error = 'parseError'; return null; }
    return value;
  };
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const v = token.value;
    const lower = v.toLowerCase();
    if (lower === '-z' || lower === '--zero-terminated') { delimiter = 0; continue; }
    let raw = '';
    let nextUnit = unit;
    if (lower === '-n' || lower === '--lines' || lower === '-c' || lower === '--bytes') {
      nextUnit = lower === '-c' || lower === '--bytes' ? 'bytes' : 'lines';
      raw = args[i + 1] ? args[++i].value : '';
    } else if (lower.startsWith('--lines=') || lower.startsWith('--bytes=')) {
      nextUnit = lower.startsWith('--bytes=') ? 'bytes' : 'lines';
      raw = v.slice(v.indexOf('=') + 1);
    } else {
      const short = v.match(/^-([nc])?(.+)$/i);
      if (short && (short[1] || /^[+-]?\d/.test(short[2]))) {
        if (short[1]) nextUnit = short[1].toLowerCase() === 'c' ? 'bytes' : 'lines';
        raw = short[2];
      } else if (v.startsWith('-') && v !== '-') continue;
      else { pos.push(token); continue; }
    }
    unit = nextUnit;
    numericOptions++;
    if (numericOptions > 1) { error = 'parseError'; break; }
    if (tail && raw.startsWith('+')) {
      const parsed = numeric(raw.slice(1));
      if (parsed === null) break;
      // Одиночный +N поддерживается точно. Составные повторные -n имеют
      // utility-specific sticky semantics и выше отклоняются как parseError.
      startLine = parsed;
      limit = null;
    } else {
      const parsed = numeric(raw);
      if (parsed === null) break;
      if (parsed < 0) { negative = true; limit = parsed; }
      else limit = parsed;
    }
  }
  if (error) return { files: [], mode: 'whole', limit: null, startLine: null, negative: false, limitKind: null, unit, error };
  if (tail && startLine !== null && limit === null) limit = Number.MAX_SAFE_INTEGER;
  if (tail && startLine === null && limit === null) limit = 10;
  if (negative) whole = true;
  if (!tail && unit === 'lines' && limit >= 10000) whole = true;
  const limitKind = unit === 'bytes' ? (tail ? 'tail-bytes' : 'bytes') : (tail ? 'tail-lines' : 'lines');
  return { files: dataTokens(pos, expand), mode: whole ? 'whole' : 'limited', limit, startLine, negative, limitKind, unit, delimiter, error };
}
function stripCodeComments(code) {
  return String(code || '').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}
function interpreterReads(name, args, expand) {
  const lower = name.toLowerCase();
  let code = '';
  let codeIndex = -1;
  for (let i = 0; i < args.length; i++) {
    const v = args[i].value.toLowerCase();
    if ((lower === 'node' && (v === '-e' || v === '--eval')) ||
        (['python', 'python3', 'py'].includes(lower) && v === '-c') ||
        (['perl', 'ruby'].includes(lower) && v === '-e')) { codeIndex = i + 1; break; }
  }
  if (codeIndex >= 0 && args[codeIndex]) code = expand(args[codeIndex]);
  const clean = stripCodeComments(code);
  const reads = [];
  const add = (raw, mode) => reads.push({ token: { value: raw, singleOnly: false }, mode });
  if (lower === 'node') {
    const m = clean.match(/readFileSync\s*\(\s*['"]([^'"]+)['"]/i);
    if (m) add(m[1], /\.(?:slice|substring)\s*\(/i.test(clean) ? 'filtered' : 'whole');
  } else if (['python', 'python3', 'py'].includes(lower)) {
    let m = clean.match(/(?:io\.)?open\s*\(\s*['"]([^'"]+)['"][^)]*\)\s*\.read\s*\(\s*\)/i);
    if (m) add(m[1], 'whole');
    m = clean.match(/Path\s*\(\s*['"]([^'"]+)['"]\s*\)\s*\.read_text\s*\(\s*\)/i);
    if (m) add(m[1], 'whole');
    m = clean.match(/(?:io\.)?open\s*\(\s*['"]([^'"]+)['"][^)]*\)\s*\.read\s*\(\s*\d+\s*\)/i);
    if (m) add(m[1], 'filtered');
  } else if (lower === 'ruby') {
    let m = clean.match(/File\.(?:read|readlines)\s*\(\s*['"]([^'"]+)['"]/i);
    if (m) add(m[1], 'whole');
    m = clean.match(/File\.open\s*\(\s*['"]([^'"]+)['"][^)]*\)\s*\.read\s*\(\s*\)/i);
    if (m) add(m[1], 'whole');
    m = clean.match(/IO\.read\s*\(\s*['"]([^'"]+)['"]/i);
    if (m) add(m[1], 'whole');
  } else if (lower === 'perl') {
    const compact = args.map(a => a.value).join(' ').replace(/\s+/g, ' ');
    if (/(?:^|\s)-pe?\s+1(?:\s|$)/i.test(compact) || /(?:^|\s)-p\s+-e\s+1(?:\s|$)/i.test(compact)) {
      for (const a of positional(args)) if (DATA_RE.test(a.value)) reads.push({ token: a, mode: 'whole' });
    }
  }
  return reads;
}

function analyzeSimple(command, cwd, shell, expand) {
  const words = command.words;
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index].value)) index++;
  if (words[index] && ['command', 'builtin', 'sudo'].includes(words[index].value.toLowerCase())) index++;
  const rawName = words[index] ? expand(words[index], cwd, shell) : '';
  let name = rawName.split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();
  let args = words.slice(index + 1);
  const redirects = command.redirects;
  const outputRedirect = redirects.some(r => {
    const fdMatch = r.op.match(/^(\d+)(?:>>?|>&)$/);
    // Только fd 0/1 уводят stdout из контекста. fd 2 (stderr) — НЕ outputRedirect:
    // `cat file 2>/dev/null` всё равно выводит файл в stdout.
    if (fdMatch && fdMatch[1] !== '1') return false;
    if (!['>', '>>', '>&', '&>', '&>>'].includes(r.op) && !fdMatch) return false;
    const value = expand(r.token, cwd, shell).toLowerCase();
    if ((r.op === '>&' || fdMatch?.[0].endsWith('>&')) && /^[012]$/.test(value)) return false;
    return !['-', '/dev/stdout', '/dev/stderr', '&1', '&2', '1', '2'].includes(value);
  });
  const inputTargets = redirects.filter(r => r.op === '<' || r.op === '<>').map(r => r.token)
    .filter(t => !['0', '1', '2'].includes(t.value));
  let reads = [];
  let auxiliaryReads = [];
  let transform = 'unknown';
  let cdTarget = null;
  let parsedLimit = null;
  let parsedLimitKind = null;
  let parsedStartLine = null;
  let parsedNegative = false;
  const add = (tokens, mode, metadata = {}) => {
    for (const token of tokens) {
      const value = expand(token);
      if (DATA_RE.test(value)) {
        reads.push({ token: { ...token, value }, mode, ...metadata });
      } else if (!token.singleOnly && /(?:^|[^\\])\$\(|`/.test(token.raw || token.value || '') &&
          !(mode === 'aggregate' && (token.raw || '').startsWith('"'))) {
        // Substitution в позиции data-файла может вернуть путь независимо от кавычек.
        // Quoted aggregate остаётся одним аргументом с bounded output; его nested source
        // проверяется отдельно. Для whole/filtered/limited внешний аргумент получает DENY.
        reads.push({ token: { ...token, value }, mode: 'whole', dynamicPath: true, ...metadata });
      }
    }
  };

  if (['cat', 'type', 'get-content', 'gc'].includes(name)) {
    // GNU cat options (-A/-T/-E/-n/-s/-v и long forms) меняют байты вывода.
    // PowerShell Get-Content options разбираются ниже отдельно.
    if (name === 'cat' && args.some(arg => arg.value.startsWith('-') && arg.value !== '-')) {
      return { name, reads: [], transform: 'unknown', outputRedirect: false, cdTarget: null, parseError: true, limit: null, limitKind: null, startLine: null, negative: false };
    }
    const powerShellRead = ['get-content', 'gc'].includes(name);
    const limited = powerShellRead && hasFlag(args, ['-totalcount', '-head', '-tail', '-first', '-last']);
    const mode = limited ? 'limited' : 'whole';
    let limit = null;
    let limitKind = null;
    let parseError = false;
    if (limited) {
      for (let i = 0; i < args.length; i++) {
        const lower = args[i].value.toLowerCase();
        const matched = lower.match(/^-(totalcount|head|tail|first|last)(?::(.*))?$/i);
        if (!matched) continue;
        const direction = ['tail', 'last'].includes(matched[1]) ? 'tail-lines' : 'lines';
        const raw = matched[2] !== undefined ? matched[2] : args[i + 1] && args[i + 1].value;
        if (matched[2] === undefined) i++;
        // PowerShell принимает собственные numeric forms (1MB, 1.5). Не угадываем
        // их семантику: только непустой safe integer поддерживается точно.
        if (typeof raw !== 'string' || !/^\d+$/.test(raw)) { parseError = true; break; }
        const parsed = Number(raw);
        if (!Number.isSafeInteger(parsed) || parsed < 0) { parseError = true; break; }
        limit = parsed;
        limitKind = direction;
        break;
      }
    }
    if (parseError) return { name, reads: [], transform: 'unknown', outputRedirect: false, cdTarget: null, parseError: true, limit: null, limitKind: null, startLine: null, negative: false };
    add(positional(args, { '-encoding': 1, '-totalcount': 1, '-head': 1, '-tail': 1, '-first': 1, '-last': 1, '-readcount': 1 }), mode, { limit, limitKind });
    transform = mode;
  } else if (name === 'jq' || name === 'yq') {
    const parsed = parseJq(args, expand); add(parsed.files, parsed.mode); transform = parsed.mode;
  } else if (name === 'sqlite3') {
    const parsed = parseSqlite(args, expand);
    if (parsed.error) return { name, reads: [], transform: 'unknown', outputRedirect: false, cdTarget: null, parseError: true, limit: null, limitKind: null, startLine: null, negative: false };
    add(parsed.files, parsed.mode); transform = parsed.mode;
  } else if (name === 'awk') {
    const parsed = parseAwk(args, expand); add(parsed.files, parsed.mode, { limit: parsed.limit, limitKind: parsed.limitKind }); transform = parsed.mode;
  } else if (name === 'sed') {
    const parsed = parseSed(args, expand);
    if (parsed.error) return { name, reads: [], transform: 'unknown', outputRedirect: false, cdTarget: null, parseError: true, limit: null, limitKind: null, startLine: null, negative: false };
    add(parsed.files, parsed.mode, { limit: parsed.limit, limitKind: parsed.limitKind }); transform = parsed.mode;
  } else if (['grep', 'rg', 'ag', 'findstr'].includes(name)) {
    const parsed = parseGrep(args, expand);
    if (parsed.error) return { name, reads: [], transform: 'unknown', outputRedirect: false, cdTarget: null, parseError: true, limit: null, limitKind: null, startLine: null, negative: false };
    parsedLimit = parsed.limit;
    parsedLimitKind = parsed.limitKind;
    add(parsed.files, parsed.mode, { limit: parsed.limit, limitKind: 'matches' });
    if (parsed.auxiliaryFiles) {
      for (const auxiliary of parsed.auxiliaryFiles) {
        const value = expand(auxiliary.token);
        auxiliaryReads.push({ token: { ...auxiliary.token, value }, mode: auxiliary.mode });
      }
    }
    transform = parsed.mode;
  } else if (name === 'head' || name === 'tail') {
    const parsed = parseHeadTail(args, name === 'tail', expand);
    if (parsed.error) return { name, reads: [], transform: 'unknown', outputRedirect: false, cdTarget: null, parseError: true, limit: null, limitKind: null, startLine: null, negative: false };
    parsedLimit = parsed.limit;
    parsedLimitKind = parsed.limitKind;
    parsedStartLine = parsed.startLine;
    parsedNegative = parsed.negative;
    add(parsed.files, parsed.mode, { limit: parsed.limit, limitKind: parsed.limitKind, delimiter: parsed.delimiter });
    transform = parsed.mode;
  } else if (name === 'wc' || name === 'measure-object') {
    add(positional(args), 'aggregate'); transform = 'aggregate';
  } else if (name === 'select-object') {
    const limited = hasFlag(args, ['-first', '-last']);
    const skip = hasFlag(args, ['-skip']);
    let limit = null;
    let limitKind = null;
    let parseError = false;
    for (let i = 0; i < args.length; i++) {
      const lower = args[i].value.toLowerCase();
      if (['-first', '-last', '-skip'].includes(lower)) {
        const raw = args[i + 1] && args[i + 1].value;
        if (typeof raw !== 'string' || !/^\d+$/.test(raw)) { parseError = true; break; }
        const parsed = Number(raw);
        if (!Number.isSafeInteger(parsed) || parsed < 0) { parseError = true; break; }
        i++;
        if (lower !== '-skip') { limit = parsed; limitKind = lower === '-last' ? 'tail-lines' : 'lines'; }
      }
    }
    if (parseError) return { name, reads: [], transform: 'unknown', outputRedirect: false, cdTarget: null, parseError: true, limit: null, limitKind: null, startLine: null, negative: false };
    // Skip меняет начало выборки; без точной модели составных форм не доказать byte bound.
    if (skip) return { name, reads: [], transform: 'unknown', outputRedirect: false, cdTarget: null, parseError: true, limit: null, limitKind: null, startLine: null, negative: false };
    add(positional(args, { '-first': 1, '-last': 1, '-skip': 1 }), limited ? 'limited' : 'whole', { limit, limitKind });
    transform = limited ? 'limited' : 'whole';
  } else if (['nl', 'tac', 'sort', 'uniq', 'paste', 'expand', 'unexpand', 'rev', 'base64', 'base32', 'xxd', 'od', 'hexdump', 'strings'].includes(name)) {
    const aggregate = name === 'uniq' && hasFlag(args, ['-c', '--count']);
    // uniq -c может вывести по строке на каждый unique input, поэтому это не
    // гарантированно маленький aggregate; на большом файле нужен conservative DENY.
    add(positional(args, { '-k': 1, '--key': 1, '-t': 1, '--field-separator': 1, '-u': 0, '-c': 0 }), aggregate ? 'filtered' : 'whole');
    transform = aggregate ? 'filtered' : 'whole';
  } else if (['less', 'more', 'bat', 'batcat', 'vim', 'vi', 'nano', 'view', 'glow', 'mdcat'].includes(name)) {
    add(positional(args), 'whole'); transform = 'whole';
  } else if (name === 'tee') {
    transform = 'whole';
  } else if (['python', 'python3', 'py', 'node', 'perl', 'ruby'].includes(name)) {
    reads = interpreterReads(name, args, expand);
    transform = 'unknown';
    const code = args.map(a => expand(a)).join(' ');
    if (/sys\.stdin\.read\s*\(\s*\)/i.test(code) || /\$stdin\.read\s*\(\s*\)/i.test(code) || /STDIN\.read\s*\(\s*\)/i.test(code) || /File\.read\s*\(\s*['"]?\/dev\/stdin/i.test(code)) {
      transform = /sys\.stdin\.read\s*\(\s*\d+/i.test(code) || /\$stdin\.read\s*\(\s*\d+/i.test(code) ? 'filtered' : 'whole';
    }
  } else if (['echo', 'printf', 'cd', 'pwd', 'true', 'false', 'exit', 'export', 'set', 'unset', 'alias'].includes(name)) {
    transform = 'none';
    if (name === 'cd') cdTarget = args.length ? { ...args[0], value: expand(args[0]) } : { value: expand({ value: '~', singleOnly: false }), singleOnly: false };
  }
  if (inputTargets.length && !['none', 'unknown', 'aggregate'].includes(transform)) {
    for (const token of inputTargets) {
      const expanded = expand(token);
      if (DATA_RE.test(expanded)) reads.push({ token: { ...token, value: expanded }, mode: transform });
    }
  }
  return { name, reads, auxiliaryReads, transform, outputRedirect, cdTarget, limit: parsedLimit, limitKind: parsedLimitKind,
    startLine: parsedStartLine, negative: parsedNegative };
}

function analyzeWrappers(command, cwd, shell, expand, resolveDirectory) {
  const words = command.words;
  if (!words.length) return null;
  const name = expand(words[0], cwd, shell).split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();
  let args = words.slice(1);
  if (name === '{' || name === '}') {
    return { name, reads: [], auxiliaryReads: [], transform: 'none', outputRedirect: false, cdTarget: null, limit: null, limitKind: null, startLine: null, negative: false };
  }
  if (['eval', 'time', 'exec'].includes(name)) {
    if (!args.length) return { name, reads: [], auxiliaryReads: [], transform: 'unknown', outputRedirect: false, cdTarget: null, parseError: true, limit: null, limitKind: null, startLine: null, negative: false };
    const nestedTokens = name === 'eval' && args.length === 1 ? [args[0]] : args;
    const nested = nestedTokens.map(token => expand(token, cwd, shell)).join(' ');
    const nestedResult = analyze(nested, cwd, shell, expand, resolveDirectory, 1);
    return {
      name,
      reads: [],
      auxiliaryReads: [],
      transform: 'unknown',
      outputRedirect: false,
      cdTarget: null,
      nestedCandidates: nestedResult.candidates,
      nestedReason: nestedResult.reason,
      limit: null,
      limitKind: null,
      startLine: null,
      negative: false
    };
  }
  if (['if', 'then', 'elif', 'else', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac'].includes(name)) {
    // Терминаторы не читают файлы. Условия и тела конструкций разбираем как
    // обычную команду: `if true; then cat file; fi` не должен терять cat.
    if (!args.length || ['fi', 'done', 'esac'].includes(name)) {
      return { name, reads: [], auxiliaryReads: [], transform: 'none', outputRedirect: false, cdTarget: null, limit: null, limitKind: null, startLine: null, negative: false };
    }
    return analyzeSimple({ words: args, redirects: command.redirects }, cwd, shell, expand);
  }
  if (name === 'dd') {
    const input = args.find(arg => /^if=/.test(arg.value));
    const output = args.find(arg => /^of=/.test(arg.value));
    if (!input) return { name, reads: [], auxiliaryReads: [], transform: 'unknown', outputRedirect: false, cdTarget: null, parseError: true, limit: null, limitKind: null, startLine: null, negative: false };
    if (!output) {
      const value = expand(input.value.slice(3), cwd, shell);
      return { name, reads: [{ token: { ...input, value }, mode: 'whole' }], auxiliaryReads: [], transform: 'whole', outputRedirect: false, cdTarget: null, limit: null, limitKind: null, startLine: null, negative: false, directRead: false };
    }
    return { name, reads: [], auxiliaryReads: [], transform: 'none', outputRedirect: true, cdTarget: null, limit: null, limitKind: null, startLine: null, negative: false };
  }
  if (name === 'env') {
    while (args.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(args[0].value) || ['-i', '-0', '--ignore-environment', '--null'].includes(args[0].value.toLowerCase()))) args = args.slice(1);
    if (args.length) return analyzeSimple({ words: args, redirects: command.redirects }, cwd, shell, expand);
  }
  if (['bash', 'sh', 'ksh', 'zsh', 'powershell', 'pwsh', 'cmd'].includes(name)) {
    const commandFlag = args.findIndex(a => {
      const value = a.value.toLowerCase();
      return ['-c', '-command', '/c', '/k'].includes(value);
    });
    if (commandFlag >= 0 && args[commandFlag + 1]) {
      const nestedShell = ['powershell', 'pwsh'].includes(name) ? 'powershell' : name === 'cmd' ? 'cmd' : 'bash';
      const nestedTokens = args.slice(commandFlag + 1);
      const nested = nestedTokens.map(token => expand(token, cwd, nestedShell)).join(' ');
      const nestedResult = analyze(nested, cwd, nestedShell, expand, resolveDirectory, 1);
      return {
        name,
        reads: [],
        transform: 'unknown',
        outputRedirect: false,
        cdTarget: null,
        nestedCandidates: nestedResult.candidates,
        nestedReason: nestedResult.reason,
      };
    }
  }
  return null;
}

function applyTransform(mode, transform) {
  if (mode !== 'whole') return mode;
  if (transform === 'whole') return 'whole';
  if (['limited', 'filtered', 'aggregate', 'none'].includes(transform)) return mode === 'whole' ? transform : mode;
  return 'unknown';
}
function analyzePipeline(pipeline, cwd, shell, expand, resolveDirectory) {
  const expandAt = token => expand(token, cwd, shell);
  const analyses = pipeline.commands.map(c => analyzeWrappers(c, cwd, shell, expandAt, resolveDirectory) || analyzeSimple(c, cwd, shell, expandAt));
  // Substitution в аргументах текущей команды может развернуться в произвольное
  // число слов даже в double quotes: пробелы/NUL в выводе определяют аргументы.
  // Поэтому output внешней команды нельзя оценивать только по source file.
  const expandsArguments = pipeline.commands.some(command =>
    command.words.slice(1).some(arg => !arg.singleOnly && ((arg.raw || arg.value || '').includes('$(') || (arg.raw || arg.value || '').includes('`')))
  );
  const candidates = [];
  let reason = '';
  analyses.forEach((analysis, i) => {
    if (analysis.parseError || analysis.nestedReason === 'parseError') reason = 'parseError';
    if (analysis.transform === 'unknown' && analysis.reads.length === 0 && !(analysis.auxiliaryReads || []).length && !analysis.nestedCandidates) {
      reason = 'parseError';
    }
    if (analysis.nestedCandidates) candidates.push(...analysis.nestedCandidates);
    let directRead = READ_PASS_THROUGH.has(analysis.name);
    for (let j = i + 1; j < analyses.length; j++) {
      if (!READ_PASS_THROUGH.has(analyses[j].name) || !['whole', 'limited'].includes(analyses[j].transform)) {
        directRead = false;
      }
    }
      for (const read of [...analysis.reads, ...(analysis.auxiliaryReads || []).map(read => ({ ...read, auxiliary: true }))]) {
      let mode = analysis.outputRedirect ? 'none' : read.mode;
      // Metadata конкретного read важнее общих parsedLimit команды:
      // иначе awk NR<=N теряет свой line limit в pipeline.
      let limit = read.limit !== undefined ? read.limit : analysis.limit;
      let limitKind = read.limitKind !== undefined ? read.limitKind : analysis.limitKind;
      let startLine = read.startLine !== undefined ? read.startLine : analysis.startLine;
      let negative = read.negative ?? analysis.negative;
      const delimiter = read.delimiter !== undefined ? read.delimiter : 10;
      for (let j = i + 1; j < analyses.length && mode === 'whole'; j++) {
        const downstream = analyses[j];
        const nextMode = applyTransform(mode, downstream.transform);
        if (nextMode !== mode && nextMode !== 'whole' && nextMode !== 'unknown') {
          if (downstream.limit !== undefined && downstream.limit !== null) {
            limit = downstream.limit;
            limitKind = downstream.limitKind;
          }
          if (downstream.startLine !== undefined && downstream.startLine !== null) startLine = downstream.startLine;
          if (downstream.negative) negative = true;
        }
        mode = nextMode;
      }
      if (analyses.length && analyses[analyses.length - 1].outputRedirect) mode = 'none';
      if (mode !== 'none') candidates.push({ target: read.token, cwd, source: analysis.name, limit, limitKind, startLine, negative, mode, directRead, delimiter, expandsArguments, dynamicPath: read.dynamicPath === true });
    }
  });
  const first = analyses[0];
  const last = analyses[analyses.length - 1];
  const cd = pipeline.commands.length === 1 && first && first.name === 'cd' ? first.cdTarget : null;
  const outerContext = last ? {
    outputRedirect: !!last.outputRedirect,
    downstreamTransform: last.transform,
    downstreamLimit: last.limit,
    downstreamLimitKind: last.limitKind,
    expandsArguments,
  } : null;
  return { candidates, cd, outerContext, reason };
}

function analyze(command, cwd, shell, expand, resolveDirectory, depth = 0, localVars = Object.create(null), outerContext = null) {
  if (depth > 4 || String(command).length > 65536) return { candidates: [], reason: 'parseError' };
  const heredoc = stripHeredocs(command, shell);
  const lexed = lexShell(heredoc.command, shell);
  if (lexed.error || heredoc.unclosed) return { candidates: [], reason: 'parseError' };
  const parsed = parseItems(lexed.items, lexed.substitutionItems);
  const pipelines = parsed.pipelines;
  const vars = Object.assign(Object.create(null), localVars);
  const expandLocal = (token, context, shellName) => {
    if (token && token.singleOnly) return token.value;
    if (token && Array.isArray(token.parts) && token.parts.length) {
      return token.parts.map(part => {
        if (part.single) return part.text;
        const replaced = part.text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
          (full, braced, bare) => {
            const name = braced || bare;
            return Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : full;
          });
        return expand({ ...token, value: replaced, parts: undefined, singleOnly: false }, context, shellName);
      }).join('');
    }
    let value = expand(token, context, shellName);
    value = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
      (full, braced, bare) => {
        const name = braced || bare;
        return Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : full;
      });
    return value;
  };
  let contexts = [cwd];
  const candidates = [];
  let reason = '';
  pipelines.forEach((pipeline, pipelineIndex) => {
    const beforeContexts = contexts;
    const next = [];
    const previousPipeline = pipelineIndex > 0 ? pipelines[pipelineIndex - 1] : null;
    const previousWord = previousPipeline && previousPipeline.commands[0] && previousPipeline.commands[0].words[0];
    const previousName = previousWord ? expandLocal(previousWord, beforeContexts[0], shell).toLowerCase() : '';
    const previousSeparator = previousPipeline ? previousPipeline.separator : null;
    if ((previousSeparator === '&&' && previousName === 'false') ||
        (previousSeparator === '||' && previousName === 'true')) {
      return;
    }
    for (const context of beforeContexts) {
      if (pipeline.commands.length === 1) {
        const words = pipeline.commands[0].words;
        const commandName = words.length ? words[0].value.toLowerCase() : '';
        const assignmentWords = commandName === 'export' ? words.slice(1) : words;
        if (assignmentWords.length === 1 && (commandName !== 'export' || words.length === 2)) {
          const assignment = assignmentWords[0].value.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s);
          if (assignment) vars[assignment[1]] = expandLocal(assignmentWords[0], context, shell).slice(assignment[1].length + 1);
        }
      }
      const analyzed = analyzePipeline(pipeline, context, shell, expandLocal, resolveDirectory);
      if (analyzed.reason === 'parseError') reason = 'parseError';
      candidates.push(...analyzed.candidates);
      if (analyzed.cd !== null && analyzed.cd !== undefined) {
        const changed = resolveDirectory(analyzed.cd, context, shell);
        if (pipeline.separator === '&&') { if (changed) next.push(changed); }
        else if (pipeline.separator === '||') { if (!changed) next.push(context); }
        else next.push(changed || context);
      } else next.push(context);
    }
    contexts = [...new Set(next)];

    if (depth < 4) {
      const positions = parsed.substitutionsByPipeline.get(pipelineIndex) || [];
      const analyzed = analyzePipeline(pipeline, beforeContexts[0], shell, expandLocal, resolveDirectory);
      const expandsArguments = analyzed.outerContext?.expandsArguments === true;
      const outputRedirect = analyzed.outerContext?.outputRedirect === true;
      for (const entry of positions.slice(0, MAX_SUBSTITUTIONS)) {
        const substitution = lexed.substitutions[entry.index];
        if (!substitution) continue;
        for (const substitutionContext of beforeContexts) {
          // Подстановка вычисляется до downstream текущей pipeline. Её собственный
          // cat остаётся whole; внешняя команда отдельно получает expandsArguments.
          const nested = analyze(substitution, substitutionContext, shell, expandLocal, resolveDirectory, depth + 1, vars, outputRedirect ? { outputRedirect: true } : null);
          if (nested.reason === 'parseError') reason = 'parseError';
          candidates.push(...nested.candidates.map(candidate => ({
            ...candidate,
            expandsArguments: candidate.expandsArguments || expandsArguments,
          })));
        }
      }
    }
  });
  // Unquoted heredoc body выполняет только подстановки; quoted body — литерал.
  // Обычный текст `cat file.json` внутри heredoc не является выполняемой командой.
  if (depth < 4) {
    for (const body of heredoc.bodies.slice(0, MAX_SUBSTITUTIONS)) {
      const bodyLexed = lexShell(body, shell, true);
      if (bodyLexed.error) return { candidates: [], reason: 'parseError' };
      for (const substitution of bodyLexed.substitutions.slice(0, MAX_SUBSTITUTIONS)) {
        for (const substitutionContext of contexts) {
          const nested = analyze(substitution, substitutionContext, shell, expandLocal, resolveDirectory, depth + 1, vars, null);
          if (nested.reason === 'parseError') reason = 'parseError';
          candidates.push(...nested.candidates);
        }
      }
    }
  }
  if (reason === 'parseError') return { candidates: [], reason: 'parseError' };
  if (outerContext?.outputRedirect && candidates.length) {
    return { candidates: [], reason: '' };
  }
  return { candidates, reason: candidates.length ? '' : reason || 'shellNoMatch' };
}

module.exports = { analyze, analyzeSimple, analyzePipeline, analyzeWrappers, parseSed, parseHeadTail, lexShell, parseItems, stripHeredocs };
