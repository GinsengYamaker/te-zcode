'use strict';
// SessionStart: добавляет накопленные факты проекта и, после compact,
// необязательный блок состояния из локального SQLite-журнала.
// Работа с путями и файлами вынесена в lib.js; здесь нет прямого файлового ввода.

const L = require('./lib.js');

function parseFacts(raw) {
  const sections = { confirmed: [], drafts: [], notuse: [] };
  let current = null;
  for (const line of String(raw || '').split(/\r?\n/)) {
    const text = line.trim();
    if (/^##\s*Проверенные/i.test(text)) { current = 'confirmed'; continue; }
    if (/^##\s*Черновики/i.test(text)) { current = 'drafts'; continue; }
    if (/^##\s*Не\s*использовать/i.test(text)) { current = 'notuse'; continue; }
    if (/^#\s/.test(text) || !text) continue;
    if (current) sections[current].push(text.replace(/^[-*]\s*(\[[ xX]\]\s*)?/, ''));
  }
  return sections;
}

function compactRequested(input) {
  return [input.source, input.session_source, input.sessionSource, input.reason]
    .filter(Boolean)
    .some(value => ['compact', 'compaction'].includes(String(value).toLowerCase()));
}

function buildContext(projectSlug, rawFacts, stateOut, maxContextChars) {
  if (!L.validProjectSlug(projectSlug)) return { output: '', confirmed: [], drafts: [], notuse: [], stateOut: false };
  const sections = parseFacts(rawFacts);
  const limit = Math.max(0, Number(maxContextChars) || 0);
  const budget = Math.floor(limit * 0.8);
  let output = stateOut ? String(stateOut) + '\n\n' : '';
  const bullets = values => values.map(value => '  • ' + value);
  const pack = (values, header) => {
    const picked = [];
    let used = output.length + header.length;
    for (const value of values) {
      const cost = value.length + 5;
      if (used + cost > budget) continue;
      picked.push(value);
      used += cost;
    }
    return picked;
  };

  const confirmed = pack(sections.confirmed, '\n— Проверенные факты:\n');
  const drafts = pack(sections.drafts, '\n— Черновики:\n');
  const notuse = pack(sections.notuse, '\n— Мягкий pruning инструментов:\n');
  if (confirmed.length || drafts.length || notuse.length) {
    output += '[TE-ZCode] Знания проекта "' + projectSlug + '" (накоплены прошлыми сессиями):';
  }
  if (confirmed.length) output += '\n— Проверенные факты:\n' + bullets(confirmed).join('\n');
  if (drafts.length) output += '\n— Черновики (НЕ подтверждены, проверяй перед использованием):\n' + bullets(drafts).join('\n');
  if (notuse.length) output += '\n— Мягкий pruning инструментов (в этом проекте не тратить токены на):\n' + bullets(notuse).join('\n');

  const skipped = sections.confirmed.length - confirmed.length;
  if (skipped > 0) output += '\n… ещё ' + skipped + ' факт(ов) не влезли в бюджет контекста';
  if (output.length > limit) {
    const suffix = '\n… (обрезано)';
    output = limit <= suffix.length ? output.slice(0, limit) : output.slice(0, limit - suffix.length) + suffix;
  }
  return { output, confirmed, drafts, notuse, stateOut: Boolean(stateOut) };
}

function main() {
  const input = L.readStdin();
  if (!input) L.safeExit();
  const cfg = L.loadConfig();
  if (!cfg.enabled) L.safeExit();
  L.ensureDirs();

  const cwd = input.cwd || process.env.ZCODE_PROJECT_DIR || '';
  const sid = input.session_id || input.sessionId || process.env.ZCODE_SESSION_ID || '';
  if (!cwd) L.safeExit();
  const projectSlug = L.slugFor(cwd);
  if (!L.validProjectSlug(projectSlug)) L.safeExit();

  L.debugLog(cfg, 'session-start', {
    sid, source: compactRequested(input) ? 'compact' : '(обычный старт)',
    keys: Object.keys(input || {}).join('|').slice(0, 240)
  });

  let stateOut = '';
  if (compactRequested(input) && cfg.storeEnabled === true && sid) {
    try {
      const S = require('./store.js');
      if (S.available()) stateOut = S.stateBlock(cwd, sid) || '';
    } catch (e) { /* отсутствие состояния не ломает старт */ }
  }

  const rawFacts = L.readFactsBySlug(projectSlug);
  if (!rawFacts && !stateOut) L.safeExit();
  const result = buildContext(projectSlug, rawFacts, stateOut, cfg.maxContextChars);
  if (!result.confirmed.length && !result.drafts.length && !result.notuse.length && !stateOut) L.safeExit();
  L.outputContext('SessionStart', result.output);
}

if (require.main === module) {
  try { main(); } catch (e) { L.safeExit(); }
}

module.exports = { main, parseFacts, compactRequested, buildContext };
