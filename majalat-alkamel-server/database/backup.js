'use strict';

const fs = require('fs');
const path = require('path');

const SAFE_BACKUP_NAME_RE = /^[a-zA-Z0-9._-]{3,120}\.db$/;
const MAX_STORED_BACKUPS = 30;

function formatBackupStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate())
  ].join('-') + '_' + [
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds())
  ].join('-');
}

function sanitizeBackupLabel(label) {
  return String(label || 'manual')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'manual';
}

function resolveSafeBackupPath(backupsDir, fileName) {
  const clean = path.basename(String(fileName || '').trim());
  if (!SAFE_BACKUP_NAME_RE.test(clean)) return null;
  const resolvedDir = path.resolve(backupsDir);
  const fullPath = path.resolve(resolvedDir, clean);
  if (!fullPath.startsWith(resolvedDir + path.sep)) return null;
  return fullPath;
}

function pruneOldBackups(backupsDir, maxCount = MAX_STORED_BACKUPS) {
  try {
    const entries = listBackupSnapshots(backupsDir);
    if (entries.length <= maxCount) return;
    for (const item of entries.slice(maxCount)) {
      const target = resolveSafeBackupPath(backupsDir, item.name);
      if (target && fs.existsSync(target)) {
        try { fs.unlinkSync(target); } catch (_e) { /* ignore */ }
      }
    }
  } catch (_e) { /* ignore */ }
}

function listBackupSnapshots(backupsDir) {
  const resolvedDir = path.resolve(backupsDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  const files = fs.readdirSync(resolvedDir).filter((name) => SAFE_BACKUP_NAME_RE.test(name));
  return files
    .map((name) => {
      const full = path.join(resolvedDir, name);
      const stat = fs.statSync(full);
      return {
        name,
        sizeBytes: stat.size,
        createdAt: stat.mtime.toISOString(),
        isPreRestore: name.startsWith('pre-restore-')
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
}

function createBackupSnapshot(db, backupsDir, label = 'manual') {
  const resolvedDir = path.resolve(backupsDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  db.persist(true);

  const safeLabel = sanitizeBackupLabel(label);
  const fileName = `alkamel-${safeLabel}-${formatBackupStamp()}.db`;
  const fullPath = resolveSafeBackupPath(resolvedDir, fileName);
  const buffer = db.exportBuffer();
  fs.writeFileSync(fullPath, buffer);
  pruneOldBackups(resolvedDir);

  return {
    name: fileName,
    path: fullPath,
    sizeBytes: buffer.length,
    createdAt: new Date().toISOString()
  };
}

function deleteBackupSnapshot(backupsDir, fileName) {
  const fullPath = resolveSafeBackupPath(backupsDir, fileName);
  if (!fullPath || !fs.existsSync(fullPath)) {
    throw new Error('ملف النسخة الاحتياطية غير موجود.');
  }
  fs.unlinkSync(fullPath);
  return { ok: true, name: path.basename(fullPath) };
}

function restoreBackupBuffer(db, backupsDir, buffer, sourceName = 'upload') {
  // Always capture an automatic safety snapshot before restoring
  const safetySnapshot = createBackupSnapshot(db, backupsDir, 'pre-restore');
  const result = db.restoreFromBuffer(buffer);
  return {
    ok: true,
    restoredFrom: sourceName,
    sizeBytes: result.sizeBytes,
    safetyBackupName: safetySnapshot.name
  };
}

function restoreBackupSnapshot(db, backupsDir, fileName) {
  const fullPath = resolveSafeBackupPath(backupsDir, fileName);
  if (!fullPath || !fs.existsSync(fullPath)) {
    throw new Error('ملف النسخة الاحتياطية المطلوب غير موجود.');
  }
  const buffer = fs.readFileSync(fullPath);
  return restoreBackupBuffer(db, backupsDir, buffer, path.basename(fullPath));
}

module.exports = {
  resolveSafeBackupPath,
  listBackupSnapshots,
  createBackupSnapshot,
  deleteBackupSnapshot,
  restoreBackupBuffer,
  restoreBackupSnapshot
};
