'use strict';
// PostToolUse: локальная трасса, сегменты проверки и необязательные подсказки.
// Вызовов модели и сетевых запросов нет.

const fs = require('fs');
const path = require('path');
const L = require('./lib.js');

function main() {
  const input = L.readStdin();
  if (!input) L.safeExit();
  const cfg = L.loadConfig();
  if (!cfg.enabled || (!cfg.traceEnabled && cfg.storeEnabled !== true)) L.safeExit();
  L.ensureDirs();

  const tool = input.tool_name || input.toolName || 'unknown';
  const cwd = input.cwd || process.env.ZCODE_PROJECT_DIR || '';
  const sid = input.session_id || process.env.ZCODE_SESSION_ID || '';
  if (!cwd || !sid) L.safeExit();

  const toolInput = input.tool_input || input.toolInput || {};
  const ok = !(input.tool_response && input.tool_response.isError === true);
  const readPath = L.readPathOf(tool, toolInput);
  const command = L.commandOf(tool, toolInput);
  const verification = L.isVerification(command);
  const stateFile = L.loopStateFile(cwd, sid);
  let sliceHint = '';

  if (readPath) {
    const base = path.basename(readPath);
    sliceHint = L.mutateState(stateFile, state => {
      state.reads = state.reads || {};
      const rec = state.reads[readPath] || { calls: 0, lines: 0, hinted: false };
      const range = L.readRange(toolInput);
      rec.calls += 1;
      rec.lines += range.limit || 400;
      state.reads[readPath] = rec;
      if (rec.hinted || rec.calls < 8) return '';
      rec.hinted = true;
      return '[TE-ZCode] Файл "' + base + '" прочитан ' + rec.calls +
        ' раз за эту сессию. Найди текст через Grep, затем прочитай небольшой диапазон через Read и используй Edit.';
    }) || '';
  }

  // ---- utilHint: рекомендация CLI-утилит вместо ручного чтения ----
  let utilHint = '';
  let utilWhy = 'noTarget';
  try {
    const uReadPath = L.readPathOf(tool, toolInput);
    const uCmd = L.commandOf(tool, toolInput);
    const uBase = uReadPath ? (String(uReadPath).split(/[\\/]/).filter(Boolean).pop() || uReadPath) : '';

    utilHint = L.mutateState(stateFile, (ust) => {
      if (ust.utilHinted) { utilWhy = 'alreadyHintedThisSession'; return ''; }
      if (!uReadPath && !uCmd) { utilWhy = 'notReadNotShell'; return ''; }

      const isToolOutputLog = (p) => {
        const s = String(p || '').replace(/\\/g, '/').toLowerCase();
        return /\/temp\/zcode-[a-z0-9-]+\//.test(s) && /-(stdout|stderr)\.log$/.test(s);
      };

      // Размер файла с разрешением относительных путей от cwd и cd в команде.
      const sizeOf = (p, cmd) => {
        let raw = String(p || '');
        const home = process.env.HOME || process.env.USERPROFILE || '';
        if (home) {
          if (raw === '~') raw = home;
          else if (raw.startsWith('~/') || raw.startsWith('~\\')) raw = home + '/' + raw.slice(2);
          raw = raw.replace(/^\$HOME\b/, home).replace(/^\$\{HOME\}/, home);
        }
        if (cwd) {
          raw = raw.replace(/^\$PWD(?=\/|\\|$)/, cwd)
            .replace(/^\$\{PWD\}/, cwd)
            .replace(/^\$\(pwd\)/, cwd)
            .replace(/^`pwd`/, cwd);
        }
        raw = raw.replace(/\\ /g, ' ');
        const cands = [raw];
        if (raw === '/tmp' || raw.startsWith('/tmp/')) {
          const tp = require('os').tmpdir().replace(/[\\/]+$/, '');
          cands.unshift(tp + (raw === '/tmp' ? '' : '/' + raw.slice(5)));
        }
        const w = raw.match(/^\/([a-zA-Z])\/(.*)$/);
        if (w) cands.push(w[1].toUpperCase() + ':/' + w[2]);
        if (!/^([a-zA-Z]:[\\/]|[\\/])/.test(raw)) {
          const dirs = [];
          if (cwd) dirs.push(cwd);
          const re = /\bcd\s+("[^"]+"|'[^']+'|[^\s&;|]+)/g;
          let cm;
          while ((cm = re.exec(String(cmd || '')))) {
            const d = cm[1].replace(/^["']|["']$/g, '');
            const dw = d.match(/^\/([a-zA-Z])\/(.*)$/);
            if (dw) dirs.push(dw[1].toUpperCase() + ':/' + dw[2]);
            else if (/^[a-zA-Z]:[\\/]/.test(d)) dirs.push(d);
          }
          for (const d of dirs) cands.push(String(d).replace(/[\\/]+$/, '') + '/' + raw);
        }
        for (const c of cands) {
          try { return fs.statSync(c).size; } catch (e) {}
        }
        return null;
      };

      // 1) Read целого файла данных
      if (uReadPath) {
        if (isToolOutputLog(uReadPath)) { utilWhy = 'toolOutputLog'; return ''; }
        const ext = (String(uReadPath).toLowerCase().match(/\.[a-z0-9]+$/) || [''])[0];
        const rng = L.readRange(toolInput);
        const wholeish = !rng.limit || rng.limit >= 200;
        const alt = {
          '.json': 'jq -c ".field" file', '.jsonl': 'jq -c ".field" file', '.ndjson': 'jq -c "..." file',
          '.yaml': 'yq ".field" file', '.yml': 'yq ".field" file',
          '.html': 'htmlq "table tr" -a href', '.htm': 'htmlq "sel" -a href',
          '.xml': 'rg -o "<tag>[^<]*" file',
          '.csv': 'rg "pattern" file',
          '.sqlite': 'sqlite3 db.sqlite "SELECT ..."', '.db': 'sqlite3 db "SELECT ..."',
          '.pdf': 'pdftotext -layout file -', '.docx': 'pandoc file -t markdown',
          '.odt': 'pandoc file -t markdown', '.epub': 'pandoc file -t markdown'
        }[ext];
        if (!alt) { utilWhy = 'extNotInList:' + (ext || 'none'); return ''; }
        if (!wholeish) { utilWhy = 'partialRead(limit=' + rng.limit + ')'; return ''; }
        const minB = Number(cfg.enforceMinBytes) || 300;
        const isBin = /\.(pdf|docx|odt|epub|sqlite|db)$/.test(ext);
        if (!isBin) {
          const sz = sizeOf(uReadPath, '');
          if (sz === null) { utilWhy = 'sizeUnknown'; return ''; }
          if (sz < minB) { utilWhy = 'smallFile(' + sz + 'B)'; return ''; }
        }
        ust.utilHinted = true;
        utilWhy = 'firedRead';
        return '[TE-ZCode / утилита вместо чтения] "' + uBase + '" прочитан в контекст целиком. ' +
          'Используй CLI для нужных данных: ' + alt + '. ' +
          'В контекст — ответ утилиты, а не файл.';
      }

      // 2) Bash: cat/type/Get-Content целого файла данных
      const cmdScan = (() => {
        const lines = String(uCmd || '').split(/\r?\n/);
        const keep = [];
        let mk = null;
        for (const ln of lines) {
          if (mk) { if (ln.trim() === mk) mk = null; continue; }
          keep.push(ln);
          const h = ln.match(/<<-?\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z_][A-Za-z0-9_]*))/);
          if (h) mk = h[1] || h[2] || h[3];
        }
        return keep.join('\n');
      })();
      const DATA_EXT = 'jsonl|ndjson|json|ya?ml|html?|xml|csv|sqlite|db|docx|doc|odt|epub|pdf|log';
      const cmdRe = new RegExp(
        '\\b(?:cat|type|Get-Content|gc)\\s+(?:-{1,2}[A-Za-z]*\\s+)*<?\\s*' +
        '(?:"([^"]+\\.(?:' + DATA_EXT + '))"' +
        "|'([^']+\\.(?:" + DATA_EXT + "))'" +
        '|((?:[^\\s"\'|>]|\\\\ )+\\.(?:' + DATA_EXT + ')))',
        'i');
      const mm = String(cmdScan).match(cmdRe);
      const m = mm ? [mm[0], null, mm[1] || mm[2] || mm[3]] : null;
      if (m && !isToolOutputLog(m[2])) {
        const szB = sizeOf(m[2], cmdScan);
        const piped = /\|\s*(jq|yq|htmlq|rg|head|tail|wc|grep|sqlite3|pdftotext|pandoc)\b/i.test(String(cmdScan));
        if (piped) { utilWhy = 'pipedToHelper'; return ''; }
        if (szB === null) { utilWhy = 'sizeUnknown'; return ''; }
        if (szB < (Number(cfg.enforceMinBytes) || 300)) {
          utilWhy = 'smallFile(' + szB + 'B)'; return '';
        }
        ust.utilHinted = true;
        utilWhy = 'firedBash';
        return '[TE-ZCode / утилита вместо чтения] Командой целиком выводится ' + m[2] +
          '. jq / yq / htmlq / rg дают нужный кусок без всего файла в контексте.';
      }
      utilWhy = 'shellNoMatch';
      return '';
    }) || '';
  } catch (e) {
    utilWhy = 'error:' + ((e && e.message) || String(e)).slice(0, 120);
  }

  if (verification) {
    L.mutateState(stateFile, state => {
      state.keys = state.keys || {};
      state.verifSeq = (state.verifSeq || 0) + 1;
      state.verifCount = (state.verifCount || 0) + 1;
      for (const key of Object.keys(state.keys)) {
        state.keys[key].fired = false;
        state.keys[key].count = 0;
      }
    });
  }

  // Журнал SQLite включается явно и не требуется для JSONL-трасс.
  if (cfg.storeEnabled === true) {
    try {
      const S = require('./store.js');
      if (S.available()) {
        const name = String(tool).toLowerCase();
        if (['write', 'edit', 'multiedit', 'notebookedit'].includes(name)) {
          const file = toolInput.file_path || toolInput.filePath || toolInput.path || '';
          if (file) S.journal(cwd, sid, { kind: 'edit', tool, path: file, ok });
        } else if (command) {
          S.journal(cwd, sid, {
            kind: 'cmd', tool, key: S.canonCmd(command), ok,
            exit_code: L.exitCodeOf(input.tool_response),
            bytes: Buffer.byteLength(JSON.stringify(input.tool_response || ''))
          });
        }
      }
    } catch (e) { /* хранилище не должно ломать ход */ }
  }

  if (cfg.traceEnabled) {
    let preview = '';
    try { preview = JSON.stringify(input.tool_response).slice(0, 200); } catch (e) { /* игнорируем */ }
    L.appendJsonl(L.sessionTraceFile(cwd, sid), {
      ts: L.nowIso(), ev: 'tool', tool, ok, preview, cwd,
      ...(verification ? { verif: command.slice(0, 160) } : {})
    });
  }

  const hints = [];
  if (sliceHint) {
    if (cfg.traceEnabled) L.appendJsonl(L.sessionTraceFile(cwd, sid), { ts: L.nowIso(), ev: 'slice-hint', file: readPath, cwd });
    hints.push(sliceHint);
  }
  if (utilHint) {
    if (cfg.traceEnabled) L.appendJsonl(L.sessionTraceFile(cwd, sid), { ts: L.nowIso(), ev: 'util-hint', cwd });
    hints.push(utilHint);
  }
  L.debugLog(cfg, 'trace', {
    sid, tool, read: readPath || '',
    utilHint: utilHint ? 'YES' : 'no', utilWhy,
    sliceHint: sliceHint ? 'YES' : 'no',
    verif: verification ? 'YES' : 'no', out: hints.length ? 'hint' : 'silent'
  });
  if (hints.length) L.outputContext('PostToolUse', hints.join('\n\n'));
  L.safeExit();
}

if (require.main === module) {
  try { main(); }
  catch (e) {
    try { L.debugLog(L.loadConfig(), 'trace:ERROR', { err: e && e.message ? e.message : String(e) }); } catch (ignored) { /* игнорируем */ }
    L.safeExit();
  }
}

module.exports = { main };
