'use strict';
// PostToolUseFailure: повторяющаяся ошибка даёт одну подсказку сменить подход.
// Модуль можно импортировать в тестах без запуска hook.

const L = require('./lib.js');

function main() {
  const input = L.readStdin();
  if (!input) L.safeExit();
  const cfg = L.loadConfig();
  if (!cfg.enabled) L.safeExit();
  L.ensureDirs();

  const tool = input.tool_name || input.toolName || 'unknown';
  const details = input.error_details || {};
  const message = String(input.error || details.message || 'unknown error');
  const cwd = input.cwd || process.env.ZCODE_PROJECT_DIR || '';
  const sid = input.session_id || process.env.ZCODE_SESSION_ID || '';
  if (!cwd || !sid) L.safeExit();

  const errorHash = L.errHash(message);
  const errorClass = L.errClass(message);
  const key = tool + '|' + errorHash;

  if (cfg.traceEnabled) {
    L.appendJsonl(L.sessionTraceFile(cwd, sid), {
      ts: L.nowIso(), ev: 'failure', tool,
      err: message.slice(0, 2000), errHash: errorHash, errClass: errorClass, cwd
    });
  }

  if (cfg.storeEnabled === true) {
    try {
      const S = require('./store.js');
      if (S.available()) {
        const command = L.commandOf(tool, input.tool_input || input.toolInput);
        if (command) {
          S.journal(cwd, sid, {
            kind: 'cmd', tool, key: S.canonCmd(command), ok: false,
            exit_code: L.exitCodeOf({ error: message }), body: message.slice(0, 2000)
          });
        } else {
          S.journal(cwd, sid, {
            kind: 'toolerr', tool, key: tool + '|' + errorHash, ok: false,
            body: message.slice(0, 2000)
          });
        }
      }
    } catch (e) { /* хранилище не должно ломать ход */ }
  }

  let hint = '';
  L.mutateState(L.loopStateFile(cwd, sid), state => {
    state.keys = state.keys || {};
    state.verifSeq = state.verifSeq || 0;
    state.verifCount = state.verifCount || 0;

    // Другая ошибка прерывает последовательность: A,A,B,A — не три повтора A.
    if (state.lastKey && state.lastKey !== key) {
      for (const oldKey of Object.keys(state.keys)) {
        state.keys[oldKey].count = 0;
        state.keys[oldKey].fired = false;
      }
    }

    const rec = state.keys[key] || { count: 0, lastErr: '' };
    rec.count += 1;
    rec.lastErr = message.slice(0, 500);
    rec.lastTs = L.nowIso();
    rec.verifSeq = state.verifSeq;
    state.keys[key] = rec;
    state.lastKey = key;

    if (rec.count < cfg.loopThreshold || rec.fired) return;
    const distinct = L.distinctErrorsSince(state);
    const progressing = state.verifCount > 0 && distinct >= 3;

    if (cfg.traceEnabled) {
      L.appendJsonl(L.sessionTraceFile(cwd, sid), {
        ts: L.nowIso(), ev: 'guard', tool,
        count: rec.count, distinct, verifCount: state.verifCount,
        verdict: progressing ? 'spared-progress' : 'redirect',
        errHash: errorHash, errClass: errorClass,
        err: rec.lastErr.slice(0, 200), cwd
      });
    }

    if (!progressing) {
      rec.fired = true;
      hint = '[LOOP GUARD / TE-ZCode] Инструмент "' + tool + '" вернул ту же ошибку ' +
        rec.count + ' раз подряд. Смени гипотезу и проверь её до следующей правки. ' +
        'Последняя ошибка: ' + rec.lastErr.slice(0, 160);
    }
  });

  if (hint) L.outputContext('PostToolUseFailure', hint);
  L.safeExit();
}

if (require.main === module) {
  try { main(); } catch (e) { L.safeExit(); }
}

module.exports = { main };
