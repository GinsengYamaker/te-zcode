'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PACKAGE_ROOT, walkFiles, fs, path } = require('./helpers.js');

const ALLOWED_ROOT = new Set([
  '.gitignore', 'LICENSE', 'README.md', 'README.en.md', 'PRIVACY.md', 'SECURITY.md',
  'THIRD_PARTY_NOTICES.md', 'config.example.json', 'package.json'
]);
const ALLOWED_BIN = new Set([
  'lib.js', 'loop-guard.js', 'pretool.js', 'pretool-paths.js', 'pretool-shell.candidate.js',
  'prompt-log.js', 'session-start.js', 'stop.js', 'store.js', 'te.js', 'trace.js'
]);

test('release tree contains no runtime artifacts or unexpected paths', () => {
  const forbidden = /(?:^|\/)(?:facts|sessions|state|logs|node_modules|REPORTS)(?:\/|$)|(?:\.db(?:-wal|-shm)?|\.jsonl|\.log|\.bak|\.lock|\.tmp-|events-archive\.jsonl|config\.json|package-lock\.json|npm-shrinkwrap\.json)$/i;
  for (const file of walkFiles(PACKAGE_ROOT)) {
    const relative = path.relative(PACKAGE_ROOT, file).replace(/\\/g, '/');
    assert.equal(forbidden.test(relative), false, relative);
    const allowed = ALLOWED_ROOT.has(relative) ||
      (relative.startsWith('bin/') && ALLOWED_BIN.has(path.basename(relative))) ||
      (relative.startsWith('test/') && /^test\/[a-z0-9.-]+\.js$/i.test(relative)) ||
      /^\.github\/workflows\/[a-z0-9.-]+\.ya?ml$/i.test(relative);
    assert.equal(allowed, true, relative);
  }
});

test('root and bin files match the public whitelist', () => {
  for (const name of fs.readdirSync(PACKAGE_ROOT)) {
    const file = path.join(PACKAGE_ROOT, name);
    if (!fs.statSync(file).isFile()) continue;
    assert.equal(ALLOWED_ROOT.has(name), true, name);
  }
  const bin = fs.readdirSync(path.join(PACKAGE_ROOT, 'bin')).sort();
  assert.deepEqual(bin, [...ALLOWED_BIN].sort());
});

function prohibitedPatterns() {
  // Конкретные логины, ники и названия личных проектов здесь не зашиваем:
  // их проверяет внешний release gate перед публикацией.
  return [
    new RegExp('private' + '-user', 'i'),
    new RegExp('old' + '-nick', 'i'),
    /sess_[0-9a-f]{8,}/i,
    /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i,
    /C:\\Users\\/i,
    new RegExp('C:/' + 'Users/', 'i'),
    new RegExp('private' + ' project', 'i'),
    /api[_-]?key\s*[:=]\s*['"][^'"]+/i,
    /authorization\s*:\s*bearer\s+\S+/i,
    /chat_id\s*[:=]\s*\d+/i
  ];
}

test('privacy path and session regexes match synthetic non-credential examples', () => {
  const patterns = prohibitedPatterns();
  const examples = [
    'private' + '-user',
    'old' + '-nick',
    'sess_' + '12345678abcd',
    ['12345678', '1234', '1234', '1234', '123456789abc'].join('-'),
    'C:\\Users\\synthetic\\private.txt',
    'C:/' + 'Users/synthetic/private.txt',
    'private' + ' project/notes.txt'
  ];
  examples.forEach((example, index) => {
    assert.equal(patterns[index].test(example), true, 'pattern did not match synthetic example ' + index);
  });
});

test('public contents do not embed personal or credential markers', () => {
  const prohibited = prohibitedPatterns();
  for (const file of walkFiles(PACKAGE_ROOT)) {
    const relative = path.relative(PACKAGE_ROOT, file);
    const content = fs.readFileSync(file, 'utf8');
    for (const pattern of prohibited) {
      assert.equal(pattern.test(content), false, relative + ': ' + pattern);
    }
  }
});

test('author metadata is limited to license and package fields', () => {
  const metadata = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
  const author = metadata.author;
  assert.equal(typeof author, 'string');
  assert.ok(author.length > 0);
  // README содержит только публичный clone URL репозитория, поэтому ник допустим
  // там лишь как часть ссылки; любое другое упоминание вне LICENSE/package.json запрещено.
  const readmeUrls = new Map([
    ['README.md', 'https://github.com/' + author + '/te-zcode.git'],
    ['README.en.md', 'https://github.com/' + author + '/te-zcode.git']
  ]);
  for (const file of walkFiles(PACKAGE_ROOT)) {
    const relative = path.relative(PACKAGE_ROOT, file).replace(/\\/g, '/');
    const content = fs.readFileSync(file, 'utf8');
    if (!content.includes(author)) continue;
    if (relative === 'LICENSE' || relative === 'package.json') continue;
    const url = readmeUrls.get(relative);
    assert.ok(url, relative);
    const stripped = content.split(url).join('');
    assert.equal(stripped.includes(author), false, relative);
  }
});
