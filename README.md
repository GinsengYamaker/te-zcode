# TE-ZCode

[English version](README.en.md)

TE-ZCode — локальное расширение для ZCode, которое помогает coding-агенту меньше тратить контекст на повторное чтение, известные ошибки и восстановление состояния после сжатия диалога. Проект адаптирует идеи [microsoft/TokenEconomizer](https://github.com/microsoft/TokenEconomizer) для ZCode, но не является официальным проектом Microsoft.

## Возможности

- хранение проверенных фактов о проекте и черновиков, требующих подтверждения;
- мягкий список инструментов, которые не стоит использовать в конкретном проекте;
- обнаружение повторяющихся сбоев и подсказка сменить подход;
- **полный shell parser** для `pretool`: разбор Bash/PowerShell/CMD команд, пайпов, redirects, heredoc (quoted body — литерал, в unquoted body анализируются только командные подстановки), подстановок; детектирование whole-dump (`jq .`, `sqlite3 .dump`, `cat`, `awk 1`, `sed p`, base64 и др.), filtered и bounded aggregate (`wc -l`, `grep -c`, scalar `SELECT count(*)` без `GROUP BY`). На большом входе filtered без доказанной byte/line-границы блокируется; разрешены только точные `head`/`tail` и bounded aggregate;
- **`utilHint`** в `trace.js`: рекомендация конкретных CLI-утилит (`jq`, `yq`, `htmlq`, `sqlite3`, `pdftotext`, `pandoc`) при чтении больших файлов;
- необязательная блокировка неэкономных вызовов через `enforce` с retry-механизмом: вторая и последующие попытки проходят для того же tool, normalized command и полного набора candidate paths при stable session ID и успешном сохранении retry-state;
- необязательная локальная трассировка ошибок и предложение фактов через `consolidate`;
- необязательное SQLite-хранилище с полнотекстовым поиском, журналом сессии и блоком состояния после compact;
- отдельное необязательное журналирование запросов пользователя;
- явно включаемая ротация старых JSONL-трасс с архивированием всех строк перед удалением источника.

## Безопасный профиль

**По умолчанию всё выключено.** Без локального `config.json` с `"enabled": true` hooks завершаются без создания runtime-данных. Дополнительно по умолчанию выключены `traceEnabled`, `debug`, `storeEnabled`, `promptLogEnabled`, `enforce` и `pruneSessionsFiles`.

Повреждённый или нечитаемый config не включает сбор данных по умолчаниям: hooks получают `enabled:false` и `configError:true`. Это не механизм согласия на installation: перед установкой hooks пользователь должен осознанно выбрать нужные настройки.

## Требования

- Node.js 22.5 или новее;
- ZCode с поддержкой configuration hooks;
- для SQLite — встроенный `node:sqlite` с FTS5 и токенизаторами `porter` и `trigram`;
- внешних npm-зависимостей нет.

Базовые функции и тесты не требуют SQLite. `store.available()` проверяет фактическое создание in-memory схемы, а не только наличие модуля. В зависимости от версии и сборки Node.js модуль может требовать experimental flag; при недоступности SQLite соответствующие команды завершаются с ошибкой, а hooks не создают базу и не ломают ход. SQLite-тесты выполняют полные сценарии только при подтверждённых возможностях runtime, иначе проверяют безопасную деградацию.

## Установка из клона

Замени заполнитель на публичный URL своего репозитория:

```bash
git clone https://github.com/GinsengYamaker/te-zcode.git te-zcode
cd te-zcode
npm install --offline --ignore-scripts --no-audit --no-fund --package-lock=false
node bin/te.js status
```

Установка не загружает сторонние пакеты и не создаёт lockfile. Для глобальной команды `te-zcode` можно дополнительно выполнить `npm link --offline --ignore-scripts --no-audit --no-fund --package-lock=false`. Текущий npm 12.2.1 исключает `package-lock.json` и `npm-shrinkwrap.json` из tarball даже при перечислении в `files`, поэтому сценарий `npm ci` для опубликованного tarball не заявляется. Перед установкой hooks прочитай [SECURITY.md](SECURITY.md) и [PRIVACY.md](PRIVACY.md).

## Runtime-каталог

По умолчанию данные находятся в `~/.zcode/te`. Отдельный каталог задаётся абсолютным путём через `TE_ZCODE_ROOT`:

```bash
export TE_ZCODE_ROOT="<абсолютный-путь-к-runtime>"
```

```powershell
$env:TE_ZCODE_ROOT = "<абсолютный-путь-к-runtime>"
```

Не направляй runtime в публичный клон. Скопируй `config.example.json` в `config.json` внутри runtime-каталога и явно включи только нужные функции. После изменения hooks или конфигурации перезапусти ZCode.

Проекты и сессии различаются полными SHA-256-идентификаторами. Разные проекты с одинаковым `session_id` не используют общий loop-state. Формат имён не совместим со старыми личными runtime-каталогами; миграция старых данных не выполняется автоматически.

Project identity использует native realpath для существующих локальных компонентов, поэтому зарегистрированный регистр имён учитывается отдельно для каждого каталога без drive-wide cache. UNC вычисляется лексически без обращения к SMB. Пользовательские symlink/junction-компоненты не разрешаются: разные проектные входы не склеиваются. Системные псевдонимы ОС, наоборот, приводятся к одному каталогу: на macOS `/tmp`, `/var` и `/etc` — симлинки на `/private/...`, а короткое имя Windows (`GINSEN~1`) и длинное указывают на одну папку. Для несуществующего хвоста канонизируется ближайший существующий предок, а регистр неизвестных компонентов сохраняется. На case-insensitive FS разные написания одного обычного каталога получают один slug; на case-sensitive FS разные `Data` и `data` получают разные slug. Поведение зависит от фактической FS и не эмулируется тестами на другой ОС.

В `canonicalProject` (Windows) пути, начинающиеся с `/`, отклоняются как неоднозначные между MSYS и native Windows: один `/c/Users` может означать разные проекты. Используй native Windows `C:/...`, `C:\...` или относительные пути. В `pretool` MSYS drive-letter пути (`/c/...`) и `/tmp` конвертируются через `msysPath`, а Windows backslash нормализуется в forward slash перед shell-парсингом (с сохранением shell-экранирования). Локальные extended drive paths `\\?\C:\...` поддерживаются без dot-сегментов; UNC и extended UNC в `pretool` отклоняются. Внешние процессы и `cygpath.exe` не вызываются.

## Конфигурация

| Параметр | Пример | Назначение |
|---|---:|---|
| `enabled` | `false` | Общий выключатель; для работы hooks нужен явный `true`. |
| `traceEnabled` | `false` | JSONL-трассировка вызовов и сбоев. |
| `debug` | `false` | Дополнительный диагностический `hook.log`. |
| `storeEnabled` | `false` | SQLite, поиск, журнал и compact-state. |
| `promptLogEnabled` | `false` | Разрешение сохранять запросы; для SQLite дополнительно нужен store. |
| `enforce` | `false` | Проверки `PreToolUse` с возможным DENY. |
| `pruneSessionsFiles` | `false` | Удаление старых трасс после архивирования; по умолчанию запрещено. |
| `loopThreshold` | `3` | Повторов одной ошибки до подсказки guard. |
| `maxContextChars` | `10000` | Максимум символов добавляемого SessionStart-контекста. |
| `consolidateDays` | `14` | Окно анализа повторяющихся сбоев. |
| `minSessionsForFact` | `2` | Минимум сессий для предложения факта. |
| `maxSessionsFiles` | `100` | Кап трасс при явно включённой ротации. |
| `sessionGraceMs` | `3600000` | Минимальный возраст трассы перед ротацией. |
| `debugMaxLines` | `20000` | Ориентир ротации diagnostic log. |
| `debugKeepFiles` | `5` | Число архивных diagnostic logs. |
| `enforceMinBytes` | `300` | Порог текстовых данных для `enforce`. |
| `enforceBinaryMinBytes` | `0` | Ноль означает проверку бинарных форматов независимо от размера. |

### Как включать чувствительные функции

- `traceEnabled:true` сохраняет пути, команды, ошибки и короткие preview событий.
- `storeEnabled:true` вместе с `enabled:true` разрешает локальную SQLite-базу. Сам `open()` не создаёт базу, пока оба флага не равны буквальному `true`.
- `promptLogEnabled:true` без store ничего не сохраняет. При `enabled`, prompt log и store каждый не-служебный запрос сохраняется в journal, а запрос длиной 20 символов или больше дополнительно индексируется в оба FTS-индекса.
- `enforce:true` может блокировать вызов. Второй и последующие идентичные вызовы разрешаются только для того же tool, normalized command и полного набора candidate paths, при непустом после trim stable session ID и успешно сохранённом retry-state. SID нормализуется через `trim()` до hash и trace. Записи retry действуют 24 часа; после TTL счётчик начинается заново. Если часть candidate paths не разрешена, state пуст/повреждён или parser вернул ошибку, автоматический retry отключён. Ошибка разбора, invalid numeric config и внутренняя ошибка при явно включённом `enforce` дают conservative DENY. На файле от 100 000 байт filtered/unknown/whole без доказанной границы получают DENY; разрешены только точные direct `head`/`tail`/`Get-Content` с scanner и bounded aggregate (`wc`, `grep -c`, scalar `SELECT count(*)` без `GROUP BY`). Преобразующий pipeline не наследует byte bound исходного файла. `head`/`tail -z` используют NUL-delimited scanner; auxiliary pattern files (`grep -f`) проверяются отдельно. SQLite accepts только простой одиночный statement с явной классификацией; composite statements и output/format options получают conservative DENY. Опции `grep`/`rg` разбираются case-sensitive; context/transforming и неизвестные опции получают conservative DENY. Transforming-опции `cat` запрещены, а Bash `$(<file)` проверяется как whole read. В CMD одиночные кавычки не скрывают команды, а double quotes сохраняют метасимволы как литералы. Отдельно отсутствующий файл (`ENOENT`/`ENOTDIR`) в `Read` получает `sizeUnknown` и пропускается; существующий, но unsafe/UNC/non-regular путь получает conservative DENY. Это advisory-проверка, не sandbox и не граница безопасности.
- `pruneSessionsFiles:true` разрешает удаление старых трасс только после успешного архива. Перед включением проверь `maxSessionsFiles` и `sessionGraceMs`.

## Команды

`te-zcode` ниже можно заменить на `node bin/te.js`.

### Установка и состояние

| Команда | Действие |
|---|---|
| `te-zcode status [--dir <каталог>]` | Показать config, факты, логи и зарегистрированные hooks. |
| `te-zcode install-user` | Зарегистрировать hooks в user config. Перед запуском сохрани копию. |
| `te-zcode uninstall-user` | Удалить только распознанные TE-hooks; чужие hooks и глобальные настройки сохраняются. |
| `te-zcode install [--dir <каталог>]` | Зарегистрировать hooks в `.zcode/config.json` проекта. |
| `te-zcode uninstall [--dir <каталог>]` | Удалить TE-hooks из проекта. |
| `te-zcode on` / `te-zcode off` | Явно включить/выключить расширение в runtime config. |

Install/uninstall выполняют read-modify-write под lock, создают `.bak` и пишут config через temporary file + rename. Пустой или повреждённый существующий JSON останавливает операцию без перезаписи. Новые TE-hooks имеют маркер `--te-zcode-hook`; чужой файл с именем `trace.js` или `stop.js` сам по себе не считается TE-hook. Служебные args-маркеры установщика позволяют сохранить пустой event, существовавший до установки; повторная установка не меняет это исходное состояние.

### Факты проекта

| Команда | Действие |
|---|---|
| `te-zcode facts [--dir <каталог>]` | Показать факты; отсутствующий файл создаётся как шаблон. |
| `te-zcode facts-add "<текст>" [--draft] [--dir <каталог>]` | Добавить проверенный факт или черновик. |
| `te-zcode facts-confirm <N> [--dir <каталог>]` | Подтвердить черновик под номером `N`. |
| `te-zcode consolidate [--apply] [--days N] [--dir <каталог>]` | Найти повторяющиеся сбои; `--apply` добавляет черновики. |

Для каталога рекомендуется явный `--dir`: так текст факта или флаг `--apply` не будут ошибочно приняты как путь. Черновики не являются проверенными знаниями.

### SQLite-хранилище

Команды требуют `enabled:true`, `storeEnabled:true` и доступные FTS5-токенизаторы. Store API также отклоняет пустой `session_id` для journal/index/state и session-search; project-search остаётся доступен без ID.

| Команда | Действие |
|---|---|
| `te-zcode store` | Показать базу и статистику. |
| `te-zcode index <файл> --sid <ID>` | Проиндексировать локальный файл в указанной сессии. |
| `te-zcode index - --sid <ID>` | Проиндексировать текст из stdin в указанной сессии. |
| `te-zcode search "<запрос>" [--session|--project] [--limit N] [--sid ID]` | Поиск; по умолчанию session scope и limit 10. Для session нужен непустой `--sid`; `--project` не требует ID. |
| `te-zcode state --sid <ID>` | Показать compact-state текущей сессии. |
| `te-zcode journal [N] --sid <ID>` | Показать последние события или запись `N` только в указанной сессии и проекте. |

`index` не скачивает URL. Session ID передаётся через `--sid` или `ZCODE_SESSION_ID`; для `index`, `state`, `journal` и session-search он обязателен и не может быть пустым. Это исключает общий bucket с `session_id=''` и чтение данных другой сессии.

### Диагностика и очистка

| Команда | Действие |
|---|---|
| `te-zcode events [фильтр]` | Показать архив событий. |
| `te-zcode loop-clear <session-id>` | Удалить loop-state указанной сессии в **текущем проекте** и его `.bak`. Такой же SID в другом проекте не затрагивается. Пустой SID отклоняется. |
| `te-zcode loop-clear --all` | Явно удалить собственные hashed loop-state, pretool retry-state и их `.bak` во всех проектах. Чужие файлы не удаляются. Без `--all` массовая очистка не выполняется. |
| `te-zcode log [N или фильтр]` | Показать diagnostic log. |
| `te-zcode log-clear` | Удалить текущий `hook.log`. |

Очистка необратима средствами TE-ZCode. Сначала сохрани нужную копию.

## Тесты

```bash
npm install --offline --ignore-scripts --no-audit --no-fund --package-lock=false
npm test        # unit + integration + privacy
npm run check   # node --check для всех modules + тот же набор тестов
```

Тесты используют `node:test`, временные `HOME`/`TE_ZCODE_ROOT` и synthetic session ID. Тестовые сценарии не содержат сетевых запросов и не используют личный runtime; UNC project identity вычисляется лексически без обращения к SMB. CI настроен для Windows и Linux на Node.js 22.5, 22 и 24. macOS в CI не входит: раннеры GitHub для него недоступны стабильно. Код на macOS запускался вручную, но автоматической проверки нет.

## Отличия от microsoft/TokenEconomizer

TE-ZCode — отдельная Node.js/ZCode-реализация с другим форматом фактов, JSONL/SQLite-хранилища и конфигурации. Совместимость с upstream не заявляется. Атрибуция и upstream MIT-уведомление находятся в [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Приватность и лицензия

В репозиторий должны входить только исходники, документация, тесты и обезличенные примеры. Runtime config, факты, JSONL, state, логи, SQLite/WAL/SHM, архивы и backups не должны публиковаться. `.gitignore` не заменяет проверку `git status`, `git diff --cached` и содержимого файлов. Подробности — в [PRIVACY.md](PRIVACY.md).

Код распространяется по MIT; см. [LICENSE](LICENSE).
