'use strict';
const path = require('path');
const fs = require('fs');

function isUnc(value) {
  return /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(String(value || ''));
}

function isExtendedDrivePath(value) {
  if (process.platform !== 'win32') return false;
  const input = String(value || '');
  if (!/^(?:\\\\|\/\/)\?(?:\\|\/)[a-zA-Z]:(?:\\|\/)/.test(input)) return false;
  // Extended paths передаются Windows без обычной нормализации dot-сегментов.
  // Отклоняем их явно, чтобы два записи не получили разные identity.
  const remainder = input.replace(/^(?:\\\\|\/\/)\?(?:\\|\/)[a-zA-Z]:(?:\\|\/)/, '');
  return !remainder.split(/[\\/]+/).some(part => part === '.' || part === '..');
}

function pathRejection(value, base) {
  const input = String(value || '');
  if (!input) return 'emptyPath';
  const extendedPrefix = /^(?:\\\\|\/\/)\?(?:\\|\/)/.test(input);
  if (extendedPrefix && !isExtendedDrivePath(input)) return 'unsafeExtendedPath';
  if (isUnc(input) && !isExtendedDrivePath(input)) return 'uncPath';
  if (process.platform === 'win32' && input.startsWith('/') && !isExtendedDrivePath(input)) return 'ambiguousMsysPath';
  let resolved;
  try { resolved = path.resolve(String(base || process.cwd()), input); }
  catch (error) { return 'invalidPath'; }
  if (!path.isAbsolute(resolved)) return 'invalidPath';
  if (isUnc(resolved) && !isExtendedDrivePath(resolved)) return 'uncPath';
  return '';
}

function normalizedAbsolute(input, base) {
  if (pathRejection(input, base)) return null;
  try { return path.normalize(path.resolve(String(base || process.cwd()), String(input))); }
  catch (error) { return null; }
}

function existingFile(input, base) {
  const resolved = normalizedAbsolute(input, base);
  if (!resolved) return null;
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return null;
    return { path: resolved, size: stat.size };
  } catch (error) {
    return null;
  }
}

function existingDirectory(input, base) {
  const resolved = normalizedAbsolute(input, base);
  if (!resolved) return null;
  try {
    return fs.statSync(resolved).isDirectory() ? resolved : null;
  } catch (error) {
    return null;
  }
}

module.exports = { normalizedAbsolute, existingFile, existingDirectory, isUnc, isExtendedDrivePath, pathRejection };
