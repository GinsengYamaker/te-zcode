'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { createWorkspace, payload, parseOutput, retryStateFiles, isolatedStatePath } = require('./helpers.js');

test('full pretool: shell parser detects jq whole dump', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'data.json');
  fs.writeFileSync(file, JSON.stringify({ a: 1, b: 2, c: 3 }));

  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `jq . ${file}` }
  });
  const result = workspace.runHook('pretool.js', input);
  const output = parseOutput(result);
  assert.ok(output, 'should produce output');
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /jq/);
});

test('full pretool: shell parser allows jq filtered', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'data.json');
  fs.writeFileSync(file, JSON.stringify({ a: 1, b: 2, c: 3 }));

  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `jq -c '.a' ${file}` }
  });
  const result = workspace.runHook('pretool.js', input);
  const output = parseOutput(result);
  assert.equal(output, null, 'filtered jq should pass');
});

test('full pretool: shell parser detects cat with pipe bypass attempt', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'data.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(100) }));

  // cat file | jq . — pipe to whole-dump jq should still block
  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `cat ${file} | jq .` }
  });
  const result = workspace.runHook('pretool.js', input);
  const output = parseOutput(result);
  assert.ok(output, 'cat | jq . should block');
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
});

test('full pretool: shell parser allows cat | jq filtered', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'data.json');
  fs.writeFileSync(file, JSON.stringify({ a: 1 }));

  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `cat ${file} | jq -c '.a'` }
  });
  const result = workspace.runHook('pretool.js', input);
  const output = parseOutput(result);
  assert.equal(output, null, 'cat | jq filtered should pass');
});

test('full pretool: sqlite dump detection', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'test.db');
  fs.writeFileSync(file, 'SQLite format 3\0' + 'x'.repeat(100));

  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `sqlite3 ${file} .dump` }
  });
  const result = workspace.runHook('pretool.js', input);
  const output = parseOutput(result);
  assert.ok(output, 'sqlite .dump should block');
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /sqlite3/);
});

test('full pretool: sqlite filtered query passes', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'test.db');
  fs.writeFileSync(file, 'SQLite format 3\0' + 'x'.repeat(100));

  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `sqlite3 ${file} "SELECT count(*) FROM items"` }
  });
  const result = workspace.runHook('pretool.js', input);
  const output = parseOutput(result);
  assert.equal(output, null, 'sqlite count query should pass');
});

test('full pretool: heredoc body is not parsed as command', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'data.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(100) }));

  // Quoted heredoc: body is literal, should NOT trigger
  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `cat <<'EOF'\ncat ${file}\nEOF` }
  });
  const result = workspace.runHook('pretool.js', input);
  const output = parseOutput(result);
  assert.equal(output, null, 'quoted heredoc body should not trigger');
});

test('full pretool: unquoted heredoc with command substitution is analyzed', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'data.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(100) }));

  // Unquoted heredoc: $(cat file) inside should be analyzed and blocked
  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `cat <<EOF\n$(cat ${file})\nEOF` }
  });
  const result = workspace.runHook('pretool.js', input);
  const output = parseOutput(result);
  assert.ok(output, 'unquoted heredoc with $(cat) should block');
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
});

test('full pretool: plain unquoted heredoc text is not parsed as a command', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'data.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(200000) }));

  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `cat <<EOF\ncat ${file}\nEOF` }
  });
  const output = parseOutput(workspace.runHook('pretool.js', input));
  assert.equal(output, null, 'plain heredoc text must not trigger a command check');
});

test('full pretool: heredoc with file argument after marker is blocked', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(200000) }));

  // cat <<EOF large.json — Bash reads the FILE argument, not just heredoc body.
  // stripHeredocs must preserve text after marker on the same line.
  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `cat <<EOF ${file}\nbody\nEOF` }
  });
  const result = workspace.runHook('pretool.js', input);
  const output = parseOutput(result);
  assert.ok(output, 'heredoc with file argument after marker should block');
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
});

test('full pretool: heredoc with semicolon and file after marker is blocked', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(200000) }));

  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `cat <<EOF; cat ${file}\nbody\nEOF` }
  });
  const result = workspace.runHook('pretool.js', input);
  const output = parseOutput(result);
  assert.ok(output, 'heredoc with semicolon and file should block');
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
});

test('full pretool: head -n 1 on huge file passes (sampling, not full read)', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'huge.json');
  // ~5 MB file with many small lines — sample would end mid-line
  const line = JSON.stringify({ data: 'x'.repeat(100) }) + '\n';
  let content = '';
  for (let i = 0; i < 50000; i++) content += line;
  fs.writeFileSync(file, content);

  const start = Date.now();
  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `head -n 1 ${file}` }
  });
  const result = workspace.runHook('pretool.js', input);
  const elapsed = Date.now() - start;
  const output = parseOutput(result);
  assert.equal(output, null, 'head -n 1 should pass (small output)');
  assert.ok(elapsed < 5000, `should be fast (sampling), took ${elapsed}ms`);
});

test('full pretool: head -n 100000 on huge file is blocked (large output)', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'huge.json');
  const line = JSON.stringify({ data: 'x'.repeat(100) }) + '\n';
  let content = '';
  for (let i = 0; i < 50000; i++) content += line;
  fs.writeFileSync(file, content);

  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `head -n 100000 ${file}` }
  });
  const result = workspace.runHook('pretool.js', input);
  const output = parseOutput(result);
  assert.ok(output, 'head -n 100000 should block (large output)');
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
});

test('full pretool: stderr redirect does not suppress stdout check', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'data.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(200000) }));

  // cat file 2>/dev/null — stderr redirect, stdout still outputs the file
  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `cat ${file} 2>/dev/null` }
  });
  const result = workspace.runHook('pretool.js', input);
  const output = parseOutput(result);
  assert.ok(output, 'cat with 2>/dev/null should still block (stdout not suppressed)');
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
});

test('full pretool: stdout redirect suppresses check', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'data.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(200000) }));

  // cat file >/dev/null — stdout redirect, output goes to file not context
  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `cat ${file} >/dev/null` }
  });
  const result = workspace.runHook('pretool.js', input);
  const output = parseOutput(result);
  assert.equal(output, null, 'cat with >/dev/null should pass (stdout redirected)');
});

test('full pretool: giant single-line file is blocked for head -n 1', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'single.json');
  // One giant line, 200KB, no newline
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(200000) }));

  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `head -n 1 ${file}` }
  });
  const result = workspace.runHook('pretool.js', input);
  const output = parseOutput(result);
  assert.ok(output, 'head -n 1 on giant single-line should block (line is 200KB)');
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
});

test('full pretool: tail -n +1 on giant single-line file is blocked', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'single.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(200000) }));

  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `tail -n +1 ${file}` }
  });
  const result = workspace.runHook('pretool.js', input);
  const output = parseOutput(result);
  assert.ok(output, 'tail -n +1 on giant single-line should block');
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
});

test('full pretool: Read with offset estimates from offset line', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'multi.json');
  // Line 1: small, Line 2: giant 200KB
  const line1 = JSON.stringify({ a: 1 }) + '\n';
  const line2 = JSON.stringify({ data: 'x'.repeat(200000) }) + '\n';
  fs.writeFileSync(file, line1 + line2);

  // Read offset=2, limit=1 — reads the giant second line
  const input = payload(workspace, {
    tool_name: 'Read',
    tool_input: { file_path: file, offset: 2, limit: 1 }
  });
  const result = workspace.runHook('pretool.js', input);
  const output = parseOutput(result);
  assert.ok(output, 'Read offset=2 limit=1 on giant line should block');
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
});

test('canonicalProject: slug identity follows filesystem case rules', t => {
  const L = require('../bin/lib.js');
  const workspace = createWorkspace(t);
  const upperDir = path.join(workspace.root, 'Data');
  const lowerDir = path.join(workspace.root, 'data');
  fs.mkdirSync(upperDir, { recursive: true });
  const sameDirectory = fs.existsSync(lowerDir);
  fs.mkdirSync(lowerDir, { recursive: true });

  const upperSlug = L.slugFor(upperDir);
  const lowerSlug = L.slugFor(lowerDir);
  // Решает фактическая ФС, а не имя платформы: APFS на macOS тоже бывает
  // case-insensitive, и тогда Data/data — один каталог с одним slug.
  if (sameDirectory) {
    assert.equal(upperSlug, lowerSlug, 'one directory on a case-insensitive filesystem must have one slug');
  } else {
    assert.notEqual(upperSlug, lowerSlug, 'distinct paths must have distinct slugs');
  }
});

test('normalizeCommandPaths: preserves shell escapes, converts path separators', t => {
  const { normalizeCommandPaths: fn } = require('../bin/pretool.js');
  const BS = String.fromCharCode(92);

  // Windows path separators -> forward slash
  const winPath = 'cat C:' + BS + 'Users' + BS + 'test' + BS + 'file.json';
  assert.equal(fn(winPath), 'cat C:/' + 'Users/test/file.json');

  // Shell escape: space — preserved
  const escapedSpace = 'cat my' + BS + ' file.json';
  assert.equal(fn(escapedSpace), 'cat my' + BS + ' file.json');

  // Shell escape: dollar — preserved
  const escapedDollar = 'echo ' + BS + '$HOME';
  assert.equal(fn(escapedDollar), 'echo ' + BS + '$HOME');

  // Shell escape: semicolon — preserved
  const escapedSemicolon = 'echo foo' + BS + ';bar';
  assert.equal(fn(escapedSemicolon), 'echo foo' + BS + ';bar');

  // В double quotes Bash съедает backslash перед обычным символом,
  // поэтому Windows path separator нормализуется и там.
  const quoted = 'cat "C:' + BS + 'Users' + BS + 'file.json"';
  assert.equal(fn(quoted), 'cat "C:/' + 'Users/file.json"');
});

test('full pretool: tracing failure cannot turn DENY into fail-open', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: true, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'data.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(200000) }));

  const input = payload(workspace, {
    session_id: '',
    tool_name: 'Read',
    tool_input: { file_path: file }
  });
  input.cwd = workspace.cwd;
  const result = workspace.runHook('pretool.js', input, {
    env: { ZCODE_SESSION_ID: '' }
  });
  const output = parseOutput(result);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(output, 'DENY must be emitted even without a stable session ID');
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
});

test('full pretool: second attempt passes (retry mechanism)', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'data.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(100) }));

  const input = payload(workspace, {
    tool_name: 'Read',
    tool_input: { file_path: file }
  });

  const first = workspace.runHook('pretool.js', input);
  const firstOutput = parseOutput(first);
  assert.ok(firstOutput, 'first should deny');
  assert.equal(firstOutput.hookSpecificOutput.permissionDecision, 'deny');

  const second = workspace.runHook('pretool.js', input);
  const secondOutput = parseOutput(second);
  assert.equal(secondOutput, null, 'second attempt should pass');
});

test('full pretool: heredoc-like text in quotes does not hide following command', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'data.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(200000) }));
  const input = payload(workspace, {
    session_id: 'synthetic-heredoc-quote',
    tool_name: 'Bash',
    tool_input: { command: `echo "<<EOF"\ncat ${file}\n# EOF` }
  });
  const output = parseOutput(workspace.runHook('pretool.js', input));
  assert.ok(output, 'quoted heredoc-like text must not hide cat');
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
});

test('full pretool: dashed heredoc delimiter ends at exact marker', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'data.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(200000) }));
  const input = payload(workspace, {
    session_id: 'synthetic-heredoc-dash',
    tool_name: 'Bash',
    tool_input: { command: `cat <<EOF-1\nbody\nEOF-1\ncat ${file}` }
  });
  const output = parseOutput(workspace.runHook('pretool.js', input));
  assert.ok(output, 'command after dashed delimiter must be analyzed');
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
});

test('full pretool: retry key includes every candidate path', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  for (const name of ['first.json', 'second.json', 'third.json']) {
    fs.writeFileSync(path.join(workspace.cwd, name), JSON.stringify({ data: 'x'.repeat(200000) }));
  }
  const input = payload(workspace, {
    session_id: 'synthetic-key-set',
    tool_name: 'Bash',
    tool_input: { command: 'cat "$FIRST" "$SECOND"' }
  });
  const first = workspace.runHook('pretool.js', input, {
    env: {
      FIRST: path.join(workspace.cwd, 'first.json'),
      SECOND: path.join(workspace.cwd, 'second.json')
    }
  });
  assert.equal(parseOutput(first).hookSpecificOutput.permissionDecision, 'deny');
  const changed = workspace.runHook('pretool.js', input, {
    env: {
      FIRST: path.join(workspace.cwd, 'first.json'),
      SECOND: path.join(workspace.cwd, 'third.json')
    }
  });
  assert.equal(parseOutput(changed).hookSpecificOutput.permissionDecision, 'deny');
});

test('full pretool: whitespace SID never enables retry', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'data.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(200000) }));
  const input = payload(workspace, {
    session_id: '   ',
    tool_name: 'Read',
    tool_input: { file_path: file }
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const output = parseOutput(workspace.runHook('pretool.js', input, { env: { ZCODE_SESSION_ID: '' } }));
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
  }
  const state = path.join(workspace.root, 'state');
  const retryFiles = fs.existsSync(state) ? fs.readdirSync(state).filter(name => name.startsWith('loop-pretool-')) : [];
  assert.deepEqual(retryFiles, []);
});

test('full pretool: second and subsequent identical attempts are permitted', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'data.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(200000) }));
  const input = payload(workspace, {
    session_id: 'synthetic-four',
    tool_name: 'Read',
    tool_input: { file_path: file }
  });
  const decisions = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    const output = parseOutput(workspace.runHook('pretool.js', input));
    decisions.push(output ? output.hookSpecificOutput.permissionDecision : 'pass');
  }
  assert.deepEqual(decisions, ['deny', 'pass', 'pass', 'pass']);
});

test('full pretool: unclosed heredoc is conservative DENY without retry', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(200000));
  const input = payload(workspace, {
    session_id: 'synthetic-unclosed',
    tool_name: 'Bash',
    tool_input: { command: `cat <<EOF\n$(cat ${file})` }
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /parseError/);
  }
});

test('full pretool: substitution limit is conservative DENY', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(200000));
  const body = Array(32).fill('$(true)').concat(`$(cat ${file})`).join('\n');
  const input = payload(workspace, {
    session_id: 'synthetic-too-many',
    tool_name: 'Bash',
    tool_input: { command: `cat <<EOF\n${body}\nEOF` }
  });
  const output = parseOutput(workspace.runHook('pretool.js', input));
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /parseError/);
});

test('full pretool: nested parser error propagates to DENY', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(200000));
  const inner = Array(32).fill('$(true)').concat(`$(cat ${file})`).join('\n');
  const command = `cat <<OUTER\n$(cat <<INNER\n${inner}\nINNER\n)\nOUTER`;
  const input = payload(workspace, {
    session_id: 'synthetic-nested-error',
    tool_name: 'Bash',
    tool_input: { command }
  });
  const output = parseOutput(workspace.runHook('pretool.js', input));
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /parseError/);
});

test('full pretool: tail line count handles trailing newline and large lines', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'a'.repeat(100000) + '\nb\nc\n');
  const decisions = [];
  for (const count of [1, 2, 3]) {
    const input = payload(workspace, {
      session_id: 'synthetic-tail-' + count,
      tool_name: 'Bash',
      tool_input: { command: `tail -n ${count} ${file}` }
    });
    const output = parseOutput(workspace.runHook('pretool.js', input));
    decisions.push(output ? output.hookSpecificOutput.permissionDecision : 'pass');
  }
  assert.deepEqual(decisions, ['pass', 'pass', 'deny']);
});

test('full pretool: byte limits are distinct from line limits', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(200000) + '\ny\n');
  const cases = [
    { command: `head -c 1 ${file}`, decision: 'pass', sid: 'head-byte' },
    { command: `tail -c 1 ${file}`, decision: 'pass', sid: 'tail-byte' },
    { command: `tail -c +100000 ${file}`, decision: 'deny', sid: 'tail-byte-offset' }
  ];
  for (const item of cases) {
    const input = payload(workspace, {
      session_id: 'synthetic-' + item.sid,
      tool_name: 'Bash',
      tool_input: { command: item.command }
    });
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(output ? output.hookSpecificOutput.permissionDecision : 'pass', item.decision, item.command);
  }
});

test('full pretool: fd zero does not suppress stdout check', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(200000));
  const input = payload(workspace, {
    session_id: 'synthetic-fd-zero',
    tool_name: 'Bash',
    tool_input: { command: `cat ${file} 0>/dev/null` }
  });
  const output = parseOutput(workspace.runHook('pretool.js', input));
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
});

test('full pretool: heredoc substitution uses post-cd directory', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const sub = path.join(workspace.cwd, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'large.json'), 'x'.repeat(200000));
  const input = payload(workspace, {
    session_id: 'synthetic-heredoc-cd',
    tool_name: 'Bash',
    tool_input: { command: 'cd sub && cat <<EOF\n$(cat large.json)\nEOF' }
  });
  const output = parseOutput(workspace.runHook('pretool.js', input));
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
});

test('full pretool: extended drive path cannot bypass Read check', t => {
  if (process.platform !== 'win32') {
    t.skip('Extended drive paths require Windows');
    return;
  }
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(200000));
  const extended = '\\\\?\\' + path.resolve(file);
  assert.equal(fs.statSync(extended).size, 200000);
  const input = payload(workspace, {
    session_id: 'synthetic-extended-path',
    tool_name: 'Read',
    tool_input: { file_path: extended }
  });
  const output = parseOutput(workspace.runHook('pretool.js', input));
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /выводится целиком/);
});

test('full pretool: semantically corrupt retry record stays DENY', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(200000));
  const input = payload(workspace, {
    session_id: 'synthetic-schema',
    tool_name: 'Read',
    tool_input: { file_path: file }
  });
  const first = parseOutput(workspace.runHook('pretool.js', input));
  assert.equal(first.hookSpecificOutput.permissionDecision, 'deny');
  const states = retryStateFiles(workspace.root);
  assert.equal(states.length, 1);
  const state = JSON.parse(fs.readFileSync(states[0], 'utf8'));
  const key = Object.keys(state.enforce)[0];
  state.enforce[key] = { n: true, ts: 'corrupt' };
  fs.writeFileSync(states[0], JSON.stringify(state));
  for (let attempt = 0; attempt < 2; attempt++) {
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
  }
});

test('full pretool: head and tail suffixes cannot truncate numeric limits', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(2000000));
  for (const [index, command] of [
    `head -c 1M ${file}`,
    `tail -c 1M ${file}`,
    `head -n 1M ${file}`,
    `tail -n 1M ${file}`
  ].entries()) {
    const input = payload(workspace, {
      session_id: 'synthetic-suffix-' + index,
      tool_name: 'Bash',
      tool_input: { command }
    });
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny', command);
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /parseError/);
  }
});

test('full pretool: empty retry state disables automatic retry', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(200000));
  const input = payload(workspace, {
    session_id: 'synthetic-empty-state',
    tool_name: 'Read',
    tool_input: { file_path: file }
  });
  assert.equal(parseOutput(workspace.runHook('pretool.js', input)).hookSpecificOutput.permissionDecision, 'deny');
  const states = retryStateFiles(workspace.root);
  assert.equal(states.length, 1);
  fs.writeFileSync(states[0], '');
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(parseOutput(workspace.runHook('pretool.js', input)).hookSpecificOutput.permissionDecision, 'deny');
  }
});

test('full pretool: trimmed SID shares one retry identity', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(200000));
  const spaced = payload(workspace, {
    session_id: '  synthetic-trim  ',
    tool_name: 'Read',
    tool_input: { file_path: file }
  });
  const plain = payload(workspace, {
    session_id: 'synthetic-trim',
    tool_name: 'Read',
    tool_input: { file_path: file }
  });
  assert.equal(parseOutput(workspace.runHook('pretool.js', spaced)).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(parseOutput(workspace.runHook('pretool.js', plain)), null);
  assert.equal(retryStateFiles(workspace.root).length, 1);
});

test('full pretool: retry TTL expires after twenty-four hours', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(200000));
  const input = payload(workspace, {
    session_id: 'synthetic-ttl',
    tool_name: 'Read',
    tool_input: { file_path: file }
  });
  assert.equal(parseOutput(workspace.runHook('pretool.js', input)).hookSpecificOutput.permissionDecision, 'deny');
  const states = retryStateFiles(workspace.root);
  assert.equal(states.length, 1);
  const state = JSON.parse(fs.readFileSync(states[0], 'utf8'));
  for (const record of Object.values(state.enforce)) record.ts = Date.now() - 25 * 3600 * 1000;
  fs.writeFileSync(states[0], JSON.stringify(state));
  assert.equal(parseOutput(workspace.runHook('pretool.js', input)).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(parseOutput(workspace.runHook('pretool.js', input)), null);
});

test('full pretool: unsafe extended and UNC paths are conservative DENY', t => {
  if (process.platform !== 'win32') {
    t.skip('Windows path forms require Windows');
    return;
  }
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(200000));
  const bs = String.fromCharCode(92);
  const sub = path.join(workspace.cwd, 'sub');
  fs.mkdirSync(sub);
  const extended = bs + bs + '?' + bs + path.resolve(file);
  const unsafe = extended.slice(0, -bs.length - 'large.json'.length) + bs + 'sub' + bs + '..' + bs + 'large.json';
  const unc = bs + bs + 'server' + bs + 'share' + bs + 'large.json';
  assert.equal(fs.statSync(unsafe).size, 200000);
  for (const [index, filePath] of [unsafe, unc].entries()) {
    const input = payload(workspace, {
      session_id: 'synthetic-path-' + index,
      tool_name: 'Read',
      tool_input: { file_path: filePath }
    });
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /не удалось безопасно проверить/);
  }
});

test('full pretool: missing Read remains sizeUnknown while existing file is checked', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(200000));
  const missing = payload(workspace, {
    session_id: 'synthetic-missing',
    tool_name: 'Read',
    tool_input: { file_path: path.join(workspace.cwd, 'missing.json') }
  });
  assert.equal(parseOutput(workspace.runHook('pretool.js', missing)), null);
  const existing = payload(workspace, {
    session_id: 'synthetic-existing',
    tool_name: 'Read',
    tool_input: { file_path: file }
  });
  assert.equal(parseOutput(workspace.runHook('pretool.js', existing)).hookSpecificOutput.permissionDecision, 'deny');
});

test('full pretool: conservative DENY still writes trace when retry is disabled', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: true, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(200000));
  const input = payload(workspace, {
    session_id: '  synthetic-trace  ',
    tool_name: 'Bash',
    tool_input: { command: `cat <<EOF\n$(cat ${file})` }
  });
  const output = parseOutput(workspace.runHook('pretool.js', input, { env: { ZCODE_SESSION_ID: '' } }));
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
  const sessions = path.join(workspace.root, 'sessions');
  const traces = fs.readdirSync(sessions).filter(name => name.endsWith('.jsonl'));
  assert.equal(traces.length, 1);
  const records = fs.readFileSync(path.join(sessions, traces[0]), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(records.some(record => record.ev === 'enforce-deny'), true);
  assert.equal(retryStateFiles(workspace.root).length, 0);
});

test('full pretool: jq arg values are not files and giant filtered output is denied', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(200000) }));
  for (const [index, command] of [
    `jq --arg foo bar . ${file}`,
    `jq --argjson foo 2 . ${file}`,
    `jq -c '.data' ${file}`
  ].entries()) {
    const input = payload(workspace, {
      session_id: 'synthetic-jq-' + index,
      tool_name: 'Bash',
      tool_input: { command }
    });
    assert.equal(parseOutput(workspace.runHook('pretool.js', input)).hookSpecificOutput.permissionDecision, 'deny', command);
  }
});

test('full pretool: sed without quiet prints whole input and is denied', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, '{"small":true}\n' + JSON.stringify({ data: 'x'.repeat(200000) }) + '\n');
  for (const [index, command] of [`sed '1p' ${file}`, `sed 's/x/y/' ${file}`].entries()) {
    const input = payload(workspace, {
      session_id: 'synthetic-sed-' + index,
      tool_name: 'Bash',
      tool_input: { command }
    });
    assert.equal(parseOutput(workspace.runHook('pretool.js', input)).hookSpecificOutput.permissionDecision, 'deny', command);
  }
});

test('full pretool: PowerShell tail uses reverse scanner and strict numbers', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, '{"small":true}\n' + JSON.stringify({ data: 'x'.repeat(200000) }) + '\n');
  for (const [index, command] of [
    `Get-Content -Tail 1 ${file}`,
    `Get-Content -Last 1 ${file}`,
    `Get-Content -Tail 1MB ${file}`,
    `Get-Content -Tail 1.5 ${file}`
  ].entries()) {
    const input = payload(workspace, {
      session_id: 'synthetic-ps-' + index,
      tool_name: 'PowerShell',
      tool_input: { command }
    });
    assert.equal(parseOutput(workspace.runHook('pretool.js', input)).hookSpecificOutput.permissionDecision, 'deny', command);
  }
});

test('full pretool: repeated tail numeric options are conservative parseError', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'L1\n' + 'x'.repeat(200000) + '\nL3\n');
  const input = payload(workspace, {
    session_id: 'synthetic-tail-repeat',
    tool_name: 'Bash',
    tool_input: { command: `tail -n +3 -n 2 ${file}` }
  });
  const output = parseOutput(workspace.runHook('pretool.js', input));
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /parseError/);
});

test('full pretool: giant filtered lines are denied while bounded controls pass', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const giant = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(giant, 'small\nGIANT' + 'x'.repeat(200000) + '\n');
  const small = path.join(workspace.cwd, 'small.json');
  fs.writeFileSync(small, JSON.stringify({ field: 'ok', n: 1 }));
  const cases = [
    { command: `jq -c '.data' ${giant}`, decision: 'deny', sid: 'giant-jq' },
    { command: `awk 'NR==2' ${giant}`, decision: 'deny', sid: 'giant-awk' },
    { command: `grep GIANT ${giant}`, decision: 'deny', sid: 'giant-grep' },
    { command: `grep -m 1 GIANT ${giant}`, decision: 'deny', sid: 'giant-grep-limit' },
    { command: `awk 'NR<=1' ${giant}`, decision: 'deny', sid: 'giant-awk-range' },
    { command: `sed -n '2p' ${giant}`, decision: 'deny', sid: 'giant-sed-quiet' },
    { command: `wc -l ${giant}`, decision: 'pass', sid: 'control-wc' },
    { command: `cat ${giant} | wc -l`, decision: 'pass', sid: 'control-pipe-wc' },
    { command: `grep -c GIANT ${giant}`, decision: 'pass', sid: 'control-grep-count' },
    { command: `jq -c '.field' ${small}`, decision: 'pass', sid: 'control-small-jq' },
    { command: `jq --arg foo bar '.field' ${small}`, decision: 'pass', sid: 'control-small-arg' },
    { command: `head -c 1 ${giant}`, decision: 'pass', sid: 'control-head-byte' },
    { command: `tail -c 1 ${giant}`, decision: 'pass', sid: 'control-tail-byte' }
  ];
  for (const item of cases) {
    const input = payload(workspace, {
      session_id: 'synthetic-' + item.sid,
      tool_name: 'Bash',
      tool_input: { command: item.command }
    });
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(output ? output.hookSpecificOutput.permissionDecision : 'pass', item.decision, item.command);
  }
});

test('full pretool: invalid numeric enforce config is conservative DENY', t => {
  const workspace = createWorkspace(t);
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(200000));
  for (const [index, value] of ['Infinity', 1e309, -1, 1.5].entries()) {
    workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: value });
    const input = payload(workspace, {
      session_id: 'synthetic-invalid-config-' + index,
      tool_name: 'Read',
      tool_input: { file_path: file }
    });
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny', String(value));
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /invalidNumericConfig/);
  }
});

test('full pretool: precreated empty retry objects never enable retry', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(200000));
  for (const [index, initial] of [{}, { enforce: {} }].entries()) {
    const input = payload(workspace, {
      session_id: 'synthetic-precreated-' + index,
      tool_name: 'Read',
      tool_input: { file_path: file }
    });
    const first = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(first.hookSpecificOutput.permissionDecision, 'deny');
    const states = retryStateFiles(workspace.root);
    assert.equal(states.length, 1);
    fs.writeFileSync(states[0], JSON.stringify(initial));
    for (let attempt = 0; attempt < 2; attempt++) {
      const output = parseOutput(workspace.runHook('pretool.js', input));
      assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
      assert.doesNotMatch(output.hookSpecificOutput.permissionDecisionReason, /вторая и последующие/);
    }
    fs.rmSync(states[0], { force: true });
    fs.rmSync(states[0] + '.bak', { force: true });
  }
});

test('full pretool: SQL scalar count passes but unbounded queries are denied', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.db');
  fs.writeFileSync(file, 'SQLite format 3\0' + 'x'.repeat(200000));
  const cases = [
    { query: 'SELECT count(*) FROM items', decision: 'pass', sid: 'sql-count' },
    { query: 'SELECT count(*) FROM items GROUP BY value', decision: 'deny', sid: 'sql-group' },
    { query: 'SELECT * FROM items LIMIT 1', decision: 'deny', sid: 'sql-limit' },
    { query: 'SELECT value FROM items', decision: 'deny', sid: 'sql-value' }
  ];
  for (const item of cases) {
    const input = payload(workspace, {
      session_id: 'synthetic-' + item.sid,
      tool_name: 'Bash',
      tool_input: { command: `sqlite3 ${file} "${item.query}"` }
    });
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(output ? output.hookSpecificOutput.permissionDecision : 'pass', item.decision, item.query);
  }
});

test('full pretool: complex numeric and transforming pipelines cannot bypass output policy', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'x'.repeat(200000) + '\n');
  const db = path.join(workspace.cwd, 'large.db');
  fs.writeFileSync(db, 'SQLite format 3\0' + 'x'.repeat(200000));
  const cases = [
    { command: `grep -m 1MB x ${file}`, decision: 'deny', sid: 'grep-suffix', tool: 'Bash' },
    { command: `grep -m 1.5 x ${file}`, decision: 'deny', sid: 'grep-decimal', tool: 'Bash' },
    { command: `Get-Content ${file} | Select-Object -First 1MB`, decision: 'deny', sid: 'select-suffix', tool: 'PowerShell' },
    { command: `Get-Content ${file} | Select-Object -First 1.5`, decision: 'deny', sid: 'select-decimal', tool: 'PowerShell' },
    { command: `Get-Content ${file} | Select-Object -Skip 1 -First 1`, decision: 'deny', sid: 'select-skip', tool: 'PowerShell' },
    { command: `cat ${file} | jq -c '.data'`, decision: 'deny', sid: 'transform-pipe', tool: 'Bash' },
    { command: `sqlite3 ${db} .tables`, decision: 'deny', sid: 'sqlite-tables', tool: 'Bash' },
    { command: `uniq -c ${file}`, decision: 'deny', sid: 'uniq-count', tool: 'Bash' }
  ];
  for (const item of cases) {
    const input = payload(workspace, {
      session_id: 'synthetic-' + item.sid,
      tool_name: item.tool,
      tool_input: { command: item.command }
    });
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(output ? output.hookSpecificOutput.permissionDecision : 'pass', item.decision, item.command);
  }
});

test('full pretool: SQLite composite statements and options are conservative DENY', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.db');
  fs.writeFileSync(file, 'SQLite format 3\0' + 'x'.repeat(200000));
  const cases = [
    { command: `sqlite3 ${file} "SELECT count(*) FROM items; SELECT * FROM items"`, decision: 'deny', sid: 'sql-composite' },
    { command: `sqlite3 ${file} "SELECT count(*), group_concat(value) FROM items"`, decision: 'deny', sid: 'sql-group-concat' },
    { command: `sqlite3 -separator , ${file} "SELECT * FROM items"`, decision: 'deny', sid: 'sql-separator' },
    { command: `sqlite3 ${file} "SELECT count(*) FROM items"`, decision: 'pass', sid: 'sql-scalar-control' }
  ];
  for (const item of cases) {
    const input = payload(workspace, {
      session_id: 'synthetic-' + item.sid,
      tool_name: 'Bash',
      tool_input: { command: item.command }
    });
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(output ? output.hookSpecificOutput.permissionDecision : 'pass', item.decision, item.command);
  }
});

test('full pretool: grep pattern file is checked without breaking small controls', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const large = path.join(workspace.cwd, 'large.json');
  const small = path.join(workspace.cwd, 'small.json');
  const patterns = path.join(workspace.cwd, 'patterns.txt');
  fs.writeFileSync(large, 'small\nGIANT' + 'x'.repeat(200000) + '\nlast\n');
  fs.writeFileSync(small, 'small\nGIANT\nlast\n');
  fs.writeFileSync(patterns, 'GIANT\n');
  for (const item of [
    { file: large, decision: 'deny', sid: 'grep-file-large' },
    { file: small, decision: 'pass', sid: 'grep-file-small' }
  ]) {
    const input = payload(workspace, {
      session_id: 'synthetic-' + item.sid,
      tool_name: 'Bash',
      tool_input: { command: `grep -f ${patterns} ${item.file}` }
    });
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(output ? output.hookSpecificOutput.permissionDecision : 'pass', item.decision);
  }
});

test('full pretool: joined sed expressions cannot bypass giant line check', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const large = path.join(workspace.cwd, 'large.json');
  const small = path.join(workspace.cwd, 'small.json');
  fs.writeFileSync(large, 'small\nGIANT' + 'x'.repeat(200000) + '\nlast\n');
  fs.writeFileSync(small, 'small\nGIANT\nlast\n');
  for (const item of [
    { command: `sed -n -e2p ${large}`, decision: 'deny', sid: 'sed-joined-large' },
    { command: `sed -n --expression=2p ${large}`, decision: 'deny', sid: 'sed-long-large' },
    { command: `sed -n -e '2p' ${small}`, decision: 'pass', sid: 'sed-small-control' }
  ]) {
    const input = payload(workspace, {
      session_id: 'synthetic-' + item.sid,
      tool_name: 'Bash',
      tool_input: { command: item.command }
    });
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(output ? output.hookSpecificOutput.permissionDecision : 'pass', item.decision, item.command);
  }
});

test('full pretool: NUL-delimited head and tail use zero scanner', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const zeroHead = path.join(workspace.cwd, 'zero-head.json');
  const zeroTail = path.join(workspace.cwd, 'zero-tail.json');
  const smallNul = path.join(workspace.cwd, 'small-nul.json');
  fs.writeFileSync(zeroHead, 'small\n' + 'x'.repeat(200000) + '\0tail\0');
  fs.writeFileSync(zeroTail, 'head\0' + 'x'.repeat(200000) + '\ntail\0');
  fs.writeFileSync(smallNul, 'alpha\0beta\0');
  for (const item of [
    { command: `head -z -n 1 ${zeroHead}`, decision: 'deny', sid: 'nul-head-large' },
    { command: `tail -z -n 1 ${zeroTail}`, decision: 'deny', sid: 'nul-tail-large' },
    { command: `head -z -n 1 ${smallNul}`, decision: 'pass', sid: 'nul-head-small' },
    { command: `tail -z -n 1 ${smallNul}`, decision: 'pass', sid: 'nul-tail-small' }
  ]) {
    const input = payload(workspace, {
      session_id: 'synthetic-' + item.sid,
      tool_name: 'Bash',
      tool_input: { command: item.command }
    });
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(output ? output.hookSpecificOutput.permissionDecision : 'pass', item.decision, item.command);
  }
});

test('full pretool: grep and rg options cannot bypass giant output checks', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, 'small\nGIANT' + 'x'.repeat(200000) + '\nlast\n');
  for (const [index, command] of [
    `grep -a GIANT ${file}`,
    `grep -b GIANT ${file}`,
    `grep -C 2 GIANT ${file}`,
    `grep -A 1 GIANT ${file}`,
    `grep -B 1 GIANT ${file}`,
    `rg -a GIANT ${file}`,
    `rg -C 2 GIANT ${file}`
  ].entries()) {
    const input = payload(workspace, {
      session_id: 'synthetic-grep-option-' + index,
      tool_name: 'Bash',
      tool_input: { command }
    });
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny', command);
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /parseError/);
  }
  const control = payload(workspace, {
    session_id: 'synthetic-grep-count-control',
    tool_name: 'Bash',
    tool_input: { command: `grep -c GIANT ${file}` }
  });
  assert.equal(parseOutput(workspace.runHook('pretool.js', control)), null);
});

test('full pretool: transforming cat options are denied but plain cat pipe remains checked', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'tabbed.json');
  fs.writeFileSync(file, 'a\tb\n' + 'x'.repeat(200000));
  for (const [index, command] of [
    `cat -A ${file} | head -n 1`,
    `cat -T ${file} | head -n 1`,
    `cat --show-all ${file} | head -n 1`
  ].entries()) {
    const input = payload(workspace, {
      session_id: 'synthetic-cat-option-' + index,
      tool_name: 'Bash',
      tool_input: { command }
    });
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny', command);
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /parseError/);
  }
});

test('full pretool: transforming cat output is denied with exact TAB fixture', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'tabbed.json');
  fs.writeFileSync(file, '\t'.repeat(60000) + '\n' + 'x'.repeat(200000) + '\n');
  assert.equal(fs.statSync(file).size, 260002);
  for (const [index, command] of [
    `cat -A ${file} | head -n 1`,
    `cat -T ${file} | head -n 1`
  ].entries()) {
    const input = payload(workspace, {
      session_id: 'synthetic-cat-exact-' + index,
      tool_name: 'Bash',
      tool_input: { command }
    });
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny', command);
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /parseError/);
  }
  const control = payload(workspace, {
    session_id: 'synthetic-cat-plain-control',
    tool_name: 'Bash',
    tool_input: { command: `cat ${file} | head -n 1` }
  });
  assert.equal(parseOutput(workspace.runHook('pretool.js', control)), null);
});

test('full pretool: Bash file shorthand substitution is checked as whole read', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'raw.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(200000) }));
  for (const [index, command] of [
    `printf '%s' "$(<${file})"`,
    `printf '%s' "$(cat ${file})"`
  ].entries()) {
    const input = payload(workspace, {
      session_id: 'synthetic-substitution-' + index,
      tool_name: 'Bash',
      tool_input: { command }
    });
    assert.equal(parseOutput(workspace.runHook('pretool.js', input)).hookSpecificOutput.permissionDecision, 'deny', command);
  }
});

test('full pretool: CMD single quotes do not hide type command', t => {
  if (process.platform !== 'win32') {
    t.skip('CMD executable requires Windows');
    return;
  }
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'raw.json');
  fs.writeFileSync(file, 'small\n' + 'x'.repeat(200000) + '\nlast\n');
  const single = "echo ' & type raw.json & ' & echo done";
  const actual = spawnSync('cmd.exe', ['/d', '/s', '/c', single], {
    cwd: workspace.cwd,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true
  });
  assert.equal(actual.status, 0, actual.stderr);
  assert.equal(Buffer.byteLength(actual.stdout, 'utf8'), 200022);
  const attack = payload(workspace, {
    session_id: 'synthetic-cmd-single',
    tool_name: 'Cmd',
    tool_input: { command: single }
  });
  assert.equal(parseOutput(workspace.runHook('pretool.js', attack)).hookSpecificOutput.permissionDecision, 'deny');

  const double = 'echo " & type raw.json & " & echo done';
  const controlActual = spawnSync('cmd.exe', ['/d', '/s', '/c', double], {
    cwd: workspace.cwd,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true
  });
  assert.equal(Buffer.byteLength(controlActual.stdout, 'utf8'), 32);
  const control = payload(workspace, {
    session_id: 'synthetic-cmd-double',
    tool_name: 'Cmd',
    tool_input: { command: double }
  });
  assert.equal(parseOutput(workspace.runHook('pretool.js', control)), null);
});

test('full pretool: unquoted substitution does not inherit another pipeline context', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'giant.json');
  fs.writeFileSync(file, 'small\nGIANT' + 'x'.repeat(200000) + '\nlast\n');
  for (const [index, prefix] of ['printf x | head -n 1; ', 'printf x | wc -l; '].entries()) {
    const input = payload(workspace, {
      session_id: 'synthetic-pipeline-' + index,
      tool_name: 'Bash',
      tool_input: { command: `${prefix}printf %s $(cat ${file})` }
    });
    assert.equal(parseOutput(workspace.runHook('pretool.js', input)).hookSpecificOutput.permissionDecision, 'deny');
  }
  const aggregateControl = payload(workspace, {
    session_id: 'synthetic-pipeline-aggregate-control',
    tool_name: 'Bash',
    tool_input: { command: `printf x | head -n 1; printf %s $(cat ${file}) | wc -l` }
  });
  // Downstream wc не делает giant cat bounded: сам source читается целиком.
  assert.equal(parseOutput(workspace.runHook('pretool.js', aggregateControl)).hookSpecificOutput.permissionDecision, 'deny');

  const small = path.join(workspace.cwd, 'small.json');
  fs.writeFileSync(small, 'a\nb\n');
  const smallControl = payload(workspace, {
    session_id: 'synthetic-pipeline-small-control',
    tool_name: 'Bash',
    tool_input: { command: `printf x | head -n 1; printf %s $(cat ${small}) | wc -l` }
  });
  assert.equal(parseOutput(workspace.runHook('pretool.js', smallControl)), null);
});

test('full pretool: limited output budget is summed across all files', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const first = path.join(workspace.cwd, 'a.json');
  const second = path.join(workspace.cwd, 'b.json');
  fs.writeFileSync(first, 'x'.repeat(60000));
  fs.writeFileSync(second, 'y'.repeat(60000));
  for (const [index, command] of [
    `head -n 1 ${first} ${second}`,
    `head -c 60000 ${first} ${second}`,
    `head -c 60000 ${first}; head -c 60000 ${second}`
  ].entries()) {
    const input = payload(workspace, {
      session_id: 'synthetic-budget-' + index,
      tool_name: 'Bash',
      tool_input: { command }
    });
    assert.equal(parseOutput(workspace.runHook('pretool.js', input)).hookSpecificOutput.permissionDecision, 'deny', command);
  }
  const small = path.join(workspace.cwd, 'small.json');
  fs.writeFileSync(small, '{}\n');
  const control = payload(workspace, {
    session_id: 'synthetic-budget-control',
    tool_name: 'Bash',
    tool_input: { command: `head -c 1 ${small} ${small}` }
  });
  assert.equal(parseOutput(workspace.runHook('pretool.js', control)), null);
});

test('full pretool: compound and wrapper commands cannot bypass whole-read checks', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'giant.json');
  fs.writeFileSync(file, 'small\nGIANT' + 'x'.repeat(200000) + '\nlast\n');
  for (const [index, command] of [
    `{ cat ${file}; }`,
    `eval "cat ${file}"`,
    `time cat ${file}`,
    `exec cat ${file}`,
    `if true; then cat ${file}; fi`,
    `dd if=${file}`
  ].entries()) {
    const input = payload(workspace, {
      session_id: 'synthetic-wrapper-' + index,
      tool_name: 'Bash',
      tool_input: { command }
    });
    assert.equal(parseOutput(workspace.runHook('pretool.js', input)).hookSpecificOutput.permissionDecision, 'deny', command);
  }
});

test('full pretool: unknown commands are conservative and safe controls still pass', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'giant.json');
  fs.writeFileSync(file, 'small\nGIANT' + 'x'.repeat(200000) + '\nlast\n');
  const unknown = payload(workspace, {
    session_id: 'synthetic-unknown-command',
    tool_name: 'Bash',
    tool_input: { command: `unknowncommand ${file}` }
  });
  const unknownOutput = parseOutput(workspace.runHook('pretool.js', unknown));
  assert.equal(unknownOutput.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(unknownOutput.hookSpecificOutput.permissionDecisionReason, /parseError/);

  for (const [index, command] of [`dd if=${file} of=/dev/null`, 'echo ok', `cat ${file} | wc -l`].entries()) {
    const input = payload(workspace, {
      session_id: 'synthetic-wrapper-control-' + index,
      tool_name: 'Bash',
      tool_input: { command }
    });
    assert.equal(parseOutput(workspace.runHook('pretool.js', input)), null, command);
  }
});

test('full pretool: substitution argument lists cannot bypass output budget', t => {
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const files = path.join(workspace.cwd, 'files.json');
  const entries = Array.from({ length: 8000 }, (_, index) => `C:/synthetic/project/file-${String(index).padStart(5, '0')}-with-a-long-name.json`);
  fs.writeFileSync(files, entries.join('\n') + '\n');
  assert.ok(fs.statSync(files).size > 100000);
  for (const [index, command] of [
    `wc -l $(cat ${files})`,
    `head -n 1 $(cat ${files})`
  ].entries()) {
    const input = payload(workspace, {
      session_id: 'synthetic-arg-list-' + index,
      tool_name: 'Bash',
      tool_input: { command }
    });
    assert.equal(parseOutput(workspace.runHook('pretool.js', input)).hookSpecificOutput.permissionDecision, 'deny', command);
  }

  const quoted = payload(workspace, {
    session_id: 'synthetic-arg-list-quoted',
    tool_name: 'Bash',
    tool_input: { command: `wc -l "$(cat ${files})"` }
  });
  // Даже в double quotes подстановка может развернуться в множество аргументов
  // по пробелам/NUL. На giant source число строк вывода неизвестно — DENY.
  assert.equal(parseOutput(workspace.runHook('pretool.js', quoted)).hookSpecificOutput.permissionDecision, 'deny');

  const smallFiles = path.join(workspace.cwd, 'small-files.json');
  // Файл меньше enforceMinBytes=10: control для quoted substitution,
  // а не giant source. Giant argument list проверяется отдельно выше.
  fs.writeFileSync(smallFiles, 'a\nb\n');
  const quotedControl = payload(workspace, {
    session_id: 'synthetic-arg-list-quoted-control',
    tool_name: 'Bash',
    tool_input: { command: `wc -l "$(cat ${smallFiles})"` }
  });
  assert.equal(parseOutput(workspace.runHook('pretool.js', quotedControl)), null);

  const aggregate = payload(workspace, {
    session_id: 'synthetic-arg-list-aggregate',
    tool_name: 'Bash',
    tool_input: { command: `printf x | head -n 1; printf %s $(cat ${files}) | wc -l` }
  });
  // giant source остаётся whole независимо от downstream aggregate.
  assert.equal(parseOutput(workspace.runHook('pretool.js', aggregate)).hookSpecificOutput.permissionDecision, 'deny');

  const smallAggregate = payload(workspace, {
    session_id: 'synthetic-arg-list-small-aggregate',
    tool_name: 'Bash',
    tool_input: { command: `printf x | head -n 1; printf %s $(cat ${smallFiles}) | wc -l` }
  });
  assert.equal(parseOutput(workspace.runHook('pretool.js', smallAggregate)), null);
});

test('full pretool: substitution-as-path cannot hide giant files', t => {
  const workspace = createWorkspace(t);
  // Production default: маленький list-файл не должен маскировать обход.
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 300 });
  const giant = path.join(workspace.cwd, 'giant.json');
  fs.writeFileSync(giant, 'small\nGIANT' + 'x'.repeat(200000) + '\nlast\n');
  const list = path.join(workspace.cwd, 'list-small.json');
  fs.writeFileSync(list, giant + '\n');
  assert.ok(fs.statSync(list).size < 300);
  const backtick = String.fromCharCode(96);
  for (const [index, command] of [
    `cat $(echo ${giant})`,
    `cat "$(echo ${giant})"`,
    `cat ${backtick}echo ${giant}${backtick}`,
    'cat "' + backtick + 'echo ' + giant + backtick + '"',
    `cat $(cat ${list})`,
    `cat "$(cat ${list})"`,
    `wc -l $(cat ${list})`,
    `head -n 100000 $(cat ${list})`,
    `grep GIANT $(echo ${giant})`,
    `jq . $(echo ${giant})`,
    `sed -n 2p $(echo ${giant})`,
    `head -n 100000 $(echo ${giant})`,
    `awk 'NR==2' $(echo ${giant})`,
    `grep GIANT $(cat ${list})`,
    `jq . $(cat ${list})`
  ].entries()) {
    const input = payload(workspace, {
      session_id: 'synthetic-dynamic-path-' + index,
      tool_name: 'Bash',
      tool_input: { command }
    });
    assert.equal(parseOutput(workspace.runHook('pretool.js', input)).hookSpecificOutput.permissionDecision, 'deny', command);
  }
});

test('utilHint: Read large JSON triggers hint', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, traceEnabled: true, storeEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(1000) }));

  const input = payload(workspace, {
    tool_name: 'Read',
    tool_input: { file_path: file },
    tool_response: { output: 'file content' }
  });
  const result = workspace.runHook('trace.js', input);
  const output = parseOutput(result);
  assert.ok(output, 'utilHint should fire');
  assert.match(output.additionalContext, /утилита вместо чтения/);
  assert.match(output.additionalContext, /jq/);
});

test('utilHint: small file does not trigger hint', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, traceEnabled: true, storeEnabled: false, enforceMinBytes: 300 });
  const file = path.join(workspace.cwd, 'small.json');
  fs.writeFileSync(file, '{}');

  const input = payload(workspace, {
    tool_name: 'Read',
    tool_input: { file_path: file },
    tool_response: { output: '{}' }
  });
  const result = workspace.runHook('trace.js', input);
  const output = parseOutput(result);
  assert.equal(output, null, 'small file should not trigger utilHint');
});

test('utilHint: Bash cat large file triggers hint', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, traceEnabled: true, storeEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(1000) }));

  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `cat ${file}` },
    tool_response: { output: 'file content' }
  });
  const result = workspace.runHook('trace.js', input);
  const output = parseOutput(result);
  assert.ok(output, 'utilHint should fire for cat');
  assert.match(output.additionalContext, /утилита вместо чтения/);
});

test('utilHint: piped to helper does not trigger hint', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, traceEnabled: true, storeEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(1000) }));

  const input = payload(workspace, {
    tool_name: 'Bash',
    tool_input: { command: `cat ${file} | jq -c '.data'` },
    tool_response: { output: 'filtered' }
  });
  const result = workspace.runHook('trace.js', input);
  const output = parseOutput(result);
  assert.equal(output, null, 'piped to helper should not trigger utilHint');
});

test('utilHint: fires only once per session', t => {
  const workspace = createWorkspace(t);
  fs.mkdirSync(workspace.root, { recursive: true });
  fs.mkdirSync(workspace.cwd, { recursive: true });
  workspace.writeConfig({ enabled: true, traceEnabled: true, storeEnabled: false, enforceMinBytes: 10 });
  const file = path.join(workspace.cwd, 'large.json');
  fs.writeFileSync(file, JSON.stringify({ data: 'x'.repeat(1000) }));

  const input = payload(workspace, {
    tool_name: 'Read',
    tool_input: { file_path: file },
    tool_response: { output: 'content' }
  });

  const first = workspace.runHook('trace.js', input);
  const firstOutput = parseOutput(first);
  assert.ok(firstOutput, 'first should hint');

  const second = workspace.runHook('trace.js', input);
  const secondOutput = parseOutput(second);
  assert.equal(secondOutput, null, 'second should not hint again');
});

test('full pretool: suggested jq command works on objects and arrays', t => {
  // Подсказка предлагает команду, которую пользователь скопирует как есть.
  // .[:5] падает на JSON-объекте, поэтому проверяем реальный запуск на обоих типах.
  const { spawnSync } = require('node:child_process');
  const probe = spawnSync('jq', ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) { t.skip('jq недоступен'); return; }
  const workspace = createWorkspace(t);
  workspace.writeConfig({ enabled: true, enforce: true, traceEnabled: false, enforceMinBytes: 10 });
  const objectFile = path.join(workspace.cwd, 'object.json');
  const arrayFile = path.join(workspace.cwd, 'array.json');
  const objectValue = {};
  for (let i = 0; i < 40; i++) objectValue['key' + i] = 'value' + i;
  fs.writeFileSync(objectFile, JSON.stringify(objectValue));
  fs.writeFileSync(arrayFile, JSON.stringify(Array.from({ length: 40 }, (_, i) => i)));

  for (const file of [objectFile, arrayFile]) {
    const input = payload(workspace, {
      session_id: 'synthetic-jq-hint-' + path.basename(file),
      tool_name: 'Bash',
      tool_input: { command: `cat ${file}` }
    });
    const output = parseOutput(workspace.runHook('pretool.js', input));
    assert.ok(output, 'whole cat must be denied: ' + file);
    const reason = output.hookSpecificOutput.permissionDecisionReason;
    const quoted = reason.match(/jq -c '([^']+)'/);
    assert.ok(quoted, 'suggested jq filter must be extractable: ' + reason);
    const run = spawnSync('jq', ['-c', quoted[1], file], { encoding: 'utf8' });
    assert.equal(run.status, 0, 'suggested command failed on ' + path.basename(file) + ': ' + run.stderr);
    assert.ok(run.stdout.trim().length > 0, 'suggested command produced no output');
  }
});
