# TE-ZCode

[Русская версия](README.md)

TE-ZCode is a local extension for ZCode that helps a coding agent spend less context on re-reading files, rediscovering known mistakes, and restoring state after a conversation is compacted. The project adapts ideas from [microsoft/TokenEconomizer](https://github.com/microsoft/TokenEconomizer) for ZCode, but it is not an official Microsoft project.

## Features

- storage of verified project facts and drafts that require confirmation;
- a soft list of tools that should not be used in a specific project;
- detection of repeating failures with a hint to change approach;
- **full shell parser** for `pretool`: parsing of Bash/PowerShell/CMD commands, pipes, redirects, heredocs (a quoted body is a literal, in an unquoted body only command substitutions are analyzed), and substitutions; detection of whole-dump operations (`jq .`, `sqlite3 .dump`, `cat`, `awk 1`, `sed p`, base64 and others), filtered and bounded aggregate (`wc -l`, `grep -c`, scalar `SELECT count(*)` without `GROUP BY`). On a large input, filtered output without a proven byte/line bound is blocked; only exact `head`/`tail` and bounded aggregate are allowed;
- **`utilHint`** in `trace.js`: recommends specific CLI utilities (`jq`, `yq`, `htmlq`, `sqlite3`, `pdftotext`, `pandoc`) when a large file is read;
- optional blocking of wasteful calls via `enforce` with a retry mechanism: the second and subsequent attempts pass for the same tool, normalized command, and complete set of candidate paths, provided there is a stable session ID and the retry state is saved successfully;
- optional local tracing of errors and fact suggestions via `consolidate`;
- optional SQLite storage with full-text search, session journal, and a compact state block;
- separate optional logging of user prompts;
- explicitly enabled rotation of old JSONL traces with archiving of every line before the source is removed.

## Safe profile

**Everything is off by default.** Without a local `config.json` containing `"enabled": true`, the hooks exit without creating any runtime data. In addition, `traceEnabled`, `debug`, `storeEnabled`, `promptLogEnabled`, `enforce`, and `pruneSessionsFiles` are off by default.

A corrupted or unreadable config does not enable data collection through defaults: the hooks get `enabled:false` and `configError:true`. This is not a consent mechanism for installation: before installing the hooks the user must consciously choose the required settings.

## Requirements

- Node.js 22.5 or newer;
- ZCode with configuration hook support;
- for SQLite, the built-in `node:sqlite` with FTS5 and the `porter` and `trigram` tokenizers;
- no external npm dependencies.

Core features and tests do not require SQLite. `store.available()` verifies that an in-memory schema is actually created, not merely that the module exists. Depending on the Node.js version and build, the module may require an experimental flag; when SQLite is unavailable, the corresponding commands fail with an error and the hooks neither create a database nor break the run. SQLite tests run full scenarios only when the runtime capabilities are confirmed; otherwise they verify safe degradation.

## Install from a clone

Replace the placeholder with the public URL of your repository:

```bash
git clone https://github.com/GinsengYamaker/te-zcode.git te-zcode
cd te-zcode
npm install --offline --ignore-scripts --no-audit --no-fund --package-lock=false
node bin/te.js status
```

Installation downloads no third-party packages and creates no lockfile. For a global `te-zcode` command you can additionally run `npm link --offline --ignore-scripts --no-audit --no-fund --package-lock=false`. The current npm 12.2.1 excludes `package-lock.json` and `npm-shrinkwrap.json` from a tarball even when they are listed in `files`, so no `npm ci` scenario is claimed for a published tarball. Before installing the hooks, read [SECURITY.md](SECURITY.md) and [PRIVACY.md](PRIVACY.md).

## Runtime directory

By default data is stored in `~/.zcode/te`. A separate directory is set with an absolute path via `TE_ZCODE_ROOT`:

```bash
export TE_ZCODE_ROOT="<absolute-path-to-runtime>"
```

```powershell
$env:TE_ZCODE_ROOT = "<absolute-path-to-runtime>"
```

Do not point the runtime into a public clone. Copy `config.example.json` to `config.json` inside the runtime directory and explicitly enable only the features you need. Restart ZCode after changing hooks or configuration.

Projects and sessions are distinguished by full SHA-256 identities. Different projects with the same `session_id` do not share loop state. The file name format is not compatible with older personal runtime directories; old data is not migrated automatically.

Project identity uses native realpath for existing local components, so the registered case of names is tracked per directory without a drive-wide cache. UNC paths are computed lexically without touching SMB. User-created symlink/junction components are not resolved: different project inputs are not merged. System aliases are the opposite case and do collapse to one directory: on macOS `/tmp`, `/var` and `/etc` are symlinks to `/private/...`, and a Windows short name (`GINSEN~1`) and the long name point to the same folder. For a non-existent tail, the nearest existing ancestor is canonicalized, and the case of unknown components is preserved. On a case-insensitive filesystem, different spellings of one regular directory get the same slug; on a case-sensitive filesystem, `Data` and `data` get different slugs. Behavior depends on the actual filesystem and is not emulated by tests on another OS.

In `canonicalProject` (Windows), paths starting with `/` are rejected as ambiguous between MSYS and native Windows: a single `/c/Users` may mean different projects. Use native Windows `C:/...`, `C:\...`, or relative paths. In `pretool`, MSYS drive-letter paths (`/c/...`) and `/tmp` are converted via `msysPath`, and Windows backslashes are normalized to forward slashes before shell parsing (preserving shell escaping). Local extended drive paths `\\?\C:\...` are supported without dot segments; UNC and extended UNC are rejected in `pretool`. No external processes or `cygpath.exe` are invoked.

## Configuration

| Option | Example | Purpose |
|---|---:|---|
| `enabled` | `false` | Master switch; hooks need an explicit `true` to run. |
| `traceEnabled` | `false` | JSONL tracing of calls and failures. |
| `debug` | `false` | Additional diagnostic `hook.log`. |
| `storeEnabled` | `false` | SQLite, search, journal, and compact state. |
| `promptLogEnabled` | `false` | Permission to store prompts; SQLite additionally requires the store. |
| `enforce` | `false` | `PreToolUse` checks with possible DENY. |
| `pruneSessionsFiles` | `false` | Removal of old traces after archiving; forbidden by default. |
| `loopThreshold` | `3` | Repeats of one error before the guard hints. |
| `maxContextChars` | `10000` | Maximum characters of SessionStart context added. |
| `consolidateDays` | `14` | Analysis window for repeating failures. |
| `minSessionsForFact` | `2` | Minimum number of sessions to suggest a fact. |
| `maxSessionsFiles` | `100` | Trace cap when rotation is explicitly enabled. |
| `sessionGraceMs` | `3600000` | Minimum trace age before rotation. |
| `debugMaxLines` | `20000` | Guideline for diagnostic log rotation. |
| `debugKeepFiles` | `5` | Number of archived diagnostic logs. |
| `enforceMinBytes` | `300` | Threshold for text data in `enforce`. |
| `enforceBinaryMinBytes` | `0` | Zero means binary formats are checked regardless of size. |

### How to enable sensitive features

- `traceEnabled:true` stores paths, commands, errors, and short event previews.
- `storeEnabled:true` together with `enabled:true` allows a local SQLite database. `open()` itself does not create a database until both flags are literal `true`.
- `promptLogEnabled:true` without the store saves nothing. With `enabled`, prompt log, and store, every non-service prompt is stored in the journal, and prompts of 20 characters or more are additionally indexed into both FTS indexes.
- `enforce:true` may block a call. The second and subsequent identical calls are allowed only for the same tool, normalized command, and complete set of candidate paths, with a non-empty stable session ID after trim and a successfully saved retry state. The SID is normalized with `trim()` before hashing and tracing. Retry records last 24 hours; after the TTL the counter starts over. If any candidate path cannot be resolved, the state is empty/corrupted, or the parser reports an error, automatic retry is disabled. A parse error, invalid numeric config, and an internal error with `enforce` explicitly enabled produce a conservative DENY. On a file of 100,000 bytes or more, filtered/unknown/whole output without a proven bound gets DENY; only exact direct `head`/`tail`/`Get-Content` with a scanner and bounded aggregate (`wc`, `grep -c`, scalar `SELECT count(*)` without `GROUP BY`) are allowed. A transforming pipeline does not inherit the byte bound of the source file. `head`/`tail -z` use a NUL-delimited scanner; auxiliary pattern files (`grep -f`) are checked separately. SQLite accepts only a simple single statement with an explicit classification; composite statements and output/format options get a conservative DENY. `grep`/`rg` options are parsed case-sensitively; context/transforming and unknown options get a conservative DENY. Transforming `cat` options are forbidden, and Bash `$(<file)` is checked as a whole read. In CMD, single quotes do not hide commands, and double quotes keep metacharacters as literals. A separately missing file (`ENOENT`/`ENOTDIR`) in `Read` gets `sizeUnknown` and is skipped; an existing but unsafe/UNC/non-regular path gets a conservative DENY. This is an advisory check, not a sandbox and not a security boundary.
- `pruneSessionsFiles:true` allows removal of old traces only after a successful archive. Check `maxSessionsFiles` and `sessionGraceMs` before enabling it.

## Commands

`te-zcode` below can be replaced with `node bin/te.js`.

### Installation and status

| Command | Action |
|---|---|
| `te-zcode status [--dir <directory>]` | Show config, facts, logs, and registered hooks. |
| `te-zcode install-user` | Register hooks in the user config. Back up the config before running. |
| `te-zcode uninstall-user` | Remove only recognized TE hooks; foreign hooks and global settings are preserved. |
| `te-zcode install [--dir <directory>]` | Register hooks in the project `.zcode/config.json`. |
| `te-zcode uninstall [--dir <directory>]` | Remove TE hooks from a project. |
| `te-zcode on` / `te-zcode off` | Explicitly enable/disable the extension in the runtime config. |

Install/uninstall perform a read-modify-write under a lock, create a `.bak`, and write the config via a temporary file plus rename. An empty or corrupted existing JSON stops the operation without overwriting it. New TE hooks carry the `--te-zcode-hook` marker; a foreign file named `trace.js` or `stop.js` is not considered a TE hook by itself. Installer service args markers preserve an empty event that existed before installation; a repeated install does not change that original state.

### Project facts

| Command | Action |
|---|---|
| `te-zcode facts [--dir <directory>]` | Show facts; a missing file is created as a template. |
| `te-zcode facts-add "<text>" [--draft] [--dir <directory>]` | Add a verified fact or draft. |
| `te-zcode facts-confirm <N> [--dir <directory>]` | Confirm the draft under number `N`. |
| `te-zcode consolidate [--apply] [--days N] [--dir <directory>]` | Find repeating failures; `--apply` adds drafts. |

For the directory, an explicit `--dir` is recommended: then the fact text or the `--apply` flag will not be mistaken for a path. Drafts are not verified knowledge.

### SQLite storage

The commands require `enabled:true`, `storeEnabled:true`, and available FTS5 tokenizers. The store API also rejects an empty `session_id` for journal/index/state and session search; project search remains available without an ID.

| Command | Action |
|---|---|
| `te-zcode store` | Show the database and statistics. |
| `te-zcode index <file> --sid <ID>` | Index a local file into the specified session. |
| `te-zcode index - --sid <ID>` | Index text from stdin into the specified session. |
| `te-zcode search "<query>" [--session\|--project] [--limit N] [--sid ID]` | Search; session scope and limit 10 by default. Session scope needs a non-empty `--sid`; `--project` needs no ID. |
| `te-zcode state --sid <ID>` | Show the compact state of the current session. |
| `te-zcode journal [N] --sid <ID>` | Show the latest events or record `N` only within the specified session and project. |

`index` does not download URLs. The session ID is passed via `--sid` or `ZCODE_SESSION_ID`; it is required for `index`, `state`, `journal`, and session search, and cannot be empty. This prevents a shared bucket with `session_id=''` and reading data from another session.

### Diagnostics and cleanup

| Command | Action |
|---|---|
| `te-zcode events [filter]` | Show the event archive. |
| `te-zcode loop-clear <session-id>` | Delete the loop state of the specified session in the **current project** and its `.bak`. The same SID in another project is not affected. An empty SID is rejected. |
| `te-zcode loop-clear --all` | Explicitly delete all own hashed loop states, pretool retry states, and their `.bak` files across all projects. Foreign files are not deleted. Without `--all`, mass cleanup does not run. |
| `te-zcode log [N or filter]` | Show the diagnostic log. |
| `te-zcode log-clear` | Delete the current `hook.log`. |

Cleanup is irreversible by TE-ZCode means. Save the copy you need first.

## Tests

```bash
npm install --offline --ignore-scripts --no-audit --no-fund --package-lock=false
npm test        # unit + integration + privacy
npm run check   # node --check for all modules + the same test set
```

Tests use `node:test`, temporary `HOME`/`TE_ZCODE_ROOT`, and synthetic session IDs. Test scenarios make no network requests and do not use the personal runtime; UNC project identity is computed lexically without touching SMB. CI is configured for Windows and Linux on Node.js 22.5, 22, and 24. macOS is not part of CI: GitHub runners for it are not reliably available. The code has been run on macOS manually, but there is no automated check.

## Differences from microsoft/TokenEconomizer

TE-ZCode is a separate Node.js/ZCode implementation with a different facts format, JSONL/SQLite storage, and configuration. No compatibility with upstream is claimed. Attribution and the upstream MIT notice are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Privacy and license

Only sources, documentation, tests, and anonymized examples should be committed to the repository. Runtime config, facts, JSONL, state, logs, SQLite/WAL/SHM, archives, and backups must not be published. `.gitignore` does not replace checking `git status`, `git diff --cached`, and file contents. Details are in [PRIVACY.md](PRIVACY.md).

The code is distributed under MIT; see [LICENSE](LICENSE).
