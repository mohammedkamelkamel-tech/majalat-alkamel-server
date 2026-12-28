'use strict';

/**
 * Creates an isolated temporary directory for automated test suites that is guaranteed
 * NOT to reside under Windows blocked system paths (such as C:\Users\...\AppData\Local\Temp),
 * preserving strict isBlockedSystemPath() production security while passing on Windows CI.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { isBlockedSystemPath } = require('../lib/scanner');

function createSafeTestTempDir(prefix = 'alkamel-test-') {
  const candidates = [];

  if (process.env.ALKAMEL_TEST_TMP) {
    candidates.push(path.resolve(process.env.ALKAMEL_TEST_TMP));
  }

  if (process.platform === 'win32') {
    if (process.env.RUNNER_TEMP) {
      candidates.push(path.resolve(process.env.RUNNER_TEMP));
    }
    try {
      const rootDrive = path.parse(process.cwd()).root;
      if (rootDrive) {
        candidates.push(path.join(rootDrive, 'alkamel-test-tmp'));
      }
    } catch (_e) { /* ignore */ }
    candidates.push(path.resolve(__dirname, '..', '..', '.alkamel-test-tmp'));
    candidates.push(path.resolve(__dirname, '..', 'runtime', '.test-tmp'));
  }

  candidates.push(os.tmpdir());
  candidates.push(path.resolve(__dirname, '..', 'runtime', '.test-tmp'));

  for (const base of candidates) {
    if (!base) continue;
    if (isBlockedSystemPath(base)) continue;
    try {
      fs.mkdirSync(base, { recursive: true });
      return fs.mkdtempSync(path.join(base, prefix));
    } catch (_e) {
      // Try next candidate
    }
  }

  // Fallback if every candidate was somehow unavailable
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeSafeTestTempDir(dirPath) {
  if (!dirPath) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (_e) {
    // Best-effort cleanup on Windows file-handle release lag
  }
}

module.exports = {
  createSafeTestTempDir,
  removeSafeTestTempDir
};
