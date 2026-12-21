'use strict';
// Stop: необязательная трассировка и явно включённая ротация старых трасс.
// Обычный Stop происходит после хода, поэтому loop-state здесь НЕ удаляется.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const L = require('./lib.js');

const ARCHIVE_EVENTS = new Set(['guard', 'slice-hint', 'enforce-deny']);

function eventKey(record) {
  if (!record || typeof record !== 'object') return '';
  return [record.ts, record.ev, record.tool || '', record.file || record.path || '', record.err || ''].join('|');
}
function archiveIdentity(record) {
  if (record && typeof record.archive_id === 'string' && record.archive_id) return record.archive_id;
  return 'legacy:' + eventKey(record);
}
function readArchive(file) {
  const seen = new Set();
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return seen;
    throw e;
  }
  if (!raw) return seen;
  // Перед ротацией архив обязан быть валидным JSONL. Иначе append может
  // склеить записи, а удаление source приведёт к потере читаемых данных.
  if (!raw.endsWith('\n')) throw new Error('archive must end with newline');
  for (const line of raw.split('\n').filter(Boolean)) {
    let record;
    try { record = JSON.parse(line); }
    catch (e) { throw new Error('archive contains invalid JSONL'); }
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error('archive contains a non-object record');
    }
    seen.add(archiveIdentity(record));
  }
  return seen;
}
function sessionPath(root, name) {
  if (!L.isSessionTraceName(name)) throw new Error('unsafe session filename');
  const file = L.regularDirectChild(root, name);
  if (!file) throw new Error('session path is not a regular direct child');
  return file;
}

function archiveAndPrune(cfg) {
  // Удаление данных никогда не включается молча новым defaults.
  if (cfg.enabled !== true || cfg.pruneSessionsFiles !== true) return { pruned: 0, archived: 0, skipped: true };
  const p = L.paths();
  const archive = path.join(p.root, 'events-archive.jsonl');
  return L.withLock(archive, () => {
    let seen;
    try { seen = readArchive(archive); }
    catch (e) { return { pruned: 0, archived: 0, skipped: true, reason: 'invalid-archive' }; }
    let names = [];
    try { names = fs.readdirSync(p.sessionsDir); } catch (e) { return { pruned: 0, archived: 0 }; }
    const files = [];
    for (const name of names) {
      if (!L.isSessionTraceName(name)) continue;
      let stat;
      try {
        const file = sessionPath(p.sessionsDir, name);
        stat = fs.lstatSync(file);
        files.push({ name, file, mtime: stat.mtimeMs });
      } catch (e) { /* чужой файл, symlink или гонка — не трогаем */ }
    }
    files.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
    const grace = Number.isFinite(Number(cfg.sessionGraceMs)) && Number(cfg.sessionGraceMs) >= 0
      ? Number(cfg.sessionGraceMs) : 3600000;
    const configuredCap = Number(cfg.maxSessionsFiles);
    const cap = Number.isInteger(configuredCap) && configuredCap >= 0 ? configuredCap : 100;
    let pruned = 0;
    let archived = 0;
    for (let index = cap; index < files.length; index++) {
      const item = files[index];
      if (Date.now() - item.mtime < grace) continue;
      try {
        L.withLock(item.file, () => {
          // Повторно проверяем объект под lock: symlink/замена отменяет удаление.
          const current = sessionPath(p.sessionsDir, item.name);
          const raw = fs.readFileSync(current, 'utf8');
          const lines = raw.split('\n').filter(Boolean);
          const entries = [];
          for (let index = 0; index < lines.length; index++) {
            const line = lines[index];
            let record;
            try { record = JSON.parse(line); }
            catch (e) {
              // Битая строка тоже сохраняется как данные, а не молча теряется.
              record = { ev: 'damaged-source-line', raw: line };
            }
            if (!record || typeof record !== 'object' || Array.isArray(record)) {
              throw new Error('invalid source record');
            }
            const archiveId = crypto.createHash('sha256')
              .update(item.name + '\0' + index + '\0' + line)
              .digest('hex');
            entries.push({
              id: archiveId,
              record: { ...record, archive_id: archiveId, archived_from: item.name }
            });
          }
          const pending = entries.filter(entry => !seen.has(entry.id));
          // Записываем весь оставшийся источник, включая обычные и битые строки.
          // Любая ошибка записи отменяет удаление исходного файла.
          for (const entry of pending) {
            if (!L.appendJsonlUnlocked(archive, entry.record)) throw new Error('archive append failed');
            seen.add(entry.id);
            archived++;
          }
          fs.unlinkSync(current);
          pruned++;
        });
      } catch (e) {
        // Источник сохраняется, если архивирование или проверка пути не удались.
      }
    }
    return { pruned, archived };
  });
}

function main() {
  const input = L.readStdin();
  if (!input) L.safeExit();
  const cfg = L.loadConfig();
  if (!cfg.enabled) L.safeExit();
  L.ensureDirs();
  const cwd = input.cwd || process.env.ZCODE_PROJECT_DIR || '';
  const sid = input.session_id || process.env.ZCODE_SESSION_ID || '';
  if (!cwd || !sid) L.safeExit();

  if (cfg.traceEnabled) {
    const message = String(input.last_assistant_message || '').slice(0, 150);
    L.appendJsonl(L.sessionTraceFile(cwd, sid), { ts: L.nowIso(), ev: 'stop', cwd, preview: message });
  }
  if (input.session_end === true || input.end_session === true || input.reason === 'session_end') {
    const stateFile = L.loopStateFile(cwd, sid);
    try {
      L.withLock(stateFile, () => {
        const name = path.basename(stateFile);
        const target = L.regularDirectChild(path.dirname(stateFile), name);
        if (target) fs.unlinkSync(target);
      });
    } catch (e) { /* состояние уже отсутствует или занято */ }
  }
  try { archiveAndPrune(cfg); } catch (e) { /* ротация не должна ломать ход */ }
  L.safeExit();
}

if (require.main === module) {
  try { main(); } catch (e) { L.safeExit(); }
}

module.exports = { main, archiveAndPrune, eventKey, archiveIdentity, readArchive, sessionPath, ARCHIVE_EVENTS };
