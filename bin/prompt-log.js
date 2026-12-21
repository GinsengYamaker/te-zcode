'use strict';
// UserPromptSubmit: необязательный локальный журнал запросов.
// По умолчанию выключен; для SQLite дополнительно нужен storeEnabled=true.

const L = require('./lib.js');

function isMetaPrompt(prompt) {
  const value = String(prompt || '').trim();
  return /^(?:compact|summarize|continue|продолжай)(?=$|\s)/i.test(value) ||
    /<command-name>|\[Request interrupted|# Compact/i.test(value);
}

function main() {
  const input = L.readStdin();
  if (!input) L.safeExit();
  const cfg = L.loadConfig();
  if (!cfg.enabled || cfg.promptLogEnabled !== true) L.safeExit();
  L.ensureDirs();

  const cwd = input.cwd || process.env.ZCODE_PROJECT_DIR || '';
  const sid = input.session_id || process.env.ZCODE_SESSION_ID || '';
  if (!cwd || !sid) L.safeExit();
  const prompt = String(input.prompt || '');
  if (!prompt.trim() || isMetaPrompt(prompt)) L.safeExit();

  L.debugLog(cfg, 'prompt-log', {
    sid, hasCwd: 'yes', promptLen: prompt.length,
    keys: Object.keys(input || {}).join('|').slice(0, 200)
  });

  if (cfg.storeEnabled === true) {
    try {
      const S = require('./store.js');
      if (S.available()) {
        S.journal(cwd, sid, { kind: 'prompt', body: prompt.slice(0, 4000) });
        if (prompt.trim().length >= 20) {
          S.indexSource(cwd, sid, {
            kind: 'content', label: 'prompt:' + Date.now(), text: prompt.slice(0, 4000)
          });
        }
      }
    } catch (e) { /* хранилище не должно ломать ход */ }
  }
  L.safeExit();
}

if (require.main === module) {
  try { main(); } catch (e) { L.safeExit(); }
}

module.exports = { main, isMetaPrompt };
