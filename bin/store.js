'use strict';
// Необязательное локальное SQLite-хранилище. Включается только storeEnabled=true.
// Внешняя сеть не используется; node:sqlite нужен только для этой функции.

const fs = require('fs');
const path = require('path');
const L = require('./lib.js');

let sqliteModule = null;
function sqlite() {
  if (sqliteModule) return sqliteModule;
  try { sqliteModule = require('node:sqlite'); }
  catch (e) { sqliteModule = { DatabaseSync: null }; }
  return sqliteModule;
}
let capabilityCache = null;
function available() {
  if (!sqlite().DatabaseSync) return false;
  if (capabilityCache !== null) return capabilityCache;
  let db = null;
  try {
    // Проверяем не только модуль, но и оба обязательных FTS5-токенизатора.
    db = new (sqlite().DatabaseSync)(':memory:');
    for (const sql of SCHEMA) run(db, sql);
    capabilityCache = true;
  } catch (e) {
    capabilityCache = false;
  } finally {
    try { if (db) db.close(); } catch (e) { /* игнорируем */ }
  }
  return capabilityCache;
}

function storageEnabled() {
  const cfg = L.loadConfig();
  return cfg.enabled === true && cfg.storeEnabled === true;
}

function dbPathFor(cwd) {
  return path.join(L.paths().root, 'store-' + L.slugFor(cwd) + '.db');
}

// Все SQL-выражения ниже статические. Значения передаются только параметрами.
function run(db, sql, params = []) { return db.prepare(sql).run(...params); }
function all(db, sql, params = []) {
  try { return db.prepare(sql).all(...params); } catch (e) { return []; }
}
function transaction(db, fn) {
  run(db, 'BEGIN IMMEDIATE');
  try {
    const result = fn();
    run(db, 'COMMIT');
    return result;
  } catch (e) {
    try { run(db, 'ROLLBACK'); } catch (ignored) { /* игнорируем */ }
    throw e;
  }
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    project TEXT NOT NULL,
    kind TEXT NOT NULL,
    tool TEXT,
    key TEXT,
    path TEXT,
    ok INTEGER,
    exit_code INTEGER,
    bytes INTEGER,
    body TEXT,
    turn INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_ev_session ON events(session_id, kind, seq)',
  'CREATE INDEX IF NOT EXISTS idx_ev_key ON events(session_id, kind, key, seq)',
  'CREATE INDEX IF NOT EXISTS idx_ev_path ON events(session_id, path, seq)',
  `CREATE TABLE IF NOT EXISTS sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    project TEXT NOT NULL,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    bytes_total INTEGER NOT NULL,
    chunk_count INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_src_session ON sources(session_id, id)',
  'CREATE INDEX IF NOT EXISTS idx_src_label ON sources(project, label)',
  `CREATE VIRTUAL TABLE IF NOT EXISTS chunks USING fts5(
    source_id UNINDEXED, session_id UNINDEXED, project UNINDEXED, ord UNINDEXED, body,
    tokenize = 'porter unicode61 remove_diacritics 2'
  )`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS chunks_tri USING fts5(
    source_id UNINDEXED, session_id UNINDEXED, project UNINDEXED, ord UNINDEXED, body,
    tokenize = 'trigram'
  )`,
  'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'
];

const connections = new Map();
function open(cwd) {
  // Даже прямой вызов API не должен создавать базу при выключенном opt-in.
  if (!storageEnabled() || !available()) return null;
  const file = dbPathFor(cwd);
  if (connections.has(file)) return connections.get(file);
  let db = null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // Предсоздание с 0600 не даёт SQLite создать конфиденциальную базу с 0644.
    const fd = fs.openSync(file, 'a', 0o600);
    fs.closeSync(fd);
    db = new (sqlite().DatabaseSync)(file);
    db.prepare('PRAGMA journal_mode=WAL').get();
    db.prepare('PRAGMA busy_timeout=4000').get();
    db.prepare('PRAGMA synchronous=NORMAL').get();
    for (const sql of SCHEMA) run(db, sql);
    if (process.platform !== 'win32') {
      for (const suffix of ['', '-wal', '-shm']) {
        try { fs.chmodSync(file + suffix, 0o600); } catch (e) { /* служебный файл ещё может не существовать */ }
      }
    }
  } catch (e) {
    try { if (db) db.close(); } catch (ignored) { /* игнорируем */ }
    return null;
  }
  connections.set(file, db);
  return db;
}
function close() {
  for (const db of connections.values()) { try { db.close(); } catch (e) { /* игнорируем */ } }
  connections.clear();
}
function normalizeSessionId(value) {
  const sid = String(value ?? '').trim();
  if (!sid) throw new Error('session id is required');
  return sid;
}
function currentTurn(db, sid, project) {
  if (!String(sid || '').trim() || !String(project || '').trim()) return 0;
  const rows = all(db, 'SELECT value FROM meta WHERE key = ?', ['turn:' + project + ':' + sid]);
  return rows.length ? parseInt(rows[0].value, 10) || 0 : 0;
}
function journal(cwd, sid, event) {
  let session;
  try { session = normalizeSessionId(sid); } catch (e) { return false; }
  const db = open(cwd);
  if (!db) return false;
  const project = L.slugFor(cwd);
  try {
    return transaction(db, () => {
      const previous = currentTurn(db, session, project);
      const requested = Number(event.turn);
      const turn = Number.isFinite(requested) && requested > previous ? requested : previous + 1;
      run(db, 'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ['turn:' + project + ':' + session, String(turn)]);
      run(db, `INSERT INTO events(
        session_id, project, kind, tool, key, path, ok, exit_code, bytes, body, turn, created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, [
        session, project, String(event.kind || 'cmd'),
        event.tool ? String(event.tool) : null,
        event.key ? String(event.key).slice(0, 500) : null,
        event.path ? String(event.path).slice(0, 1000) : null,
        event.ok === undefined ? null : (event.ok ? 1 : 0),
        Number.isFinite(event.exit_code) ? event.exit_code : null,
        Number.isFinite(event.bytes) ? event.bytes : null,
        event.body ? String(event.body).slice(0, 20000) : null,
        turn, Date.now()
      ]);
      return true;
    });
  } catch (e) { return false; }
}

const CHUNK_CHARS = 900;
const CHUNK_OVERLAP = 120;
function chunkText(text) {
  const s = String(text || '');
  if (!s) return [];
  const output = [];
  let i = 0;
  while (i < s.length) {
    let end = Math.min(s.length, i + CHUNK_CHARS);
    if (end < s.length) {
      const newline = s.lastIndexOf('\n', end);
      if (newline > i + CHUNK_CHARS * 0.5) end = newline + 1;
    }
    output.push(s.slice(i, end));
    if (end >= s.length) break;
    i = Math.max(end - CHUNK_OVERLAP, i + 1);
  }
  return output;
}

function indexSource(cwd, sid, options) {
  let session;
  try { session = normalizeSessionId(sid); } catch (e) { return { ok: false, reason: 'session-required' }; }
  const db = open(cwd);
  if (!db) return { ok: false, reason: 'no-db' };
  const label = String(options.label || options.path || options.url || '').trim();
  if (!label) return { ok: false, reason: 'no-label' };
  const kind = options.kind || (options.url ? 'url' : options.path ? 'path' : 'content');
  let text = options.text;
  if (text === undefined && options.path) {
    try { text = fs.readFileSync(options.path, 'utf8'); }
    catch (e) { return { ok: false, reason: 'read:' + e.message }; }
  }
  text = String(text || '');
  if (!text) return { ok: false, reason: 'empty' };
  const project = L.slugFor(cwd);
  try {
    return transaction(db, () => {
      // Удаление старой версии и вставка новой находятся в одной транзакции.
      const old = all(db, 'SELECT id FROM sources WHERE project = ? AND label = ? AND session_id = ?', [project, label, session]);
      for (const source of old) {
        run(db, 'DELETE FROM chunks WHERE source_id = ?', [source.id]);
        run(db, 'DELETE FROM chunks_tri WHERE source_id = ?', [source.id]);
        run(db, 'DELETE FROM sources WHERE id = ?', [source.id]);
      }
      const info = run(db, `INSERT INTO sources(
        session_id, project, kind, label, bytes_total, chunk_count, created_at
      ) VALUES(?,?,?,?,?,?,?)`, [
        session, project, kind, label, Buffer.byteLength(text), 0, Date.now()
      ]);
      const sourceId = Number(info.lastInsertRowid);
      const parts = chunkText(text);
      for (let ord = 0; ord < parts.length; ord++) {
        run(db, 'INSERT INTO chunks(source_id, session_id, project, ord, body) VALUES(?,?,?,?,?)', [sourceId, session, project, ord, parts[ord]]);
        run(db, 'INSERT INTO chunks_tri(source_id, session_id, project, ord, body) VALUES(?,?,?,?,?)', [sourceId, session, project, ord, parts[ord]]);
      }
      run(db, 'UPDATE sources SET chunk_count = ? WHERE id = ?', [parts.length, sourceId]);
      return { ok: true, sourceId, chunks: parts.length, bytes: Buffer.byteLength(text) };
    });
  } catch (e) {
    return { ok: false, reason: e && e.message ? e.message : String(e) };
  }
}

function ftsQuery(query) {
  return String(query || '').split(/\s+/).filter(Boolean)
    .map(term => '"' + term.replace(/["']/g, '') + '"*').join(' ');
}
function ftsQueryStrict(query) {
  return String(query || '').split(/\s+/).filter(Boolean)
    .map(term => '"' + term.replace(/["']/g, '') + '"').join(' ');
}
function stemTerms(query) {
  return String(query || '').split(/\s+/).filter(Boolean).map(term => {
    const word = term.replace(/["']/g, '');
    if (word.length >= 6 && /^[а-яё]+$/i.test(word)) return word.slice(0, 5);
    return word.length >= 3 ? word : '';
  }).filter(Boolean);
}
function search(cwd, sid, options = {}) {
  const query = String(options.query || '').trim();
  if (!query) return { ok: false, reason: 'empty-query', hits: [] };
  const scope = options.scope === 'project' ? 'project' : 'session';
  let session = '';
  if (scope === 'session') {
    try { session = normalizeSessionId(sid); }
    catch (e) { return { ok: false, reason: 'session-required', hits: [] }; }
  }
  // Валидация выполняется до open(): ошибочный запрос не создаёт пользовательскую БД.
  const db = open(cwd);
  if (!db) return { ok: false, reason: 'no-db', hits: [] };
  const project = L.slugFor(cwd);
  const limit = Math.max(1, Math.min(50, Number(options.limit) || 10));
  const where = ['s.project = ?'];
  const params = [project];
  if (scope === 'session') {
    where.push('s.session_id = ?');
    params.push(session);
  }
  const found = [];
  const runIndex = (table, match, engine) => {
    if (!match) return;
    // table выбирается только из двух констант ниже, никогда из пользовательского ввода.
    if (table !== 'chunks' && table !== 'chunks_tri') return;
    const sql = 'SELECT c.rowid AS rid, c.source_id, c.ord, c.body, s.label, s.kind, ' +
      'bm25(' + table + ') AS bm, snippet(' + table + ', 4, \'>>\', \'<<\', \'…\', 24) AS snip ' +
      'FROM ' + table + ' c JOIN sources s ON s.id = c.source_id WHERE ' + table +
      ' MATCH ? AND ' + where.join(' AND ') + ' ORDER BY bm LIMIT ?';
    try {
      const got = db.prepare(sql).all(match, ...params, limit * 3);
      got.forEach((row, index) => found.push({ ...row, rank: index + 1, engine }));
    } catch (e) { /* второй индекс может сработать */ }
  };
  runIndex('chunks', ftsQuery(query), 'porter');
  const terms = query.split(/\s+/).filter(t => t.replace(/["']/g, '').length >= 3);
  if (terms.length) runIndex('chunks_tri', ftsQueryStrict(terms.join(' ')), 'trigram');
  if (!found.length) {
    const stems = stemTerms(query).filter(t => t.length >= 3);
    if (stems.length) runIndex('chunks_tri', ftsQueryStrict(stems.join(' ')), 'trigram-stem');
  }
  const merged = new Map();
  for (const row of found) {
    // ord различает куски с одинаковым началом текста.
    const key = row.source_id + ':' + row.ord;
    const current = merged.get(key) || { ...row, score: 0, engines: new Set() };
    current.score += 1 / (60 + row.rank);
    current.engines.add(row.engine);
    if (!current.snip && row.snip) current.snip = row.snip;
    merged.set(key, current);
  }
  const hits = [...merged.values()].sort((a, b) => b.score - a.score).slice(0, limit)
    .map(h => ({ label: h.label, kind: h.kind, snippet: h.snip || h.body.slice(0, 240), engines: [...h.engines].join('+') }));
  return { ok: true, hits, total: merged.size };
}

const TRANSIENT_TOOL_ERR = /has not been read yet|has been modified since read|no changes to make|old_string and new_string are the same|found \d+ matches of the string to replace/i;
const ERROR_FRESH_TURNS = 20;
function openErrors(db, sid, limit, turnNow, project) {
  const allRows = all(db, "SELECT key, kind, tool, ok, exit_code, body, turn, seq, created_at FROM events WHERE session_id = ? AND project = ? AND kind IN ('cmd','toolerr') AND key IS NOT NULL ORDER BY seq DESC", [sid, project]);
  const latest = new Map();
  for (const row of allRows) if (!latest.has(row.key)) latest.set(row.key, row);
  const output = [];
  for (const row of latest.values()) {
    if (row.ok) continue;
    if (row.kind === 'toolerr' && TRANSIENT_TOOL_ERR.test(String(row.body || ''))) continue;
    if (turnNow && turnNow - (row.turn || 0) > ERROR_FRESH_TURNS) continue;
    output.push(row);
  }
  return output.sort((a, b) => b.seq - a.seq).slice(0, limit || 5);
}
function changedFiles(db, sid, limit, project) {
  return all(db, "SELECT path, COUNT(*) AS edits, MAX(seq) AS lastSeq, MAX(turn) AS lastTurn FROM events WHERE session_id = ? AND project = ? AND kind = 'edit' AND path IS NOT NULL GROUP BY path ORDER BY lastSeq DESC LIMIT ?", [sid, project, limit || 6]);
}
function prompts(db, sid, limit, project) {
  return all(db, "SELECT body, turn, seq FROM events WHERE session_id = ? AND project = ? AND kind = 'prompt' ORDER BY seq DESC LIMIT ?", [sid, project, limit || 4]);
}

const STATE_BUDGET = 2048;
const STATE_ITEM_MAX = 400;
function oneLine(value) { return String(value || '').replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim(); }
function shortPath(value) {
  const parts = String(value || '').replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length > 2 ? parts.slice(-2).join('/') : String(value || '');
}
function stateBlock(cwd, sid) {
  let session;
  try { session = normalizeSessionId(sid); } catch (e) { return null; }
  const db = open(cwd);
  if (!db) return null;
  const project = L.slugFor(cwd);
  const turn = currentTurn(db, session, project);
  if (!turn) return null;
  const errors = openErrors(db, session, 8, turn, project);
  const edits = changedFiles(db, session, 10, project);
  const recentPrompts = prompts(db, session, 6, project);
  const candidates = [];
  const add = (section, text, seq, weight, turnOf) => {
    const age = Math.max(0, turn - (Number.isFinite(turnOf) ? turnOf : turn));
    const decay = section === 'open_errors' ? 1 : 0.25 + 0.75 * Math.pow(2, -age / 4);
    let body = oneLine(text);
    let bytes = Buffer.byteLength(body) + 1;
    if (bytes > STATE_ITEM_MAX) {
      body = section + ': #' + seq + ' (' + bytes + ' B) — te journal ' + seq;
      bytes = Buffer.byteLength(body) + 1;
    }
    candidates.push({ section, text: body, seq, score: weight * decay, bytes });
  };
  for (const error of errors) {
    const shell = error.kind === 'cmd';
    const what = String(shell ? error.key || error.tool || '' : error.body || error.key || error.tool || '').replace(/[\r\n]+/g, ' ').slice(0, 160);
    add('open_errors', 'open error: ' + (!shell && error.tool ? error.tool + ': ' : '') + what +
      (error.exit_code !== null ? ' (exit ' + error.exit_code + ')' : ''), error.seq, 900, error.turn);
  }
  for (const edit of edits) add('changed', 'edited ' + shortPath(edit.path) + ' (' + edit.edits + ' edits)', edit.lastSeq, 400, edit.lastTurn);
  for (const prompt of recentPrompts) add('prompts', 'requested: ' + String(prompt.body || '').slice(0, 180), prompt.seq, 500, prompt.turn);
  const lastPrompt = recentPrompts[0];
  let pinned = lastPrompt ? 'last request: ' + oneLine(String(lastPrompt.body || '').slice(0, 200)) : '';
  if (lastPrompt && Buffer.byteLength(pinned) > STATE_ITEM_MAX) {
    pinned = 'last request: #' + lastPrompt.seq + ' (' + Buffer.byteLength(String(lastPrompt.body || '')) + ' B) — te journal ' + lastPrompt.seq;
  }
  candidates.sort((a, b) => b.score / b.bytes - a.score / a.bytes);
  const ordered = candidates.filter(c => c.section === 'open_errors').concat(candidates.filter(c => c.section !== 'open_errors'));
  const safeSid = session.replace(/[&<>"']/g, '');
  const header = '<te_state session="' + safeSid.slice(0, 20) + '" upto="' + turn + '">';
  const footer = 'more: te search "<query>" --session | te state';
  const lines = [];
  let used = Buffer.byteLength(header) + Buffer.byteLength(footer) + 4;
  if (pinned && used + Buffer.byteLength(pinned) + 1 <= STATE_BUDGET) {
    lines.push(pinned);
    used += Buffer.byteLength(pinned) + 1;
  }
  const pinnedSeq = lastPrompt ? lastPrompt.seq : null;
  for (const candidate of ordered) {
    if (candidate.section === 'prompts' && candidate.seq === pinnedSeq) continue;
    if (used + candidate.bytes > STATE_BUDGET || lines.includes(candidate.text)) continue;
    lines.push(candidate.text);
    used += candidate.bytes;
  }
  if (!lines.length && !pinned) return null;
  const body = [header].concat(lines, [footer]).join('\n');
  // Бюджет задан в байтах: Buffer.byteLength корректен и для кириллицы.
  if (Buffer.byteLength(body) > STATE_BUDGET) {
    const shortened = [header, footer].join('\n');
    return Buffer.byteLength(shortened) <= STATE_BUDGET ? shortened : null;
  }
  return body;
}

function canonCmd(raw) {
  const s = String(raw || '');
  let output = '';
  let quote = '';
  let lastSpace = false;
  for (const ch of s) {
    if (quote) {
      output += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; output += ch; lastSpace = false; continue; }
    if (/\s/.test(ch)) {
      if (!lastSpace && output) { output += ' '; lastSpace = true; }
      continue;
    }
    output += ch;
    lastSpace = false;
  }
  return output.trim().slice(0, 400);
}
function journalRow(cwd, seq, sid) {
  let session;
  try { session = normalizeSessionId(sid); } catch (e) { return null; }
  const db = open(cwd);
  if (!db) return null;
  const project = L.slugFor(cwd);
  return all(db, 'SELECT * FROM events WHERE seq = ? AND session_id = ? AND project = ?', [Number(seq), session, project])[0] || null;
}
function stats(cwd) {
  const db = open(cwd);
  if (!db) return null;
  const one = (sql, params) => all(db, sql, params)[0] || {};
  return {
    file: dbPathFor(cwd),
    events: one('SELECT COUNT(*) AS n FROM events').n || 0,
    sources: one('SELECT COUNT(*) AS n FROM sources').n || 0,
    sessions: one('SELECT COUNT(DISTINCT session_id) AS n FROM events').n || 0,
    bytes: one('SELECT SUM(bytes_total) AS n FROM sources').n || 0,
    last: one('SELECT MAX(created_at) AS n FROM events').n || 0
  };
}

module.exports = {
  available, storageEnabled, normalizeSessionId, dbPathFor, open, close, journal, indexSource, search,
  stateBlock, journalRow, stats, chunkText, ftsQuery, canonCmd,
  openErrors, changedFiles, prompts, currentTurn, STATE_BUDGET
};
